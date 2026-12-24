import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
const express = require('express');
const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { DEFAULT_GOV_TOKEN } = require('../server/src/lib/authGuard');
const crypto = require('crypto');

let server, base;

function uuid() {
  return crypto.randomUUID();
}

beforeAll(async () => {
  await setup();
  const app = express();
  app.use(express.json());
  app.use('/api/zones', require('../server/src/routes/dangerZones')());
  // error handler
  app.use((err, req, res, _next) => {
    res.status(500).json({ error: err.message });
  });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await closeDb();
});

beforeEach(async () => {
  await collection('danger_grid_cache').deleteMany({});
  await collection('reports').deleteMany({});
  await collection('audit_logs').deleteMany({});
});

describe('Zone Clearance (Sprint 3)', () => {
  it('should downgrade high-risk reports, reset score, log audit, and reject non-gov', async () => {
    const tileId = 'grid_22.3125_114.1625'; 
    await collection('danger_grid_cache').insertOne({
      grid_id: tileId,
      danger_score: 50,
      status: 'DANGER',
      center_lat: 22.3125,
      center_lng: 114.1625
    });

    await collection('reports').insertMany([
      { id: 'r1', lat: 22.3125, lng: 114.1625, status: 'missing' },
      { id: 'r2', lat: 22.3126, lng: 114.1624, status: 'need_help' },
      { id: 'r3', lat: 22.3125, lng: 114.1625, status: 'safe' }, 
      { id: 'r4', lat: 23.0, lng: 114.0, status: 'missing' } 
    ]);

    const rescuerUuid = uuid();
    const nowStr = new Date().toISOString();

    const badRes = await fetch(`${base}/api/zones/${tileId}/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rescuerId: rescuerUuid, timestamp: nowStr })
    });
    expect(badRes.status).toBe(401);

    const res = await fetch(`${base}/api/zones/${tileId}/clear`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${DEFAULT_GOV_TOKEN}`
      },
      body: JSON.stringify({ rescuerId: rescuerUuid, timestamp: nowStr, clearanceNotes: 'All clear' })
    });
    
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('CLEARED');

    const grid = await collection('danger_grid_cache').findOne({ grid_id: tileId });
    expect(grid.danger_score).toBe(0);
    expect(grid.status).toBe('CLEARED');
    expect(grid.cleared_by).toBe(rescuerUuid);
    expect(grid.clearance_notes).toBe('All clear');

    const r1 = await collection('reports').findOne({ id: 'r1' });
    expect(r1.status).toBe('rescued');
    
    const r2 = await collection('reports').findOne({ id: 'r2' });
    expect(r2.status).toBe('rescued');

    const r3 = await collection('reports').findOne({ id: 'r3' });
    expect(r3.status).toBe('safe'); 

    const r4 = await collection('reports').findOne({ id: 'r4' });
    expect(r4.status).toBe('missing'); 

    const audit = await collection('audit_logs').findOne({ action: 'ZONE_CLEARED' });
    expect(audit).not.toBeNull();
    expect(audit.rescuerId).toBe(rescuerUuid);
    expect(audit.tileId).toBe(tileId);
  });

  it('supports 2.5D partial floor-range clearance without clearing upper or UNKNOWN floors', async () => {
    const heatmapEngine = require('../server/src/services/heatmapEngine');
    const now = Date.now();
    await collection('reports').insertMany([
      { id: 'f5', lat: 22.3125, lng: 114.1625, status: 'need_help', floor: '5/F', floor_num: 5, created_at: now, updated_at: now },
      { id: 'f25', lat: 22.3125, lng: 114.1625, status: 'need_help', floor: '25/F', floor_num: 25, created_at: now, updated_at: now },
      { id: 'funk', lat: 22.3125, lng: 114.1625, status: 'need_help', floor: 'UNKNOWN', floor_num: null, created_at: now, updated_at: now },
    ]);

    await heatmapEngine.updateHeatmap();
    const initialGrid = await collection('danger_grid_cache').findOne({ danger_score: 30 });
    expect(initialGrid).not.toBeNull();
    const tileId = initialGrid.grid_id;

    const res = await fetch(`${base}/api/zones/${tileId}/clear`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${DEFAULT_GOV_TOKEN}`
      },
      body: JSON.stringify({ rescuerId: uuid(), floor_from: 1, floor_to: 10 })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('PARTIALLY_CLEARED');

    expect((await collection('reports').findOne({ id: 'f5' })).status).toBe('rescued');
    expect((await collection('reports').findOne({ id: 'f25' })).status).toBe('need_help');
    expect((await collection('reports').findOne({ id: 'funk' })).status).toBe('need_help');

    const grid = await collection('danger_grid_cache').findOne({ grid_id: tileId });
    expect(grid.status).toBe('PARTIALLY_CLEARED');
    expect(grid.danger_score).toBe(20);
  });

  it('clears injured, verified_missing, and legacy uppercase UNRESPONSIVE/MISSING statuses on zone clearance', async () => {
    const tileId = 'grid_22.3125_114.1625';
    await collection('danger_grid_cache').insertOne({
      grid_id: tileId,
      danger_score: 40,
      status: 'ACTIVE',
      center_lat: 22.3125,
      center_lng: 114.1625,
    });
    await collection('reports').insertMany([
      { id: 'c_inj', lat: 22.3125, lng: 114.1625, status: 'injured' },
      { id: 'c_vm', lat: 22.3125, lng: 114.1625, status: 'verified_missing' },
      { id: 'c_leg_u', lat: 22.3125, lng: 114.1625, status: 'UNRESPONSIVE' },
      { id: 'c_leg_m', lat: 22.3125, lng: 114.1625, status: 'MISSING' },
      { id: 'c_safe', lat: 22.3125, lng: 114.1625, status: 'safe' },
    ]);

    const res = await fetch(`${base}/api/zones/${tileId}/clear`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${DEFAULT_GOV_TOKEN}`,
      },
      body: JSON.stringify({ rescuerId: uuid() }),
    });
    expect(res.status).toBe(200);

    expect((await collection('reports').findOne({ id: 'c_inj' })).status).toBe('rescued');
    expect((await collection('reports').findOne({ id: 'c_vm' })).status).toBe('rescued');
    expect((await collection('reports').findOne({ id: 'c_leg_u' })).status).toBe('rescued');
    expect((await collection('reports').findOne({ id: 'c_leg_m' })).status).toBe('rescued');
    expect((await collection('reports').findOne({ id: 'c_safe' })).status).toBe('safe');
  });
});