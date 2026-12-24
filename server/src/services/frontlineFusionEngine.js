'use strict';

const crypto = require('crypto');
const { collection } = require('../db/mongo');
const { getGridCell, getNeighborhoodGridIds, haversineKm } = require('../lib/geo');
const { runIfLeader } = require('../lib/leaderLock');
const { logger } = require('../lib/logger');
const { logAudit } = require('../lib/audit');
const { scrubSignalSummary } = require('../lib/zodSchemas');
const realtimeService = require('./realtimeService');
const triggerEngine = require('./triggerEngine');
const crisisClassifier = require('./crisisClassifier');

/**
 * Phase 2 — Frontline Multi-Source Signal Fusion & Dual-Source Trigger Engine
 * (FR-7.4, FR-7.5, NFR-REL-03, NFR-SEC-05, DR-05).
 *
 * Strictly separates:
 *   1. `evaluateFusionWindow(signals, context, nowMs)` — pure, deterministic,
 *      clock-injected decision function with zero DB side effects.
 *   2. `runFusionScan(io, opts)` — Cosmos-safe 3x3 grid-neighborhood clustering
 *      (zero $near, bounded by GEO_SCAN_CAP), candidate enrichment, cooldown,
 *      auto-expiry, and Level 3 auto-activation.
 *   3. `startEngine(io)` / `stopEngine()` — 10s leader-locked background loop.
 */

const GEO_SCAN_CAP = Number(process.env.GEO_SCAN_CAP) || 5000;
const WINDOW_3MIN_MS = 3 * 60 * 1000;
const WINDOW_2MIN_MS = 2 * 60 * 1000;
const DISMISS_COOLDOWN_MS = 5 * 60 * 1000;
const CANDIDATE_EXPIRE_MS = 30 * 60 * 1000;
const SIGNAL_TTL_MS = Number(process.env.FRONTLINE_SIGNAL_TTL_MS) || 60 * 60 * 1000;
const FUSION_INTERVAL_MS = Number(process.env.FRONTLINE_FUSION_INTERVAL_MS) || 10_000;

const SOURCE_TRUST_TIER = Object.freeze({
  '999_call':      'TIER_1_OFFICIAL',
  'cfats_fire':    'TIER_1_OFFICIAL',
  'tsp_anomaly':   'TIER_2_INFRA',
  'traffic_ais':   'TIER_2_INFRA',
  'social_sensor': 'TIER_3_CROWD',
  'bystander_app': 'TIER_3_CROWD',
});

const HIGH_RISK_LIFE_THREAT_TAGS = new Set([
  'fire',
  'smoke',
  'flame',
  'drowning',
  'explosion',
  'bleeding',
  'unconscious',
  'cardiac_arrest',
  'collapse',
  'hazmat',
  'flood_surge',
  'trapped_fire',
]);

function trustTierFor(sourceType) {
  return SOURCE_TRUST_TIER[sourceType] || 'TIER_3_CROWD';
}

function hasHighRiskTag(signal) {
  if (!signal) return false;
  if (signal.source_type === 'cfats_fire') return true;
  const tags = Array.isArray(signal.life_threat_tags) ? signal.life_threat_tags : [];
  return tags.some((t) => HIGH_RISK_LIFE_THREAT_TAGS.has(String(t).toLowerCase()));
}

function inferDisasterType(signals, highRiskTags) {
  const sources = new Set(signals.map((s) => s.source_type));
  const tagSet = new Set(highRiskTags.map((t) => String(t).toLowerCase()));
  if (sources.has('cfats_fire') || tagSet.has('fire') || tagSet.has('smoke') || tagSet.has('flame') || tagSet.has('explosion')) {
    return 'fire';
  }
  if (tagSet.has('drowning') || tagSet.has('flood_surge')) {
    return 'flood';
  }
  if (sources.has('traffic_ais')) {
    return 'maritime';
  }
  return 'emergency';
}

/**
 * Pure, deterministic fusion window evaluator.
 * Never reads wall-clock time internally — all window checks use `nowMs`.
 *
 * @param {Array<object>} signals
 * @param {{ dismissedCooldownActive?: boolean, hasNewTier1SinceDismiss?: boolean }} [context]
 * @param {number} [nowMs]
 */
function evaluateFusionWindow(signals = [], context = {}, nowMs = Date.now()) {
  const list = Array.isArray(signals) ? signals : [];
  const cutoff3m = nowMs - WINDOW_3MIN_MS;
  const cutoff2m = nowMs - WINDOW_2MIN_MS;

  const inWindow = list.filter((s) => {
    const ts = Number(s.observed_at);
    return Number.isFinite(ts) && ts >= cutoff3m && ts <= nowMs + 60_000;
  });

  if (inWindow.length === 0) {
    return {
      level: 0,
      decision: 'NONE',
      reason_codes: [],
      centroid: null,
      center_grid_id: null,
      suggested_type: 'emergency',
      suggested_radius_km: 1.5,
      source_counts: {},
      distinct_sources: [],
      signal_count: 0,
      high_risk_tags: [],
      high_risk_signal_count: 0,
      initial_classification: null,
      cooldown_suppressed: false,
    };
  }

  const sourceCounts = {};
  const tierCounts = { TIER_1_OFFICIAL: 0, TIER_2_INFRA: 0, TIER_3_CROWD: 0 };
  const highRiskTagSet = new Set();
  let calls999In3Min = 0;
  let calls999In2Min = 0;
  let cfatsIn3Min = 0;
  let highRiskSignalCount = 0;
  let sumLat = 0;
  let sumLng = 0;

  for (const s of inWindow) {
    const src = s.source_type;
    const tier = trustTierFor(src);
    sourceCounts[src] = (sourceCounts[src] || 0) + 1;
    tierCounts[tier] = (tierCounts[tier] || 0) + 1;
    sumLat += Number(s.lat);
    sumLng += Number(s.lng);

    if (src === '999_call') {
      calls999In3Min += 1;
      if (Number(s.observed_at) >= cutoff2m) {
        calls999In2Min += 1;
      }
    }
    if (src === 'cfats_fire') {
      cfatsIn3Min += 1;
    }

    const tags = Array.isArray(s.life_threat_tags) ? s.life_threat_tags : [];
    for (const t of tags) {
      const norm = String(t).toLowerCase();
      if (HIGH_RISK_LIFE_THREAT_TAGS.has(norm)) {
        highRiskTagSet.add(norm);
      }
    }
    if (hasHighRiskTag(s)) {
      highRiskSignalCount += 1;
    }
  }

  const distinctSources = Object.keys(sourceCounts).sort();
  const hasTier1 = tierCounts.TIER_1_OFFICIAL > 0;
  const hasTier1Or2 = tierCounts.TIER_1_OFFICIAL > 0 || tierCounts.TIER_2_INFRA > 0;
  const highRiskTags = [...highRiskTagSet];

  const lat = Number((sumLat / inWindow.length).toFixed(6));
  const lng = Number((sumLng / inWindow.length).toFixed(6));
  const centerGrid = getGridCell(lat, lng);

  // Estimate radius from cluster spread (clamped 1.0–5.0 km)
  let maxDistKm = 0;
  for (const s of inWindow) {
    const d = haversineKm(lat, lng, Number(s.lat), Number(s.lng));
    if (d > maxDistKm) maxDistKm = d;
  }
  const suggestedRadiusKm = Number(Math.max(1.0, Math.min(5.0, maxDistKm + 1.0)).toFixed(2));
  const suggestedType = inferDisasterType(inWindow, highRiskTags);

  const reasonCodes = [];
  let level = 0;
  let decision = 'NONE';
  let cooldownSuppressed = false;

  // HARD INVARIANT (FR-7.5): TIER_3_CROWD alone can NEVER exceed Level 1 (WATCH).
  if (!hasTier1Or2) {
    level = 1;
    decision = 'WATCH';
    reasonCodes.push('CROWD_ONLY_WATCH');
  } else if (calls999In2Min >= 15 || (cfatsIn3Min >= 1 && calls999In3Min >= 5)) {
    // Level 3: AUTO_ACTIVATED (always overrides dismiss cooldown because it requires Tier 1)
    level = 3;
    decision = 'AUTO_ACTIVATED';
    if (calls999In2Min >= 15) reasonCodes.push('999_BURST_2M_GTE_15');
    if (cfatsIn3Min >= 1 && calls999In3Min >= 5) reasonCodes.push('CFATS_PLUS_999_GTE_5');
  } else if ((distinctSources.length >= 2 && hasTier1Or2) || calls999In3Min >= 5) {
    // Level 2: PENDING_CONFIRM (subject to 5m dismiss cooldown unless new Tier 1 arrives)
    if (context.dismissedCooldownActive && !context.hasNewTier1SinceDismiss) {
      level = 0;
      decision = 'NONE';
      cooldownSuppressed = true;
      reasonCodes.push('DISMISSED_COOLDOWN_ACTIVE');
    } else {
      level = 2;
      decision = 'PENDING_CONFIRM';
      if (distinctSources.length >= 2 && hasTier1Or2) reasonCodes.push('DUAL_SOURCE_CORROBORATED');
      if (calls999In3Min >= 5) reasonCodes.push('999_BURST_3M_GTE_5');
      if (context.dismissedCooldownActive && context.hasNewTier1SinceDismiss) {
        reasonCodes.push('TIER_1_COOLDOWN_OVERRIDE');
      }
    }
  } else if (hasTier1 || tierCounts.TIER_2_INFRA > 0) {
    // Single official/infra signal not yet meeting dual-source or 5x 999 threshold -> WATCH
    level = 1;
    decision = 'WATCH';
    reasonCodes.push('SINGLE_SOURCE_WATCH');
  }

  let initialClassification = null;
  if (level >= 2) {
    initialClassification = crisisClassifier.evaluateQuadrant(
      { frontlineHighRiskSignalCount: highRiskSignalCount },
      null,
      nowMs
    );
  }

  return {
    level,
    decision,
    reason_codes: reasonCodes,
    centroid: { lat, lng },
    center_grid_id: centerGrid.gridId,
    suggested_type: suggestedType,
    suggested_radius_km: suggestedRadiusKm,
    source_counts: sourceCounts,
    distinct_sources: distinctSources,
    signal_count: inWindow.length,
    high_risk_tags: highRiskTags,
    high_risk_signal_count: highRiskSignalCount,
    initial_classification: initialClassification,
    cooldown_suppressed: cooldownSuppressed,
  };
}

/**
 * Normalize and persist a single frontline signal.
 * Omits `idempotency_key` completely when absent (never stores null).
 * Returns `{ deduplicated: true }` cleanly on MongoDB duplicate key (11000).
 */
async function ingestSignal(payload, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const observedAt = Number.isFinite(Number(payload.observed_at)) ? Number(payload.observed_at) : nowMs;
  const sourceType = opts.forceSourceType || payload.source_type;
  const trustTier = trustTierFor(sourceType);
  const grid = getGridCell(payload.lat, payload.lng);

  const doc = {
    _id: crypto.randomUUID(),
    source_type: sourceType,
    trust_tier: trustTier,
    lat: payload.lat,
    lng: payload.lng,
    grid_id: grid.gridId,
    severity: payload.severity ?? 3,
    summary: scrubSignalSummary(payload.summary),
    life_threat_tags: Array.isArray(payload.life_threat_tags)
      ? payload.life_threat_tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
      : [],
    observed_at: observedAt,
    created_at: nowMs,
    expires_at: observedAt + SIGNAL_TTL_MS,
    attached_disaster_id: null,
    attached_candidate_id: null,
  };

  if (payload.metadata && typeof payload.metadata === 'object') {
    doc.metadata = payload.metadata;
  }

  // CRITICAL (FR-7.5): Omit `idempotency_key` completely when absent (never store null)
  // so the sparse unique index allows unlimited non-keyed signals.
  if (typeof payload.idempotency_key === 'string' && payload.idempotency_key.trim() !== '') {
    doc.idempotency_key = payload.idempotency_key.trim();
  }

  try {
    await collection('frontline_signals').insertOne(doc);
  } catch (err) {
    if (err.code === 11000) {
      return { deduplicated: true, signal: null };
    }
    throw err;
  }

  const { _id, ...rest } = doc;
  return { deduplicated: false, signal: { id: _id, ...rest } };
}

/**
 * Group signals into non-overlapping 3×3 grid-neighborhood clusters.
 * Higher-trust (Tier 1) and denser grid cells seed first so cross-boundary
 * bursts within 250m always collapse into a single cluster without chaining.
 */
function clusterSignalsBy3x3(signals) {
  const byGrid = new Map();
  for (const s of signals) {
    const gid = s.grid_id || getGridCell(s.lat, s.lng).gridId;
    if (!byGrid.has(gid)) byGrid.set(gid, []);
    byGrid.get(gid).push(s);
  }

  // Sort seed cells: Tier 1 presence desc, then signal count desc, then grid_id asc
  const seedGrids = [...byGrid.entries()].sort((a, b) => {
    const aT1 = a[1].some((s) => trustTierFor(s.source_type) === 'TIER_1_OFFICIAL') ? 1 : 0;
    const bT1 = b[1].some((s) => trustTierFor(s.source_type) === 'TIER_1_OFFICIAL') ? 1 : 0;
    if (bT1 !== aT1) return bT1 - aT1;
    if (b[1].length !== a[1].length) return b[1].length - a[1].length;
    return a[0].localeCompare(b[0]);
  });

  const consumedIds = new Set();
  const clusters = [];

  for (const [, cellSignals] of seedGrids) {
    const unconsumed = cellSignals.filter((s) => !consumedIds.has(s._id));
    if (unconsumed.length === 0) continue;

    const anchor = unconsumed[0];
    const neighborIds = new Set(getNeighborhoodGridIds(anchor.lat, anchor.lng));
    const clusterSignals = [];

    for (const gid of neighborIds) {
      const list = byGrid.get(gid) || [];
      for (const s of list) {
        if (!consumedIds.has(s._id)) {
          consumedIds.add(s._id);
          clusterSignals.push(s);
        }
      }
    }

    if (clusterSignals.length > 0) {
      clusters.push({
        neighborGridIds: [...neighborIds],
        signals: clusterSignals,
      });
    }
  }

  return clusters;
}

/**
 * Execute one Cosmos-safe fusion scan over the 3-minute sliding window.
 * - Expires stale PENDING_CONFIRM candidates (> 30 min with no new signals).
 * - Attaches signals overlapping an active disaster without spawning duplicates.
 * - Enriches existing PENDING_CONFIRM candidates in the 3x3 neighborhood.
 * - Enforces 5-min DISMISSED cooldown (overridable by new TIER_1_OFFICIAL signals).
 * - Emits gov-only Socket.IO events (`signal:watch`, `trigger:candidate`, `signal:auto_activated`).
 */
async function runFusionScan(io = null, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const summary = {
    expired_candidates: 0,
    attached_to_disasters: 0,
    candidates_created: 0,
    candidates_enriched: 0,
    auto_activated: 0,
    watches_emitted: 0,
  };

  // 1. Auto-expire stale PENDING_CONFIRM candidates (> 30m since last signal)
  const expireCutoff = nowMs - CANDIDATE_EXPIRE_MS;
  const expRes = await collection('trigger_candidates').updateMany(
    { status: 'PENDING_CONFIRM', last_signal_at: { $lte: expireCutoff } },
    { $set: { status: 'EXPIRED', expired_at: nowMs, updated_at: nowMs } }
  );
  summary.expired_candidates = expRes.modifiedCount || 0;

  // 2. Fetch recent signals within the 3-minute sliding window (Cosmos-safe sort + GEO_SCAN_CAP)
  const cutoff3m = nowMs - WINDOW_3MIN_MS;
  const recentSignals = await collection('frontline_signals')
    .find({ observed_at: { $gte: cutoff3m } })
    .sort({ observed_at: -1 })
    .limit(GEO_SCAN_CAP)
    .toArray();

  if (recentSignals.length === 0) return summary;

  // 3. Load active disasters, pending/recently-dismissed candidates, and frontline auto-trigger toggle
  const cooldownCutoff = nowMs - DISMISS_COOLDOWN_MS;
  const [activeDisasters, pendingCandidates, dismissedCandidates, frontlineSetting] = await Promise.all([
    collection('disasters').find({ active: true }).limit(100).toArray(),
    collection('trigger_candidates').find({ status: 'PENDING_CONFIRM' }).sort({ updated_at: -1 }).limit(100).toArray(),
    collection('trigger_candidates')
      .find({ status: 'DISMISSED', dismissed_at: { $gt: cooldownCutoff } })
      .sort({ updated_at: -1 })
      .limit(100)
      .toArray(),
    collection('system_settings').findOne({ _id: 'frontline_auto_trigger' }),
  ]);
  // Default false (Human-in-the-Loop, consistent with HKO disaster_auto_trigger):
  // signals still ingest & produce Level 2 PENDING_CONFIRM candidates for commander
  // approval; Level 3 auto-activation requires explicit opt-in via /admin.
  const frontlineAutoTriggerEnabled = Boolean(frontlineSetting?.enabled);

  const clusters = clusterSignalsBy3x3(recentSignals);

  for (const cluster of clusters) {
    const clusterSignals = cluster.signals;
    const neighborSet = new Set(cluster.neighborGridIds);
    const sigIds = clusterSignals.map((s) => s._id);

    // Compute centroid quickly for active disaster overlap check
    const avgLat = clusterSignals.reduce((acc, s) => acc + Number(s.lat), 0) / clusterSignals.length;
    const avgLng = clusterSignals.reduce((acc, s) => acc + Number(s.lng), 0) / clusterSignals.length;

    // 3a. Overlap with an existing active disaster -> attach & enrich, NEVER duplicate
    const overlappingDisaster = activeDisasters.find(
      (d) => haversineKm(avgLat, avgLng, Number(d.lat), Number(d.lng)) <= (Number(d.radius_km) || 5)
    );
    if (overlappingDisaster) {
      const unattachedIds = clusterSignals
        .filter((s) => s.attached_disaster_id !== overlappingDisaster._id)
        .map((s) => s._id);
      if (unattachedIds.length > 0) {
        await collection('frontline_signals').updateMany(
          { _id: { $in: unattachedIds } },
          { $set: { attached_disaster_id: overlappingDisaster._id } }
        );
        summary.attached_to_disasters += unattachedIds.length;
      }
      continue;
    }

    // 3b. Overlap with an existing PENDING_CONFIRM candidate in the 3x3 neighborhood
    const existingPending = pendingCandidates.find((c) => neighborSet.has(c.center_grid_id));
    if (existingPending) {
      const evalRes = evaluateFusionWindow(clusterSignals, {}, nowMs);
      const latestObs = Math.max(...clusterSignals.map((s) => Number(s.observed_at) || nowMs));

      if (evalRes.decision === 'AUTO_ACTIVATED' && frontlineAutoTriggerEnabled) {
        const disaster = await activateFromFusion(evalRes, clusterSignals, io, nowMs, existingPending._id);
        if (disaster) {
          summary.auto_activated += 1;
          activeDisasters.push({ ...disaster, _id: disaster.id });
          const pIdx = pendingCandidates.findIndex((c) => c._id === existingPending._id);
          if (pIdx >= 0) pendingCandidates.splice(pIdx, 1);
        }
        continue;
      }

      // Enrich existing candidate without creating a duplicate (and keep in-memory copy fresh)
      const mergedSigIds = [...new Set([...(existingPending.signal_ids || []), ...sigIds])];
      const mergedReasons = [...new Set([
        ...(existingPending.reason_codes || []),
        ...(evalRes.reason_codes || []),
        ...(evalRes.decision === 'AUTO_ACTIVATED' && !frontlineAutoTriggerEnabled ? ['AUTO_TRIGGER_SUPPRESSED'] : []),
      ])];
      existingPending.signal_ids = mergedSigIds;
      existingPending.signal_count = mergedSigIds.length;
      existingPending.reason_codes = mergedReasons;
      existingPending.last_signal_at = Math.max(existingPending.last_signal_at || 0, latestObs);
      await collection('trigger_candidates').updateOne(
        { _id: existingPending._id },
        {
          $set: {
            signal_ids: mergedSigIds,
            signal_count: mergedSigIds.length,
            source_counts: evalRes.source_counts,
            distinct_sources: evalRes.distinct_sources,
            high_risk_tags: evalRes.high_risk_tags,
            reason_codes: mergedReasons,
            initial_classification: evalRes.initial_classification || existingPending.initial_classification,
            last_signal_at: Math.max(existingPending.last_signal_at || 0, latestObs),
            updated_at: nowMs,
          },
        }
      );
      await collection('frontline_signals').updateMany(
        { _id: { $in: sigIds } },
        { $set: { attached_candidate_id: existingPending._id } }
      );
      summary.candidates_enriched += 1;
      continue;
    }

    // 3c. Check 5-minute DISMISSED cooldown in 3x3 neighborhood
    const recentDismissed = dismissedCandidates.find((c) => neighborSet.has(c.center_grid_id));
    const hasNewTier1SinceDismiss = Boolean(
      recentDismissed &&
      clusterSignals.some(
        (s) =>
          trustTierFor(s.source_type) === 'TIER_1_OFFICIAL' &&
          Number(s.observed_at) > Number(recentDismissed.dismissed_at)
      )
    );

    const evalRes = evaluateFusionWindow(
      clusterSignals,
      { dismissedCooldownActive: Boolean(recentDismissed), hasNewTier1SinceDismiss },
      nowMs
    );

    if (evalRes.decision === 'AUTO_ACTIVATED' && frontlineAutoTriggerEnabled) {
      const disaster = await activateFromFusion(evalRes, clusterSignals, io, nowMs, null);
      if (disaster) {
        summary.auto_activated += 1;
        activeDisasters.push({ ...disaster, _id: disaster.id });
      }
    } else if (evalRes.decision === 'PENDING_CONFIRM' || (evalRes.decision === 'AUTO_ACTIVATED' && !frontlineAutoTriggerEnabled)) {
      const candId = crypto.randomUUID();
      const latestObs = Math.max(...clusterSignals.map((s) => Number(s.observed_at) || nowMs));
      const reasonCodes = evalRes.decision === 'AUTO_ACTIVATED'
        ? [...new Set([...(evalRes.reason_codes || []), 'AUTO_TRIGGER_SUPPRESSED'])]
        : evalRes.reason_codes;
      const candDoc = {
        _id: candId,
        status: 'PENDING_CONFIRM',
        center_grid_id: evalRes.center_grid_id,
        lat: evalRes.centroid.lat,
        lng: evalRes.centroid.lng,
        suggested_type: evalRes.suggested_type,
        suggested_radius_km: evalRes.suggested_radius_km,
        source_counts: evalRes.source_counts,
        distinct_sources: evalRes.distinct_sources,
        signal_ids: sigIds,
        signal_count: sigIds.length,
        high_risk_tags: evalRes.high_risk_tags,
        reason_codes: reasonCodes,
        initial_classification: evalRes.initial_classification,
        last_signal_at: latestObs,
        created_at: nowMs,
        updated_at: nowMs,
      };
      await collection('trigger_candidates').insertOne(candDoc);
      await collection('frontline_signals').updateMany(
        { _id: { $in: sigIds } },
        { $set: { attached_candidate_id: candId } }
      );
      pendingCandidates.push(candDoc);
      summary.candidates_created += 1;

      if (io) {
        const { _id, ...rest } = candDoc;
        realtimeService.broadcastTriggerCandidate(io, { id: _id, ...rest });
      }
    } else if (evalRes.decision === 'WATCH') {
      summary.watches_emitted += 1;
      if (io) {
        realtimeService.broadcastSignalWatch(io, {
          center_grid_id: evalRes.center_grid_id,
          lat: evalRes.centroid.lat,
          lng: evalRes.centroid.lng,
          signal_count: evalRes.signal_count,
          source_counts: evalRes.source_counts,
          distinct_sources: evalRes.distinct_sources,
          high_risk_tags: evalRes.high_risk_tags,
          reason_codes: evalRes.reason_codes,
          observed_at: nowMs,
        });
      }
    }
  }

  return summary;
}

/**
 * Helper: Level 3 AUTO_ACTIVATED disaster creation + immediate Phase 1 classification
 * + signal attachment + audit log + gov-only socket emission.
 */
async function activateFromFusion(evalRes, clusterSignals, io, nowMs, existingCandidateId) {
  const sigIds = clusterSignals.map((s) => s._id);
  const disaster = await triggerEngine.activateDisaster(
    {
      type: evalRes.suggested_type,
      severity: 5,
      lat: evalRes.centroid.lat,
      lng: evalRes.centroid.lng,
      radius_km: evalRes.suggested_radius_km,
      description: `Auto-activated by Frontline Fusion (${evalRes.reason_codes.join(', ')})`,
      auto_triggered: true,
    },
    io
  );

  if (!disaster) return null;

  await collection('frontline_signals').updateMany(
    { _id: { $in: sigIds } },
    { $set: { attached_disaster_id: disaster.id } }
  );

  if (existingCandidateId) {
    await collection('trigger_candidates').updateOne(
      { _id: existingCandidateId },
      {
        $set: {
          status: 'AUTO_ACTIVATED',
          activated_disaster_id: disaster.id,
          updated_at: nowMs,
        },
      }
    );
  }

  // Immediately classify via Phase 1 crisisClassifier (eliminates 30s blind window)
  const classificationRes = await crisisClassifier
    .classifyDisaster({ ...disaster, _id: disaster.id }, io, { nowMs })
    .catch((err) => {
      logger.error('frontline_auto_classify_failed', { disasterId: disaster.id, error: err.message });
      return null;
    });

  await logAudit({
    action: 'signal.auto_activated',
    entity: 'disasters',
    entityId: disaster.id,
    details: {
      reason_codes: evalRes.reason_codes,
      source_counts: evalRes.source_counts,
      signal_count: evalRes.signal_count,
      center_grid_id: evalRes.center_grid_id,
    },
  });

  if (io) {
    realtimeService.broadcastSignalAutoActivated(io, {
      disaster,
      classification: classificationRes?.classification || evalRes.initial_classification,
      reason_codes: evalRes.reason_codes,
      source_counts: evalRes.source_counts,
      signal_count: evalRes.signal_count,
    });
  }

  return disaster;
}

let timer = null;

function startEngine(io) {
  const ttl = Math.ceil(FUSION_INTERVAL_MS * 1.1);
  const tick = () =>
    runIfLeader('frontline-fusion', ttl, () => runFusionScan(io)).catch((err) => {
      logger.error('frontline_fusion_tick_failed', { error: err.message });
    });
  timer = setInterval(tick, FUSION_INTERVAL_MS);
  if (timer.unref) timer.unref();
}

function stopEngine() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  WINDOW_3MIN_MS,
  WINDOW_2MIN_MS,
  DISMISS_COOLDOWN_MS,
  CANDIDATE_EXPIRE_MS,
  SIGNAL_TTL_MS,
  SOURCE_TRUST_TIER,
  HIGH_RISK_LIFE_THREAT_TAGS,
  trustTierFor,
  hasHighRiskTag,
  evaluateFusionWindow,
  ingestSignal,
  runFusionScan,
  startEngine,
  stopEngine,
};
