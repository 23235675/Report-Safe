'use strict';

const express = require('express');
const { getDb } = require('../db/mongo');
const { QuickReplySchema } = require('../lib/zodSchemas');

function createQuickReplyRouter() {
  const router = express.Router();

  router.post('/:token', async (req, res, next) => {
    try {
      const { token } = req.params;
      const parsed = QuickReplySchema.parse(req.body);
      
      const db = getDb();
      
      const reportId = `qr_${token}_${Date.now()}`;
      
      await db.collection('reports').insertOne({
        id: reportId,
        name: `User ${token.substring(0, 8)}`,
        status: parsed.status === 'SAFE' ? 'safe' : 'need_help',
        lat: parsed.lat || null,
        lng: parsed.lng || null,
        medical_notes: parsed.additional_info || null,
        user_type: 'mobile',
        user_id: token,
        created_at: Date.now(),
        source: '1-tap-sms'
      });
      
      res.json({ ok: true, data: { ack: "Received" }, meta: {} });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = createQuickReplyRouter;