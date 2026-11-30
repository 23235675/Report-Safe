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
  await collection('audit_trails').deleteMany({});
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

    const audit = await collection('audit_trails').findOne({ action: 'ZONE_CLEARED' });
    expect(audit).not.toBeNull();
    expect(audit.rescuerId).toBe(rescuerUuid);
    expect(audit.tileId).toBe(tileId);
  });
});