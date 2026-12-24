<template>
  <div class="fc-panel">
    <div class="fc-head">
      <span class="fc-title">FORECAST</span>
      <button type="button" class="fc-btn" :disabled="loading" @click="loadForecast">
        {{ loading ? '…' : 'Refresh' }}
      </button>
    </div>

    <div v-if="!disasterId" class="fc-empty">No active disaster selected.</div>
    <div v-else-if="errorMsg" class="fc-error">{{ errorMsg }}</div>

    <template v-else-if="activeHorizonData">
      <!-- Horizon Toggle + Confidence -->
      <div class="fc-bar">
        <div class="fc-horizon-btns">
          <button
            type="button"
            :class="['fc-hbtn', { active: horizonMin === 15 }]"
            @click="selectHorizon(15)"
          >
            +15 min
          </button>
          <button
            type="button"
            :class="['fc-hbtn', { active: horizonMin === 30 }]"
            @click="selectHorizon(30)"
          >
            +30 min
          </button>
        </div>
        <span :class="['fc-conf', confClass(activeHorizonData.confidence)]">
          CONF: {{ activeHorizonData.confidence }}
        </span>
      </div>

      <!-- Map Overlay Toggle -->
      <label class="fc-overlay-toggle">
        <input v-model="showOnMap" type="checkbox" @change="syncOverlay" />
        <span>Show dashed +{{ horizonMin }}m contours & drift arrow on map</span>
      </label>

      <!-- Emerging High-Risk Zones -->
      <div class="fc-section-label">
        EMERGING HIGH-RISK ZONES ({{ activeHorizonData.emerging_zones.length }})
      </div>
      <div v-if="activeHorizonData.emerging_zones.length === 0" class="fc-empty">
        No currently-safe cells projected to cross High-Risk threshold at +{{ horizonMin }}m.
      </div>
      <div v-else class="fc-list">
        <div v-for="z in activeHorizonData.emerging_zones" :key="z.grid_id" class="fc-zone-card" :title="z.grid_id">
          <div class="fc-zone-top">
            <span class="fc-grid-id">{{ formatGridLabel(z.grid_id) }}</span>
            <span class="fc-score">{{ z.current_score }} → <strong>{{ z.predicted_score }}</strong></span>
          </div>
          <div class="fc-zone-pop">
            Exposed:
            <strong v-if="z.population_known">{{ z.exposed_population }} people</strong>
            <em v-else>Unknown (no telemetry)</em>
          </div>
        </div>
      </div>

      <!-- Dispatch Recommendations -->
      <div v-if="activeHorizonData.recommendations.length > 0" class="fc-recs">
        <div class="fc-section-label">DISPATCH RECOMMENDATIONS</div>
        <div v-for="(rec, idx) in activeHorizonData.recommendations" :key="idx" class="fc-rec-row">
          <span :class="['fc-rec-prio', rec.priority === 'HIGH' ? 'rp-high' : 'rp-med']">
            {{ rec.priority }}
          </span>
          <span>{{ formatGridText(rec.message) }}</span>
        </div>
      </div>

      <div class="fc-disclaimer">{{ activeHorizonData.disclaimer }}</div>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { getDisasterForecast } from '../../api.js';
import { useSocket } from '../../socket.js';
import { useGovForecastOverlay } from '../../composables/useGovForecastOverlay.js';

const props = defineProps({
  disasterId: { type: String, default: '' },
  token:      { type: String, default: '' },
});

const { onCrisisForecastUpdated } = useSocket();
const { setForecastOverlay, clearGovOverlay } = useGovForecastOverlay();

const forecast = ref(null);
const horizonMin = ref(15);
const showOnMap = ref(false);
const loading = ref(false);
const errorMsg = ref('');

let stopForecastListener = null;

const activeHorizonData = computed(() => {
  if (!forecast.value?.horizons) return null;
  return forecast.value.horizons[String(horizonMin.value)] || null;
});

function formatGridLabel(gridId) {
  const m = String(gridId || '').match(/^(?:grid_|Grid\s*)?(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)$/i);
  if (!m) return String(gridId || '—');
  return `${Number(m[1]).toFixed(3)}°N, ${Number(m[2]).toFixed(3)}°E`;
}

function formatGridText(text) {
  return String(text || '').replace(/\bgrid_(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)\b/gi, (_, lat, lng) => (
    `${Number(lat).toFixed(3)}°N, ${Number(lng).toFixed(3)}°E`
  ));
}

function confClass(c) {
  if (c === 'HIGH') return 'c-high';
  if (c === 'MEDIUM') return 'c-med';
  return 'c-low';
}

function selectHorizon(min) {
  horizonMin.value = min;
  if (showOnMap.value) syncOverlay();
}

function syncOverlay() {
  if (!showOnMap.value || !activeHorizonData.value) {
    clearGovOverlay();
    return;
  }
  const cells = activeHorizonData.value.cells || [];
  const mig = forecast.value?.timeline_metrics?.migration_vector || null;
  const topCell = cells[0] || null;
  setForecastOverlay({
    cells,
    horizonMin: horizonMin.value,
    migrationVector: mig,
    centroid: topCell ? { lat: topCell.center_lat, lng: topCell.center_lng } : null,
  });
}

async function loadForecast() {
  if (!props.disasterId || !props.token) {
    forecast.value = null;
    return;
  }
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await getDisasterForecast(props.disasterId, [15, 30], props.token);
    forecast.value = res?.data || null;
    if (showOnMap.value) syncOverlay();
  } catch (err) {
    errorMsg.value = err.message || 'Failed to load forecast';
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.disasterId, props.token],
  ([nextId], [prevId] = []) => {
    if (prevId && nextId !== prevId) {
      showOnMap.value = false;
      clearGovOverlay();
    }
    loadForecast();
  },
  { immediate: true }
);

onMounted(() => {
  stopForecastListener = onCrisisForecastUpdated((payload) => {
    if (payload && payload.disaster_id === props.disasterId) {
      loadForecast();
    }
  });
});

onUnmounted(() => {
  if (stopForecastListener) {
    stopForecastListener();
    stopForecastListener = null;
  }
});

defineExpose({ refresh: loadForecast });
</script>

<style scoped>
/* ── Style C: Industrial Terminal Forecast ── */
.fc-panel {
  display: flex; flex-direction: column; gap: 6px;
  font-family: 'Inter', 'PingFang HK', 'Noto Sans TC', -apple-system, system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
}
.fc-head { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #e2e4e8; padding-bottom: 4px; }
.fc-title {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; font-weight: 700; color: #0f172a; letter-spacing: 0.05em;
}
.fc-btn {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; padding: 2px 7px; border: 1px solid #d1d5db;
  border-radius: 1px; background: #ffffff; color: #0f172a; cursor: pointer; font-weight: 700;
}
.fc-btn:hover { background: #f4f5f6; border-color: #0d0d0d; }
.fc-bar { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
.fc-horizon-btns { display: inline-flex; border: 1px solid #d1d5db; border-radius: 1px; overflow: hidden; }
.fc-hbtn {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px; font-weight: 700; padding: 2px 9px; border: none;
  border-radius: 0; background: #f8f9fa; color: #475569; cursor: pointer;
}
.fc-hbtn.active { background: #0d0d0d; color: #ffffff; }
.fc-conf {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px; font-weight: 800; padding: 0; border-radius: 0; border: none; background: transparent;
}
.c-high { color: #111318; }
.c-med { color: #ef4444; }
.c-low { color: #52525b; }
.fc-overlay-toggle {
  display: flex; align-items: center; gap: 6px; font-size: 10.5px; color: #111318;
  background: #fafafa; border: 1px solid #e2e4e8; border-left: 3px solid #111318; border-radius: 1px; padding: 5px 7px; cursor: pointer;
}
.fc-section-label { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9px; font-weight: 700; color: #64748b; }
.fc-list { display: flex; flex-direction: column; gap: 0; max-height: 150px; overflow-y: auto; border-top: 1px solid #e2e4e8; }
.fc-zone-card {
  border: none; border-bottom: 1px solid #e2e4e8; border-left: 4px solid #ef4444; border-radius: 0; padding: 5px 8px; background: #ffffff;
}
.fc-zone-top { display: flex; justify-content: space-between; align-items: center; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 10px; }
.fc-grid-id { font-weight: 700; color: #111318; }
.fc-score { color: #ef4444; font-weight: 800; }
.fc-zone-pop { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; color: #52525b; margin-top: 2px; }
.fc-recs { display: flex; flex-direction: column; gap: 3px; }
.fc-rec-row {
  display: flex; align-items: flex-start; gap: 6px; font-size: 10px; color: #111318;
  background: #fafafa; border: 1px solid #e2e4e8; border-radius: 1px; padding: 4px 6px;
}
.fc-rec-prio { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; font-weight: 800; padding: 0; border-radius: 0; border: none; background: transparent; flex-shrink: 0; }
.rp-high { color: #ef4444; }
.rp-med { color: #ef4444; }
.fc-disclaimer { font-size: 9px; color: #64748b; line-height: 1.3; border-top: 1px solid #e2e4e8; padding-top: 4px; }
.fc-empty { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 10px; color: #64748b; padding: 4px 0; }
.fc-error { font-size: 10px; color: #b91c1c; background: #fef2f2; border-left: 3px solid #dc2626; padding: 5px 7px; border-radius: 1px; }
</style>
