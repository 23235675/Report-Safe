import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import express from 'express';
import { setup, closeDb } from '../server/src/db/setup.js';
import { connect, collection } from '../server/src/db/mongo.js';
import { validateProductionEnv } from '../server/src/index.js';
import { signQuickReplyToken, verifyQuickReplyToken } from '../server/src/lib/cryptoHelper.js';
import createQuickReplyRouter from '../server/src/routes/quickReply.js';
import { computeStatuses, getAllStates } from '../server/src/services/tspInferenceEngine.js';
import { purgeExpired } from '../server/src/services/retentionService.js';
import { ReportSchema } from '../server/src/lib/zodSchemas.js';
import reportStore from '../server/src/services/reportStore.js';

describe('Tier A Pure-Software Hardening (GAP-04, GAP-07, GAP-08, GAP-10, GAP-14, GAP-15)', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    await connect();
    await setup();
    const app = express();
    app.use(express.json());
    app.use('/api/quick-reply', createQuickReplyRouter());
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    if (server) await new Promise((r) => server.close(r));
    await closeDb();
  });

  beforeEach(async () => {
    await Promise.all([
      collection('users').deleteMany({}),
      collection('reports').deleteMany({}),
      collection('status_history').deleteMany({}),
      collection('tsp_telemetry').deleteMany({}),
      collection('tsp_inferred_states').deleteMany({}),
      collection('tsp_towers').deleteMany({}),
      collection('disasters').deleteMany({}),
      collection('missing_person_cases').deleteMany({}),
      collection('incidents').deleteMany({}),
      collection('incident_responses').deleteMany({}),
    ]);
  });

  it('GAP-08: validateProductionEnv rejects missing or default secrets in production and allows valid prod config', () => {
    expect(() => validateProductionEnv({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => validateProductionEnv({ NODE_ENV: 'production' })).toThrow(/GOV_TOKEN/);
    expect(() => validateProductionEnv({
      NODE_ENV: 'production',
      GOV_TOKEN: 'dev-gov-secret-change-me',
      TSP_API_KEY: 'tsp-prod-key',
      SUPER_ADMIN_PASSWORD: 'StrongProdPassword!99',
      CORS_ORIGIN: 'https://reportsafe.gov.hk',
      ADMIN_IP_ALLOWLIST: '10.0.0.1',
    })).toThrow(/GOV_TOKEN/);

    expect(() => validateProductionEnv({
      NODE_ENV: 'production',
      GOV_TOKEN: 'prod-gov-secret-xyz',
      TSP_API_KEY: 'tsp-prod-key-xyz',
      SUPER_ADMIN_PASSWORD: 'StrongProdPassword!99',
      CORS_ORIGIN: 'https://reportsafe.gov.hk',
      ADMIN_IP_ALLOWLIST: '10.0.0.1,10.0.0.2',
    })).not.toThrow();
  });

  it('GAP-04: 1-Tap SMS HMAC token verifies real user_id/phone and enforces 401 when QUICK_REPLY_STRICT_HMAC=true', async () => {
    const uid = 'user-sms-hmac-01';
    await collection('users').insertOne({
      _id: uid,
      name: 'David Ho',
      phone: '+85298887777',
      role: 'citizen',
      user_type: 'mobile',
      privacy_consent: true,
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    const signed = signQuickReplyToken(uid, 'test-hmac-secret');
    expect(signed).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
    expect(verifyQuickReplyToken(signed, 'test-hmac-secret')).toEqual({ valid: true, userId: uid });
    expect(verifyQuickReplyToken(`${uid}--deadbeef00000000`, 'test-hmac-secret').valid).toBe(false);

    const prevStrict = process.env.QUICK_REPLY_STRICT_HMAC;
    const prevSecret = process.env.QUICK_REPLY_HMAC_SECRET;
    process.env.QUICK_REPLY_STRICT_HMAC = 'true';
    process.env.QUICK_REPLY_HMAC_SECRET = 'test-hmac-secret';
    try {
      const badRes = await fetch(`${baseUrl}/api/quick-reply/forged-unsigned-tok`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'need_help', lat: 22.28, lng: 114.15 }),
      });
      expect(badRes.status).toBe(401);

      const okRes = await fetch(`${baseUrl}/api/quick-reply/${signed}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'need_help', lat: 22.28, lng: 114.15 }),
      });
      expect(okRes.status).toBe(200);

      const rep = await collection('reports').findOne({ user_id: uid, source: '1-tap-sms' });
      expect(rep).toBeTruthy();
      expect(rep.name).toBe('David Ho');
      expect(rep.phone).toBe('+85298887777');
      expect(rep.quick_reply_verified).toBe(true);
    } finally {
      if (prevStrict === undefined) delete process.env.QUICK_REPLY_STRICT_HMAC;
      else process.env.QUICK_REPLY_STRICT_HMAC = prevStrict;
      if (prevSecret === undefined) delete process.env.QUICK_REPLY_HMAC_SECRET;
      else process.env.QUICK_REPLY_HMAC_SECRET = prevSecret;
    }
  });

  it('GAP-07 & GAP-14: TSP engine batches lookups and expires stale proxy reports (>6h) behind fresh passive telemetry', async () => {
    const now = Date.now();
    await collection('tsp_telemetry').insertMany([
      { subscriber_token: 'sub-stale-proxy', lat: 22.28, lng: 114.15, tower_id: 'T1', timestamp: new Date(now - 5 * 60 * 1000).toISOString() },
      { subscriber_token: 'sub-fresh-proxy', lat: 22.29, lng: 114.16, tower_id: 'T1', timestamp: new Date(now - 5 * 60 * 1000).toISOString() },
    ]);
    await collection('reports').insertMany([
      // Stale proxy (8 hours old) — MUST NOT override fresh 5m-ago passive telemetry
      { _id: crypto.randomUUID(), reported_for_user_id: 'sub-stale-proxy', reported_by: 'family', status: 'missing', created_at: now - 8 * 60 * 60 * 1000 },
      // Fresh proxy (10 min old) — MUST override passive telemetry as ACTIVE_EMERGENCY
      { _id: crypto.randomUUID(), reported_for_user_id: 'sub-fresh-proxy', reported_by: 'family', status: 'missing', created_at: now - 10 * 60 * 1000 },
    ]);

    await computeStatuses();
    const states = await getAllStates();
    const staleState = states.find((s) => s.subscriber_token === 'sub-stale-proxy');
    const freshState = states.find((s) => s.subscriber_token === 'sub-fresh-proxy');

    expect(staleState?.status).toBe('LIKELY_SAFE');
    expect(freshState?.status).toBe('ACTIVE_EMERGENCY');
  });

  it('GAP-10: purgeExpired purges expired records across reports, tsp_telemetry, tsp_inferred_states, closed missing_person_cases, and resolved incident_responses', async () => {
    const oldMs = Date.now() - 40 * 24 * 60 * 60 * 1000; // 40 days ago
    const oldDate = new Date(oldMs);
    const freshMs = Date.now() - 1 * 24 * 60 * 60 * 1000;

    await collection('reports').insertMany([
      { _id: 'rep-old-safe', status: 'safe', updated_at: oldMs },
      { _id: 'rep-old-distress', status: 'need_help', updated_at: oldMs }, // MUST NOT purge active distress
    ]);
    await collection('tsp_telemetry').insertMany([
      { _id: 'tel-old', subscriber_token: 's1', timestamp: oldDate },
      { _id: 'tel-new', subscriber_token: 's2', timestamp: new Date(freshMs) },
    ]);
    await collection('tsp_inferred_states').insertMany([
      { _id: 'inf-old', subscriber_token: 's1', updated_at: oldDate },
      { _id: 'inf-new', subscriber_token: 's2', updated_at: new Date(freshMs) },
    ]);
    await collection('missing_person_cases').insertMany([
      { _id: 'mp-old-closed', case_status: 'closed', updated_at: oldMs },
      { _id: 'mp-old-active', case_status: 'active', updated_at: oldMs }, // MUST NOT purge open case
    ]);
    await collection('incidents').insertMany([
      { _id: 'inc-old-res', status: 'resolved', resolved_at: oldMs },
      { _id: 'inc-active', status: 'active', resolved_at: null },
    ]);
    await collection('incident_responses').insertMany([
      { _id: 'ir-old', incident_id: 'inc-old-res', updated_at: oldMs },
      { _id: 'ir-active', incident_id: 'inc-active', updated_at: oldMs }, // MUST NOT purge active incident response
    ]);

    const res = await purgeExpired({ retentionDays: 30 });
    expect(res.purged).toBe(1);
    expect(res.tsp_telemetry).toBe(1);
    expect(res.tsp_inferred_states).toBe(1);
    expect(res.missing_person_cases).toBe(1);
    expect(res.incident_responses).toBe(1);

    expect(await collection('reports').countDocuments({ _id: 'rep-old-distress' })).toBe(1);
    expect(await collection('missing_person_cases').countDocuments({ _id: 'mp-old-active' })).toBe(1);
    expect(await collection('incident_responses').countDocuments({ _id: 'ir-active' })).toBe(1);
  });

  it('GAP-15: ReportSchema and upsertReport accept and persist location_precision metadata', async () => {
    const parsed = ReportSchema.safeParse({
      name: 'Fallback Citizen',
      status: 'need_help',
      lat: 22.3,
      lng: 114.1,
      location_precision: 'fallback',
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data.location_precision).toBe('fallback');

    const stored = await reportStore.upsertReport(parsed.data);
    const doc = await collection('reports').findOne({ _id: stored.id });
    expect(doc.location_precision).toBe('fallback');
  });
});
