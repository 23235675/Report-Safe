import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';

// Runs against a disposable local MongoDB (see tests/_env.setup.js).
const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const realtimeService = require('../server/src/services/realtimeService');
const triggerEngine = require('../server/src/services/triggerEngine');

// Minimal fake Socket.IO instance — broadcast is spied so it is never used.
const fakeIo = {};

beforeAll(async () => {
  await setup();
}, 30000);

beforeEach(async () => {
  await collection('disasters').deleteMany({});
  triggerEngine._resetCursor();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeDb();
});

describe('triggerEngine.checkFeeds HKO parsing', () => {
  it('fetches and triggers from HKO warnsum and qem', async () => {
    // Enable disaster auto-trigger in settings
    await collection('system_settings').updateOne(
      { _id: 'disaster_auto_trigger' },
      { $set: { enabled: true } },
      { upsert: true }
    );

    global.fetch = vi.fn().mockImplementation((url) => {
      if (url.includes('warnsum')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ WRAINB: true }) // Black rainstorm
        });
      }
      if (url.includes('qem')) {
        return Promise.resolve({
          ok: true,
          text: () => Promise.resolve(JSON.stringify({ mag: "6.5", lat: "22.3", lon: "114.17" }))
        });
      }
      return Promise.reject(new Error('Unknown URL'));
    });

    vi.spyOn(realtimeService, 'broadcastDisasterAlert').mockImplementation(() => {});

    await triggerEngine.checkFeeds(fakeIo);

    const disasters = await collection('disasters').find({}).toArray();
    expect(disasters.length).toBeGreaterThanOrEqual(1);
    expect(disasters.some(d => d.type === 'flood')).toBe(true);
    expect(disasters.some(d => d.type === 'earthquake')).toBe(true);
  });
});

describe('triggerEngine.shouldTrigger thresholds', () => {
  it('magnitude 5.9 earthquake does NOT trigger', () => {
    expect(
      triggerEngine.shouldTrigger({ type: 'earthquake', magnitude: 5.9, severity: 1 })
    ).toBe(false);
  });

  it('magnitude 6.0 earthquake triggers', () => {
    expect(
      triggerEngine.shouldTrigger({ type: 'earthquake', magnitude: 6.0, severity: 1 })
    ).toBe(true);
  });

  it('severity 2 does NOT trigger', () => {
    expect(
      triggerEngine.shouldTrigger({ type: 'flood', severity: 2 })
    ).toBe(false);
  });

  it('severity 3 triggers', () => {
    expect(
      triggerEngine.shouldTrigger({ type: 'flood', severity: 3 })
    ).toBe(true);
  });
});

describe('triggerEngine.activateDisaster', () => {
  it('a magnitude 6.0 signal broadcasts the alert exactly once', async () => {
    const spy = vi
      .spyOn(realtimeService, 'broadcastDisasterAlert')
      .mockImplementation(() => {});

    const signal = {
      type: 'earthquake',
      magnitude: 6.0,
      severity: 4,
      lat: 24.15,
      lng: 120.68,
      radius_km: 25,
      description: 'test quake',
    };
    expect(triggerEngine.shouldTrigger(signal)).toBe(true);
    const disaster = await triggerEngine.activateDisaster(signal, fakeIo);

    expect(disaster).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);

    expect(await collection('disasters').countDocuments({})).toBe(1);
  });

  it('a duplicate signal in the same area does NOT create a second record', async () => {
    vi.spyOn(realtimeService, 'broadcastDisasterAlert').mockImplementation(() => {});

    const signal = {
      type: 'typhoon',
      severity: 4,
      lat: 22.32,
      lng: 114.17,
      radius_km: 50,
      description: 'typhoon',
    };

    const first = await triggerEngine.activateDisaster(signal, fakeIo);
    const second = await triggerEngine.activateDisaster(
      { ...signal, lat: 22.33, lng: 114.18 },
      fakeIo
    );

    expect(first).toBeTruthy();
    expect(second).toBeNull();

    expect(await collection('disasters').countDocuments({})).toBe(1);
  });
});

describe('POST /api/disasters/trigger auth guard (TC-E03)', () => {
  it('TC-E03: rejects missing or non-gov Bearer token with 401 Unauthorized', async () => {
    const express = require('express');
    const createDisastersRouter = require('../server/src/routes/disasters');
    const app = express();
    app.use(express.json());
    app.use('/api/disasters', createDisastersRouter(fakeIo));

    let srv;
    await new Promise((resolve) => { srv = app.listen(0, resolve); });
    const url = `http://127.0.0.1:${srv.address().port}/api/disasters/trigger`;
    const payload = { type: 'typhoon', severity: 4, lat: 22.3, lng: 114.17, radius_km: 30 };

    try {
      const noAuth = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(noAuth.status).toBe(401);

      const citizenAuth = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer citizen-non-gov-token',
        },
        body: JSON.stringify(payload),
      });
      expect(citizenAuth.status).toBe(401);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
