<script setup>
import { ref, computed, watch } from 'vue';
import MapLibreMap from '../MapLibreMap.vue';
import Building3DViewer from './Building3DViewer.vue';

const props = defineProps({
  disasters:      { type: Array, default: () => [] },
  reports:        { type: Array, default: () => [] },
  dangerGrids:    { type: Array, default: () => [] },
  inferredStates: { type: Array, default: () => [] },
  users:          { type: Array, default: () => [] },
});

const emit = defineEmits(['synced', 'log']);

const BUILDINGS = {
  hsbc: {
    id: 'hsbc',
    label: 'Case 1: HSBC Main Building (Central)',
    address: "1 Queen's Rd Central · HSBC Main Building",
    lat: 22.2800,
    lng: 114.1594,
    disasterId: 'hk-case1-hsbc-fire',
    floors: [32, 28, 26, 24, 22, 21, 20, 18, 15, 12, 3, 0],
    defaultFloor: 24,
  },
  alc: {
    id: 'alc',
    label: 'Case 3: Ap Lei Chau Coastal Tower (South HK)',
    address: 'Ap Lei Chau Waterfront · Coastal Tower',
    lat: 22.2439,
    lng: 114.1552,
    disasterId: 'hk-case3-tsunami-south-hk',
    floors: [24, 18, 12, 8, 3, 2, 1, 0],
    defaultFloor: 2,
  },
};

const MAP_CASES = {
  all: {
    id: 'all',
    label: 'All 3 Cases',
    bounds: [[22.203, 114.124], [22.388, 114.262]],
    pad: 0.08,
  },
  case1: {
    id: 'case1',
    label: 'Case 1: HSBC',
    disasterId: 'hk-case1-hsbc-fire',
    center: [22.2800, 114.1594],
    zoom: 16,
    buildingKey: 'hsbc',
  },
  case2: {
    id: 'case2',
    label: 'Case 2: Shing Mun Tunnel',
    disasterId: 'hk-case2-shingmun-landslide',
    bounds: [[22.3745, 114.1345], [22.3845, 114.1875]],
    pad: 0.12,
  },
  case3: {
    id: 'case3',
    label: 'Case 3: South HK Island',
    disasterId: 'hk-case3-tsunami-south-hk',
    bounds: [[22.203, 114.124], [22.263, 114.262]],
    pad: 0.08,
    buildingKey: 'alc',
  },
};

const REQUIRED_DISASTER_IDS = [
  'hk-case1-hsbc-fire',
  'hk-case2-shingmun-landslide',
  'hk-case3-tsunami-south-hk',
];

const selectedBuildingKey = ref('hsbc');
const activeMapCase       = ref('all');
const pendingGridCase     = ref('');
const selectedGridId      = ref('');
const selectedFloor       = ref(24);
const selectedPersonId    = ref('');
const showGridOverlay     = ref(false);
const clearFrom           = ref(0);
const clearTo             = ref(15);
const busy                = ref(false);
const mapRef              = ref(null);

const activeBuilding = computed(() => BUILDINGS[selectedBuildingKey.value] || BUILDINGS.hsbc);

const caseCounts = computed(() => {
  let case1 = 0;
  let case2 = 0;
  let case3 = 0;
  for (const r of props.reports) {
    if (r.disaster_id === 'hk-case1-hsbc-fire') case1 += 1;
    else if (r.disaster_id === 'hk-case2-shingmun-landslide') case2 += 1;
    else if (r.disaster_id === 'hk-case3-tsunami-south-hk') case3 += 1;
  }
  return { all: props.reports.length, case1, case2, case3 };
});

function pickGridForCase(caseKey) {
  const grids = props.dangerGrids || [];
  if (grids.length === 0) return null;
  if (caseKey === 'case1') {
    return grids.find(
      (g) => Math.abs((g.center_lat || 0) - 22.2800) < 0.005 && Math.abs((g.center_lng || 0) - 114.1594) < 0.005
    ) || null;
  }
  if (caseKey === 'case2') {
    const matches = grids.filter((g) => (g.center_lat || 0) > 22.35);
    if (matches.length === 0) return null;
    return matches.reduce((best, g) => ((g.danger_score || 0) > (best.danger_score || 0) ? g : best), matches[0]);
  }
  if (caseKey === 'case3') {
    const matches = grids.filter((g) => (g.center_lat || 0) < 22.265);
    if (matches.length === 0) return null;
    return matches.reduce((best, g) => ((g.danger_score || 0) > (best.danger_score || 0) ? g : best), matches[0]);
  }
  return null;
}

function syncBuildingState(key) {
  const b = BUILDINGS[key];
  if (!b) return;
  selectedBuildingKey.value = key;
  selectedFloor.value = b.defaultFloor;
  selectedPersonId.value = '';
  clearFrom.value = 0;
  clearTo.value = key === 'hsbc' ? 15 : 2;
}

function frameMapCase(caseKey) {
  const cfg = MAP_CASES[caseKey] || MAP_CASES.all;
  if (cfg.bounds) {
    mapRef.value?.fitBounds(cfg.bounds, cfg.pad);
  } else if (cfg.center) {
    mapRef.value?.flyTo(cfg.center[0], cfg.center[1], cfg.zoom, true);
  }
}

async function switchMapCase(caseKey) {
  const cfg = MAP_CASES[caseKey] || MAP_CASES.all;
  activeMapCase.value = caseKey;

  if (cfg.buildingKey) {
    syncBuildingState(cfg.buildingKey);
  }

  const presentIds = new Set(props.disasters.map((d) => d.id));
  const needsAutoLoad = caseKey === 'all'
    ? REQUIRED_DISASTER_IDS.some((id) => !presentIds.has(id))
    : Boolean(cfg.disasterId && !presentIds.has(cfg.disasterId));

  if (needsAutoLoad) {
    busy.value = true;
    pendingGridCase.value = caseKey;
    try {
      const res = await fetch('/api/admin/demo/load-scenario', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario: 'all' }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      emit('log', 'Auto-loaded all 3 HK cases so Tunnel & South HK heatmap data are live');
      emit('synced');
    } catch (err) {
      pendingGridCase.value = '';
      emit('log', `Auto-load failed: ${err.message}`, false);
    } finally {
      busy.value = false;
    }
  } else {
    const matchedGrid = pickGridForCase(caseKey);
    if (matchedGrid) selectedGridId.value = matchedGrid.grid_id;
  }

  frameMapCase(caseKey);
}

watch(
  () => props.dangerGrids,
  () => {
    if (!pendingGridCase.value) return;
    const matchedGrid = pickGridForCase(pendingGridCase.value);
    if (matchedGrid) {
      selectedGridId.value = matchedGrid.grid_id;
      pendingGridCase.value = '';
    }
  }
);

function switchBuilding(key) {
  syncBuildingState(key);
  const b = BUILDINGS[key];
  activeMapCase.value = key === 'hsbc' ? 'case1' : 'case3';
  const matchedGrid = props.dangerGrids.find(
    (g) => Math.abs((g.center_lat || 0) - b.lat) < 0.004 && Math.abs((g.center_lng || 0) - b.lng) < 0.004
  );
  if (matchedGrid) selectedGridId.value = matchedGrid.grid_id;
  mapRef.value?.flyTo(b.lat, b.lng, 16, true);
}

const buildingReports = computed(() => {
  const b = activeBuilding.value;
  return props.reports.filter(
    (r) =>
      typeof r.floor_num === 'number' &&
      typeof r.lat === 'number' &&
      typeof r.lng === 'number' &&
      Math.abs(r.lat - b.lat) < 0.004 &&
      Math.abs(r.lng - b.lng) < 0.004
  );
});

const buildingGrid = computed(() => {
  const b = activeBuilding.value;
  const byCoords = props.dangerGrids.find(
    (g) =>
      Math.abs((g.center_lat || 0) - b.lat) < 0.004 &&
      Math.abs((g.center_lng || 0) - b.lng) < 0.004
  );
  return byCoords || props.dangerGrids[0] || null;
});

watch(buildingGrid, (g) => {
  if (g && !selectedGridId.value) selectedGridId.value = g.grid_id;
}, { immediate: true });

const activeGrid = computed(() =>
  props.dangerGrids.find((g) => g.grid_id === selectedGridId.value) || buildingGrid.value
);

function locateGrid(grid) {
  if (!grid) return;
  if (Array.isArray(grid.bounds) && grid.bounds.length >= 2) {
    mapRef.value?.fitBounds(grid.bounds, 0.85);
  } else if (typeof grid.center_lat === 'number' && typeof grid.center_lng === 'number') {
    mapRef.value?.flyTo(grid.center_lat, grid.center_lng, 16, true);
  }
  const lat = grid.center_lat ?? 0;
  const lng = grid.center_lng ?? 0;
  if (lat > 22.35) activeMapCase.value = 'case2';
  else if (lat < 22.265) activeMapCase.value = 'case3';
  else activeMapCase.value = 'case1';

  if (Math.abs(lat - 22.2800) < 0.005 && Math.abs(lng - 114.1594) < 0.005) {
    syncBuildingState('hsbc');
  } else if (Math.abs(lat - 22.2439) < 0.005 && Math.abs(lng - 114.1552) < 0.005) {
    syncBuildingState('alc');
  }
}

function onGridSelectChange() {
  locateGrid(activeGrid.value);
}

function onMapGridClick(gridId) {
  selectedGridId.value = gridId;
  const matched = props.dangerGrids.find((g) => g.grid_id === gridId);
  if (matched) locateGrid(matched);
}

const formulaCounts = computed(() => {
  const c = activeGrid.value?.counts;
  return {
    distress: c?.distress ?? 0,
    missing:  c?.missing ?? 0,
    proxy:    c?.proxy ?? 0,
    safe:     c?.safe ?? 0,
  };
});

const rawScore = computed(() =>
  10 * formulaCounts.value.distress +
  5 * formulaCounts.value.missing +
  8 * formulaCounts.value.proxy -
  2 * formulaCounts.value.safe
);

const finalScore = computed(() => Math.max(0, Math.round(activeGrid.value?.danger_score ?? rawScore.value)));

const heatmapPoints = computed(() =>
  props.dangerGrids
    .filter((g) => g.danger_score > 0)
    .map((g) => ({ lat: g.weighted_lat ?? g.center_lat, lng: g.weighted_lng ?? g.center_lng, weight: g.danger_score }))
);

const floorRows = computed(() =>
  activeBuilding.value.floors.map((num) => {
    const label = num === 0 ? 'G/F' : `${num}/F`;
    const list = buildingReports.value.filter((r) => r.floor_num === num);
    let tone = 'empty';
    if (list.some((r) => ['need_help', 'injured', 'awaiting_response'].includes(r.status))) tone = 'red';
    else if (list.some((r) => ['missing', 'potentially_missing', 'verified_missing'].includes(r.status))) tone = 'amber';
    else if (list.some((r) => r.status === 'rescued')) tone = 'blue';
    else if (list.some((r) => r.status === 'safe')) tone = 'green';
    return { num, label, reports: list, tone };
  })
);

const selectedFloorRow = computed(() =>
  floorRows.value.find((f) => f.num === selectedFloor.value) || floorRows.value[0]
);

function onSelectPerson(report) {
  selectedPersonId.value = report.id;
}

async function addFloorReport(status, source = 'app') {
  busy.value = true;
  const b = activeBuilding.value;
  const label = selectedFloor.value === 0 ? 'G/F' : `${selectedFloor.value}/F`;
  const user = props.users[Math.floor(Math.random() * Math.max(props.users.length, 1))];
  try {
    const res = await fetch('/api/admin/demo/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: user?.id || null,
        name: user?.name ? `${user.name} (${label})` : `Demo Citizen ${label}`,
        status,
        floor: label,
        floor_num: selectedFloor.value,
        lat: b.lat + (Math.random() - 0.5) * 0.0003,
        lng: b.lng + (Math.random() - 0.5) * 0.0003,
        source,
        reported_by: source === 'proxy' ? 'family' : 'self',
        user_type: source === 'proxy' ? 'web' : 'mobile',
        disaster_id: b.disasterId,
        medical_notes: `Added on ${label} (${status})`,
      }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    emit('log', `Added ${status.toUpperCase()} (${source}) on ${b.id.toUpperCase()} ${label} -> 3D building & heatmap updated`);
    emit('synced');
  } catch (err) {
    emit('log', `Failed to add report: ${err.message}`, false);
  } finally {
    busy.value = false;
  }
}

async function clearZone(withFloors) {
  const tileId = activeGrid.value?.grid_id;
  if (!tileId) {
    emit('log', 'Select a 250m grid first.', false);
    return;
  }
  busy.value = true;
  try {
    const res = await fetch('/api/admin/demo/clear-zone', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tileId,
        ...(withFloors ? { floor_from: Number(clearFrom.value), floor_to: Number(clearTo.value) } : {}),
        notes: withFloors
          ? `Rescuer cleared floors ${clearFrom.value}F–${clearTo.value}F`
          : 'Rescuer cleared entire 250m grid',
      }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    emit('log', `Grid ${tileId} -> ${json.data.status} (${json.data.rescuedCount} report(s) marked rescued)`);
    emit('synced');
  } catch (err) {
    emit('log', `Clearance failed: ${err.message}`, false);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="tab-wrap">
    <div class="top-split">
      <!-- Embedded Live Premier League-Style KDE Heatmap + 250m Grid Toggle -->
      <div class="card map-card">
        <div class="card-head">
          <h3>Live GPS-Aligned Density Heatmap (Blue → Red)</h3>
          <div class="map-actions">
            <label class="grid-toggle">
              <input v-model="showGridOverlay" type="checkbox" />
              <span>Show 250m Grid Overlay</span>
            </label>
          </div>
        </div>
        <div class="case-switcher">
          <button
            class="case-btn all"
            :class="{ active: activeMapCase === 'all' }"
            :disabled="busy"
            @click="switchMapCase('all')"
          >
            All 3 Cases ({{ caseCounts.all }})
          </button>
          <button
            class="case-btn case1"
            :class="{ active: activeMapCase === 'case1' }"
            :disabled="busy"
            @click="switchMapCase('case1')"
          >
            Case 1: HSBC ({{ caseCounts.case1 }})
          </button>
          <button
            class="case-btn case2"
            :class="{ active: activeMapCase === 'case2' }"
            :disabled="busy"
            @click="switchMapCase('case2')"
          >
            Case 2: Shing Mun Tunnel ({{ caseCounts.case2 }})
          </button>
          <button
            class="case-btn case3"
            :class="{ active: activeMapCase === 'case3' }"
            :disabled="busy"
            @click="switchMapCase('case3')"
          >
            Case 3: South HK Island ({{ caseCounts.case3 }})
          </button>
        </div>
        <div class="mini-map-box">
          <MapLibreMap
            ref="mapRef"
            :reports="reports"
            :disasters="disasters.filter((d) => d.active !== false)"
            :heatmap-data="heatmapPoints"
            :grid-cells="dangerGrids"
            :inferred-states="inferredStates"
            :show-heatmap="true"
            :show-grid-overlay="showGridOverlay"
            :selected-grid-id="selectedGridId"
            @grid-click="onMapGridClick"
          />
        </div>
      </div>

      <!-- Live Formula Breakdown -->
      <div class="card formula-card">
        <div class="card-head">
          <h3>250m Danger Score Formula</h3>
          <span class="status-badge" :class="(activeGrid?.status || 'ACTIVE').toLowerCase()">
            {{ activeGrid?.status || 'NO GRID' }}
          </span>
        </div>

        <div class="grid-select-lbl">
          <span>Selected 250m Grid Cell</span>
          <div class="grid-select-row">
            <select v-model="selectedGridId" @change="onGridSelectChange">
              <option v-for="g in dangerGrids" :key="g.grid_id" :value="g.grid_id">
                {{ g.grid_id }} — Score {{ Math.round(g.danger_score) }} ({{ g.status || 'ACTIVE' }})
              </option>
            </select>
            <button type="button" class="btn-locate" :disabled="!activeGrid" @click="locateGrid(activeGrid)">
              Locate
            </button>
          </div>
        </div>

        <div class="formula-line">
          <span class="f-term red">+10 × Distress ({{ formulaCounts.distress }})</span>
          <span class="f-op">+</span>
          <span class="f-term amber">+5 × Missing ({{ formulaCounts.missing }})</span>
          <span class="f-op">+</span>
          <span class="f-term purple">+8 × Proxy ({{ formulaCounts.proxy }})</span>
          <span class="f-op">−</span>
          <span class="f-term green">2 × Safe ({{ formulaCounts.safe }})</span>
        </div>

        <div class="score-result">
          <div>
            <div class="score-sub">Raw calculation: {{ rawScore }} (minimum capped at 0)</div>
            <div class="score-big">{{ finalScore }}</div>
          </div>
          <div class="score-tag" :class="finalScore > 50 ? 'crit' : finalScore > 0 ? 'warn' : 'safe'">
            {{ finalScore > 50 ? 'CRITICAL' : finalScore > 20 ? 'HIGH RISK' : finalScore > 0 ? 'ACTIVE' : 'CLEARED' }}
          </div>
        </div>

        <div class="quick-hint">
          Heatmap colors align directly to real citizen GPS (Blue/Cyan = low density, Green/Yellow = medium, Orange/Red = hot rescue clusters). Toggle <strong>Show 250m Grid Overlay</strong> to compare grids with density.
        </div>
      </div>
    </div>

    <!-- Dual 3D Building Selector + Interactive Viewer -->
    <div class="card">
      <div class="card-head">
        <h3>Interactive 3D Multi-Floor Building ({{ buildingReports.length }} people inside)</h3>
        <div class="bld-switcher">
          <button :class="{ active: selectedBuildingKey === 'hsbc' }" @click="switchBuilding('hsbc')">
            Case 1: HSBC Main Building (Central)
          </button>
          <button :class="{ active: selectedBuildingKey === 'alc' }" @click="switchBuilding('alc')">
            Case 3: Ap Lei Chau Tower (South HK)
          </button>
        </div>
      </div>

      <div class="building-layout">
        <Building3DViewer
          :floors="floorRows"
          :selected-floor="selectedFloor"
          :building-name="activeBuilding.address"
          :selected-person-id="selectedPersonId"
          @select-floor="selectedFloor = $event"
          @select-person="onSelectPerson"
        />

        <!-- Selected Floor Inspector & Rescuer Controls -->
        <div class="floor-controls">
          <div class="ctrl-box">
            <div class="ctrl-title">
              Selected Floor: <strong>{{ selectedFloorRow?.label }}</strong>
              <span class="muted"> ({{ selectedFloorRow?.reports.length || 0 }} people)</span>
            </div>
            <div v-if="!selectedFloorRow || selectedFloorRow.reports.length === 0" class="floor-empty-box">
              No people currently reported on this floor.
            </div>
            <div v-else class="inspector-list">
              <div
                v-for="r in selectedFloorRow.reports"
                :key="r.id"
                class="inspector-row"
                :class="{ highlight: selectedPersonId === r.id }"
                @click="selectedPersonId = r.id"
              >
                <div class="ins-top">
                  <strong>{{ r.name }}</strong>
                  <span class="person-chip" :class="r.status">{{ r.status }}</span>
                </div>
                <div v-if="r.floor_zone" class="ins-zone">📍 {{ r.floor_zone }}</div>
                <div v-if="r.medical_notes" class="ins-note">{{ r.medical_notes }}</div>
              </div>
            </div>
          </div>

          <div class="ctrl-box">
            <div class="ctrl-title">Add Report on {{ selectedFloorRow?.label }}</div>
            <div class="btn-grid">
              <button class="btn-red" :disabled="busy" @click="addFloorReport('need_help', 'app')">+ Need Help (+10)</button>
              <button class="btn-amber" :disabled="busy" @click="addFloorReport('missing', 'app')">+ Missing (+5)</button>
              <button class="btn-purple" :disabled="busy" @click="addFloorReport('missing', 'proxy')">+ Family Proxy (+8)</button>
              <button class="btn-green" :disabled="busy" @click="addFloorReport('safe', 'app')">+ Report Safe (−2)</button>
            </div>
          </div>

          <div class="ctrl-box rescuer-box">
            <div class="ctrl-title">Rescuer Cleanup Controls (Syncs to /gov)</div>
            <div class="range-row">
              <label>From <input v-model.number="clearFrom" type="number" /></label>
              <label>To <input v-model.number="clearTo" type="number" /></label>
              <button class="btn-blue" :disabled="busy" @click="clearZone(true)">
                Clear Floors {{ clearFrom }}F–{{ clearTo }}F
              </button>
            </div>
            <p class="tiny-note">
              Partial clearance marks only the chosen floors as <strong>rescued</strong> (blue) and keeps remaining red floors active in 3D and on the heatmap!
            </p>
            <button class="btn-dark full" :disabled="busy" @click="clearZone(false)">
              Clear Entire 250m Grid (Set Score = 0 / CLEARED)
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tab-wrap { display: flex; flex-direction: column; gap: 12px; }
.top-split { display: grid; grid-template-columns: 1.25fr 1fr; gap: 12px; }
.card { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px; }
.card-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.card-head h3 { margin: 0; font-size: 13.5px; color: #0f172a; }
.map-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.case-switcher { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.case-btn { background: #f1f5f9; color: #334155; border: 1.5px solid #cbd5e1; padding: 5px 9px; font-size: 11px; border-radius: 6px; font-weight: 700; transition: 0.15s; }
.case-btn:hover:not(:disabled) { border-color: #1B4D3E; }
.case-btn.all.active { background: #1B4D3E; color: #fff; border-color: #1B4D3E; }
.case-btn.case1.active { background: #dc2626; color: #fff; border-color: #dc2626; }
.case-btn.case2.active { background: #d97706; color: #fff; border-color: #d97706; }
.case-btn.case3.active { background: #0284c7; color: #fff; border-color: #0284c7; }
.grid-toggle { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 700; color: #334155; cursor: pointer; background: #f1f5f9; padding: 3px 7px; border-radius: 5px; }
.mini-map-box { height: 320px; border-radius: 8px; overflow: hidden; border: 1px solid #e2e8f0; }
.grid-select-lbl { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: #475569; margin-bottom: 10px; }
.grid-select-row { display: flex; gap: 6px; align-items: center; }
.grid-select-row select { flex: 1; min-width: 0; padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 12px; }
.btn-locate { background: #0284c7; color: #fff; padding: 6px 10px; font-size: 11.5px; border-radius: 6px; font-weight: 700; white-space: nowrap; }
.formula-line { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin-bottom: 10px; }
.f-term { padding: 4px 7px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.f-term.red { background: #fee2e2; color: #991b1b; }
.f-term.amber { background: #fef3c7; color: #92400e; }
.f-term.purple { background: #f3e8ff; color: #6b21a8; }
.f-term.green { background: #dcfce7; color: #166534; }
.f-op { font-weight: 800; color: #64748b; }
.score-result { display: flex; justify-content: space-between; align-items: center; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 8px; }
.score-sub { font-size: 11px; color: #64748b; }
.score-big { font-size: 32px; font-weight: 900; color: #0f172a; line-height: 1.1; }
.score-tag { padding: 5px 10px; border-radius: 6px; font-size: 11px; font-weight: 800; }
.score-tag.crit { background: #dc2626; color: #fff; }
.score-tag.warn { background: #f59e0b; color: #fff; }
.score-tag.safe { background: #16a34a; color: #fff; }
.status-badge { font-size: 10px; font-weight: 800; padding: 3px 7px; border-radius: 10px; background: #e2e8f0; color: #1e293b; }
.status-badge.active { background: #fee2e2; color: #b91c1c; }
.status-badge.partially_cleared { background: #dbeafe; color: #1d4ed8; }
.status-badge.cleared { background: #dcfce7; color: #166534; }
.quick-hint { font-size: 11px; color: #475569; line-height: 1.4; }
.bld-switcher { display: flex; gap: 6px; flex-wrap: wrap; }
.bld-switcher button { background: #f1f5f9; color: #334155; border: 1.5px solid #cbd5e1; padding: 5px 10px; font-size: 11px; border-radius: 6px; }
.bld-switcher button.active { background: #1B4D3E; color: #fff; border-color: #1B4D3E; }
.building-layout { display: grid; grid-template-columns: 1.45fr 1fr; gap: 12px; align-items: start; }
.floor-controls { display: flex; flex-direction: column; gap: 10px; }
.ctrl-box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
.ctrl-title { font-size: 12px; color: #0f172a; }
.inspector-list { display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto; }
.inspector-row { background: #fff; border: 1.5px solid #e2e8f0; border-radius: 6px; padding: 6px 8px; font-size: 11px; cursor: pointer; }
.inspector-row.highlight { border-color: #0284c7; background: #f0f9ff; }
.ins-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
.ins-zone { font-size: 10.5px; font-weight: 700; color: #0369a1; margin-top: 2px; }
.ins-note { color: #64748b; font-size: 10px; margin-top: 2px; }
.floor-empty-box { font-size: 11px; color: #94a3b8; padding: 6px 0; }
.person-chip { font-size: 10px; padding: 2px 6px; border-radius: 4px; font-weight: 700; color: #fff; background: #475569; }
.person-chip.need_help, .person-chip.injured { background: #dc2626; }
.person-chip.awaiting_response, .person-chip.missing { background: #d97706; }
.person-chip.rescued { background: #2563eb; }
.person-chip.safe { background: #16a34a; }
.btn-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.range-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; }
.range-row input { width: 52px; padding: 5px; border: 1px solid #cbd5e1; border-radius: 5px; margin-left: 4px; }
.tiny-note { margin: 0; font-size: 11px; color: #475569; line-height: 1.4; }
.muted { font-size: 11px; color: #64748b; }
button { cursor: pointer; border: none; border-radius: 6px; font-weight: 700; padding: 7px 10px; font-size: 11.5px; }
button:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-xs { background: #e2e8f0; color: #0f172a; padding: 4px 8px; font-size: 11px; }
.btn-red { background: #dc2626; color: #fff; }
.btn-amber { background: #d97706; color: #fff; }
.btn-purple { background: #7c3aed; color: #fff; }
.btn-green { background: #16a34a; color: #fff; }
.btn-blue { background: #2563eb; color: #fff; }
.btn-dark { background: #0f172a; color: #fff; }
.full { width: 100%; }
@media (max-width: 1100px) {
  .top-split, .building-layout { grid-template-columns: 1fr; }
}
</style>
