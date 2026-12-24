import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
const express = require('express');
const crypto = require('crypto');
const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { DEFAULT_GOV_TOKEN } = require('../server/src/lib/authGuard');
const geo = require('../server/src/lib/geo');
const heatmapEngine = require('../server/src/services/heatmapEngine');

let server, base;

beforeAll(async () => {
  await setup();
  const app = express();
  app.use(express.json());
  app.use('/api/zones', require('../server/src/routes/dangerZones')());
  app.use((err, req, res, _next) => {
    res.status(500).json({ error: err.message });
  });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
}, 30000);

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await closeDb();
});

beforeEach(async () => {
  await collection('danger_grid_cache').deleteMany({});
  await collection('tsp_telemetry').deleteMany({});
  await collection('tsp_inferred_states').deleteMany({});
  await collection('reports').deleteMany({});
  await collection('audit_logs').deleteMany({});
});

describe('P0-3 Pure 250m Grid Math & Tile Reactivation Semantics', () => {
  it('exports LAT_DEG_PER_250M, LNG_DEG_PER_250M, and getGridCell from server/src/lib/geo.js', () => {
    expect(typeof geo.LAT_DEG_PER_250M).toBe('number');
    expect(typeof geo.LNG_DEG_PER_250M).toBe('number');
    expect(typeof geo.getGridCell).toBe('function');

    const cell = geo.getGridCell(22.28, 114.16);
    expect(cell.gridId).toMatch(/^grid_\d+\.\d+_\d+\.\d+$/);
    expect(cell.bounds).toHaveLength(2);
    expect(typeof cell.cLat).toBe('number');
    expect(typeof cell.cLng).toBe('number');
  });

  it('evaluateTileState normalizes ISO string & epoch-ms timestamps and handles CLEARED / PARTIALLY_CLEARED reactivation', () => {
    expect(typeof heatmapEngine.evaluateTileState).toBe('function');

    const clearedAtMs = 1_700_000_000_000;
    const clearedAtIso = new Date(clearedAtMs).toISOString();

    // 1. CLEARED + older event -> skip
    const stayedCleared = heatmapEngine.evaluateTileState({
      existingGrid: { status: 'CLEARED', cleared_at: clearedAtIso },
      dangerScore: 10,
      latestEventMs: clearedAtMs - 1000,
      floorEvents: [],
    });
    expect(stayedCleared.skip).toBe(true);

    // 2. CLEARED + newer distress -> reverts to ACTIVE with reactivated: true
    const reverted = heatmapEngine.evaluateTileState({
      existingGrid: { status: 'CLEARED', cleared_at: clearedAtIso },
      dangerScore: 10,
      latestEventMs: clearedAtMs + 5000,
      floorEvents: [],
    });
    expect(reverted.skip).toBe(false);
    expect(reverted.status).toBe('ACTIVE');
    expect(reverted.reactivated).toBe(true);
    expect(reverted.reactivated_floors).toEqual([]);

    // 3. PARTIALLY_CLEARED (1-5) + newer floor 3 -> reactivated: true, reactivated_floors: [3]
    const partialReFloor = heatmapEngine.evaluateTileState({
      existingGrid: {
        status: 'PARTIALLY_CLEARED',
        cleared_at: clearedAtMs,
        cleared_ranges: [{ floor_from: 1, floor_to: 5, cleared_at: clearedAtMs }],
      },
      dangerScore: 10,
      latestEventMs: clearedAtMs + 2000,
      floorEvents: [{ floor_num: 3, event_ms: clearedAtMs + 2000 }],
    });
    expect(partialReFloor.status).toBe('PARTIALLY_CLEARED');
    expect(partialReFloor.reactivated).toBe(true);
    expect(partialReFloor.reactivated_floors).toEqual([3]);
    expect(partialReFloor.cleared_ranges).toEqual([{ floor_from: 1, floor_to: 5, cleared_at: clearedAtMs }]);

    // 4. PARTIALLY_CLEARED (1-5) + newer floor 8 (outside cleared range) -> reactivated: true, reactivated_floors: []
    const partialOutside = heatmapEngine.evaluateTileState({
      existingGrid: {
        status: 'PARTIALLY_CLEARED',
        cleared_at: clearedAtMs,
        cleared_ranges: [{ floor_from: 1, floor_to: 5, cleared_at: clearedAtMs }],
      },
      dangerScore: 10,
      latestEventMs: clearedAtMs + 2000,
      floorEvents: [{ floor_num: 8, event_ms: clearedAtMs + 2000 }],
    });
    expect(partialOutside.status).toBe('PARTIALLY_CLEARED');
    expect(partialOutside.reactivated).toBe(true);
    expect(partialOutside.reactivated_floors).toEqual([]);

    // 5. PARTIALLY_CLEARED + newer distress with null floor_num -> reactivated: true, reactivated_floors: []
    const partialNullFloor = heatmapEngine.evaluateTileState({
      existingGrid: {
        status: 'PARTIALLY_CLEARED',
        cleared_at: clearedAtMs,
        cleared_ranges: [{ floor_from: 1, floor_to: 5, cleared_at: clearedAtMs }],
      },
      dangerScore: 10,
      latestEventMs: clearedAtMs + 2000,
      floorEvents: [{ floor_num: null, event_ms: clearedAtMs + 2000 }],
    });
    expect(partialNullFloor.status).toBe('PARTIALLY_CLEARED');
    expect(partialNullFloor.reactivated).toBe(true);
    expect(partialNullFloor.reactivated_floors).toEqual([]);
  });
});

describe('P0-3 Heatmap Integration & Backward-Compatible /api/zones/heatmap', () => {
  it('reverts CLEARED tile to ACTIVE with reactivated:true on newer distress and honors ?include_cleared=true', async () => {
    const t0 = Date.now() - 10_000;
    const lat = 22.2804;
    const lng = 114.1598;
    const { gridId } = geo.getGridCell(lat, lng);

    await collection('reports').insertOne({
      _id: 'r_old',
      lat,
      lng,
      status: 'need_help',
      source: 'app',
      created_at: t0,
      updated_at: t0,
    });
    await heatmapEngine.updateHeatmap();

    // Clear tile at t1 = t0 + 2000
    const t1 = t0 + 2000;
    const clearRes = await fetch(`${base}/api/zones/${gridId}/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${DEFAULT_GOV_TOKEN}` },
      body: JSON.stringify({ rescuerId: crypto.randomUUID(), timestamp: new Date(t1).toISOString() }),
    });
    expect(clearRes.status).toBe(200);

    // Re-run heatmap with no newer distress -> stays CLEARED with danger_score 0
    await heatmapEngine.updateHeatmap();
    const defaultHm = await (await fetch(`${base}/api/zones/heatmap`)).json();
    expect(defaultHm.data.find((g) => g.grid_id === gridId)).toBeUndefined();

    const withClearedHm = await (await fetch(`${base}/api/zones/heatmap?include_cleared=true`)).json();
    const clearedTile = withClearedHm.data.find((g) => g.grid_id === gridId);
    expect(clearedTile).toBeDefined();
    expect(clearedTile.status).toBe('CLEARED');
    expect(clearedTile.danger_score).toBe(0);

    // Now a newer distress arrives at t2 = t1 + 5000 -> reverts to ACTIVE + reactivated: true
    const t2 = t1 + 5000;
    await collection('reports').insertOne({
      _id: 'r_new',
      lat,
      lng,
      status: 'need_help',
      source: '1-tap-sms',
      created_at: t2,
      updated_at: t2,
    });
    await heatmapEngine.updateHeatmap();

    const activeHm = await (await fetch(`${base}/api/zones/heatmap`)).json();
    const tile = activeHm.data.find((g) => g.grid_id === gridId);
    expect(tile).toBeDefined();
    expect(tile.status).toBe('ACTIVE');
    expect(tile.reactivated).toBe(true);
    expect(tile.source_counts).toMatchObject({ sms: 1 });
    expect(Array.isArray(tile.cleared_ranges)).toBe(true);
    expect(Array.isArray(tile.reactivated_floors)).toBe(true);
  });

  it('accumulates sequential floor clearances in cleared_ranges and emits reactivated_floors on new distress inside a cleared range', async () => {
    const t0 = Date.now() - 20_000;
    const lat = 22.3125;
    const lng = 114.1625;
    const { gridId } = geo.getGridCell(lat, lng);

    await collection('reports').insertMany([
      { _id: 'f2', lat, lng, status: 'need_help', floor: '2/F', floor_num: 2, created_at: t0, updated_at: t0 },
      { _id: 'f5', lat, lng, status: 'need_help', floor: '5/F', floor_num: 5, created_at: t0, updated_at: t0 },
      { _id: 'f10', lat, lng, status: 'need_help', floor: '10/F', floor_num: 10, created_at: t0, updated_at: t0 },
    ]);
    await heatmapEngine.updateHeatmap();

    const t1 = t0 + 2000;
    await fetch(`${base}/api/zones/${gridId}/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${DEFAULT_GOV_TOKEN}` },
      body: JSON.stringify({ rescuerId: crypto.randomUUID(), floor_from: 1, floor_to: 3, timestamp: new Date(t1).toISOString() }),
    });

    const t2 = t1 + 2000;
    await fetch(`${base}/api/zones/${gridId}/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${DEFAULT_GOV_TOKEN}` },
      body: JSON.stringify({ rescuerId: crypto.randomUUID(), floor_from: 4, floor_to: 6, timestamp: new Date(t2).toISOString() }),
    });

    const afterClear = await (await fetch(`${base}/api/zones/heatmap`)).json();
    const tileAfterClear = afterClear.data.find((g) => g.grid_id === gridId);
    expect(tileAfterClear.status).toBe('PARTIALLY_CLEARED');
    expect(tileAfterClear.cleared_ranges).toHaveLength(2);
    expect(tileAfterClear.cleared_ranges[0]).toEqual({ floor_from: 1, floor_to: 3, cleared_at: t1 });
    expect(tileAfterClear.cleared_ranges[1]).toEqual({ floor_from: 4, floor_to: 6, cleared_at: t2 });

    // New distress arrives on floor 2 after clearance
    const t3 = t2 + 5000;
    await collection('reports').insertOne({
      _id: 'f2_new',
      lat,
      lng,
      status: 'need_help',
      floor: '2/F',
      floor_num: 2,
      created_at: t3,
      updated_at: t3,
    });
    await heatmapEngine.updateHeatmap();

    const afterRe = await (await fetch(`${base}/api/zones/heatmap`)).json();
    const tileAfterRe = afterRe.data.find((g) => g.grid_id === gridId);
    expect(tileAfterRe.status).toBe('PARTIALLY_CLEARED');
    expect(tileAfterRe.reactivated).toBe(true);
    expect(tileAfterRe.reactivated_floors).toEqual([2]);
    expect(tileAfterRe.cleared_ranges).toHaveLength(2);
  });
});
