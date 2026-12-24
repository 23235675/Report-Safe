import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import express from 'express';
import { setup, closeDb } from '../server/src/db/setup.js';
import { connect, collection } from '../server/src/db/mongo.js';
import { hashToken } from '../server/src/lib/authGuard.js';
import { getGridCell } from '../server/src/lib/geo.js';
import adminRouter from '../server/src/routes/admin/index.js';
import frontlineFusionEngine from '../server/src/services/frontlineFusionEngine.js';

function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function seedLevel3Burst(nowMs) {
  const lat = 22.2801;
  const lng = 114.1594;
  const gridId = getGridCell(lat, lng).gridId;
  const docs = [
    {
      _id: crypto.randomUUID(),
      source_type: 'cfats_fire',
      trust_tier: 'TIER_1_OFFICIAL',
      lat,
      lng,
      grid_id: gridId,
      life_threat_tags: ['fire', 'smoke'],
      summary: 'CFATS alarm triggered',
      observed_at: nowMs - 15_000,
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
      summary: `999 call #${i + 1}`,
      observed_at: nowMs - 10_000 + i * 1000,
      expires_at: nowMs + 3_600_000,
    })),
  ];
  await collection('frontline_signals').insertMany(docs);
}

describe('Frontline Auto-Trigger Switch & Admin Operations APIs', () => {
  let server;
  let baseUrl;
  let adminToken;

  beforeAll(async () => {
    await connect();
    await setup();
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRouter());
    const started = await startServer(app);
    server = started.server;
    baseUrl = started.url;
    adminToken = 'test-frontline-admin-token-001';
    await collection('users').updateOne(
      { _id: 'test-frontline-super-admin' },
      {
        $set: {
          phone: '+85299990001',
          name: 'Frontline Test Admin',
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
    if (server) await new Promise((r) => server.close(r));
    await closeDb();
  });

  beforeEach(async () => {
    await Promise.all([
      collection('frontline_signals').deleteMany({}),
      collection('trigger_candidates').deleteMany({}),
      collection('disasters').deleteMany({}),
      collection('audit_logs').deleteMany({ entity_id: 'frontline_auto_trigger' }),
      collection('system_settings').updateOne(
        { _id: 'frontline_auto_trigger' },
        { $set: { enabled: true, updated_at: Date.now() } },
        { upsert: true }
      ),
    ]);
  });

  it('auto-activates Level 3 disaster when frontline_auto_trigger is true (default)', async () => {
    const nowMs = Date.now();
    await seedLevel3Burst(nowMs);

    const summary = await frontlineFusionEngine.runFusionScan(null, { nowMs });
    expect(summary.auto_activated).toBe(1);
    const activeCount = await collection('disasters').countDocuments({ active: true });
    expect(activeCount).toBe(1);
  });

  it('toggles frontline_auto_trigger to false via admin API, logs audit, and degrades Level 3 to PENDING_CONFIRM', async () => {
    // 1. Toggle OFF via admin API
    const patchRes = await fetch(`${baseUrl}/api/admin/settings/frontline-auto-trigger`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.data.enabled).toBe(false);

    // 2. Verify audit_logs entry written
    const audit = await collection('audit_logs').findOne({
      entity: 'system_settings',
      entity_id: 'frontline_auto_trigger',
    });
    expect(audit).toBeTruthy();
    expect(audit.details).toContain('false');

    // 3. Seed Level 3 burst — MUST NOT auto-activate, MUST create PENDING_CONFIRM candidate
    const nowMs = Date.now();
    await seedLevel3Burst(nowMs);
    const summary = await frontlineFusionEngine.runFusionScan(null, { nowMs });

    expect(summary.auto_activated).toBe(0);
    expect(summary.candidates_created).toBe(1);

    const activeDisasters = await collection('disasters').countDocuments({ active: true });
    expect(activeDisasters).toBe(0);

    const cand = await collection('trigger_candidates').findOne({ status: 'PENDING_CONFIRM' });
    expect(cand).toBeTruthy();
    expect(cand.reason_codes).toContain('AUTO_TRIGGER_SUPPRESSED');
  });

  it('serves enhanced /stats plus /frontline, /incidents, and /tsp admin endpoints', async () => {
    const headers = { Authorization: `Bearer ${adminToken}` };
    const [statsRes, frRes, incRes, tspRes] = await Promise.all([
      fetch(`${baseUrl}/api/admin/stats`, { headers }),
      fetch(`${baseUrl}/api/admin/frontline`, { headers }),
      fetch(`${baseUrl}/api/admin/incidents`, { headers }),
      fetch(`${baseUrl}/api/admin/tsp`, { headers }),
    ]);

    expect(statsRes.status).toBe(200);
    const statsJson = await statsRes.json();
    expect(statsJson.data.engines).toBeDefined();
    expect(statsJson.data.engines.frontline_auto_trigger).toBe(true);
    expect(statsJson.data.infrastructure).toBeDefined();
    expect(statsJson.data.retention).toBeDefined();

    expect(frRes.status).toBe(200);
    const frJson = await frRes.json();
    expect(Array.isArray(frJson.data.signals)).toBe(true);
    expect(Array.isArray(frJson.data.candidates)).toBe(true);

    expect(incRes.status).toBe(200);
    expect(Array.isArray((await incRes.json()).data)).toBe(true);

    expect(tspRes.status).toBe(200);
    const tspJson = await tspRes.json();
    expect(Array.isArray(tspJson.data.towers)).toBe(true);
    expect(Array.isArray(tspJson.data.inferred)).toBe(true);
  });
});
