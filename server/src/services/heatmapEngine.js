'use strict';

const { getDb } = require('../db/mongo');
const { logger } = require('../lib/logger');
const { runIfLeader } = require('../lib/leaderLock');
const { getGridCell } = require('../lib/geo');
const { ACTIVE_DISTRESS_ONLY, MISSING_STATUSES, DISTRESS_STATUSES } = require('../lib/reportStatus');
const { getAllStates } = require('./tspInferenceEngine');

// Weights
const W_DISTRESS = 10;
const W_MISSING = 5;
const W_PROXY = 8;
const W_SAFE = 2;
const GEO_SCAN_CAP = Number(process.env.GEO_SCAN_CAP) || 5000;

function toEpochMs(val) {
  if (val == null) return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const ms = new Date(val).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Pure tile clearance & reactivation state machine (docs/architecture/02 & 03).
 * Normalizes both `cleared_at` (ISO string or ms) and event timestamps to epoch ms.
 *
 * @param {{
 *   existingGrid?: {
 *     status?: string,
 *     cleared_at?: number | string | null,
 *     cleared_ranges?: Array<{ floor_from: number, floor_to: number, cleared_at: number | string }>,
 *     reactivated?: boolean,
 *     reactivated_floors?: number[],
 *   } | null,
 *   dangerScore: number,
 *   latestEventMs: number | string,
 *   floorEvents?: Array<{ floor_num: number | null, event_ms: number | string }>,
 * }} input
 */
function evaluateTileState({ existingGrid = null, dangerScore = 0, latestEventMs = 0, floorEvents = [] }) {
  const latestMs = toEpochMs(latestEventMs);
  const existingStatus = existingGrid?.status || 'ACTIVE';
  const existingRanges = Array.isArray(existingGrid?.cleared_ranges)
    ? existingGrid.cleared_ranges.map((r) => ({
        floor_from: r.floor_from,
        floor_to: r.floor_to,
        cleared_at: toEpochMs(r.cleared_at),
      }))
    : [];

  if (existingStatus === 'CLEARED') {
    const clearedMs = toEpochMs(existingGrid?.cleared_at);
    if (latestMs <= clearedMs || dangerScore <= 0) {
      return {
        skip: true,
        status: 'CLEARED',
        reactivated: false,
        cleared_ranges: existingRanges,
        reactivated_floors: [],
      };
    }
    return {
      skip: false,
      status: 'ACTIVE',
      reactivated: true,
      cleared_ranges: [],
      reactivated_floors: [],
    };
  }

  if (existingStatus === 'PARTIALLY_CLEARED') {
    const maxClearedMs = Math.max(
      toEpochMs(existingGrid?.cleared_at),
      ...existingRanges.map((r) => r.cleared_at)
    );
    const reFloorsSet = new Set(
      Array.isArray(existingGrid?.reactivated_floors) ? existingGrid.reactivated_floors : []
    );

    let hasNewerFloorEvent = false;
    for (const fe of floorEvents) {
      const evMs = toEpochMs(fe.event_ms);
      if (evMs > maxClearedMs) hasNewerFloorEvent = true;
      if (typeof fe.floor_num !== 'number') continue;
      for (const range of existingRanges) {
        if (fe.floor_num >= range.floor_from && fe.floor_num <= range.floor_to && evMs > range.cleared_at) {
          reFloorsSet.add(fe.floor_num);
          hasNewerFloorEvent = true;
        }
      }
    }

    const reactivated = Boolean(
      existingGrid?.reactivated ||
      (dangerScore > 0 && (latestMs > maxClearedMs || hasNewerFloorEvent))
    );
    const reactivated_floors = [...reFloorsSet].sort((a, b) => a - b);

    return {
      skip: false,
      status: dangerScore > 0 ? 'PARTIALLY_CLEARED' : 'PARTIALLY_CLEARED',
      reactivated,
      cleared_ranges: existingRanges,
      reactivated_floors,
    };
  }

  return {
    skip: false,
    status: 'ACTIVE',
    reactivated: Boolean(existingGrid?.reactivated && dangerScore > 0),
    cleared_ranges: [],
    reactivated_floors: [],
  };
}

async function updateHeatmap() {
  try {
    const db = getDb();
    const [states, activeReports, floorReports, clearedGrids] = await Promise.all([
      getAllStates(),
      db.collection('reports')
        .find({
          lat: { $ne: null },
          lng: { $ne: null },
          status: { $in: [...DISTRESS_STATUSES, 'safe'] },
        })
        .sort({ updated_at: -1 })
        .limit(GEO_SCAN_CAP)
        .toArray(),
      db.collection('reports')
        .find({
          lat: { $ne: null },
          lng: { $ne: null },
          floor_num: { $ne: null },
        })
        .project({ lat: 1, lng: 1, floor: 1, floor_num: 1, status: 1, updated_at: 1, created_at: 1 })
        .limit(GEO_SCAN_CAP)
        .toArray(),
      db.collection('danger_grid_cache')
        .find({ $or: [{ status: { $in: ['CLEARED', 'PARTIALLY_CLEARED'] } }, { reactivated: true }] })
        .project({ grid_id: 1, status: 1, cleared_at: 1, cleared_ranges: 1, reactivated: 1, reactivated_floors: 1 })
        .toArray(),
    ]);

    const existingGridMap = new Map();
    for (const cg of clearedGrids) {
      existingGridMap.set(cg.grid_id, cg);
    }

    // Build per-grid 2.5D floor summary (including rescued floors)
    const floorSummaryMap = new Map();
    const floorDistressEventsMap = new Map();
    for (const fr of floorReports) {
      if (typeof fr.lat !== 'number' || typeof fr.lng !== 'number' || typeof fr.floor_num !== 'number') continue;
      const { gridId } = getGridCell(fr.lat, fr.lng);
      let byFloor = floorSummaryMap.get(gridId);
      if (!byFloor) {
        byFloor = new Map();
        floorSummaryMap.set(gridId, byFloor);
      }
      const key = fr.floor_num;
      let bucket = byFloor.get(key);
      if (!bucket) {
        bucket = {
          floor_num: fr.floor_num,
          floor: fr.floor || (fr.floor_num === 0 ? 'G/F' : `${fr.floor_num}/F`),
          distress: 0,
          missing: 0,
          rescued: 0,
          safe: 0,
          total: 0,
        };
        byFloor.set(key, bucket);
      }
      bucket.total += 1;
      if (ACTIVE_DISTRESS_ONLY.includes(fr.status)) bucket.distress += 1;
      else if (MISSING_STATUSES.includes(fr.status)) bucket.missing += 1;
      else if (fr.status === 'rescued') bucket.rescued += 1;
      else if (fr.status === 'safe') bucket.safe += 1;

      if (DISTRESS_STATUSES.includes(fr.status)) {
        let evs = floorDistressEventsMap.get(gridId);
        if (!evs) {
          evs = [];
          floorDistressEventsMap.set(gridId, evs);
        }
        evs.push({ floor_num: fr.floor_num, event_ms: toEpochMs(fr.updated_at || fr.created_at) });
      }
    }

    const gridData = new Map();
    const seenActors = new Set();

    function ensureCell(lat, lng) {
      const { cLat, cLng, gridId, bounds } = getGridCell(lat, lng);
      if (!gridData.has(gridId)) {
        gridData.set(gridId, {
          C_distress: 0,
          C_missing: 0,
          C_proxy: 0,
          C_safe: 0,
          source_counts: { app: 0, sms: 0, mesh: 0, family: 0, tsp: 0 },
          center_lat: cLat,
          center_lng: cLng,
          bounds,
          sum_lat: 0,
          sum_lng: 0,
          pt_count: 0,
          latest_event_ms: 0,
          null_floor_events: [],
        });
      }
      const entry = gridData.get(gridId);
      entry.sum_lat += lat;
      entry.sum_lng += lng;
      entry.pt_count += 1;
      return { gridId, counts: entry };
    }

    for (const s of states) {
      const { status, lat, lng, subscriber_token, updated_at } = s;
      if (typeof lat !== 'number' || typeof lng !== 'number') continue;
      if (subscriber_token) seenActors.add(subscriber_token);

      const { counts } = ensureCell(lat, lng);
      const evMs = toEpochMs(updated_at);
      if (evMs > counts.latest_event_ms) counts.latest_event_ms = evMs;

      if (status === 'CONFIRMED_DISTRESS') {
        counts.C_distress++;
        counts.source_counts.tsp++;
      } else if (status === 'HIGH_RISK_MISSING') {
        counts.C_missing++;
        counts.source_counts.tsp++;
      } else if (status === 'ACTIVE_EMERGENCY') {
        counts.C_proxy++;
        counts.source_counts.tsp++;
      } else if (status === 'CONFIRMED_SAFE') {
        counts.C_safe++;
        counts.source_counts.tsp++;
      }
    }

    // Also include active App / 1-Tap SMS / Mesh / Proxy reports without TSP telemetry
    for (const r of activeReports) {
      if (typeof r.lat !== 'number' || typeof r.lng !== 'number') continue;
      const actorKey = r.reported_for_user_id || r.user_id || r._id || r.id;
      if (actorKey && seenActors.has(actorKey)) continue;
      if (actorKey) seenActors.add(actorKey);

      const { counts } = ensureCell(r.lat, r.lng);
      const evMs = toEpochMs(r.updated_at || r.created_at);
      if (evMs > counts.latest_event_ms) counts.latest_event_ms = evMs;

      if (r.reported_by === 'family') {
        counts.C_proxy++;
        counts.source_counts.family++;
      } else {
        if (r.source === '1-tap-sms') counts.source_counts.sms++;
        else if (r.source === 'mesh') counts.source_counts.mesh++;
        else counts.source_counts.app++;

        if (ACTIVE_DISTRESS_ONLY.includes(r.status)) {
          counts.C_distress++;
        } else if (MISSING_STATUSES.includes(r.status)) {
          counts.C_missing++;
        } else if (r.status === 'safe') {
          counts.C_safe++;
        }
      }

      if (r.floor_num == null && DISTRESS_STATUSES.includes(r.status)) {
        counts.null_floor_events.push({ floor_num: null, event_ms: evMs });
      }
    }

    // Zero out non-CLEARED active grids that no longer have any active contributors
    const activeGridIds = [...gridData.keys()];
    await db.collection('danger_grid_cache').updateMany(
      {
        status: { $ne: 'CLEARED' },
        danger_score: { $gt: 0 },
        ...(activeGridIds.length > 0 ? { grid_id: { $nin: activeGridIds } } : {}),
      },
      {
        $set: {
          danger_score: 0,
          counts: { distress: 0, missing: 0, proxy: 0, safe: 0 },
          source_counts: { app: 0, sms: 0, mesh: 0, family: 0, tsp: 0 },
          last_updated: new Date(),
        },
      }
    );

    // Update danger_grid_cache while applying CLEARED / PARTIALLY_CLEARED reactivation rules
    for (const [gridId, data] of gridData.entries()) {
      const floorBuckets = floorSummaryMap.get(gridId);
      const floor_summary = floorBuckets
        ? [...floorBuckets.values()].sort((a, b) => b.floor_num - a.floor_num)
        : [];

      let danger_score = (W_DISTRESS * data.C_distress) +
                         (W_MISSING * data.C_missing) +
                         (W_PROXY * data.C_proxy) -
                         (W_SAFE * data.C_safe);

      if (data.C_distress > 0 && danger_score < 1) danger_score = 1;
      else if (danger_score < 0) danger_score = 0;

      const floorEvents = [
        ...(floorDistressEventsMap.get(gridId) || []),
        ...data.null_floor_events,
      ];
      const tileState = evaluateTileState({
        existingGrid: existingGridMap.get(gridId) || null,
        dangerScore: danger_score,
        latestEventMs: data.latest_event_ms,
        floorEvents,
      });

      if (tileState.skip) {
        continue;
      }

      await db.collection('danger_grid_cache').updateOne(
        { grid_id: gridId },
        {
          $set: {
            danger_score,
            center_lat: data.center_lat,
            center_lng: data.center_lng,
            weighted_lat: data.pt_count > 0 ? Number((data.sum_lat / data.pt_count).toFixed(6)) : data.center_lat,
            weighted_lng: data.pt_count > 0 ? Number((data.sum_lng / data.pt_count).toFixed(6)) : data.center_lng,
            bounds: data.bounds,
            counts: {
              distress: data.C_distress,
              missing: data.C_missing,
              proxy: data.C_proxy,
              safe: data.C_safe,
            },
            source_counts: data.source_counts,
            floor_summary,
            status: tileState.status,
            cleared_ranges: tileState.cleared_ranges,
            reactivated: tileState.reactivated,
            reactivated_floors: tileState.reactivated_floors,
            last_updated: new Date(),
          },
        },
        { upsert: true }
      );
    }
  } catch (err) {
    logger.error('heatmap_engine_error', { error: err.message });
  }
}

let timer = null;
function startEngine() {
  timer = setInterval(() => {
    runIfLeader('heatmap-engine', 15000, updateHeatmap).catch(() => {});
  }, 15000);
}

function stopEngine() {
  if (timer) clearInterval(timer);
}

module.exports = {
  startEngine,
  stopEngine,
  updateHeatmap,
  evaluateTileState,
  toEpochMs,
  getGridCell,
};
