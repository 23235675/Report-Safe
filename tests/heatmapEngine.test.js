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

  it('should preserve CLEARED tiles when updateHeatmap runs again with no newer reports', async () => {
    const now = Date.now();
    await collection('tsp_telemetry').insertOne({
      subscriber_token: 'u_cleared',
      lat: 22.6,
      lng: 114.6,
      tower_id: 't1',
      timestamp: new Date(now - 5000).toISOString()
    });
    await collection('reports').insertOne({ user_id: 'u_cleared', status: 'need_help', created_at: now - 5000, updated_at: now - 5000 });

    await tspInferenceEngine.computeStatuses();
    await heatmapEngine.updateHeatmap();

    const createdGrid = await collection('danger_grid_cache').findOne({ center_lat: { $gt: 22.55, $lt: 22.65 } });
    expect(createdGrid.danger_score).toBe(10);

    // Simulate rescuer clearance
    await collection('danger_grid_cache').updateOne(
      { grid_id: createdGrid.grid_id },
      { $set: { status: 'CLEARED', danger_score: 0, cleared_at: new Date(Date.now() + 5000).toISOString() } }
    );

    await heatmapEngine.updateHeatmap();
    const afterGrid = await collection('danger_grid_cache').findOne({ grid_id: createdGrid.grid_id });
    expect(afterGrid.status).toBe('CLEARED');
    expect(afterGrid.danger_score).toBe(0);
  });

  it('should include active App/1-Tap SMS reports without TSP telemetry in heatmap', async () => {
    await collection('reports').insertOne({
      _id: 'app-only-1',
      id: 'app-only-1',
      user_id: 'app-only-user',
      status: 'need_help',
      lat: 22.7,
      lng: 114.7,
      created_at: Date.now(),
      updated_at: Date.now()
    });

    await heatmapEngine.updateHeatmap();
    const grid = await collection('danger_grid_cache').findOne({ center_lat: { $gt: 22.65, $lt: 22.75 } });
    expect(grid).not.toBeNull();
    expect(grid.danger_score).toBe(10);
  });

  it('GAP-05: enforces danger_score >= 1 when C_distress > 0 even if many safe neighbors outweigh distress', async () => {
    const now = Date.now();
    const lat = 22.281;
    const lng = 114.158;
    const docs = [
      { _id: 'gap05-distress-1', user_id: 'gap05-u-distress', status: 'need_help', lat, lng, created_at: now, updated_at: now },
    ];
    for (let i = 0; i < 10; i++) {
      docs.push({
        _id: `gap05-safe-${i}`,
        user_id: `gap05-u-safe-${i}`,
        status: 'safe',
        lat,
        lng,
        created_at: now,
        updated_at: now,
      });
    }
    await collection('reports').insertMany(docs);

    await heatmapEngine.updateHeatmap();
    const grid = await collection('danger_grid_cache').findOne({
      center_lat: { $gt: 22.275, $lt: 22.285 },
      center_lng: { $gt: 114.153, $lt: 114.163 },
    });
    expect(grid).not.toBeNull();
    expect(grid.counts.distress).toBe(1);
    expect(grid.counts.safe).toBe(10);
    expect(grid.danger_score).toBeGreaterThanOrEqual(1);
  });

  it('GAP-05: keeps danger_score === 0 when there is 0 distress and only safe or rescued reports', async () => {
    const now = Date.now();
    const lat1 = 22.315;
    const lng1 = 114.171;
    const safeDocs = Array.from({ length: 5 }, (_, i) => ({
      _id: `gap05-only-safe-${i}`,
      user_id: `gap05-only-safe-u-${i}`,
      status: 'safe',
      lat: lat1,
      lng: lng1,
      created_at: now,
      updated_at: now,
    }));

    const lat2 = 22.345;
    const lng2 = 114.191;
    const clearedDocs = [
      { _id: 'gap05-rescued-1', user_id: 'gap05-rescued-u', status: 'rescued', lat: lat2, lng: lng2, created_at: now, updated_at: now },
      { _id: 'gap05-rescued-safe', user_id: 'gap05-rescued-safe-u', status: 'safe', lat: lat2, lng: lng2, created_at: now, updated_at: now },
    ];
    await collection('reports').insertMany([...safeDocs, ...clearedDocs]);

    await heatmapEngine.updateHeatmap();

    const safeGrid = await collection('danger_grid_cache').findOne({
      center_lat: { $gt: 22.31, $lt: 22.32 },
      center_lng: { $gt: 114.166, $lt: 114.176 },
    });
    expect(safeGrid).not.toBeNull();
    expect(safeGrid.danger_score).toBe(0);

    const clearedGrid = await collection('danger_grid_cache').findOne({
      center_lat: { $gt: 22.34, $lt: 22.35 },
      center_lng: { $gt: 114.186, $lt: 114.196 },
    });
    expect(clearedGrid).not.toBeNull();
    expect(clearedGrid.danger_score).toBe(0);
  });
});
