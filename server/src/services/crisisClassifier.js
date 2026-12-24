'use strict';

const { collection } = require('../db/mongo');
const { boxFilter } = require('./reportStore');
const { haversineKm } = require('../lib/geo');
const { runIfLeader } = require('../lib/leaderLock');
const { logger } = require('../lib/logger');
const realtimeService = require('./realtimeService');

const GEO_SCAN_CAP = Number(process.env.GEO_SCAN_CAP) || 5000;

/**
 * Phase 1 — Dynamic 2×2 Crisis Quadrant Classifier (FR-7.1 – FR-7.3, NFR-REL-03).
 *
 * Cause-agnostic classification across two orthogonal axes:
 *   Axis A: life_threat  (boolean: true = immediate life threat, false = trapped/non-lethal)
 *   Axis B: connectivity ('ONLINE' | 'DEGRADED_OFFLINE')
 *
 * Quadrants:
 *   CASE_1: life_threat=true,  connectivity='ONLINE'
 *   CASE_2: life_threat=true,  connectivity='DEGRADED_OFFLINE'
 *   CASE_3: life_threat=false, connectivity='ONLINE'
 *   CASE_4: life_threat=false, connectivity='DEGRADED_OFFLINE'
 */

const SLIDING_WINDOW_MS = 15 * 60 * 1000; // 15-minute sliding window for Axis B Mesh/SMS ratio
const MIN_FALLBACK_SAMPLES = 3;
const MIN_SAFE_DISTINCT_USERS = 3;
const DEESCALATE_CONSECUTIVE_CYCLES = 2;

const TOWER_DOWN_ESCALATE_RATIO = 0.30;
const TOWER_DOWN_SAFE_RATIO = 0.15;
const OUTAGE_ESCALATE_RATIO = 0.50;
const OUTAGE_SAFE_RATIO = 0.30;
const FALLBACK_ESCALATE_RATIO = 0.50;
const FALLBACK_SAFE_RATIO = 0.30;

const CLASSIFIER_INTERVAL_MS = Number(process.env.CRISIS_CLASSIFIER_INTERVAL_MS) || 30_000;

const HIGH_RISK_KEYWORDS_RE = /(明火|濃煙|起火|火警|爆炸|昏迷|失去意識|大量出血|流血|溺水|浸水|水位上升|壓傷|被壓|漏油|fire|smoke|flame|unconscious|bleeding|drown|crushed|explosion)/i;
const HIGH_RISK_REPORT_STATUSES = new Set(['injured', 'deceased', 'missing', 'verified_missing']);
const HIGH_RISK_INCIDENT_TYPES = new Set(['cardiac_arrest', 'fire', 'trauma']);
const HIGH_RISK_SIGNAL_TAGS = new Set([
  'fire', 'smoke', 'flame', 'drowning', 'explosion', 'bleeding',
  'unconscious', 'cardiac_arrest', 'collapse', 'hazmat', 'flood_surge', 'trapped_fire',
]);

function quadrantFor(lifeThreat, connectivity) {
  if (lifeThreat) {
    return connectivity === 'DEGRADED_OFFLINE' ? 'CASE_2' : 'CASE_1';
  }
  return connectivity === 'DEGRADED_OFFLINE' ? 'CASE_4' : 'CASE_3';
}

function toEpochMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string') {
    const parsed = new Date(val).getTime();
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function isFallbackReport(r) {
  return r.source === '1-tap-sms' || (Number(r.relay_count) || 0) > 0;
}

/**
 * Pure, deterministic 2×2 quadrant state machine.
 * Never reads wall-clock time internally — all window checks use `nowMs`.
 *
 * @param {{
 *   reports?: Array<object>,
 *   activeHighRiskIncidents?: number,
 *   tspTowersTotal?: number,
 *   tspTowersDown?: number,
 *   tspInZoneTotal?: number,
 *   tspOutageCount?: number,
 *   tspHighRiskMissingCount?: number,
 *   frontlineHighRiskSignalCount?: number,
 * }} snapshot
 * @param {object | null} previousState
 * @param {number} [nowMs]
 */
function evaluateQuadrant(snapshot = {}, previousState = null, nowMs = Date.now()) {
  const reports = Array.isArray(snapshot.reports) ? snapshot.reports : [];
  const activeHighRiskIncidents = Number(snapshot.activeHighRiskIncidents) || 0;
  const tspTowersTotal = Number(snapshot.tspTowersTotal) || 0;
  const tspTowersDown = Number(snapshot.tspTowersDown) || 0;
  const tspInZoneTotal = Number(snapshot.tspInZoneTotal) || 0;
  const tspOutageCount = Number(snapshot.tspOutageCount) || 0;
  const tspHighRiskMissingCount = Number(snapshot.tspHighRiskMissingCount) || 0;
  const frontlineHighRiskSignalCount = Number(snapshot.frontlineHighRiskSignalCount) || 0;

  const prevAutoLifeThreat = previousState?.auto_evaluated?.life_threat ?? previousState?.life_threat ?? true;
  const prevAutoConnectivity = previousState?.auto_evaluated?.connectivity ?? previousState?.connectivity ?? 'ONLINE';
  const prevSafeCyclesA = Number(previousState?._hysteresis?.axis_a_safe_cycles) || 0;
  const prevOnlineCyclesB = Number(previousState?._hysteresis?.axis_b_online_cycles) || 0;

  const reasonCodes = [];
  const axisABreakdown = [];
  const axisBBreakdown = [];

  // ── Axis A: Immediate Life Threat ───────────────────────────────────
  const distinctNonWebUsers = new Set();
  let highRiskStatusCount = 0;
  let highSeverityCount = 0;
  let keywordHitCount = 0;

  for (const r of reports) {
    if (r.user_type !== 'web' && r.user_id) {
      distinctNonWebUsers.add(r.user_id);
    }
    if (HIGH_RISK_REPORT_STATUSES.has(r.status)) {
      highRiskStatusCount += 1;
    }
    if (typeof r.severity === 'number' && r.severity >= 4) {
      highSeverityCount += 1;
    }
    if (typeof r.medical_notes === 'string' && HIGH_RISK_KEYWORDS_RE.test(r.medical_notes)) {
      keywordHitCount += 1;
    }
  }

  const hasHighRiskEvidence =
    highRiskStatusCount > 0 ||
    highSeverityCount > 0 ||
    keywordHitCount > 0 ||
    activeHighRiskIncidents > 0 ||
    tspHighRiskMissingCount > 0 ||
    frontlineHighRiskSignalCount > 0;

  if (highRiskStatusCount > 0) {
    axisABreakdown.push({ factor: 'High-Risk Reports', detail: `${highRiskStatusCount} report(s) in injured/deceased/missing status` });
  }
  if (highSeverityCount > 0) {
    axisABreakdown.push({ factor: 'Critical Severity', detail: `${highSeverityCount} report(s) with severity >= 4` });
  }
  if (keywordHitCount > 0) {
    axisABreakdown.push({ factor: 'Medical Notes Keywords', detail: `${keywordHitCount} report(s) mention life-threatening hazards` });
  }
  if (activeHighRiskIncidents > 0) {
    axisABreakdown.push({ factor: 'Active 999 Incidents', detail: `${activeHighRiskIncidents} active cardiac_arrest/fire/trauma dispatch(es)` });
  }
  if (tspHighRiskMissingCount > 0) {
    axisABreakdown.push({ factor: 'TSP High-Risk Missing', detail: `${tspHighRiskMissingCount} subscriber(s) flagged HIGH_RISK_MISSING` });
  }
  if (frontlineHighRiskSignalCount > 0) {
    axisABreakdown.push({ factor: 'Frontline High-Risk Signals', detail: `${frontlineHighRiskSignalCount} attached signal(s) with high-risk tags` });
  }

  const meetsSafeSampleFloor = distinctNonWebUsers.size >= MIN_SAFE_DISTINCT_USERS;

  let autoLifeThreat;
  let isDefaultConservative = false;
  let nextSafeCyclesA = 0;

  if (hasHighRiskEvidence) {
    // Immediate 1-cycle escalation / retention
    autoLifeThreat = true;
    nextSafeCyclesA = 0;
    reasonCodes.push('HIGH_RISK_EVIDENCE');
  } else if (!meetsSafeSampleFloor) {
    // Conservative safe default when sample floor not met
    autoLifeThreat = true;
    isDefaultConservative = true;
    nextSafeCyclesA = 0;
    reasonCodes.push('INSUFFICIENT_DATA_SAFE_DEFAULT');
    axisABreakdown.push({
      factor: 'Conservative Safe Default',
      detail: `Only ${distinctNonWebUsers.size}/${MIN_SAFE_DISTINCT_USERS} distinct non-web reporters — holding life_threat=true`,
    });
  } else {
    // Zero high-risk evidence & sample floor met -> count consecutive stable cycles
    nextSafeCyclesA = prevSafeCyclesA + 1;
    if (!prevAutoLifeThreat || nextSafeCyclesA >= DEESCALATE_CONSECUTIVE_CYCLES) {
      autoLifeThreat = false;
      reasonCodes.push('VERIFIED_NON_LETHAL');
      axisABreakdown.push({
        factor: 'Corroborated Non-Lethal',
        detail: `${distinctNonWebUsers.size} distinct non-web reporters with 0 high-risk indicators (${nextSafeCyclesA} stable cycles)`,
      });
    } else {
      autoLifeThreat = true;
      reasonCodes.push('AWAITING_AXIS_A_HYSTERESIS');
      axisABreakdown.push({
        factor: 'Hysteresis Hold (Axis A)',
        detail: `Safe cycle ${nextSafeCyclesA}/${DEESCALATE_CONSECUTIVE_CYCLES} — awaiting confirmation before downgrade`,
      });
    }
  }

  // ── Axis B: Field Connectivity (Sliding Window + Asymmetric Hysteresis) ─
  const windowCutoff = nowMs - SLIDING_WINDOW_MS;
  const recentReports = reports.filter((r) => {
    const ts = toEpochMs(r.updated_at ?? r.created_at);
    return ts >= windowCutoff && ts <= nowMs + 60_000;
  });
  const recentFallbackCount = recentReports.filter(isFallbackReport).length;

  const towerDownRatio = tspTowersTotal > 0 ? tspTowersDown / tspTowersTotal : 0;
  const outageRatio = tspInZoneTotal > 0 ? tspOutageCount / tspInZoneTotal : 0;
  const fallbackRatio = recentReports.length >= MIN_FALLBACK_SAMPLES
    ? recentFallbackCount / recentReports.length
    : 0;

  const towerEscalates = tspTowersTotal > 0 && towerDownRatio >= TOWER_DOWN_ESCALATE_RATIO;
  const outageEscalates = tspInZoneTotal > 0 && outageRatio >= OUTAGE_ESCALATE_RATIO;
  const fallbackEscalates = recentReports.length >= MIN_FALLBACK_SAMPLES && fallbackRatio >= FALLBACK_ESCALATE_RATIO;

  const inSafeBand =
    (tspTowersTotal === 0 || towerDownRatio <= TOWER_DOWN_SAFE_RATIO) &&
    (tspInZoneTotal === 0 || outageRatio <= OUTAGE_SAFE_RATIO) &&
    (recentReports.length < MIN_FALLBACK_SAMPLES || fallbackRatio <= FALLBACK_SAFE_RATIO);

  if (tspTowersTotal > 0 && tspTowersDown > 0) {
    axisBBreakdown.push({
      factor: 'TSP Tower Outage',
      detail: `${tspTowersDown}/${tspTowersTotal} towers DOWN (${Math.round(towerDownRatio * 100)}%)`,
    });
  }
  if (tspInZoneTotal > 0 && tspOutageCount > 0) {
    axisBBreakdown.push({
      factor: 'TSP Area Outage',
      detail: `${tspOutageCount}/${tspInZoneTotal} devices in blind-zone/area outage (${Math.round(outageRatio * 100)}%)`,
    });
  }
  if (recentReports.length >= MIN_FALLBACK_SAMPLES && recentFallbackCount > 0) {
    axisBBreakdown.push({
      factor: 'Mesh / 1-Tap SMS Fallback (15m Window)',
      detail: `${recentFallbackCount}/${recentReports.length} recent reports via Mesh/SMS (${Math.round(fallbackRatio * 100)}%)`,
    });
  }

  let autoConnectivity;
  let nextOnlineCyclesB = 0;

  if (towerEscalates || outageEscalates || fallbackEscalates) {
    // Immediate 1-cycle escalation to DEGRADED_OFFLINE
    autoConnectivity = 'DEGRADED_OFFLINE';
    nextOnlineCyclesB = 0;
    reasonCodes.push('CONNECTIVITY_DEGRADED');
  } else if (prevAutoConnectivity === 'DEGRADED_OFFLINE') {
    if (inSafeBand) {
      nextOnlineCyclesB = prevOnlineCyclesB + 1;
      if (nextOnlineCyclesB >= DEESCALATE_CONSECUTIVE_CYCLES) {
        autoConnectivity = 'ONLINE';
        reasonCodes.push('CONNECTIVITY_RECOVERED');
        axisBBreakdown.push({
          factor: 'Connectivity Recovered',
          detail: `Within safe thresholds for ${nextOnlineCyclesB} consecutive cycles`,
        });
      } else {
        autoConnectivity = 'DEGRADED_OFFLINE';
        reasonCodes.push('AWAITING_AXIS_B_HYSTERESIS');
        axisBBreakdown.push({
          factor: 'Hysteresis Hold (Axis B)',
          detail: `Recovery cycle ${nextOnlineCyclesB}/${DEESCALATE_CONSECUTIVE_CYCLES} — awaiting confirmation`,
        });
      }
    } else {
      // In deadband (e.g. 16%-29% tower down or 31%-49% fallback) -> hold DEGRADED_OFFLINE
      autoConnectivity = 'DEGRADED_OFFLINE';
      nextOnlineCyclesB = 0;
      reasonCodes.push('CONNECTIVITY_HYSTERESIS_DEADBAND');
    }
  } else {
    autoConnectivity = 'ONLINE';
    nextOnlineCyclesB = prevOnlineCyclesB + 1;
    if (axisBBreakdown.length === 0) {
      axisBBreakdown.push({ factor: 'Nominal Connectivity', detail: 'No tower outages or high Mesh/SMS fallback detected' });
    }
  }

  const autoQuadrant = quadrantFor(autoLifeThreat, autoConnectivity);

  // ── Apply Independent Per-Axis Manual Override & Drift Detection ────
  const rawOverride = previousState?.manual_override || null;
  const hasAxisAOverride = rawOverride && typeof rawOverride.life_threat === 'boolean';
  const hasAxisBOverride = rawOverride && (rawOverride.connectivity === 'ONLINE' || rawOverride.connectivity === 'DEGRADED_OFFLINE');
  const manualOverride = (hasAxisAOverride || hasAxisBOverride)
    ? {
        life_threat: hasAxisAOverride ? rawOverride.life_threat : null,
        connectivity: hasAxisBOverride ? rawOverride.connectivity : null,
        reason: rawOverride.reason ?? null,
        updated_at: rawOverride.updated_at ?? nowMs,
      }
    : null;

  const effectiveLifeThreat = hasAxisAOverride ? manualOverride.life_threat : autoLifeThreat;
  const effectiveConnectivity = hasAxisBOverride ? manualOverride.connectivity : autoConnectivity;
  const effectiveQuadrant = quadrantFor(effectiveLifeThreat, effectiveConnectivity);

  const driftReasons = [];
  let driftSeverity = null;

  if (hasAxisAOverride && autoLifeThreat !== manualOverride.life_threat) {
    if (autoLifeThreat === true && manualOverride.life_threat === false) {
      driftSeverity = 'CRITICAL';
      driftReasons.push('Live telemetry indicates immediate life threat while Axis A is manually downgraded');
    } else {
      driftSeverity = driftSeverity || 'WARNING';
      driftReasons.push('Live telemetry indicates non-lethal conditions while Axis A is manually locked high');
    }
  }
  if (hasAxisBOverride && autoConnectivity !== manualOverride.connectivity) {
    if (autoConnectivity === 'DEGRADED_OFFLINE' && manualOverride.connectivity === 'ONLINE') {
      driftSeverity = 'CRITICAL';
      driftReasons.push('Live telemetry indicates DEGRADED_OFFLINE while Axis B is manually locked ONLINE');
    } else {
      driftSeverity = driftSeverity || 'WARNING';
      driftReasons.push('Live telemetry indicates ONLINE recovery while Axis B is manually locked DEGRADED_OFFLINE');
    }
  }

  const overrideDrift = {
    detected: driftReasons.length > 0,
    severity: driftSeverity,
    auto_quadrant: autoQuadrant,
    reasons: driftReasons,
  };

  return {
    quadrant: effectiveQuadrant,
    life_threat: effectiveLifeThreat,
    connectivity: effectiveConnectivity,
    is_default_conservative: !hasAxisAOverride && isDefaultConservative,
    reason_codes: reasonCodes,
    auto_evaluated: {
      quadrant: autoQuadrant,
      life_threat: autoLifeThreat,
      connectivity: autoConnectivity,
    },
    manual_override: manualOverride,
    override_drift: overrideDrift,
    breakdown: {
      axis_a: axisABreakdown,
      axis_b: axisBBreakdown,
    },
    _hysteresis: {
      axis_a_safe_cycles: nextSafeCyclesA,
      axis_b_online_cycles: nextOnlineCyclesB,
    },
    evaluated_at: nowMs,
  };
}

/**
 * Gather Cosmos-safe telemetry snapshot inside a disaster's radius.
 * Uses bounding-box prefilter + GEO_SCAN_CAP + exact Haversine (zero $near).
 */
async function gatherDisasterSnapshot(disaster, nowMs = Date.now()) {
  const lat = Number(disaster.lat);
  const lng = Number(disaster.lng);
  const radiusKm = Number(disaster.radius_km) || 5;
  const box = boxFilter(lat, lng, radiusKm);
  const signalWindowCutoff = nowMs - SLIDING_WINDOW_MS;

  const [rawReports, rawIncidents, rawTowers, rawTspStates, rawFrontlineSignals] = await Promise.all([
    collection('reports')
      .find(box)
      .project({ user_id: 1, user_type: 1, status: 1, severity: 1, medical_notes: 1, source: 1, relay_count: 1, lat: 1, lng: 1, created_at: 1, updated_at: 1 })
      .limit(GEO_SCAN_CAP)
      .toArray(),
    collection('incidents')
      .find({ status: 'active', ...box })
      .project({ type: 1, lat: 1, lng: 1 })
      .limit(GEO_SCAN_CAP)
      .toArray(),
    collection('tsp_towers')
      .find(box)
      .project({ status: 1, lat: 1, lng: 1 })
      .limit(GEO_SCAN_CAP)
      .toArray(),
    collection('tsp_inferred_states')
      .find({})
      .project({ status: 1, area_outage_suspected: 1, reason: 1, lat: 1, lng: 1 })
      .limit(GEO_SCAN_CAP)
      .toArray(),
    collection('frontline_signals')
      .find({
        observed_at: { $gte: signalWindowCutoff },
        $and: [
          {
            $or: [
              { attached_disaster_id: disaster._id },
              box,
            ],
          },
          {
            $or: [
              { source_type: 'cfats_fire' },
              { life_threat_tags: { $in: [...HIGH_RISK_SIGNAL_TAGS] } },
            ],
          },
        ],
      })
      .project({ source_type: 1, life_threat_tags: 1, attached_disaster_id: 1, lat: 1, lng: 1 })
      .limit(GEO_SCAN_CAP)
      .toArray(),
  ]);

  const inZone = (doc) => typeof doc.lat === 'number' && typeof doc.lng === 'number' && haversineKm(lat, lng, doc.lat, doc.lng) <= radiusKm;

  const reports = rawReports.filter(inZone);
  const activeHighRiskIncidents = rawIncidents.filter((inc) => inZone(inc) && HIGH_RISK_INCIDENT_TYPES.has(inc.type)).length;
  const towersInZone = rawTowers.filter(inZone);
  const tspTowersDown = towersInZone.filter((t) => t.status === 'DOWN').length;

  const tspInZone = rawTspStates.filter(inZone);
  const tspOutageCount = tspInZone.filter((s) => s.area_outage_suspected === true || s.reason === 'TOWER_DOWN_BLIND_ZONE').length;
  const tspHighRiskMissingCount = tspInZone.filter((s) => s.status === 'HIGH_RISK_MISSING').length;

  const frontlineHighRiskSignalCount = rawFrontlineSignals.filter((sig) => {
    const relevant = sig.attached_disaster_id === disaster._id || inZone(sig);
    if (!relevant) return false;
    if (sig.source_type === 'cfats_fire') return true;
    const tags = Array.isArray(sig.life_threat_tags) ? sig.life_threat_tags : [];
    return tags.some((t) => HIGH_RISK_SIGNAL_TAGS.has(String(t).toLowerCase()));
  }).length;

  return {
    reports,
    activeHighRiskIncidents,
    tspTowersTotal: towersInZone.length,
    tspTowersDown,
    tspInZoneTotal: tspInZone.length,
    tspOutageCount,
    tspHighRiskMissingCount,
    frontlineHighRiskSignalCount,
  };
}

/**
 * Evaluate and persist classification for a single disaster.
 * Appends `quadrant_history` and emits to `'gov'` room ONLY on actual state transitions.
 */
async function classifyDisaster(disaster, io = null, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  if (opts._testFailDisasterId && disaster._id === opts._testFailDisasterId) {
    throw new Error(`Injected test failure for ${disaster._id}`);
  }

  const prev = disaster.classification || null;
  const snapshot = await gatherDisasterSnapshot(disaster, nowMs);

  // Merge manual_override patch if provided (preserving independent per-axis locks)
  let baseState = prev;
  if (opts.overridePatch) {
    const patch = opts.overridePatch;
    let nextOverride = null;
    if (patch.clear_all !== true) {
      const existing = prev?.manual_override || {};
      const mergedLifeThreat = patch.life_threat !== undefined ? patch.life_threat : (existing.life_threat ?? null);
      const mergedConnectivity = patch.connectivity !== undefined ? patch.connectivity : (existing.connectivity ?? null);
      if (mergedLifeThreat !== null || mergedConnectivity !== null) {
        nextOverride = {
          life_threat: mergedLifeThreat,
          connectivity: mergedConnectivity,
          reason: patch.reason !== undefined ? patch.reason : (existing.reason ?? null),
          updated_at: nowMs,
        };
      }
    }
    baseState = { ...(prev || {}), manual_override: nextOverride };
  }

  const next = evaluateQuadrant(snapshot, baseState, nowMs);

  const prevQuadrant = prev?.quadrant || null;
  const quadrantChanged = prevQuadrant !== next.quadrant;
  const driftChanged =
    Boolean(prev?.override_drift?.detected) !== Boolean(next.override_drift.detected) ||
    (prev?.override_drift?.severity || null) !== (next.override_drift.severity || null);
  const overrideExplicitlyChanged = Boolean(opts.overridePatch);

  const updateOps = { $set: { classification: next } };
  let historyEntry = null;

  if (quadrantChanged) {
    historyEntry = {
      from: prevQuadrant,
      to: next.quadrant,
      at: nowMs,
      reason: opts.overridePatch
        ? (opts.overridePatch.reason || 'Manual commander override')
        : (next.reason_codes[0] || 'AUTO_RECLASSIFICATION'),
    };
    updateOps.$push = {
      quadrant_history: {
        $each: [historyEntry],
        $slice: -50,
      },
    };
  }

  await collection('disasters').updateOne({ _id: disaster._id }, updateOps);

  if (io && (quadrantChanged || driftChanged || overrideExplicitlyChanged)) {
    realtimeService.broadcastQuadrantChanged(io, {
      disaster_id: disaster._id,
      from: prevQuadrant,
      to: next.quadrant,
      classification: next,
      history_entry: historyEntry,
    });
  }

  // Emit sanitized public posture to GLOBAL_ROOM ONLY when effective quadrant actually changes
  // (never on drift-only updates, and never exposing internal gov fields).
  if (io && quadrantChanged) {
    realtimeService.broadcastPublicPostureChanged(io, {
      disaster_id: disaster._id,
      public_posture: realtimeService.buildPublicPosture(next),
    });
  }

  return {
    disaster_id: disaster._id,
    classification: next,
    changed: quadrantChanged || driftChanged || overrideExplicitlyChanged,
  };
}

/**
 * Evaluate all active disasters with per-disaster fault isolation.
 */
async function classifyActiveDisasters(io = null, opts = {}) {
  const active = await collection('disasters').find({ active: true }).toArray();
  let evaluated = 0;
  let changed = 0;
  let errors = 0;

  for (const disaster of active) {
    try {
      const res = await classifyDisaster(disaster, io, opts);
      evaluated += 1;
      if (res.changed) changed += 1;
    } catch (err) {
      errors += 1;
      logger.error('crisis_classifier_disaster_failed', {
        disasterId: disaster._id,
        error: err.message,
      });
    }
  }

  return { evaluated, changed, errors };
}

/**
 * Apply a commander manual override via PATCH /api/disasters/:id/classification.
 */
async function applyManualOverride(disasterId, overridePatch, io = null, opts = {}) {
  const disaster = await collection('disasters').findOne({ _id: disasterId });
  if (!disaster) return null;
  await classifyDisaster(disaster, io, { ...opts, overridePatch });
  const updated = await collection('disasters').findOne(
    { _id: disasterId },
    { projection: { classification: 1, quadrant_history: 1 } }
  );
  return {
    disaster_id: disasterId,
    classification: updated?.classification || null,
    quadrant_history: Array.isArray(updated?.quadrant_history) ? updated.quadrant_history : [],
  };
}

let timer = null;

function startEngine(io) {
  const ttl = Math.ceil(CLASSIFIER_INTERVAL_MS * 1.1);
  const tick = () => runIfLeader('crisis-classifier', ttl, () => classifyActiveDisasters(io)).catch((err) => {
    logger.error('crisis_classifier_tick_failed', { error: err.message });
  });
  timer = setInterval(tick, CLASSIFIER_INTERVAL_MS);
  if (timer.unref) timer.unref();
}

function stopEngine() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  SLIDING_WINDOW_MS,
  MIN_FALLBACK_SAMPLES,
  MIN_SAFE_DISTINCT_USERS,
  DEESCALATE_CONSECUTIVE_CYCLES,
  quadrantFor,
  evaluateQuadrant,
  classifyDisaster,
  classifyActiveDisasters,
  applyManualOverride,
  startEngine,
  stopEngine,
};
