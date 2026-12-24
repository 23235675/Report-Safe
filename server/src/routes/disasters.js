'use strict';

const express = require('express');
const {
  ManualDisasterSchema,
  ClassificationOverrideSchema,
  RosterQuerySchema,
  ForecastQuerySchema,
} = require('../lib/zodSchemas');
const { authGuard } = require('../lib/authGuard');
const { rateLimit } = require('../lib/rateLimit');
const { logAudit }  = require('../lib/audit');
const { collection } = require('../db/mongo');
const triggerEngine = require('../services/triggerEngine');
const crisisClassifier = require('../services/crisisClassifier');
const situationalSummaryService = require('../services/situationalSummaryService');
const spatiotemporalPredictor = require('../services/spatiotemporalPredictor');
const realtimeService = require('../services/realtimeService');
const { mapId, unwrap } = require('../lib/mongoMap');

module.exports = function createDisastersRouter(io) {
  const router = express.Router();

  // Fail-closed rate limit for privileged PDPO roster drill-down (NFR-SEC-06).
  const rosterLimiter = rateLimit({
    prefix: 'gov-roster',
    windowMs: 60 * 1000,
    max: Number(process.env.ROSTER_RATE_LIMIT_PER_MIN) || 120,
    failClosed: true,
    message: 'Roster drill-down rate limit reached — please retry shortly.',
  });

  // Public rate limit for cached +15m preemptive evacuation advisories (FR-9.2 / NFR-SEC-07).
  const publicAdvisoriesLimiter = rateLimit({
    prefix: 'public-advisories',
    windowMs: 60 * 1000,
    max: Number(process.env.PUBLIC_ADVISORIES_RATE_LIMIT_PER_MIN) || 120,
    message: 'Too many advisory requests — please retry shortly.',
  });

  // GET /api/disasters — all currently active disasters (strictly sanitized public view).
  router.get('/', async (req, res) => {
    try {
      const docs = await collection('disasters')
        .find({ active: true })
        .sort({ started_at: -1 })
        .toArray();
      return res.json({
        ok: true,
        data: docs.map((d) => realtimeService.sanitizeDisasterForPublic(mapId(d))),
      });
    } catch (err) {
      console.error('[routes/disasters GET /] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/disasters/public-advisories — MUST stay registered before all /:id routes (FR-9.2).
  router.get('/public-advisories', publicAdvisoriesLimiter, async (req, res) => {
    try {
      const advisories = await spatiotemporalPredictor.getPublicAdvisories();
      return res.json({ ok: true, data: advisories });
    } catch (err) {
      console.error('[routes/disasters GET /public-advisories] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/disasters/trigger — manual webhook (privileged).
  router.post('/trigger', authGuard, async (req, res) => {
    try {
      const parsed = ManualDisasterSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: 'Validation failed', details: parsed.error.errors });
      }

      const disaster = await triggerEngine.triggerManual(parsed.data, io);
      if (!disaster) {
        return res.status(200).json({
          ok: true,
          disaster: null,
          message: 'Suppressed — an active disaster already covers this area.',
        });
      }
      // Classify immediately (CASE_1 safe default) and notify 'gov' room so
      // CrisisQuadrantPanel never waits 30s or stays stuck in empty state.
      await crisisClassifier.classifyDisaster({ ...disaster, _id: disaster.id }, io).catch(() => {});
      logAudit({ action: 'disaster.trigger', entity: 'disasters', entityId: disaster.id, details: parsed.data });
      return res.status(201).json({ ok: true, data: disaster });
    } catch (err) {
      console.error('[routes/disasters POST /trigger] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/disasters/:id/deactivate — end an active disaster (B20, gov-only).
  // The only lifecycle endpoint outside the admin panel; sets active=false +
  // ended_at, broadcasts the deactivation, and audit-logs the action. Once
  // inactive, the partial-unique (type,active) index frees the type to be
  // re-triggered (M4).
  router.post('/:id/deactivate', authGuard, async (req, res) => {
    try {
      const result = await collection('disasters').findOneAndUpdate(
        { _id: req.params.id, active: true },
        { $set: { active: false, ended_at: Date.now() } },
        { returnDocument: 'after' }
      );
      const doc = unwrap(result);
      if (!doc) return res.status(404).json({ error: 'No active disaster with that id.' });

      spatiotemporalPredictor.invalidatePublicAdvisoriesCache();
      realtimeService.broadcastDisasterDeactivated(io, req.params.id);
      logAudit({ action: 'disaster.deactivate', entity: 'disasters', entityId: req.params.id });
      return res.json({ ok: true, data: mapId(doc) });
    } catch (err) {
      console.error('[routes/disasters POST /:id/deactivate] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/disasters/:id/classification — current 2x2 quadrant, drift & history (gov-only).
  router.get('/:id/classification', authGuard, async (req, res) => {
    try {
      const disaster = await collection('disasters').findOne({ _id: req.params.id });
      if (!disaster) return res.status(404).json({ error: 'Disaster not found.' });

      if (!disaster.classification) {
        await crisisClassifier.classifyDisaster(disaster, io);
      }
      const fresh = await collection('disasters').findOne(
        { _id: req.params.id },
        { projection: { classification: 1, quadrant_history: 1 } }
      );
      return res.json({
        ok: true,
        data: {
          disaster_id: req.params.id,
          classification: fresh?.classification || null,
          quadrant_history: Array.isArray(fresh?.quadrant_history) ? fresh.quadrant_history : [],
        },
      });
    } catch (err) {
      console.error('[routes/disasters GET /:id/classification] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // PATCH /api/disasters/:id/classification — independent Axis A/B override or clear (gov-only).
  router.patch('/:id/classification', authGuard, async (req, res) => {
    try {
      const parsed = ClassificationOverrideSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
      }
      const updated = await crisisClassifier.applyManualOverride(req.params.id, parsed.data, io);
      if (!updated) return res.status(404).json({ error: 'Disaster not found.' });

      logAudit({
        action: parsed.data.clear_all ? 'disaster.classification.clear_override' : 'disaster.classification.override',
        entity: 'disasters',
        entityId: req.params.id,
        details: parsed.data,
      });
      return res.json({ ok: true, data: updated });
    } catch (err) {
      console.error('[routes/disasters PATCH /:id/classification] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── Phase 3A: Situational Intelligence, Timeline & Spatiotemporal Forecast ──

  // GET /api/disasters/:id/situational — Present deduplicated headcounts + 250m Area Breakdown (gov-only).
  router.get('/:id/situational', authGuard, async (req, res) => {
    try {
      const disaster = await collection('disasters').findOne({ _id: req.params.id });
      if (!disaster) return res.status(404).json({ error: 'Disaster not found.' });

      const summary = await situationalSummaryService.getSituationalSummary(disaster);
      const { _actors, ...publicSummary } = summary;
      return res.json({ ok: true, data: publicSummary });
    } catch (err) {
      console.error('[routes/disasters GET /:id/situational] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/disasters/:id/roster — Grid-to-Person P1–P4 drill-down roster (gov-only, fail-closed, PDPO audited).
  router.get('/:id/roster', authGuard, rosterLimiter, async (req, res) => {
    try {
      const parsed = RosterQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
      }
      const disaster = await collection('disasters').findOne({ _id: req.params.id });
      if (!disaster) return res.status(404).json({ error: 'Disaster not found.' });

      const { rows, total } = await situationalSummaryService.getDisasterRoster(disaster, parsed.data);

      // PDPO accountability (FR-8.2 / NFR-SEC-06): log scope + count ONLY, zero citizen PII.
      logAudit({
        action: 'disaster.roster_drilldown',
        entity: 'disasters',
        entityId: req.params.id,
        details: {
          grid_id: parsed.data.grid_id || null,
          bucket: parsed.data.bucket,
          status: parsed.data.status || null,
          limit: parsed.data.limit,
          offset: parsed.data.offset,
          returned_count: rows.length,
        },
      });

      return res.json({
        ok: true,
        data: rows,
        meta: { total, limit: parsed.data.limit, offset: parsed.data.offset },
      });
    } catch (err) {
      console.error('[routes/disasters GET /:id/roster] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/disasters/:id/snapshots — Chronological timeline snapshots (newest <= 60) + dynamics telemetry (gov-only).
  router.get('/:id/snapshots', authGuard, async (req, res) => {
    try {
      const disaster = await collection('disasters').findOne({ _id: req.params.id });
      if (!disaster) return res.status(404).json({ error: 'Disaster not found.' });

      const snapshots = await spatiotemporalPredictor.getDisasterSnapshots(req.params.id);
      const timelineMetrics = spatiotemporalPredictor.evaluateTimelineMetrics(snapshots);

      return res.json({
        ok: true,
        data: {
          disaster_id: req.params.id,
          snapshots,
          timeline_metrics: timelineMetrics,
        },
        meta: { count: snapshots.length },
      });
    } catch (err) {
      console.error('[routes/disasters GET /:id/snapshots] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/disasters/:id/forecast?horizons=15,30 — Deterministic +15m/+30m spatiotemporal forecast (gov-only).
  router.get('/:id/forecast', authGuard, async (req, res) => {
    try {
      const parsed = ForecastQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
      }
      const disaster = await collection('disasters').findOne({ _id: req.params.id });
      if (!disaster) return res.status(404).json({ error: 'Disaster not found.' });

      const forecast = await spatiotemporalPredictor.getDisasterForecast(disaster, parsed.data.horizons);
      return res.json({ ok: true, data: forecast });
    } catch (err) {
      console.error('[routes/disasters GET /:id/forecast] failed:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
};
