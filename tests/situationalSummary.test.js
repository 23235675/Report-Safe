import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';

const { setup } = require('../server/src/db/setup');
const { collection, closeDb } = require('../server/src/db/mongo');
const { getGridCell } = require('../server/src/lib/geo');
const {
  collapseActorsByTier,
  classifyGridAreas,
  buildRosterRows,
  getSituationalSummary,
  getDisasterRoster,
} = require('../server/src/services/situationalSummaryService');

const BASE_NOW = 1_766_600_000_000;
const CENTER = { lat: 22.2800, lng: 114.1594 }; // HSBC Main Building, Central

describe('Phase 3A — situationalSummaryService (Pure Collapse, Area Breakdown & Roster)', () => {
  it('enforces strict Tier 1 (Direct incl. 1-Tap SMS) > Tier 2 (Family Proxy) > Tier 3 (TSP) regardless of timestamp order', () => {
    const actorId = 'citizen-overlap-001';
    const reports = [
      // Older direct mobile app report (need_help at T-20m)
      {
        _id: 'rep-app-old',
        user_id: actorId,
        user_type: 'mobile',
        reported_by: 'self',
        source: 'app',
        status: 'need_help',
        name: 'Chan Tai Man',
        phone: '+85291112222',
        personal_id: 'A1234567',
        lat: CENTER.lat,
        lng: CENTER.lng,
        floor: '18/F',
        floor_num: 18,
        updated_at: BASE_NOW - 20 * 60_000,
      },
      // Newer 1-Tap SMS self-report (safe at T-10m) — exact shape from routes/quickReply.js
      {
        _id: 'qr_citizen-overlap-001_1',
        user_id: actorId,
        user_type: 'mobile',
        reported_by: 'self',
        source: '1-tap-sms',
        status: 'safe',
        name: 'Chan Tai Man',
        phone: '+85291112222',
        lat: CENTER.lat,
        lng: CENTER.lng,
        updated_at: BASE_NOW - 10 * 60_000,
      },
      // Even NEWER Web Family Proxy report (missing at T-2m) — MUST NOT overwrite Tier 1 direct self-report
      {
        _id: 'rep-web-proxy-newer',
        reported_for_user_id: actorId,
        user_type: 'web',
        reported_by: 'family',
        source: 'app',
        status: 'missing',
        name: 'Chan Tai Man',
        phone: '+85291112222',
        lat: CENTER.lat,
        lng: CENTER.lng,
        updated_at: BASE_NOW - 2 * 60_000,
      },
      // Actor 2: Only Family Proxy (Tier 2) + TSP LIKELY_SAFE (Tier 3) -> Tier 2 must win
      {
        _id: 'rep-proxy-only',
        reported_for_user_id: 'citizen-proxy-002',
        user_type: 'web',
        reported_by: 'family',
        source: 'app',
        status: 'need_help',
        name: 'Wong Ka Yan',
        phone: '+85293334444',
        personal_id: 'B6543210',
        lat: CENTER.lat,
        lng: CENTER.lng,
        updated_at: BASE_NOW - 5 * 60_000,
      },
      // Actor 3: Direct deceased report
      {
        _id: 'rep-deceased-003',
        user_id: 'citizen-dec-003',
        user_type: 'mobile',
        reported_by: 'self',
        source: 'app',
        status: 'deceased',
        name: 'Lee Wing',
        lat: CENTER.lat,
        lng: CENTER.lng,
        updated_at: BASE_NOW - 15 * 60_000,
      },
    ];

    const tspStates = [
      // Same actor as Tier 1 (must be suppressed, zero double-counting)
      {
        subscriber_token: actorId,
        status: 'HIGH_RISK_MISSING',
        lat: CENTER.lat,
        lng: CENTER.lng,
        updated_at: new Date(BASE_NOW - 60_000),
      },
      // Same actor as Tier 2 (must be suppressed)
      {
        subscriber_token: 'citizen-proxy-002',
        status: 'LIKELY_SAFE',
        lat: CENTER.lat,
        lng: CENTER.lng,
        updated_at: new Date(BASE_NOW - 60_000),
      },
      // Pure Tier 3 TSP-only UNRESPONSIVE subscriber
      {
        subscriber_token: 'tsp-only-004',
        status: 'UNRESPONSIVE',
        tower_id: 'TOWER-CENTRAL-01',
        area_outage_suspected: true,
        lat: CENTER.lat,
        lng: CENTER.lng,
        updated_at: new Date(BASE_NOW - 60_000),
      },
      // Pure Tier 3 TSP-only HIGH_RISK_MISSING subscriber
      {
        subscriber_token: 'tsp-only-005',
        status: 'HIGH_RISK_MISSING',
        tower_id: 'TOWER-CENTRAL-02',
        lat: CENTER.lat,
        lng: CENTER.lng,
        updated_at: new Date(BASE_NOW - 60_000),
      },
    ];

    const { actors, headcounts } = collapseActorsByTier(reports, tspStates);

    expect(actors).toHaveLength(5);
    const a1 = actors.find((a) => a.actor_id === actorId);
    expect(a1.tier).toBe('TIER_1_DIRECT');
    expect(a1.source).toBe('1-tap-sms');
    expect(a1.status).toBe('safe');
    expect(a1.bucket).toBe('safe');

    const a2 = actors.find((a) => a.actor_id === 'citizen-proxy-002');
    expect(a2.tier).toBe('TIER_2_PROXY');
    expect(a2.bucket).toBe('in_danger');

    // Exact mutually exclusive partition invariant
    expect(headcounts.total_in_zone).toBe(5);
    expect(headcounts.safe).toBe(1);
    expect(headcounts.in_danger).toBe(2); // proxy need_help + tsp HIGH_RISK_MISSING
    expect(headcounts.unresponsive).toBe(1);
    expect(headcounts.deceased).toBe(1);
    expect(
      headcounts.safe + headcounts.in_danger + headcounts.unresponsive + headcounts.deceased
    ).toBe(headcounts.total_in_zone);
  });

  it('handles unexpected or null status safely so partition sum always equals total_in_zone', () => {
    const reports = [
      { _id: 'r-null', user_id: 'u-null', user_type: 'mobile', reported_by: 'self', status: null, lat: CENTER.lat, lng: CENTER.lng, updated_at: BASE_NOW },
      { _id: 'r-weird', user_id: 'u-weird', user_type: 'mobile', reported_by: 'self', status: 'MYSTERY_STATE', lat: CENTER.lat, lng: CENTER.lng, updated_at: BASE_NOW },
    ];
    const tspStates = [
      { subscriber_token: 'tsp-weird', status: 'UNKNOWN_TSP', lat: CENTER.lat, lng: CENTER.lng, updated_at: new Date(BASE_NOW) },
    ];
    const { headcounts } = collapseActorsByTier(reports, tspStates);
    expect(headcounts.total_in_zone).toBe(3);
    expect(
      headcounts.safe + headcounts.in_danger + headcounts.unresponsive + headcounts.deceased
    ).toBe(headcounts.total_in_zone);
  });

  it('classifies all 5 operational Area Breakdown states including BLIND_ZONE ("no signal != safe")', () => {
    const cHigh = getGridCell(22.2800, 114.1594);
    const cSafe = getGridCell(22.2830, 114.1594);
    const cCleared = getGridCell(22.2860, 114.1594);
    const cReactivated = getGridCell(22.2890, 114.1594);
    const cBlind = getGridCell(22.2920, 114.1594);

    const gridCells = [
      { grid_id: cHigh.gridId, center_lat: cHigh.cLat, center_lng: cHigh.cLng, danger_score: 25, status: 'ACTIVE', reactivated: false },
      { grid_id: cSafe.gridId, center_lat: cSafe.cLat, center_lng: cSafe.cLng, danger_score: 0, status: 'ACTIVE', reactivated: false },
      { grid_id: cCleared.gridId, center_lat: cCleared.cLat, center_lng: cCleared.cLng, danger_score: 0, status: 'CLEARED', reactivated: false },
      { grid_id: cReactivated.gridId, center_lat: cReactivated.cLat, center_lng: cReactivated.cLng, danger_score: 12, status: 'PARTIALLY_CLEARED', reactivated: true, reactivated_floors: [12] },
    ];

    const actors = [
      { actor_id: 'a-high', grid_id: cHigh.gridId, lat: cHigh.cLat, lng: cHigh.cLng, bucket: 'in_danger', status: 'need_help', tier: 'TIER_1_DIRECT' },
      { actor_id: 'a-safe', grid_id: cSafe.gridId, lat: cSafe.cLat, lng: cSafe.cLng, bucket: 'safe', status: 'safe', tier: 'TIER_1_DIRECT' },
      { actor_id: 'a-blind-1', grid_id: cBlind.gridId, lat: cBlind.cLat, lng: cBlind.cLng, bucket: 'unresponsive', status: 'UNRESPONSIVE', tier: 'TIER_3_TSP', area_outage_suspected: true },
    ];

    const towers = [
      { tower_id: 'T-DOWN-1', status: 'DOWN', lat: cBlind.cLat, lng: cBlind.cLng },
    ];

    const area = classifyGridAreas(gridCells, actors, towers);
    const byId = new Map(area.cells.map((c) => [c.grid_id, c]));

    expect(byId.get(cHigh.gridId).area_state).toBe('HIGH_RISK');
    expect(byId.get(cSafe.gridId).area_state).toBe('SAFE');
    expect(byId.get(cCleared.gridId).area_state).toBe('CLEARED');
    expect(byId.get(cReactivated.gridId).area_state).toBe('REACTIVATED');
    expect(byId.get(cBlind.gridId).area_state).toBe('BLIND_ZONE');
    expect(byId.get(cBlind.gridId).warning).toMatch(/no signal/i);
    expect(area.counts.HIGH_RISK).toBe(1);
    expect(area.counts.SAFE).toBe(1);
    expect(area.counts.CLEARED).toBe(1);
    expect(area.counts.REACTIVATED).toBe(1);
    expect(area.counts.BLIND_ZONE).toBe(1);
  });

  it('sorts roster deterministically P1 -> P4 then newest updated_at, masks HKID, and cleanly serializes Tier 3 TSP-only entries', () => {
    const actors = [
      { actor_id: 'u-safe', name: 'Safe Person', status: 'safe', bucket: 'safe', tier: 'TIER_1_DIRECT', source: 'app', phone: '+85290001111', personal_id: 'C1234567', lat: CENTER.lat, lng: CENTER.lng, floor: '5/F', updated_at: BASE_NOW },
      { actor_id: 'u-dec', name: 'Deceased Person', status: 'deceased', bucket: 'deceased', tier: 'TIER_1_DIRECT', source: 'app', phone: null, personal_id: null, lat: CENTER.lat, lng: CENTER.lng, floor: null, updated_at: BASE_NOW },
      { actor_id: 'u-inj', name: 'Injured Person', status: 'injured', bucket: 'in_danger', tier: 'TIER_1_DIRECT', source: 'app', phone: '+85290002222', personal_id: 'D7654321', lat: CENTER.lat, lng: CENTER.lng, floor: '12/F', updated_at: BASE_NOW - 1000 },
      { actor_id: 'u-p1-old', name: 'P1 Older', status: 'need_help', bucket: 'in_danger', tier: 'TIER_1_DIRECT', source: 'app', phone: '+85290003333', personal_id: 'A1234567', lat: CENTER.lat, lng: CENTER.lng, floor: '22/F', updated_at: BASE_NOW - 5000 },
      { actor_id: 'u-p1-new', name: 'P1 Newer', status: 'awaiting_response', bucket: 'in_danger', tier: 'TIER_1_DIRECT', source: '1-tap-sms', phone: '+85290004444', personal_id: 'E1112223', lat: CENTER.lat, lng: CENTER.lng, floor: '24/F', updated_at: BASE_NOW - 1000 },
      { actor_id: 'tsp-sub-99', name: null, status: 'UNRESPONSIVE', bucket: 'unresponsive', tier: 'TIER_3_TSP', source: 'tsp', lat: CENTER.lat, lng: CENTER.lng, updated_at: BASE_NOW - 2000 },
    ];

    const { rows, total } = buildRosterRows(actors, { limit: 50, offset: 0 });
    expect(total).toBe(6);
    expect(rows.map((r) => r.actor_id)).toEqual([
      'u-p1-new', // P1, newer
      'u-p1-old', // P1, older
      'u-inj',    // P2
      'tsp-sub-99', // P2/P3 unresponsive
      'u-safe',   // P3
      'u-dec',    // P4
    ]);
    expect(rows[0].priority_label).toBe('P1');
    expect(rows[0].personal_id).toBe('E••••••(3)');
    expect(rows[0].personal_id).not.toContain('111222');

    // Tier 3 TSP-only entry serializes cleanly without undefined fields
    const tspRow = rows.find((r) => r.actor_id === 'tsp-sub-99');
    expect(tspRow.phone).toBeNull();
    expect(tspRow.personal_id).toBeNull();
    expect(tspRow.floor).toBeNull();
    expect(tspRow.tier).toBe('TIER_3_TSP');
  });
});

describe('Phase 3A — situationalSummaryService (MongoDB Integration)', () => {
  beforeAll(async () => { await setup(); });
  afterAll(async () => { await closeDb(); });
  beforeEach(async () => {
    await Promise.all([
      collection('disasters').deleteMany({}),
      collection('reports').deleteMany({}),
      collection('tsp_inferred_states').deleteMany({}),
      collection('tsp_towers').deleteMany({}),
      collection('danger_grid_cache').deleteMany({}),
    ]);
  });

  it('computes live situational summary and filtered grid roster from MongoDB', async () => {
    const disaster = {
      _id: 'dis-sit-1',
      type: 'fire',
      severity: 5,
      lat: CENTER.lat,
      lng: CENTER.lng,
      radius_km: 1.5,
      active: true,
      started_at: BASE_NOW - 600_000,
    };
    await collection('disasters').insertOne(disaster);
    await collection('reports').insertMany([
      {
        _id: 'r-s1',
        user_id: 'u-1',
        user_type: 'mobile',
        reported_by: 'self',
        source: 'app',
        status: 'need_help',
        name: 'Alice',
        phone: '+85291234567',
        personal_id: 'A1234567',
        lat: CENTER.lat,
        lng: CENTER.lng,
        floor: '20/F',
        floor_num: 20,
        updated_at: BASE_NOW,
      },
      {
        _id: 'r-s2',
        user_id: 'u-2',
        user_type: 'mobile',
        reported_by: 'self',
        source: '1-tap-sms',
        status: 'safe',
        name: 'Bob',
        phone: '+85298765432',
        lat: CENTER.lat + 0.0025,
        lng: CENTER.lng,
        updated_at: BASE_NOW,
      },
    ]);

    const summary = await getSituationalSummary(disaster);
    expect(summary.headcounts.total_in_zone).toBe(2);
    expect(summary.headcounts.in_danger).toBe(1);
    expect(summary.headcounts.safe).toBe(1);
    expect(summary.area_breakdown.cells.length).toBeGreaterThanOrEqual(2);

    const targetGrid = getGridCell(CENTER.lat, CENTER.lng).gridId;
    const roster = await getDisasterRoster(disaster, { grid_id: targetGrid, limit: 10, offset: 0 });
    expect(roster.total).toBe(1);
    expect(roster.rows[0].name).toBe('Alice');
    expect(roster.rows[0].personal_id).toBe('A••••••(7)');
  });
});
