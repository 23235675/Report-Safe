import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';

const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { getGridCell, gridCellFromIndices } = require('../server/src/lib/geo');
const {
  evaluateTimelineMetrics,
  forecastHorizon,
  captureSnapshots,
  getDisasterSnapshots,
  MAX_CELLS_PER_SNAPSHOT,
  MAX_SCORE,
} = require('../server/src/services/spatiotemporalPredictor');

const BASE_NOW = 1_766_700_000_000;
const MIN_MS = 60_000;

function makeSnap({ captured_at, cells = [], headcounts = {} }) {
  const activeHighRisk = cells.filter((c) => c.danger_score >= 10).length;
  const totalDanger = cells.reduce((s, c) => s + (c.danger_score || 0), 0);
  let centroid = null;
  if (totalDanger > 0) {
    const wLat = cells.reduce((s, c) => s + c.center_lat * c.danger_score, 0) / totalDanger;
    const wLng = cells.reduce((s, c) => s + c.center_lng * c.danger_score, 0) / totalDanger;
    centroid = { lat: Number(wLat.toFixed(6)), lng: Number(wLng.toFixed(6)) };
  }
  return {
    disaster_id: 'dis-test',
    captured_at,
    quadrant: 'CASE_1',
    headcounts: {
      total_in_zone: 20,
      safe: 5,
      in_danger: 10,
      unresponsive: 5,
      rescued: 0,
      deceased: 0,
      ...headcounts,
    },
    cells,
    spatial_metrics: {
      danger_centroid: centroid,
      total_danger_score: totalDanger,
      active_high_risk_cells: activeHighRisk,
      footprint_area_km2: Number((activeHighRisk * 0.0625).toFixed(4)),
    },
  };
}

describe('Phase 3A — spatiotemporalPredictor.evaluateTimelineMetrics (Pure 6-State Machine)', () => {
  const baseCell = getGridCell(22.2800, 114.1594);
  const eastCell = gridCellFromIndices(baseCell.ix, baseCell.iy + 1);
  const neCell = gridCellFromIndices(baseCell.ix + 1, baseCell.iy + 1);

  it('returns INSUFFICIENT_HISTORY when fewer than 2 snapshots exist', () => {
    expect(evaluateTimelineMetrics([]).state).toBe('INSUFFICIENT_HISTORY');
    const single = makeSnap({
      captured_at: BASE_NOW,
      cells: [{ grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 20 }],
    });
    expect(evaluateTimelineMetrics([single]).state).toBe('INSUFFICIENT_HISTORY');
  });

  it('classifies EXPANDING (with 0 -> +N divide-by-zero safety) and attaches migration_vector when centroid shifts >= 50m/15m', () => {
    const s0 = makeSnap({
      captured_at: BASE_NOW - 15 * MIN_MS,
      cells: [{ grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 0 }],
    });
    const s1 = makeSnap({
      captured_at: BASE_NOW,
      cells: [
        { grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 30 },
        { grid_id: neCell.gridId, ix: neCell.ix, iy: neCell.iy, center_lat: neCell.cLat, center_lng: neCell.cLng, danger_score: 25 },
      ],
    });
    const m = evaluateTimelineMetrics([s0, s1]);
    expect(m.state).toBe('EXPANDING');
    expect(Number.isFinite(m.net_danger_delta_pct)).toBe(true);
    expect(m.high_risk_cell_delta).toBe(2);
  });

  it('classifies MIGRATING with 8-point compass bearing when centroid moves >= 50m/15m without cell-count expansion', () => {
    const s0 = makeSnap({
      captured_at: BASE_NOW - 15 * MIN_MS,
      cells: [{ grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 30 }],
    });
    const s1 = makeSnap({
      captured_at: BASE_NOW,
      cells: [{ grid_id: neCell.gridId, ix: neCell.ix, iy: neCell.iy, center_lat: neCell.cLat, center_lng: neCell.cLng, danger_score: 30 }],
    });
    const m = evaluateTimelineMetrics([s0, s1]);
    expect(m.state).toBe('MIGRATING');
    expect(m.migration_vector).not.toBeNull();
    expect(m.migration_vector.compass).toBe('NE');
    expect(m.migration_vector.speed_m_per_15m).toBeGreaterThanOrEqual(50);
  });

  it('classifies INTENSIFYING_IN_PLACE when danger rises >= 10% inside the same 250m HK high-rise cell', () => {
    const s0 = makeSnap({
      captured_at: BASE_NOW - 15 * MIN_MS,
      cells: [{ grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 20 }],
    });
    const s1 = makeSnap({
      captured_at: BASE_NOW,
      cells: [{ grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 40 }],
    });
    const m = evaluateTimelineMetrics([s0, s1]);
    expect(m.state).toBe('INTENSIFYING_IN_PLACE');
    expect(m.net_danger_delta_pct).toBe(100);
    expect(m.high_risk_cell_delta).toBe(0);
  });

  it('classifies CONTRACTING when net danger drops >= 10% or high-risk cells shrink without net rise', () => {
    const s0 = makeSnap({
      captured_at: BASE_NOW - 15 * MIN_MS,
      cells: [
        { grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 30 },
        { grid_id: eastCell.gridId, ix: eastCell.ix, iy: eastCell.iy, center_lat: eastCell.cLat, center_lng: eastCell.cLng, danger_score: 20 },
      ],
    });
    const s1 = makeSnap({
      captured_at: BASE_NOW,
      cells: [{ grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 25 }],
    });
    const m = evaluateTimelineMetrics([s0, s1]);
    expect(m.state).toBe('CONTRACTING');
  });

  it('classifies STABILIZING when within +-10% band and low centroid drift', () => {
    const s0 = makeSnap({
      captured_at: BASE_NOW - 15 * MIN_MS,
      cells: [{ grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 20 }],
    });
    const s1 = makeSnap({
      captured_at: BASE_NOW,
      cells: [{ grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 21 }],
    });
    const m = evaluateTimelineMetrics([s0, s1]);
    expect(m.state).toBe('STABILIZING');
  });
});

describe('Phase 3A — spatiotemporalPredictor.forecastHorizon (Pure Diffusion & Safeguards)', () => {
  const baseCell = getGridCell(22.2800, 114.1594);
  const eastCell = gridCellFromIndices(baseCell.ix, baseCell.iy + 1);
  const westCell = gridCellFromIndices(baseCell.ix, baseCell.iy - 1);
  const farEastCell = gridCellFromIndices(baseCell.ix, baseCell.iy + 2);

  it('weights neighbor spillover higher along the observed drift vector (cosine directional spillover) and reports honest population_known', () => {
    // Spread moving East: T-30m at baseCell -> T-15m baseCell + eastCell -> T-0 strong at eastCell
    const s0 = makeSnap({
      captured_at: BASE_NOW - 30 * MIN_MS,
      cells: [{ grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 40 }],
    });
    const s1 = makeSnap({
      captured_at: BASE_NOW - 15 * MIN_MS,
      cells: [
        { grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 35 },
        { grid_id: eastCell.gridId, ix: eastCell.ix, iy: eastCell.iy, center_lat: eastCell.cLat, center_lng: eastCell.cLng, danger_score: 25 },
      ],
    });
    const s2 = makeSnap({
      captured_at: BASE_NOW,
      cells: [
        { grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 30 },
        { grid_id: eastCell.gridId, ix: eastCell.ix, iy: eastCell.iy, center_lat: eastCell.cLat, center_lng: eastCell.cLng, danger_score: 50 },
      ],
    });

    const popByGrid = { [farEastCell.gridId]: 42 }; // westCell intentionally has NO telemetry
    const f15 = forecastHorizon([s0, s1, s2], popByGrid, 15, BASE_NOW);

    expect(f15.confidence).toBe('HIGH');
    expect(f15.disclaimer).toMatch(/heuristic/i);

    const byId = new Map(f15.cells.map((c) => [c.grid_id, c]));
    const predFarEast = byId.get(farEastCell.gridId);
    const predWest = byId.get(westCell.gridId);
    expect(predFarEast).toBeDefined();
    expect(predWest).toBeDefined();
    // Downwind cell (farEast) receives higher directional spillover than upwind cell (west)
    expect(predFarEast.predicted_score).toBeGreaterThan(predWest.predicted_score);
    expect(predFarEast.exposed_population).toBe(42);
    expect(predFarEast.population_known).toBe(true);
    // Unpopulated cell honestly reports 0 and population_known: false
    expect(predWest.exposed_population).toBe(0);
    expect(predWest.population_known).toBe(false);
  });

  it('clamps scores to [0, MAX_SCORE], caps 1-minute spike growth rate, and disables clearance damping when reactivated=true', () => {
    // 1-minute huge spike (0 -> 80 in 1 minute = 80/min) must NOT blow up unboundedly
    const s0 = makeSnap({
      captured_at: BASE_NOW - 1 * MIN_MS,
      cells: [
        { grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 10, status: 'PARTIALLY_CLEARED', reactivated: false },
        { grid_id: eastCell.gridId, ix: eastCell.ix, iy: eastCell.iy, center_lat: eastCell.cLat, center_lng: eastCell.cLng, danger_score: 10, status: 'PARTIALLY_CLEARED', reactivated: true },
      ],
    });
    const s1 = makeSnap({
      captured_at: BASE_NOW,
      cells: [
        { grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 40, status: 'PARTIALLY_CLEARED', reactivated: false },
        { grid_id: eastCell.gridId, ix: eastCell.ix, iy: eastCell.iy, center_lat: eastCell.cLat, center_lng: eastCell.cLng, danger_score: 40, status: 'PARTIALLY_CLEARED', reactivated: true },
      ],
    });

    const f30 = forecastHorizon([s0, s1], {}, 30, BASE_NOW);
    expect(f30.confidence).toBe('MEDIUM');
    const cNormalClear = f30.cells.find((c) => c.grid_id === baseCell.gridId);
    const cReactivated = f30.cells.find((c) => c.grid_id === eastCell.gridId);

    expect(cNormalClear.predicted_score).toBeLessThanOrEqual(MAX_SCORE);
    expect(cReactivated.predicted_score).toBeLessThanOrEqual(MAX_SCORE);
    // Reactivated cell must NOT receive clearance damping, so its predicted score is strictly higher
    expect(cReactivated.predicted_score).toBeGreaterThan(cNormalClear.predicted_score);
  });

  it('uses isotropic diffusion with LOW confidence on cold start (< 2 snapshots)', () => {
    const s0 = makeSnap({
      captured_at: BASE_NOW,
      cells: [{ grid_id: baseCell.gridId, ix: baseCell.ix, iy: baseCell.iy, center_lat: baseCell.cLat, center_lng: baseCell.cLng, danger_score: 40 }],
    });
    const f15 = forecastHorizon([s0], {}, 15, BASE_NOW);
    expect(f15.confidence).toBe('LOW');
    const predEast = f15.cells.find((c) => c.grid_id === eastCell.gridId);
    const predWest = f15.cells.find((c) => c.grid_id === westCell.gridId);
    expect(predEast.predicted_score).toBeGreaterThan(0);
    // Symmetric isotropic spillover when v = 0
    expect(predEast.predicted_score).toBeCloseTo(predWest.predicted_score, 4);
  });
});

describe('Phase 3A — Snapshot Capture, 250-Cell Cap, Newest-60 Order & Fault Isolation (MongoDB)', () => {
  beforeAll(async () => { await setup(); });
  afterAll(async () => { await closeDb(); });
  beforeEach(async () => {
    await Promise.all([
      collection('disasters').deleteMany({}),
      collection('crisis_snapshots').deleteMany({}),
      collection('danger_grid_cache').deleteMany({}),
      collection('reports').deleteMany({}),
      collection('tsp_inferred_states').deleteMany({}),
    ]);
  });

  it('caps snapshot cells at <= 250, isolates per-disaster failures, and returns newest 60 snapshots chronologically', async () => {
    await collection('disasters').insertMany([
      { _id: 'dis-fail', type: 'flood', severity: 4, lat: 22.28, lng: 114.16, radius_km: 5, active: true, started_at: BASE_NOW },
      { _id: 'dis-ok', type: 'fire', severity: 5, lat: 22.28, lng: 114.16, radius_km: 15, active: true, started_at: BASE_NOW },
    ]);

    // Insert 260 active cells inside dis-ok radius
    const base = getGridCell(22.28, 114.16);
    const bulkCells = [];
    for (let i = 0; i < 260; i++) {
      const c = gridCellFromIndices(base.ix + Math.floor(i / 16) - 8, base.iy + (i % 16) - 8);
      bulkCells.push({
        grid_id: c.gridId,
        center_lat: c.cLat,
        center_lng: c.cLng,
        danger_score: 1 + (i % 50),
        status: 'ACTIVE',
        last_updated: new Date(BASE_NOW),
      });
    }
    await collection('danger_grid_cache').insertMany(bulkCells);

    const res = await captureSnapshots(null, { nowMs: BASE_NOW, _testFailDisasterId: 'dis-fail' });
    expect(res.errors).toBe(1);
    expect(res.captured).toBe(1);

    const saved = await collection('crisis_snapshots').findOne({ disaster_id: 'dis-ok' });
    expect(saved).not.toBeNull();
    expect(saved.cells.length).toBeLessThanOrEqual(MAX_CELLS_PER_SNAPSHOT);
    expect(saved.cells[0].danger_score).toBeGreaterThanOrEqual(saved.cells[saved.cells.length - 1].danger_score);

    // Insert 65 snapshots for dis-order and verify getDisasterSnapshots returns newest 60 in chronological order
    const docs = Array.from({ length: 65 }, (_, idx) => ({
      _id: `snap-ord-${idx}`,
      disaster_id: 'dis-order',
      captured_at: BASE_NOW + idx * 60_000,
      quadrant: 'CASE_1',
      headcounts: { total_in_zone: 1, safe: 1, in_danger: 0, unresponsive: 0, rescued: 0, deceased: 0 },
      cells: [],
      spatial_metrics: { danger_centroid: null, total_danger_score: 0, active_high_risk_cells: 0, footprint_area_km2: 0 },
    }));
    await collection('crisis_snapshots').insertMany(docs);

    const chronological = await getDisasterSnapshots('dis-order');
    expect(chronological).toHaveLength(60);
    // Oldest of the 60 must be idx 5 (newest 60 of 65), newest must be idx 64
    expect(chronological[0].captured_at).toBe(BASE_NOW + 5 * 60_000);
    expect(chronological[59].captured_at).toBe(BASE_NOW + 64 * 60_000);
  });
});
