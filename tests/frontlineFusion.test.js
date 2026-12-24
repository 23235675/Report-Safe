import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import express from 'express';

const { setup } = require('../server/src/db/setup');
const { collection, getDb, closeDb } = require('../server/src/db/mongo');
const { getGridCell, getNeighborhoodGridIds, haversineKm } = require('../server/src/lib/geo');
const { getGovToken, generateTokenPair } = require('../server/src/lib/authGuard');
const { SOCKET_EVENTS, GOV_ROOM } = require('../server/src/lib/socketEvents');
const realtimeService = require('../server/src/services/realtimeService');
const retentionService = require('../server/src/services/retentionService');
const crisisClassifier = require('../server/src/services/crisisClassifier');
const frontlineFusionEngine = require('../server/src/services/frontlineFusionEngine');
const createSignalsRouter = require('../server/src/routes/signals');
const createDemoRouter = require('../server/src/routes/admin/demo');

const {
  evaluateFusionWindow,
  runFusionScan,
  WINDOW_3MIN_MS,
  DISMISS_COOLDOWN_MS,
  CANDIDATE_EXPIRE_MS,
} = frontlineFusionEngine;

const BASE_NOW = 1_766_500_000_000;
const GOV_TOKEN = getGovToken();

/** Helper: build a normalized frontline signal for pure-function tests. */
function makeSignal(overrides = {}) {
  const lat = overrides.lat ?? 22.2804;
  const lng = overrides.lng ?? 114.1598;
  const sourceType = overrides.source_type ?? '999_call';
  const tierMap = {
    '999_call': 'TIER_1_OFFICIAL',
    'cfats_fire': 'TIER_1_OFFICIAL',
    'tsp_anomaly': 'TIER_2_INFRA',
    'traffic_ais': 'TIER_2_INFRA',
    'social_sensor': 'TIER_3_CROWD',
    'bystander_app': 'TIER_3_CROWD',
  };
  return {
    _id: overrides._id || `sig-${Math.random().toString(36).slice(2, 10)}`,
    source_type: sourceType,
    trust_tier: overrides.trust_tier || tierMap[sourceType],
    lat,
    lng,
    grid_id: overrides.grid_id || getGridCell(lat, lng).gridId,
    severity: overrides.severity ?? 4,
    summary: overrides.summary ?? 'Frontline signal',
    life_threat_tags: overrides.life_threat_tags ?? [],
    observed_at: overrides.observed_at ?? BASE_NOW - 15_000,
    expires_at: overrides.expires_at ?? BASE_NOW + 3_600_000,
    ...overrides,
  };
}

describe('Phase 2 — 3x3 Grid Neighborhood & Sliding Window Pure Engine', () => {
  it('clusters signals 20m apart across a 250m grid boundary and excludes signals outside 3x3', () => {
    // Find an exact 250m cell boundary and place two points 20m apart across it
    const cellA = getGridCell(22.2804, 114.1598);
    const boundaryLat = cellA.bounds[1][0];
    const pointSouth = { lat: boundaryLat - 0.00009, lng: 114.1598 }; // ~10m south
    const pointNorth = { lat: boundaryLat + 0.00009, lng: 114.1598 }; // ~10m north
    const distKm = haversineKm(pointSouth.lat, pointSouth.lng, pointNorth.lat, pointNorth.lng);
    expect(distKm).toBeLessThan(0.03); // < 30m apart

    const gridSouth = getGridCell(pointSouth.lat, pointSouth.lng).gridId;
    const gridNorth = getGridCell(pointNorth.lat, pointNorth.lng).gridId;
    expect(gridSouth).not.toBe(gridNorth); // strictly across boundary

    const neighborsOfSouth = getNeighborhoodGridIds(pointSouth.lat, pointSouth.lng);
    expect(neighborsOfSouth).toHaveLength(9);
    expect(neighborsOfSouth).toContain(gridNorth);

    // Point ~1.2km away must NOT be in the 3x3 neighborhood
    const farPoint = { lat: pointSouth.lat + 0.011, lng: pointSouth.lng };
    const gridFar = getGridCell(farPoint.lat, farPoint.lng).gridId;
    expect(neighborsOfSouth).not.toContain(gridFar);
  });

  it('evicts signals older than the 3-minute sliding window', () => {
    const expiredSignals = Array.from({ length: 6 }, () =>
      makeSignal({ source_type: '999_call', observed_at: BASE_NOW - WINDOW_3MIN_MS - 5_000 })
    );
    const res = evaluateFusionWindow(expiredSignals, {}, BASE_NOW);
    expect(res.decision).toBe('NONE');
    expect(res.signal_count).toBe(0);
  });

  it('HARD INVARIANT: 100 TIER_3_CROWD signals (social_sensor + bystander_app) NEVER exceed WATCH', () => {
    const crowdSignals = Array.from({ length: 100 }, (_, i) =>
      makeSignal({
        source_type: i % 2 === 0 ? 'social_sensor' : 'bystander_app',
        life_threat_tags: ['fire', 'smoke'],
        severity: 5,
        observed_at: BASE_NOW - (i * 500),
      })
    );
    const res = evaluateFusionWindow(crowdSignals, {}, BASE_NOW);
    expect(res.decision).toBe('WATCH');
    expect(res.level).toBe(1);
    expect(res.signal_count).toBe(100);
  });

  it('triggers Level 2 (PENDING_CONFIRM) on >=2 independent sources with Tier 1/2 OR >=5 999 calls in 3m, with initial quadrant', () => {
    // Case A: 2 distinct sources (1 Tier 2 + 1 Tier 3)
    const dualSource = [
      makeSignal({ source_type: 'tsp_anomaly', observed_at: BASE_NOW - 20_000 }),
      makeSignal({ source_type: 'social_sensor', life_threat_tags: ['smoke'], observed_at: BASE_NOW - 10_000 }),
    ];
    const resDual = evaluateFusionWindow(dualSource, {}, BASE_NOW);
    expect(resDual.decision).toBe('PENDING_CONFIRM');
    expect(resDual.level).toBe(2);
    expect(resDual.initial_classification).toBeDefined();
    expect(resDual.initial_classification.quadrant).toBe('CASE_1');

    // Case B: 5x 999_call in 3 minutes
    const five999 = Array.from({ length: 5 }, (_, i) =>
      makeSignal({ source_type: '999_call', observed_at: BASE_NOW - i * 10_000 })
    );
    const res999 = evaluateFusionWindow(five999, {}, BASE_NOW);
    expect(res999.decision).toBe('PENDING_CONFIRM');
    expect(res999.level).toBe(2);
  });

  it('triggers Level 3 (AUTO_ACTIVATED) on >=15 999_call in 2m OR cfats_fire + >=5 999_call', () => {
    // Case A: 15x 999_call in 2 min
    const fifteen999 = Array.from({ length: 15 }, (_, i) =>
      makeSignal({ source_type: '999_call', observed_at: BASE_NOW - i * 5_000 })
    );
    const res15 = evaluateFusionWindow(fifteen999, {}, BASE_NOW);
    expect(res15.decision).toBe('AUTO_ACTIVATED');
    expect(res15.level).toBe(3);

    // 15x 999_call where 5 are > 2 min old (only 10 in 2m, 15 in 3m) -> stays PENDING_CONFIRM
    const split999 = [
      ...Array.from({ length: 10 }, (_, i) => makeSignal({ source_type: '999_call', observed_at: BASE_NOW - i * 5_000 })),
      ...Array.from({ length: 5 }, (_, i) => makeSignal({ source_type: '999_call', observed_at: BASE_NOW - 150_000 - i * 1_000 })),
    ];
    const resSplit = evaluateFusionWindow(split999, {}, BASE_NOW);
    expect(resSplit.decision).toBe('PENDING_CONFIRM');

    // Case B: cfats_fire + 5x 999_call in 3 min
    const cfatsCombo = [
      makeSignal({ source_type: 'cfats_fire', life_threat_tags: ['fire'], observed_at: BASE_NOW - 30_000 }),
      ...Array.from({ length: 5 }, (_, i) => makeSignal({ source_type: '999_call', observed_at: BASE_NOW - i * 10_000 })),
    ];
    const resCfats = evaluateFusionWindow(cfatsCombo, {}, BASE_NOW);
    expect(resCfats.decision).toBe('AUTO_ACTIVATED');
    expect(resCfats.level).toBe(3);
  });
});

describe('Phase 2 — DB Indexes, RBAC, PII Scrubbing, Idempotency, Fusion Lifecycle & Phase 1 Integration', () => {
  let server;
  let io;
  let baseUrl;
  let citizenToken;

  beforeAll(async () => {
    await setup();
    const app = express();
    app.use(express.json());
    server = http.createServer(app);
    io = realtimeService.initSocketIO(server, null);
    app.set('io', io);
    app.use('/api/signals', createSignalsRouter(io));
    app.use('/api/admin/demo', createDemoRouter());

    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  }, 30000);

  afterAll(async () => {
    realtimeService.stopStatsTimer?.();
    if (io) await new Promise((r) => io.close(r));
    if (server) await new Promise((r) => server.close(r));
    await closeDb();
  });

  beforeEach(async () => {
    await Promise.all([
      collection('frontline_signals').deleteMany({}),
      collection('trigger_candidates').deleteMany({}),
      collection('disasters').deleteMany({}),
      collection('reports').deleteMany({}),
      collection('audit_logs').deleteMany({}),
      collection('users').deleteMany({}),
      collection('tsp_towers').deleteMany({}),
    ]);

    const pair = generateTokenPair();
    citizenToken = pair.accessToken;
    await collection('users').insertOne({
      _id: 'cit-p2-1',
      phone: '+85291234567',
      name: 'Citizen Test',
      role: 'citizen',
      user_type: 'mobile',
      access_token_hash: pair.accessTokenHash,
      access_token_expires_at: pair.accessTokenExpiresAt,
      created_at: BASE_NOW,
    });
  });

  it('creates Cosmos-safe indexes (no TTL, sparse unique idempotency_key) and sweeps expired signals regardless of RETENTION_DAYS', async () => {
    const db = getDb();
    const sigIndexes = await db.collection('frontline_signals').indexes();
    const idempIdx = sigIndexes.find((i) => i.key && i.key.idempotency_key === 1);
    expect(idempIdx).toBeDefined();
    expect(idempIdx.unique).toBe(true);
    expect(idempIdx.sparse).toBe(true);
    // Must NOT use MongoDB TTL index (expireAfterSeconds)
    for (const idx of sigIndexes) {
      expect(idx.expireAfterSeconds).toBeUndefined();
    }

    // Insert 1 expired and 1 active signal
    await collection('frontline_signals').insertMany([
      makeSignal({ _id: 'sig-old', expires_at: BASE_NOW - 10_000 }),
      makeSignal({ _id: 'sig-fresh', expires_at: BASE_NOW + 60_000 }),
    ]);

    const sweep = await retentionService.purgeExpiredSignals(BASE_NOW);
    expect(sweep.purged).toBe(1);
    const remaining = await collection('frontline_signals').find({}).toArray();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]._id).toBe('sig-fresh');
  });

  it('enforces Fail-Closed RBAC, PII rejection/scrubbing, and sparse idempotency on POST /api/signals/ingest', async () => {
    // 1. Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/signals/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_type: '999_call', lat: 22.2804, lng: 114.1598 }),
    });
    expect(unauth.status).toBe(401);

    // 2. Citizen trying to spoof 999_call or cfats_fire -> 403
    for (const spoofSource of ['999_call', 'cfats_fire', 'tsp_anomaly', 'social_sensor', 'traffic_ais']) {
      const spoof = await fetch(`${baseUrl}/api/signals/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${citizenToken}` },
        body: JSON.stringify({ source_type: spoofSource, lat: 22.2804, lng: 114.1598 }),
      });
      expect(spoof.status, `citizen spoof of ${spoofSource} must be 403`).toBe(403);
    }

    // 3. Citizen submitting bystander_app succeeds and is locked to TIER_3_CROWD even if trust_tier spoofed
    const citOk = await fetch(`${baseUrl}/api/signals/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${citizenToken}` },
      body: JSON.stringify({
        source_type: 'bystander_app',
        lat: 22.2804,
        lng: 114.1598,
        summary: 'Smoke seen near lobby, caller +852 9876 5432 HKID A123456(7)',
      }),
    });
    expect(citOk.status).toBe(201);
    const citJson = await citOk.json();
    expect(citJson.data.source_type).toBe('bystander_app');
    expect(citJson.data.trust_tier).toBe('TIER_3_CROWD');
    // Phone & HKID scrubbed from summary
    expect(citJson.data.summary).not.toContain('9876');
    expect(citJson.data.summary).not.toContain('A123456');
    expect(citJson.data.summary).toContain('[REDACTED]');

    // 4. PII fields rejected by Zod (400)
    const piiRes = await fetch(`${baseUrl}/api/signals/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
      body: JSON.stringify({
        source_type: '999_call',
        lat: 22.2804,
        lng: 114.1598,
        phone: '+85298765432',
        personal_id: 'A1234567',
      }),
    });
    expect(piiRes.status).toBe(400);

    // 5. Omitting idempotency_key multiple times succeeds (must NOT store null and collide on unique index)
    const noKey1 = await fetch(`${baseUrl}/api/signals/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
      body: JSON.stringify({ source_type: '999_call', lat: 22.2804, lng: 114.1598 }),
    });
    const noKey2 = await fetch(`${baseUrl}/api/signals/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
      body: JSON.stringify({ source_type: '999_call', lat: 22.2804, lng: 114.1598 }),
    });
    expect(noKey1.status).toBe(201);
    expect(noKey2.status).toBe(201);
    const storedNoKey = await collection('frontline_signals').find({ source_type: '999_call' }).toArray();
    expect(storedNoKey).toHaveLength(2);
    expect('idempotency_key' in storedNoKey[0]).toBe(false);

    // 6. Duplicate idempotency_key returns 200 { ok: true, deduplicated: true } without inflating count
    const dup1 = await fetch(`${baseUrl}/api/signals/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
      body: JSON.stringify({ source_type: 'cfats_fire', lat: 22.2804, lng: 114.1598, idempotency_key: 'cfats-evt-001' }),
    });
    const dup2 = await fetch(`${baseUrl}/api/signals/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
      body: JSON.stringify({ source_type: 'cfats_fire', lat: 22.2804, lng: 114.1598, idempotency_key: 'cfats-evt-001' }),
    });
    expect(dup1.status).toBe(201);
    expect(dup2.status).toBe(200);
    const dup2Json = await dup2.json();
    expect(dup2Json).toEqual({ ok: true, deduplicated: true });
    expect(await collection('frontline_signals').countDocuments({ idempotency_key: 'cfats-evt-001' })).toBe(1);
  });

  it('handles cross-boundary fusion, candidate enrichment without duplicates, DISMISSED 5m cooldown + Tier 1 override, and 30m auto-expiry', async () => {
    const emitSpy = vi.fn();
    const fakeIo = { to: vi.fn(() => ({ emit: emitSpy })), fetchSockets: vi.fn(async () => []) };

    // Cross-boundary 20m apart signals -> 1 PENDING_CONFIRM candidate
    const cellA = getGridCell(22.2804, 114.1598);
    const boundaryLat = cellA.bounds[1][0];
    await collection('frontline_signals').insertMany([
      makeSignal({ _id: 's1', source_type: 'tsp_anomaly', lat: boundaryLat - 0.00009, lng: 114.1598, observed_at: BASE_NOW - 10_000 }),
      makeSignal({ _id: 's2', source_type: 'social_sensor', lat: boundaryLat + 0.00009, lng: 114.1598, life_threat_tags: ['smoke'], observed_at: BASE_NOW - 5_000 }),
    ]);

    await runFusionScan(fakeIo, { nowMs: BASE_NOW });
    let candidates = await collection('trigger_candidates').find({}).toArray();
    expect(candidates).toHaveLength(1);
    expect(candidates[0].status).toBe('PENDING_CONFIRM');
    expect(candidates[0].signal_count).toBe(2);
    expect(fakeIo.to).toHaveBeenCalledWith(GOV_ROOM);

    // Adding a 3rd signal in the same 3x3 enriches the existing candidate instead of spawning a duplicate
    await collection('frontline_signals').insertOne(
      makeSignal({ _id: 's3', source_type: 'bystander_app', lat: boundaryLat + 0.00009, lng: 114.1598, observed_at: BASE_NOW + 5_000 })
    );
    await runFusionScan(fakeIo, { nowMs: BASE_NOW + 10_000 });
    candidates = await collection('trigger_candidates').find({}).toArray();
    expect(candidates).toHaveLength(1);
    expect(candidates[0].signal_count).toBe(3);

    // Dismiss the candidate via API (requires GOV_TOKEN, writes audit_logs)
    const unauthDismiss = await fetch(`${baseUrl}/api/signals/candidates/${candidates[0]._id}/dismiss`, { method: 'POST' });
    expect(unauthDismiss.status).toBe(401);

    const dismissRes = await fetch(`${baseUrl}/api/signals/candidates/${candidates[0]._id}/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
      body: JSON.stringify({ reason: 'False alarm drill' }),
    });
    expect(dismissRes.status).toBe(200);
    const dismissedAt = (await collection('trigger_candidates').findOne({ _id: candidates[0]._id })).dismissed_at;
    expect(await collection('audit_logs').countDocuments({ action: 'trigger_candidate.dismiss' })).toBe(1);

    // Within 5m cooldown, another Tier 2 + Tier 3 signal is suppressed
    expect(DISMISS_COOLDOWN_MS).toBe(5 * 60 * 1000);
    await collection('frontline_signals').insertMany([
      makeSignal({ _id: 's4', source_type: 'tsp_anomaly', lat: boundaryLat, lng: 114.1598, observed_at: dismissedAt + 30_000 }),
      makeSignal({ _id: 's5', source_type: 'social_sensor', lat: boundaryLat, lng: 114.1598, observed_at: dismissedAt + 35_000 }),
    ]);
    await runFusionScan(fakeIo, { nowMs: dismissedAt + 40_000 });
    expect(await collection('trigger_candidates').countDocuments({ status: 'PENDING_CONFIRM' })).toBe(0);

    // A NEW TIER_1_OFFICIAL signal breaks the 5m cooldown immediately!
    await collection('frontline_signals').insertOne(
      makeSignal({ _id: 's6', source_type: 'cfats_fire', lat: boundaryLat, lng: 114.1598, life_threat_tags: ['fire'], observed_at: dismissedAt + 50_000 })
    );
    await runFusionScan(fakeIo, { nowMs: dismissedAt + 60_000 });
    const activeCands = await collection('trigger_candidates').find({ status: 'PENDING_CONFIRM' }).toArray();
    expect(activeCands).toHaveLength(1);

    // Unacted PENDING_CONFIRM expires after 30 minutes with no new signals
    await runFusionScan(fakeIo, { nowMs: dismissedAt + 60_000 + CANDIDATE_EXPIRE_MS + 1_000 });
    const expiredCand = await collection('trigger_candidates').findOne({ _id: activeCands[0]._id });
    expect(expiredCand.status).toBe('EXPIRED');
  });

  it('auto-activates Level 3 (auto_triggered: true), classifies immediately, attaches overlapping signals, and prevents Phase 1 mis-downgrade', async () => {
    await collection('system_settings').updateOne(
      { _id: 'frontline_auto_trigger' },
      { $set: { enabled: true, updated_at: Date.now() } },
      { upsert: true }
    );
    const emitSpy = vi.fn();
    const fakeIo = { to: vi.fn(() => ({ emit: emitSpy })), fetchSockets: vi.fn(async () => []) };

    // Level 3: cfats_fire + 5x 999_call
    await collection('frontline_signals').insertMany([
      makeSignal({ _id: 'l3-cfats', source_type: 'cfats_fire', lat: 22.2804, lng: 114.1598, life_threat_tags: ['fire', 'smoke'], observed_at: BASE_NOW - 20_000 }),
      ...Array.from({ length: 5 }, (_, i) =>
        makeSignal({ _id: `l3-999-${i}`, source_type: '999_call', lat: 22.2804, lng: 114.1598, observed_at: BASE_NOW - i * 5_000 })
      ),
    ]);

    await runFusionScan(fakeIo, { nowMs: BASE_NOW });

    const disasters = await collection('disasters').find({ active: true }).toArray();
    expect(disasters).toHaveLength(1);
    expect(disasters[0].auto_triggered).toBe(true);
    // Immediately classified by Phase 1 crisisClassifier (no 30s blind window)
    expect(disasters[0].classification).toBeDefined();
    expect(disasters[0].classification.quadrant).toBe('CASE_1');
    // Audit log written
    expect(await collection('audit_logs').countDocuments({ action: 'signal.auto_activated' })).toBe(1);

    // Additional signals overlapping this active disaster attach to it without creating a duplicate candidate
    await collection('frontline_signals').insertOne(
      makeSignal({ _id: 'l3-extra', source_type: 'tsp_anomaly', lat: 22.2804, lng: 114.1598, observed_at: BASE_NOW + 10_000 })
    );
    await runFusionScan(fakeIo, { nowMs: BASE_NOW + 15_000 });
    expect(await collection('trigger_candidates').countDocuments({ status: 'PENDING_CONFIRM' })).toBe(0);
    const attachedSig = await collection('frontline_signals').findOne({ _id: 'l3-extra' });
    expect(attachedSig.attached_disaster_id).toBe(disasters[0]._id);

    // Phase 1 integration: Even with 3 distinct safe mobile reports + 2 cycles, attached high-risk frontline_signals
    // keep frontlineHighRiskSignalCount > 0 and BLOCK mis-downgrade to CASE_3!
    await collection('reports').insertMany([1, 2, 3].map((i) => ({
      _id: `rep-safe-${i}`,
      user_id: `u-safe-${i}`,
      user_type: 'mobile',
      status: 'safe',
      severity: 0,
      lat: 22.2804,
      lng: 114.1598,
      source: 'app',
      created_at: BASE_NOW + 10_000,
      updated_at: BASE_NOW + 10_000,
    })));

    await crisisClassifier.classifyActiveDisasters(fakeIo, { nowMs: BASE_NOW + 30_000 });
    await crisisClassifier.classifyActiveDisasters(fakeIo, { nowMs: BASE_NOW + 60_000 });
    const freshDis = await collection('disasters').findOne({ _id: disasters[0]._id });
    expect(freshDis.classification.life_threat).toBe(true);
    expect(freshDis.classification.quadrant).toBe('CASE_1');
    expect(freshDis.classification.breakdown.axis_a.some((b) => b.factor === 'Frontline High-Risk Signals')).toBe(true);
  });

  it('confirms a candidate via POST /api/signals/candidates/:id/confirm (authGuard + classifyDisaster + audit_logs) and isolates Socket events to gov room', async () => {
    const { io: Client } = await import('../web/node_modules/socket.io-client/build/esm/index.js').catch(async () => import('socket.io-client'));

    const publicClient = Client(baseUrl, { transports: ['websocket'] });
    const govClient = Client(baseUrl, { transports: ['websocket'] });
    await Promise.all([
      new Promise((r) => publicClient.on('connect', r)),
      new Promise((r) => govClient.on('connect', r)),
    ]);
    const ack = await new Promise((resolve) => govClient.emit(SOCKET_EVENTS.REGISTER_GOV, { token: GOV_TOKEN }, resolve));
    expect(ack.ok).toBe(true);

    const publicEvents = [];
    const govEvents = [];
    publicClient.on(SOCKET_EVENTS.TRIGGER_CANDIDATE, (p) => publicEvents.push(p));
    publicClient.on(SOCKET_EVENTS.SIGNAL_WATCH, (p) => publicEvents.push(p));
    const candPromise = new Promise((resolve) => {
      govClient.on(SOCKET_EVENTS.TRIGGER_CANDIDATE, (p) => {
        govEvents.push(p);
        resolve(p);
      });
    });

    await collection('frontline_signals').insertMany([
      makeSignal({ _id: 'c-s1', source_type: 'tsp_anomaly', lat: 22.3100, lng: 114.1700, observed_at: BASE_NOW - 10_000 }),
      makeSignal({ _id: 'c-s2', source_type: 'social_sensor', lat: 22.3100, lng: 114.1700, life_threat_tags: ['fire'], observed_at: BASE_NOW - 5_000 }),
    ]);
    await runFusionScan(io, { nowMs: BASE_NOW });
    await candPromise;
    await new Promise((r) => setTimeout(r, 80));

    expect(govEvents).toHaveLength(1);
    expect(publicEvents).toHaveLength(0);

    const candId = govEvents[0].id;
    // Unauthenticated confirm -> 401
    const unauthConfirm = await fetch(`${baseUrl}/api/signals/candidates/${candId}/confirm`, { method: 'POST' });
    expect(unauthConfirm.status).toBe(401);

    // Authenticated confirm -> activates disaster + classifies immediately + writes audit_logs
    const confirmRes = await fetch(`${baseUrl}/api/signals/candidates/${candId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
      body: JSON.stringify({ description: 'Confirmed high-rise fire' }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmJson = await confirmRes.json();
    expect(confirmJson.ok).toBe(true);
    expect(confirmJson.data.disaster).toBeDefined();

    const activeDis = await collection('disasters').findOne({ _id: confirmJson.data.disaster.id });
    expect(activeDis.classification).toBeDefined();
    expect(activeDis.classification.quadrant).toBe('CASE_1');
    expect(await collection('audit_logs').countDocuments({ action: 'trigger_candidate.confirm' })).toBe(1);

    // Concurrent / duplicate confirm on an already-confirmed candidate MUST return 409 Conflict (never duplicate disaster)
    const dupConfirmRes = await fetch(`${baseUrl}/api/signals/candidates/${candId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
      body: JSON.stringify({}),
    });
    expect(dupConfirmRes.status).toBe(409);

    // True concurrent double-click race on a fresh PENDING_CONFIRM candidate -> exactly one 200 and one 409
    await collection('trigger_candidates').insertOne({
      _id: 'cand-race-1',
      status: 'PENDING_CONFIRM',
      center_grid_id: getGridCell(22.35, 114.12).gridId,
      lat: 22.35,
      lng: 114.12,
      suggested_type: 'landslide',
      suggested_radius_km: 1.5,
      distinct_sources: ['tsp_anomaly', 'social_sensor'],
      signal_count: 2,
      last_signal_at: BASE_NOW,
      created_at: BASE_NOW,
      updated_at: BASE_NOW,
    });
    const [raceA, raceB] = await Promise.all([
      fetch(`${baseUrl}/api/signals/candidates/cand-race-1/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
        body: JSON.stringify({}),
      }),
      fetch(`${baseUrl}/api/signals/candidates/cand-race-1/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
        body: JSON.stringify({}),
      }),
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort();
    expect(raceStatuses).toEqual([200, 409]);

    publicClient.disconnect();
    govClient.disconnect();
  });

  it('gates offline DEMO_MODE frontline-sim endpoint strictly behind DEMO_MODE=true', async () => {
    await collection('system_settings').updateOne(
      { _id: 'frontline_auto_trigger' },
      { $set: { enabled: true, updated_at: Date.now() } },
      { upsert: true }
    );
    const prevDemo = process.env.DEMO_MODE;
    try {
      process.env.DEMO_MODE = 'false';
      const blocked = await fetch(`${baseUrl}/api/admin/demo/frontline-sim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario: 'highrise_fire', stage: 'full_timeline' }),
      });
      expect(blocked.status).toBe(403);

      process.env.DEMO_MODE = 'true';
      const okRes = await fetch(`${baseUrl}/api/admin/demo/frontline-sim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario: 'highrise_fire', stage: 'full_timeline' }),
      });
      expect(okRes.status).toBe(200);
      const json = await okRes.json();
      expect(json.ok).toBe(true);
      expect(json.data.signals_inserted).toBeGreaterThan(0);
      expect(json.data.quadrant_after).toBe('CASE_2');
    } finally {
      process.env.DEMO_MODE = prevDemo;
    }
  });
});
