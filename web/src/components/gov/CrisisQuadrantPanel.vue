<template>
  <div class="quadrant-panel">
    <div class="qp-header">
      <span class="qp-title">2×2 CRISIS QUADRANT</span>
      <select
        v-if="disasters.length > 1"
        v-model="selectedDisasterId"
        class="qp-select"
        @change="loadClassification"
      >
        <option v-for="d in disasters" :key="d.id" :value="d.id">
          {{ d.type.toUpperCase() }} ({{ d.id.slice(0, 8) }})
        </option>
      </select>
      <span v-else-if="selectedDisaster" class="qp-tag">
        {{ selectedDisaster.type.toUpperCase() }}
      </span>
    </div>

    <div v-if="!selectedDisaster" class="qp-empty">
      No active disaster to classify.
    </div>

    <div v-else-if="classification" class="qp-body">
      <!-- Drift Alert Banner -->
      <div
        v-if="classification.override_drift?.detected"
        :class="['qp-drift', classification.override_drift.severity === 'CRITICAL' ? 'drift-critical' : 'drift-warning']"
      >
        <div class="qp-drift-head">
          <strong>{{ classification.override_drift.severity }} DRIFT</strong>
          <span>Auto: {{ classification.override_drift.auto_quadrant }}</span>
        </div>
        <div class="qp-drift-reason">
          {{ classification.override_drift.reasons[0] }}
        </div>
      </div>

      <!-- 2x2 Matrix Grid -->
      <div class="qp-grid">
        <div
          v-for="cell in QUADRANTS"
          :key="cell.id"
          :class="['qp-cell', cell.cls, { active: classification.quadrant === cell.id }]"
        >
          <div class="qp-cell-id">{{ cell.label }}</div>
          <div class="qp-cell-sub">{{ cell.sub }}</div>
        </div>
      </div>

      <!-- Independent Per-Axis Override Controls -->
      <div class="qp-controls">
        <div class="qp-ctrl-row">
          <span class="qp-ctrl-label">
            Axis A (Threat):
            <strong>{{ classification.life_threat ? 'LETHAL' : 'NON-LETHAL' }}</strong>
            <em v-if="classification.manual_override?.life_threat !== null && classification.manual_override?.life_threat !== undefined" class="qp-lock">LOCK</em>
          </span>
          <button
            class="qp-btn"
            :disabled="busy"
            @click="toggleAxisA"
          >
            {{ classification.life_threat ? 'Set Non-Lethal' : 'Set Lethal' }}
          </button>
        </div>

        <div class="qp-ctrl-row">
          <span class="qp-ctrl-label">
            Axis B (Net):
            <strong>{{ classification.connectivity === 'DEGRADED_OFFLINE' ? 'OFFLINE' : 'ONLINE' }}</strong>
            <em v-if="classification.manual_override?.connectivity" class="qp-lock">LOCK</em>
          </span>
          <button
            class="qp-btn"
            :disabled="busy"
            @click="toggleAxisB"
          >
            {{ classification.connectivity === 'DEGRADED_OFFLINE' ? 'Set Online' : 'Set Offline' }}
          </button>
        </div>

        <div v-if="classification.manual_override" class="qp-ctrl-row">
          <span class="qp-ctrl-hint">Manual override active</span>
          <button class="qp-btn qp-btn-clear" :disabled="busy" @click="clearOverrides">
            Reset Auto
          </button>
        </div>
      </div>

      <!-- Compact Breakdown -->
      <div v-if="breakdownItems.length" class="qp-breakdown">
        <div v-for="(item, idx) in breakdownItems" :key="idx" class="qp-bd-row">
          <span class="qp-bd-factor">{{ item.factor }}:</span> {{ item.detail }}
        </div>
      </div>

      <!-- Recent History -->
      <div v-if="recentHistory.length" class="qp-history">
        <div class="qp-hist-title">RECENT TRANSITIONS</div>
        <div v-for="(h, idx) in recentHistory" :key="idx" class="qp-hist-row">
          <span>{{ h.from || 'INIT' }} → {{ h.to }}</span>
          <span class="qp-hist-time">{{ formatTime(h.at) }}</span>
        </div>
      </div>
    </div>

    <div v-if="errorMsg" class="qp-error">{{ errorMsg }}</div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { getDisasters, getDisasterClassification, patchDisasterClassification } from '../../api.js';
import { useSocket } from '../../socket.js';

const QUADRANTS = [
  { id: 'CASE_1', label: 'C1 · LETHAL', sub: 'Online', cls: 'c1' },
  { id: 'CASE_2', label: 'C2 · LETHAL', sub: 'Offline/Mesh', cls: 'c2' },
  { id: 'CASE_3', label: 'C3 · TRAPPED', sub: 'Online', cls: 'c3' },
  { id: 'CASE_4', label: 'C4 · TRAPPED', sub: 'Offline/Mesh', cls: 'c4' },
];

const props = defineProps({
  token: {
    type: String,
    default: '',
  },
  disasterId: {
    type: String,
    default: '',
  },
});

const emit = defineEmits(['update:disasterId']);

const disasters = ref([]);
const selectedDisasterId = ref(props.disasterId || '');
const classification = ref(null);
const history = ref([]);
const busy = ref(false);
const errorMsg = ref('');

const selectedDisaster = computed(() =>
  disasters.value.find((d) => d.id === selectedDisasterId.value) || null
);

const breakdownItems = computed(() => {
  const bd = classification.value?.breakdown;
  if (!bd) return [];
  return [...(bd.axis_a || []), ...(bd.axis_b || [])].slice(0, 4);
});

const recentHistory = computed(() =>
  [...history.value].slice(-3).reverse()
);

function formatTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return d.toTimeString().slice(0, 8);
}

async function loadDisasters() {
  try {
    const res = await getDisasters();
    disasters.value = Array.isArray(res?.disasters) ? res.disasters : [];
    if (disasters.value.length > 0) {
      if (!disasters.value.some((d) => d.id === selectedDisasterId.value)) {
        selectedDisasterId.value = disasters.value[0].id;
      }
      await loadClassification();
    } else {
      selectedDisasterId.value = '';
      classification.value = null;
      history.value = [];
    }
  } catch (err) {
    errorMsg.value = err.message || 'Failed to load disasters';
  }
}

async function loadClassification() {
  if (!selectedDisasterId.value || !props.token) return;
  try {
    errorMsg.value = '';
    const res = await getDisasterClassification(selectedDisasterId.value, props.token);
    classification.value = res?.data?.classification || null;
    history.value = Array.isArray(res?.data?.quadrant_history) ? res.data.quadrant_history : [];
  } catch (err) {
    errorMsg.value = err.message || 'Failed to load classification';
  }
}

async function applyOverride(payload) {
  if (!selectedDisasterId.value || !props.token) return;
  busy.value = true;
  errorMsg.value = '';
  try {
    const res = await patchDisasterClassification(selectedDisasterId.value, payload, props.token);
    classification.value = res?.data?.classification || classification.value;
    history.value = Array.isArray(res?.data?.quadrant_history) ? res.data.quadrant_history : history.value;
  } catch (err) {
    errorMsg.value = err.message || 'Override failed';
  } finally {
    busy.value = false;
  }
}

function toggleAxisA() {
  if (!classification.value) return;
  applyOverride({
    life_threat: !classification.value.life_threat,
    reason: 'Commander manual Axis A override',
  });
}

function toggleAxisB() {
  if (!classification.value) return;
  const nextConn = classification.value.connectivity === 'DEGRADED_OFFLINE' ? 'ONLINE' : 'DEGRADED_OFFLINE';
  applyOverride({
    connectivity: nextConn,
    reason: 'Commander manual Axis B override',
  });
}

function clearOverrides() {
  applyOverride({ clear_all: true, reason: 'Commander restored auto classification' });
}

const { registerGov, onDisasterQuadrantChanged, onDisasterDeactivated } = useSocket();
let stopGovReg = null;
let stopQuadrantListener = null;
let stopDeactivatedListener = null;

function bindGovSocket(tok) {
  if (stopGovReg) { stopGovReg(); stopGovReg = null; }
  if (tok) {
    stopGovReg = registerGov(tok);
  }
}

watch(() => props.disasterId, (nextId) => {
  if (nextId && nextId !== selectedDisasterId.value) {
    selectedDisasterId.value = nextId;
    loadClassification();
  }
});

watch(selectedDisasterId, (nextId) => {
  if (nextId !== props.disasterId) {
    emit('update:disasterId', nextId);
  }
});

watch(() => props.token, (newTok) => {
  bindGovSocket(newTok);
  if (newTok) loadDisasters();
});

onMounted(() => {
  bindGovSocket(props.token);
  stopQuadrantListener = onDisasterQuadrantChanged((payload) => {
    if (!payload || !payload.disaster_id) return;
    const known = disasters.value.some((d) => d.id === payload.disaster_id);
    if (!known || !selectedDisasterId.value) {
      loadDisasters();
      return;
    }
    if (payload.disaster_id !== selectedDisasterId.value) return;
    if (payload.classification) classification.value = payload.classification;
    if (payload.history_entry) {
      history.value = [...history.value, payload.history_entry].slice(-50);
    }
  });
  stopDeactivatedListener = onDisasterDeactivated(() => {
    loadDisasters();
  });
  loadDisasters();
});

onUnmounted(() => {
  if (stopGovReg) stopGovReg();
  if (stopQuadrantListener) stopQuadrantListener();
  if (stopDeactivatedListener) stopDeactivatedListener();
});

defineExpose({ refresh: loadDisasters });
</script>

<style scoped>
.quadrant-panel {
  border-bottom: 1px solid #e2e4e8;
  padding-bottom: 10px;
  margin-bottom: 10px;
  font-family: 'Inter', 'PingFang HK', 'Noto Sans TC', system-ui, sans-serif;
}
.qp-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 6px;
}
.qp-title {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  font-weight: 700;
  color: #111318;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.qp-tag {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 700;
  background: transparent;
  color: #4b5563;
  padding: 0;
  letter-spacing: 0.04em;
}
.qp-tag::before { content: '['; }
.qp-tag::after { content: ']'; }
.qp-select {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  padding: 2px 5px;
  border: 1px solid #c5c9d1;
  border-radius: 1px;
  background: #ffffff;
  color: #111318;
}
.qp-empty {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #6b7280;
  padding: 6px 0;
}
.qp-drift {
  padding: 6px 8px;
  border-radius: 0;
  margin-bottom: 6px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  border: 1px solid #e2e4e8;
  border-left-width: 3px;
}
.drift-critical {
  background: #fef2f2;
  border-left-color: #c81e1e;
  color: #991b1b;
}
.drift-warning {
  background: #fffbeb;
  border-left-color: #b45309;
  color: #92400e;
}
.qp-drift-head {
  display: flex;
  justify-content: space-between;
  margin-bottom: 2px;
}
.qp-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0;
  border: 1px solid #e2e4e8;
  margin-bottom: 8px;
}
.qp-cell {
  padding: 6px;
  border-radius: 0;
  border-right: 1px solid #e2e4e8;
  border-bottom: 1px solid #e2e4e8;
  background: #f8f9fa;
  opacity: 0.5;
  text-align: left;
  border-left: 3px solid transparent;
}
.qp-cell:nth-child(2n) { border-right: none; }
.qp-cell:nth-child(n+3) { border-bottom: none; }
.qp-cell.active {
  opacity: 1;
  font-weight: 700;
  background: #ffffff;
}
.qp-cell.c1.active { background: #fef2f2; border-left-color: #c81e1e; color: #991b1b; }
.qp-cell.c2.active { background: #141414; border-left-color: #ef4444; color: #f5f5f5; }
.qp-cell.c3.active { background: #fffbeb; border-left-color: #b45309; color: #92400e; }
.qp-cell.c4.active { background: #fff7ed; border-left-color: #c2410c; color: #9a3412; }
.qp-cell-id {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  font-weight: 700;
}
.qp-cell-sub {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  opacity: 0.85;
}
.qp-controls {
  display: flex;
  flex-direction: column;
  gap: 0;
  margin-bottom: 6px;
  border-top: 1px solid #e2e4e8;
}
.qp-ctrl-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  padding: 5px 0;
  border-bottom: 1px solid #e2e4e8;
}
.qp-ctrl-label { color: #374151; }
.qp-ctrl-hint { color: #6b7280; }
.qp-lock {
  margin-left: 4px;
  font-style: normal;
  font-size: 9px;
  color: #111318;
  font-weight: 700;
}
.qp-lock::before { content: '['; }
.qp-lock::after { content: ']'; }
.qp-btn {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 3px 7px;
  border: 1px solid #c5c9d1;
  border-radius: 1px;
  background: #ffffff;
  color: #111318;
  cursor: pointer;
}
.qp-btn:hover { background: #f4f5f6; border-color: #0d0d0d; }
.qp-btn-clear {
  border-color: #c81e1e;
  color: #c81e1e;
}
.qp-btn-clear:hover {
  background: #fef2f2;
}
.qp-breakdown {
  background: #f8f9fa;
  border: 1px solid #e2e4e8;
  border-radius: 0;
  padding: 5px 7px;
  margin-bottom: 6px;
}
.qp-bd-row {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  color: #4b5563;
  line-height: 1.4;
}
.qp-bd-factor {
  font-weight: 700;
  color: #111318;
}
.qp-history {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #4b5563;
}
.qp-hist-title {
  font-size: 9px;
  font-weight: 700;
  color: #6b7280;
  letter-spacing: 0.08em;
  margin-bottom: 3px;
}
.qp-hist-row {
  display: flex;
  justify-content: space-between;
  font-variant-numeric: tabular-nums;
  font-size: 9.5px;
  padding: 2px 0;
  border-bottom: 1px solid #f0f1f4;
}
.qp-hist-time { color: #6b7280; }
.qp-error {
  margin-top: 4px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #c81e1e;
}
</style>
