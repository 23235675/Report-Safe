<template>
  <div class="sit-panel">
    <div class="sit-head">
      <span class="sit-title">SITUATION</span>
      <button type="button" class="sit-refresh" :disabled="loading" @click="loadSummary">
        {{ loading ? '…' : 'Refresh' }}
      </button>
    </div>

    <div v-if="!disasterId" class="sit-empty">No active disaster selected.</div>
    <div v-else-if="errorMsg" class="sit-error">{{ errorMsg }}</div>

    <template v-else-if="summary">
      <!-- People Breakdown (Exact Partition) -->
      <div class="sit-section-label" title="Deduplicated headcount across Direct, Proxy, and TSP tiers (zero double-count)">PEOPLE IN ZONE</div>
      <div class="sit-kpi-grid">
        <button type="button" class="sit-kpi kpi-total" @click="openRoster('all', '')">
          <span class="kpi-val">{{ summary.headcounts.total_in_zone }}</span>
          <span class="kpi-lbl">Total</span>
        </button>
        <button type="button" class="sit-kpi kpi-danger" @click="openRoster('in_danger', '')">
          <span class="kpi-val">{{ summary.headcounts.in_danger }}</span>
          <span class="kpi-lbl">In Danger</span>
        </button>
        <button type="button" class="sit-kpi kpi-safe" @click="openRoster('safe', '')">
          <span class="kpi-val">{{ summary.headcounts.safe }}</span>
          <span class="kpi-lbl">Safe</span>
        </button>
        <button type="button" class="sit-kpi kpi-unresp" @click="openRoster('unresponsive', '')">
          <span class="kpi-val">{{ summary.headcounts.unresponsive }}</span>
          <span class="kpi-lbl">Unresp.</span>
        </button>
        <button type="button" class="sit-kpi kpi-dec" @click="openRoster('deceased', '')">
          <span class="kpi-val">{{ summary.headcounts.deceased }}</span>
          <span class="kpi-lbl">Deceased</span>
        </button>
      </div>

      <!-- Blind-Zone Warning Banner -->
      <div v-if="summary.area_breakdown.counts.BLIND_ZONE > 0" class="sit-blind-warn">
        <strong>{{ summary.area_breakdown.counts.BLIND_ZONE }} BLIND ZONE(S)</strong>
        <span>No signal does not mean safe — telecom outage or mass silence detected.</span>
      </div>

      <!-- 250m Area Breakdown -->
      <div class="sit-section-label">250M SECTORS</div>
      <div class="sit-area-badges">
        <span class="ab ab-red">High-Risk: {{ summary.area_breakdown.counts.HIGH_RISK }}</span>
        <span class="ab ab-mono">Reactivated: {{ summary.area_breakdown.counts.REACTIVATED }}</span>
        <span class="ab ab-blind">Blind: {{ summary.area_breakdown.counts.BLIND_ZONE }}</span>
        <span class="ab ab-mono">Cleared: {{ summary.area_breakdown.counts.CLEARED }}</span>
        <span class="ab ab-mono">Safe: {{ summary.area_breakdown.counts.SAFE }}</span>
      </div>

      <!-- Clickable Grid Cell List -->
      <div class="sit-cell-list">
        <button
          v-for="cell in topCells"
          :key="cell.grid_id"
          type="button"
          class="sit-cell-row"
          :class="rowStripeClass(cell.area_state)"
          :title="cell.grid_id"
          @click="openRoster('all', cell.grid_id)"
        >
          <div class="sit-cell-top">
            <span class="sit-cell-id">{{ formatGridLabel(cell.grid_id) }}</span>
            <span :class="['sit-state-tag', stateClass(cell.area_state)]">{{ cell.area_state.replace(/_/g, ' ') }}</span>
          </div>
          <div class="sit-cell-meta">
            <span>Score: {{ cell.danger_score }}</span>
            <span>People: {{ cell.people_counts.total }} (D:{{ cell.people_counts.in_danger }} · S:{{ cell.people_counts.safe }})</span>
          </div>
        </button>
        <div v-if="topCells.length === 0" class="sit-empty">No populated 250m cells yet.</div>
      </div>
    </template>

    <PeopleDrilldownModal
      :open="modalOpen"
      :disaster-id="disasterId"
      :token="token"
      :bucket="modalBucket"
      :grid-id="modalGridId"
      @close="modalOpen = false"
    />
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue';
import { getDisasterSituational } from '../../api.js';
import PeopleDrilldownModal from './PeopleDrilldownModal.vue';

const props = defineProps({
  disasterId:  { type: String, default: '' },
  token:       { type: String, default: '' },
  summaryData: { type: Object, default: null },
});

const summary = ref(props.summaryData || null);
const loading = ref(false);
const errorMsg = ref('');

const modalOpen = ref(false);
const modalBucket = ref('all');
const modalGridId = ref('');

const topCells = computed(() => {
  const list = summary.value?.area_breakdown?.cells;
  return Array.isArray(list) ? list.slice(0, 20) : [];
});

function formatGridLabel(gridId) {
  const m = String(gridId || '').match(/^(?:grid_|Grid\s*)?(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)$/i);
  if (!m) return String(gridId || '—');
  return `${Number(m[1]).toFixed(3)}°N, ${Number(m[2]).toFixed(3)}°E`;
}

function rowStripeClass(st) {
  if (st === 'HIGH_RISK') return 'row-crit';
  if (st === 'BLIND_ZONE') return 'row-warn';
  return 'row-mono';
}

function stateClass(st) {
  if (st === 'HIGH_RISK') return 'st-red';
  if (st === 'BLIND_ZONE') return 'st-amber';
  return 'st-mono';
}

function openRoster(bucket, gridId) {
  modalBucket.value = bucket;
  modalGridId.value = gridId;
  modalOpen.value = true;
}

async function loadSummary() {
  if (!props.disasterId || !props.token) {
    summary.value = null;
    return;
  }
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await getDisasterSituational(props.disasterId, props.token);
    summary.value = res?.data || null;
  } catch (err) {
    errorMsg.value = err.message || 'Failed to load situational summary';
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.summaryData,
  (next) => {
    if (next !== null && next !== undefined) {
      summary.value = next;
      errorMsg.value = '';
    }
  },
  { immediate: true }
);

watch(
  () => [props.disasterId, props.token],
  () => {
    // Skip duplicate network fetch when parent (GovView) supplies shared summaryData (Q12).
    if (props.summaryData !== null && props.summaryData !== undefined) return;
    loadSummary();
  },
  { immediate: true }
);

defineExpose({ refresh: loadSummary });
</script>

<style scoped>
/* ── Style C: Industrial Terminal (0-2px sharp corners, hairline list, tabular-nums) ── */
.sit-panel {
  display: flex; flex-direction: column; gap: 6px;
  font-family: 'Inter', 'PingFang HK', 'Noto Sans TC', -apple-system, system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
}
.sit-head { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #e2e4e8; padding-bottom: 5px; }
.sit-title {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; font-weight: 700; color: #0f172a; letter-spacing: 0.05em;
}
.sit-refresh {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; padding: 2px 7px; border: 1px solid #d1d5db;
  border-radius: 1px; background: #ffffff; color: #0f172a; cursor: pointer; font-weight: 700;
}
.sit-refresh:hover { background: #f4f5f6; border-color: #0d0d0d; }
.sit-section-label {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px; font-weight: 700; color: #64748b; letter-spacing: 0.04em; margin-top: 2px;
}
.sit-kpi-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 3px; }
.sit-kpi {
  border: 1px solid #e2e4e8; border-top: 2px solid #0f172a; border-radius: 1px; padding: 5px 2px;
  display: flex; flex-direction: column; align-items: center;
  background: #ffffff; cursor: pointer;
}
.sit-kpi:hover { background: #f4f5f6; border-color: #0d0d0d; }
.kpi-val {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 13px; font-weight: 800; line-height: 1.1; color: #0f172a;
}
.kpi-lbl {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 8.5px; font-weight: 700; color: #64748b; margin-top: 2px; text-transform: uppercase;
}
.kpi-danger { border-top-color: #ef4444; }
.kpi-danger .kpi-val { color: #ef4444; }
.kpi-safe { border-top-color: #d4d6dc; }
.kpi-safe .kpi-val { color: #111318; }
.kpi-unresp { border-top-color: #ef4444; }
.kpi-unresp .kpi-val { color: #ef4444; }
.kpi-dec { border-top-color: #d4d6dc; }
.kpi-dec .kpi-val { color: #52525b; }
.sit-blind-warn {
  background: #fafafa; border: 1px solid #e2e4e8; border-left: 4px solid #ef4444; border-radius: 1px;
  padding: 5px 7px; font-size: 10px; color: #52525b; display: flex; flex-direction: column; gap: 2px;
}
.sit-blind-warn strong { color: #ef4444; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 10px; }
.sit-area-badges { display: flex; flex-wrap: wrap; gap: 8px; }
.ab {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; font-weight: 800; padding: 0; border-radius: 0; border: none; background: transparent;
}
.ab-red { color: #ef4444; }
.ab-blind { color: #ef4444; }
.ab-mono { color: #3f3f46; }
.sit-cell-list { display: flex; flex-direction: column; gap: 0; max-height: 240px; overflow-y: auto; border-top: 1px solid #e2e4e8; }
.sit-cell-row {
  display: flex; flex-direction: column; align-items: stretch; width: 100%; gap: 2px;
  text-align: left; border: none; border-bottom: 1px solid #e2e4e8; border-left: 4px solid #9ca3af;
  border-radius: 0; padding: 5px 8px; background: #ffffff; cursor: pointer;
}
.sit-cell-row.row-crit { border-left-color: #ef4444; }
.sit-cell-row.row-warn { border-left-color: #ef4444; }
.sit-cell-row:hover { background: #f4f5f6; }
.sit-cell-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
.sit-cell-id {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px; color: #111318; font-weight: 700;
}
.sit-state-tag {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; font-weight: 800; padding: 0; border-radius: 0; border: none; text-transform: uppercase;
}
.st-red { color: #ef4444; background: transparent; }
.st-amber { color: #ef4444; background: transparent; }
.st-mono { color: #3f3f46; background: transparent; }
.sit-cell-meta {
  display: flex; justify-content: space-between;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; color: #475569; margin-top: 2px;
}
.sit-empty { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 10.5px; color: #64748b; padding: 6px 0; }
.sit-error { font-size: 10.5px; color: #b91c1c; background: #fef2f2; border-left: 3px solid #dc2626; padding: 5px 7px; border-radius: 1px; }
</style>
