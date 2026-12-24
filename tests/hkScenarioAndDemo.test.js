import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const express = require('express');
const { setup } = require('../server/src/db/setup');
const { getDb, collection, closeDb } = require('../server/src/db/mongo');
const { replaceEmergencyData, EMERGENCY_COLLECTIONS } = require('../server/src/services/hkScenarioBuilder');
const createDemoRouter = require('../server/src/routes/admin/demo');
const createReportsRouter = require('../server/src/routes/reports');
const createDangerZonesRouter = require('../server/src/routes/dangerZones');
const createQuickReplyRouter = require('../server/src/routes/quickReply');
const { DEFAULT_GOV_TOKEN } = require('../server/src/lib/authGuard');
const crypto = require('crypto');

let server;
let base;
let origDemoMode;
const emittedEvents = [];

beforeAll(async () => {
  origDemoMode = process.env.DEMO_MODE;
  await setup();

  const mockIo = {
    to: () => ({
      emit: (event, payload) => {
        emittedEvents.push({ event, payload });
      },
    }),
    emit: (event, payload) => {
      emittedEvents.push({ event, payload });
    },
    fetchSockets: async () => [],
  };

  const app = express();
  app.use(express.json());
  app.set('io', mockIo);
  app.use('/api/admin/demo', createDemoRouter());
  app.use('/api/reports', createReportsRouter(mockIo));
  app.use('/api/zones', createDangerZonesRouter());
  app.use('/api/quick-reply', createQuickReplyRouter());
  app.use((err, req, res, _next) => {
    res.status(500).json({ error: err.message });
  });

  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await Promise.all([
    ...EMERGENCY_COLLECTIONS.map((col) => collection(col).deleteMany({})),
    collection('audit_logs').deleteMany({ rescuerId: 'demo-panel' }),
    collection('users').deleteOne({ _id: 'hk-test-user-1' }),
    collection('account_links').deleteOne({ _id: 'hk-test-link-1' }),
  ]);
  process.env.DEMO_MODE = origDemoMode;
  if (server) await new Promise((r) => server.close(r));
  await closeDb();
});

async function seedPreservedUser() {
  await collection('users').updateOne(
    { _id: 'hk-test-user-1' },
    {
      $set: {
        name: 'Test Preserved Citizen',
        phone: '+85298887777',
        role: 'citizen',
        gender: 'female',
        personal_id: 'A1234563',
        created_at: 1000,
      },
    },
    { upsert: true }
  );
  await collection('account_links').updateOne(
    { _id: 'hk-test-link-1' },
    {
      $set: {
        user_a_id: 'hk-test-user-1',
        user_b_id: 'hk-test-user-2',
        status: 'confirmed',
        created_at: 1000,
      },
    },
    { upsert: true }
  );
}

describe('HK 3-Case Scenarios & Upgraded Demo Control Panel', () => {
  it('blocks /api/admin/demo/* with 403 when DEMO_MODE !== true', async () => {
    process.env.DEMO_MODE = 'false';
    const res = await fetch(`${base}/api/admin/demo/state`);
    expect(res.status).toBe(403);
  });

  it('replaceEmergencyData wipes emergency rows while preserving users & links', async () => {
    await seedPreservedUser();
    await collection('reports').insertOne({
      _id: 'old-stale-report',
      name: 'Old Stale',
      status: 'safe',
      lat: 22.3,
      lng: 114.1,
      created_at: 1000,
      updated_at: 1000,
    });

    const summary = await replaceEmergencyData(getDb(), { scenario: 'all', io: null });

    expect(summary.disasters).toBe(4);
    expect(summary.reports).toBeGreaterThanOrEqual(30);
    expect(summary.dangerGrids).toBeGreaterThan(0);

    // Old emergency report removed
    expect(await collection('reports').findOne({ _id: 'old-stale-report' })).toBeNull();
    // Preserved user + link remain untouched
    expect(await collection('users').findOne({ _id: 'hk-test-user-1' })).not.toBeNull();
    expect(await collection('account_links').findOne({ _id: 'hk-test-link-1' })).not.toBeNull();

    // Case 1 HSBC polygons & floor_num
    const hsbc = await collection('disasters').findOne({ _id: 'hk-case1-hsbc-fire' });
    expect(hsbc.lat).toBeCloseTo(22.28, 3);
    expect(hsbc.affected_zone.length).toBeGreaterThanOrEqual(3);
    const floorReport = await collection('reports').findOne({ disaster_id: 'hk-case1-hsbc-fire', floor: '22/F' });
    expect(floorReport.floor_num).toBe(22);

    // Case 2 Shing Mun DOWN towers -> UNRESPONSIVE + mesh reports
    const westTower = await collection('tsp_towers').findOne({ tower_id: 'TOWER-SM-WEST' });
    expect(westTower.status).toBe('DOWN');
    const meshCount = await collection('reports').countDocuments({ disaster_id: 'hk-case2-shingmun-landslide', source: 'mesh' });
    expect(meshCount).toBeGreaterThanOrEqual(60);
    const unrespCount = await collection('tsp_inferred_states').countDocuments({ status: 'UNRESPONSIVE' });
    expect(unrespCount).toBeGreaterThanOrEqual(24);
    expect(floorReport.floor_x).toBeGreaterThan(0);
    expect(floorReport.floor_y).toBeGreaterThan(0);
    expect(floorReport.floor_zone).toBeTruthy();

    // Case 3 Ap Lei Chau 3D building present alongside HSBC
    const alcFloorCount = await collection('reports').countDocuments({ disaster_id: 'hk-case3-tsunami-south-hk', floor_num: { $ne: null } });
    expect(alcFloorCount).toBeGreaterThanOrEqual(40);

    // Case 3 Both typhoon and tsunami active with coastal polygon + HIGH_RISK_MISSING
    const tsunami = await collection('disasters').findOne({ _id: 'hk-case3-tsunami-south-hk' });
    expect(tsunami.affected_zone.length).toBeGreaterThanOrEqual(10);
    const highRiskCount = await collection('tsp_inferred_states').countDocuments({ status: 'HIGH_RISK_MISSING' });
    expect(highRiskCount).toBeGreaterThanOrEqual(6);
  });

  it('supports live demo panel mutations, tower toggle, mesh burst, 2.5D clearance, CFR, and phone-session auth', async () => {
    process.env.DEMO_MODE = 'true';
    await seedPreservedUser();

    // GET /state
    const stateRes = await fetch(`${base}/api/admin/demo/state`);
    expect(stateRes.status).toBe(200);
    const stateJson = await stateRes.json();
    expect(stateJson.ok).toBe(true);
    expect(stateJson.data.disasters.length).toBe(4);
    expect(stateJson.data.users.some((u) => u.access_token_hash !== undefined)).toBe(false);

    // POST /report mutation
    const mutRes = await fetch(`${base}/api/admin/demo/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'hk-c1-report-05',
        status: 'rescued',
        floor: '18/F',
        source: 'app',
      }),
    });
    expect(mutRes.status).toBe(200);
    expect((await mutRes.json()).data.status).toBe('rescued');

    // PATCH /disaster/:id
    const disRes = await fetch(`${base}/api/admin/demo/disaster/hk-case1-hsbc-fire`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: false, severity: 3 }),
    });
    expect(disRes.status).toBe(200);
    const disJson = await disRes.json();
    expect(disJson.data.active).toBe(false);
    expect(disJson.data.severity).toBe(3);

    // POST /tower UP/DOWN toggle
    const twRes = await fetch(`${base}/api/admin/demo/tower`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tower_id: 'TOWER-SM-WEST', status: 'UP' }),
    });
    expect(twRes.status).toBe(200);
    expect((await twRes.json()).data.tower.status).toBe('UP');

    // POST /sim-mesh-burst
    const burstRes = await fetch(`${base}/api/admin/demo/sim-mesh-burst`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario: 'case2', count: 3 }),
    });
    expect(burstRes.status).toBe(200);
    expect((await burstRes.json()).data.inserted).toBe(3);

    // POST /clear-zone partial floor clearance on HSBC grid
    const hsbcReport = await collection('reports').findOne({ disaster_id: 'hk-case1-hsbc-fire' });
    const grids = await collection('danger_grid_cache').find({ danger_score: { $gt: 0 } }).toArray();
    const hsbcGrid = grids.find((g) => Math.abs(g.center_lat - hsbcReport.lat) < 0.005 && Math.abs(g.center_lng - hsbcReport.lng) < 0.005);
    expect(hsbcGrid).toBeDefined();

    const clrRes = await fetch(`${base}/api/admin/demo/clear-zone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tileId: hsbcGrid.grid_id, floor_from: 18, floor_to: 22 }),
    });
    expect(clrRes.status).toBe(200);
    expect((await clrRes.json()).data.status).toBe('PARTIALLY_CLEARED');

    // POST /cfr trigger & resolve
    const cfrTrig = await fetch(`${base}/api/admin/demo/cfr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'trigger', preset: 'shingmun' }),
    });
    expect(cfrTrig.status).toBe(200);
    const incId = (await cfrTrig.json()).data.incident.id;

    const cfrRes = await fetch(`${base}/api/admin/demo/cfr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resolve', incident_id: incId }),
    });
    expect(cfrRes.status).toBe(200);

    // POST /phone-session mints real Bearer token accepted by POST /api/reports
    const psRes = await fetch(`${base}/api/admin/demo/phone-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'hk-test-user-1' }),
    });
    expect(psRes.status).toBe(200);
    const { accessToken, user } = (await psRes.json()).data;
    expect(user.id).toBe('hk-test-user-1');
    expect(typeof accessToken).toBe('string');

    const reportViaPhone = await fetch(`${base}/api/reports`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        name: user.name,
        status: 'need_help',
        lat: 22.2800,
        lng: 114.1594,
        floor: '25/F',
        reported_by: 'self',
        user_type: 'mobile',
      }),
    });
    expect(reportViaPhone.status).toBe(201);
  });

  it('computes TSP risk/confidence scores, mass-outage heuristic, and returns heatmap counts + floor_summary', async () => {
    process.env.DEMO_MODE = 'true';

    // 1. Out-of-zone GPS protects silent phone from false missing alert
    const outRes = await fetch(`${base}/api/admin/demo/tsp-sim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inside_zone: false, tower_status: 'UP', silent_minutes: 150, reply_status: 'none' }),
    });
    expect(outRes.status).toBe(200);
    const outData = (await outRes.json()).data;
    expect(outData.status).toBe('LIKELY_SAFE');
    expect(outData.reason).toBe('GPS_OUT_OF_ZONE');
    expect(outData.risk_score).toBe(15);
    expect(outData.confidence_score).toBe(85);
    expect(Array.isArray(outData.breakdown)).toBe(true);

    // 2. Tower DOWN caps risk score at 25 (blind zone protection)
    const downRes = await fetch(`${base}/api/admin/demo/tsp-sim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inside_zone: true, tower_status: 'DOWN', silent_minutes: 150, reply_status: 'none' }),
    });
    expect(downRes.status).toBe(200);
    const downData = (await downRes.json()).data;
    expect(downData.status).toBe('UNRESPONSIVE');
    expect(downData.reason).toBe('TOWER_DOWN_BLIND_ZONE');
    expect(downData.risk_score).toBe(25);

    // 3. Direct Safe override -> 100% confidence, 0% risk
    const safeRes = await fetch(`${base}/api/admin/demo/tsp-sim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inside_zone: true, tower_status: 'UP', silent_minutes: 150, reply_status: 'safe' }),
    });
    expect(safeRes.status).toBe(200);
    const safeData = (await safeRes.json()).data;
    expect(safeData.status).toBe('CONFIRMED_SAFE');
    expect(safeData.reason).toBe('DIRECT_SAFE_OVERRIDE');
    expect(safeData.confidence_score).toBe(100);
    expect(safeData.risk_score).toBe(0);

    // 4. Mass outage (>=70% & >=5 silent on UP tower) triggers AREA_OUTAGE_SUSPECTED
    const moRes = await fetch(`${base}/api/admin/demo/mass-outage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tower_id: 'TOWER-SOUTH-ABERDEEN', count: 8, clear: false }),
    });
    expect(moRes.status).toBe(200);
    expect((await moRes.json()).data.areaOutageCount).toBeGreaterThanOrEqual(8);

    // Clear mass outage
    const moClr = await fetch(`${base}/api/admin/demo/mass-outage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tower_id: 'TOWER-SOUTH-ABERDEEN', clear: true }),
    });
    expect(moClr.status).toBe(200);

    // 5. GET /api/zones/heatmap exposes status, counts, and floor_summary
    const hmRes = await fetch(`${base}/api/zones/heatmap`);
    expect(hmRes.status).toBe(200);
    const hmData = (await hmRes.json()).data;
    expect(hmData.length).toBeGreaterThan(0);
    const withFloors = hmData.find((g) => Array.isArray(g.floor_summary) && g.floor_summary.length > 0);
    expect(withFloors).toBeDefined();
    expect(withFloors.counts).toHaveProperty('distress');
    expect(withFloors.counts).toHaveProperty('missing');
    expect(withFloors.counts).toHaveProperty('proxy');
    expect(withFloors.counts).toHaveProperty('safe');
  });

  it('live-syncs Case 1, Case 2, and Case 3 reports (safe/injured/need_help/mesh/sms) to /gov rescue, /status people & stats, heatmap, and Socket.IO', async () => {
    process.env.DEMO_MODE = 'true';
    await seedPreservedUser();
    await replaceEmergencyData(getDb(), { scenario: 'all', io: null });

    const psRes = await fetch(`${base}/api/admin/demo/phone-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'hk-test-user-1' }),
    });
    const { accessToken, user } = (await psRes.json()).data;

    // 1. Case 1 (HSBC) — citizen reports injured via POST /api/reports
    emittedEvents.length = 0;
    const c1Id = crypto.randomUUID();
    const c1Res = await fetch(`${base}/api/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        id: c1Id,
        name: user.name,
        status: 'injured',
        lat: 22.2800,
        lng: 114.1594,
        floor: '28/F',
        medical_notes: 'Case 1 live sync test injury',
        disaster_id: 'hk-case1-hsbc-fire',
        user_type: 'mobile',
      }),
    });
    expect(c1Res.status).toBe(201);
    expect(emittedEvents.some((e) => e.event === 'stats_update')).toBe(true);

    // 2. Case 2 (Shing Mun Tunnel) — Mesh batch-relay need_help
    emittedEvents.length = 0;
    const c2Id = crypto.randomUUID();
    const c2Res = await fetch(`${base}/api/reports/batch-relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        relayId: crypto.randomUUID(),
        reports: [{
          originalPayload: {
            reportId: c2Id,
            timestamp: new Date().toISOString(),
            status: 'need_help',
            lat: 22.3788,
            lng: 114.1587,
          },
          signature: 'valid_sig',
        }],
      }),
    });
    expect(c2Res.status).toBe(201);
    expect(emittedEvents.some((e) => e.event === 'stats_update')).toBe(true);

    // 3. Case 3 (South HK Island) — 1-Tap SMS safe reply
    emittedEvents.length = 0;
    const c3Res = await fetch(`${base}/api/quick-reply/hk-test-user-1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'SAFE',
        lat: 22.2439,
        lng: 114.1552,
        additional_info: 'Case 3 safe via 1-Tap SMS',
      }),
    });
    expect(c3Res.status).toBe(200);
    const c3Id = (await c3Res.json()).data.id;
    expect(emittedEvents.some((e) => e.event === 'stats_update')).toBe(true);

    // Verify /gov rescue view immediately contains all 3 reports with accurate status & provenance
    const rescueRes = await fetch(`${base}/api/reports/rescue?lat=22.3193&lng=114.1694&radius=1000`, {
      headers: { Authorization: `Bearer ${DEFAULT_GOV_TOKEN}` },
    });
    expect(rescueRes.status).toBe(200);
    const rescueRows = (await rescueRes.json()).data;
    const r1 = rescueRows.find((r) => r.id === c1Id);
    const r2 = rescueRows.find((r) => r.id === c2Id);
    const r3 = rescueRows.find((r) => r.id === c3Id);
    expect(r1?.status).toBe('injured');
    expect(r1?.floor).toBe('28/F');
    expect(r2?.status).toBe('need_help');
    expect(r2?.source).toBe('mesh');
    expect(r3?.status).toBe('safe');
    expect(r3?.source).toBe('1-tap-sms');
    expect(r3?.name).toBe('Test Preserved Citizen');

    // Verify /status Reported People immediately shows latest reports (including Mesh & 1-Tap SMS) at top
    const peopleRes = await fetch(`${base}/api/reports/people?limit=10&offset=0`);
    expect(peopleRes.status).toBe(200);
    const peopleRows = (await peopleRes.json()).data;
    expect(peopleRows[0].name).toBe('Test Preserved Citizen');
    expect(peopleRows[0].status).toBe('safe');
    expect(peopleRows.some((p) => p.id === c2Id && p.status === 'need_help')).toBe(true);

    // Verify /status aggregate stats match live updates
    const statsRes = await fetch(`${base}/api/reports/stats`);
    expect(statsRes.status).toBe(200);
    const statsData = (await statsRes.json()).data;
    expect(statsData.safe).toBeGreaterThan(0);
    expect(statsData.injured).toBeGreaterThan(0);
    expect(statsData.need_help).toBeGreaterThan(0);
  });
});
