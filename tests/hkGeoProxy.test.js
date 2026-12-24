'use strict';

import http from 'node:http';
import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import createHkGeoRouter from '../server/src/routes/hkGeo.js';

async function withServer(serviceOptions, fn) {
  const app = express();
  app.use('/api/hk-geo', createHkGeoRouter(serviceOptions));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('Phase 4C — /api/hk-geo Cached Proxy & Offline Fallback', () => {
  it('GET /api/hk-geo/buildings returns live normalized GeoJSON and caches subsequent requests', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {
              BUILDINGCSUID: 'CSDI-LIVE-001',
              CHINESENAME: '中環中心',
              ENGLISHNAME: 'The Center',
              DISTRICT_TC: '中西區',
              MAXHEIGHT: 346,
              NUMOFFLOORS: 73,
              BUILDINGTYPE: 'Commercial',
            },
            geometry: {
              type: 'Polygon',
              coordinates: [[[114.1545, 22.2845], [114.1552, 22.2845], [114.1552, 22.2852], [114.1545, 22.2852], [114.1545, 22.2845]]],
            },
          },
        ],
      }),
    });

    await withServer({ fetchImpl: fetchMock, timeoutMs: 1000 }, async (baseUrl) => {
      const r1 = await fetch(`${baseUrl}/api/hk-geo/buildings?bbox=114.14,22.27,114.17,22.29`);
      const b1 = await r1.json();
      expect(r1.status).toBe(200);
      expect(b1.ok).toBe(true);
      expect(b1.source_status).toBe('live');
      expect(b1.count).toBe(1);
      expect(b1.geojson.features[0].properties.name_tc).toBe('中環中心');
      expect(b1.geojson.features[0].properties.height_m).toBe(346);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Second request for same bbox hits TTL cache without calling upstream
      const r2 = await fetch(`${baseUrl}/api/hk-geo/buildings?bbox=114.14,22.27,114.17,22.29`);
      const b2 = await r2.json();
      expect(r2.status).toBe(200);
      expect(b2.source_status).toBe('cache');
      expect(b2.count).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('GET /api/hk-geo/buildings gracefully degrades to local HK fallback on upstream failure (never HTTP 500)', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('ETIMEDOUT'));

    await withServer({ fetchImpl: fetchMock, timeoutMs: 200 }, async (baseUrl) => {
      const r = await fetch(`${baseUrl}/api/hk-geo/buildings?bbox=114.14,22.27,114.17,22.29`);
      const body = await r.json();
      expect(r.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.source_status).toBe('fallback');
      expect(body.count).toBeGreaterThan(0);
      expect(body.geojson.type).toBe('FeatureCollection');
      expect(body.geojson.features[0].properties.name_tc).toBeTruthy();
    });
  });

  it('GET /api/hk-geo/buildings rejects malformed or overly wide bbox with HTTP 400', async () => {
    const fetchMock = vi.fn();

    await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
      const badFormat = await fetch(`${baseUrl}/api/hk-geo/buildings?bbox=not-a-bbox`);
      expect(badFormat.status).toBe(400);

      const tooWide = await fetch(`${baseUrl}/api/hk-geo/buildings?bbox=113.0,21.0,115.0,23.5`);
      expect(tooWide.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('GET /api/hk-geo/shelters serves live -> cache and degrades cleanly to fallback on outage', async () => {
    const liveFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {
              OBJECTID: 101,
              NAME_TC: '堅尼地城社區綜合大樓臨時庇護中心',
              NAME_EN: 'Kennedy Town Community Complex Temporary Shelter',
              DISTRICT_TC: '中西區',
              ADDRESS_TC: '香港堅尼地城石山街12號',
            },
            geometry: { type: 'Point', coordinates: [114.1282, 22.2817] },
          },
        ],
      }),
    });

    await withServer({ fetchImpl: liveFetch, timeoutMs: 1000 }, async (baseUrl) => {
      const r1 = await fetch(`${baseUrl}/api/hk-geo/shelters`);
      const b1 = await r1.json();
      expect(r1.status).toBe(200);
      expect(b1.source_status).toBe('live');
      expect(b1.shelters[0].name).toBe('堅尼地城社區綜合大樓臨時庇護中心');

      const r2 = await fetch(`${baseUrl}/api/hk-geo/shelters`);
      const b2 = await r2.json();
      expect(r2.status).toBe(200);
      expect(b2.source_status).toBe('cache');
      expect(liveFetch).toHaveBeenCalledTimes(1);
    });

    // Outage simulation: returns HTTP 200 with bundled HAD fallback shelters
    const failingFetch = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    await withServer({ fetchImpl: failingFetch, timeoutMs: 200 }, async (baseUrl) => {
      const r3 = await fetch(`${baseUrl}/api/hk-geo/shelters`);
      const b3 = await r3.json();
      expect(r3.status).toBe(200);
      expect(b3.ok).toBe(true);
      expect(b3.source_status).toBe('fallback');
      expect(b3.count).toBeGreaterThanOrEqual(5);
      expect(b3.shelters[0].source).toBe('had_official');
    });
  });
});
