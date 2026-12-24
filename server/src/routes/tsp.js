'use strict';

const express = require('express');
const crypto = require('crypto');
const { getDb } = require('../db/mongo');
const { TspTelemetrySchema, TspTowerSchema } = require('../lib/zodSchemas');

function requireTspKey(req, res, next) {
  const configured = process.env.TSP_API_KEY;
  if (!configured) return next(); // graceful local dev/test no-op when unset
  const headerKey = req.headers['x-tsp-api-key'];
  const auth = req.headers.authorization;
  const bearer = auth && auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
  const provided = String(headerKey || bearer || '');
  const expected = String(configured);
  if (provided.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized — invalid TSP API key.' });
}

function createTspRouter() {
  const router = express.Router();
  router.use(requireTspKey);

  router.post('/telemetry', async (req, res, next) => {
    try {
      const result = TspTelemetrySchema.safeParse(req.body);
      if (!result.success) {
        return res.status(400).json({ error: 'Validation failed', details: result.error.errors });
      }
      const parsed = result.data;
      const records = parsed.records.map(r => ({
        ...r,
        timestamp: new Date(r.timestamp)
      }));

      const db = getDb();
      if (records.length > 0) {
        await db.collection('tsp_telemetry').insertMany(records);
      }

      res.json({ ok: true, data: { ingested: records.length }, meta: {} });
    } catch (err) {
      next(err);
    }
  });

  router.post('/towers', async (req, res, next) => {
    try {
      const result = TspTowerSchema.safeParse(req.body);
      if (!result.success) {
        return res.status(400).json({ error: 'Validation failed', details: result.error.errors });
      }
      const parsed = result.data;

      const db = getDb();
      await db.collection('tsp_towers').updateOne(
        { tower_id: parsed.tower_id },
        {
          $set: {
            status: parsed.status,
            last_updated: new Date(parsed.timestamp),
          }
        },
        { upsert: true }
      );

      res.json({ ok: true, data: { updated: true }, meta: {} });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = createTspRouter;