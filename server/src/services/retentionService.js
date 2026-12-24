'use strict';

const { collection } = require('../db/mongo');
const { finalizePendingErasures } = require('./reportStore');

/*
 * PDPO Data Protection Principle 2 (retention): personal data must not be kept
 * longer than necessary for the purpose it was collected.
 *
 * This job purges RESOLVED reports (safe / rescued / deceased) whose last
 * update is older than RETENTION_DAYS. status_history rows cascade with them.
 * Unresolved cases (need_help, injured, missing, etc.) are NEVER auto-purged —
 * they may still be needed for rescue/coordination.
 *
 * Disabled by default (RETENTION_DAYS unset or 0) so it can never delete data
 * unexpectedly; opt in per deployment.
 */

const RETENTION_DAYS = Number(process.env.RETENTION_DAYS) || 0;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SIGNALS_SWEEP_INTERVAL_MS = Number(process.env.SIGNALS_SWEEP_INTERVAL_MS) || 5 * 60 * 1000;
const SNAPSHOT_RETENTION_HOURS = Number(process.env.SNAPSHOT_RETENTION_HOURS) || 168; // 7 days default
const SNAPSHOTS_SWEEP_INTERVAL_MS = Number(process.env.SNAPSHOTS_SWEEP_INTERVAL_MS) || 15 * 60 * 1000;

let timer = null;
let signalsTimer = null;
let snapshotsTimer = null;

/**
 * Cosmos-safe expiry sweep for `crisis_snapshots` (DR-05 / Phase 3A).
 * Runs independently of `RETENTION_DAYS = 0` under leaderLock, avoiding
 * Cosmos-incompatible MongoDB TTL indexes.
 */
async function purgeExpiredSnapshots(nowMs = Date.now()) {
  try {
    const cutoff = nowMs - SNAPSHOT_RETENTION_HOURS * HOUR_MS;
    const res = await collection('crisis_snapshots').deleteMany({
      captured_at: { $lte: cutoff },
    });
    const purged = res.deletedCount || 0;
    if (purged > 0) {
      console.log(`[retention] purged ${purged} expired crisis_snapshots older than ${SNAPSHOT_RETENTION_HOURS}h`);
    }
    return { purged };
  } catch (err) {
    console.error('[retention] crisis_snapshots purge failed:', err.message);
    return { purged: 0 };
  }
}

/**
 * Cosmos-safe expiry sweep for `frontline_signals` (DR-05).
 * Runs independently of `RETENTION_DAYS` every 5 minutes under leaderLock,
 * replacing MongoDB TTL indexes which are incompatible with Cosmos DB RU tiers.
 */
async function purgeExpiredSignals(nowMs = Date.now()) {
  try {
    const res = await collection('frontline_signals').deleteMany({
      expires_at: { $lte: nowMs },
    });
    const purged = res.deletedCount || 0;
    if (purged > 0) {
      console.log(`[retention] purged ${purged} expired frontline_signals`);
    }
    return { purged };
  } catch (err) {
    console.error('[retention] frontline_signals purge failed:', err.message);
    return { purged: 0 };
  }
}

async function purgeExpired(opts = {}) {
  // Always finalize any erasure tombstones stranded by a mid-erase crash (M1) —
  // their PII is already gone, this just removes the empty shell + cascades.
  try { await finalizePendingErasures(); } catch (err) { console.error('[retention] erasure finalize failed:', err.message); }

  const days = Number(opts?.retentionDays ?? RETENTION_DAYS) || 0;
  if (days <= 0) {
    return { purged: 0, tsp_telemetry: 0, tsp_inferred_states: 0, missing_person_cases: 0, incident_responses: 0 };
  }
  try {
    const cutoff = Date.now() - days * DAY_MS;
    const cutoffDate = new Date(cutoff);
    const reports = collection('reports');
    const expired = await reports
      .find({ updated_at: { $lt: cutoff }, status: { $in: ['safe', 'rescued', 'deceased'] } }, { projection: { _id: 1 } })
      .toArray();
    const ids = expired.map((d) => d._id);
    if (ids.length > 0) {
      await reports.deleteMany({ _id: { $in: ids } });
      await collection('status_history').deleteMany({ report_id: { $in: ids } }).catch(() => {});
    }

    // GAP-10: Multi-collection PDPO DPP2 retention purge across TSP, closed missing cases,
    // and responses belonging to resolved incidents (active/open records are never purged).
    const resolvedIncidents = await collection('incidents')
      .find({ status: { $in: ['resolved', 'cancelled'] }, resolved_at: { $lt: cutoff } }, { projection: { _id: 1 } })
      .toArray();
    const resolvedIncIds = resolvedIncidents.map((d) => d._id);

    const [telRes, infRes, mpRes, irRes] = await Promise.all([
      collection('tsp_telemetry').deleteMany({ timestamp: { $lt: cutoffDate } }),
      collection('tsp_inferred_states').deleteMany({ updated_at: { $lt: cutoffDate } }),
      collection('missing_person_cases').deleteMany({ case_status: 'closed', updated_at: { $lt: cutoff } }),
      resolvedIncIds.length > 0
        ? collection('incident_responses').deleteMany({ incident_id: { $in: resolvedIncIds } })
        : Promise.resolve({ deletedCount: 0 }),
    ]);

    const summary = {
      purged: ids.length,
      tsp_telemetry: telRes.deletedCount || 0,
      tsp_inferred_states: infRes.deletedCount || 0,
      missing_person_cases: mpRes.deletedCount || 0,
      incident_responses: irRes.deletedCount || 0,
    };
    const totalPurged = summary.purged + summary.tsp_telemetry + summary.tsp_inferred_states + summary.missing_person_cases + summary.incident_responses;
    if (totalPurged > 0) {
      console.log(`[retention] purged older than ${days}d:`, summary);
    }
    return summary;
  } catch (err) {
    console.error('[retention] purge failed:', err);
    return { purged: 0, tsp_telemetry: 0, tsp_inferred_states: 0, missing_person_cases: 0, incident_responses: 0 };
  }
}

function startRetention() {
  const { runIfLeader } = require('../lib/leaderLock');

  // M1 crash recovery runs even when the periodic purge is OFF. The two-phase
  // erasure scrubs PII + tombstones FIRST, then cascades + deletes; a crash in
  // between strands a PII-free shell (and its un-cascaded device tokens, which
  // could still receive pushes for an "erased" user). finalizePendingErasures()
  // finishes any such tombstone — so sweep once on boot, leader-gated, whatever
  // RETENTION_DAYS is. (purgeExpired also calls it, but only when scheduled.)
  runIfLeader('erasure-sweep', 60_000, () => finalizePendingErasures())
    .catch((err) => console.error('[retention] boot erasure sweep failed:', err.message));

  // DR-05: Independent 5-minute leader-locked expiry sweep for frontline_signals
  // (always active regardless of RETENTION_DAYS so ephemeral signals never bloat Cosmos).
  const signalsTtl = Math.ceil(SIGNALS_SWEEP_INTERVAL_MS * 1.1);
  const signalsTick = () => runIfLeader('signals-sweep', signalsTtl, () => purgeExpiredSignals())
    .catch((err) => console.error('[retention] signals sweep failed:', err.message));
  signalsTick();
  signalsTimer = setInterval(signalsTick, SIGNALS_SWEEP_INTERVAL_MS);
  if (signalsTimer.unref) signalsTimer.unref();

  // DR-05 (Phase 3A): Independent leader-locked expiry sweep for crisis_snapshots
  // (always active regardless of RETENTION_DAYS so time-series snapshots stay bounded).
  const snapshotsTtl = Math.ceil(SNAPSHOTS_SWEEP_INTERVAL_MS * 1.1);
  const snapshotsTick = () => runIfLeader('snapshots-sweep', snapshotsTtl, () => purgeExpiredSnapshots())
    .catch((err) => console.error('[retention] snapshots sweep failed:', err.message));
  snapshotsTick();
  snapshotsTimer = setInterval(snapshotsTick, SNAPSHOTS_SWEEP_INTERVAL_MS);
  if (snapshotsTimer.unref) snapshotsTimer.unref();

  if (RETENTION_DAYS <= 0) {
    console.log('[retention] periodic purge disabled (set RETENTION_DAYS > 0); erasure crash-recovery & signals sweep active');
    return;
  }
  // Leader-gated (C4) so only one instance runs the daily purge.
  const tick = () => runIfLeader('retention', Math.ceil(DAY_MS * 1.1), () => purgeExpired()).catch(() => {});
  tick();
  timer = setInterval(tick, DAY_MS);
  if (timer.unref) timer.unref();
  console.log(`[retention] enabled — daily purge of resolved reports older than ${RETENTION_DAYS} days`);
}

function stopRetention() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (signalsTimer) {
    clearInterval(signalsTimer);
    signalsTimer = null;
  }
  if (snapshotsTimer) {
    clearInterval(snapshotsTimer);
    snapshotsTimer = null;
  }
}

module.exports = { startRetention, stopRetention, purgeExpired, purgeExpiredSignals, purgeExpiredSnapshots };
