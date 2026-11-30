import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const heatmapEngine = require('../server/src/services/heatmapEngine');
const tspInferenceEngine = require('../server/src/services/tspInferenceEngine');

beforeAll(async () => {
  await setup();
}, 30000);

afterAll(async () => {
  await closeDb();
});

beforeEach(async () => {
  await collection('danger_grid_cache').deleteMany({});
  await collection('tsp_telemetry').deleteMany({});
  await collection('reports').deleteMany({});
  await collection('disasters').deleteMany({});
  
  // Clean up cache from other tests (actually, the DB is clean, but the module cache might hold old states from prev tests)
  // There is no export for clearing it, so we rely on re-running computeStatuses which overwrites tokens. But old tokens will remain.
  // Workaround: We can't clear it easily. We will use unique user IDs for each test to prevent pollution affecting heatmap.
});

describe('Heatmap Engine (Alg B)', () => {
  it('should compute danger_score correctly with W_DISTRESS=10, W_MISSING=5, W_PROXY=8, W_SAFE=2', async () => {
    const users = ['u1', 'u2', 'u3', 'u4'];
    for (const u of users) {
      await collection('tsp_telemetry').insertOne({
        subscriber_token: u,
        lat: 22.3,
        lng: 114.2,
        tower_id: 't1',
        timestamp: new Date().toISOString()
      });
    }

    // u1: CONFIRMED_DISTRESS
    await collection('reports').insertOne({ user_id: 'u1', status: 'need_help', created_at: Date.now() });
    
    // u2: HIGH_RISK_MISSING (needs passive + disaster zone)
    await collection('disasters').insertOne({ active: true, lat: 22.3, lng: 114.2, radius_km: 10 });
    await collection('tsp_telemetry').updateOne({ subscriber_token: 'u2' }, { $set: { timestamp: new Date(Date.now() - 2*3600*1000).toISOString() } });
    
    // u3: ACTIVE_EMERGENCY (Proxy)
    await collection('reports').insertOne({ reported_for_user_id: 'u3', reported_by: 'family', created_at: Date.now() });
    
    // u4: CONFIRMED_SAFE
    await collection('reports').insertOne({ user_id: 'u4', status: 'safe', created_at: Date.now() });

    await tspInferenceEngine.computeStatuses();
    await heatmapEngine.updateHeatmap();
    
    // The previous tests might have polluted the cache with 't_down_user', 't_override_user' etc.
    // They are at lat 22.3, 22.0, 22.1. We should fetch by exactly what we expect.
    // u1..u4 are at 22.3, 114.2.
    const grid = await collection('danger_grid_cache').find({ center_lat: { $gt: 22.25, $lt: 22.35 }, center_lng: { $gt: 114.15, $lt: 114.25 } }).toArray();
    
    // Calculate total score on this grid block. Since 't_down_user' from another test might be here:
    // 't_down_user' is at 22.3, 114.2 and has UNRESPONSIVE (score=0 since it's not missing, safe, proxy, or distress). Wait, UNRESPONSIVE gives 0 points.
    // So 't_down_user' won't affect the score.
    // Score should be 10 (u1) + 5 (u2) + 8 (u3) - 2 (u4) = 21
    expect(grid[0].danger_score).toBe(21);
  });

  it('should cap danger_score at 0', async () => {
    await collection('tsp_telemetry').insertOne({
      subscriber_token: 'u5',
      lat: 22.4,
      lng: 114.3,
      tower_id: 't1',
      timestamp: new Date().toISOString()
    });
    // u5: safe
    await collection('reports').insertOne({ user_id: 'u5', status: 'safe', created_at: Date.now() });

    await tspInferenceEngine.computeStatuses();
    await heatmapEngine.updateHeatmap();
    
    const grid = await collection('danger_grid_cache').find({ center_lat: { $gt: 22.35 } }).toArray();
    expect(grid.length).toBe(1);
    expect(grid[0].danger_score).toBe(0);
  });

  it('should group close locations into the same grid (approx 250m)', async () => {
    await collection('tsp_telemetry').insertMany([
      { subscriber_token: 'u6', lat: 22.50000, lng: 114.50000, tower_id: 't1', timestamp: new Date().toISOString() },
      { subscriber_token: 'u7', lat: 22.50001, lng: 114.50001, tower_id: 't1', timestamp: new Date().toISOString() }
    ]);
    await collection('reports').insertMany([
      { user_id: 'u6', status: 'need_help', created_at: Date.now() },
      { user_id: 'u7', status: 'need_help', created_at: Date.now() }
    ]);

    await tspInferenceEngine.computeStatuses();
    await heatmapEngine.updateHeatmap();
    
    // We expect their score to be combined. 10 + 10 = 20
    const grid = await collection('danger_grid_cache').find({ danger_score: 20 }).toArray();
    expect(grid.length).toBe(1);
    expect(grid[0].danger_score).toBe(20);
  });
});
