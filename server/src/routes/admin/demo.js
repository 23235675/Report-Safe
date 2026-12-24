'use strict';

const express = require('express');
const crypto = require('crypto');
const { getDb } = require('../../db/mongo');
const { updateHeatmap } = require('../../services/heatmapEngine');
const { computeStatuses } = require('../../services/tspInferenceEngine');
const triggerEngine = require('../../services/triggerEngine');
const incidentEngine = require('../../services/incidentEngine');
const realtimeService = require('../../services/realtimeService');
const reportStore = require('../../services/reportStore');
const crisisClassifier = require('../../services/crisisClassifier');
const frontlineFusionEngine = require('../../services/frontlineFusionEngine');
const spatiotemporalPredictor = require('../../services/spatiotemporalPredictor');
const { getGridCell, gridCellFromIndices } = require('../../lib/geo');
const { parseFloorNum } = require('../../lib/zodSchemas');
const { generateTokenPair } = require('../../lib/authGuard');
const { mapId, unwrap } = require('../../lib/mongoMap');
const { EMERGENCY_COLLECTIONS, replaceEmergencyData } = require('../../services/hkScenarioBuilder');

const CFR_PRESETS = Object.freeze({
  hsbc: {
    lat: 22.2804,
    lng: 114.1598,
    address: 'Statue Square South outside HSBC Main Building, Central',
    notes: 'Demo CFR: Smoke inhalation cardiac arrest outside HSBC Main Building',
  },
  stanley: {
    lat: 22.2192,
    lng: 114.2102,
    address: 'Stanley Plaza Waterfront, 23 Carmel Rd, Stanley',
    notes: 'Demo CFR: Coastal surge evacuation cardiac arrest at Stanley Plaza',
  },
  shingmun: {
    lat: 22.3813,
    lng: 114.1383,
    address: 'Shing Mun Tunnels Tsuen Wan Portal / Toll Plaza',
    notes: 'Demo CFR: Emergency medical collapse at Tsuen Wan tunnel portal',
  },
});

const MESH_BURST_ZONES = Object.freeze({
  case1: { lat: 22.2800, lng: 114.1594, spanLat: 0.0005, spanLng: 0.0005, disasterId: 'hk-case1-hsbc-fire', prefix: '[離線Mesh突發] 滙豐總行大廈' },
  case2: { lat: 22.3790, lng: 114.1600, spanLat: 0.0012, spanLng: 0.0180, disasterId: 'hk-case2-shingmun-landslide', prefix: '[離線Mesh突發] 城門隧道' },
  case3: { lat: 22.2340, lng: 114.1980, spanLat: 0.0120, spanLng: 0.0300, disasterId: 'hk-case3-tsunami-south-hk', prefix: '[離線Mesh突發] 港島南區沿岸' },
});

const SAFE_USER_PROJECTION = {
  _id: 1,
  name: 1,
  phone: 1,
  email: 1,
  gender: 1,
  role: 1,
  user_type: 1,
  personal_id: 1,
  responder_opt_in: 1,
  responder_skills: 1,
  responder_max_radius_km: 1,
  created_at: 1,
};

function sanitizeUser(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return { id: _id, ...rest };
}

function createDemoRouter() {
  const router = express.Router();

  // Security Gate: strictly off unless DEMO_MODE=true
  router.use((req, res, next) => {
    if (process.env.DEMO_MODE !== 'true') {
      return res.status(403).send('Forbidden');
    }
    next();
  });

  // ── Live Inspector Snapshot ──────────────────────────────────────────
  router.get('/state', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      const [disasters, reports, users, towers, dangerGrids, inferredStates, incidents, shelters, stats] = await Promise.all([
        db.collection('disasters').find({}).sort({ started_at: -1 }).limit(50).toArray(),
        db.collection('reports').find({}).sort({ updated_at: -1 }).limit(500).toArray(),
        db.collection('users').find({ role: { $ne: 'super_admin' } }, { projection: SAFE_USER_PROJECTION }).sort({ created_at: 1 }).limit(80).toArray(),
        db.collection('tsp_towers').find({}).sort({ tower_id: 1 }).toArray(),
        db.collection('danger_grid_cache').find({ $or: [{ danger_score: { $gt: 0 } }, { status: { $in: ['CLEARED', 'PARTIALLY_CLEARED'] } }] }).sort({ danger_score: -1 }).limit(200).toArray(),
        db.collection('tsp_inferred_states').find({}).sort({ risk_score: -1 }).limit(200).toArray(),
        db.collection('incidents').find({}).sort({ created_at: -1 }).limit(50).toArray(),
        db.collection('shelters').find({}).sort({ name: 1 }).limit(50).toArray(),
        reportStore.getStats({ excludeWeb: true }),
      ]);

      const inferredCounts = await db.collection('tsp_inferred_states').aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]).toArray();
      const inferred = {};
      for (const row of inferredCounts) inferred[row._id] = row.count;

      res.json({
        ok: true,
        data: {
          disasters: disasters.map(mapId),
          reports: reports.map(reportStore.fromDoc),
          users: users.map(sanitizeUser),
          towers: towers.map(({ _id, ...rest }) => ({ id: _id, ...rest })),
          dangerGrids: dangerGrids.map(({ _id, ...rest }) => ({ id: _id, ...rest })),
          inferredStates: inferredStates.map(({ _id, ...rest }) => ({ id: _id, ...rest })),
          incidents: incidents.map(mapId),
          shelters: shelters.map(mapId),
          inferred,
          stats,
          activeSockets: io?.engine?.clientsCount ?? 0,
        },
        meta: { updated_at: Date.now() },
      });
    } catch (err) {
      next(err);
    }
  });

  // ── Live TSP Confidence Score Sandbox (Spotlight Citizen) ────────────
  router.post('/tsp-sim', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      const {
        subscriber_token = 'demo-tsp-spotlight',
        tower_id = 'TOWER-SOUTH-ABERDEEN',
        inside_zone = true,
        silent_minutes = 95,
        tower_status = 'UP',
        reply_status = 'none',
      } = req.body || {};

      const normTowerStatus = tower_status === 'DOWN' ? 'DOWN' : 'UP';
      const safeSilentMin = Math.max(0, Math.min(1440, Number(silent_minutes) || 0));
      const nowMs = Date.now();
      const pingTime = new Date(nowMs - safeSilentMin * 60000);

      // Coordinates guaranteed inside Aberdeen disaster zone or far outside ALL active disasters (incl. 45km T10)
      const lat = inside_zone ? 22.2442 : 22.8500;
      const lng = inside_zone ? 114.1552 : 114.6000;

      await db.collection('tsp_towers').updateOne(
        { tower_id },
        { $set: { tower_id, status: normTowerStatus, lat: 22.2442, lng: 114.1552, last_updated: new Date(nowMs) } },
        { upsert: true }
      );

      // Replace telemetry + prior override reports for this spotlight token
      await Promise.all([
        db.collection('tsp_telemetry').deleteMany({ subscriber_token }),
        db.collection('reports').deleteMany({
          $or: [{ user_id: subscriber_token }, { reported_for_user_id: subscriber_token }],
        }),
      ]);

      await db.collection('tsp_telemetry').insertOne({
        subscriber_token,
        tower_id,
        timestamp: pingTime,
        lat,
        lng,
        connected: safeSilentMin < 60,
      });

      if (reply_status === 'safe' || reply_status === 'need_help') {
        await db.collection('reports').insertOne({
          _id: `tsp-reply-${subscriber_token}-${nowMs}`,
          id: `tsp-reply-${subscriber_token}-${nowMs}`,
          name: 'Spotlight Test Citizen',
          name_lower: 'spotlight test citizen',
          status: reply_status,
          lat,
          lng,
          user_id: subscriber_token,
          reported_by: 'self',
          user_type: 'mobile',
          source: '1-tap-sms',
          created_at: nowMs,
          updated_at: nowMs,
        });
      } else if (reply_status === 'proxy') {
        await db.collection('reports').insertOne({
          _id: `tsp-proxy-${subscriber_token}-${nowMs}`,
          id: `tsp-proxy-${subscriber_token}-${nowMs}`,
          name: 'Spotlight Test Citizen',
          name_lower: 'spotlight test citizen',
          status: 'missing',
          lat,
          lng,
          reported_for_user_id: subscriber_token,
          reported_by: 'family',
          reporter_name: 'Family Proxy (Demo)',
          user_type: 'web',
          source: 'proxy',
          created_at: nowMs,
          updated_at: nowMs,
        });
      }

      await computeStatuses();
      await updateHeatmap();
      if (io) await realtimeService.broadcastStats(io);

      const inferredDoc = await db.collection('tsp_inferred_states').findOne({ subscriber_token });
      const { _id, ...rest } = inferredDoc || {};
      res.json({ ok: true, data: inferredDoc ? { id: _id, ...rest } : null, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // ── Mass-Outage Heuristic Simulator (>=70% & >=5 silent on UP tower) ─
  router.post('/mass-outage', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      const { tower_id = 'TOWER-SOUTH-ABERDEEN', count = 8, clear = false } = req.body || {};

      await db.collection('tsp_telemetry').deleteMany({ subscriber_token: { $regex: '^demo-mass-outage-' } });
      await db.collection('tsp_inferred_states').deleteMany({ subscriber_token: { $regex: '^demo-mass-outage-' } });

      let inserted = 0;
      if (!clear) {
        const safeCount = Math.max(5, Math.min(20, Number(count) || 8));
        const nowMs = Date.now();
        const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000);
        await db.collection('tsp_towers').updateOne(
          { tower_id },
          { $set: { tower_id, status: 'UP', lat: 22.2442, lng: 114.1552, last_updated: new Date(nowMs) } },
          { upsert: true }
        );
        const docs = Array.from({ length: safeCount }).map((_, i) => ({
          subscriber_token: `demo-mass-outage-${i + 1}`,
          tower_id,
          timestamp: twoHoursAgo,
          lat: Number((22.2442 + (Math.random() - 0.5) * 0.002).toFixed(6)),
          lng: Number((114.1552 + (Math.random() - 0.5) * 0.002).toFixed(6)),
          connected: false,
        }));
        await db.collection('tsp_telemetry').insertMany(docs);
        inserted = docs.length;
      }

      await computeStatuses();
      await updateHeatmap();
      if (io) await realtimeService.broadcastStats(io);

      const areaOutageCount = await db.collection('tsp_inferred_states').countDocuments({ reason: 'AREA_OUTAGE_SUSPECTED' });
      res.json({ ok: true, data: { tower_id, cleared: Boolean(clear), inserted, areaOutageCount }, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // ── Load Real-World HK Scenario Preset (preserves users) ─────────────
  router.post('/load-scenario', async (req, res, next) => {
    try {
      const scenario = String(req.body?.scenario || 'all');
      if (!['all', 'case1', 'case2', 'case3'].includes(scenario)) {
        return res.status(400).json({ error: 'Invalid scenario. Expected: all, case1, case2, case3' });
      }
      const summary = await replaceEmergencyData(getDb(), { scenario, io: req.app.get('io') });
      res.json({ ok: true, data: summary, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // ── Live Report Create / Mutate ──────────────────────────────────────
  router.post('/report', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      const body = req.body || {};
      const validStatuses = ['safe', 'injured', 'need_help', 'awaiting_response', 'potentially_missing', 'missing', 'verified_missing', 'rescued', 'deceased'];
      if (!validStatuses.includes(body.status)) {
        return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
      }

      const now = Date.now();
      const floorStr = body.floor != null && String(body.floor).trim() !== '' ? String(body.floor).trim() : null;
      const floorNum = body.floor_num !== undefined && body.floor_num !== null
        ? Number(body.floor_num)
        : parseFloorNum(floorStr);

      let resultId = body.id || crypto.randomUUID();
      let updatedDoc = null;

      if (body.id) {
        const existing = await db.collection('reports').findOne({ _id: body.id });
        if (existing) {
          const updateFields = {
            status: body.status,
            updated_at: now,
          };
          if (body.name) {
            updateFields.name = String(body.name).trim();
            updateFields.name_lower = updateFields.name.toLowerCase();
          }
          if (body.floor !== undefined) {
            updateFields.floor = floorStr;
            updateFields.floor_num = Number.isFinite(floorNum) ? floorNum : null;
          }
          if (body.medical_notes !== undefined) updateFields.medical_notes = body.medical_notes || null;
          if (body.lat != null && Number.isFinite(Number(body.lat))) updateFields.lat = Number(body.lat);
          if (body.lng != null && Number.isFinite(Number(body.lng))) updateFields.lng = Number(body.lng);
          if (body.source) updateFields.source = String(body.source);
          if (body.relay_count != null) updateFields.relay_count = Number(body.relay_count);
          if (body.disaster_id !== undefined) updateFields.disaster_id = body.disaster_id || null;

          const updated = await db.collection('reports').findOneAndUpdate(
            { _id: body.id },
            { $set: updateFields },
            { returnDocument: 'after' }
          );
          updatedDoc = unwrap(updated);
          if (existing.status !== body.status) {
            await db.collection('status_history').insertOne({
              _id: crypto.randomUUID(),
              report_id: body.id,
              old_status: existing.status,
              new_status: body.status,
              changed_by: 'demo-panel',
              changed_at: now,
            });
          }
        }
      }

      if (!updatedDoc) {
        let userDoc = null;
        if (body.user_id) {
          userDoc = await db.collection('users').findOne({ _id: body.user_id }, { projection: SAFE_USER_PROJECTION });
        }
        const name = String(body.name || userDoc?.name || 'Demo Citizen').trim();
        const isProxy = body.reported_by === 'family';
        const lat = Number.isFinite(Number(body.lat)) ? Number(body.lat) : 22.2800;
        const lng = Number.isFinite(Number(body.lng)) ? Number(body.lng) : 114.1594;

        const upserted = await reportStore.upsertReport({
          id: resultId,
          name,
          status: body.status,
          lat,
          lng,
          floor: floorStr,
          floor_num: Number.isFinite(floorNum) ? floorNum : null,
          medical_notes: body.medical_notes || null,
          severity: body.severity != null ? Number(body.severity) : (body.status === 'safe' ? 1 : 4),
          phone: body.phone || userDoc?.phone || null,
          personal_id: body.personal_id || userDoc?.personal_id || null,
          relay_count: Number(body.relay_count) || (body.source === 'mesh' ? 2 : 0),
          disaster_id: body.disaster_id || null,
          reported_by: isProxy ? 'family' : 'self',
          reporter_name: isProxy ? (body.reporter_name || 'Demo Panel Proxy') : null,
          user_type: body.user_type || (isProxy ? 'web' : 'mobile'),
          user_id: isProxy ? null : (userDoc?._id || body.user_id || null),
          reported_for_user_id: isProxy ? (userDoc?._id || body.user_id || null) : null,
        });
        resultId = upserted.id;
        const extraSet = {};
        if (body.source) extraSet.source = String(body.source);
        if (floorStr) {
          const zones = ['West Conference Room', 'North-West Office', 'North Elevator Core', 'East Open Office', 'East Stairwell', 'South Atrium', 'West Stairwell', 'Reception Lobby'];
          extraSet.floor_x = body.floor_x != null ? Number(body.floor_x) : Math.round(15 + Math.random() * 70);
          extraSet.floor_y = body.floor_y != null ? Number(body.floor_y) : Math.round(18 + Math.random() * 64);
          extraSet.floor_zone = body.floor_zone || `${floorStr} · ${zones[Math.floor(Math.random() * zones.length)]}`;
        }
        if (Object.keys(extraSet).length > 0) {
          await db.collection('reports').updateOne({ _id: resultId }, { $set: extraSet });
        }
        updatedDoc = await db.collection('reports').findOne({ _id: resultId });
      }

      await computeStatuses();
      await updateHeatmap();
      if (io) await realtimeService.broadcastStats(io);

      res.json({ ok: true, data: reportStore.fromDoc(updatedDoc), meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // ── Live Disaster Toggle / Severity / Radius Update ──────────────────
  router.patch('/disaster/:id', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      const id = req.params.id;
      const body = req.body || {};
      const set = {};

      if (typeof body.active === 'boolean') {
        set.active = body.active;
        set.ended_at = body.active ? null : Date.now();
      }
      if (body.severity != null && Number.isFinite(Number(body.severity))) {
        set.severity = Math.max(0, Math.min(5, Math.round(Number(body.severity))));
      }
      if (body.radius_km != null && Number.isFinite(Number(body.radius_km)) && Number(body.radius_km) > 0) {
        set.radius_km = Number(body.radius_km);
      }
      if (typeof body.description === 'string') {
        set.description = body.description.slice(0, 500);
      }
      if (Object.keys(set).length === 0) {
        return res.status(400).json({ error: 'No updatable fields provided' });
      }

      const result = await db.collection('disasters').findOneAndUpdate(
        { _id: id },
        { $set: set },
        { returnDocument: 'after' }
      );
      const doc = unwrap(result);
      if (!doc) return res.status(404).json({ error: 'Disaster not found' });

      const mapped = mapId(doc);
      spatiotemporalPredictor.invalidatePublicAdvisoriesCache();
      await computeStatuses();
      await updateHeatmap();
      if (io) {
        if (mapped.active) {
          await realtimeService.broadcastDisasterAlert(io, mapped);
        } else {
          realtimeService.broadcastDisasterDeactivated(io, mapped.id);
        }
        await realtimeService.broadcastStats(io);
      }

      res.json({ ok: true, data: mapped, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // ── Live TSP Tower Toggle (UP <-> DOWN) ──────────────────────────────
  router.post('/tower', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      const { tower_id, status } = req.body || {};
      if (!tower_id || !['UP', 'DOWN'].includes(status)) {
        return res.status(400).json({ error: 'tower_id and status (UP|DOWN) are required' });
      }

      const result = await db.collection('tsp_towers').findOneAndUpdate(
        { tower_id },
        { $set: { status, last_updated: new Date() } },
        { returnDocument: 'after' }
      );
      const doc = unwrap(result);
      if (!doc) return res.status(404).json({ error: `Tower ${tower_id} not found` });

      await computeStatuses();
      await updateHeatmap();
      if (io) await realtimeService.broadcastStats(io);

      const inferredCounts = await db.collection('tsp_inferred_states').aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]).toArray();
      const inferred = {};
      for (const row of inferredCounts) inferred[row._id] = row.count;

      res.json({ ok: true, data: { tower: doc, inferred }, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // ── Scenario Mesh Relay Burst ────────────────────────────────────────
  router.post('/sim-mesh-burst', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      const scenarioKey = MESH_BURST_ZONES[req.body?.scenario] ? req.body.scenario : 'case2';
      const count = Math.max(1, Math.min(20, Number(req.body?.count) || 5));
      const zone = MESH_BURST_ZONES[scenarioKey];
      const now = Date.now();

      const existingUsers = await db.collection('users')
        .find({ role: { $ne: 'super_admin' } })
        .limit(count)
        .toArray();

      const docs = Array.from({ length: count }).map((_, i) => {
        const id = crypto.randomUUID();
        const u = existingUsers[i % Math.max(existingUsers.length, 1)];
        const name = u?.name ? `${u.name}` : `Mesh Relay Citizen ${i + 1}`;
        const status = i % 3 === 0 ? 'injured' : 'need_help';
        const lat = Number((zone.lat + (Math.random() - 0.5) * zone.spanLat).toFixed(6));
        const lng = Number((zone.lng + (Math.random() - 0.5) * zone.spanLng).toFixed(6));
        return {
          _id: id,
          id,
          name,
          name_lower: name.toLowerCase(),
          status,
          lat,
          lng,
          floor: scenarioKey === 'case1' ? `${18 + (i % 10)}/F` : null,
          floor_num: scenarioKey === 'case1' ? 18 + (i % 10) : null,
          medical_notes: `${zone.prefix} — 無網絡環境經藍牙 Mesh 中繼成功傳出求救封包 (#${i + 1})`,
          severity: 5,
          phone: u?.phone || null,
          personal_id: u?.personal_id || null,
          disaster_id: zone.disasterId,
          created_at: now,
          updated_at: now,
          user_type: 'mobile',
          reported_by: 'self',
          user_id: u?._id || `demo-mesh-${now}-${i}`,
          source: 'mesh',
          relay_count: 2 + (i % 5),
        };
      });

      await db.collection('reports').insertMany(docs);
      await computeStatuses();
      await updateHeatmap();
      if (io) await realtimeService.broadcastStats(io);

      res.json({ ok: true, data: { inserted: docs.length, scenario: scenarioKey }, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // ── Real 2.5D Zone / Floor-Range Clearance ───────────────────────────
  router.post('/clear-zone', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      const { tileId, floor_from, floor_to, notes } = req.body || {};
      if (!tileId || typeof tileId !== 'string') {
        return res.status(400).json({ error: 'tileId is required' });
      }

      const hasFrom = floor_from !== undefined && floor_from !== null && floor_from !== '';
      const hasTo = floor_to !== undefined && floor_to !== null && floor_to !== '';
      const isFloorClearance = hasFrom && hasTo;
      const fromNum = isFloorClearance ? Number(floor_from) : null;
      const toNum = isFloorClearance ? Number(floor_to) : null;

      if (isFloorClearance && (!Number.isFinite(fromNum) || !Number.isFinite(toNum) || fromNum > toNum)) {
        return res.status(400).json({ error: 'Invalid floor range' });
      }

      const nowIso = new Date().toISOString();
      const gridStatus = isFloorClearance ? 'PARTIALLY_CLEARED' : 'CLEARED';
      const updateDoc = {
        status: gridStatus,
        cleared_by: 'demo-panel',
        cleared_at: nowIso,
        clearance_notes: notes || (isFloorClearance ? `Demo 2.5D clearance ${fromNum}/F–${toNum}/F` : 'Demo full tile clearance'),
      };
      if (!isFloorClearance) {
        updateDoc.danger_score = 0;
      }

      await db.collection('danger_grid_cache').updateOne(
        { grid_id: tileId },
        { $set: updateDoc },
        { upsert: true }
      );

      let rescuedCount = 0;
      const parts = tileId.split('_');
      if (parts.length === 3) {
        const cLat = parseFloat(parts[1]);
        const cLng = parseFloat(parts[2]);
        const LAT_DEG_PER_250M = 0.25 / 111.32;
        const LNG_DEG_PER_250M = 0.25 / (111.32 * Math.cos(22.3 * Math.PI / 180));
        const reportFilter = {
          lat: { $gte: cLat - LAT_DEG_PER_250M / 2, $lte: cLat + LAT_DEG_PER_250M / 2 },
          lng: { $gte: cLng - LNG_DEG_PER_250M / 2, $lte: cLng + LNG_DEG_PER_250M / 2 },
          status: { $in: ['missing', 'potentially_missing', 'need_help', 'awaiting_response', 'injured'] },
        };
        if (isFloorClearance) {
          reportFilter.floor_num = { $gte: fromNum, $lte: toNum };
        }
        const upd = await db.collection('reports').updateMany(reportFilter, { $set: { status: 'rescued', updated_at: Date.now() } });
        rescuedCount = upd.modifiedCount || 0;
      }

      await db.collection('audit_logs').insertOne({
        action: 'ZONE_CLEARED',
        rescuerId: 'demo-panel',
        tileId,
        timestamp: nowIso,
        notes: updateDoc.clearance_notes,
        floor_from: fromNum,
        floor_to: toNum,
      });

      await computeStatuses();
      await updateHeatmap();
      if (io) await realtimeService.broadcastStats(io);

      res.json({ ok: true, data: { tileId, status: gridStatus, rescuedCount }, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // ── Real CFR 999 Dispatch / Resolve (fires Socket.IO events) ─────────
  router.post('/cfr', async (req, res, next) => {
    try {
      const io = req.app.get('io');
      const { action = 'trigger', incident_id, preset = 'hsbc', address, notes, type = 'cardiac_arrest' } = req.body || {};

      if (action === 'resolve') {
        if (!incident_id) return res.status(400).json({ error: 'incident_id is required to resolve' });
        const resolved = await incidentEngine.resolveIncident(incident_id, 'resolved', io);
        if (!resolved) return res.status(404).json({ error: 'Active incident not found' });
        return res.json({ ok: true, data: { resolved }, meta: { updated_at: Date.now() } });
      }

      const loc = CFR_PRESETS[preset] || CFR_PRESETS.hsbc;
      const lat = req.body?.lat != null && Number.isFinite(Number(req.body.lat)) ? Number(req.body.lat) : loc.lat;
      const lng = req.body?.lng != null && Number.isFinite(Number(req.body.lng)) ? Number(req.body.lng) : loc.lng;

      // Avoid dedupe blocking repeated demos by nudging slightly if custom coords weren't provided
      const result = await incidentEngine.activateIncident({
        type,
        lat,
        lng,
        address: address || loc.address,
        is_public: req.body?.is_public !== false,
        notes: notes || loc.notes,
        source: 'demo_999',
      }, io);

      if (!result.incident) {
        return res.json({ ok: true, data: { duplicate: true, message: 'Active CFR incident already exists at this location.' }, meta: { updated_at: Date.now() } });
      }
      res.json({ ok: true, data: result, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // ── Virtual Phone Session Minting (uses existing DB user) ────────────
  router.post('/phone-session', async (req, res, next) => {
    try {
      const db = getDb();
      const { user_id } = req.body || {};
      const query = user_id ? { _id: user_id } : { role: { $ne: 'super_admin' } };
      const doc = await db.collection('users').findOne(query, { projection: SAFE_USER_PROJECTION });
      if (!doc) return res.status(404).json({ error: 'User not found' });

      const pair = generateTokenPair();
      await db.collection('users').updateOne(
        { _id: doc._id },
        {
          $set: {
            access_token_hash: pair.accessTokenHash,
            access_token_expires_at: pair.accessTokenExpiresAt,
            refresh_token_hash: pair.refreshTokenHash,
            refresh_token_expires_at: pair.refreshTokenExpiresAt,
            updated_at: Date.now(),
          },
        }
      );

      res.json({
        ok: true,
        data: {
          user: sanitizeUser(doc),
          accessToken: pair.accessToken,
        },
        meta: { updated_at: Date.now() },
      });
    } catch (err) {
      next(err);
    }
  });

  // ── Legacy 6 Endpoints (kept for backward compatibility) ─────────────

  // 1. Trigger Disaster (Bypasses HKO)
  router.post('/trigger-disaster', async (req, res, next) => {
    try {
      const signal = {
        type: 'typhoon',
        severity: 5,
        lat: 22.3,
        lng: 114.17,
        radius_km: 50,
        description: 'Demo: Forced Typhoon Trigger',
        started_at: Date.now(),
        active: true,
        id: crypto.randomUUID(),
      };
      const disaster = await triggerEngine.triggerManual(signal, req.app.get('io'));
      res.json({ ok: true, data: disaster, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // 2. Simulate TSP Disconnects (with UP + DOWN towers & >1h silent threshold)
  router.post('/sim-tsp', async (req, res, next) => {
    try {
      const db = getDb();
      const now = Date.now();
      const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);

      await db.collection('tsp_towers').updateOne(
        { tower_id: 'TOWER-UP' },
        { $set: { status: 'UP', lat: 22.302, lng: 114.172, last_updated: new Date(now) } },
        { upsert: true }
      );
      await db.collection('tsp_towers').updateOne(
        { tower_id: 'TOWER-DOWN' },
        { $set: { status: 'DOWN', lat: 22.318, lng: 114.169, last_updated: new Date(now) } },
        { upsert: true }
      );

      const activeDisaster = await db.collection('disasters').findOne({ active: true });
      if (!activeDisaster) {
        await db.collection('disasters').insertOne({
          _id: crypto.randomUUID(),
          type: 'typhoon',
          severity: 5,
          lat: 22.305,
          lng: 114.172,
          radius_km: 50,
          description: 'Demo: Active Typhoon Zone for TSP Simulation',
          started_at: now,
          active: true,
        });
      }

      const fakeUsers = Array.from({ length: 5 }).map((_, i) => ({
        _id: `demo-tsp-user-${i}`,
        name: `Demo User ${i}`,
        role: 'citizen',
        phone: `+8529000000${i}`,
      }));

      for (let i = 0; i < fakeUsers.length; i++) {
        const u = fakeUsers[i];
        await db.collection('users').updateOne({ _id: u._id }, { $set: u }, { upsert: true });
        const isDownTower = i >= 3;
        await db.collection('tsp_telemetry').insertOne({
          subscriber_token: u._id,
          tower_id: isDownTower ? 'TOWER-DOWN' : 'TOWER-UP',
          timestamp: twoHoursAgo,
          lat: (isDownTower ? 22.318 : 22.302) + (Math.random() * 0.002 - 0.001),
          lng: (isDownTower ? 114.169 : 114.172) + (Math.random() * 0.002 - 0.001),
          connected: false,
        });
      }

      await computeStatuses();
      await updateHeatmap();
      res.json({ ok: true, data: { status: 'TSP_SIMULATED', highRisk: 3, blindZone: 2 }, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // 3. Simulate Mesh Reports
  router.post('/sim-mesh', async (req, res, next) => {
    try {
      const db = getDb();
      const now = Date.now();
      const reports = Array.from({ length: 10 }).map((_, i) => {
        const id = crypto.randomUUID();
        return {
          _id: id,
          id,
          name: `Mesh User ${i}`,
          status: 'need_help',
          lat: 22.3 + (Math.random() * 0.01 - 0.005),
          lng: 114.17 + (Math.random() * 0.01 - 0.005),
          created_at: now,
          updated_at: now,
          user_type: 'mobile',
          reported_by: 'self',
          source: 'mesh',
        };
      });

      await db.collection('reports').insertMany(reports);
      await updateHeatmap();
      res.json({ ok: true, data: { inserted: 10 }, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // 4. Simulate Rescue Clearance
  router.post('/sim-clearance', async (req, res, next) => {
    try {
      const db = getDb();
      const nowIso = new Date().toISOString();
      const topGrid = await db.collection('danger_grid_cache')
        .find({ danger_score: { $gt: 0 } })
        .sort({ danger_score: -1 })
        .limit(1)
        .toArray();

      if (topGrid.length === 0) {
        return res.json({ ok: true, data: { status: 'NO_ACTIVE_ZONES' }, meta: { updated_at: Date.now() } });
      }

      const tileId = topGrid[0].grid_id;
      await db.collection('danger_grid_cache').updateOne(
        { grid_id: tileId },
        { $set: { status: 'CLEARED', danger_score: 0, cleared_by: 'demo-rescuer', cleared_at: nowIso } }
      );
      await db.collection('audit_logs').insertOne({
        action: 'ZONE_CLEARED',
        rescuerId: 'demo-rescuer',
        tileId,
        timestamp: nowIso,
        notes: 'Demo: Field rescuer clearance',
      });
      await updateHeatmap();
      res.json({ ok: true, data: { status: 'CLEARED', tileId }, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  // 5. Trigger CFR Cardiac Arrest
  router.post('/trigger-cfr', async (req, res, next) => {
    try {
      const db = getDb();
      const now = Date.now();
      const incident = {
        _id: crypto.randomUUID(),
        type: 'cardiac_arrest',
        lat: 22.302,
        lng: 114.177,
        address: 'Nathan Road, Tsim Sha Tsui',
        is_public: true,
        notes: 'Demo: Simulated Cardiac Arrest',
        source: 'manual',
        status: 'active',
        created_at: now,
        updated_at: now,
      };
      await db.collection('incidents').insertOne(incident);
      const { _id, ...rest } = incident;
      res.json({ ok: true, data: { id: _id, ...rest }, meta: { updated_at: now } });
    } catch (err) {
      next(err);
    }
  });

  // 5b. Offline Frontline Multi-Source Signal Burst & Quadrant Drift Simulator (Phase 2)
  // Replays T+0..T+10 sudden-crisis scenarios (highrise_fire, highway_crash, maritime_incident)
  // 100% offline with zero external 999/TSP feeds. Strictly gated by DEMO_MODE === 'true'.
  router.post('/frontline-sim', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      const scenarioKey = String(req.body?.scenario || 'highrise_fire');
      const stage = String(req.body?.stage || 'full_timeline');

      const PRESETS = {
        highrise_fire: {
          lat: 22.2804,
          lng: 114.1598,
          tags: ['fire', 'smoke'],
          towerId: 'TOWER-DEMO-CENTRAL',
          summary: 'High-rise tower smoke & fire alarm burst',
        },
        highway_crash: {
          lat: 22.3790,
          lng: 114.1600,
          tags: ['bleeding', 'unconscious'],
          towerId: 'TOWER-DEMO-SHINGMUN',
          summary: 'Multi-vehicle tunnel portal collision',
        },
        maritime_incident: {
          lat: 22.2442,
          lng: 114.1552,
          tags: ['drowning', 'flood_surge'],
          towerId: 'TOWER-DEMO-ABERDEEN',
          summary: 'Vessel distress beacon & harbour collision',
        },
      };

      const preset = PRESETS[scenarioKey] || PRESETS.highrise_fire;
      const nowMs = Date.now();
      let signalsInserted = 0;

      const inject = async (sourceType, count, extraTags = []) => {
        for (let i = 0; i < count; i++) {
          const r = await frontlineFusionEngine.ingestSignal({
            source_type: sourceType,
            lat: preset.lat + (i % 2 === 0 ? 0.00005 : -0.00005),
            lng: preset.lng,
            severity: 5,
            summary: `[DEMO ${scenarioKey}] ${preset.summary} #${i + 1}`,
            life_threat_tags: extraTags.length ? extraTags : preset.tags,
            observed_at: nowMs - (i * 2_000),
          }, { nowMs });
          if (!r.deduplicated) signalsInserted += 1;
        }
      };

      if (stage === 'watch') {
        await inject('social_sensor', 5);
      } else if (stage === 'candidate') {
        await inject('tsp_anomaly', 1);
        await inject('social_sensor', 3);
      } else if (stage === 'auto_activate') {
        await inject('cfats_fire', 1);
        await inject('999_call', 6);
      } else {
        // full_timeline: T+0 crowd -> T+2 infra/CFATS -> T+5 999 burst -> T+10 tower DOWN (CASE_1 -> CASE_2)
        await inject('social_sensor', 3);
        await inject('tsp_anomaly', 1);
        await inject('cfats_fire', 1);
        await inject('999_call', 6);
      }

      const fusionSummary = await frontlineFusionEngine.runFusionScan(io, { nowMs });

      let quadrantAfter = null;
      if (stage === 'quadrant_drift' || stage === 'full_timeline') {
        await db.collection('tsp_towers').updateOne(
          { tower_id: preset.towerId },
          { $set: { tower_id: preset.towerId, status: 'DOWN', lat: preset.lat, lng: preset.lng, last_updated: new Date(nowMs) } },
          { upsert: true }
        );
        await crisisClassifier.classifyActiveDisasters(io, { nowMs: nowMs + 10_000 });
        const latestDis = await db.collection('disasters').findOne({ active: true }, { sort: { started_at: -1 } });
        quadrantAfter = latestDis?.classification?.quadrant || null;
      }

      const [candidates, activeDisasters] = await Promise.all([
        db.collection('trigger_candidates').find({ status: 'PENDING_CONFIRM' }).sort({ updated_at: -1 }).limit(20).toArray(),
        db.collection('disasters').find({ active: true }).sort({ started_at: -1 }).limit(20).toArray(),
      ]);

      res.json({
        ok: true,
        data: {
          scenario: scenarioKey,
          stage,
          signals_inserted: signalsInserted,
          fusion_summary: fusionSummary,
          quadrant_after: quadrantAfter,
          candidates: candidates.map(mapId),
          active_disasters: activeDisasters.map(mapId),
        },
        meta: { updated_at: Date.now() },
      });
    } catch (err) {
      next(err);
    }
  });

  // 5b. Phase 3A Time-Accelerated Progression (real backdated crisis_snapshots + live populated adjacent cells)
  router.post('/phase3-progression', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      const nowMs = Date.now();
      const MIN_MS = 60_000;

      // Ensure an active Central HK disaster exists (or reuse the latest active one)
      let disaster = await db.collection('disasters').findOne({ active: true }, { sort: { started_at: -1 } });
      if (!disaster) {
        const disId = 'demo-phase3-central-fire';
        disaster = {
          _id: disId,
          type: 'fire',
          magnitude: null,
          severity: 5,
          lat: 22.2800,
          lng: 114.1594,
          radius_km: 2.5,
          description: 'Demo Phase 3: Central High-Rise Fire & Eastward Smoke Plume Progression',
          started_at: nowMs - 35 * MIN_MS,
          ended_at: null,
          active: true,
        };
        await db.collection('disasters').updateOne(
          { _id: disId },
          { $set: disaster },
          { upsert: true }
        );
      }

      const disasterId = disaster._id;
      const origin = getGridCell(Number(disaster.lat), Number(disaster.lng));
      const east1 = gridCellFromIndices(origin.ix, origin.iy + 1);
      const east2 = gridCellFromIndices(origin.ix, origin.iy + 2); // adjacent currently-safe cell

      // Clear prior snapshots for this disaster and seed 3 real backdated snapshots (T-30m, T-15m, T-0)
      await db.collection('crisis_snapshots').deleteMany({ disaster_id: disasterId });

      const buildSnap = (id, capturedAt, cells, headcounts) => ({
        _id: id,
        disaster_id: disasterId,
        captured_at: capturedAt,
        quadrant: 'CASE_1',
        headcounts,
        cells,
        spatial_metrics: spatiotemporalPredictor.computeSpatialMetrics(cells),
      });

      const snap0 = buildSnap(
        `demo-p3-${disasterId}-t30`,
        nowMs - 30 * MIN_MS,
        [
          { grid_id: origin.gridId, ix: origin.ix, iy: origin.iy, center_lat: origin.cLat, center_lng: origin.cLng, danger_score: 30, area_state: 'HIGH_RISK', status: 'ACTIVE', reactivated: false, population: 12 },
        ],
        { total_in_zone: 30, safe: 18, in_danger: 10, unresponsive: 2, rescued: 0, deceased: 0 }
      );

      const snap1 = buildSnap(
        `demo-p3-${disasterId}-t15`,
        nowMs - 15 * MIN_MS,
        [
          { grid_id: origin.gridId, ix: origin.ix, iy: origin.iy, center_lat: origin.cLat, center_lng: origin.cLng, danger_score: 36, area_state: 'HIGH_RISK', status: 'ACTIVE', reactivated: false, population: 14 },
          { grid_id: east1.gridId, ix: east1.ix, iy: east1.iy, center_lat: east1.cLat, center_lng: east1.cLng, danger_score: 24, area_state: 'HIGH_RISK', status: 'ACTIVE', reactivated: false, population: 16 },
        ],
        { total_in_zone: 42, safe: 22, in_danger: 16, unresponsive: 4, rescued: 2, deceased: 0 }
      );

      const snap2 = buildSnap(
        `demo-p3-${disasterId}-t0`,
        nowMs,
        [
          { grid_id: origin.gridId, ix: origin.ix, iy: origin.iy, center_lat: origin.cLat, center_lng: origin.cLng, danger_score: 40, area_state: 'HIGH_RISK', status: 'ACTIVE', reactivated: false, population: 14 },
          { grid_id: east1.gridId, ix: east1.ix, iy: east1.iy, center_lat: east1.cLat, center_lng: east1.cLng, danger_score: 52, area_state: 'HIGH_RISK', status: 'ACTIVE', reactivated: false, population: 20 },
        ],
        { total_in_zone: 55, safe: 26, in_danger: 24, unresponsive: 5, rescued: 4, deceased: 0 }
      );

      await db.collection('crisis_snapshots').insertMany([snap0, snap1, snap2]);

      // Seed live currently-safe citizens & TSP devices standing inside east2 (downwind emerging cell)
      const safeActors = Array.from({ length: 12 }, (_, idx) => ({
        _id: `demo-p3-safe-${idx}`,
        name: `Central Bystander ${idx + 1}`,
        name_lower: `central bystander ${idx + 1}`,
        status: 'safe',
        lat: east2.cLat,
        lng: east2.cLng,
        user_id: `demo-p3-user-${idx}`,
        user_type: 'mobile',
        reported_by: 'self',
        source: 'app',
        disaster_id: disasterId,
        created_at: nowMs - 5 * MIN_MS,
        updated_at: nowMs - 2 * MIN_MS,
      }));
      for (const r of safeActors) {
        await db.collection('reports').updateOne({ _id: r._id }, { $set: r }, { upsert: true });
      }

      // Run genuine production predictor math on the seeded backdated snapshots
      spatiotemporalPredictor.invalidatePublicAdvisoriesCache();
      const forecast = await spatiotemporalPredictor.getDisasterForecast(disaster, [15, 30], nowMs);
      const publicAdvisory = spatiotemporalPredictor.buildPublicEvacuationAdvisory(
        disasterId,
        [snap0, snap1, snap2],
        nowMs
      );

      if (io) {
        realtimeService.broadcastCrisisForecastUpdated(io, {
          disaster_id: disasterId,
          captured_at: nowMs,
          state: forecast.timeline_metrics.state,
        });
        if (publicAdvisory) {
          realtimeService.broadcastEvacuationAdvisory(io, publicAdvisory);
        }
      }

      res.json({
        ok: true,
        data: {
          disaster_id: disasterId,
          snapshots_seeded: 3,
          emerging_cell_id: east2.gridId,
          emerging_cell_center: { lat: east2.cLat, lng: east2.cLng },
          timeline_metrics: forecast.timeline_metrics,
          forecast,
        },
        meta: { updated_at: nowMs },
      });
    } catch (err) {
      next(err);
    }
  });

  // 6. Reset Demo State (wipes emergency collections cleanly, preserves users)
  router.post('/reset', async (req, res, next) => {
    try {
      const db = getDb();
      const io = req.app.get('io');
      await Promise.all([
        ...EMERGENCY_COLLECTIONS.map((col) => db.collection(col).deleteMany({})),
        db.collection('frontline_signals').deleteMany({}),
        db.collection('trigger_candidates').deleteMany({}),
        db.collection('crisis_snapshots').deleteMany({}),
        db.collection('users').deleteMany({ _id: { $regex: '^demo-tsp-user-' } }),
      ]);
      spatiotemporalPredictor.invalidatePublicAdvisoriesCache();
      await updateHeatmap();
      if (io) await realtimeService.broadcastStats(io);
      res.json({ ok: true, data: { status: 'RESET' }, meta: { updated_at: Date.now() } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = createDemoRouter;
