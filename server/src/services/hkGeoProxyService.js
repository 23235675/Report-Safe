'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Hong Kong Real Geographic Data Proxy Service (Phase 4C)
 * ---------------------------------------------------------------------------
 * Proxies official Hong Kong open geo endpoints with:
 *   - Strict upstream timeout (default 4000ms via AbortController)
 *   - In-memory TTL + LRU cache (zero MongoDB/Cosmos DB writes or indexes)
 *   - Bundled local HK fallback snapshots (never returns HTTP 500 on outage)
 *   - Explicit `source_status`: 'live' | 'cache' | 'fallback'
 *
 * Uses modern CSDI OGC WFS / DATA.GOV.HK endpoints (NEVER legacy geodata.gov.hk
 * or deprecated DQS services).
 */

const DEFAULT_TIMEOUT_MS = 4000;
const BUILDINGS_TTL_MS = 15 * 60 * 1000;
const SHELTERS_TTL_MS = 30 * 60 * 1000;
const MAX_BUILDING_CACHE_ENTRIES = 50;

// Default HK Victoria Harbour / Central–Kowloon bounding box [minLng, minLat, maxLng, maxLat]
const DEFAULT_HK_BBOX = [114.12, 22.23, 114.21, 22.34];

const DEFAULT_CSDI_BUILDINGS_WFS_URL =
  process.env.CSDI_BUILDINGS_WFS_URL ||
  'https://portal.csdi.gov.hk/server/services/common/landsd_rcd_1637211194312_35158/MapServer/WFSServer';

const DEFAULT_HK_SHELTERS_API_URL =
  process.env.HK_SHELTERS_API_URL ||
  'https://portal.csdi.gov.hk/server/services/common/had_rcd_1634542283356_29001/MapServer/WFSServer?service=WFS&version=2.0.0&request=GetFeature&typeNames=csdi:HADTCS&outputFormat=GEOJSON&srsName=EPSG:4326';

const FALLBACK_BUILDINGS = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'data', 'hk-buildings-fallback.geojson'), 'utf8')
);
const FALLBACK_SHELTERS = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'data', 'hk-shelters-fallback.json'), 'utf8')
);

function parseBbox(raw) {
  if (!raw) return DEFAULT_HK_BBOX;
  const parts = String(raw).split(',').map((v) => Number(v.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return null;
  }
  const [minLng, minLat, maxLng, maxLat] = parts;
  if (minLng >= maxLng || minLat >= maxLat) return null;
  // Cap bbox span to 0.5 deg (~55km) to keep WFS responses fast and bounded
  if (maxLng - minLng > 0.5 || maxLat - minLat > 0.5) return null;
  return [minLng, minLat, maxLng, maxLat];
}

function bboxCacheKey(bbox) {
  return bbox.map((n) => n.toFixed(3)).join(',');
}

function filterFeaturesByBbox(featureCollection, bbox) {
  const [minLng, minLat, maxLng, maxLat] = bbox;
  const features = (featureCollection?.features || []).filter((f) => {
    const ring = f?.geometry?.coordinates?.[0];
    if (!Array.isArray(ring) || ring.length === 0) return true;
    return ring.some(([lng, lat]) => lng >= minLng && lng <= maxLng && lat >= minLat && lat <= maxLat);
  });
  return {
    type: 'FeatureCollection',
    features: features.length > 0 ? features : (featureCollection?.features || []),
  };
}

function normalizeCsdiBuildings(rawJson) {
  if (!rawJson || rawJson.type !== 'FeatureCollection' || !Array.isArray(rawJson.features)) {
    return null;
  }
  const features = rawJson.features
    .filter((f) => f && f.geometry && Array.isArray(f.geometry.coordinates))
    .slice(0, 200)
    .map((f, idx) => {
      const p = f.properties || {};
      const topH = Number(p.TopHeight);
      const baseH = Number(p.BaseHeight);
      const derivedHeight =
        Number.isFinite(topH) && topH > 0
          ? Number.isFinite(baseH) && baseH >= 0 && topH > baseH
            ? Math.round((topH - baseH) * 10) / 10
            : Math.round(topH * 10) / 10
          : null;
      const height =
        Number(p.height_m ?? p.MAXHEIGHT ?? p.BUILDINGHEIGHT ?? p.HEIGHT ?? 0) || derivedHeight;
      return {
        type: 'Feature',
        properties: {
          csuid: String(p.csuid ?? p.BuildingCSUID ?? p.BUILDINGCSUID ?? p.GmlID ?? p.OBJECTID ?? `csdi-${idx}`),
          name_tc: String(p.name_tc ?? p.BuildingNameTC ?? p.CHINESENAME ?? p.NAME_TC ?? p.BUILDINGNAME_TC ?? '').trim(),
          name_en: String(p.name_en ?? p.BuildingNameEN ?? p.ENGLISHNAME ?? p.NAME_EN ?? p.BUILDINGNAME_EN ?? '').trim(),
          district: String(p.district ?? p.DistrictTC ?? p.DISTRICT_TC ?? p.DISTRICT ?? '').trim(),
          height_m: height,
          floors: Number(p.floors ?? p.Storeys ?? p.NUMOFFLOORS ?? 0) || null,
          building_type: String(p.building_type ?? p.BuildingBlockType ?? p.BUILDINGTYPE ?? p.CATEGORY ?? 'Building').trim(),
        },
        geometry: f.geometry,
      };
    });
  return { type: 'FeatureCollection', features };
}

function normalizeOfficialShelters(rawJson) {
  if (!rawJson) return null;
  // Support both GeoJSON FeatureCollection (CSDI WFS) and flat JSON arrays (DATA.GOV.HK)
  const list = rawJson.type === 'FeatureCollection' && Array.isArray(rawJson.features)
    ? rawJson.features.map((f, idx) => {
        const p = f.properties || {};
        const coords = f.geometry?.coordinates || [];
        return {
          id: String(p.id ?? p.GmlID ?? p.OBJECTID ?? `had-${idx}`),
          name: String(p.name ?? p.NameTC ?? p.NAME_TC ?? p.FacilityNameTC ?? p.NameEN ?? p.NAME_EN ?? 'Temporary Shelter').trim(),
          name_en: String(p.name_en ?? p.NameEN ?? p.NAME_EN ?? p.FacilityNameEN ?? '').trim(),
          district: String(p.district ?? p.DistrictTC ?? p.DISTRICT_TC ?? p.DistrictEN ?? '').trim(),
          address: String(p.address ?? p.AddressTC ?? p.ADDRESS_TC ?? p.AddressEN ?? '').trim(),
          lat: Number(p.lat ?? p.Latitude ?? p.LATITUDE ?? coords[1]),
          lng: Number(p.lng ?? p.Longitude ?? p.LONGITUDE ?? coords[0]),
          type: 'shelter',
          source: 'had_official',
        };
      })
    : Array.isArray(rawJson)
      ? rawJson.map((item, idx) => ({
          id: String(item.id ?? `had-${idx}`),
          name: String(item.name ?? item.NAME_TC ?? item.FacilityNameTC ?? 'Temporary Shelter').trim(),
          name_en: String(item.name_en ?? item.NAME_EN ?? item.FacilityNameEN ?? '').trim(),
          district: String(item.district ?? item.DISTRICT_TC ?? '').trim(),
          address: String(item.address ?? item.ADDRESS_TC ?? '').trim(),
          lat: Number(item.lat ?? item.LATITUDE),
          lng: Number(item.lng ?? item.LONGITUDE),
          type: 'shelter',
          source: 'had_official',
        }))
      : null;

  if (!list) return null;
  const valid = list.filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng));
  return valid.length > 0 ? valid : null;
}

async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json, application/geo+json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Upstream HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function createHkGeoProxyService(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const buildingsTtlMs = options.buildingsTtlMs ?? BUILDINGS_TTL_MS;
  const sheltersTtlMs = options.sheltersTtlMs ?? SHELTERS_TTL_MS;
  const buildingsWfsUrl = options.buildingsWfsUrl || DEFAULT_CSDI_BUILDINGS_WFS_URL;
  const sheltersApiUrl = options.sheltersApiUrl || DEFAULT_HK_SHELTERS_API_URL;

  const buildingsCache = new Map(); // key -> { geojson, fetchedAt, expiresAt }
  let sheltersCache = null;         // { shelters, fetchedAt, expiresAt }

  function setBuildingCache(key, geojson, now) {
    if (buildingsCache.size >= MAX_BUILDING_CACHE_ENTRIES) {
      const oldestKey = buildingsCache.keys().next().value;
      buildingsCache.delete(oldestKey);
    }
    buildingsCache.set(key, {
      geojson,
      fetchedAt: new Date(now).toISOString(),
      expiresAt: now + buildingsTtlMs,
    });
  }

  async function getBuildings(rawBbox) {
    const bbox = parseBbox(rawBbox);
    if (!bbox) {
      return { error: 'Invalid bbox parameter. Expected minLng,minLat,maxLng,maxLat (span <= 0.5 deg).' };
    }
    const now = Date.now();
    const key = bboxCacheKey(bbox);
    const cached = buildingsCache.get(key);
    if (cached && cached.expiresAt > now) {
      return {
        ok: true,
        source_status: 'cache',
        bbox,
        fetched_at: cached.fetchedAt,
        count: cached.geojson.features.length,
        geojson: cached.geojson,
      };
    }

    // WFS 2.0 EPSG:4326 requires lat,lon axis order (minLat,minLng,maxLat,maxLng)
    const [minLng, minLat, maxLng, maxLat] = bbox;
    const url =
      `${buildingsWfsUrl}?service=WFS&version=2.0.0&request=GetFeature` +
      `&typeNames=csdi:Building&outputFormat=GEOJSON&srsName=EPSG:4326&count=200` +
      `&bbox=${minLat},${minLng},${maxLat},${maxLng},EPSG:4326`;

    try {
      const raw = await fetchJsonWithTimeout(url, fetchImpl, timeoutMs);
      const normalized = normalizeCsdiBuildings(raw);
      if (normalized && normalized.features.length > 0) {
        setBuildingCache(key, normalized, now);
        return {
          ok: true,
          source_status: 'live',
          bbox,
          fetched_at: new Date(now).toISOString(),
          count: normalized.features.length,
          geojson: normalized,
        };
      }
    } catch {
      // Upstream timeout / network error — degrade gracefully without 500
    }

    if (cached) {
      return {
        ok: true,
        source_status: 'cache',
        bbox,
        fetched_at: cached.fetchedAt,
        count: cached.geojson.features.length,
        geojson: cached.geojson,
      };
    }

    const fallbackGeoJson = filterFeaturesByBbox(FALLBACK_BUILDINGS, bbox);
    return {
      ok: true,
      source_status: 'fallback',
      bbox,
      fetched_at: new Date(now).toISOString(),
      count: fallbackGeoJson.features.length,
      geojson: fallbackGeoJson,
    };
  }

  async function getOfficialShelters() {
    const now = Date.now();
    if (sheltersCache && sheltersCache.expiresAt > now) {
      return {
        ok: true,
        source_status: 'cache',
        fetched_at: sheltersCache.fetchedAt,
        count: sheltersCache.shelters.length,
        shelters: sheltersCache.shelters,
      };
    }

    try {
      const raw = await fetchJsonWithTimeout(sheltersApiUrl, fetchImpl, timeoutMs);
      const normalized = normalizeOfficialShelters(raw);
      if (normalized && normalized.length > 0) {
        sheltersCache = {
          shelters: normalized,
          fetchedAt: new Date(now).toISOString(),
          expiresAt: now + sheltersTtlMs,
        };
        return {
          ok: true,
          source_status: 'live',
          fetched_at: sheltersCache.fetchedAt,
          count: normalized.length,
          shelters: normalized,
        };
      }
    } catch {
      // Upstream timeout / network error — degrade gracefully without 500
    }

    if (sheltersCache) {
      return {
        ok: true,
        source_status: 'cache',
        fetched_at: sheltersCache.fetchedAt,
        count: sheltersCache.shelters.length,
        shelters: sheltersCache.shelters,
      };
    }

    return {
      ok: true,
      source_status: 'fallback',
      fetched_at: new Date(now).toISOString(),
      count: FALLBACK_SHELTERS.length,
      shelters: FALLBACK_SHELTERS,
    };
  }

  function clearCache() {
    buildingsCache.clear();
    sheltersCache = null;
  }

  return {
    getBuildings,
    getOfficialShelters,
    clearCache,
  };
}

module.exports = {
  createHkGeoProxyService,
  parseBbox,
  DEFAULT_HK_BBOX,
};
