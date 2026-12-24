import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import express from 'express';

const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { getGovToken } = require('../server/src/lib/authGuard');
const { SOCKET_EVENTS, GOV_ROOM } = require('../server/src/lib/socketEvents');
const realtimeService = require('../server/src/services/realtimeService');
const retentionService = require('../server/src/services/retentionService');
const createDisastersRouter = require('../server/src/routes/disasters');
const createDemoRouter = require('../server/src/routes/admin/demo');

const GOV_TOKEN = getGovToken();
const BASE_NOW = 1_766_800_000_000;

let server;
let baseUrl;
let io;

async function reqJson(path, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

describe('Phase 3A — Gov REST APIs, PDPO Audit, Socket Isolation, Demo Progression & Retention', () => {
  beforeAll(async () => {
    await setup();
    const app = express();
    app.use(express.json());
    server = http.createServer(app);
    io = realtimeService.initSocketIO(server, null);
    app.set('io', io);
    app.use('/api/disasters', createDisastersRouter(io));
    app.use('/api/admin/demo', createDemoRouter());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    realtimeService.stopStatsTimer?.();
    await new Promise((resolve) => server.close(resolve));
    await closeDb();
  });

  beforeEach(async () => {
    await Promise.all([
      collection('disasters').deleteMany({}),
      collection('reports').deleteMany({}),
      collection('tsp_inferred_states').deleteMany({}),
      collection('tsp_towers').deleteMany({}),
      collection('danger_grid_cache').deleteMany({}),
      collection('crisis_snapshots').deleteMany({}),
      collection('audit_logs').deleteMany({}),
    ]);
  });

  it('enforces authGuard (401) on all 4 new Phase 3 endpoints and Zod 400 on invalid query params', async () => {
    await collection('disasters').insertOne({
      _id: 'dis-auth-1',
      type: 'fire',
      severity: 5,
      lat: 22.28,
      lng: 114.1594,
      radius_km: 1.5,
      active: true,
      started_at: BASE_NOW,
    });

    for (const ep of [
      '/api/disasters/dis-auth-1/situational',
      '/api/disasters/dis-auth-1/roster',
      '/api/disasters/dis-auth-1/snapshots',
      '/api/disasters/dis-auth-1/forecast',
    ]) {
      const noAuth = await reqJson(ep);
      expect(noAuth.status).toBe(401);
      const badAuth = await reqJson(ep, { headers: { Authorization: 'Bearer wrong-token' } });
      expect(badAuth.status).toBe(401);
    }

    const govH = { Authorization: `Bearer ${GOV_TOKEN}` };
    // limit > 100 rejected with 400
    const badLimit = await reqJson('/api/disasters/dis-auth-1/roster?limit=250', { headers: govH });
    expect(badLimit.status).toBe(400);

    // invalid bucket rejected with 400
    const badBucket = await reqJson('/api/disasters/dis-auth-1/roster?bucket=hacked', { headers: govH });
    expect(badBucket.status).toBe(400);

    // invalid horizons rejected with 400
    const badHorizons = await reqJson('/api/disasters/dis-auth-1/forecast?horizons=abc,999', { headers: govH });
    expect(badHorizons.status).toBe(400);
  });

  it('writes zero-PII audit_logs on GET /api/disasters/:id/roster and masks HKID in response', async () => {
    await collection('disasters').insertOne({
      _id: 'dis-audit-1',
      type: 'fire',
      severity: 5,
      lat: 22.28,
      lng: 114.1594,
      radius_km: 1.5,
      active: true,
      started_at: BASE_NOW,
    });
    await collection('reports').insertOne({
      _id: 'rep-pii-1',
      user_id: 'u-pii-1',
      user_type: 'mobile',
      reported_by: 'self',
      source: 'app',
      status: 'need_help',
      name: 'Sensitive Citizen Name',
      phone: '+85298887777',
      personal_id: 'K9876543',
      lat: 22.28,
      lng: 114.1594,
      floor: '28/F',
      floor_num: 28,
      updated_at: BASE_NOW,
    });

    const res = await reqJson('/api/disasters/dis-audit-1/roster?bucket=in_danger&limit=20', {
      headers: { Authorization: `Bearer ${GOV_TOKEN}` },
    });
    expect(res.status).toBe(200);
    expect(res.data.ok).toBe(true);
    expect(res.data.data).toHaveLength(1);
    expect(res.data.data[0].personal_id).toBe('K••••••(3)');

    // Give fire-and-forget logAudit a moment to flush
    await new Promise((r) => setTimeout(r, 80));
    const audits = await collection('audit_logs').find({ action: 'disaster.roster_drilldown' }).toArray();
    expect(audits).toHaveLength(1);
    expect(audits[0].entity_id).toBe('dis-audit-1');
    const serialized = JSON.stringify(audits[0]);
    expect(serialized).not.toContain('98887777');
    expect(serialized).not.toContain('K9876543');
    expect(serialized).not.toContain('Sensitive Citizen Name');
    expect(serialized).toContain('returned_count');
  });

  it('emits crisis:forecast_updated strictly to GOV_ROOM and never to public GLOBAL_ROOM', () => {
    const emittedRooms = [];
    const fakeIo = {
      to(room) {
        return {
          emit(event, payload) {
            emittedRooms.push({ room, event, payload });
          },
        };
      },
    };
    realtimeService.broadcastCrisisForecastUpdated(fakeIo, { disaster_id: 'd1', state: 'EXPANDING' });
    expect(emittedRooms).toHaveLength(1);
    expect(emittedRooms[0].room).toBe(GOV_ROOM);
    expect(emittedRooms[0].event).toBe(SOCKET_EVENTS.CRISIS_FORECAST_UPDATED);
  });

  it('gates POST /api/admin/demo/phase3-progression with DEMO_MODE=false -> 403 and runs real math when DEMO_MODE=true', async () => {
    const prevDemo = process.env.DEMO_MODE;
    try {
      process.env.DEMO_MODE = 'false';
      const denied = await reqJson('/api/admin/demo/phase3-progression', { method: 'POST', body: {} });
      expect(denied.status).toBe(403);

      process.env.DEMO_MODE = 'true';
      const seeded = await reqJson('/api/admin/demo/phase3-progression', { method: 'POST', body: {} });
      expect(seeded.status).toBe(200);
      expect(seeded.data.ok).toBe(true);
      const disasterId = seeded.data.data.disaster_id;
      expect(disasterId).toBeTruthy();

      // Verify real backdated snapshots were persisted
      const snapsRes = await reqJson(`/api/disasters/${disasterId}/snapshots`, {
        headers: { Authorization: `Bearer ${GOV_TOKEN}` },
      });
      expect(snapsRes.status).toBe(200);
      expect(snapsRes.data.data.snapshots.length).toBeGreaterThanOrEqual(3);
      expect(snapsRes.data.data.timeline_metrics.state).not.toBe('INSUFFICIENT_HISTORY');

      // Verify live forecast computes genuine +15m and +30m horizons
      const fcRes = await reqJson(`/api/disasters/${disasterId}/forecast?horizons=15,30`, {
        headers: { Authorization: `Bearer ${GOV_TOKEN}` },
      });
      expect(fcRes.status).toBe(200);
      expect(fcRes.data.data.horizons['15']).toBeDefined();
      expect(fcRes.data.data.horizons['30']).toBeDefined();
      expect(fcRes.data.data.horizons['15'].confidence).toBe('HIGH');
      expect(fcRes.data.data.horizons['15'].emerging_zones.length).toBeGreaterThan(0);
    } finally {
      if (prevDemo === undefined) delete process.env.DEMO_MODE;
      else process.env.DEMO_MODE = prevDemo;
    }
  });

  it('purgeExpiredSnapshots() deletes expired crisis_snapshots independently of RETENTION_DAYS=0', async () => {
    const oldMs = BASE_NOW - 200 * 60 * 60 * 1000; // 200h ago (> 168h default)
    const freshMs = BASE_NOW - 2 * 60 * 60 * 1000; // 2h ago
    await collection('crisis_snapshots').insertMany([
      { _id: 'snap-old', disaster_id: 'd1', captured_at: oldMs, cells: [] },
      { _id: 'snap-fresh', disaster_id: 'd1', captured_at: freshMs, cells: [] },
    ]);

    const res = await retentionService.purgeExpiredSnapshots(BASE_NOW);
    expect(res.purged).toBe(1);
    const remaining = await collection('crisis_snapshots').find({}).toArray();
    expect(remaining.map((r) => r._id)).toEqual(['snap-fresh']);
  });
});
