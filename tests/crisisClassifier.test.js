import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import express from 'express';

const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { getGovToken } = require('../server/src/lib/authGuard');
const { SOCKET_EVENTS, GOV_ROOM } = require('../server/src/lib/socketEvents');
const realtimeService = require('../server/src/services/realtimeService');
const createDisastersRouter = require('../server/src/routes/disasters');
const crisisClassifier = require('../server/src/services/crisisClassifier');

const { evaluateQuadrant, classifyActiveDisasters, SLIDING_WINDOW_MS } = crisisClassifier;

const BASE_NOW = 1_766_400_000_000;
const GOV_TOKEN = getGovToken();

/** Helper: build a clean baseline snapshot for pure-function tests. */
function makeSnapshot(overrides = {}) {
  return {
    reports: [],
    activeHighRiskIncidents: 0,
    tspTowersTotal: 0,
    tspTowersDown: 0,
    tspInZoneTotal: 0,
    tspOutageCount: 0,
    tspHighRiskMissingCount: 0,
    frontlineHighRiskSignalCount: 0,
    ...overrides,
  };
}

/** Helper: build N distinct non-web safe reports inside the sliding window. */
function makeDistinctSafeReports(count, nowMs = BASE_NOW, ageMs = 60_000) {
  return Array.from({ length: count }, (_, i) => ({
    user_id: `u-safe-${i + 1}`,
    user_type: 'mobile',
    status: 'safe',
    severity: 0,
    medical_notes: null,
    source: 'app',
    relay_count: 0,
    updated_at: nowMs - ageMs,
    created_at: nowMs - ageMs,
  }));
}

describe('Phase 1 — crisisClassifier.evaluateQuadrant (Pure State Machine)', () => {
  it('defaults to CASE_1 (life_threat=true, INSUFFICIENT_DATA_SAFE_DEFAULT) when data is insufficient', () => {
    const res = evaluateQuadrant(makeSnapshot(), null, BASE_NOW);
    expect(res.quadrant).toBe('CASE_1');
    expect(res.life_threat).toBe(true);
    expect(res.connectivity).toBe('ONLINE');
    expect(res.is_default_conservative).toBe(true);
    expect(res.reason_codes).toContain('INSUFFICIENT_DATA_SAFE_DEFAULT');
  });

  it('requires >= 3 distinct non-web user_ids + zero high-risk + 2 consecutive cycles to auto-downgrade Axis A', () => {
    // 3 reports from the SAME user_id must NOT qualify
    const sameUserReports = [1, 2, 3].map(() => ({
      user_id: 'same-user',
      user_type: 'mobile',
      status: 'safe',
      source: 'app',
      relay_count: 0,
      updated_at: BASE_NOW - 10_000,
    }));
    const rSame1 = evaluateQuadrant(makeSnapshot({ reports: sameUserReports }), null, BASE_NOW);
    const rSame2 = evaluateQuadrant(makeSnapshot({ reports: sameUserReports }), rSame1, BASE_NOW + 30_000);
    expect(rSame2.life_threat).toBe(true);
    expect(rSame2.is_default_conservative).toBe(true);

    // 3 distinct web-proxy reports must NOT qualify
    const webReports = makeDistinctSafeReports(3, BASE_NOW).map((r) => ({ ...r, user_type: 'web' }));
    const rWeb1 = evaluateQuadrant(makeSnapshot({ reports: webReports }), null, BASE_NOW);
    const rWeb2 = evaluateQuadrant(makeSnapshot({ reports: webReports }), rWeb1, BASE_NOW + 30_000);
    expect(rWeb2.life_threat).toBe(true);

    // 3 distinct mobile safe reports: cycle 1 stays life_threat=true (pending 2nd cycle)
    const safe3 = makeDistinctSafeReports(3, BASE_NOW);
    const c1 = evaluateQuadrant(makeSnapshot({ reports: safe3 }), null, BASE_NOW);
    expect(c1.life_threat).toBe(true);
    expect(c1.quadrant).toBe('CASE_1');

    // Cycle 2 consecutive stable -> downgrades to life_threat=false (CASE_3)
    const c2 = evaluateQuadrant(makeSnapshot({ reports: safe3 }), c1, BASE_NOW + 30_000);
    expect(c2.life_threat).toBe(false);
    expect(c2.quadrant).toBe('CASE_3');
    expect(c2.is_default_conservative).toBe(false);

    // Re-escalation on a single injured report is IMMEDIATE (1 cycle)
    const withInjured = [...safe3, {
      user_id: 'u-inj',
      user_type: 'mobile',
      status: 'injured',
      source: 'app',
      relay_count: 0,
      updated_at: BASE_NOW + 50_000,
    }];
    const c3 = evaluateQuadrant(makeSnapshot({ reports: withInjured }), c2, BASE_NOW + 60_000);
    expect(c3.life_threat).toBe(true);
    expect(c3.quadrant).toBe('CASE_1');
  });

  it('blocks Axis A downgrade on ANY high-risk indicator (keywords, severity>=4, incidents, deceased/missing/verified_missing, TSP HIGH_RISK_MISSING, frontlineHighRiskSignalCount)', () => {
    const safe3 = makeDistinctSafeReports(3, BASE_NOW);

    const blockers = [
      { label: 'keyword 濃煙', snap: makeSnapshot({ reports: [...safe3, { user_id: 'u4', user_type: 'mobile', status: 'need_help', medical_notes: '樓梯充滿濃煙', source: 'app', updated_at: BASE_NOW }] }) },
      { label: 'severity >= 4', snap: makeSnapshot({ reports: [...safe3, { user_id: 'u4', user_type: 'mobile', status: 'need_help', severity: 4, source: 'app', updated_at: BASE_NOW }] }) },
      { label: 'active high-risk incident', snap: makeSnapshot({ reports: safe3, activeHighRiskIncidents: 1 }) },
      { label: 'deceased report', snap: makeSnapshot({ reports: [...safe3, { user_id: 'u4', user_type: 'mobile', status: 'deceased', source: 'app', updated_at: BASE_NOW }] }) },
      { label: 'missing report', snap: makeSnapshot({ reports: [...safe3, { user_id: 'u4', user_type: 'mobile', status: 'missing', source: 'app', updated_at: BASE_NOW }] }) },
      { label: 'verified_missing report', snap: makeSnapshot({ reports: [...safe3, { user_id: 'u4', user_type: 'mobile', status: 'verified_missing', source: 'app', updated_at: BASE_NOW }] }) },
      { label: 'TSP HIGH_RISK_MISSING', snap: makeSnapshot({ reports: safe3, tspHighRiskMissingCount: 1 }) },
      { label: 'Phase 2 frontlineHighRiskSignalCount > 0', snap: makeSnapshot({ reports: safe3, frontlineHighRiskSignalCount: 1 }) },
    ];

    for (const { label, snap } of blockers) {
      const c1 = evaluateQuadrant(snap, null, BASE_NOW);
      const c2 = evaluateQuadrant(snap, c1, BASE_NOW + 30_000);
      expect(c2.life_threat, `blocker failed: ${label}`).toBe(true);
    }
  });

  it('enforces Axis B 10-15m sliding window + >=3 sample floor for Mesh/SMS, 0-sample tower/outage escalation, and 2-cycle safe hysteresis recovery', () => {
    expect(SLIDING_WINDOW_MS).toBeGreaterThanOrEqual(10 * 60 * 1000);
    expect(SLIDING_WINDOW_MS).toBeLessThanOrEqual(15 * 60 * 1000);

    // Only 2 recent SMS reports (100% non-direct, but < 3 sample floor) -> stays ONLINE
    const twoSms = [1, 2].map((i) => ({
      user_id: `u-sms-${i}`, user_type: 'mobile', status: 'need_help',
      source: '1-tap-sms', relay_count: 0, updated_at: BASE_NOW - 60_000,
    }));
    const rTwoSms = evaluateQuadrant(makeSnapshot({ reports: twoSms }), null, BASE_NOW);
    expect(rTwoSms.connectivity).toBe('ONLINE');

    // 3 recent reports with 2 Mesh/SMS (66.7% >= 50%) -> IMMEDIATE DEGRADED_OFFLINE (CASE_2)
    const threeFallback = [
      ...twoSms,
      { user_id: 'u-app-1', user_type: 'mobile', status: 'need_help', source: 'app', relay_count: 0, updated_at: BASE_NOW - 30_000 },
    ];
    const rDegraded = evaluateQuadrant(makeSnapshot({ reports: threeFallback }), null, BASE_NOW);
    expect(rDegraded.connectivity).toBe('DEGRADED_OFFLINE');
    expect(rDegraded.quadrant).toBe('CASE_2');

    // Old Mesh/SMS reports outside sliding window do NOT keep it stuck once recovered
    const oldMesh = [1, 2, 3, 4].map((i) => ({
      user_id: `u-old-${i}`, user_type: 'mobile', status: 'need_help',
      source: 'app', relay_count: 2, updated_at: BASE_NOW - SLIDING_WINDOW_MS - 60_000,
    }));
    const freshApp = [1, 2, 3].map((i) => ({
      user_id: `u-fresh-${i}`, user_type: 'mobile', status: 'need_help',
      source: 'app', relay_count: 0, updated_at: BASE_NOW - 30_000,
    }));
    // Recovery cycle 1 -> still DEGRADED_OFFLINE (needs 2 consecutive cycles)
    const rec1 = evaluateQuadrant(makeSnapshot({ reports: [...oldMesh, ...freshApp] }), rDegraded, BASE_NOW + 30_000);
    expect(rec1.connectivity).toBe('DEGRADED_OFFLINE');
    // Recovery cycle 2 -> now ONLINE
    const rec2 = evaluateQuadrant(makeSnapshot({ reports: [...oldMesh, ...freshApp] }), rec1, BASE_NOW + 60_000);
    expect(rec2.connectivity).toBe('ONLINE');

    // Tower DOWN >= 30% triggers DEGRADED_OFFLINE immediately with 0 reports
    const rTowerDown = evaluateQuadrant(makeSnapshot({ tspTowersTotal: 10, tspTowersDown: 3 }), null, BASE_NOW);
    expect(rTowerDown.connectivity).toBe('DEGRADED_OFFLINE');

    // Hovering in hysteresis deadband (20% tower down: > 15% and < 30%) stays DEGRADED_OFFLINE indefinitely
    const deadband1 = evaluateQuadrant(makeSnapshot({ tspTowersTotal: 10, tspTowersDown: 2 }), rTowerDown, BASE_NOW + 30_000);
    const deadband2 = evaluateQuadrant(makeSnapshot({ tspTowersTotal: 10, tspTowersDown: 2 }), deadband1, BASE_NOW + 60_000);
    expect(deadband2.connectivity).toBe('DEGRADED_OFFLINE');

    // Dropping into safe band (10% tower down <= 15%) recovers after 2 consecutive cycles
    const safeBand1 = evaluateQuadrant(makeSnapshot({ tspTowersTotal: 10, tspTowersDown: 1 }), deadband2, BASE_NOW + 90_000);
    expect(safeBand1.connectivity).toBe('DEGRADED_OFFLINE');
    const safeBand2 = evaluateQuadrant(makeSnapshot({ tspTowersTotal: 10, tspTowersDown: 1 }), safeBand1, BASE_NOW + 120_000);
    expect(safeBand2.connectivity).toBe('ONLINE');

    // TSP area outage >= 50% triggers DEGRADED_OFFLINE immediately with 0 reports
    const rOutage = evaluateQuadrant(makeSnapshot({ tspInZoneTotal: 10, tspOutageCount: 5 }), null, BASE_NOW);
    expect(rOutage.connectivity).toBe('DEGRADED_OFFLINE');
  });

  it('supports independent per-axis manual_override and classifies CRITICAL vs WARNING override_drift', () => {
    const safe3 = makeDistinctSafeReports(3, BASE_NOW);
    // Base state with Axis A overridden to false, Axis B NOT overridden (auto)
    const prev = {
      quadrant: 'CASE_3',
      life_threat: false,
      connectivity: 'ONLINE',
      manual_override: { life_threat: false, connectivity: null, reason: 'Commander confirmed trapped only', updated_at: BASE_NOW - 10_000 },
      auto_evaluated: { quadrant: 'CASE_3', life_threat: false, connectivity: 'ONLINE' },
      _hysteresis: { axis_a_safe_cycles: 2, axis_b_online_cycles: 2 },
    };

    // Axis B degrades via tower DOWN while Axis A stays manually locked to false ->
    // effective becomes CASE_4 (manual life_threat=false + auto DEGRADED_OFFLINE),
    // AND an injured report arrives so auto_evaluated.life_threat=true -> CRITICAL drift!
    const snapWorse = makeSnapshot({
      reports: [...safe3, { user_id: 'u-inj', user_type: 'mobile', status: 'injured', source: 'app', updated_at: BASE_NOW }],
      tspTowersTotal: 10,
      tspTowersDown: 4,
    });
    const rCrit = evaluateQuadrant(snapWorse, prev, BASE_NOW);
    expect(rCrit.life_threat).toBe(false); // manual_override NEVER overwritten
    expect(rCrit.connectivity).toBe('DEGRADED_OFFLINE'); // Axis B stays auto
    expect(rCrit.quadrant).toBe('CASE_4');
    expect(rCrit.auto_evaluated.life_threat).toBe(true);
    expect(rCrit.override_drift.detected).toBe(true);
    expect(rCrit.override_drift.severity).toBe('CRITICAL');

    // Optimistic conflict: commander locks life_threat=true, while auto_evaluated stabilizes to false -> WARNING drift
    const prevLockedHigh = {
      quadrant: 'CASE_1',
      life_threat: true,
      connectivity: 'ONLINE',
      manual_override: { life_threat: true, connectivity: null, reason: 'Hold high alert', updated_at: BASE_NOW - 60_000 },
      auto_evaluated: { quadrant: 'CASE_1', life_threat: true, connectivity: 'ONLINE' },
      _hysteresis: { axis_a_safe_cycles: 1, axis_b_online_cycles: 2 },
    };
    const rWarn = evaluateQuadrant(makeSnapshot({ reports: safe3 }), prevLockedHigh, BASE_NOW);
    expect(rWarn.life_threat).toBe(true); // manual lock kept
    expect(rWarn.auto_evaluated.life_threat).toBe(false);
    expect(rWarn.override_drift.detected).toBe(true);
    expect(rWarn.override_drift.severity).toBe('WARNING');

    // Clearing override restores auto-evaluated value and clears drift
    const clearedPrev = { ...rWarn, manual_override: null };
    const rCleared = evaluateQuadrant(makeSnapshot({ reports: safe3 }), clearedPrev, BASE_NOW + 30_000);
    expect(rCleared.life_threat).toBe(false);
    expect(rCleared.quadrant).toBe('CASE_3');
    expect(rCleared.override_drift.detected).toBe(false);
  });
});

describe('Phase 1 — DB Integration, API Security & Gov Socket Room Isolation', () => {
  let server;
  let io;
  let baseUrl;
  let port;

  beforeAll(async () => {
    await setup();
    const app = express();
    app.use(express.json());
    server = http.createServer(app);
    io = realtimeService.initSocketIO(server, null);
    app.set('io', io);
    app.use('/api/disasters', createDisastersRouter(io));

    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        baseUrl = `http://127.0.0.1:${port}`;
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
      collection('disasters').deleteMany({}),
      collection('reports').deleteMany({}),
      collection('incidents').deleteMany({}),
      collection('tsp_towers').deleteMany({}),
      collection('tsp_inferred_states').deleteMany({}),
      collection('audit_logs').deleteMany({}),
    ]);
  });

  it('does not append duplicate quadrant_history or spam sockets when unchanged, and isolates per-disaster DB errors', async () => {
    await collection('disasters').insertMany([
      { _id: 'dis-ok-1', type: 'fire', active: true, lat: 22.2804, lng: 114.1598, radius_km: 2, started_at: BASE_NOW },
      { _id: 'dis-bad', type: 'flood', active: true, lat: 22.35, lng: 114.15, radius_km: 2, started_at: BASE_NOW },
    ]);

    const emitSpy = vi.fn();
    const fakeIo = { to: vi.fn(() => ({ emit: emitSpy })) };

    // First pass: classifies dis-ok-1 -> CASE_1
    await classifyActiveDisasters(fakeIo, { nowMs: BASE_NOW });
    const d1After1 = await collection('disasters').findOne({ _id: 'dis-ok-1' });
    expect(d1After1.classification.quadrant).toBe('CASE_1');
    const histLen1 = (d1After1.quadrant_history || []).length;
    const emitCount1 = emitSpy.mock.calls.length;

    // Second pass with identical state: NO duplicate history entry and NO duplicate socket broadcast
    await classifyActiveDisasters(fakeIo, { nowMs: BASE_NOW + 30_000 });
    const d1After2 = await collection('disasters').findOne({ _id: 'dis-ok-1' });
    expect((d1After2.quadrant_history || []).length).toBe(histLen1);
    expect(emitSpy.mock.calls.length).toBe(emitCount1);

    // Fault isolation: inject failure for dis-bad, verify dis-ok-1 still succeeds
    await collection('tsp_towers').insertOne({ tower_id: 'T-HSBC', status: 'DOWN', lat: 22.2804, lng: 114.1598 });
    const results = await classifyActiveDisasters(fakeIo, {
      nowMs: BASE_NOW + 60_000,
      _testFailDisasterId: 'dis-bad',
    });
    expect(results.errors).toBe(1);
    expect(results.evaluated).toBe(1);
    const d1After3 = await collection('disasters').findOne({ _id: 'dis-ok-1' });
    expect(d1After3.classification.quadrant).toBe('CASE_2');
    expect(fakeIo.to).toHaveBeenCalledWith(GOV_ROOM);
  });

  it('enforces authGuard, Zod validation, independent override, and audit_logs on GET/PATCH /api/disasters/:id/classification', async () => {
    await collection('disasters').insertOne({
      _id: 'dis-api-1',
      type: 'fire',
      active: true,
      lat: 22.2804,
      lng: 114.1598,
      radius_km: 2,
      started_at: BASE_NOW,
    });

    // Unauthenticated GET & PATCH -> 401
    const unauthGet = await fetch(`${baseUrl}/api/disasters/dis-api-1/classification`);
    expect(unauthGet.status).toBe(401);

    const unauthPatch = await fetch(`${baseUrl}/api/disasters/dis-api-1/classification`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ life_threat: false }),
    });
    expect(unauthPatch.status).toBe(401);

    // Invalid token -> 401
    const badPatch = await fetch(`${baseUrl}/api/disasters/dis-api-1/classification`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer WRONG-TOKEN' },
      body: JSON.stringify({ life_threat: false }),
    });
    expect(badPatch.status).toBe(401);

    // Invalid payload -> 400
    const badBody = await fetch(`${baseUrl}/api/disasters/dis-api-1/classification`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
      body: JSON.stringify({ connectivity: 'INVALID_VALUE' }),
    });
    expect(badBody.status).toBe(400);

    // Valid PATCH overriding Axis A only
    const okPatch = await fetch(`${baseUrl}/api/disasters/dis-api-1/classification`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GOV_TOKEN}` },
      body: JSON.stringify({ life_threat: false, reason: 'On-scene fire chief confirmed no injuries' }),
    });
    expect(okPatch.status).toBe(200);
    const patchJson = await okPatch.json();
    expect(patchJson.ok).toBe(true);
    expect(patchJson.data.classification.life_threat).toBe(false);
    expect(patchJson.data.classification.manual_override.life_threat).toBe(false);
    expect(patchJson.data.classification.manual_override.connectivity).toBeNull();

    // Audit log recorded
    const audits = await collection('audit_logs').find({ entity_id: 'dis-api-1' }).toArray();
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(audits.some((a) => a.action === 'disaster.classification.override')).toBe(true);

    // Authenticated GET on brand-new disaster (before 30s loop) safely returns CASE_1 conservative default
    await collection('disasters').insertOne({
      _id: 'dis-fresh-1',
      type: 'landslide',
      active: true,
      lat: 22.271,
      lng: 114.150,
      radius_km: 1,
      started_at: BASE_NOW,
    });
    const freshGet = await fetch(`${baseUrl}/api/disasters/dis-fresh-1/classification`, {
      headers: { Authorization: `Bearer ${GOV_TOKEN}` },
    });
    expect(freshGet.status).toBe(200);
    const freshJson = await freshGet.json();
    expect(freshJson.data.classification.quadrant).toBe('CASE_1');
    expect(freshJson.data.classification.is_default_conservative).toBe(true);

    // Authenticated GET returns classification + history
    const okGet = await fetch(`${baseUrl}/api/disasters/dis-api-1/classification`, {
      headers: { Authorization: `Bearer ${GOV_TOKEN}` },
    });
    expect(okGet.status).toBe(200);
    const getJson = await okGet.json();
    expect(getJson.data.classification.quadrant).toBe('CASE_3');
  });

  it('isolates disaster:quadrant_changed strictly to authenticated gov Socket room (never public all room)', async () => {
    const { io: Client } = await import('../web/node_modules/socket.io-client/build/esm/index.js').catch(async () => import('socket.io-client'));

    const publicClient = Client(baseUrl, { transports: ['websocket'] });
    const badGovClient = Client(baseUrl, { transports: ['websocket'] });
    const goodGovClient = Client(baseUrl, { transports: ['websocket'] });

    await Promise.all([
      new Promise((r) => publicClient.on('connect', r)),
      new Promise((r) => badGovClient.on('connect', r)),
      new Promise((r) => goodGovClient.on('connect', r)),
    ]);

    const badAck = await new Promise((resolve) => {
      badGovClient.emit(SOCKET_EVENTS.REGISTER_GOV, { token: 'BAD-TOKEN' }, resolve);
    });
    expect(badAck.ok).toBe(false);

    const emptyAck = await new Promise((resolve) => {
      badGovClient.emit(SOCKET_EVENTS.REGISTER_GOV, { token: '   ' }, resolve);
    });
    expect(emptyAck.ok).toBe(false);

    const goodAck = await new Promise((resolve) => {
      goodGovClient.emit(SOCKET_EVENTS.REGISTER_GOV, { token: GOV_TOKEN }, resolve);
    });
    expect(goodAck.ok).toBe(true);

    const publicReceived = [];
    const badGovReceived = [];
    const goodGovReceived = [];

    publicClient.on(SOCKET_EVENTS.DISASTER_QUADRANT_CHANGED, (p) => publicReceived.push(p));
    badGovClient.on(SOCKET_EVENTS.DISASTER_QUADRANT_CHANGED, (p) => badGovReceived.push(p));
    const goodPromise = new Promise((resolve) => {
      goodGovClient.on(SOCKET_EVENTS.DISASTER_QUADRANT_CHANGED, (p) => {
        goodGovReceived.push(p);
        resolve(p);
      });
    });

    realtimeService.broadcastQuadrantChanged(io, {
      disaster_id: 'dis-sock-1',
      from: 'CASE_1',
      to: 'CASE_2',
      classification: { quadrant: 'CASE_2' },
    });

    await goodPromise;
    // Give public / bad sockets a brief window to confirm they received NOTHING
    await new Promise((r) => setTimeout(r, 100));

    expect(goodGovReceived.length).toBe(1);
    expect(goodGovReceived[0].to).toBe('CASE_2');
    expect(publicReceived.length).toBe(0);
    expect(badGovReceived.length).toBe(0);

    publicClient.disconnect();
    badGovClient.disconnect();
    goodGovClient.disconnect();
  });
});
