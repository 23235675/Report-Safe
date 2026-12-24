<template>
  <div class="tl-panel">
    <div class="tl-head">
      <span class="tl-title">TIMELINE</span>
      <button type="button" class="tl-btn" :disabled="loading" @click="loadSnapshots">
        {{ loading ? '…' : 'Reload' }}
      </button>
    </div>

    <div v-if="!disasterId" class="tl-empty">No active disaster selected.</div>
    <div v-else-if="errorMsg" class="tl-error">{{ errorMsg }}</div>

    <template v-else>
      <div v-if="metrics" class="tl-metrics-card">
        <div class="tl-state-row">
          <span :class="['tl-badge', stateClass(metrics.state)]">{{ metrics.state }}</span>
          <span class="tl-snaps">{{ snapshots.length }} snapshot(s)</span>
        </div>
        <div class="tl-meta-grid">
          <div>Danger Δ: <strong>{{ signed(metrics.net_danger_delta_pct) }}%</strong></div>
          <div>HR Cells Δ: <strong>{{ signed(metrics.high_risk_cell_delta) }}</strong></div>
          <div>Inflow/15m: <strong>{{ signed(metrics.casualty_inflow_per_15m) }}</strong></div>
          <div>Rescued/15m: <strong>{{ signed(metrics.rescue_clearance_per_15m) }}</strong></div>
        </div>
        <div v-if="metrics.migration_vector" class="tl-vector">
          Drift: <strong>{{ metrics.migration_vector.compass }}</strong>
          ({{ metrics.migration_vector.bearing_deg }}°) ·
          <strong>{{ metrics.migration_vector.speed_m_per_15m }} m / 15m</strong>
        </div>
      </div>

      <div v-if="snapshots.length === 0" class="tl-empty">
        No snapshots captured yet (captured every 3 minutes).
      </div>

      <div v-else class="tl-scrubber">
        <div class="tl-scrub-top">
          <span>Replay: <strong>{{ selectedTimeLabel }}</strong></span>
          <button
            v-if="overlay.active && overlay.mode === 'replay'"
            type="button"
            class="tl-live-btn"
            @click="returnToLive"
          >
            Return to Live
          </button>
        </div>

        <input
          v-model.number="selectedIdx"
          type="range"
          min="0"
          :max="Math.max(0, snapshots.length - 1)"
          class="tl-range"
          @input="applyReplay"
        />

        <div class="tl-range-ends">
          <span>{{ formatClock(snapshots[0]?.captured_at) }}</span>
          <span>{{ formatClock(snapshots[snapshots.length - 1]?.captured_at) }}</span>
        </div>

        <div v-if="selectedSnap" class="tl-snap-summary">
          <div>Quadrant: <strong>{{ selectedSnap.quadrant }}</strong></div>
          <div>
            In Zone: <strong>{{ selectedSnap.headcounts?.total_in_zone ?? 0 }}</strong>
            (Danger: {{ selectedSnap.headcounts?.in_danger ?? 0 }}, Safe: {{ selectedSnap.headcounts?.safe ?? 0 }})
          </div>
          <div>
            Footprint: <strong>{{ selectedSnap.spatial_metrics?.active_high_risk_cells ?? 0 }}</strong> HR cells
            ({{ selectedSnap.spatial_metrics?.footprint_area_km2 ?? 0 }} km²)
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue';
import { getDisasterSnapshots } from '../../api.js';
import { useGovForecastOverlay } from '../../composables/useGovForecastOverlay.js';

const props = defineProps({
  disasterId: { type: String, default: '' },
  token:      { type: String, default: '' },
});

const { overlay, setReplayOverlay, clearGovOverlay } = useGovForecastOverlay();

const snapshots = ref([]);
const metrics = ref(null);
const selectedIdx = ref(0);
const loading = ref(false);
const errorMsg = ref('');

const selectedSnap = computed(() => snapshots.value[selectedIdx.value] || null);
const selectedTimeLabel = computed(() =>
  selectedSnap.value ? formatClock(selectedSnap.value.captured_at) : '—'
);

function formatClock(ms) {
  if (!ms) return '--:--';
  const d = new Date(ms);
  return d.toTimeString().slice(0, 5);
}

function signed(val) {
  const n = Number(val) || 0;
  return n > 0 ? `+${n}` : String(n);
}

function stateClass(st) {
  if (st === 'EXPANDING' || st === 'INTENSIFYING_IN_PLACE') return 'st-red';
  if (st === 'MIGRATING') return 'st-amber';
  if (st === 'CONTRACTING') return 'st-green';
  if (st === 'STABILIZING') return 'st-blue';
  return 'st-gray';
}

function applyReplay() {
  const snap = selectedSnap.value;
  if (!snap) return;
  setReplayOverlay({
    cells: snap.cells || [],
    label: formatClock(snap.captured_at),
    centroid: snap.spatial_metrics?.danger_centroid || null,
  });
}

function returnToLive() {
  clearGovOverlay();
}

async function loadSnapshots() {
  if (!props.disasterId || !props.token) {
    snapshots.value = [];
    metrics.value = null;
    return;
  }
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await getDisasterSnapshots(props.disasterId, props.token);
    snapshots.value = Array.isArray(res?.data?.snapshots) ? res.data.snapshots : [];
    metrics.value = res?.data?.timeline_metrics || null;
    selectedIdx.value = Math.max(0, snapshots.value.length - 1);
  } catch (err) {
    errorMsg.value = err.message || 'Failed to load snapshots';
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.disasterId, props.token],
  () => loadSnapshots(),
  { immediate: true }
);

defineExpose({ refresh: loadSnapshots });
</script>

<style scoped>
/* ── Style C: Industrial Terminal Timeline ── */
.tl-panel {
  display: flex; flex-direction: column; gap: 6px;
  font-family: 'Inter', 'PingFang HK', 'Noto Sans TC', -apple-system, system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
}
.tl-head { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #e2e4e8; padding-bottom: 4px; }
.tl-title {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; font-weight: 700; color: #0f172a; letter-spacing: 0.05em;
}
.tl-btn {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; padding: 2px 7px; border: 1px solid #d1d5db;
  border-radius: 1px; background: #ffffff; color: #0f172a; cursor: pointer; font-weight: 700;
}
.tl-btn:hover { background: #f4f5f6; border-color: #0d0d0d; }
.tl-metrics-card {
  border: 1px solid #e2e4e8; border-left: 3px solid #0d0d0d; border-radius: 1px; padding: 6px 8px; background: #f8f9fa;
  display: flex; flex-direction: column; gap: 4px;
}
.tl-state-row { display: flex; justify-content: space-between; align-items: center; }
.tl-badge {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px; font-weight: 800; padding: 0; border-radius: 0; border: none; background: transparent; text-transform: uppercase;
}
.st-red { color: #ef4444; }
.st-amber { color: #ef4444; }
.st-green { color: #3f3f46; }
.st-blue { color: #3f3f46; }
.st-gray { color: #3f3f46; }
.tl-snaps { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; color: #64748b; }
.tl-meta-grid {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; color: #3f3f46;
}
.tl-vector {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; color: #52525b; background: #fafafa; border-left: 3px solid #ef4444;
  border-radius: 1px; padding: 3px 6px;
}
.tl-scrubber {
  border: 1px solid #e2e4e8; border-radius: 1px; padding: 6px 8px; background: #ffffff;
  display: flex; flex-direction: column; gap: 5px;
}
.tl-scrub-top {
  display: flex; justify-content: space-between; align-items: center;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 10px;
}
.tl-live-btn {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; font-weight: 700; color: #ffffff; background: #0d0d0d;
  border: 0; border-radius: 1px; padding: 2px 7px; cursor: pointer;
}
.tl-range { width: 100%; accent-color: #0d0d0d; cursor: pointer; }
.tl-range-ends { display: flex; justify-content: space-between; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; color: #64748b; }
.tl-snap-summary {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px; color: #334155; display: flex; flex-direction: column; gap: 2px;
  border-top: 1px solid #e2e4e8; padding-top: 4px;
}
.tl-empty { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 10px; color: #64748b; padding: 4px 0; }
.tl-error { font-size: 10px; color: #b91c1c; background: #fef2f2; border-left: 3px solid #dc2626; padding: 5px 7px; border-radius: 1px; }
</style>
