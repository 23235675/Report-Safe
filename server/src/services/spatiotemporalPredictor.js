'use strict';

const crypto = require('crypto');
const { collection } = require('../db/mongo');
const { getGridCell, gridCellFromIndices, haversineKm } = require('../lib/geo');
const { runIfLeader } = require('../lib/leaderLock');
const { logger } = require('../lib/logger');
const realtimeService = require('./realtimeService');
const { getSituationalSummary } = require('./situationalSummaryService');

const SNAPSHOT_INTERVAL_MS = Number(process.env.CRISIS_SNAPSHOT_INTERVAL_MS) || 180_000; // 3 min
const MAX_CELLS_PER_SNAPSHOT = 250;
const MAX_SNAPSHOT_QUERY = 60;
const MAX_SCORE = 200;
const HIGH_RISK_THRESHOLD = 10;
const MAX_GROWTH_RATE_PER_MIN = 2.0;

const ALPHA_MOMENTUM = 0.35;
const BETA_BASE = 0.015;
const BETA_DIRECTIONAL = 0.035;
const GAMMA_CLEARED = 15;
const GAMMA_PARTIAL = 6;

const FORECAST_DISCLAIMER =
  'Short-horizon deterministic heuristic decision support (+15m/+30m) based on observed 250m grid momentum and directional diffusion — not a substitute for on-scene command assessment.';

const COMPASS_8 = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const OPPOSITE_COMPASS = Object.freeze({
  N: 'S', NE: 'SW', E: 'W', SE: 'NW', S: 'N', SW: 'NE', W: 'E', NW: 'SE',
});
const PUBLIC_ADVISORIES_CACHE_TTL_MS = Number(process.env.PUBLIC_ADVISORIES_CACHE_TTL_MS) || 20_000;
let publicAdvisoriesCache = { data: null, expiresAt: 0 };

function oppositeCompass(dir) {
  return OPPOSITE_COMPASS[dir] || 'N';
}

function invalidatePublicAdvisoriesCache() {
  publicAdvisoriesCache = { data: null, expiresAt: 0 };
}

function bearingDeg(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const p1 = toRad(lat1);
  const p2 = toRad(lat2);
  const dLng = toRad(lng2 - lng1);
  const y = Math.sin(dLng) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function compassForBearing(deg) {
  const idx = Math.round(deg / 45) % 8;
  return COMPASS_8[idx];
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function computeSpatialMetrics(cells = []) {
  const activeHighRisk = cells.filter((c) => (Number(c.danger_score) || 0) >= HIGH_RISK_THRESHOLD).length;
  const totalDanger = cells.reduce((sum, c) => sum + (Number(c.danger_score) || 0), 0);
  let dangerCentroid = null;
  if (totalDanger > 0) {
    const wLat = cells.reduce((s, c) => s + Number(c.center_lat) * (Number(c.danger_score) || 0), 0) / totalDanger;
    const wLng = cells.reduce((s, c) => s + Number(c.center_lng) * (Number(c.danger_score) || 0), 0) / totalDanger;
    dangerCentroid = { lat: Number(wLat.toFixed(6)), lng: Number(wLng.toFixed(6)) };
  }
  return {
    danger_centroid: dangerCentroid,
    total_danger_score: Number(totalDanger.toFixed(2)),
    active_high_risk_cells: activeHighRisk,
    footprint_area_km2: Number((activeHighRisk * 0.0625).toFixed(4)), // 250m x 250m = 0.0625 km^2
  };
}

/**
 * Pure, mutually exclusive 6-state crisis trajectory evaluator (FR-8.3).
 *
 * Input `snapshots` must be in chronological order (oldest -> newest).
 * Divide-by-zero safe when previous net danger is 0.
 *
 * States (mutually exclusive):
 *   1. `< 2` snapshots -> INSUFFICIENT_HISTORY
 *   2. `highRiskCellCountDelta > 0 && netDangerDeltaPct >= 10` -> EXPANDING
 *   3. `centroidDisplacement >= 50m / 15m` -> MIGRATING (with 8-point compass)
 *   4. `netDangerDeltaPct >= 10 && highRiskCellCountDelta <= 0` -> INTENSIFYING_IN_PLACE
 *   5. `netDangerDeltaPct <= -10 || (highRiskCellCountDelta < 0 && netDangerDeltaPct <= 0)` -> CONTRACTING
 *   6. Otherwise -> STABILIZING
 */
function evaluateTimelineMetrics(snapshots = []) {
  if (!Array.isArray(snapshots) || snapshots.length < 2) {
    return {
      state: 'INSUFFICIENT_HISTORY',
      snapshot_count: Array.isArray(snapshots) ? snapshots.length : 0,
      window_minutes: 0,
      net_danger_delta: 0,
      net_danger_delta_pct: 0,
      high_risk_cell_delta: 0,
      migration_vector: null,
      casualty_inflow_per_15m: 0,
      rescue_clearance_per_15m: 0,
    };
  }

  const prev = snapshots[snapshots.length - 2];
  const curr = snapshots[snapshots.length - 1];
  const dtMin = Math.max(1, (Number(curr.captured_at) - Number(prev.captured_at)) / 60_000);

  const prevSpatial = prev.spatial_metrics || computeSpatialMetrics(prev.cells || []);
  const currSpatial = curr.spatial_metrics || computeSpatialMetrics(curr.cells || []);

  const prevDanger = Number(prevSpatial.total_danger_score) || 0;
  const currDanger = Number(currSpatial.total_danger_score) || 0;
  const netDangerDelta = Number((currDanger - prevDanger).toFixed(2));

  let netDangerDeltaPct;
  if (prevDanger === 0) {
    netDangerDeltaPct = currDanger > 0 ? 100 : 0;
  } else {
    netDangerDeltaPct = Number((((currDanger - prevDanger) / prevDanger) * 100).toFixed(2));
  }

  const prevHighRisk = Number(prevSpatial.active_high_risk_cells) || 0;
  const currHighRisk = Number(currSpatial.active_high_risk_cells) || 0;
  const highRiskCellDelta = currHighRisk - prevHighRisk;

  let migrationVector = null;
  let speedMPer15m = 0;
  if (prevSpatial.danger_centroid && currSpatial.danger_centroid) {
    const distKm = haversineKm(
      prevSpatial.danger_centroid.lat,
      prevSpatial.danger_centroid.lng,
      currSpatial.danger_centroid.lat,
      currSpatial.danger_centroid.lng
    );
    const distM = distKm * 1000;
    speedMPer15m = Number(((distM / dtMin) * 15).toFixed(1));
    if (speedMPer15m >= 50) {
      const deg = Number(
        bearingDeg(
          prevSpatial.danger_centroid.lat,
          prevSpatial.danger_centroid.lng,
          currSpatial.danger_centroid.lat,
          currSpatial.danger_centroid.lng
        ).toFixed(1)
      );
      migrationVector = {
        speed_m_per_15m: speedMPer15m,
        bearing_deg: deg,
        compass: compassForBearing(deg),
        d_lat: Number((currSpatial.danger_centroid.lat - prevSpatial.danger_centroid.lat).toFixed(6)),
        d_lng: Number((currSpatial.danger_centroid.lng - prevSpatial.danger_centroid.lng).toFixed(6)),
      };
    }
  }

  let state;
  if (highRiskCellDelta > 0 && netDangerDeltaPct >= 10) {
    state = 'EXPANDING';
  } else if (netDangerDeltaPct <= -10 || (highRiskCellDelta < 0 && netDangerDeltaPct <= 0)) {
    state = 'CONTRACTING';
  } else if (speedMPer15m >= 50) {
    state = 'MIGRATING';
  } else if (netDangerDeltaPct >= 10 && highRiskCellDelta <= 0) {
    state = 'INTENSIFYING_IN_PLACE';
  } else {
    state = 'STABILIZING';
  }

  const prevInDanger = Number(prev.headcounts?.in_danger) || 0;
  const currInDanger = Number(curr.headcounts?.in_danger) || 0;
  const prevRescued = Number(prev.headcounts?.rescued) || 0;
  const currRescued = Number(curr.headcounts?.rescued) || 0;

  return {
    state,
    snapshot_count: snapshots.length,
    window_minutes: Number(dtMin.toFixed(1)),
    net_danger_delta: netDangerDelta,
    net_danger_delta_pct: netDangerDeltaPct,
    high_risk_cell_delta: highRiskCellDelta,
    migration_vector: migrationVector,
    casualty_inflow_per_15m: Number((((currInDanger - prevInDanger) / dtMin) * 15).toFixed(1)),
    rescue_clearance_per_15m: Number((((currRescued - prevRescued) / dtMin) * 15).toFixed(1)),
  };
}

/**
 * Generate actionable 999 dispatch recommendations from predicted emerging zones.
 */
function buildRecommendations(emergingZones = [], horizonMin = 15) {
  const recs = [];
  for (const z of emergingZones.slice(0, 5)) {
    const popLabel = z.population_known
      ? `currently ${z.exposed_population} people`
      : 'population telemetry unavailable';
    recs.push({
      priority: z.exposed_population >= 10 || z.predicted_score >= 25 ? 'HIGH' : 'MEDIUM',
      grid_id: z.grid_id,
      horizon_min: horizonMin,
      message: `Cell ${z.grid_id} (${popLabel}, currently Safe/Moderate) projected to reach score ${z.predicted_score} in +${horizonMin}m → Pre-position staging units & prepare preemptive evacuation alert.`,
    });
  }
  return recs;
}

/**
 * Pure deterministic 250m Spatiotemporal Diffusion & Velocity Predictor (FR-8.4).
 *
 * Uses integer-indexed grid offsets (`gridCellFromIndices`) for exact 3x3
 * neighbor diffusion, cosine-weighted along observed centroid drift vector v.
 */
function forecastHorizon(snapshots = [], populationByGrid = {}, horizonMin = 15, nowMs = Date.now()) {
  const count = Array.isArray(snapshots) ? snapshots.length : 0;
  const confidence = count >= 3 ? 'HIGH' : count === 2 ? 'MEDIUM' : 'LOW';

  if (count === 0) {
    return {
      horizon_min: horizonMin,
      forecast_at: nowMs + horizonMin * 60_000,
      confidence: 'LOW',
      disclaimer: FORECAST_DISCLAIMER,
      cells: [],
      emerging_zones: [],
      recommendations: [],
    };
  }

  const curr = snapshots[count - 1];
  const prev = count >= 2 ? snapshots[count - 2] : null;
  const dtMin = prev ? Math.max(1, (Number(curr.captured_at) - Number(prev.captured_at)) / 60_000) : 15;
  const timeline = evaluateTimelineMetrics(snapshots);

  // Unit drift vector in (ix = north/lat, iy = east/lng) integer grid space
  let vLatUnit = 0;
  let vLngUnit = 0;
  let hasDrift = false;
  if (timeline.migration_vector) {
    const dLat = timeline.migration_vector.d_lat;
    const dLng = timeline.migration_vector.d_lng;
    const mag = Math.hypot(dLat, dLng);
    if (mag > 1e-9) {
      vLatUnit = dLat / mag;
      vLngUnit = dLng / mag;
      hasDrift = true;
    }
  }

  // Index current & previous cells by (ix, iy) and grid_id
  const currByKey = new Map();
  const prevByGridId = new Map();
  if (prev && Array.isArray(prev.cells)) {
    for (const c of prev.cells) {
      prevByGridId.set(c.grid_id, c);
    }
  }

  const candidateIndices = new Map(); // "ix,iy" -> { ix, iy, cell }
  for (const raw of curr.cells || []) {
    const geo = (typeof raw.ix === 'number' && typeof raw.iy === 'number')
      ? gridCellFromIndices(raw.ix, raw.iy)
      : getGridCell(Number(raw.center_lat), Number(raw.center_lng));
    const enriched = {
      ...raw,
      ix: geo.ix,
      iy: geo.iy,
      grid_id: geo.gridId,
      center_lat: geo.cLat,
      center_lng: geo.cLng,
      bounds: geo.bounds,
      danger_score: Number(raw.danger_score) || 0,
      status: raw.status || 'ACTIVE',
      reactivated: Boolean(raw.reactivated),
    };
    const key = `${geo.ix},${geo.iy}`;
    currByKey.set(key, enriched);

    // Include self + 8 adjacent 250m cells (exact integer offsets)
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const nx = geo.ix + dx;
        const ny = geo.iy + dy;
        const nKey = `${nx},${ny}`;
        if (!candidateIndices.has(nKey)) {
          const nGeo = gridCellFromIndices(nx, ny);
          candidateIndices.set(nKey, nGeo);
        }
      }
    }
  }

  const stepFactor = horizonMin / 15;
  const forecastCells = [];
  const emergingZones = [];

  for (const [key, nGeo] of candidateIndices.entries()) {
    const curCell = currByKey.get(key) || null;
    const currentScore = curCell ? curCell.danger_score : 0;

    // 1. Local momentum (damped + capped growth rate; 0 on cold start < 2 snapshots)
    let momentumTerm = 0;
    if (prev && curCell) {
      const prevCell = prevByGridId.get(nGeo.gridId);
      const prevScore = prevCell ? (Number(prevCell.danger_score) || 0) : 0;
      const rawRate = (currentScore - prevScore) / dtMin;
      const cappedRate = clamp(rawRate, -MAX_GROWTH_RATE_PER_MIN, MAX_GROWTH_RATE_PER_MIN);
      momentumTerm = ALPHA_MOMENTUM * cappedRate * horizonMin;
    }

    // 2. Cosine-weighted 3x3 directional neighbor spillover
    let spilloverTerm = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (dx === 0 && dy === 0) continue;
        const neighbor = currByKey.get(`${nGeo.ix + dx},${nGeo.iy + dy}`);
        if (!neighbor || neighbor.danger_score <= 0) continue;
        // Vector from neighbor (ix+dx, iy+dy) -> target (ix, iy) is (-dx, -dy)
        const dirLat = -dx;
        const dirLng = -dy;
        const norm = Math.hypot(dirLat, dirLng);
        let weight = BETA_BASE;
        if (hasDrift && norm > 0) {
          const cosTheta = Math.max(0, (dirLat / norm) * vLatUnit + (dirLng / norm) * vLngUnit);
          weight += BETA_DIRECTIONAL * cosTheta;
        }
        spilloverTerm += weight * neighbor.danger_score * horizonMin;
      }
    }

    // 3. Clearance damping (strictly disabled when reactivated === true)
    let dampingTerm = 0;
    if (curCell && !curCell.reactivated) {
      if (curCell.status === 'CLEARED') {
        dampingTerm = GAMMA_CLEARED * stepFactor;
      } else if (curCell.status === 'PARTIALLY_CLEARED') {
        dampingTerm = GAMMA_PARTIAL * stepFactor;
      }
    }

    const predictedScore = Number(
      clamp(currentScore + momentumTerm + spilloverTerm - dampingTerm, 0, MAX_SCORE).toFixed(2)
    );

    const hasPopKey = Object.prototype.hasOwnProperty.call(populationByGrid, nGeo.gridId);
    const popVal = hasPopKey ? Number(populationByGrid[nGeo.gridId]) || 0 : 0;
    const populationKnown = hasPopKey && popVal > 0;

    const isEmerging = currentScore < HIGH_RISK_THRESHOLD && predictedScore >= HIGH_RISK_THRESHOLD;

    const row = {
      grid_id: nGeo.gridId,
      ix: nGeo.ix,
      iy: nGeo.iy,
      center_lat: nGeo.cLat,
      center_lng: nGeo.cLng,
      bounds: nGeo.bounds,
      current_score: currentScore,
      predicted_score: predictedScore,
      delta_score: Number((predictedScore - currentScore).toFixed(2)),
      emerging_high_risk: isEmerging,
      exposed_population: populationKnown ? popVal : 0,
      population_known: populationKnown,
    };

    forecastCells.push(row);
    if (isEmerging) {
      emergingZones.push(row);
    }
  }

  forecastCells.sort((a, b) => b.predicted_score - a.predicted_score);
  emergingZones.sort((a, b) => b.predicted_score - a.predicted_score || b.exposed_population - a.exposed_population);

  return {
    horizon_min: horizonMin,
    forecast_at: nowMs + horizonMin * 60_000,
    confidence,
    disclaimer: FORECAST_DISCLAIMER,
    cells: forecastCells.slice(0, MAX_CELLS_PER_SNAPSHOT),
    emerging_zones: emergingZones.slice(0, 25),
    recommendations: buildRecommendations(emergingZones, horizonMin),
  };
}

/**
 * Capture and persist one compact snapshot for an active disaster (<= 250 cells).
 */
async function captureSnapshotForDisaster(disaster, io = null, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const disasterId = disaster._id || disaster.id;
  if (opts._testFailDisasterId && disasterId === opts._testFailDisasterId) {
    throw new Error(`Injected test failure for ${disasterId}`);
  }

  const summary = await getSituationalSummary(disaster);

  // Build compact non-empty cell list sorted by danger_score desc, capped at 250
  const compactCells = summary.area_breakdown.cells
    .filter((c) => c.danger_score > 0 || c.people_counts.total > 0 || c.area_state === 'REACTIVATED')
    .sort((a, b) => b.danger_score - a.danger_score)
    .slice(0, MAX_CELLS_PER_SNAPSHOT)
    .map((c) => {
      const geo = getGridCell(c.center_lat, c.center_lng);
      return {
        grid_id: c.grid_id,
        ix: geo.ix,
        iy: geo.iy,
        center_lat: c.center_lat,
        center_lng: c.center_lng,
        danger_score: c.danger_score,
        area_state: c.area_state,
        status: c.area_state === 'CLEARED' ? 'CLEARED' : 'ACTIVE',
        reactivated: c.reactivated,
        population: c.people_counts.total,
      };
    });

  const spatialMetrics = computeSpatialMetrics(compactCells);

  const doc = {
    _id: crypto.randomUUID(),
    disaster_id: disasterId,
    captured_at: nowMs,
    quadrant: disaster.classification?.quadrant || 'CASE_1',
    headcounts: summary.headcounts,
    cells: compactCells,
    spatial_metrics: spatialMetrics,
  };

  await collection('crisis_snapshots').insertOne(doc);
  invalidatePublicAdvisoriesCache();

  if (io) {
    const snapshots = await getDisasterSnapshots(disasterId);
    const metrics = evaluateTimelineMetrics(snapshots);
    realtimeService.broadcastCrisisForecastUpdated(io, {
      disaster_id: disasterId,
      captured_at: nowMs,
      state: metrics.state,
      headcounts: summary.headcounts,
      spatial_metrics: spatialMetrics,
    });
    const publicAdvisory = buildPublicEvacuationAdvisory(disasterId, snapshots, nowMs);
    if (publicAdvisory) {
      realtimeService.broadcastEvacuationAdvisory(io, publicAdvisory);
    }
  }

  return doc;
}

/**
 * Capture snapshots for all active disasters with per-disaster fault isolation.
 */
async function captureSnapshots(io = null, opts = {}) {
  const active = await collection('disasters').find({ active: true }).toArray();
  let captured = 0;
  let errors = 0;

  for (const disaster of active) {
    try {
      await captureSnapshotForDisaster(disaster, io, opts);
      captured += 1;
    } catch (err) {
      errors += 1;
      logger.error('crisis_snapshot_disaster_failed', {
        disasterId: disaster._id,
        error: err.message,
      });
    }
  }

  return { captured, errors };
}

/**
 * Fetch newest <= 60 snapshots for a disaster using `{ disaster_id: 1, captured_at: -1 }`
 * and reverse in JS to return chronological order (oldest -> newest).
 */
async function getDisasterSnapshots(disasterId, limit = MAX_SNAPSHOT_QUERY) {
  const lim = Math.min(Math.max(Number(limit) || MAX_SNAPSHOT_QUERY, 1), MAX_SNAPSHOT_QUERY);
  const docs = await collection('crisis_snapshots')
    .find({ disaster_id: disasterId })
    .sort({ captured_at: -1 })
    .limit(lim)
    .toArray();

  return docs.reverse().map(({ _id, ...rest }) => ({ id: _id, ...rest }));
}

/**
 * Compute live multi-horizon forecasts (+15m, +30m, ...) for a disaster.
 */
async function getDisasterForecast(disaster, horizons = [15, 30], nowMs = Date.now()) {
  const disasterId = disaster._id || disaster.id;
  const [snapshots, summary] = await Promise.all([
    getDisasterSnapshots(disasterId),
    getSituationalSummary(disaster),
  ]);

  const timelineMetrics = evaluateTimelineMetrics(snapshots);
  const horizonResults = {};
  for (const h of horizons) {
    horizonResults[String(h)] = forecastHorizon(snapshots, summary.population_by_grid, h, nowMs);
  }

  return {
    disaster_id: disasterId,
    generated_at: nowMs,
    timeline_metrics: timelineMetrics,
    horizons: horizonResults,
  };
}

/**
 * Build a strictly sanitized, zero-PII +15m public preemptive evacuation advisory
 * from chronological snapshots (FR-9.2 / NFR-SEC-07).
 *
 * - Suppressed (returns null) when confidence is LOW (< 2 snapshots) or no emerging zones exist.
 * - Never includes exposed_population, predicted_score, or internal recommendations.
 * - For radial expansion without a single drift vector, derives safe_direction away from
 *   danger_centroid toward the top emerging cell center so directions are never null.
 */
function buildPublicEvacuationAdvisory(disasterId, snapshots = [], nowMs = Date.now()) {
  const forecast = forecastHorizon(snapshots, {}, 15, nowMs);
  if (forecast.confidence === 'LOW' || !Array.isArray(forecast.emerging_zones) || forecast.emerging_zones.length === 0) {
    return null;
  }

  const timeline = evaluateTimelineMetrics(snapshots);
  const latest = snapshots[snapshots.length - 1];
  const centroid = latest?.spatial_metrics?.danger_centroid || computeSpatialMetrics(latest?.cells || []).danger_centroid;
  const leadCell = forecast.emerging_zones[0];

  let safeDirection = null;
  if (timeline.migration_vector?.compass) {
    safeDirection = timeline.migration_vector.compass;
  } else if (centroid && leadCell) {
    const deg = bearingDeg(centroid.lat, centroid.lng, leadCell.center_lat, leadCell.center_lng);
    safeDirection = compassForBearing(deg);
  } else {
    safeDirection = 'N';
  }
  const avoidDirection = oppositeCompass(safeDirection);

  return {
    disaster_id: disasterId,
    horizon_min: 15,
    confidence: forecast.confidence,
    avoid_direction: avoidDirection,
    safe_direction: safeDirection,
    expires_at: nowMs + 15 * 60_000,
    emerging_cells: forecast.emerging_zones.slice(0, 15).map((z) => ({
      grid_id: z.grid_id,
      center_lat: z.center_lat,
      center_lng: z.center_lng,
      bounds: z.bounds,
    })),
  };
}

/**
 * Fetch sanitized +15m public advisories across all active disasters using ONLY
 * the latest <= 3 crisis_snapshots per disaster (zero reports/tsp scans) with a
 * 20s in-memory cache to protect Cosmos DB RU/s.
 */
async function getPublicAdvisories(nowMs = Date.now()) {
  if (publicAdvisoriesCache.data !== null && nowMs < publicAdvisoriesCache.expiresAt) {
    return publicAdvisoriesCache.data;
  }

  const active = await collection('disasters')
    .find({ active: true })
    .project({ _id: 1 })
    .limit(50)
    .toArray();

  const advisories = [];
  for (const d of active) {
    const docs = await collection('crisis_snapshots')
      .find({ disaster_id: d._id })
      .sort({ captured_at: -1 })
      .limit(3)
      .toArray();
    if (docs.length < 2) continue;
    const chronological = docs.reverse().map(({ _id, ...rest }) => ({ id: _id, ...rest }));
    const adv = buildPublicEvacuationAdvisory(d._id, chronological, nowMs);
    if (adv) advisories.push(adv);
  }

  publicAdvisoriesCache = {
    data: advisories,
    expiresAt: nowMs + PUBLIC_ADVISORIES_CACHE_TTL_MS,
  };
  return advisories;
}

let timer = null;

function startEngine(io) {
  const ttl = Math.ceil(SNAPSHOT_INTERVAL_MS * 1.1);
  const tick = () =>
    runIfLeader('crisis-predictor', ttl, () => captureSnapshots(io)).catch((err) => {
      logger.error('crisis_predictor_tick_failed', { error: err.message });
    });
  timer = setInterval(tick, SNAPSHOT_INTERVAL_MS);
  if (timer.unref) timer.unref();
}

function stopEngine() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  SNAPSHOT_INTERVAL_MS,
  MAX_CELLS_PER_SNAPSHOT,
  MAX_SNAPSHOT_QUERY,
  MAX_SCORE,
  HIGH_RISK_THRESHOLD,
  FORECAST_DISCLAIMER,
  computeSpatialMetrics,
  evaluateTimelineMetrics,
  buildRecommendations,
  forecastHorizon,
  buildPublicEvacuationAdvisory,
  getPublicAdvisories,
  invalidatePublicAdvisoriesCache,
  captureSnapshotForDisaster,
  captureSnapshots,
  getDisasterSnapshots,
  getDisasterForecast,
  startEngine,
  stopEngine,
};
