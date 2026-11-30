'use strict';

const { getDb } = require('../db/mongo');
const { logger } = require('../lib/logger');
const { runIfLeader } = require('../lib/leaderLock');

// Store inferred statuses in memory if stream processing, or update a cache collection.
// We will store the latest inferred status in a module-level cache or just calculate it
// and write it to `danger_grid_cache` directly in heatmapEngine?
// The instructions separate Alg A (Inference) and Alg B (Heatmap).
// Let's have Inference Engine maintain the state and expose it to Heatmap Engine.

const stateCache = new Map(); // subscriber_token -> status object

/**
 * Priorities:
 * 1. Active Report (Highest): App SOS, 999 Call, or 1-Tap SMS Quick Reply.
 * 2. Proxy Report (Medium): Family member reporting via Layer 1.
 * 3. Passive Inference (Lowest): Telemetry-based TSP tracking and tower algorithms.
 */
async function computeStatuses() {
  try {
    const db = getDb();
    
    // 1. Get latest telemetry per subscriber
    // In Cosmos MongoDB, we can use an aggregation to get the latest ping per token,
    // or just fetch recent telemetry.
    const recentTelemetry = await db.collection('tsp_telemetry')
      .aggregate([
        { $sort: { timestamp: -1 } },
        { $group: {
            _id: '$subscriber_token',
            lat: { $first: '$lat' },
            lng: { $first: '$lng' },
            tower_id: { $first: '$tower_id' },
            timestamp: { $first: '$timestamp' }
          }
        }
      ]).toArray();

    // 2. Fetch active disasters
    const activeDisasters = await db.collection('disasters')
      .find({ active: true }).toArray();

    // 3. Fetch user reports to apply Overrides
    // We assume 1-Tap SMS are stored in 'reports' with user_id = subscriber_token
    // And standard App reports are also in 'reports'
    
    for (const t of recentTelemetry) {
      const token = t._id;
      let finalStatus = 'LIKELY_SAFE';

      // Check Overrides
      const userReports = await db.collection('reports')
        .find({ user_id: token })
        .sort({ created_at: -1 })
        .limit(1)
        .toArray();
        
      const proxyReports = await db.collection('reports')
        .find({ reported_for_user_id: token, reported_by: 'family' })
        .sort({ created_at: -1 })
        .limit(1)
        .toArray();

      let hasActive = false;
      
      if (userReports.length > 0) {
        const r = userReports[0];
        if (['need_help', 'injured', 'missing', 'verified_missing'].includes(r.status)) {
          finalStatus = 'CONFIRMED_DISTRESS';
        } else if (r.status === 'safe') {
          finalStatus = 'CONFIRMED_SAFE';
        }
        hasActive = true;
      } else if (proxyReports.length > 0) {
        finalStatus = 'ACTIVE_EMERGENCY';
        hasActive = true;
      }

      if (!hasActive) {
        // Passive Inference
        // Check if in disaster zone
        let inDisasterZone = false;
        for (const d of activeDisasters) {
          const R = 6371; // Earth radius in km
          const dLat = (t.lat - d.lat) * (Math.PI / 180);
          const dLng = (t.lng - d.lng) * (Math.PI / 180);
          const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
                    Math.cos(d.lat * (Math.PI / 180)) * Math.cos(t.lat * (Math.PI / 180)) *
                    Math.sin(dLng / 2) * Math.sin(dLng / 2);
          const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
          const dist = R * c;
          if (dist <= d.radius_km) {
            inDisasterZone = true;
            break;
          }
        }

        // Tower DOWN check (CRITICAL)
        const tower = await db.collection('tsp_towers').findOne({ tower_id: t.tower_id });
        const towerDown = tower && tower.status === 'DOWN';
        
        // Time since last ping
        const timeDiffMs = Date.now() - new Date(t.timestamp).getTime();
        const isUnresponsive = timeDiffMs > 1000 * 60 * 60; // 1 hour threshold for UNRESPONSIVE
        
        if (isUnresponsive) {
          if (towerDown) {
            finalStatus = 'UNRESPONSIVE'; // COMM_BLIND_ZONE
          } else if (inDisasterZone) {
            finalStatus = 'HIGH_RISK_MISSING';
          } else {
            finalStatus = 'UNRESPONSIVE';
          }
        } else {
          finalStatus = 'LIKELY_SAFE';
        }
      }

      stateCache.set(token, {
        status: finalStatus,
        lat: t.lat,
        lng: t.lng,
        updated_at: new Date()
      });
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

function getAllStates() {
  return Array.from(stateCache.values());
}

module.exports = {
  startEngine,
  stopEngine,
  computeStatuses,
  getAllStates
};