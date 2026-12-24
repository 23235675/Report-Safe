'use strict';

const express = require('express');
const { getDb } = require('../db/mongo');
const { QuickReplySchema } = require('../lib/zodSchemas');
const { normalizeStatus } = require('../lib/reportStatus');
const { verifyQuickReplyToken } = require('../lib/cryptoHelper');
const { computeStatuses } = require('../services/tspInferenceEngine');
const { updateHeatmap } = require('../services/heatmapEngine');
const realtimeService = require('../services/realtimeService');

function createQuickReplyRouter() {
  const router = express.Router();

  router.post('/:token', async (req, res, next) => {
    try {
      const { token } = req.params;
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(token)) {
        return res.status(400).json({ error: 'Invalid quick-reply token' });
      }
      const result = QuickReplySchema.safeParse(req.body);
      if (!result.success) {
        return res.status(400).json({ error: 'Validation failed', details: result.error.errors });
      }
      const parsed = result.data;

      const verified = verifyQuickReplyToken(token);
      if (process.env.QUICK_REPLY_STRICT_HMAC === 'true' && !verified.valid) {
        return res.status(401).json({ error: 'Invalid or unsigned quick-reply token' });
      }
      const resolvedUserId = verified.valid ? verified.userId : token;

      const db = getDb();
      const now = Date.now();
      const reportId = `qr_${resolvedUserId}_${now}`;
      const mappedStatus = normalizeStatus(parsed.status, { fallback: 'need_help' });

      const userDoc = await db.collection('users').findOne(
        { _id: resolvedUserId },
        { projection: { name: 1, phone: 1 } }
      );
      const citizenName = userDoc?.name || `User ${resolvedUserId.substring(0, 8)}`;

      await db.collection('reports').insertOne({
        _id: reportId,
        id: reportId,
        name: citizenName,
        name_lower: citizenName.toLowerCase(),
        status: mappedStatus,
        lat: parsed.lat ?? null,
        lng: parsed.lng ?? null,
        phone: userDoc?.phone || null,
        medical_notes: parsed.additional_info || null,
        user_type: 'mobile',
        reported_by: 'self',
        user_id: resolvedUserId,
        quick_reply_verified: Boolean(verified.valid),
        created_at: now,
        updated_at: now,
        source: '1-tap-sms'
      });

      await computeStatuses().catch(() => {});
      await updateHeatmap().catch(() => {});
      const io = req.app?.get?.('io');
      if (io) await realtimeService.broadcastStats(io);

      res.json({ ok: true, data: { ack: 'Received', id: reportId, status: mappedStatus }, meta: {} });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = createQuickReplyRouter;