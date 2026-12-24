'use strict';

const express = require('express');
const { getDb } = require('../db/mongo');
const { HeatmapQuerySchema, ZoneClearanceSchema } = require('../lib/zodSchemas');
const { LAT_DEG_PER_250M, LNG_DEG_PER_250M } = require('../lib/geo');
const { DISTRESS_STATUSES, LEGACY_CLEARANCE_ALIASES } = require('../lib/reportStatus');
const { authGuard } = require('../lib/authGuard');
const { logger } = require('../lib/logger');

function createDangerZonesRouter() {
  const router = express.Router();

  router.post('/:tileId/clear', authGuard, async (req, res, next) => {
    try {
      const result = ZoneClearanceSchema.safeParse(req.body);
      if (!result.success) {
        return res.status(400).json({ error: 'Invalid clearance payload', details: result.error.issues });
      }
      const parsed = result.data;
      const tileId = req.params.tileId;
      const db = getDb();
      const { updateHeatmap } = require('../services/heatmapEngine');

      const isFloorClearance = parsed.floor_from !== undefined && parsed.floor_to !== undefined;
      const gridStatus = isFloorClearance ? 'PARTIALLY_CLEARED' : 'CLEARED';
      const clearedAtMs = parsed.timestamp ? new Date(parsed.timestamp).getTime() : Date.now();
      const clearedAtIso = parsed.timestamp || new Date(clearedAtMs).toISOString();

      const updateDoc = {
        status: gridStatus,
        cleared_by: parsed.rescuerId || null,
        cleared_at: clearedAtIso,
        clearance_notes: parsed.clearanceNotes || null,
        reactivated: false,
      };

      if (!isFloorClearance) {
        updateDoc.danger_score = 0;
        updateDoc.reactivated_floors = [];
      } else {
        const floorFrom = Math.min(parsed.floor_from, parsed.floor_to);
        const floorTo = Math.max(parsed.floor_from, parsed.floor_to);
        const existingTile = await db.collection('danger_grid_cache').findOne(
          { grid_id: tileId },
          { projection: { cleared_ranges: 1, reactivated_floors: 1 } }
        );
        const prevRanges = Array.isArray(existingTile?.cleared_ranges) ? existingTile.cleared_ranges : [];
        const prevReFloors = Array.isArray(existingTile?.reactivated_floors) ? existingTile.reactivated_floors : [];
        updateDoc.cleared_ranges = [
          ...prevRanges,
          { floor_from: floorFrom, floor_to: floorTo, cleared_at: clearedAtMs },
        ];
        updateDoc.reactivated_floors = prevReFloors.filter((f) => f < floorFrom || f > floorTo);
      }

      await db.collection('danger_grid_cache').updateOne(
        { grid_id: tileId },
        { $set: updateDoc },
        { upsert: true }
      );

      const parts = tileId.split('_');
      if (parts.length === 3) {
        const cLat = parseFloat(parts[1]);
        const cLng = parseFloat(parts[2]);

        const minLat = cLat - (LAT_DEG_PER_250M / 2);
        const maxLat = cLat + (LAT_DEG_PER_250M / 2);
        const minLng = cLng - (LNG_DEG_PER_250M / 2);
        const maxLng = cLng + (LNG_DEG_PER_250M / 2);

        let reportFilter = {
          lat: { $gte: minLat, $lte: maxLat },
          lng: { $gte: minLng, $lte: maxLng },
          status: { $in: [...DISTRESS_STATUSES, ...LEGACY_CLEARANCE_ALIASES] }
        };

        if (isFloorClearance) {
          const floorFrom = Math.min(parsed.floor_from, parsed.floor_to);
          const floorTo = Math.max(parsed.floor_from, parsed.floor_to);
          reportFilter.floor_num = { $gte: floorFrom, $lte: floorTo };
        }

        await db.collection('reports').updateMany(
          reportFilter,
          { $set: { status: 'rescued' } }
        );
      }

      await db.collection('audit_logs').insertOne({
        action: 'ZONE_CLEARED',
        rescuerId: parsed.rescuerId || 'system',
        tileId,
        timestamp: parsed.timestamp || new Date().toISOString(),
        notes: parsed.clearanceNotes || null,
        floor_from: parsed.floor_from,
        floor_to: parsed.floor_to
      });
      
      if (isFloorClearance) {
        await updateHeatmap().catch((err) => logger.error('heatmap_update_after_clear_failed', { err: err.message }));
      }

      res.json({ ok: true, data: { tileId, status: gridStatus }, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/heatmap', async (req, res, next) => {
    try {
      const result = HeatmapQuerySchema.safeParse(req.query);
      if (!result.success) {
        return res.status(400).json({ error: 'Invalid heatmap query parameters', details: result.error.issues });
      }
      const { minLat, maxLat, minLng, maxLng, include_cleared } = result.data;
      
      const db = getDb();
      // Use Cosmos-compatible indexes (no $near, just standard bounds)
      const query = {
        center_lat: { $gte: minLat, $lte: maxLat },
        center_lng: { $gte: minLng, $lte: maxLng },
        ...(include_cleared
          ? { $or: [{ danger_score: { $gt: 0 } }, { status: { $in: ['CLEARED', 'PARTIALLY_CLEARED'] } }] }
          : { danger_score: { $gt: 0 } }),
      };
      const grids = await db.collection('danger_grid_cache').find(query).sort({ danger_score: -1 }).limit(1000).toArray(); // GEO_SCAN_CAP implied
      
      const data = grids.map(g => ({
        grid_id: g.grid_id,
        danger_score: g.danger_score,
        center_lat: g.center_lat,
        center_lng: g.center_lng,
        weighted_lat: g.weighted_lat ?? g.center_lat,
        weighted_lng: g.weighted_lng ?? g.center_lng,
        bounds: g.bounds || null,
        status: g.status || 'ACTIVE',
        counts: g.counts || null,
        floor_summary: Array.isArray(g.floor_summary) ? g.floor_summary : [],
        source_counts: g.source_counts || { app: 0, sms: 0, mesh: 0, family: 0, tsp: 0 },
        cleared_ranges: Array.isArray(g.cleared_ranges) ? g.cleared_ranges : [],
        reactivated: Boolean(g.reactivated),
        reactivated_floors: Array.isArray(g.reactivated_floors) ? g.reactivated_floors : [],
      }));
      
      res.json({ ok: true, data, meta: { count: data.length } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = createDangerZonesRouter;