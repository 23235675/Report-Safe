import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { computeStatuses, getAllStates } = require('../server/src/services/tspInferenceEngine');

beforeAll(async () => {
  await setup();
}, 30000);

afterAll(async () => {
  await closeDb();
});

beforeEach(async () => {
  await collection('tsp_telemetry').deleteMany({});
  await collection('disasters').deleteMany({});
  await collection('reports').deleteMany({});
  await collection('tsp_towers').deleteMany({});
  // Clear module cache
  getAllStates().length = 0; // Wait, we can't clear a Map returned as array, but we'll recompute and it overwrites cache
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
    const states = getAllStates();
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
    const states = getAllStates();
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
    const states = getAllStates();
    const userState = states.find(s => s.lat === 22.1);
    expect(userState).toBeDefined();
    expect(userState.status).toBe('ACTIVE_EMERGENCY');
  });
});
