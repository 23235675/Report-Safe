'use strict';

const { collection } = require('../db/mongo');
const { getGridCell, haversineKm } = require('../lib/geo');
const {
  DISTRESS_STATUSES,
  SAFE_OVERRIDE_STATUSES,
  normalizeStatus,
} = require('../lib/reportStatus');
const { STATUS_PRIORITY, PRIORITY_LABEL, boxFilter } = require('./reportStore');
const { maskPersonalId } = require('../routes/users');

const GEO_SCAN_CAP = Number(process.env.GEO_SCAN_CAP) || 5000;

const BLIND_ZONE_WARNING = 'No signal does not mean safe — telecom tower outage or mass silence detected.';

function toEpochMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string') {
    const ms = new Date(val).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

/**
 * Map any canonical report status or TSP inferred status to one of the 4
 * mutually exclusive Present headcount buckets:
 *   safe | in_danger | unresponsive | deceased
 * Any null or unexpected status falls back safely to `unresponsive` so
 * `total_in_zone === safe + in_danger + unresponsive + deceased` ALWAYS holds.
 */
function bucketForReportStatus(rawStatus) {
  const canonical = normalizeStatus(rawStatus);
  if (!canonical) return 'unresponsive';
  if (canonical === 'deceased') return 'deceased';
  if (SAFE_OVERRIDE_STATUSES.includes(canonical)) return 'safe';
  if (DISTRESS_STATUSES.includes(canonical)) return 'in_danger';
  return 'unresponsive';
}

function bucketForTspStatus(tspStatus) {
  switch (tspStatus) {
    case 'CONFIRMED_SAFE':
    case 'LIKELY_SAFE':
      return 'safe';
    case 'CONFIRMED_DISTRESS':
    case 'HIGH_RISK_MISSING':
    case 'ACTIVE_EMERGENCY':
      return 'in_danger';
    case 'CONFIRMED_DECEASED':
      return 'deceased';
    case 'UNRESPONSIVE':
    default:
      return 'unresponsive';
  }
}

/**
 * Determine triage priority (0=P1 .. 3=P4) reusing reportStore.STATUS_PRIORITY.
 * TSP passive statuses map cleanly so unresponsive/high-risk actors never sort
 * behind confirmed safe citizens.
 */
function priorityForActor(actor) {
  // Tier 3 passive TSP states are evaluated explicitly so TSP `UNRESPONSIVE`
  // (network outage / silence) is NOT conflated with direct `awaiting_response` (P1).
  if (actor.tier === 'TIER_3_TSP') {
    if (actor.status === 'CONFIRMED_DISTRESS') return 0; // P1
    if (actor.status === 'HIGH_RISK_MISSING' || actor.status === 'ACTIVE_EMERGENCY' || actor.status === 'UNRESPONSIVE') {
      return 1; // P2
    }
    if (actor.status === 'CONFIRMED_SAFE' || actor.status === 'LIKELY_SAFE') return 2; // P3
    if (actor.status === 'CONFIRMED_DECEASED') return 3; // P4
  }
  const canonical = normalizeStatus(actor.status);
  if (canonical && Object.prototype.hasOwnProperty.call(STATUS_PRIORITY, canonical)) {
    return STATUS_PRIORITY[canonical];
  }
  if (actor.bucket === 'in_danger') return 1;
  if (actor.bucket === 'unresponsive') return 1;
  if (actor.bucket === 'deceased') return 3;
  return 2;
}

/**
 * Pure 3-tier per-actor deduplication and headcount aggregation.
 *
 * Linkage & Precedence Rule (FR-8.1):
 *   - routes/quickReply.js inserts 1-Tap SMS reports with:
 *       { user_type: 'mobile', reported_by: 'self', user_id: token, source: '1-tap-sms' }
 *     Therefore checking `user_type !== 'web' && reported_by !== 'family'` guarantees
 *     1-Tap SMS and direct mobile app/mesh reports ALWAYS resolve into TIER_1_DIRECT
 *     keyed by `user_id || _id`.
 *   - TIER_2_PROXY: `user_type === 'web' || reported_by === 'family'`, keyed by
 *     `reported_for_user_id || user_id || _id`.
 *   - TIER_3_TSP: `tsp_inferred_states` keyed by `subscriber_token`.
 *
 * Step 1: Collapse latest `updated_at` WITHIN each tier first.
 * Step 2: Merge strictly by TIER_1_DIRECT > TIER_2_PROXY > TIER_3_TSP regardless
 *         of cross-tier timestamps (a newer family proxy NEVER overwrites a citizen's
 *         direct self-report, and matching subscriber_token is suppressed).
 */
function collapseActorsByTier(reports = [], tspStates = []) {
  const tier1 = new Map();
  const tier2 = new Map();

  for (const r of reports) {
    if (!r) continue;
    const isProxy = r.user_type === 'web' || r.reported_by === 'family';
    const ts = toEpochMs(r.updated_at ?? r.created_at);

    if (!isProxy) {
      const actorId = r.user_id || r._id || r.id;
      if (!actorId) continue;
      const existing = tier1.get(actorId);
      if (!existing || ts >= existing._ts) {
        tier1.set(actorId, { ...r, _actorId: actorId, _ts: ts });
      }
    } else {
      const actorId = r.reported_for_user_id || r.user_id || r._id || r.id;
      if (!actorId) continue;
      const existing = tier2.get(actorId);
      if (!existing || ts >= existing._ts) {
        tier2.set(actorId, { ...r, _actorId: actorId, _ts: ts });
      }
    }
  }

  const resolved = new Map();

  // Tier 1: Direct Self (highest precedence)
  for (const [actorId, r] of tier1.entries()) {
    const hasCoords = typeof r.lat === 'number' && typeof r.lng === 'number';
    const grid = hasCoords ? getGridCell(r.lat, r.lng) : null;
    const canonical = normalizeStatus(r.status);
    resolved.set(actorId, {
      actor_id: actorId,
      tier: 'TIER_1_DIRECT',
      source: r.source || 'app',
      name: r.name || null,
      phone: r.phone || null,
      personal_id: r.personal_id || null,
      status: canonical || (r.status ?? null),
      bucket: bucketForReportStatus(r.status),
      lat: hasCoords ? r.lat : null,
      lng: hasCoords ? r.lng : null,
      grid_id: grid ? grid.gridId : null,
      floor: r.floor ?? null,
      floor_num: r.floor_num ?? null,
      medical_notes: r.medical_notes ?? null,
      updated_at: r._ts,
    });
  }

  // Tier 2: Family Proxy (only if actor not already resolved in Tier 1)
  for (const [actorId, r] of tier2.entries()) {
    if (resolved.has(actorId)) continue;
    const hasCoords = typeof r.lat === 'number' && typeof r.lng === 'number';
    const grid = hasCoords ? getGridCell(r.lat, r.lng) : null;
    const canonical = normalizeStatus(r.status);
    resolved.set(actorId, {
      actor_id: actorId,
      tier: 'TIER_2_PROXY',
      source: 'family',
      name: r.name || null,
      phone: r.phone || null,
      personal_id: r.personal_id || null,
      status: canonical || (r.status ?? null),
      bucket: bucketForReportStatus(r.status),
      lat: hasCoords ? r.lat : null,
      lng: hasCoords ? r.lng : null,
      grid_id: grid ? grid.gridId : null,
      floor: r.floor ?? null,
      floor_num: r.floor_num ?? null,
      medical_notes: r.medical_notes ?? null,
      updated_at: r._ts,
    });
  }

  // Tier 3: Passive TSP Telemetry (only if subscriber_token not resolved in Tier 1 or 2)
  for (const s of tspStates) {
    if (!s || !s.subscriber_token) continue;
    const actorId = s.subscriber_token;
    if (resolved.has(actorId)) continue;
    const hasCoords = typeof s.lat === 'number' && typeof s.lng === 'number';
    const grid = hasCoords ? getGridCell(s.lat, s.lng) : null;
    resolved.set(actorId, {
      actor_id: actorId,
      tier: 'TIER_3_TSP',
      source: 'tsp',
      name: null,
      phone: null,
      personal_id: null,
      status: s.status || 'UNRESPONSIVE',
      bucket: bucketForTspStatus(s.status),
      lat: hasCoords ? s.lat : null,
      lng: hasCoords ? s.lng : null,
      grid_id: grid ? grid.gridId : null,
      floor: null,
      floor_num: null,
      medical_notes: null,
      tower_id: s.tower_id || null,
      area_outage_suspected: Boolean(s.area_outage_suspected),
      updated_at: toEpochMs(s.updated_at),
    });
  }

  const actors = [...resolved.values()];
  const headcounts = {
    total_in_zone: actors.length,
    safe: 0,
    in_danger: 0,
    unresponsive: 0,
    deceased: 0,
    rescued: 0,
  };

  for (const a of actors) {
    if (a.bucket === 'safe') {
      headcounts.safe += 1;
      if (a.status === 'rescued') headcounts.rescued += 1;
    } else if (a.bucket === 'in_danger') {
      headcounts.in_danger += 1;
    } else if (a.bucket === 'deceased') {
      headcounts.deceased += 1;
    } else {
      headcounts.unresponsive += 1;
    }
  }

  return { actors, headcounts };
}

/**
 * Pure 250m Area Breakdown classifier (FR-8.1):
 * Classifies every active/populated/tower-covered 250m cell inside the disaster zone
 * into one of 5 operational states:
 *   REACTIVATED | HIGH_RISK | BLIND_ZONE | CLEARED | SAFE
 */
function classifyGridAreas(gridCells = [], actors = [], towersInZone = []) {
  const cellMap = new Map();

  function ensure(gridId, lat, lng) {
    if (!cellMap.has(gridId)) {
      const geoCell = (typeof lat === 'number' && typeof lng === 'number')
        ? getGridCell(lat, lng)
        : null;
      cellMap.set(gridId, {
        grid_id: gridId,
        center_lat: geoCell ? geoCell.cLat : lat,
        center_lng: geoCell ? geoCell.cLng : lng,
        bounds: geoCell ? geoCell.bounds : null,
        danger_score: 0,
        cache_status: 'ACTIVE',
        reactivated: false,
        reactivated_floors: [],
        counts: { total: 0, safe: 0, in_danger: 0, unresponsive: 0, deceased: 0 },
        tower_down: false,
        area_outage_suspected: false,
      });
    }
    return cellMap.get(gridId);
  }

  for (const gc of gridCells) {
    if (!gc || !gc.grid_id) continue;
    const entry = ensure(gc.grid_id, gc.center_lat, gc.center_lng);
    entry.danger_score = Number(gc.danger_score) || 0;
    entry.cache_status = gc.status || 'ACTIVE';
    entry.reactivated = Boolean(gc.reactivated);
    entry.reactivated_floors = Array.isArray(gc.reactivated_floors) ? gc.reactivated_floors : [];
    if (gc.bounds) entry.bounds = gc.bounds;
  }

  for (const a of actors) {
    if (!a.grid_id) continue;
    const entry = ensure(a.grid_id, a.lat, a.lng);
    entry.counts.total += 1;
    if (a.bucket === 'safe') entry.counts.safe += 1;
    else if (a.bucket === 'in_danger') entry.counts.in_danger += 1;
    else if (a.bucket === 'deceased') entry.counts.deceased += 1;
    else entry.counts.unresponsive += 1;
    if (a.area_outage_suspected) entry.area_outage_suspected = true;
  }

  for (const t of towersInZone) {
    if (!t || typeof t.lat !== 'number' || typeof t.lng !== 'number') continue;
    if (t.status === 'DOWN') {
      const g = getGridCell(t.lat, t.lng);
      const entry = ensure(g.gridId, g.cLat, g.cLng);
      entry.tower_down = true;
    }
  }

  const counts = {
    HIGH_RISK: 0,
    SAFE: 0,
    CLEARED: 0,
    REACTIVATED: 0,
    BLIND_ZONE: 0,
  };

  const cells = [];
  for (const entry of cellMap.values()) {
    let areaState;
    let warning = null;

    if (entry.reactivated) {
      areaState = 'REACTIVATED';
    } else if (entry.danger_score >= 1 || entry.counts.in_danger > 0) {
      areaState = 'HIGH_RISK';
    } else if (entry.tower_down || entry.area_outage_suspected || entry.counts.unresponsive > 0) {
      areaState = 'BLIND_ZONE';
      warning = BLIND_ZONE_WARNING;
    } else if (entry.cache_status === 'CLEARED') {
      areaState = 'CLEARED';
    } else {
      areaState = 'SAFE';
    }

    counts[areaState] += 1;
    cells.push({
      grid_id: entry.grid_id,
      center_lat: entry.center_lat,
      center_lng: entry.center_lng,
      bounds: entry.bounds,
      area_state: areaState,
      danger_score: entry.danger_score,
      reactivated: entry.reactivated,
      reactivated_floors: entry.reactivated_floors,
      people_counts: entry.counts,
      warning,
    });
  }

  cells.sort((a, b) => b.danger_score - a.danger_score || b.people_counts.in_danger - a.people_counts.in_danger);

  return { counts, cells };
}

/**
 * Pure P1->P4 deterministic roster formatter (FR-8.2).
 * Masks HKID via users.maskPersonalId and cleanly serializes Tier 3 TSP-only rows.
 */
function buildRosterRows(actors = [], { grid_id, bucket = 'all', status, limit = 50, offset = 0 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const off = Math.max(Number(offset) || 0, 0);

  let filtered = actors;
  if (grid_id) {
    filtered = filtered.filter((a) => a.grid_id === grid_id);
  }
  if (bucket && bucket !== 'all') {
    filtered = filtered.filter((a) => a.bucket === bucket);
  }
  if (status) {
    const norm = normalizeStatus(status) || status;
    filtered = filtered.filter((a) => a.status === norm || a.status === status);
  }

  const ranked = filtered.map((a) => {
    const priority = priorityForActor(a);
    return { actor: a, priority };
  });

  ranked.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return (b.actor.updated_at || 0) - (a.actor.updated_at || 0);
  });

  const total = ranked.length;
  const rows = ranked.slice(off, off + lim).map(({ actor: a, priority }) => ({
    actor_id: a.actor_id,
    name: a.name ?? null,
    tier: a.tier,
    source: a.source || 'app',
    status: a.status ?? null,
    bucket: a.bucket,
    priority,
    priority_label: PRIORITY_LABEL[priority] || 'P3',
    lat: a.lat ?? null,
    lng: a.lng ?? null,
    grid_id: a.grid_id ?? null,
    floor: a.floor ?? null,
    floor_num: a.floor_num ?? null,
    phone: a.phone ?? null,
    personal_id: a.personal_id ? maskPersonalId(a.personal_id) : null,
    medical_notes: a.medical_notes ?? null,
    updated_at: a.updated_at || null,
  }));

  return { rows, total };
}

/**
 * Gather Cosmos-safe in-zone data for a disaster (bounding box + GEO_SCAN_CAP + Haversine).
 */
async function gatherInZoneData(disaster) {
  const lat = Number(disaster.lat);
  const lng = Number(disaster.lng);
  const radiusKm = Number(disaster.radius_km) || 5;
  const box = boxFilter(lat, lng, radiusKm);

  const [rawReports, rawTspStates, rawTowers, rawGrids] = await Promise.all([
    collection('reports')
      .find(box)
      .project({
        _id: 1, user_id: 1, reported_for_user_id: 1, user_type: 1, reported_by: 1,
        source: 1, status: 1, name: 1, phone: 1, personal_id: 1,
        lat: 1, lng: 1, floor: 1, floor_num: 1, medical_notes: 1,
        created_at: 1, updated_at: 1,
      })
      .sort({ updated_at: -1 })
      .limit(GEO_SCAN_CAP)
      .toArray(),
    collection('tsp_inferred_states')
      .find({})
      .project({
        subscriber_token: 1, status: 1, lat: 1, lng: 1,
        tower_id: 1, area_outage_suspected: 1, updated_at: 1,
      })
      .sort({ updated_at: -1 })
      .limit(GEO_SCAN_CAP)
      .toArray(),
    collection('tsp_towers')
      .find(box)
      .project({ tower_id: 1, status: 1, lat: 1, lng: 1 })
      .limit(GEO_SCAN_CAP)
      .toArray(),
    collection('danger_grid_cache')
      .find({
        center_lat: box.lat,
        center_lng: box.lng,
      })
      .sort({ danger_score: -1 })
      .limit(1000)
      .toArray(),
  ]);

  const inZone = (doc) =>
    typeof doc.lat === 'number' &&
    typeof doc.lng === 'number' &&
    haversineKm(lat, lng, doc.lat, doc.lng) <= radiusKm;

  const reports = rawReports.filter(inZone);
  const tspStates = rawTspStates.filter(inZone);
  const towers = rawTowers.filter(inZone);
  const grids = rawGrids.filter(
    (g) => typeof g.center_lat === 'number' && typeof g.center_lng === 'number' &&
      haversineKm(lat, lng, g.center_lat, g.center_lng) <= radiusKm
  );

  return { reports, tspStates, towers, grids };
}

/**
 * Compute full Present Situational Summary (Headcounts + Area Breakdown + Population by Grid).
 */
async function getSituationalSummary(disaster) {
  const { reports, tspStates, towers, grids } = await gatherInZoneData(disaster);
  const { actors, headcounts } = collapseActorsByTier(reports, tspStates);
  const areaBreakdown = classifyGridAreas(grids, actors, towers);

  const populationByGrid = {};
  for (const a of actors) {
    if (!a.grid_id) continue;
    populationByGrid[a.grid_id] = (populationByGrid[a.grid_id] || 0) + 1;
  }

  return {
    disaster_id: disaster._id || disaster.id,
    computed_at: Date.now(),
    headcounts,
    area_breakdown: areaBreakdown,
    population_by_grid: populationByGrid,
    _actors: actors,
  };
}

/**
 * Compute filtered, paginated P1->P4 Roster Drill-Down for a disaster.
 */
async function getDisasterRoster(disaster, query = {}) {
  const { reports, tspStates } = await gatherInZoneData(disaster);
  const { actors } = collapseActorsByTier(reports, tspStates);
  return buildRosterRows(actors, query);
}

module.exports = {
  BLIND_ZONE_WARNING,
  bucketForReportStatus,
  bucketForTspStatus,
  priorityForActor,
  collapseActorsByTier,
  classifyGridAreas,
  buildRosterRows,
  getSituationalSummary,
  getDisasterRoster,
};
