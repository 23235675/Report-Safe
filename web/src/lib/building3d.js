/**
 * Pure spatial, footprint projection, floor-estimation, and report-assignment
 * utilities for the Interactive 3D Multi-Floor Building view in /gov.
 * Zero external dependencies; safe for browser and Vitest.
 */

export const LAT_DEG_PER_250M = 0.00225;
export const LNG_DEG_PER_250M = 0.00243;
const METERS_PER_DEG_LAT = 111320;

export function formatGridCoord(gridId) {
  const m = String(gridId || '').match(/^(?:grid_|Grid\s*)?(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)$/i);
  if (!m) return String(gridId || '—');
  return `${Number(m[1]).toFixed(3)}°N, ${Number(m[2]).toFixed(3)}°E`;
}

/**
 * Extracts the primary outer ring ([ [lng, lat], ... ]) from a GeoJSON
 * Polygon or MultiPolygon geometry. For MultiPolygon, picks the polygon
 * whose outer ring has the largest bounding-box area.
 */
export function extractPrimaryOuterRing(geometry) {
  if (!geometry || !Array.isArray(geometry.coordinates)) return [];
  const sanitize = (ring) =>
    (Array.isArray(ring) ? ring : []).filter(
      (pt) => Array.isArray(pt) && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1]))
    ).map((pt) => [Number(pt[0]), Number(pt[1])]);

  if (geometry.type === 'Polygon') {
    return sanitize(geometry.coordinates[0]);
  }
  if (geometry.type === 'MultiPolygon') {
    let bestRing = [];
    let bestArea = -1;
    for (const poly of geometry.coordinates) {
      const ring = sanitize(poly?.[0]);
      if (ring.length < 3) continue;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const [x, y] of ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      const area = (maxX - minX) * (maxY - minY);
      if (area > bestArea) {
        bestArea = area;
        bestRing = ring;
      }
    }
    return bestRing;
  }
  return [];
}

export function polygonCentroid(ring) {
  if (!Array.isArray(ring) || ring.length === 0) return null;
  const lastIdx =
    ring.length > 1 &&
    ring[0][0] === ring[ring.length - 1][0] &&
    ring[0][1] === ring[ring.length - 1][1]
      ? ring.length - 1
      : ring.length;
  if (lastIdx <= 0) return null;
  let sumLng = 0;
  let sumLat = 0;
  for (let i = 0; i < lastIdx; i += 1) {
    sumLng += ring[i][0];
    sumLat += ring[i][1];
  }
  return { lng: sumLng / lastIdx, lat: sumLat / lastIdx };
}

export function pointInPolygon(lng, lat, ring) {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersect =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (px - ax) ** 2 + (py - ay) ** 2;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  return (px - projX) ** 2 + (py - projY) ** 2;
}

export function distanceToPolygonMeters(lng, lat, ring) {
  if (!Array.isArray(ring) || ring.length < 3) return Infinity;
  if (pointInPolygon(lng, lat, ring)) return 0;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const toM = (pLng, pLat) => [
    (pLng - lng) * METERS_PER_DEG_LAT * cosLat,
    (pLat - lat) * METERS_PER_DEG_LAT,
  ];
  let minSq = Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const [ax, ay] = toM(ring[i][0], ring[i][1]);
    const next = ring[(i + 1) % ring.length];
    const [bx, by] = toM(next[0], next[1]);
    const dSq = pointToSegmentDistSq(0, 0, ax, ay, bx, by);
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

function gridCellBounds(g) {
  if (Array.isArray(g?.bounds) && g.bounds.length >= 2) {
    const [[south, west], [north, east]] = g.bounds;
    return { south, west, north, east };
  }
  if (typeof g?.center_lat === 'number' && typeof g?.center_lng === 'number') {
    return {
      south: g.center_lat - LAT_DEG_PER_250M / 2,
      north: g.center_lat + LAT_DEG_PER_250M / 2,
      west: g.center_lng - LNG_DEG_PER_250M / 2,
      east: g.center_lng + LNG_DEG_PER_250M / 2,
    };
  }
  return null;
}

/**
 * Checks whether a building's centroid OR any outer-ring vertex falls inside
 * any active (non-CLEARED) 250m danger grid cell.
 * Returns the highest-danger matching gridCell, or null if outside all active zones.
 */
export function findActiveDangerGridForBuilding(ring, gridCells) {
  if (!Array.isArray(ring) || ring.length < 3 || !Array.isArray(gridCells)) return null;
  const centroid = polygonCentroid(ring);
  const testPoints = centroid ? [[centroid.lng, centroid.lat], ...ring] : ring;
  let best = null;
  for (const g of gridCells) {
    if ((g?.status || 'ACTIVE') === 'CLEARED') continue;
    const b = gridCellBounds(g);
    if (!b) continue;
    const hits = testPoints.some(
      ([lng, lat]) => lng >= b.west && lng <= b.east && lat >= b.south && lat <= b.north
    );
    if (hits) {
      if (!best || Number(g.danger_score || 0) > Number(best.danger_score || 0)) {
        best = g;
      }
    }
  }
  return best;
}

/**
 * Estimates total floors from CSDI/OpenFreeMap metadata with explicit Est. tagging.
 */
export function estimateBuildingFloors({ floors, height_m: heightM, building_type: buildingType } = {}) {
  const explicitFloors = Number(floors);
  const h = Number(heightM);
  const hasHeight = Number.isFinite(h) && h > 0;

  if (Number.isFinite(explicitFloors) && explicitFloors >= 1) {
    const n = Math.min(130, Math.round(explicitFloors));
    return {
      totalFloors: n,
      estimated: false,
      height_m: hasHeight ? Math.round(h) : null,
      label: hasHeight ? `${n}F (${Math.round(h)}m)` : `${n}F`,
    };
  }

  if (hasHeight) {
    const t = String(buildingType || '').toLowerCase();
    let metersPerFloor = 3.5;
    if (t.includes('resid') || t.includes('apart') || t.includes('hous')) metersPerFloor = 3.0;
    else if (t.includes('comm') || t.includes('office') || t.includes('gov')) metersPerFloor = 3.8;
    else if (t.includes('indust') || t.includes('ware')) metersPerFloor = 4.5;
    const n = Math.max(1, Math.min(120, Math.round(h / metersPerFloor)));
    return {
      totalFloors: n,
      estimated: true,
      height_m: Math.round(h),
      label: `Est. ${n}F (${Math.round(h)}m)`,
    };
  }

  return {
    totalFloors: 12,
    estimated: true,
    height_m: null,
    label: 'Est. 12F',
  };
}

/**
 * Projects a WGS84 outer ring into a normalized CSS `clip-path: polygon(...)`
 * and metric aspect ratio (width / height) for the 3D floor plate.
 */
export function normalizeFootprintClipPath(ring) {
  const fallback = {
    clipPath: 'polygon(6% 6%, 94% 6%, 94% 94%, 6% 94%)',
    aspectRatio: 1.35,
  };
  if (!Array.isArray(ring) || ring.length < 3) return fallback;
  const centroid = polygonCentroid(ring);
  if (!centroid) return fallback;
  const cosLat = Math.cos((centroid.lat * Math.PI) / 180) || 1;

  const pts = ring.map(([lng, lat]) => [
    (lng - centroid.lng) * cosLat,
    -(lat - centroid.lat), // screen Y goes down
  ]);

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (!(spanX > 0) || !(spanY > 0)) return fallback;

  const pad = 4;
  const scale = 100 - pad * 2;
  const polyStr = pts
    .map(([x, y]) => {
      const px = pad + ((x - minX) / spanX) * scale;
      const py = pad + ((y - minY) / spanY) * scale;
      return `${px.toFixed(1)}% ${py.toFixed(1)}%`;
    })
    .join(', ');

  return {
    clipPath: `polygon(${polyStr})`,
    aspectRatio: Math.max(0.55, Math.min(2.0, spanX / spanY)),
  };
}

export function parseFloorNumber(rawFloor) {
  if (rawFloor === null || rawFloor === undefined || String(rawFloor).trim() === '') {
    return { num: null, label: 'UNSPECIFIED', unspecified: true };
  }
  const s = String(rawFloor).trim().toUpperCase();
  if (s === 'G' || s === 'GF' || s === 'G/F' || s === 'GROUND') {
    return { num: 0, label: 'G/F', unspecified: false };
  }
  const bMatch = s.match(/^B(\d+)(?:\/F|F)?$/);
  if (bMatch) {
    const n = -Number(bMatch[1]);
    return { num: n, label: `B${bMatch[1]}`, unspecified: false };
  }
  const numMatch = s.match(/^(-?\d+)(?:\/F|F)?$/);
  if (numMatch) {
    const n = Number(numMatch[1]);
    return { num: n, label: n === 0 ? 'G/F' : `${n}/F`, unspecified: false };
  }
  return { num: null, label: 'UNSPECIFIED', unspecified: true };
}

function reportMatchesBuildingName(report, building) {
  const hay = `${report?.building || ''} ${report?.medical_notes || ''}`.toLowerCase();
  if (!hay.trim()) return false;
  const names = [building?.name_en, building?.name_tc]
    .map((v) => String(v || '').trim().toLowerCase())
    .filter((v) => v.length >= 3);
  return names.some((n) => hay.includes(n));
}

/**
 * Assigns each report to AT MOST ONE building (no duplicate assignment in
 * dense HK blocks):
 *   1. Strict point-in-polygon match -> approx: false
 *   2. Else single nearest building within maxBufferMeters (default 35m) -> approx: true
 *   3. Else normalized name match within 150m -> approx: true
 */
export function assignReportsToBuildings(reports, buildings, maxBufferMeters = 35) {
  const map = new Map();
  for (const b of buildings || []) {
    map.set(b.key, []);
  }
  if (!Array.isArray(reports) || !Array.isArray(buildings) || buildings.length === 0) {
    return map;
  }

  for (const r of reports) {
    const lat = Number(r?.lat);
    const lng = Number(r?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    // Pass 1: strict polygon containment
    let matched = null;
    for (const b of buildings) {
      if (pointInPolygon(lng, lat, b.ring)) {
        matched = { key: b.key, approx: false };
        break;
      }
    }

    // Pass 2: single nearest building within 35m buffer
    if (!matched) {
      let bestKey = null;
      let bestDist = Infinity;
      for (const b of buildings) {
        const d = distanceToPolygonMeters(lng, lat, b.ring);
        if (d <= maxBufferMeters && d < bestDist) {
          bestDist = d;
          bestKey = b.key;
        }
      }
      if (bestKey) {
        matched = { key: bestKey, approx: true };
      }
    }

    // Pass 3: building name mention within 150m
    if (!matched) {
      let bestKey = null;
      let bestDist = Infinity;
      for (const b of buildings) {
        if (!reportMatchesBuildingName(r, b)) continue;
        const d = distanceToPolygonMeters(lng, lat, b.ring);
        if (d <= 150 && d < bestDist) {
          bestDist = d;
          bestKey = b.key;
        }
      }
      if (bestKey) {
        matched = { key: bestKey, approx: true };
      }
    }

    if (matched) {
      map.get(matched.key).push({ ...r, approx: matched.approx });
    }
  }

  return map;
}

const CRITICAL_STATUSES = new Set([
  'need_help',
  'injured',
  'missing',
  'verified_missing',
  'potentially_missing',
  'awaiting_response',
]);

/**
 * Builds the full 1F..NF elevation spine plus a windowed 3D cutaway slice
 * (<= maxWindow plates) so 44F-88F HK skyscrapers render smoothly at 60fps.
 */
export function buildWindowedFloors({
  totalFloors = 12,
  reports = [],
  selectedFloor = null,
  maxWindow = 8,
  mode = 'active', // 'active' | 'focus'
}) {
  const byFloor = new Map();
  const unspecifiedReports = [];
  let maxObservedFloor = Math.max(1, Number(totalFloors) || 12);
  let minObservedFloor = 0;

  for (const r of reports || []) {
    const parsed = parseFloorNumber(r.floor);
    if (parsed.unspecified) {
      unspecifiedReports.push(r);
    } else {
      if (parsed.num > maxObservedFloor) maxObservedFloor = parsed.num;
      if (parsed.num < minObservedFloor) minObservedFloor = parsed.num;
      if (!byFloor.has(parsed.num)) byFloor.set(parsed.num, []);
      byFloor.get(parsed.num).push(r);
    }
  }

  // Full elevation spine (top -> bottom)
  const elevationSpine = [];
  for (let n = maxObservedFloor; n >= minObservedFloor; n -= 1) {
    const list = byFloor.get(n) || [];
    const criticalCount = list.filter((r) => CRITICAL_STATUSES.has(r.status)).length;
    elevationSpine.push({
      num: n,
      label: n === 0 ? 'G/F' : n < 0 ? `B${Math.abs(n)}` : `${n}/F`,
      reports: list,
      count: list.length,
      criticalCount,
      hasCritical: criticalCount > 0,
      hasReports: list.length > 0,
      tone: criticalCount > 0 ? 'crit' : list.length > 0 ? 'mono' : 'idle',
    });
  }

  // Determine default selected floor if none provided
  let activeFloor = selectedFloor;
  if (activeFloor === null || activeFloor === undefined) {
    const firstCrit = elevationSpine.find((f) => f.hasCritical);
    const firstRep = elevationSpine.find((f) => f.hasReports);
    activeFloor = firstCrit ? firstCrit.num : firstRep ? firstRep.num : 0;
  }

  let visibleFloors = [];
  if (mode === 'active') {
    const populated = elevationSpine.filter((f) => f.hasReports || f.num === activeFloor);
    if (populated.length > 0) {
      // Keep selectedFloor + highest-priority floors up to maxWindow
      const picked = [...populated]
        .sort((a, b) => {
          if (a.num === activeFloor) return -1;
          if (b.num === activeFloor) return 1;
          if (b.criticalCount !== a.criticalCount) return b.criticalCount - a.criticalCount;
          return b.count - a.count;
        })
        .slice(0, maxWindow)
        .sort((a, b) => b.num - a.num);
      visibleFloors = picked;
    } else {
      // No reports on specific floors: show a balanced sample window including G/F and top
      const step = Math.max(1, Math.floor(elevationSpine.length / Math.min(maxWindow, 6)));
      for (let i = 0; i < elevationSpine.length && visibleFloors.length < Math.min(maxWindow, 6); i += step) {
        visibleFloors.push(elevationSpine[i]);
      }
      const ground = elevationSpine.find((f) => f.num === 0);
      if (ground && !visibleFloors.some((f) => f.num === 0)) {
        visibleFloors[visibleFloors.length - 1] = ground;
      }
    }
  } else {
    // 'focus' mode: contiguous window centered around activeFloor
    const idx = elevationSpine.findIndex((f) => f.num === activeFloor);
    const centerIdx = idx >= 0 ? idx : 0;
    const half = Math.floor(maxWindow / 2);
    let start = Math.max(0, centerIdx - half);
    let end = start + maxWindow;
    if (end > elevationSpine.length) {
      end = elevationSpine.length;
      start = Math.max(0, end - maxWindow);
    }
    visibleFloors = elevationSpine.slice(start, end);
  }

  return {
    elevationSpine,
    visibleFloors,
    unspecifiedReports,
    activeFloor,
    totalFloors: maxObservedFloor,
  };
}
