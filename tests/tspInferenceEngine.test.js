import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { computeStatuses, getAllStates, stopEngine } = require('../server/src/services/tspInferenceEngine');

beforeAll(async () => {
  await setup();
}, 30000);

afterAll(async () => {
  stopEngine();
  await closeDb();
});

beforeEach(async () => {
  await collection('tsp_telemetry').deleteMany({});
  await collection('disasters').deleteMany({});
  await collection('reports').deleteMany({});
  await collection('tsp_towers').deleteMany({});
  await collection('tsp_inferred_states').deleteMany({});
});

describe('TSP Inference Engine (Alg A)', () => {
  it('should mark as UNRESPONSIVE (comm blind zone) when tower is DOWN, not HIGH_RISK_MISSING', async () => {
    // 2 hours ago
    const oldTimestamp = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

    await collection('tsp_telemetry').insertOne({
      subscriber_token: 't_down_user',
      lat: 22.3,
      lng: 114.2,
      tower_id: 'tower_fail',
      timestamp: oldTimestamp
    });

    await collection('disasters').insertOne({
      active: true,
      lat: 22.3,
      lng: 114.2,
      radius_km: 10
    });

    await collection('tsp_towers').insertOne({
      tower_id: 'tower_fail',
      status: 'DOWN'
    });

    await computeStatuses();
    const states = await getAllStates();
    const userState = states.find(s => s.status === 'UNRESPONSIVE' && s.lat === 22.3);
    
    // In code it uses Map cache where key is token, but getAllStates returns array of values.
    // Let's just find by lat.
    expect(userState).toBeDefined();
    expect(userState.status).toBe('UNRESPONSIVE');
  });

  it('should prioritize Active Report over Proxy and Passive', async () => {
    // Recent ping (should be LIKELY_SAFE passive)
    await collection('tsp_telemetry').insertOne({
      subscriber_token: 't_override_user',
      lat: 22.0,
      lng: 114.0,
      tower_id: 'tower_ok',
      timestamp: new Date().toISOString()
    });

    // Proxy report says missing (ACTIVE_EMERGENCY)
    await collection('reports').insertOne({
      reported_for_user_id: 't_override_user',
      reported_by: 'family',
      created_at: Date.now() - 1000
    });

    // User active report says safe (CONFIRMED_SAFE)
    await collection('reports').insertOne({
      user_id: 't_override_user',
      status: 'safe',
      created_at: Date.now()
    });

    await computeStatuses();
    const states = await getAllStates();
    const userState = states.find(s => s.lat === 22.0);
    expect(userState).toBeDefined();
    expect(userState.status).toBe('CONFIRMED_SAFE'); // Active overrode Proxy
  });
  
  it('should prioritize Proxy over Passive', async () => {
    // Recent ping (should be LIKELY_SAFE passive)
    await collection('tsp_telemetry').insertOne({
      subscriber_token: 't_proxy_user',
      lat: 22.1,
      lng: 114.1,
      tower_id: 'tower_ok',
      timestamp: new Date().toISOString()
    });

    // Proxy report
    await collection('reports').insertOne({
      reported_for_user_id: 't_proxy_user',
      reported_by: 'family',
      created_at: Date.now() - 1000
    });

    await computeStatuses();
    const states = await getAllStates();
    const userState = states.find(s => s.lat === 22.1);
    expect(userState).toBeDefined();
    expect(userState.status).toBe('ACTIVE_EMERGENCY');
  });

  it('classifies awaiting_response and potentially_missing direct reports as CONFIRMED_DISTRESS (risk 100), not LIKELY_SAFE', async () => {
    const nowIso = new Date().toISOString();
    await collection('tsp_telemetry').insertMany([
      { subscriber_token: 't_awaiting', lat: 22.28, lng: 114.15, tower_id: 'tower_ok', timestamp: nowIso },
      { subscriber_token: 't_pot_missing', lat: 22.29, lng: 114.16, tower_id: 'tower_ok', timestamp: nowIso },
    ]);
    await collection('reports').insertMany([
      { user_id: 't_awaiting', status: 'awaiting_response', created_at: Date.now() },
      { user_id: 't_pot_missing', status: 'potentially_missing', created_at: Date.now() },
    ]);

    await computeStatuses();
    const states = await getAllStates();
    const sAwait = states.find((s) => s.subscriber_token === 't_awaiting');
    const sPot = states.find((s) => s.subscriber_token === 't_pot_missing');

    expect(sAwait).toBeDefined();
    expect(sAwait.status).toBe('CONFIRMED_DISTRESS');
    expect(sAwait.risk_score).toBe(100);

    expect(sPot).toBeDefined();
    expect(sPot.status).toBe('CONFIRMED_DISTRESS');
    expect(sPot.risk_score).toBe(100);
  });

  it('GAP-06: maps direct deceased report to terminal CONFIRMED_DECEASED (risk_score 0, confidence 100) and heatmap ignores it', async () => {
    const { updateHeatmap } = require('../server/src/services/heatmapEngine');
    const nowIso = new Date().toISOString();
    const lat = 22.261;
    const lng = 114.122;

    await collection('danger_grid_cache').deleteMany({});
    await collection('tsp_telemetry').insertOne({
      subscriber_token: 't_deceased_user',
      lat,
      lng,
      tower_id: 'tower_ok',
      timestamp: nowIso,
    });
    await collection('reports').insertOne({
      user_id: 't_deceased_user',
      status: 'deceased',
      lat,
      lng,
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    await computeStatuses();
    const states = await getAllStates();
    const sDec = states.find((s) => s.subscriber_token === 't_deceased_user');

    expect(sDec).toBeDefined();
    expect(sDec.status).toBe('CONFIRMED_DECEASED');
    expect(sDec.risk_score).toBe(0);
    expect(sDec.confidence_score).toBe(100);

    await updateHeatmap();
    const grid = await collection('danger_grid_cache').findOne({
      center_lat: { $gt: 22.256, $lt: 22.266 },
      center_lng: { $gt: 114.117, $lt: 114.127 },
    });
    expect(grid).not.toBeNull();
    expect(grid.danger_score).toBe(0);
    expect(grid.counts).toEqual({ distress: 0, missing: 0, proxy: 0, safe: 0 });

    await collection('tsp_inferred_states').deleteMany({ subscriber_token: 't_deceased_user' });
  });

  it('TC-U02: scores UP-tower silent in-zone devices as HIGH_RISK_MISSING (85 for 1–2h; 100 for >2h)', async () => {
    const min90Ago = new Date(Date.now() - 90 * 60 * 1000).toISOString();
    const min150Ago = new Date(Date.now() - 150 * 60 * 1000).toISOString();

    await collection('disasters').insertOne({
      active: true,
      lat: 22.31,
      lng: 114.18,
      radius_km: 10,
    });
    await collection('tsp_towers').insertOne({
      tower_id: 'tower_up_tc_u02',
      status: 'UP',
    });
    await collection('tsp_telemetry').insertMany([
      {
        subscriber_token: 't_up_90m',
        lat: 22.31,
        lng: 114.18,
        tower_id: 'tower_up_tc_u02',
        timestamp: min90Ago,
      },
      {
        subscriber_token: 't_up_150m',
        lat: 22.311,
        lng: 114.181,
        tower_id: 'tower_up_tc_u02',
        timestamp: min150Ago,
      },
    ]);

    await computeStatuses();
    const states = await getAllStates();
    const s90 = states.find((s) => s.subscriber_token === 't_up_90m');
    const s150 = states.find((s) => s.subscriber_token === 't_up_150m');

    expect(s90).toBeDefined();
    expect(s90.status).toBe('HIGH_RISK_MISSING');
    expect(s90.risk_score).toBe(85);

    expect(s150).toBeDefined();
    expect(s150.status).toBe('HIGH_RISK_MISSING');
    expect(s150.risk_score).toBe(100);
  });
});
