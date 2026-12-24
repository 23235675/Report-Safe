'use strict';

const express = require('express');
const { createHkGeoProxyService } = require('../services/hkGeoProxyService');

/**
 * Read-only Hong Kong Geographic Data Proxy Router (`/api/hk-geo`)
 * ---------------------------------------------------------------------------
 * Exposes cached, timeout-guarded, offline-safe Hong Kong public geo data:
 *   - GET /api/hk-geo/buildings?bbox=minLng,minLat,maxLng,maxLat
 *   - GET /api/hk-geo/shelters
 *
 * Contains ZERO citizen PII and never writes to MongoDB / Cosmos DB.
 */
function createHkGeoRouter(serviceOptions) {
  const router = express.Router();
  const proxyService = createHkGeoProxyService(serviceOptions);

  router.get('/buildings', async (req, res) => {
    const result = await proxyService.getBuildings(req.query.bbox);
    if (result.error) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    return res.json(result);
  });

  router.get('/shelters', async (_req, res) => {
    const result = await proxyService.getOfficialShelters();
    return res.json(result);
  });

  return router;
}

module.exports = createHkGeoRouter;
