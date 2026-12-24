'use strict';

const express = require('express');
const { collection } = require('../db/mongo');
const { authGuard, authenticate, getGovToken, timingEqual } = require('../lib/authGuard');
const { rateLimit } = require('../lib/rateLimit');
const { logAudit } = require('../lib/audit');
const { mapId, unwrap } = require('../lib/mongoMap');
const {
  FrontlineSignalIngestSchema,
  CandidateConfirmSchema,
  CandidateDismissSchema,
} = require('../lib/zodSchemas');
const frontlineFusionEngine = require('../services/frontlineFusionEngine');
const triggerEngine = require('../services/triggerEngine');
const crisisClassifier = require('../services/crisisClassifier');

/**
 * Phase 2 — Frontline Signals & Trigger Candidates API (`/api/signals/*`).
 *
 * Security invariants (NFR-SEC-05):
 *   - Fail-closed rate limiting (`failClosed: true`).
 *   - `POST /ingest`:
 *       • `TIER_1_OFFICIAL` (`999_call`, `cfats_fire`), `TIER_2_INFRA`
 *         (`tsp_anomaly`, `traffic_ais`), and `social_sensor` require `GOV_TOKEN`.
 *       • Citizen Bearer token (`authenticate`) is permitted ONLY for
 *         `bystander_app` and hard-locks `source_type = 'bystander_app'` and
 *         `trust_tier = 'TIER_3_CROWD'` (mass-assignment spoofing -> 403).
 *       • Strict Zod schema rejects PII fields (`phone`, `personal_id`, `name`, etc.).
 *   - `GET /candidates`, `POST /candidates/:id/confirm`, `POST /candidates/:id/dismiss`
 *     all enforce `authGuard` (GOV_TOKEN) fail-closed and audit-log mutations.
 */
module.exports = function createSignalsRouter(io) {
  const router = express.Router();

  const signalsLimiter = rateLimit({
    prefix: 'signals-api',
    windowMs: 60 * 1000,
    max: Number(process.env.SIGNALS_RATE_LIMIT_PER_MIN) || 300,
    failClosed: true,
  });

  router.use(signalsLimiter);

  /**
   * Dual-tier ingress auth middleware:
   * - Valid GOV_TOKEN -> req.signalAuth = { kind: 'gov' }
   * - Valid citizen user token -> req.signalAuth = { kind: 'citizen', userId }
   * - Missing/invalid token -> 401
   */
  function signalIngestAuth(req, res, next) {
    const header = req.headers['authorization'] || '';
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    const token = match ? match[1].trim() : null;
    if (!token) return res.status(401).json({ error: 'Unauthorized' });

    if (timingEqual(token, getGovToken())) {
      req.signalAuth = { kind: 'gov', userId: null };
      return next();
    }

    return authenticate(req, res, () => {
      if (!req.auth || req.auth.kind !== 'user') {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      req.signalAuth = { kind: 'citizen', userId: req.auth.userId };
      return next();
    });
  }

  // POST /api/signals/ingest
  router.post('/ingest', signalIngestAuth, async (req, res) => {
    try {
      const parsed = FrontlineSignalIngestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
      }

      const isGov = req.signalAuth.kind === 'gov';
      if (!isGov && parsed.data.source_type !== 'bystander_app') {
        return res.status(403).json({
          error: 'Forbidden — only bystander_app signals are permitted for citizen tokens.',
        });
      }

      // Hard-lock source_type for citizen tokens so mass-assignment cannot escalate trust_tier
      const result = await frontlineFusionEngine.ingestSignal(parsed.data, {
        forceSourceType: isGov ? null : 'bystander_app',
      });

      if (result.deduplicated) {
        return res.status(200).json({ ok: true, deduplicated: true });
      }

      return res.status(201).json({ ok: true, data: result.signal });
    } catch (err) {
      console.error('[routes/signals POST /ingest] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/signals/candidates — list trigger candidates (gov-only)
  router.get('/candidates', authGuard, async (req, res) => {
    try {
      const statusParam = typeof req.query.status === 'string' ? req.query.status.trim() : 'PENDING_CONFIRM';
      const filter = statusParam === 'all' ? {} : { status: statusParam };
      const docs = await collection('trigger_candidates')
        .find(filter)
        .sort({ updated_at: -1 })
        .limit(100)
        .toArray();
      return res.json({ ok: true, data: docs.map(mapId) });
    } catch (err) {
      console.error('[routes/signals GET /candidates] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/signals/candidates/:id/confirm — atomic lock + activate disaster + immediate classify + audit
  router.post('/candidates/:id/confirm', authGuard, async (req, res) => {
    try {
      const parsed = CandidateConfirmSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
      }

      const nowMs = Date.now();
      // Atomic conditional state transition prevents double-click / concurrent-commander races.
      const lockRes = await collection('trigger_candidates').findOneAndUpdate(
        { _id: req.params.id, status: 'PENDING_CONFIRM' },
        { $set: { status: 'CONFIRMING', updated_at: nowMs } },
        { returnDocument: 'before' }
      );
      const candidate = unwrap(lockRes);
      if (!candidate) {
        const existing = await collection('trigger_candidates').findOne(
          { _id: req.params.id },
          { projection: { status: 1 } }
        );
        if (existing) {
          return res.status(409).json({
            error: `Trigger candidate already processed (status: ${existing.status}).`,
          });
        }
        return res.status(404).json({ error: 'Trigger candidate not found.' });
      }

      const disasterPayload = {
        type: parsed.data.type || candidate.suggested_type || 'emergency',
        severity: parsed.data.severity ?? 4,
        lat: candidate.lat,
        lng: candidate.lng,
        radius_km: parsed.data.radius_km || candidate.suggested_radius_km || 1.5,
        description: parsed.data.description || `Confirmed from frontline fusion (${(candidate.distinct_sources || []).join(' + ')})`,
      };

      let disaster;
      try {
        disaster = await triggerEngine.activateDisaster(disasterPayload, io);
      } catch (actErr) {
        // Roll back atomic lock so an operator can retry if activation failed transiently.
        await collection('trigger_candidates').updateOne(
          { _id: candidate._id, status: 'CONFIRMING' },
          { $set: { status: 'PENDING_CONFIRM', updated_at: Date.now() } }
        ).catch(() => {});
        throw actErr;
      }

      const updatedCandRes = await collection('trigger_candidates').findOneAndUpdate(
        { _id: candidate._id },
        {
          $set: {
            status: 'CONFIRMED',
            confirmed_at: nowMs,
            activated_disaster_id: disaster ? disaster.id : null,
            updated_at: nowMs,
          },
        },
        { returnDocument: 'after' }
      );
      const updatedCand = unwrap(updatedCandRes);

      if (disaster) {
        await collection('frontline_signals').updateMany(
          { attached_candidate_id: candidate._id },
          { $set: { attached_disaster_id: disaster.id } }
        );
        await crisisClassifier.classifyDisaster({ ...disaster, _id: disaster.id }, io, { nowMs }).catch(() => {});
      }

      await logAudit({
        action: 'trigger_candidate.confirm',
        entity: 'trigger_candidates',
        entityId: candidate._id,
        details: {
          disaster_id: disaster ? disaster.id : null,
          type: disasterPayload.type,
          radius_km: disasterPayload.radius_km,
        },
      });

      return res.json({
        ok: true,
        data: {
          candidate: mapId(updatedCand),
          disaster,
        },
      });
    } catch (err) {
      console.error('[routes/signals POST /candidates/:id/confirm] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/signals/candidates/:id/dismiss — dismiss with 5m cooldown + audit
  router.post('/candidates/:id/dismiss', authGuard, async (req, res) => {
    try {
      const parsed = CandidateDismissSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
      }

      const nowMs = Date.now();
      const result = await collection('trigger_candidates').findOneAndUpdate(
        { _id: req.params.id, status: 'PENDING_CONFIRM' },
        {
          $set: {
            status: 'DISMISSED',
            dismissed_at: nowMs,
            dismiss_reason: parsed.data.reason || null,
            updated_at: nowMs,
          },
        },
        { returnDocument: 'after' }
      );
      const doc = unwrap(result);
      if (!doc) {
        return res.status(404).json({ error: 'Pending trigger candidate not found.' });
      }

      await logAudit({
        action: 'trigger_candidate.dismiss',
        entity: 'trigger_candidates',
        entityId: req.params.id,
        details: { reason: parsed.data.reason || null },
      });

      return res.json({ ok: true, data: mapId(doc) });
    } catch (err) {
      console.error('[routes/signals POST /candidates/:id/dismiss] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
};
