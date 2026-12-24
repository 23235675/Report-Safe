<template>
  <div class="danger-zone-sidebar">
    <!-- 4-Tab Control Bar (Ops | Present | Timeline | Forecast) -->
    <div class="dz-tab-bar">
      <button
        type="button"
        :class="['dz-tab', { active: activeTab === 'ops' }]"
        @click="selectTab('ops')"
      >
        <span>Ops</span>
        <span
          v-if="opsAlertCount > 0 && activeTab !== 'ops'"
          :class="['dz-alert-badge', opsAlertSeverity === 'critical' ? 'ab-crit' : 'ab-warn']"
        >
          {{ opsAlertCount }}
        </span>
      </button>
      <button
        type="button"
        :class="['dz-tab', { active: activeTab === 'present' }]"
        @click="selectTab('present')"
      >
        Present
      </button>
      <button
        type="button"
        :class="['dz-tab', { active: activeTab === 'timeline' }]"
        @click="selectTab('timeline')"
      >
        Timeline
      </button>
      <button
        type="button"
        :class="['dz-tab', { active: activeTab === 'forecast' }]"
        @click="selectTab('forecast')"
      >
        Forecast
      </button>
    </div>

    <!-- Shared Active Disaster Selector across all 4 tabs -->
    <div v-if="disasters.length > 0 && activeTab !== 'ops'" class="dz-disaster-bar">
      <label class="dz-dis-lbl">Disaster:</label>
      <select v-model="selectedDisasterId" class="dz-dis-select">
        <option v-for="d in disasters" :key="d.id" :value="d.id">
          {{ (d.type || 'crisis').toUpperCase() }} ({{ d.id.slice(0, 8) }})
        </option>
      </select>
    </div>

    <!-- TAB 1: OPS (Existing Frontline + Quadrant + High-Risk Clusters) -->
    <div v-show="activeTab === 'ops'" class="dz-tab-pane">
      <FrontlineTriggerPanel :token="token" @confirmed="onCandidateConfirmed" />
      <CrisisQuadrantPanel
        ref="quadrantPanelRef"
        :token="token"
        :disaster-id="selectedDisasterId"
        @update:disaster-id="onDisasterSelected"
      />
      <div class="form-title">HIGH-RISK CLUSTERS · {{ clusters.length }}</div>
      <div class="floor-filter-bar">
        <label>2.5D Floor Filter (optional)</label>
        <div class="floor-inputs">
          <input v-model="floorFrom" type="number" placeholder="From (e.g. 1)" class="floor-input" />
          <span>–</span>
          <input v-model="floorTo" type="number" placeholder="To (e.g. 10)" class="floor-input" />
        </div>
      </div>
      <div class="cyber-queue-stack">
        <div v-for="cluster in clusters" :key="cluster.id" class="cyber-list-row cyber-queue-item" :title="cluster.id" @click="onClusterClick(cluster)">
          <div class="row-flex-meta">
            <strong>{{ formatGridLabel(cluster.id) }}</strong>
            <span :class="['severity', cluster.severity.toLowerCase()]">{{ cluster.severity }}</span>
          </div>
          <div class="row-flex-desc" style="display: flex; justify-content: space-between; align-items: center;">
            <span>Score: {{ cluster.reportCount }} | {{ cluster.status || 'ACTIVE' }}</span>
            <button class="clear-btn" @click.stop="clearZone(cluster.id)">Clear Zone</button>
          </div>
          <div v-if="cluster.counts" class="formula-mini">
            D:{{ cluster.counts.distress || 0 }} · M:{{ cluster.counts.missing || 0 }} · P:{{ cluster.counts.proxy || 0 }} · S:{{ cluster.counts.safe || 0 }}
          </div>
          <div v-if="cluster.floorSummary && cluster.floorSummary.length" class="floor-tags">
            <span
              v-for="f in cluster.floorSummary"
              :key="f.floor_num"
              class="floor-tag"
              :class="floorTagClass(f)"
            >
              {{ f.floor }} {{ floorTagLabel(f) }}
            </span>
          </div>
        </div>
        <div v-if="clusters.length === 0" class="cyber-empty-notice">No high-risk clusters detected.</div>
      </div>
    </div>

    <!-- TAB 2: PRESENT (Situational Summary + PDPO Roster Drill-Down) -->
    <div v-if="activeTab === 'present'" class="dz-tab-pane">
      <SituationalSummaryPanel :disaster-id="selectedDisasterId" :token="token" :summary-data="summaryData" />
    </div>

    <!-- TAB 3: TIMELINE (Past Snapshots + Replay Scrubber) -->
    <div v-if="activeTab === 'timeline'" class="dz-tab-pane">
      <TimelineScrubberPanel :disaster-id="selectedDisasterId" :token="token" />
    </div>

    <!-- TAB 4: FORECAST (+15m / +30m Spatiotemporal Predictor) -->
    <div v-if="activeTab === 'forecast'" class="dz-tab-pane">
      <ForecastPanel :disaster-id="selectedDisasterId" :token="token" />
    </div>
  </div>
</template>

<script setup>
import { ref, watch, onMounted, onUnmounted } from 'vue';
import { clearDangerZone, getDisasters } from '../../api.js';
import { useSocket } from '../../socket.js';
import { useGovForecastOverlay } from '../../composables/useGovForecastOverlay.js';
import CrisisQuadrantPanel from './CrisisQuadrantPanel.vue';
import FrontlineTriggerPanel from './FrontlineTriggerPanel.vue';
import SituationalSummaryPanel from './SituationalSummaryPanel.vue';
import TimelineScrubberPanel from './TimelineScrubberPanel.vue';
import ForecastPanel from './ForecastPanel.vue';

const props = defineProps({
  clusters: {
    type: Array,
    default: () => [],
  },
  token: {
    type: String,
    default: '',
  },
  summaryData: {
    type: Object,
    default: null,
  },
  initialTab: {
    type: String,
    default: '',
  },
});

const emit = defineEmits(['select', 'cleared']);

const { clearGovOverlay } = useGovForecastOverlay();
const {
  onTriggerCandidate,
  onSignalAutoActivated,
  onDisasterQuadrantChanged,
  onDisasterDeactivated,
} = useSocket();

const activeTab = ref(props.initialTab || 'ops');
watch(() => props.initialTab, (next) => {
  if (next && ['ops', 'present', 'timeline', 'forecast'].includes(next)) {
    activeTab.value = next;
  }
});
const disasters = ref([]);
const selectedDisasterId = ref('');
const opsAlertCount = ref(0);
const opsAlertSeverity = ref('warn'); // 'warn' | 'critical'

const floorFrom = ref('');
const floorTo = ref('');
const quadrantPanelRef = ref(null);

let stopCand = null;
let stopAuto = null;
let stopQuad = null;
let stopDeact = null;

function selectTab(tab) {
  activeTab.value = tab;
  if (tab === 'ops') {
    opsAlertCount.value = 0;
    opsAlertSeverity.value = 'warn';
  }
}

async function loadDisasters() {
  try {
    const res = await getDisasters();
    disasters.value = Array.isArray(res?.disasters) ? res.disasters : [];
    if (disasters.value.length > 0) {
      if (!disasters.value.some((d) => d.id === selectedDisasterId.value)) {
        selectedDisasterId.value = disasters.value[0].id;
      }
    } else {
      selectedDisasterId.value = '';
    }
  } catch {
    /* non-fatal; Ops panels also handle errors */
  }
}

function bumpOpsAlert(severity) {
  if (activeTab.value === 'ops') return;
  opsAlertCount.value += 1;
  if (severity === 'critical') opsAlertSeverity.value = 'critical';
}

function onCandidateConfirmed() {
  quadrantPanelRef.value?.refresh?.();
  loadDisasters();
}

function onClusterClick(cluster) {
  emit('select', cluster);
}

async function clearZone(tileId) {
  const hasFloors = floorFrom.value !== '' && floorTo.value !== '';
  const scopeDesc = hasFloors ? `floors ${floorFrom.value}F–${floorTo.value}F in zone ${tileId}` : `zone ${tileId}`;
  if (!confirm(`Are you sure you want to clear ${scopeDesc}? This will downgrade active emergencies inside it.`)) return;
  try {
    const opts = hasFloors ? { floor_from: Number(floorFrom.value), floor_to: Number(floorTo.value) } : {};
    const res = await clearDangerZone(tileId, props.token, opts);
    if (res && res.ok !== false) {
      emit('cleared', tileId);
      alert('Zone cleared successfully.');
    } else {
      alert('Failed to clear zone: ' + (res.error || 'Unknown error'));
    }
  } catch (err) {
    alert('Error clearing zone: ' + (err.message || 'Unknown error'));
    console.error(err);
  }
}

function formatGridLabel(gridId) {
  const m = String(gridId || '').match(/^(?:grid_|Grid\s*)?(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)$/i);
  if (!m) return String(gridId || '—');
  return `${Number(m[1]).toFixed(3)}°N, ${Number(m[2]).toFixed(3)}°E`;
}

function floorTagClass(f) {
  if (f.distress > 0) return 'ft-red';
  if (f.missing > 0) return 'ft-amber';
  if (f.rescued > 0) return 'ft-blue';
  return 'ft-green';
}

function floorTagLabel(f) {
  if (f.distress > 0) return `(${f.distress} SOS)`;
  if (f.missing > 0) return `(${f.missing} miss)`;
  if (f.rescued > 0) return '(Rescued)';
  return '(Safe)';
}

function onDisasterSelected(id) {
  if (id && id !== selectedDisasterId.value) {
    selectedDisasterId.value = id;
  }
}

watch(selectedDisasterId, () => {
  clearGovOverlay();
});

watch(() => props.token, (tok) => {
  if (tok) loadDisasters();
});

onMounted(() => {
  loadDisasters();
  stopCand = onTriggerCandidate(() => bumpOpsAlert('warn'));
  stopAuto = onSignalAutoActivated(() => {
    bumpOpsAlert('critical');
    loadDisasters();
  });
  stopQuad = onDisasterQuadrantChanged((payload) => {
    if (payload?.classification?.override_drift?.severity === 'CRITICAL') {
      bumpOpsAlert('critical');
    }
  });
  stopDeact = onDisasterDeactivated(() => {
    loadDisasters();
  });
});

onUnmounted(() => {
  clearGovOverlay();
  if (stopCand) { stopCand(); stopCand = null; }
  if (stopAuto) { stopAuto(); stopAuto = null; }
  if (stopQuad) { stopQuad(); stopQuad = null; }
  if (stopDeact) { stopDeact(); stopDeact = null; }
});
</script>

<style scoped>
.danger-zone-sidebar {
  display: flex;
  flex-direction: column;
  height: 100%;
  gap: 8px;
}
.dz-tab-bar {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 2px;
  background: #f4f5f6;
  padding: 2px;
  border: 1px solid #e2e4e8;
  border-radius: 1px;
}
.dz-tab {
  position: relative;
  border: 0;
  background: transparent;
  padding: 5px 4px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  font-weight: 700;
  color: #52525b;
  border-radius: 1px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
}
.dz-tab.active {
  background: #0d0d0d;
  color: #ffffff;
  border-radius: 1px;
}
.dz-alert-badge {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 800;
  padding: 0 4px;
  border-radius: 1px;
  color: #ffffff;
  line-height: 14px;
}
.ab-crit { background: #ef4444; }
.ab-warn { background: #ef4444; }
.dz-disaster-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  background: #f8f9fa;
  border: 1px solid #e2e4e8;
  border-radius: 1px;
}
.dz-dis-lbl { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; font-weight: 700; color: #475569; }
.dz-dis-select {
  flex: 1;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  padding: 2px 4px;
  border: 1px solid #d1d5db;
  border-radius: 1px;
  background: #ffffff;
}
.dz-tab-pane {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}
.form-title {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  font-weight: 700;
  color: #475569;
  letter-spacing: 0.04em;
  margin-bottom: 6px;
}
.cyber-list-row {
  padding: 6px 8px;
  border-bottom: 1px solid #e2e4e8;
  border-left: 4px solid #dc2626;
  cursor: pointer;
  background: #ffffff;
  font-variant-numeric: tabular-nums;
}
.cyber-list-row:hover {
  background: #f4f5f6;
}
.row-flex-meta {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11px;
  color: #0f172a;
}
.severity {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 800;
  padding: 1px 4px;
  border-radius: 1px;
  text-transform: uppercase;
}
.severity.critical { background: transparent; color: #ef4444; }
.severity.high { background: transparent; color: #ef4444; }
.severity.medium { background: transparent; color: #52525b; }
.row-flex-desc {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  color: #475569;
  margin-top: 3px;
}
.clear-btn {
  background: #0d0d0d;
  color: #ffffff;
  border: 1px solid #0d0d0d;
  padding: 2px 6px;
  border-radius: 1px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 700;
  cursor: pointer;
}
.clear-btn:hover { background: #dc2626; border-color: #dc2626; }
.floor-filter-bar { margin-bottom: 6px; padding: 5px 7px; background: #f8f9fa; border: 1px solid #e2e4e8; border-radius: 1px; }
.floor-filter-bar label { display: block; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9px; font-weight: 700; color: #475569; margin-bottom: 4px; }
.floor-inputs { display: flex; align-items: center; gap: 4px; }
.floor-input { width: 100%; padding: 3px 6px; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 10px; border: 1px solid #d1d5db; border-radius: 1px; background: #ffffff; }
.formula-mini { font-size: 9px; color: #475569; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; margin-top: 3px; }
.floor-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
.floor-tag { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; padding: 0; border-radius: 0; font-weight: 800; border: none; background: transparent; }
.ft-red { color: #ef4444; }
.ft-amber { color: #ef4444; }
.ft-blue { color: #52525b; }
.ft-green { color: #52525b; }
</style>
