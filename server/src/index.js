'use strict';

const path = require('path');
// Load server/.env relative to THIS file, not the process CWD — so running
// `node server/src/index.js` from the repo root behaves identically to the
// `cd server && node src/index.js` npm scripts (and never silently falls back
// to the wrong PG defaults / database).
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const http = require('http');
const express = require('express');
const cors = require('cors');

const { setup, closeDb }    = require('./db/setup');
const { getDb }             = require('./db/mongo');
const { seed }              = require('./db/seed');
const { getStats }          = require('./services/reportStore');
const { logger, requestLogger, getMetrics } = require('./lib/logger');
const { securityHeaders, corsOptions } = require('./lib/httpSecurity');
const { rateLimit, setRedisClient } = require('./lib/rateLimit');
const { errorHandler }      = require('./lib/errorHandler');
const { connectRedisPair }  = require('./lib/redisClient');
const realtimeService       = require('./services/realtimeService');
const triggerEngine         = require('./services/triggerEngine');
const incidentEngine        = require('./services/incidentEngine');
const missingPersonService  = require('./services/missingPersonService');
const retentionService      = require('./services/retentionService');
const createReportsRouter   = require('./routes/reports');
const createDisastersRouter = require('./routes/disasters');
const createSheltersRouter  = require('./routes/shelters');
const createUsersRouter     = require('./routes/users');
const createSafePlacesRouter = require('./routes/safePlaces');
const createDevicesRouter   = require('./routes/devices');
const createIncidentsRouter = require('./routes/incidents');
const createAedRouter       = require('./routes/aed');
const createMissingPersonsRouter = require('./routes/missingPersons');
const createAdminRouter     = require('./routes/admin');
const createTspRouter       = require('./routes/tsp');
const createQuickReplyRouter = require('./routes/quickReply');
const createDangerZonesRouter = require('./routes/dangerZones');
const createSignalsRouter     = require('./routes/signals');
const createHkGeoRouter       = require('./routes/hkGeo');
const tspInferenceEngine    = require('./services/tspInferenceEngine');
const heatmapEngine         = require('./services/heatmapEngine');
const crisisClassifier      = require('./services/crisisClassifier');
const frontlineFusionEngine = require('./services/frontlineFusionEngine');
const spatiotemporalPredictor = require('./services/spatiotemporalPredictor');
const { seedAdmin }         = require('./db/seedAdmin');

/**
 * Boot-time demo seeding is strictly opt-in (SEED_DEMO_DATA=true) so a clean
 * DEMO_MODE=false environment never boots with phantom active disasters.
 * Does not affect Demo Director manual scenario loading.
 */
function shouldAutoSeed(env = process.env) {
  return env?.SEED_DEMO_DATA === 'true';
}

const INSECURE_DEFAULTS = new Set([
  'dev-gov-secret-change-me',
  'admin123',
  'changeme',
  'secret',
  '*',
]);

/**
 * Production fail-closed boot guard (GAP-08): refuses to start in NODE_ENV=production
 * when mandatory security secrets or allowlists are missing or left at dev defaults.
 */
function validateProductionEnv(env = process.env) {
  if (env?.NODE_ENV !== 'production') return;
  const required = ['GOV_TOKEN', 'TSP_API_KEY', 'SUPER_ADMIN_PASSWORD', 'CORS_ORIGIN', 'ADMIN_IP_ALLOWLIST'];
  const bad = [];
  for (const key of required) {
    const val = String(env[key] || '').trim();
    if (!val || INSECURE_DEFAULTS.has(val.toLowerCase())) {
      bad.push(key);
    }
  }
  if (bad.length > 0) {
    throw new Error(`Production boot aborted — missing or insecure env vars: ${bad.join(', ')}`);
  }
}

async function bootstrap() {
  validateProductionEnv();
  // 0. Redis — optional; falls back gracefully to single-instance behaviour.
  let redisPair = null;
  try {
    redisPair = await connectRedisPair();
    if (redisPair) {
      // Share the pub client with the rate limiter so all limiters use one
      // connection (they only need GET/INCR/PEXPIRE, not pub/sub).
      setRedisClient(redisPair.pub);
    }
  } catch (err) {
    logger.warn('redis_unavailable', { error: err.message, note: 'running single-instance' });
  }

  // 1. Database
  await setup();

  // 2. Seed demo data only when explicitly opted in via SEED_DEMO_DATA=true
  if (shouldAutoSeed()) {
    try {
      const result = await seed();
      if (result.seeded) {
        logger.info('seed_complete', { disasters: result.disasters, users: result.users });
      }
    } catch (err) {
      logger.error('seed_failed', { error: err.message });
    }
  }

  // 2b. Provision super admin account from env vars (idempotent).
  try {
    await seedAdmin();
  } catch (err) {
    logger.error('seed_admin_failed', { error: err.message });
  }

  // 3. Express app
  const app = express();
  // trust proxy defaults to 0 (H2): trusting a hop you're not strictly behind
  // lets a spoofed X-Forwarded-For set req.ip and bypass IP rate limits. Set
  // TRUST_PROXY_HOPS to the EXACT number of trusted proxies (Azure App Service /
  // a single reverse proxy = 1).
  const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS) || 0;
  app.set('trust proxy', trustProxyHops);
  if (process.env.TRUST_PROXY_HOPS == null && process.env.NODE_ENV === 'production') {
    logger.warn('trust_proxy_unset', { note: 'defaulting to 0 — set TRUST_PROXY_HOPS to your proxy hop count (Azure App Service = 1)' });
  }
  app.use(securityHeaders);
  app.use(cors(corsOptions()));
  app.use(requestLogger);
  app.use(express.json({ limit: '2mb' }));

  // Coarse global API rate limit. Per-route stricter limits live in the user
  // router (register/links). Report INGEST is deliberately excluded (B2): it has
  // its own higher, user-keyed limiter in routes/reports.js so a legitimate
  // report surge can't exhaust the shared quota and block users from fetching
  // shelters / disaster status. Backed by Redis when scaling.
  const apiLimiter = rateLimit({
    prefix: 'api-global',
    windowMs: 60 * 1000,
    max: Number(process.env.RATE_LIMIT_PER_MIN) || 300,
    failClosed: true, // M9: a Redis outage must not silently disable abuse protection
  });
  const LIMITER_EXEMPT = new Set(['/live', '/ready', '/metrics', '/health']);
  app.use('/api', (req, res, next) => {
    if (req.method === 'POST' && req.path === '/reports') return next(); // ingest has its own limiter (B2)
    if (LIMITER_EXEMPT.has(req.path)) return next();                     // health/metrics never throttled
    return apiLimiter(req, res, next);
  });

  // 4. HTTP server + Socket.IO (with Redis adapter when available)
  const server = http.createServer(app);
  const io     = realtimeService.initSocketIO(server, redisPair);
  app.set('io', io);

  // 5. Health + observability (B23). Split liveness from readiness so an
  //    orchestrator can tell "process up" from "dependencies ready":
  //      /api/live    — always 200 (is the event loop alive?)
  //      /api/ready   — 503 if Mongo or (configured) Redis is unreachable
  //      /api/metrics — request count / error rate / latency / active sockets
  //      /api/health  — legacy: liveness + stats (kept for back-compat)
  app.get('/api/live', (req, res) => res.json({ ok: true, status: 'live', uptime: process.uptime() }));

  app.get('/api/ready', async (req, res) => {
    const checks = { mongo: false, redis: 'skipped' };
    try { await getDb().command({ ping: 1 }); checks.mongo = true; } catch (_) { checks.mongo = false; }
    if (redisPair) {
      try { await redisPair.pub.ping(); checks.redis = true; } catch (_) { checks.redis = false; }
    }
    const ready = checks.mongo && checks.redis !== false;
    return res.status(ready ? 200 : 503).json({ ok: ready, checks });
  });

  app.get('/api/metrics', (req, res) => {
    res.json({
      ok: true,
      ...getMetrics(),
      active_sockets: io?.engine?.clientsCount ?? 0,
      uptime_s: Math.round(process.uptime()),
    });
  });

  app.get('/api/health', async (req, res) => {
    try {
      const stats = await getStats();
      res.json({ ok: true, stats, uptime: process.uptime() });
    } catch (err) {
      logger.error('health_check_failed', { reqId: req.id, error: err.message });
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 6. Mount API routes
  app.use('/api/reports',     createReportsRouter(io));
  app.use('/api/disasters',   createDisastersRouter(io));
  app.use('/api/shelters',    createSheltersRouter());
  app.use('/api/users',       createUsersRouter());
  app.use('/api/safe-places', createSafePlacesRouter());
  app.use('/api/devices',     createDevicesRouter());
  app.use('/api/incidents',   createIncidentsRouter(io));
  app.use('/api/aed',         createAedRouter());
  app.use('/api/missing-persons', createMissingPersonsRouter(io));
  app.use('/api/admin',       createAdminRouter());
  app.use('/api/tsp',         createTspRouter());
  app.use('/api/quick-reply', createQuickReplyRouter());
  app.use('/api/zones',       createDangerZonesRouter());
  app.use('/api/signals',     createSignalsRouter(io));
  app.use('/api/hk-geo',      createHkGeoRouter());
  // Lightweight (<2 KB) CSP-compliant 1-Tap SMS endpoint (no inline scripts, no XSS).
  app.get('/r-client.js', (req, res) => {
    res.type('application/javascript').send(
      `document.addEventListener('DOMContentLoaded',function(){` +
      `var parts=window.location.pathname.split('/').filter(Boolean);` +
      `var tok=parts[parts.length-1]||'';` +
      `document.querySelectorAll('button[data-status]').forEach(function(btn){` +
      `btn.addEventListener('click',function(){` +
      `var st=btn.getAttribute('data-status');` +
      `btn.disabled=true;` +
      `function send(lat,lng){` +
      `fetch('/api/quick-reply/'+encodeURIComponent(tok),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({status:st,lat:lat,lng:lng})})` +
      `.then(function(r){if(!r.ok)throw new Error(r.status);document.getElementById('msg').textContent='Thank you. Status updated.';})` +
      `.catch(function(){btn.disabled=false;document.getElementById('msg').textContent='Failed to send. Please retry.';});}` +
      `if(navigator.geolocation){navigator.geolocation.getCurrentPosition(function(p){send(p.coords.latitude,p.coords.longitude);},function(){send(null,null);},{timeout:4000});}else{send(null,null);}` +
      `});});});`
    );
  });

  app.get('/r/:token', (req, res) => {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(req.params.token)) {
      return res.status(400).send('Invalid token');
    }
    return res.type('html').send(
      '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Report Safe — 1-Tap Reply</title>' +
      '<style>body{font-family:sans-serif;max-width:400px;margin:40px auto;padding:16px;text-align:center}button{display:block;width:100%;padding:16px;margin:12px 0;font-size:18px;font-weight:bold;color:#fff;border:0;border-radius:8px;cursor:pointer}.s{background:#10b981}.h{background:#f59e0b}.t{background:#ef4444}</style>' +
      '</head><body><h2>1-Tap Reply</h2><p>Tap your current status:</p>' +
      '<button class="s" data-status="SAFE">I am Safe</button>' +
      '<button class="h" data-status="need_help">Need Help</button>' +
      '<button class="t" data-status="trapped">Trapped / Injured</button>' +
      '<p id="msg"></p>' +
      '<script src="/r-client.js" defer></script></body></html>'
    );
  });

  // 7. Serve the compiled Vue frontend in production.
  const webDist = path.join(__dirname, '..', '..', 'web', 'dist');
  app.use(express.static(webDist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) return next();
    res.sendFile(path.join(webDist, 'index.html'), (err) => {
      if (err) res.status(200).send('Report Safe API is running. Build the web app or run Vite in dev.');
    });
  });

  // Central error handler (L6) — must be the LAST middleware.
  app.use(errorHandler);

  // 8. Start the disaster trigger engine
  triggerEngine.startPolling(io);

  // 8b. Start the optional CFR mock 999 feed (no-op unless ENABLE_MOCK_999_FEED=true)
  incidentEngine.startPolling(io);

  // 9. Start the missing person escalation engine
  missingPersonService.startEscalation(io);

  // 9b. PDPO data-retention purge job (no-op unless RETENTION_DAYS > 0)
  retentionService.startRetention();

  // 9c. L2 TSP, Heatmap, 2x2 Crisis Quadrant Classifier, Frontline Fusion & Phase 3 Spatiotemporal Predictor
  tspInferenceEngine.startEngine();
  heatmapEngine.startEngine();
  crisisClassifier.startEngine(io);
  frontlineFusionEngine.startEngine(io);
  spatiotemporalPredictor.startEngine(io);

  // 10. Listen
  const PORT = Number(process.env.PORT) || 3001;
  server.listen(PORT, () => {
    logger.info('server_listening', { url: `http://localhost:${PORT}` });
  });

  // 11. Graceful shutdown — stop timers, drain HTTP, close the pool.
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown_start', { signal });
    triggerEngine.stopPolling?.();
    incidentEngine.stopPolling?.();
    missingPersonService.stopEscalation?.();
    retentionService.stopRetention?.();
    tspInferenceEngine.stopEngine?.();
    heatmapEngine.stopEngine?.();
    crisisClassifier.stopEngine?.();
    frontlineFusionEngine.stopEngine?.();
    spatiotemporalPredictor.stopEngine?.();
    realtimeService.stopStatsTimer?.();
    server.close(() => logger.info('http_closed'));
    try { await closeDb(); } catch (err) { logger.error('pool_close_failed', { error: err.message }); }
    // Close Redis connections last (adapter uses them until socket.io closes).
    if (redisPair) {
      try { await redisPair.pub.quit(); } catch (_) { /* already closing */ }
      try { await redisPair.sub.quit(); } catch (_) { /* already closing */ }
      logger.info('redis_closed');
    }
    setTimeout(() => process.exit(0), 500).unref();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return { app, server, io };
}

if (require.main === module) {
  bootstrap().catch((err) => {
    logger.error('bootstrap_fatal', { error: err.message, stack: err.stack });
    process.exit(1);
  });
}

module.exports = { bootstrap, shouldAutoSeed, validateProductionEnv };
