'use strict';

const { getDb } = require('../db/mongo');
const { logger } = require('../lib/logger');
const { runIfLeader } = require('../lib/leaderLock');
const { DISTRESS_STATUSES, SAFE_OVERRIDE_STATUSES, normalizeStatus } = require('../lib/reportStatus');

/**
 * Mass-outage heuristic: if >= 70% of at least 5 devices on an UP tower go silent
 * (> 1 hour) simultaneously, assume an unreported area network outage instead of
 * flagging every single subscriber as HIGH_RISK_MISSING.
 */
const SILENT_THRESHOLD_MS = 1000 * 60 * 60; // 1 hour
const LONG_SILENT_THRESHOLD_MS = 2 * SILENT_THRESHOLD_MS; // 2 hours
const PROXY_STALENESS_TTL_MS = Number(process.env.PROXY_STALENESS_TTL_MS) || 6 * 60 * 60 * 1000; // 6 hours (GAP-07)
const MASS_OUTAGE_MIN_DEVICES = 5;
const MASS_OUTAGE_SILENT_RATIO = 0.7;

function haversineKm(aLat, aLng, bLat, bLng) {
  const R = 6371;
  const dLat = (bLat - aLat) * (Math.PI / 180);
  const dLng = (bLng - aLng) * (Math.PI / 180);
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(aLat * (Math.PI / 180)) * Math.cos(bLat * (Math.PI / 180)) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

/**
 * Priorities:
 * 1. Active Report (Highest): App SOS, 999 Call, or 1-Tap SMS Quick Reply.
 * 2. Proxy Report (Medium): Family member reporting via Layer 1.
 * 3. Passive Inference (Lowest): Telemetry-based TSP tracking and tower algorithms.
 */
async function computeStatuses() {
  try {
    const db = getDb();
    const nowMs = Date.now();

    // 1. Get latest telemetry per subscriber
    const recentTelemetry = await db.collection('tsp_telemetry')
      .aggregate([
        { $sort: { timestamp: -1 } },
        {
          $group: {
            _id: '$subscriber_token',
            lat: { $first: '$lat' },
            lng: { $first: '$lng' },
            tower_id: { $first: '$tower_id' },
            timestamp: { $first: '$timestamp' },
          },
        },
      ]).toArray();

    // Precompute per-tower silence stats for Mass-Outage Heuristic
    const towerStats = new Map();
    for (const t of recentTelemetry) {
      if (!t.tower_id) continue;
      const diffMs = Math.max(0, nowMs - new Date(t.timestamp).getTime());
      const entry = towerStats.get(t.tower_id) || { total: 0, silent: 0 };
      entry.total += 1;
      if (diffMs > SILENT_THRESHOLD_MS) entry.silent += 1;
      towerStats.set(t.tower_id, entry);
    }

    // 2. Fetch active disasters, all towers, and batch-load direct + proxy reports once (GAP-14: eliminates N+1)
    const tokens = recentTelemetry.map((t) => t._id).filter(Boolean);
    const [activeDisasters, allTowers, allDirectReports, allProxyReports] = await Promise.all([
      db.collection('disasters').find({ active: true }).toArray(),
      db.collection('tsp_towers').find({}).toArray(),
      tokens.length
        ? db.collection('reports').find({ user_id: { $in: tokens } }).project({ user_id: 1, status: 1, created_at: 1, updated_at: 1 }).toArray()
        : [],
      tokens.length
        ? db.collection('reports').find({ reported_for_user_id: { $in: tokens }, reported_by: 'family' }).project({ reported_for_user_id: 1, status: 1, created_at: 1, updated_at: 1 }).toArray()
        : [],
    ]);
    const towerMap = new Map(allTowers.map((tw) => [tw.tower_id, tw]));

    const latestDirectByToken = new Map();
    for (const r of allDirectReports) {
      const ts = Number(r.created_at ?? r.updated_at ?? 0);
      const prev = latestDirectByToken.get(r.user_id);
      if (!prev || ts >= Number(prev.created_at ?? prev.updated_at ?? 0)) {
        latestDirectByToken.set(r.user_id, r);
      }
    }
    const latestProxyByToken = new Map();
    for (const r of allProxyReports) {
      const ts = Number(r.created_at ?? r.updated_at ?? 0);
      const prev = latestProxyByToken.get(r.reported_for_user_id);
      if (!prev || ts >= Number(prev.created_at ?? prev.updated_at ?? 0)) {
        latestProxyByToken.set(r.reported_for_user_id, r);
      }
    }

    // 3. Evaluate each subscriber with explainable risk + confidence scores
    for (const t of recentTelemetry) {
      const token = t._id;
      const timeDiffMs = Math.max(0, nowMs - new Date(t.timestamp).getTime());
      const silentMinutes = Math.round(timeDiffMs / 60000);
      const isSilentOver1h = timeDiffMs > SILENT_THRESHOLD_MS;

      const tower = towerMap.get(t.tower_id);
      const towerDown = Boolean(tower && tower.status === 'DOWN');
      const towerStatus = towerDown ? 'DOWN' : 'UP';
      const ts = towerStats.get(t.tower_id) || { total: 1, silent: isSilentOver1h ? 1 : 0 };
      const areaOutageSuspected = !towerDown &&
        ts.total >= MASS_OUTAGE_MIN_DEVICES &&
        (ts.silent / ts.total) >= MASS_OUTAGE_SILENT_RATIO;

      let inDisasterZone = false;
      for (const d of activeDisasters) {
        if (typeof d.lat !== 'number' || typeof d.lng !== 'number') continue;
        if (haversineKm(d.lat, d.lng, t.lat, t.lng) <= (d.radius_km || 0)) {
          inDisasterZone = true;
          break;
        }
      }

      // Batched direct & proxy report lookups (with GAP-07 staleness TTL on proxy reports)
      const directReport = latestDirectByToken.get(token) || null;
      const rawProxy = latestProxyByToken.get(token) || null;
      const proxyTs = rawProxy ? Number(rawProxy.created_at ?? rawProxy.updated_at ?? 0) : 0;
      const proxyFresh = rawProxy && (nowMs - proxyTs <= PROXY_STALENESS_TTL_MS);

      const userReports = directReport ? [directReport] : [];
      const proxyReports = proxyFresh ? [rawProxy] : [];

      let finalStatus = 'LIKELY_SAFE';
      let riskScore = 15;
      let confidenceScore = 85;
      let reason = 'RECENT_SIGNAL';
      let breakdown = [];

      if (userReports.length > 0) {
        const r = userReports[0];
        const canonicalStatus = normalizeStatus(r.status);
        if (DISTRESS_STATUSES.includes(canonicalStatus)) {
          finalStatus = 'CONFIRMED_DISTRESS';
          riskScore = 100;
          confidenceScore = 100;
          reason = 'DIRECT_SOS_OVERRIDE';
          breakdown = [
            { factor: 'Priority 1: Direct Citizen Report', delta: '100%', note: `Citizen directly reported "${r.status}" (overrides telecom guess)` },
          ];
        } else if (SAFE_OVERRIDE_STATUSES.includes(canonicalStatus)) {
          finalStatus = 'CONFIRMED_SAFE';
          riskScore = 0;
          confidenceScore = 100;
          reason = 'DIRECT_SAFE_OVERRIDE';
          breakdown = [
            { factor: 'Priority 1: Direct Citizen Report', delta: '0%', note: `Citizen directly confirmed "${r.status}" (overrides telecom guess)` },
          ];
        } else if (canonicalStatus === 'deceased') {
          finalStatus = 'CONFIRMED_DECEASED';
          riskScore = 0;
          confidenceScore = 100;
          reason = 'DIRECT_DECEASED_OVERRIDE';
          breakdown = [
            { factor: 'Priority 1: Terminal Status', delta: '0%', note: 'Status confirmed "deceased" (terminal resolved state; overrides telecom guess)' },
          ];
        } else {
          finalStatus = 'LIKELY_SAFE';
          riskScore = 20;
          confidenceScore = 70;
          reason = 'ACTIVE_REPORT_OTHER';
          breakdown = [
            { factor: 'Priority 1: Citizen Report', delta: '20%', note: `Latest status is "${r.status}"` },
          ];
        }
      } else if (proxyReports.length > 0) {
        finalStatus = 'ACTIVE_EMERGENCY';
        riskScore = 80;
        confidenceScore = 80;
        reason = 'FAMILY_PROXY_REPORT';
        breakdown = [
          { factor: 'Priority 2: Family Proxy Report', delta: '+80%', note: 'Reported by family member — awaiting direct citizen confirmation' },
        ];
      } else if (!inDisasterZone) {
        finalStatus = 'LIKELY_SAFE';
        riskScore = 15;
        confidenceScore = 85;
        reason = 'GPS_OUT_OF_ZONE';
        breakdown = [
          { factor: 'GPS Location Check', delta: '15%', note: 'Last GPS shows citizen is outside all active disaster zones' },
        ];
      } else if (!isSilentOver1h) {
        finalStatus = 'LIKELY_SAFE';
        riskScore = 20;
        confidenceScore = 75;
        reason = 'RECENT_SIGNAL';
        breakdown = [
          { factor: 'Disaster Zone', delta: '+40%', note: 'Last GPS inside active disaster zone' },
          { factor: 'Recent Ping (< 1h)', delta: '-20%', note: `Last telecom signal ${silentMinutes} min ago — phone active` },
        ];
      } else {
        const durationDelta = timeDiffMs > LONG_SILENT_THRESHOLD_MS ? 45 : 30;
        const durationNote = timeDiffMs > LONG_SILENT_THRESHOLD_MS
          ? `Silent for ${silentMinutes} min (> 2h)`
          : `Silent for ${silentMinutes} min (1–2h)`;

        if (towerDown) {
          finalStatus = 'UNRESPONSIVE';
          riskScore = 25;
          confidenceScore = 35;
          reason = 'TOWER_DOWN_BLIND_ZONE';
          breakdown = [
            { factor: 'Disaster Zone', delta: '+40%', note: 'Last GPS inside active disaster zone' },
            { factor: 'Silent Duration', delta: `+${durationDelta}%`, note: durationNote },
            { factor: 'Tower DOWN (Blind-Zone Cap)', delta: 'CAP 25%', note: `Tower ${t.tower_id} is DOWN — silence caused by broken network` },
          ];
        } else if (areaOutageSuspected) {
          finalStatus = 'UNRESPONSIVE';
          riskScore = 25;
          confidenceScore = 40;
          reason = 'AREA_OUTAGE_SUSPECTED';
          breakdown = [
            { factor: 'Disaster Zone', delta: '+40%', note: 'Last GPS inside active disaster zone' },
            { factor: 'Silent Duration', delta: `+${durationDelta}%`, note: durationNote },
            { factor: 'Mass Outage Detected', delta: 'CAP 25%', note: `${ts.silent}/${ts.total} phones offline on ${t.tower_id} (>=70%) — area outage suspected` },
          ];
        } else {
          finalStatus = 'HIGH_RISK_MISSING';
          riskScore = Math.min(100, 40 + durationDelta + 15);
          confidenceScore = riskScore;
          reason = 'TOWER_UP_SILENT_IN_ZONE';
          breakdown = [
            { factor: 'Disaster Zone', delta: '+40%', note: 'Last GPS inside active disaster zone' },
            { factor: 'Silent Duration', delta: `+${durationDelta}%`, note: durationNote },
            { factor: 'Tower UP (Isolated Silence)', delta: '+15%', note: `Tower ${t.tower_id || 'unknown'} is UP — only this phone went silent` },
          ];
        }
      }

      await db.collection('tsp_inferred_states').updateOne(
        { subscriber_token: token },
        {
          $set: {
            status: finalStatus,
            lat: t.lat,
            lng: t.lng,
            tower_id: t.tower_id || null,
            tower_status: towerStatus,
            in_disaster_zone: inDisasterZone,
            area_outage_suspected: areaOutageSuspected,
            silent_minutes: silentMinutes,
            risk_score: riskScore,
            confidence_score: confidenceScore,
            reason,
            breakdown,
            updated_at: new Date(),
          },
        },
        { upsert: true }
      );
    }
  } catch (err) {
    logger.error('tsp_inference_error', { error: err.message });
  }
}

let timer = null;
function startEngine() {
  timer = setInterval(() => {
    runIfLeader('tsp-inference', 10000, computeStatuses).catch(() => {});
  }, 10000);
}

function stopEngine() {
  if (timer) clearInterval(timer);
}

async function getAllStates() {
  const db = getDb();
  return db.collection('tsp_inferred_states').find({}).toArray();
}

module.exports = {
  startEngine,
  stopEngine,
  computeStatuses,
  getAllStates,
};
