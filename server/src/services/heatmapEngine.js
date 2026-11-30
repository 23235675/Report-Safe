'use strict';

const { getDb } = require('../db/mongo');
const { logger } = require('../lib/logger');
const { runIfLeader } = require('../lib/leaderLock');
const { getAllStates } = require('./tspInferenceEngine');

// 250m grid size in degrees (approximate for HK / generic)
const LAT_DEG_PER_250M = 0.25 / 111.32; 
// Longitude adjustment for HK (approx 22.3 deg lat): cos(22.3) ≈ 0.925
const LNG_DEG_PER_250M = 0.25 / (111.32 * Math.cos(22.3 * Math.PI / 180));

// Weights
const W_DISTRESS = 10;
const W_MISSING = 5;
const W_PROXY = 8;
const W_SAFE = 2;

async function updateHeatmap() {
  try {
    const states = getAllStates();
    const gridData = new Map();

    for (const s of states) {
      const { status, lat, lng } = s;
      const gridLat = Math.floor(lat / LAT_DEG_PER_250M) * LAT_DEG_PER_250M + (LAT_DEG_PER_250M / 2);
      const gridLng = Math.floor(lng / LNG_DEG_PER_250M) * LNG_DEG_PER_250M + (LNG_DEG_PER_250M / 2);
      
      // format to 4 decimal places to avoid float drift issues
      const cLat = Number(gridLat.toFixed(5));
      const cLng = Number(gridLng.toFixed(5));
      const gridId = `grid_${cLat}_${cLng}`;
      
      if (!gridData.has(gridId)) {
        gridData.set(gridId, { C_distress: 0, C_missing: 0, C_proxy: 0, C_safe: 0, center_lat: cLat, center_lng: cLng });
      }
      
      const counts = gridData.get(gridId);
      if (status === 'CONFIRMED_DISTRESS') counts.C_distress++;
      if (status === 'HIGH_RISK_MISSING') counts.C_missing++;
      if (status === 'ACTIVE_EMERGENCY') counts.C_proxy++;
      if (status === 'CONFIRMED_SAFE') counts.C_safe++;
    }

    const db = getDb();
    
    // We update danger_grid_cache
    for (const [gridId, data] of gridData.entries()) {
      let danger_score = (W_DISTRESS * data.C_distress) +
                         (W_MISSING * data.C_missing) +
                         (W_PROXY * data.C_proxy) -
                         (W_SAFE * data.C_safe);
                         
      if (danger_score < 0) danger_score = 0;
      
      await db.collection('danger_grid_cache').updateOne(
        { grid_id: gridId },
        {
          $set: {
            danger_score,
            center_lat: data.center_lat,
            center_lng: data.center_lng,
            last_updated: new Date()
          }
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
  updateHeatmap
};