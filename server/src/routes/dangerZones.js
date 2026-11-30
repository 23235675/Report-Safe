'use strict';

const express = require('express');
const { getDb } = require('../db/mongo');
const { HeatmapQuerySchema, ZoneClearanceSchema } = require('../lib/zodSchemas');
const { authGuard } = require('../lib/authGuard');

function createDangerZonesRouter() {
  const router = express.Router();

  router.post('/:tileId/clear', authGuard, async (req, res, next) => {
    try {
      const parsed = ZoneClearanceSchema.parse(req.body);
      const tileId = req.params.tileId;
      const db = getDb();

      await db.collection('danger_grid_cache').updateOne(
        { grid_id: tileId },
        {
          $set: {
            status: 'CLEARED',
            danger_score: 0,
            cleared_by: parsed.rescuerId || null,
            cleared_at: parsed.timestamp,
            clearance_notes: parsed.clearanceNotes || null
          }
        },
        { upsert: true }
      );

      const parts = tileId.split('_');
      if (parts.length === 3) {
        const cLat = parseFloat(parts[1]);
        const cLng = parseFloat(parts[2]);
        const LAT_DEG_PER_250M = 0.25 / 111.32;
        const LNG_DEG_PER_250M = 0.25 / (111.32 * Math.cos(22.3 * Math.PI / 180));

        const minLat = cLat - (LAT_DEG_PER_250M / 2);
        const maxLat = cLat + (LAT_DEG_PER_250M / 2);
        const minLng = cLng - (LNG_DEG_PER_250M / 2);
        const maxLng = cLng + (LNG_DEG_PER_250M / 2);

        await db.collection('reports').updateMany(
          {
            lat: { $gte: minLat, $lte: maxLat },
            lng: { $gte: minLng, $lte: maxLng },
            status: { $in: ['missing', 'potentially_missing', 'need_help', 'awaiting_response', 'UNRESPONSIVE', 'MISSING'] }
          },
          {
            $set: { status: 'rescued' }
          }
        );
      }

      await db.collection('audit_trails').insertOne({
        action: 'ZONE_CLEARED',
        rescuerId: parsed.rescuerId || 'system',
        tileId,
        timestamp: parsed.timestamp,
        notes: parsed.clearanceNotes || null
      });

      res.json({ ok: true, data: { status: 'CLEARED' } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/heatmap', async (req, res, next) => {
    try {
      const { minLat, maxLat, minLng, maxLng } = HeatmapQuerySchema.parse(req.query);
      
      const db = getDb();
      // Use Cosmos-compatible indexes (no $near, just standard bounds)
      const grids = await db.collection('danger_grid_cache').find({
        center_lat: { $gte: minLat, $lte: maxLat },
        center_lng: { $gte: minLng, $lte: maxLng },
        danger_score: { $gt: 0 }
      }).sort({ danger_score: -1 }).limit(1000).toArray(); // GEO_SCAN_CAP implied
      
      const data = grids.map(g => ({
        grid_id: g.grid_id,
        danger_score: g.danger_score,
        center_lat: g.center_lat,
        center_lng: g.center_lng
      }));
      
      res.json({ ok: true, data, meta: { count: data.length } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = createDangerZonesRouter;