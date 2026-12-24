'use strict';

const crypto = require('crypto');
const { parseFloorNum } = require('../lib/zodSchemas');
const { computeStatuses } = require('./tspInferenceEngine');
const { updateHeatmap } = require('./heatmapEngine');
const realtimeService = require('./realtimeService');

/**
 * Collections wiped when replacing emergency data.
 * STRICTLY EXCLUDES: users, account_links, device_push_tokens, system_settings.
 */
const EMERGENCY_COLLECTIONS = Object.freeze([
  'disasters',
  'reports',
  'status_history',
  'missing_person_cases',
  'incidents',
  'incident_responses',
  'tsp_telemetry',
  'tsp_towers',
  'tsp_inferred_states',
  'danger_grid_cache',
  'safe_places',
  'shelters',
  'aed_locations',
]);

/** Canonical Hong Kong real-world disaster test scenarios. */
const HK_SCENARIOS = Object.freeze({
  case1: {
    id: 'case1',
    label: '中環滙豐總行大廈大火 (HSBC Main Building Fire)',
    disaster: {
      _id: 'hk-case1-hsbc-fire',
      type: 'fire',
      magnitude: null,
      severity: 5,
      lat: 22.2800,
      lng: 114.1594,
      radius_km: 0.8,
      zone_color: '#dc2626',
      affected_zone: [
        [22.2814, 114.1578],
        [22.2814, 114.1610],
        [22.2786, 114.1610],
        [22.2786, 114.1578],
      ],
      description: '中環皇后大道中1號滙豐總行大廈高層大火 — 18/F 至 28/F 濃煙密佈，大量市民受困不同房間與樓層 (HSBC Main Building High-Rise Fire)',
    },
  },
  case2: {
    id: 'case2',
    label: '城門隧道雙向塌方及斷網 (Shing Mun Tunnels Collapse & Blackout)',
    disaster: {
      _id: 'hk-case2-shingmun-landslide',
      type: 'landslide',
      magnitude: null,
      severity: 5,
      lat: 22.3788,
      lng: 114.1587,
      radius_km: 2.8,
      zone_color: '#d97706',
      affected_zone: [
        [22.3832, 114.1365],
        [22.3822, 114.1600],
        [22.3802, 114.1855],
        [22.3760, 114.1850],
        [22.3766, 114.1595],
        [22.3788, 114.1365],
      ],
      description: '城門隧道荃灣及沙田雙向出入口同時發生嚴重山泥傾瀉塌方 — 巴士 49X/48X 及多輛私家車被困，通訊全面中斷 (Shing Mun Tunnels Dual-Portal Collapse — No Internet)',
    },
  },
  case3: {
    id: 'case3',
    label: '十號風球引發港島南區海嘯 (T10 Super Typhoon & South HK Tsunami)',
    typhoon: {
      _id: 'hk-case3-typhoon-t10',
      type: 'typhoon',
      magnitude: null,
      severity: 5,
      lat: 22.2800,
      lng: 114.1700,
      radius_km: 45,
      zone_color: '#7c3aed',
      affected_zone: null,
      description: '十號颶風信號 (T10) 生效 — 超強颱風吹襲香港，全港風力達颶風程度 (HKO Hurricane Signal No. 10 in force)',
    },
    tsunami: {
      _id: 'hk-case3-tsunami-south-hk',
      type: 'tsunami',
      magnitude: null,
      severity: 5,
      lat: 22.2320,
      lng: 114.1980,
      radius_km: 8.5,
      zone_color: '#0284c7',
      affected_zone: [
        [22.2630, 114.1270],
        [22.2535, 114.1430],
        [22.2515, 114.1560],
        [22.2510, 114.1720],
        [22.2485, 114.1890],
        [22.2410, 114.2010],
        [22.2320, 114.2170],
        [22.2440, 114.2420],
        [22.2260, 114.2620],
        [22.2030, 114.2360],
        [22.2080, 114.1920],
        [22.2240, 114.1480],
        [22.2420, 114.1240],
      ],
      description: '十號颶風引發海嘯警報 — 港島南區沿岸（香港仔、鴨脷洲、深水灣、淺水灣、赤柱、石澳）嚴重水浸及浪湧威脅 (T10-Induced Tsunami — South Hong Kong Island Coastal Zone)',
    },
  },
});

const FALLBACK_NAMES = [
  'Chan Tai Man', 'Wong Ka Yan', 'Lee Chun Kit', 'Cheung Hoi Ying', 'Lam Wai Ling',
  'Ng Siu Ming', 'Leung Ka Ho', 'Ho Cheuk Hei', 'Lau Tsz Ying', 'Tsang Man Wai',
  'Chow Yuk Ling', 'Yip Chi Keung', 'Mak Mei Ling', 'Tang Ho Yin', 'Fung Sze Wan',
  'Siu Kin Wah', 'Kwok Lai Fan', 'Yeung Tsz Chun', 'Tam Wing Yan', 'Choi Chun Ho',
  'Lui Hiu Tung', 'Yuen Ka Ming', 'Kwan Yee Man', 'Mok Pak Hei', 'To Sum Yi',
  'Hui Long Hin', 'Shum Cheuk Lam', 'Pang Lok Tin', 'Au Pui Yee', 'Tse Wing Hong',
  'Poon Wing Kei', 'So Ka Chun', 'Cheng Hiu Man', 'Fong Chi Wai', 'Ko Wing Hang',
  'Lo Chun Yu', 'Ma Siu Ling', 'Tsui Man Kit', 'Chiu Mei Kwan', 'Chu Ho Nam',
];

/** 12 collision-free indoor room slots per 3D floor plate (percentage x, y). */
const INDOOR_SLOTS = Object.freeze([
  { x: 16, y: 24, zone: 'West Conference Room' },
  { x: 34, y: 22, zone: 'North-West Office' },
  { x: 52, y: 24, zone: 'North Elevator Core' },
  { x: 70, y: 24, zone: 'North-East Office' },
  { x: 85, y: 28, zone: 'East Corner Suite' },
  { x: 18, y: 50, zone: 'West Stairwell' },
  { x: 39, y: 48, zone: 'Central Lobby' },
  { x: 61, y: 50, zone: 'East Open Office' },
  { x: 82, y: 54, zone: 'East Stairwell' },
  { x: 22, y: 76, zone: 'South-West Pantry' },
  { x: 50, y: 78, zone: 'South Atrium' },
  { x: 76, y: 76, zone: 'South-East Office' },
]);

/** Deterministic seeded pseudo-random helper so heatmaps look natural and reproducible. */
function seededRand(seed) {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function scatterOffset(seed, radiusLat, radiusLng) {
  const a = seededRand(seed * 3 + 1) * Math.PI * 2;
  const r = Math.sqrt(seededRand(seed * 3 + 2)); // denser toward cluster core like Opta/PL heatmaps
  return {
    dLat: Math.sin(a) * r * radiusLat,
    dLng: Math.cos(a) * r * radiusLng,
  };
}

/** Pick an existing user doc (never mutates users collection) or an in-memory fallback identity. */
function pickIdentity(existingUsers, idx, fallbackPrefix) {
  if (idx < existingUsers.length) {
    const u = existingUsers[idx];
    return {
      user_id: u._id,
      name: u.name || `Citizen ${idx + 1}`,
      phone: u.phone || null,
      personal_id: u.personal_id || null,
    };
  }
  const fallbackName = FALLBACK_NAMES[idx % FALLBACK_NAMES.length];
  return {
    user_id: `${fallbackPrefix}-${idx}`,
    name: `${fallbackName} #${idx + 1}`,
    phone: `+852699${String(10000 + idx).slice(-5)}`,
    personal_id: null,
  };
}

function makeReportDoc({
  id,
  identity,
  status,
  lat,
  lng,
  floor = null,
  floor_x = null,
  floor_y = null,
  floor_zone = null,
  medical_notes = null,
  severity = null,
  disaster_id = null,
  reported_by = 'self',
  reporter_name = null,
  user_type = 'mobile',
  source = 'app',
  relay_count = 0,
  created_at,
}) {
  const floorStr = floor != null && String(floor).trim() !== '' ? String(floor).trim() : null;
  const isProxy = reported_by === 'family';
  return {
    _id: id,
    id,
    name: identity.name,
    name_lower: String(identity.name || '').toLowerCase(),
    status,
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    floor: floorStr,
    floor_num: parseFloorNum(floorStr),
    floor_x: floor_x != null ? Number(floor_x) : null,
    floor_y: floor_y != null ? Number(floor_y) : null,
    floor_zone: floor_zone || null,
    medical_notes,
    severity,
    phone: identity.phone,
    personal_id: identity.personal_id,
    created_at,
    updated_at: created_at,
    relay_count,
    disaster_id,
    reported_by,
    reporter_name,
    user_type,
    source,
    user_id: isProxy ? null : identity.user_id,
    reported_for_user_id: isProxy ? identity.user_id : null,
  };
}

function makeHistoryDoc(report, changedBy) {
  return {
    _id: crypto.randomUUID(),
    report_id: report._id,
    old_status: null,
    new_status: report.status,
    changed_by: changedBy,
    changed_at: report.created_at,
  };
}

/**
 * Wipe emergency collections ONLY (preserving users, account_links,
 * device_push_tokens, and system_settings), populate ~240+ densely distributed
 * HK emergency reports across all 3 real-world scenarios (with 2 3D multi-floor
 * buildings: HSBC Main Building + Ap Lei Chau Coastal Tower), recompute TSP
 * inference + 250m heatmap, and broadcast live updates via io.
 */
async function replaceEmergencyData(db, { scenario = 'all', io = null } = {}) {
  const now = Date.now();
  const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
  const tenMinsAgo = new Date(now - 10 * 60 * 1000);

  // 1. Wipe emergency collections ONLY — NEVER touch users, account_links,
  //    device_push_tokens, or system_settings.
  await Promise.all(
    EMERGENCY_COLLECTIONS.map((col) => db.collection(col).deleteMany({}))
  );

  // 2. Read existing users to map realistic victims & reports onto real accounts.
  const existingUsers = await db.collection('users')
    .find({ role: { $ne: 'super_admin' } })
    .sort({ created_at: 1 })
    .limit(120)
    .toArray();
  const preservedUsersCount = await db.collection('users').countDocuments({});

  const includeCase1 = scenario === 'all' || scenario === 'case1';
  const includeCase2 = scenario === 'all' || scenario === 'case2';
  const includeCase3 = scenario === 'all' || scenario === 'case3';

  const disasters = [];
  const reports = [];
  const statusHistory = [];
  const missingCases = [];
  const incidents = [];
  const shelters = [];
  const aeds = [];
  const towers = [];
  const telemetry = [];

  let userIdx = 0;
  let seqSeed = 1;
  const nextUser = (prefix) => pickIdentity(existingUsers, userIdx++, prefix);

  // ── CASE 1: HSBC Main Building Fire & Central District (~90 reports) ─
  if (includeCase1) {
    const d1 = { ...HK_SCENARIOS.case1.disaster, started_at: now - 35 * 60 * 1000, ended_at: null, active: true };
    disasters.push(d1);

    const hsbcFloorPlans = [
      { floor: '32/F', count: 4,  statuses: ['awaiting_response', 'safe', 'safe', 'awaiting_response'], note: 'Refuge floor near upper roof access' },
      { floor: '28/F', count: 7,  statuses: ['need_help', 'need_help', 'injured', 'need_help', 'injured', 'need_help', 'missing'], note: 'Heavy smoke blocking escape stairwells' },
      { floor: '26/F', count: 6,  statuses: ['need_help', 'missing', 'injured', 'need_help', 'awaiting_response', 'missing'], note: 'Reduced visibility in corridor; awaiting evacuation' },
      { floor: '24/F', count: 10, statuses: ['need_help', 'need_help', 'injured', 'need_help', 'need_help', 'injured', 'need_help', 'missing', 'need_help', 'injured'], note: 'Main trapped office cluster — heavy smoke' },
      { floor: '22/F', count: 9,  statuses: ['need_help', 'injured', 'need_help', 'need_help', 'missing', 'injured', 'need_help', 'injured', 'need_help'], note: 'Smoke inhalation & heat near south wing' },
      { floor: '21/F', count: 8,  statuses: ['need_help', 'injured', 'need_help', 'injured', 'need_help', 'awaiting_response', 'need_help', 'injured'], note: 'Blocked by fire doors, needs breathing apparatus team' },
      { floor: '20/F', count: 10, statuses: ['need_help', 'need_help', 'need_help', 'injured', 'injured', 'need_help', 'need_help', 'injured', 'need_help', 'need_help'], note: 'Fire outbreak floor — urgent rescue required' },
      { floor: '18/F', count: 6,  statuses: ['injured', 'need_help', 'injured', 'awaiting_response', 'need_help', 'injured'], note: 'Smoke drifting down central atrium' },
      { floor: '15/F', count: 5,  statuses: ['awaiting_response', 'safe', 'awaiting_response', 'injured', 'safe'], note: 'Staging floor preparing evacuation down stairs' },
      { floor: '12/F', count: 4,  statuses: ['safe', 'safe', 'injured', 'safe'], note: 'Minor sprain during evacuation' },
      { floor: '3/F',  count: 3,  statuses: ['safe', 'safe', 'safe'], note: 'Cleared via escalator mezzanine' },
      { floor: 'G/F',  count: 5,  statuses: ['safe', 'safe', 'safe', 'safe', 'safe'], note: 'Evacuated safely to Queen\'s Rd Central plaza' },
    ];

    let c1Counter = 0;
    for (const fp of hsbcFloorPlans) {
      for (let i = 0; i < fp.count; i++) {
        c1Counter += 1;
        const id = `hk-c1-report-${String(c1Counter).padStart(3, '0')}`;
        const identity = nextUser('hsbc');
        const status = fp.statuses[i % fp.statuses.length];
        const isProxy = status === 'missing' && i % 2 === 0;
        const slot = INDOOR_SLOTS[(i + parseFloorNum(fp.floor)) % INDOOR_SLOTS.length];
        const off = scatterOffset(seqSeed++, 0.00028, 0.00028);

        const r = makeReportDoc({
          id,
          identity,
          status,
          lat: 22.2800 + off.dLat,
          lng: 114.1594 + off.dLng,
          floor: fp.floor,
          floor_x: Math.max(12, Math.min(88, slot.x + ((i % 3) - 1) * 3)),
          floor_y: Math.max(16, Math.min(84, slot.y + ((i % 2) === 0 ? -2 : 2))),
          floor_zone: `${fp.floor} · ${slot.zone}`,
          medical_notes: `${fp.note} (${slot.zone})`,
          severity: status === 'safe' ? 1 : status === 'need_help' ? 5 : 4,
          disaster_id: d1._id,
          reported_by: isProxy ? 'family' : 'self',
          reporter_name: isProxy ? 'Family Proxy (Central)' : null,
          user_type: isProxy ? 'web' : 'mobile',
          source: isProxy ? 'proxy' : 'app',
          created_at: now - (32 - (c1Counter % 20)) * 60 * 1000,
        });
        reports.push(r);
        statusHistory.push(makeHistoryDoc(r, isProxy ? 'family' : 'self'));
      }
    }

    // ~15 street-level people radiating around Central (smooth cool-to-hot gradient)
    const centralStreets = [
      { lat: 22.2809, lng: 114.1602, count: 4, status: 'injured', note: 'Statue Square triage area' },
      { lat: 22.2816, lng: 114.1586, count: 4, status: 'safe',    note: 'Chater Garden assembly point' },
      { lat: 22.2794, lng: 114.1579, count: 3, status: 'need_help', note: 'Des Voeux Rd Central smoke drift' },
      { lat: 22.2791, lng: 114.1620, count: 2, status: 'safe',    note: 'Admiralty walkway safe zone' },
      { lat: 22.2832, lng: 114.1566, count: 2, status: 'safe',    note: 'Sheung Wan evacuation fringe' },
    ];
    for (const st of centralStreets) {
      for (let i = 0; i < st.count; i++) {
        c1Counter += 1;
        const off = scatterOffset(seqSeed++, 0.0007, 0.0007);
        const r = makeReportDoc({
          id: `hk-c1-street-${c1Counter}`,
          identity: nextUser('ctr'),
          status: st.status,
          lat: st.lat + off.dLat,
          lng: st.lng + off.dLng,
          medical_notes: st.note,
          severity: st.status === 'safe' ? 1 : 4,
          disaster_id: d1._id,
          created_at: now - (25 - i) * 60 * 1000,
        });
        reports.push(r);
        statusHistory.push(makeHistoryDoc(r, 'self'));
      }
    }

    towers.push({
      tower_id: 'TOWER-CENTRAL-HSBC',
      name: 'Central / HSBC Main Building Cell',
      status: 'UP',
      lat: 22.2802,
      lng: 114.1592,
      scenario: 'case1',
      last_updated: new Date(now),
    });

    // 4 silent + 4 recent pings (50% < 70% threshold so silent ones stay HIGH_RISK_MISSING)
    for (let i = 0; i < 8; i++) {
      const off = scatterOffset(seqSeed++, 0.0012, 0.0012);
      telemetry.push({
        subscriber_token: nextUser('hsbc-tsp').user_id,
        tower_id: 'TOWER-CENTRAL-HSBC',
        timestamp: i < 4 ? twoHoursAgo : tenMinsAgo,
        lat: Number((22.2800 + off.dLat).toFixed(6)),
        lng: Number((114.1594 + off.dLng).toFixed(6)),
        connected: i >= 4,
      });
    }

    incidents.push({
      _id: 'hk-c1-cfr-hsbc',
      type: 'cardiac_arrest',
      lat: 22.2804,
      lng: 114.1598,
      address: 'Statue Square South outside HSBC Main Building, 1 Queen\'s Rd Central',
      is_public: true,
      notes: 'Evacuated citizen collapsed with smoke inhalation — CPR/AED support needed',
      source: '999_cad',
      status: 'active',
      created_at: now - 5 * 60 * 1000,
      updated_at: now - 5 * 60 * 1000,
    });

    shelters.push(
      { _id: 'sh-central-cityhall', name: 'HK City Hall Temporary Shelter', type: 'shelter', lat: 22.2820, lng: 114.1640, capacity: 450, current_count: 140, phone: '+85229212840', address: '5 Edinburgh Place, Central', source: 'government', disaster_id: d1._id, created_at: now, updated_at: now },
      { _id: 'sh-sheungwan-civic', name: 'Sheung Wan Civic Centre', type: 'shelter', lat: 22.2862, lng: 114.1497, capacity: 350, current_count: 85, phone: '+85228532678', address: '345 Queen\'s Rd Central, Sheung Wan', source: 'government', disaster_id: d1._id, created_at: now, updated_at: now },
      { _id: 'sh-qmh-hospital', name: 'Queen Mary Hospital A&E', type: 'hospital', lat: 22.2701, lng: 114.1314, capacity: 800, current_count: 420, phone: '+85222553838', address: '102 Pok Fu Lam Road', source: 'government', disaster_id: d1._id, created_at: now, updated_at: now },
    );

    aeds.push(
      { _id: 'aed-hsbc-plaza', name: 'HSBC Main Building — Ground Plaza', lat: 22.2801, lng: 114.1595, address: '1 Queen\'s Road Central', floor: 'G/F', available_hours: '24h', source: 'gov_registry', active: true, created_at: now },
      { _id: 'aed-statue-sq', name: 'Statue Square — Public Pavilion', lat: 22.2809, lng: 114.1602, address: 'Statue Square, Central', floor: 'G/F', available_hours: '24h', source: 'gov_registry', active: true, created_at: now },
      { _id: 'aed-mtr-central', name: 'MTR Central Station — Concourse', lat: 22.2819, lng: 114.1582, address: 'Central MTR Station', floor: 'Concourse', available_hours: 'Train service hours', source: 'gov_registry', active: true, created_at: now },
      { _id: 'aed-ifc-l1', name: 'IFC Mall — Level 1 Concierge', lat: 22.2851, lng: 114.1588, address: '8 Finance Street, Central', floor: 'L1', available_hours: '10:00–22:00', source: 'gov_registry', active: true, created_at: now },
      { _id: 'aed-admiralty', name: 'Admiralty Centre — Lobby', lat: 22.2790, lng: 114.1647, address: '18 Harcourt Road', floor: 'G/F', available_hours: '07:00–23:00', source: 'gov_registry', active: true, created_at: now },
    );
  }

  // ── CASE 2: Shing Mun Tunnels Dual-Portal Collapse (~70 reports) ─────
  if (includeCase2) {
    const d2 = { ...HK_SCENARIOS.case2.disaster, started_at: now - 38 * 60 * 1000, ended_at: null, active: true };
    disasters.push(d2);

    towers.push(
      { tower_id: 'TOWER-SM-WEST', name: 'Shing Mun Tunnel Tsuen Wan Portal (West)', status: 'DOWN', lat: 22.3813, lng: 114.1383, scenario: 'case2', last_updated: new Date(now) },
      { tower_id: 'TOWER-SM-MID',  name: 'Shing Mun Tunnel Underground Repeater',     status: 'DOWN', lat: 22.3788, lng: 114.1587, scenario: 'case2', last_updated: new Date(now) },
      { tower_id: 'TOWER-SM-EAST', name: 'Shing Mun Tunnel Sha Tin Portal (East)',    status: 'DOWN', lat: 22.3781, lng: 114.1838, scenario: 'case2', last_updated: new Date(now) },
    );

    const smTowers = [
      { id: 'TOWER-SM-WEST', lat: 22.3813, lng: 114.1383 },
      { id: 'TOWER-SM-MID',  lat: 22.3788, lng: 114.1587 },
      { id: 'TOWER-SM-EAST', lat: 22.3781, lng: 114.1838 },
    ];
    // 24 silent telemetry pings under 3 DOWN towers -> UNRESPONSIVE (Comm Blind Zone)
    for (let i = 0; i < 24; i++) {
      const tw = smTowers[i % smTowers.length];
      const off = scatterOffset(seqSeed++, 0.0020, 0.0040);
      telemetry.push({
        subscriber_token: nextUser('sm-tsp').user_id,
        tower_id: tw.id,
        timestamp: twoHoursAgo,
        lat: Number((tw.lat + off.dLat).toFixed(6)),
        lng: Number((tw.lng + off.dLng).toFixed(6)),
        connected: false,
      });
    }

    const tunnelClusters = [
      // Dense red core 1: Trapped KMB Bus 49X
      { lat: 22.3801, lng: 114.1475, rLat: 0.0007, rLng: 0.0014, count: 16, statuses: ['need_help', 'need_help', 'injured', 'need_help', 'injured', 'awaiting_response'], source: 'mesh', note: '[Mesh Relay] Trapped inside KMB Bus 49X (no internet)' },
      // Dense red core 2: Trapped KMB Bus 48X
      { lat: 22.3788, lng: 114.1615, rLat: 0.0007, rLng: 0.0016, count: 16, statuses: ['need_help', 'injured', 'need_help', 'need_help', 'injured', 'awaiting_response'], source: 'mesh', note: '[Mesh Relay] Trapped inside KMB Bus 48X near mid-tunnel' },
      // Tsuen Wan West Portal traffic jam
      { lat: 22.3813, lng: 114.1388, rLat: 0.0011, rLng: 0.0025, count: 14, statuses: ['need_help', 'awaiting_response', 'injured', 'safe', 'safe', 'missing'], source: 'mesh', note: '[Mesh Relay] Tsuen Wan West Portal blocked by landslide' },
      // Sha Tin East Portal rockfall
      { lat: 22.3782, lng: 114.1828, rLat: 0.0011, rLng: 0.0025, count: 14, statuses: ['need_help', 'injured', 'awaiting_response', 'missing', 'safe', 'need_help'], source: 'mesh', note: '[Mesh Relay] Sha Tin East Portal collapsed — vehicles trapped' },
    ];

    let c2Counter = 0;
    for (const cl of tunnelClusters) {
      for (let i = 0; i < cl.count; i++) {
        c2Counter += 1;
        const off = scatterOffset(seqSeed++, cl.rLat, cl.rLng);
        const status = cl.statuses[i % cl.statuses.length];
        const isProxy = status === 'missing';
        const r = makeReportDoc({
          id: `hk-c2-report-${String(c2Counter).padStart(3, '0')}`,
          identity: nextUser('sm'),
          status,
          lat: cl.lat + off.dLat,
          lng: cl.lng + off.dLng,
          medical_notes: cl.note,
          severity: status === 'safe' ? 1 : status === 'need_help' ? 5 : 4,
          disaster_id: d2._id,
          reported_by: isProxy ? 'family' : 'self',
          reporter_name: isProxy ? 'Family Proxy' : null,
          user_type: isProxy ? 'web' : 'mobile',
          source: isProxy ? 'proxy' : cl.source,
          relay_count: isProxy ? 0 : 2 + (i % 5),
          created_at: now - (35 - (c2Counter % 22)) * 60 * 1000,
        });
        reports.push(r);
        statusHistory.push(makeHistoryDoc(r, isProxy ? 'family' : 'mesh'));
      }
    }

    // 10 scattered private cars spanning the whole tunnel tube
    for (let i = 0; i < 10; i++) {
      c2Counter += 1;
      const frac = i / 9;
      const lat = 22.3812 + frac * (22.3781 - 22.3812) + (seededRand(seqSeed++) - 0.5) * 0.0005;
      const lng = 114.1395 + frac * (114.1815 - 114.1395);
      const status = i % 3 === 0 ? 'need_help' : i % 3 === 1 ? 'awaiting_response' : 'injured';
      const r = makeReportDoc({
        id: `hk-c2-car-${c2Counter}`,
        identity: nextUser('sm-car'),
        status,
        lat,
        lng,
        medical_notes: '[Mesh Relay] Private vehicle stopped inside Shing Mun Tunnel corridor',
        severity: 4,
        disaster_id: d2._id,
        source: 'mesh',
        relay_count: 1 + (i % 4),
        created_at: now - (30 - i) * 60 * 1000,
      });
      reports.push(r);
      statusHistory.push(makeHistoryDoc(r, 'mesh'));
    }

    missingCases.push(
      { _id: 'hk-c2-missing-1', report_id: null, name: 'Commuter on KMB 73X', notes: 'Last seen entering Tsuen Wan portal before landslide', last_seen_lat: 22.3813, last_seen_lng: 114.1383, case_status: 'active', opened_by: 'gov-token', created_at: now - 30 * 60 * 1000, updated_at: now - 30 * 60 * 1000 },
      { _id: 'hk-c2-missing-2', report_id: null, name: 'Driver — Private Van', notes: 'CCTV captured vehicle entering Sha Tin portal before rockfall', last_seen_lat: 22.3781, last_seen_lng: 114.1838, case_status: 'investigating', opened_by: 'gov-token', created_at: now - 28 * 60 * 1000, updated_at: now - 22 * 60 * 1000 },
      { _id: 'hk-c2-missing-3', report_id: null, name: 'Passenger — KMB 49X', notes: 'Family unable to reach after tunnel blackout', last_seen_lat: 22.3801, last_seen_lng: 114.1475, case_status: 'active', opened_by: 'gov-token', created_at: now - 24 * 60 * 1000, updated_at: now - 24 * 60 * 1000 },
    );

    shelters.push(
      { _id: 'sh-tsuenwan-townhall', name: 'Tsuen Wan Town Hall Shelter', type: 'shelter', lat: 22.3712, lng: 114.1139, capacity: 500, current_count: 190, phone: '+85224140144', address: '72 Tai Ho Road, Tsuen Wan', source: 'government', disaster_id: d2._id, created_at: now, updated_at: now },
      { _id: 'sh-hinkeng-hall', name: 'Hin Keng Community Centre', type: 'shelter', lat: 22.3649, lng: 114.1724, capacity: 320, current_count: 110, phone: '+85226953915', address: '5 Hin Keng Street, Tai Wai', source: 'government', disaster_id: d2._id, created_at: now, updated_at: now },
      { _id: 'sh-shatin-townhall', name: 'Sha Tin Town Hall Shelter', type: 'shelter', lat: 22.3813, lng: 114.1899, capacity: 600, current_count: 230, phone: '+85226942511', address: '1 Yuen Wo Road, Sha Tin', source: 'government', disaster_id: d2._id, created_at: now, updated_at: now },
      { _id: 'sh-pwh-hospital', name: 'Prince of Wales Hospital', type: 'hospital', lat: 22.3797, lng: 114.2016, capacity: 900, current_count: 480, phone: '+85235052211', address: '30–32 Ngan Shing Street, Sha Tin', source: 'government', disaster_id: d2._id, created_at: now, updated_at: now },
    );

    aeds.push(
      { _id: 'aed-sm-admin', name: 'Shing Mun Tunnels — Admin Building', lat: 22.3815, lng: 114.1391, address: 'Shing Mun Tunnel Toll Plaza, Tsuen Wan', floor: 'G/F', available_hours: '24h', source: 'gov_registry', active: true, created_at: now },
      { _id: 'aed-taiwai-mtr', name: 'Tai Wai MTR Station — Concourse', lat: 22.3730, lng: 114.1786, address: 'Tai Wai Station, Sha Tin', floor: 'Concourse', available_hours: 'Train service hours', source: 'gov_registry', active: true, created_at: now },
    );
  }

  // ── CASE 3: T10 Typhoon + South HK Island Tsunami (~95 reports + 3D Tower) ──
  if (includeCase3) {
    const dTyphoon = { ...HK_SCENARIOS.case3.typhoon, started_at: now - 38 * 60 * 1000, ended_at: null, active: true };
    const dTsunami = { ...HK_SCENARIOS.case3.tsunami, started_at: now - 32 * 60 * 1000, ended_at: null, active: true };
    disasters.push(dTyphoon, dTsunami);

    // 3 UP towers (4 silent + 3 recent = 57% < 70% mass-outage threshold) + 1 DOWN tower (Shek O)
    towers.push(
      { tower_id: 'TOWER-SOUTH-ABERDEEN', name: 'Aberdeen / Ap Lei Chau Cell', status: 'UP', lat: 22.2442, lng: 114.1552, scenario: 'case3', last_updated: new Date(now) },
      { tower_id: 'TOWER-SOUTH-REPULSE',  name: 'Repulse Bay / Deep Water Bay Cell', status: 'UP', lat: 22.2363, lng: 114.1973, scenario: 'case3', last_updated: new Date(now) },
      { tower_id: 'TOWER-SOUTH-STANLEY',  name: 'Stanley Peninsula Cell', status: 'UP', lat: 22.2192, lng: 114.2121, scenario: 'case3', last_updated: new Date(now) },
      { tower_id: 'TOWER-SOUTH-SHEKO',    name: 'Shek O Coastal Cell', status: 'DOWN', lat: 22.2312, lng: 114.2520, scenario: 'case3', last_updated: new Date(now) },
    );

    const upTowers = [
      { id: 'TOWER-SOUTH-ABERDEEN', lat: 22.2442, lng: 114.1552 },
      { id: 'TOWER-SOUTH-REPULSE',  lat: 22.2363, lng: 114.1973 },
      { id: 'TOWER-SOUTH-STANLEY',  lat: 22.2192, lng: 114.2121 },
    ];
    for (const tw of upTowers) {
      for (let i = 0; i < 6; i++) {
        const off = scatterOffset(seqSeed++, 0.0022, 0.0028);
        telemetry.push({
          subscriber_token: nextUser('sth-tsp').user_id,
          tower_id: tw.id,
          timestamp: i < 4 ? twoHoursAgo : tenMinsAgo,
          lat: Number((tw.lat + off.dLat).toFixed(6)),
          lng: Number((tw.lng + off.dLng).toFixed(6)),
          connected: i >= 4,
        });
      }
    }
    // 6 silent pings on Shek O DOWN tower -> UNRESPONSIVE
    for (let i = 0; i < 6; i++) {
      const off = scatterOffset(seqSeed++, 0.0018, 0.0022);
      telemetry.push({
        subscriber_token: nextUser('sheko-tsp').user_id,
        tower_id: 'TOWER-SOUTH-SHEKO',
        timestamp: twoHoursAgo,
        lat: Number((22.2312 + off.dLat).toFixed(6)),
        lng: Number((114.2520 + off.dLng).toFixed(6)),
        connected: false,
      });
    }

    // 2nd 3D Building: Ap Lei Chau Coastal Tower (22.2439, 114.1552) — ~42 people across 8 floors
    const alcFloorPlans = [
      { floor: '24/F', count: 3, statuses: ['safe', 'safe', 'safe'], note: 'Upper floor dry — residents sheltering safely' },
      { floor: '18/F', count: 4, statuses: ['safe', 'safe', 'safe', 'safe'], note: '1-Tap SMS confirmed safe on upper floor' },
      { floor: '12/F', count: 4, statuses: ['safe', 'awaiting_response', 'safe', 'safe'], note: 'Power flickering, waiting for storm update' },
      { floor: '8/F',  count: 4, statuses: ['awaiting_response', 'safe', 'missing', 'safe'], note: 'Elevator disabled due to ground flooding' },
      { floor: '3/F',  count: 5, statuses: ['injured', 'need_help', 'awaiting_response', 'injured', 'safe'], note: 'Water reaching stairwell landing' },
      { floor: '2/F',  count: 7, statuses: ['need_help', 'need_help', 'injured', 'need_help', 'injured', 'need_help', 'missing'], note: 'Storm surge flooding corridor — rescue boat requested' },
      { floor: '1/F',  count: 7, statuses: ['need_help', 'injured', 'need_help', 'need_help', 'injured', 'need_help', 'need_help'], note: 'Waist-deep floodwater inside podium apartments' },
      { floor: 'G/F',  count: 8, statuses: ['need_help', 'need_help', 'need_help', 'injured', 'need_help', 'injured', 'need_help', 'missing'], note: 'Tsunami wave hit ground lobby — urgent evacuation' },
    ];

    let c3Counter = 0;
    for (const fp of alcFloorPlans) {
      for (let i = 0; i < fp.count; i++) {
        c3Counter += 1;
        const status = fp.statuses[i % fp.statuses.length];
        const isProxy = status === 'missing';
        const slot = INDOOR_SLOTS[(i + parseFloorNum(fp.floor)) % INDOOR_SLOTS.length];
        const off = scatterOffset(seqSeed++, 0.00025, 0.00025);
        const r = makeReportDoc({
          id: `hk-c3-alc-${String(c3Counter).padStart(3, '0')}`,
          identity: nextUser('alc'),
          status,
          lat: 22.2439 + off.dLat,
          lng: 114.1552 + off.dLng,
          floor: fp.floor,
          floor_x: Math.max(12, Math.min(88, slot.x + ((i % 3) - 1) * 3)),
          floor_y: Math.max(16, Math.min(84, slot.y + ((i % 2) === 0 ? -2 : 2))),
          floor_zone: `${fp.floor} · ${slot.zone}`,
          medical_notes: `${fp.note} (${slot.zone})`,
          severity: status === 'safe' ? 1 : status === 'need_help' ? 5 : 4,
          disaster_id: dTsunami._id,
          reported_by: isProxy ? 'family' : 'self',
          reporter_name: isProxy ? 'Family Proxy (Ap Lei Chau)' : null,
          user_type: isProxy ? 'web' : 'mobile',
          source: isProxy ? 'proxy' : status === 'safe' ? '1-tap-sms' : 'app',
          created_at: now - (30 - (c3Counter % 18)) * 60 * 1000,
        });
        reports.push(r);
        statusHistory.push(makeHistoryDoc(r, isProxy ? 'family' : r.source));
      }
    }

    // ~53 coastal reports spread across South HK Island polygon for dense Premier League-style heatmap
    const coastalClusters = [
      { lat: 22.2478, lng: 114.1548, rLat: 0.0022, rLng: 0.0030, count: 12, statuses: ['need_help', 'injured', 'need_help', 'awaiting_response', 'safe'], source: 'app', note: 'Aberdeen Promenade storm surge flooding' },
      { lat: 22.2192, lng: 114.2116, rLat: 0.0020, rLng: 0.0028, count: 14, statuses: ['need_help', 'need_help', 'injured', 'awaiting_response', 'missing', 'safe'], source: 'app', note: 'Stanley Market & waterfront coastal surge' },
      { lat: 22.2365, lng: 114.1972, rLat: 0.0022, rLng: 0.0030, count: 8,  statuses: ['injured', 'awaiting_response', 'safe', 'need_help'], source: '1-tap-sms', note: 'Repulse Bay beachfront wave inundation' },
      { lat: 22.2452, lng: 114.1844, rLat: 0.0018, rLng: 0.0024, count: 4,  statuses: ['need_help', 'safe', 'awaiting_response', 'safe'], source: 'app', note: 'Deep Water Bay low-lying road flooded' },
      { lat: 22.2485, lng: 114.1695, rLat: 0.0024, rLng: 0.0032, count: 6,  statuses: ['safe', 'safe', 'awaiting_response', 'injured'], source: 'app', note: 'Wong Chuk Hang inland evacuation zone' },
      { lat: 22.2314, lng: 114.2518, rLat: 0.0020, rLng: 0.0026, count: 6,  statuses: ['need_help', 'injured', 'awaiting_response'], source: 'mesh', note: '[Mesh Relay] Shek O / Big Wave Bay road blocked' },
      { lat: 22.2575, lng: 114.1325, rLat: 0.0020, rLng: 0.0026, count: 3,  statuses: ['safe', 'safe', 'safe'], source: '1-tap-sms', note: 'Pok Fu Lam / Cyberport high-ground safe' },
    ];

    for (const cc of coastalClusters) {
      for (let i = 0; i < cc.count; i++) {
        c3Counter += 1;
        const off = scatterOffset(seqSeed++, cc.rLat, cc.rLng);
        const status = cc.statuses[i % cc.statuses.length];
        const isProxy = status === 'missing';
        const r = makeReportDoc({
          id: `hk-c3-coast-${String(c3Counter).padStart(3, '0')}`,
          identity: nextUser('sth'),
          status,
          lat: cc.lat + off.dLat,
          lng: cc.lng + off.dLng,
          medical_notes: cc.note,
          severity: status === 'safe' ? 1 : status === 'need_help' ? 5 : 4,
          disaster_id: dTsunami._id,
          reported_by: isProxy ? 'family' : 'self',
          reporter_name: isProxy ? 'Family Proxy (South HK)' : null,
          user_type: isProxy ? 'web' : 'mobile',
          source: isProxy ? 'proxy' : cc.source,
          relay_count: cc.source === 'mesh' ? 2 + (i % 4) : 0,
          created_at: now - (28 - (c3Counter % 20)) * 60 * 1000,
        });
        reports.push(r);
        statusHistory.push(makeHistoryDoc(r, isProxy ? 'family' : r.source));
      }
    }

    incidents.push({
      _id: 'hk-c3-cfr-stanley',
      type: 'cardiac_arrest',
      lat: 22.2192,
      lng: 114.2102,
      address: 'Stanley Plaza Waterfront, 23 Carmel Road, Stanley',
      is_public: true,
      notes: 'Cardiac arrest during coastal surge evacuation — CPR/AED needed',
      source: '999_cad',
      status: 'active',
      created_at: now - 8 * 60 * 1000,
      updated_at: now - 8 * 60 * 1000,
    });

    shelters.push(
      { _id: 'sh-aberdeen-sports', name: 'Aberdeen Sports Centre Shelter', type: 'shelter', lat: 22.2484, lng: 114.1558, capacity: 400, current_count: 210, phone: '+85225558909', address: '203 Aberdeen Main Road', source: 'government', disaster_id: dTsunami._id, created_at: now, updated_at: now },
      { _id: 'sh-apleichau-hall', name: 'Ap Lei Chau Community Hall', type: 'shelter', lat: 22.2439, lng: 114.1544, capacity: 300, current_count: 145, phone: '+85225540075', address: '8 Hung Shing Street, Ap Lei Chau', source: 'government', disaster_id: dTsunami._id, created_at: now, updated_at: now },
      { _id: 'sh-stanley-hall', name: 'Stanley Community Hall', type: 'shelter', lat: 22.2188, lng: 114.2109, capacity: 250, current_count: 98, phone: '+85228132750', address: '6 Stanley Market Road', source: 'government', disaster_id: dTsunami._id, created_at: now, updated_at: now },
      { _id: 'sh-wahkwai-hall', name: 'Wah Kwai Community Centre', type: 'shelter', lat: 22.2504, lng: 114.1394, capacity: 320, current_count: 120, phone: '+85225380085', address: '3 Wah Kwai Road, Pok Fu Lam', source: 'government', disaster_id: dTsunami._id, created_at: now, updated_at: now },
    );

    aeds.push(
      { _id: 'aed-stanley-plaza', name: 'Stanley Plaza — Ground Atrium', lat: 22.2190, lng: 114.2098, address: '23 Carmel Road, Stanley', floor: 'G/F', available_hours: '24h', source: 'gov_registry', active: true, created_at: now },
      { _id: 'aed-aberdeen-msb', name: 'Aberdeen Municipal Services Building', lat: 22.2486, lng: 114.1552, address: '203 Aberdeen Main Road', floor: 'G/F', available_hours: '07:00–23:00', source: 'gov_registry', active: true, created_at: now },
      { _id: 'aed-repulse-pulse', name: 'The Pulse — Repulse Bay Concierge', lat: 22.2367, lng: 114.1977, address: '28 Beach Road, Repulse Bay', floor: 'L2', available_hours: '10:00–22:00', source: 'gov_registry', active: true, created_at: now },
    );
  }

  const ops = [];
  if (disasters.length)     ops.push(db.collection('disasters').insertMany(disasters));
  if (reports.length)       ops.push(db.collection('reports').insertMany(reports));
  if (statusHistory.length) ops.push(db.collection('status_history').insertMany(statusHistory));
  if (missingCases.length)  ops.push(db.collection('missing_person_cases').insertMany(missingCases));
  if (incidents.length)     ops.push(db.collection('incidents').insertMany(incidents));
  if (shelters.length)      ops.push(db.collection('shelters').insertMany(shelters));
  if (aeds.length)          ops.push(db.collection('aed_locations').insertMany(aeds));
  if (towers.length)        ops.push(db.collection('tsp_towers').insertMany(towers));
  if (telemetry.length)     ops.push(db.collection('tsp_telemetry').insertMany(telemetry));
  await Promise.all(ops);

  await computeStatuses();
  await updateHeatmap();

  const dangerGrids = await db.collection('danger_grid_cache').countDocuments({ danger_score: { $gt: 0 } });

  if (io) {
    for (const d of disasters) {
      const { _id, ...rest } = d;
      await realtimeService.broadcastDisasterAlert(io, { id: _id, ...rest });
    }
    await realtimeService.broadcastStats(io);
  }

  return {
    scenario,
    preservedUsersCount,
    disasters: disasters.length,
    reports: reports.length,
    statusHistory: statusHistory.length,
    missingCases: missingCases.length,
    incidents: incidents.length,
    shelters: shelters.length,
    aeds: aeds.length,
    towers: towers.length,
    telemetry: telemetry.length,
    dangerGrids,
  };
}

module.exports = {
  EMERGENCY_COLLECTIONS,
  HK_SCENARIOS,
  replaceEmergencyData,
};
