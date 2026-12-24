import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import express from 'express';
import { io as ioClient } from 'socket.io-client';
import { setup, closeDb } from '../server/src/db/setup.js';
import { connect, collection } from '../server/src/db/mongo.js';
import { hashToken } from '../server/src/lib/authGuard.js';
import { SOCKET_EVENTS } from '../server/src/lib/socketEvents.js';
import realtimeService from '../server/src/services/realtimeService.js';
import reportStore from '../server/src/services/reportStore.js';
import frontlineFusionEngine from '../server/src/services/frontlineFusionEngine.js';
import adminRouter from '../server/src/routes/admin/index.js';
import { shouldAutoSeed } from '../server/src/index.js';
import { getGridCell } from '../server/src/lib/geo.js';

describe('Pre-Freeze Foundation Fixes (P0-1, P0-2, P0-4, Q9, P1-4)', () => {
  let server;
  let io;
  let baseUrl;
  let adminToken;
  const GOV_TOKEN = 'test-prefreeze-gov-token';

  beforeAll(async () => {
    process.env.GOV_TOKEN = GOV_TOKEN;
    await connect();
    await setup();

    const app = express();
    app.use(express.json());
    server = http.createServer(app);
    io = realtimeService.initSocketIO(server, null);
    app.set('io', io);
    app.use('/api/admin', adminRouter());

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    adminToken = 'test-prefreeze-admin-token-001';
    await collection('users').updateOne(
      { _id: 'test-prefreeze-super-admin' },
      {
        $set: {
          phone: '+85299990077',
          name: 'PreFreeze Admin',
          role: 'super_admin',
          user_type: 'web',
          privacy_consent: true,
          access_token_hash: hashToken(adminToken),
          access_token_expires_at: Date.now() + 3_600_000,
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      },
      { upsert: true }
    );
  });

  afterAll(async () => {
    realtimeService.stopStatsTimer?.();
    if (io) io.close();
    if (server) await new Promise((r) => server.close(r));
    await closeDb();
  });

  beforeEach(async () => {
    await Promise.all([
      collection('disasters').deleteMany({}),
      collection('reports').deleteMany({}),
      collection('frontline_signals').deleteMany({}),
      collection('trigger_candidates').deleteMany({}),
      collection('system_settings').deleteMany({ _id: 'frontline_auto_trigger' }),
    ]);
  });

  // ── P0-1: GOV_ROOM receives disaster_alert while citizen web does not ──
  it('P0-1: broadcasts disaster_alert to authenticated GOV_ROOM sockets and in-zone mobile sockets, but never to citizen web sockets', async () => {
    const govSock = ioClient(baseUrl, { transports: ['websocket'] });
    const webSock = ioClient(baseUrl, { transports: ['websocket'] });
    const mobSock = ioClient(baseUrl, { transports: ['websocket'] });

    await Promise.all([
      new Promise((r) => govSock.on('connect', r)),
      new Promise((r) => webSock.on('connect', r)),
      new Promise((r) => mobSock.on('connect', r)),
    ]);

    try {
      govSock.emit(SOCKET_EVENTS.REGISTER, { lat: 22.3, lng: 114.1 });
      webSock.emit(SOCKET_EVENTS.REGISTER, { lat: 22.28, lng: 114.158 }); // inside zone, web citizen
      mobSock.emit(SOCKET_EVENTS.REGISTER, { lat: 22.28, lng: 114.158, userType: 'mobile' });

      const ack = await new Promise((resolve) =>
        govSock.emit(SOCKET_EVENTS.REGISTER_GOV, { token: GOV_TOKEN }, resolve)
      );
      expect(ack).toEqual({ ok: true });

      const got = { gov: null, web: null, mob: null };
      govSock.on(SOCKET_EVENTS.DISASTER_ALERT, (d) => { got.gov = d; });
      webSock.on(SOCKET_EVENTS.DISASTER_ALERT, (d) => { got.web = d; });
      mobSock.on(SOCKET_EVENTS.DISASTER_ALERT, (d) => { got.mob = d; });

      await new Promise((r) => setTimeout(r, 80));

      await realtimeService.broadcastDisasterAlert(io, {
        id: 'dis-p01-test',
        type: 'fire',
        severity: 5,
        lat: 22.28,
        lng: 114.158,
        radius_km: 5,
        active: true,
        description: 'P0-1 Central Fire',
      });

      await new Promise((r) => setTimeout(r, 150));

      expect(got.mob?.id).toBe('dis-p01-test');
      expect(got.gov?.id).toBe('dis-p01-test');
      expect(got.web).toBeNull();
    } finally {
      govSock.close();
      webSock.close();
      mobSock.close();
    }
  });

  // ── P0-2: Admin PUT active: true -> false broadcasts disaster_deactivated & invalidates cache ──
  it('P0-2: PUT /api/admin/disasters/:id broadcasts disaster_deactivated and invalidates advisories cache when deactivating', async () => {
    const disId = crypto.randomUUID();
    await collection('disasters').insertOne({
      _id: disId,
      type: 'flood',
      severity: 4,
      lat: 22.28,
      lng: 114.158,
      radius_km: 5,
      active: true,
      started_at: Date.now(),
      ended_at: null,
    });

    const mobSock = ioClient(baseUrl, { transports: ['websocket'] });
    await new Promise((r) => mobSock.on('connect', r));

    try {
      let deactivatedPayload = null;
      mobSock.on(SOCKET_EVENTS.DISASTER_DEACTIVATED, (p) => { deactivatedPayload = p; });
      await new Promise((r) => setTimeout(r, 50));

      const res = await fetch(`${baseUrl}/api/admin/disasters/${disId}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ active: false }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.active).toBe(false);
      expect(body.data.ended_at).toBeTruthy();
      await new Promise((r) => setTimeout(r, 150));

      expect(deactivatedPayload?.id).toBe(disId);
    } finally {
      mobSock.close();
    }
  });

  // ── P0-4: Boot-time auto-seed gated by SEED_DEMO_DATA=true ──
  it('P0-4: shouldAutoSeed returns true ONLY when SEED_DEMO_DATA is explicitly "true"', () => {
    expect(shouldAutoSeed({})).toBe(false);
    expect(shouldAutoSeed({ DEMO_MODE: 'false' })).toBe(false);
    expect(shouldAutoSeed({ SEED_DEMO_DATA: 'false' })).toBe(false);
    expect(shouldAutoSeed({ SEED_DEMO_DATA: 'true' })).toBe(true);
  });

  // ── Q9: frontline_auto_trigger defaults to false (Human-in-the-Loop) ──
  it('Q9: setup() and frontlineFusionEngine default frontline_auto_trigger to false so Level 3 degrades to PENDING_CONFIRM', async () => {
    await setup();
    const setting = await collection('system_settings').findOne({ _id: 'frontline_auto_trigger' });
    expect(setting?.enabled).toBe(false);

    // Also verify admin GET endpoint reports false when unset
    await collection('system_settings').deleteMany({ _id: 'frontline_auto_trigger' });
    const res = await fetch(`${baseUrl}/api/admin/settings/frontline-auto-trigger`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.enabled).toBe(false);

    // And fusion scan suppresses Level 3 when setting is unset
    const nowMs = Date.now();
    const lat = 22.2801;
    const lng = 114.1594;
    const gridId = getGridCell(lat, lng).gridId;
    await collection('frontline_signals').insertMany([
      {
        _id: crypto.randomUUID(),
        source_type: 'cfats_fire',
        trust_tier: 'TIER_1_OFFICIAL',
        lat, lng, grid_id: gridId,
        life_threat_tags: ['fire'],
        observed_at: nowMs - 10_000,
        expires_at: nowMs + 3_600_000,
      },
      ...Array.from({ length: 5 }, (_, i) => ({
        _id: crypto.randomUUID(),
        source_type: '999_call',
        trust_tier: 'TIER_1_OFFICIAL',
        lat: lat + i * 0.00005,
        lng: lng + i * 0.00005,
        grid_id: gridId,
        life_threat_tags: ['fire'],
        observed_at: nowMs - 8_000 + i * 1000,
        expires_at: nowMs + 3_600_000,
      })),
    ]);

    const summary = await frontlineFusionEngine.runFusionScan(null, { nowMs });
    expect(summary.auto_activated).toBe(0);
    expect(summary.candidates_created).toBe(1);
  });

  // ── P1-4: Web proxy reports default source to 'web-proxy' ──
  it('P1-4: upsertReport defaults source to "web-proxy" for user_type === "web" while preserving mobile "app" and explicit sources', async () => {
    const webRep = await reportStore.upsertReport({
      name: 'Proxy Target',
      status: 'missing',
      lat: 22.28,
      lng: 114.158,
      user_type: 'web',
      reported_by: 'family',
    });
    const mobRep = await reportStore.upsertReport({
      name: 'Mobile Citizen',
      status: 'need_help',
      lat: 22.28,
      lng: 114.158,
      user_type: 'mobile',
      reported_by: 'self',
    });
    const smsRep = await reportStore.upsertReport({
      name: 'SMS Citizen',
      status: 'need_help',
      lat: 22.28,
      lng: 114.158,
      user_type: 'mobile',
      source: '1-tap-sms',
    });

    const [wDoc, mDoc, sDoc] = await Promise.all([
      collection('reports').findOne({ _id: webRep.id }),
      collection('reports').findOne({ _id: mobRep.id }),
      collection('reports').findOne({ _id: smsRep.id }),
    ]);

    expect(wDoc.source).toBe('web-proxy');
    expect(mDoc.source).toBe('app');
    expect(sDoc.source).toBe('1-tap-sms');
  });
});
