import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import express from 'express';
import { io as ioClient } from 'socket.io-client';

const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { getGovToken } = require('../server/src/lib/authGuard');
const { SOCKET_EVENTS } = require('../server/src/lib/socketEvents');
const { getGridCell } = require('../server/src/lib/geo');
const realtimeService = require('../server/src/services/realtimeService');
const crisisClassifier = require('../server/src/services/crisisClassifier');
const spatiotemporalPredictor = require('../server/src/services/spatiotemporalPredictor');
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

function waitForEvent(socket, eventName, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${eventName}`)), timeoutMs);
    socket.once(eventName, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe('FR-9.1 / FR-9.2 / NFR-SEC-07 — Sanitized Public Disaster Posture & Preemptive Evacuation Advisories', () => {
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
    if (io) await new Promise((resolve) => io.close(resolve));
    await closeDb();
  });

  beforeEach(async () => {
    spatiotemporalPredictor.invalidatePublicAdvisoriesCache?.();
    await Promise.all([
      collection('disasters').deleteMany({}),
      collection('reports').deleteMany({}),
      collection('tsp_inferred_states').deleteMany({}),
      collection('tsp_towers').deleteMany({}),
      collection('crisis_snapshots').deleteMany({}),
      collection('audit_logs').deleteMany({}),
    ]);
  });

  it('strips internal gov classification & quadrant_history from GET /api/disasters and exposes only sanitized public_posture', async () => {
    await collection('disasters').insertOne({
      _id: 'dis-pub-1',
      type: 'fire',
      severity: 5,
      lat: 22.28,
      lng: 114.1594,
      radius_km: 1.5,
      active: true,
      started_at: BASE_NOW,
      classification: {
        quadrant: 'CASE_2',
        life_threat: true,
        connectivity: 'DEGRADED_OFFLINE',
        override_drift: { detected: true, severity: 'CRITICAL', auto_quadrant: 'CASE_1', reasons: ['internal'] },
        breakdown: { axis_a: [{ factor: 'Secret', detail: 'internal' }], axis_b: [] },
        manual_override: { life_threat: true, connectivity: 'DEGRADED_OFFLINE', reason: 'EOC lock' },
        auto_evaluated: { quadrant: 'CASE_1', life_threat: true, connectivity: 'ONLINE' },
        _hysteresis: { axis_a_safe_cycles: 0, axis_b_online_cycles: 0 },
        evaluated_at: BASE_NOW + 5000,
      },
      quadrant_history: [{ from: 'CASE_1', to: 'CASE_2', at: BASE_NOW + 5000, reason: 'internal' }],
    });

    const res = await reqJson('/api/disasters');
    expect(res.status).toBe(200);
    expect(res.data.data).toHaveLength(1);
    const d = res.data.data[0];

    expect(d.classification).toBeUndefined();
    expect(d.quadrant_history).toBeUndefined();
    expect(d.override_drift).toBeUndefined();
    expect(d.breakdown).toBeUndefined();
    expect(d.manual_override).toBeUndefined();
    expect(d.public_posture).toEqual({
      quadrant: 'CASE_2',
      life_threat: true,
      connectivity: 'DEGRADED_OFFLINE',
      updated_at: BASE_NOW + 5000,
    });
  });

  it('emits disaster:public_posture_changed to GLOBAL_ROOM only on effective quadrant change, never on drift-only', async () => {
    await collection('disasters').insertOne({
      _id: 'dis-sock-1',
      type: 'fire',
      severity: 5,
      lat: 22.28,
      lng: 114.1594,
      radius_km: 1.5,
      active: true,
      started_at: BASE_NOW,
    });

    const mobileSocket = ioClient(baseUrl, { transports: ['websocket'] });
    await new Promise((resolve) => mobileSocket.on('connect', resolve));

    const posturePromise = waitForEvent(mobileSocket, SOCKET_EVENTS.DISASTER_PUBLIC_POSTURE_CHANGED);
    const govEvents = [];
    mobileSocket.on(SOCKET_EVENTS.DISASTER_QUADRANT_CHANGED, (p) => govEvents.push(p));

    // Initial classification sets CASE_1 -> emits public posture change
    await crisisClassifier.classifyActiveDisasters(io, { nowMs: BASE_NOW + 1000 });
    const first = await posturePromise;
    expect(first.disaster_id).toBe('dis-sock-1');
    expect(first.public_posture.quadrant).toBe('CASE_1');
    expect(first.classification).toBeUndefined();
    expect(first.override_drift).toBeUndefined();
    expect(govEvents).toHaveLength(0);

    // Override CASE_1 -> CASE_2 emits public posture change
    const secondPromise = waitForEvent(mobileSocket, SOCKET_EVENTS.DISASTER_PUBLIC_POSTURE_CHANGED);
    await reqJson('/api/disasters/dis-sock-1/classification', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${GOV_TOKEN}` },
      body: { connectivity: 'DEGRADED_OFFLINE', reason: 'Tower check' },
    });
    const second = await secondPromise;
    expect(second.public_posture.quadrant).toBe('CASE_2');
    expect(second.public_posture.connectivity).toBe('DEGRADED_OFFLINE');
    expect(govEvents).toHaveLength(0);

    mobileSocket.disconnect();
  });

  it('serves GET /api/disasters/public-advisories before /:id, suppresses LOW confidence, computes radial fallback direction, and omits PII/scores', async () => {
    await collection('disasters').insertOne({
      _id: 'dis-adv-1',
      type: 'fire',
      severity: 5,
      lat: 22.28,
      lng: 114.1594,
      radius_km: 2.5,
      active: true,
      started_at: BASE_NOW - 35 * 60_000,
    });

    const origin = getGridCell(22.28, 114.1594);

    // Only 1 snapshot -> LOW confidence -> must be suppressed (empty array)
    await collection('crisis_snapshots').insertOne({
      _id: 'snap-low-1',
      disaster_id: 'dis-adv-1',
      captured_at: BASE_NOW,
      quadrant: 'CASE_1',
      headcounts: { total_in_zone: 10, safe: 5, in_danger: 5, unresponsive: 0, rescued: 0, deceased: 0 },
      cells: [{
        grid_id: origin.gridId, ix: origin.ix, iy: origin.iy,
        center_lat: origin.cLat, center_lng: origin.cLng,
        danger_score: 60, area_state: 'HIGH_RISK', status: 'ACTIVE', reactivated: false, population: 10,
      }],
      spatial_metrics: spatiotemporalPredictor.computeSpatialMetrics([{
        grid_id: origin.gridId, ix: origin.ix, iy: origin.iy,
        center_lat: origin.cLat, center_lng: origin.cLng, danger_score: 60,
      }]),
    });

    const lowRes = await reqJson('/api/disasters/public-advisories');
    expect(lowRes.status).toBe(200);
    expect(lowRes.data.ok).toBe(true);
    expect(lowRes.data.data).toEqual([]);

    // Add 2nd snapshot at SAME centroid (radial expansion, no drift vector!) -> MEDIUM confidence
    spatiotemporalPredictor.invalidatePublicAdvisoriesCache();
    await collection('crisis_snapshots').insertOne({
      _id: 'snap-med-2',
      disaster_id: 'dis-adv-1',
      captured_at: BASE_NOW + 15 * 60_000,
      quadrant: 'CASE_1',
      headcounts: { total_in_zone: 15, safe: 5, in_danger: 10, unresponsive: 0, rescued: 0, deceased: 0 },
      cells: [{
        grid_id: origin.gridId, ix: origin.ix, iy: origin.iy,
        center_lat: origin.cLat, center_lng: origin.cLng,
        danger_score: 80, area_state: 'HIGH_RISK', status: 'ACTIVE', reactivated: false, population: 15,
      }],
      spatial_metrics: spatiotemporalPredictor.computeSpatialMetrics([{
        grid_id: origin.gridId, ix: origin.ix, iy: origin.iy,
        center_lat: origin.cLat, center_lng: origin.cLng, danger_score: 80,
      }]),
    });

    const medRes = await reqJson('/api/disasters/public-advisories');
    expect(medRes.status).toBe(200);
    expect(medRes.data.data).toHaveLength(1);
    const adv = medRes.data.data[0];
    expect(adv.disaster_id).toBe('dis-adv-1');
    expect(adv.horizon_min).toBe(15);
    expect(adv.confidence).toBe('MEDIUM');
    expect(typeof adv.expires_at).toBe('number');
    expect(adv.avoid_direction).toBeTruthy();
    expect(adv.safe_direction).toBeTruthy();
    expect(adv.emerging_cells.length).toBeGreaterThan(0);
    // Strict zero-PII & zero internal forecast fields
    expect(adv.recommendations).toBeUndefined();
    expect(adv.emerging_cells[0].exposed_population).toBeUndefined();
    expect(adv.emerging_cells[0].predicted_score).toBeUndefined();
    expect(adv.emerging_cells[0]).toHaveProperty('grid_id');
    expect(adv.emerging_cells[0]).toHaveProperty('center_lat');
    expect(adv.emerging_cells[0]).toHaveProperty('center_lng');
    expect(adv.emerging_cells[0]).toHaveProperty('bounds');
  });

  it('invalidates public-advisories cache and broadcasts disaster:evacuation_advisory on POST /api/admin/demo/phase3-progression', async () => {
    const prevDemo = process.env.DEMO_MODE;
    process.env.DEMO_MODE = 'true';
    const mobileSocket = ioClient(baseUrl, { transports: ['websocket'] });
    await new Promise((resolve) => mobileSocket.on('connect', resolve));

    try {
      // Prime cache with empty state
      const before = await reqJson('/api/disasters/public-advisories');
      expect(before.status).toBe(200);
      expect(before.data.data).toEqual([]);

      const advisoryPromise = waitForEvent(mobileSocket, SOCKET_EVENTS.DISASTER_EVACUATION_ADVISORY);
      const demoRes = await reqJson('/api/admin/demo/phase3-progression', { method: 'POST' });
      expect(demoRes.status).toBe(200);

      const emitted = await advisoryPromise;
      expect(emitted.confidence).toBe('HIGH');
      expect(emitted.horizon_min).toBe(15);
      expect(emitted.avoid_direction).toBeTruthy();
      expect(emitted.safe_direction).toBeTruthy();
      expect(emitted.emerging_cells.some((c) => c.grid_id === demoRes.data.data.emerging_cell_id)).toBe(true);

      // Cache must have been invalidated -> GET immediately reflects the new advisory
      const after = await reqJson('/api/disasters/public-advisories');
      expect(after.status).toBe(200);
      expect(after.data.data).toHaveLength(1);
      expect(after.data.data[0].emerging_cells.some((c) => c.grid_id === demoRes.data.data.emerging_cell_id)).toBe(true);

      // Deactivating the disaster must immediately invalidate public-advisories cache
      const deact = await reqJson(`/api/disasters/${demoRes.data.data.disaster_id}/deactivate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${GOV_TOKEN}` },
      });
      expect(deact.status).toBe(200);
      const afterDeact = await reqJson('/api/disasters/public-advisories');
      expect(afterDeact.status).toBe(200);
      expect(afterDeact.data.data).toEqual([]);

      // Re-seed and verify POST /api/admin/demo/reset also invalidates public-advisories cache
      await reqJson('/api/admin/demo/phase3-progression', { method: 'POST' });
      const seededAgain = await reqJson('/api/disasters/public-advisories');
      expect(seededAgain.data.data).toHaveLength(1);
      const resetRes = await reqJson('/api/admin/demo/reset', { method: 'POST' });
      expect(resetRes.status).toBe(200);
      const afterReset = await reqJson('/api/disasters/public-advisories');
      expect(afterReset.data.data).toEqual([]);
    } finally {
      mobileSocket.disconnect();
      if (prevDemo === undefined) delete process.env.DEMO_MODE;
      else process.env.DEMO_MODE = prevDemo;
    }
  });
});
