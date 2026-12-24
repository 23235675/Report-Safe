import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
const express = require('express');
const crypto = require('crypto');
const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { DEFAULT_GOV_TOKEN } = require('../server/src/lib/authGuard');
const { getGridCell } = require('../server/src/lib/geo');
const reportStore = require('../server/src/services/reportStore');
const heatmapEngine = require('../server/src/services/heatmapEngine');

let server, base;

beforeAll(async () => {
  await setup();
  const app = express();
  app.use(express.json());
  app.use('/api/users', require('../server/src/routes/users')());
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
  await collection('users').deleteMany({});
  await collection('reports').deleteMany({});
  await collection('account_links').deleteMany({});
  await collection('device_push_tokens').deleteMany({});
  await collection('safe_places').deleteMany({});
  await collection('danger_grid_cache').deleteMany({});
});

describe('P1-2 PDPO Section 59 Active-vs-Resolved Erasure Split', () => {
  it('retains exact coords & floor on unresolved distress reports while coarsening coords and stripping floor on resolved reports (safe/rescued/deceased)', async () => {
    const userId = `u-${crypto.randomUUID()}`;
    const now = Date.now();
    // Pick exact coordinates that are NOT already on the 250m grid center
    const exactLat = 22.28011;
    const exactLng = 114.15911;
    const expectedCell = getGridCell(exactLat, exactLng);
    expect(expectedCell.cLat).not.toBe(exactLat);
    expect(expectedCell.cLng).not.toBe(exactLng);

    await collection('users').insertOne({
      _id: userId,
      phone: '+85291234567',
      name: 'Chan Tai Man',
      name_lower: 'chan tai man',
      personal_id: 'A1234563',
      role: 'citizen',
      user_type: 'mobile',
      privacy_consent: true,
      created_at: now,
      updated_at: now,
    });

    await collection('reports').insertMany([
      {
        _id: 'r_active',
        user_id: userId,
        name: 'Chan Tai Man',
        name_lower: 'chan tai man',
        phone: '+85291234567',
        personal_id: 'A1234563',
        medical_notes: 'Asthma',
        status: 'need_help',
        lat: exactLat,
        lng: exactLng,
        floor: '12/F',
        floor_num: 12,
        user_type: 'mobile',
        created_at: now,
        updated_at: now,
      },
      {
        _id: 'r_safe',
        user_id: userId,
        name: 'Chan Tai Man',
        name_lower: 'chan tai man',
        phone: '+85291234567',
        status: 'safe',
        lat: exactLat,
        lng: exactLng,
        floor: '12/F',
        floor_num: 12,
        user_type: 'mobile',
        created_at: now,
        updated_at: now,
      },
      {
        _id: 'r_rescued',
        user_id: userId,
        name: 'Chan Tai Man',
        name_lower: 'chan tai man',
        status: 'rescued',
        lat: exactLat,
        lng: exactLng,
        floor: '8/F',
        floor_num: 8,
        user_type: 'mobile',
        created_at: now,
        updated_at: now,
      },
      {
        _id: 'r_deceased',
        reported_for_user_id: userId,
        name: 'Chan Tai Man',
        name_lower: 'chan tai man',
        status: 'deceased',
        lat: exactLat,
        lng: exactLng,
        floor: '3/F',
        floor_num: 3,
        user_type: 'mobile',
        created_at: now,
        updated_at: now,
      },
    ]);

    const res = await fetch(`${base}/api/users/${userId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${DEFAULT_GOV_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.reportsScrubbed).toBe(4);

    // Unresolved active distress: PII scrubbed, exact coords + floor retained (PDPO s.59)
    const active = await collection('reports').findOne({ _id: 'r_active' });
    expect(active.name).toBe('Erased');
    expect(active.phone).toBeNull();
    expect(active.personal_id).toBeNull();
    expect(active.medical_notes).toBeNull();
    expect(active.user_id).toBeNull();
    expect(active.lat).toBe(exactLat);
    expect(active.lng).toBe(exactLng);
    expect(active.floor).toBe('12/F');
    expect(active.floor_num).toBe(12);

    // Resolved reports: PII scrubbed, floor cleared, coords snapped to 250m grid center
    for (const id of ['r_safe', 'r_rescued', 'r_deceased']) {
      const doc = await collection('reports').findOne({ _id: id });
      expect(doc.name).toBe('Erased');
      expect(doc.user_id).toBeNull();
      expect(doc.reported_for_user_id).toBeNull();
      expect(doc.floor).toBeNull();
      expect(doc.floor_num).toBeNull();
      expect(doc.lat).toBe(expectedCell.cLat);
      expect(doc.lng).toBe(expectedCell.cLng);
    }

    // Stats & heatmap remain valid without NaN
    const stats = await reportStore.getStats({ excludeWeb: true });
    expect(stats.total).toBe(4);
    await expect(heatmapEngine.updateHeatmap()).resolves.toBeUndefined();
  });

  it('scrubs resolved reports with null coordinates cleanly without NaN and handles users with zero reports', async () => {
    const uNull = `u-null-${crypto.randomUUID()}`;
    const uZero = `u-zero-${crypto.randomUUID()}`;
    const now = Date.now();

    await collection('users').insertMany([
      { _id: uNull, phone: '+85292222222', name: 'Null Coords', name_lower: 'null coords', role: 'citizen', user_type: 'mobile', created_at: now },
      { _id: uZero, phone: '+85293333333', name: 'Zero Reports', name_lower: 'zero reports', role: 'citizen', user_type: 'mobile', created_at: now },
    ]);
    await collection('reports').insertOne({
      _id: 'r_null_coords',
      user_id: uNull,
      name: 'Null Coords',
      name_lower: 'null coords',
      status: 'safe',
      lat: null,
      lng: null,
      floor: '5/F',
      floor_num: 5,
      created_at: now,
      updated_at: now,
    });

    const resNull = await reportStore.eraseUserData(uNull);
    expect(resNull).toEqual({ deleted: 1, reportsScrubbed: 1 });
    const scrubbed = await collection('reports').findOne({ _id: 'r_null_coords' });
    expect(scrubbed.lat).toBeNull();
    expect(scrubbed.lng).toBeNull();
    expect(scrubbed.floor).toBeNull();
    expect(scrubbed.floor_num).toBeNull();

    const resZero = await reportStore.eraseUserData(uZero);
    expect(resZero).toEqual({ deleted: 1, reportsScrubbed: 0 });

    // Idempotent crash-recovery sweep
    const sweep = await reportStore.finalizePendingErasures();
    expect(sweep.finalized).toBe(0);
  });
});
