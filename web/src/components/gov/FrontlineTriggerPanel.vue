<template>
  <div v-if="token" class="frontline-panel">
    <div class="fp-header">
      <span class="fp-title">FRONTLINE TRIGGER QUEUE</span>
      <span class="fp-badge">{{ candidates.length }} PENDING</span>
    </div>

    <!-- Level 1 WATCH Banner (crowd-only spike — never auto-activates) -->
    <div v-if="latestWatch" class="fp-watch">
      <div class="fp-watch-head">
        <strong>WATCH · {{ latestWatch.signal_count }} CROWD SIGNALS</strong>
        <button class="fp-dismiss-x" title="Clear banner" @click="latestWatch = null"><X :size="12" /></button>
      </div>
      <div class="fp-watch-meta">
        Grid {{ latestWatch.center_grid_id }} · Sources: {{ (latestWatch.distinct_sources || []).join(', ') }}
        <span class="fp-watch-note"> (Corroboration required)</span>
      </div>
    </div>

    <!-- Level 3 Auto-Activation Notice -->
    <div v-if="latestAuto" class="fp-auto">
      <div class="fp-auto-head">
        <strong>AUTO-ACTIVATED · {{ latestAuto.disaster?.type?.toUpperCase() || 'CRISIS' }}</strong>
        <button class="fp-dismiss-x" title="Clear notice" @click="latestAuto = null"><X :size="12" /></button>
      </div>
      <div class="fp-auto-meta">
        {{ latestAuto.signal_count }} signals · {{ (latestAuto.reason_codes || []).join(', ') }}
      </div>
    </div>

    <!-- Level 2 PENDING_CONFIRM Candidate Queue -->
    <div v-if="candidates.length === 0" class="fp-empty">
      No pending dual-source candidates.
    </div>
    <div v-else class="fp-list">
      <div v-for="c in candidates" :key="c.id" class="fp-card">
        <div class="fp-card-head">
          <strong>{{ (c.suggested_type || 'emergency').toUpperCase() }}</strong>
          <span v-if="c.initial_classification?.quadrant" class="fp-quad">
            {{ c.initial_classification.quadrant }}
          </span>
        </div>
        <div class="fp-card-meta">
          <span>{{ c.signal_count }} signals · {{ (c.distinct_sources || []).join(' + ') }}</span>
        </div>
        <div class="fp-card-coords">
          {{ Number(c.lat).toFixed(4) }}, {{ Number(c.lng).toFixed(4) }} · r={{ c.suggested_radius_km }}km
        </div>
        <div v-if="c.high_risk_tags && c.high_risk_tags.length" class="fp-tags">
          <span v-for="t in c.high_risk_tags" :key="t" class="fp-tag">{{ t }}</span>
        </div>
        <div class="fp-actions">
          <button class="fp-btn fp-confirm" :disabled="busyId === c.id" @click="onConfirm(c)">
            Confirm & Activate
          </button>
          <button class="fp-btn fp-dismiss" :disabled="busyId === c.id" @click="onDismiss(c)">
            Dismiss (5m)
          </button>
        </div>
      </div>
    </div>

    <div v-if="errorMsg" class="fp-error">{{ errorMsg }}</div>
  </div>
</template>

<script setup>
import { ref, watch, onMounted, onUnmounted } from 'vue';
import { X } from 'lucide-vue-next';
import {
  getSignalCandidates,
  confirmSignalCandidate,
  dismissSignalCandidate,
} from '../../api.js';
import { useSocket } from '../../socket.js';

const props = defineProps({
  token: {
    type: String,
    default: '',
  },
});

const emit = defineEmits(['confirmed']);

const candidates = ref([]);
const latestWatch = ref(null);
const latestAuto = ref(null);
const busyId = ref('');
const errorMsg = ref('');

async function loadCandidates() {
  if (!props.token) return;
  try {
    errorMsg.value = '';
    const res = await getSignalCandidates(props.token, 'PENDING_CONFIRM');
    candidates.value = Array.isArray(res?.candidates) ? res.candidates : [];
  } catch (err) {
    errorMsg.value = err.message || 'Failed to load candidates';
  }
}

async function onConfirm(candidate) {
  busyId.value = candidate.id;
  errorMsg.value = '';
  try {
    const res = await confirmSignalCandidate(candidate.id, {}, props.token);
    candidates.value = candidates.value.filter((c) => c.id !== candidate.id);
    emit('confirmed', res?.data?.disaster || null);
  } catch (err) {
    errorMsg.value = err.message || 'Failed to confirm candidate';
  } finally {
    busyId.value = '';
  }
}

async function onDismiss(candidate) {
  busyId.value = candidate.id;
  errorMsg.value = '';
  try {
    await dismissSignalCandidate(candidate.id, { reason: 'Dismissed by EOC operator' }, props.token);
    candidates.value = candidates.value.filter((c) => c.id !== candidate.id);
  } catch (err) {
    errorMsg.value = err.message || 'Failed to dismiss candidate';
  } finally {
    busyId.value = '';
  }
}

const { socket, onSignalWatch, onTriggerCandidate, onSignalAutoActivated } = useSocket();
let stopWatch = null;
let stopCandidate = null;
let stopAuto = null;

function onSocketReconnect() {
  if (props.token) loadCandidates();
}

watch(() => props.token, (newTok) => {
  if (newTok) loadCandidates();
});

onMounted(() => {
  socket.on('connect', onSocketReconnect);
  stopWatch = onSignalWatch((payload) => {
    if (payload) latestWatch.value = payload;
  });
  stopCandidate = onTriggerCandidate((payload) => {
    if (!payload || !payload.id) return;
    const idx = candidates.value.findIndex((c) => c.id === payload.id);
    if (idx >= 0) {
      candidates.value.splice(idx, 1, payload);
    } else {
      candidates.value.unshift(payload);
    }
  });
  stopAuto = onSignalAutoActivated((payload) => {
    if (payload) latestAuto.value = payload;
    loadCandidates();
  });
  loadCandidates();
});

onUnmounted(() => {
  socket.off('connect', onSocketReconnect);
  if (stopWatch) stopWatch();
  if (stopCandidate) stopCandidate();
  if (stopAuto) stopAuto();
});
</script>

<style scoped>
.frontline-panel {
  border-bottom: 1px solid #e2e4e8;
  padding-bottom: 10px;
  margin-bottom: 10px;
  font-family: 'Inter', 'PingFang HK', 'Noto Sans TC', system-ui, sans-serif;
}
.fp-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 6px;
}
.fp-title {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  font-weight: 700;
  color: #111318;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.fp-badge {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 700;
  padding: 0;
  background: transparent;
  color: #b45309;
  font-variant-numeric: tabular-nums;
}
.fp-badge::before { content: '['; }
.fp-badge::after { content: ']'; }
.fp-watch {
  background: #fffbeb;
  border: 1px solid #e2e4e8;
  border-left: 3px solid #b45309;
  border-radius: 0;
  padding: 6px 8px;
  margin-bottom: 6px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #92400e;
}
.fp-watch-head, .fp-auto-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.fp-watch-meta, .fp-auto-meta {
  font-size: 9.5px;
  margin-top: 2px;
}
.fp-watch-note {
  color: #6b7280;
}
.fp-auto {
  background: #fef2f2;
  border: 1px solid #e2e4e8;
  border-left: 3px solid #c81e1e;
  border-radius: 0;
  padding: 6px 8px;
  margin-bottom: 6px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #991b1b;
}
.fp-dismiss-x {
  background: transparent;
  border: none;
  display: inline-flex;
  align-items: center;
  cursor: pointer;
  color: inherit;
  padding: 0 2px;
}
.fp-empty {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #6b7280;
  padding: 4px 0;
}
.fp-list {
  display: flex;
  flex-direction: column;
  gap: 0;
  border-top: 1px solid #e2e4e8;
}
.fp-card {
  background: #ffffff;
  border: none;
  border-bottom: 1px solid #e2e4e8;
  border-left: 3px solid #c81e1e;
  border-radius: 0;
  padding: 7px 8px;
}
.fp-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10.5px;
  color: #111318;
}
.fp-quad {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 700;
  color: #c81e1e;
  background: transparent;
}
.fp-quad::before { content: '['; }
.fp-quad::after { content: ']'; }
.fp-card-meta, .fp-card-coords {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-variant-numeric: tabular-nums;
  font-size: 9.5px;
  color: #4b5563;
  margin-top: 2px;
}
.fp-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}
.fp-tag {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  background: transparent;
  color: #c81e1e;
  padding: 0;
  font-weight: 700;
}
.fp-tag::before { content: '['; }
.fp-tag::after { content: ']'; }
.fp-actions {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}
.fp-btn {
  flex: 1;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 4px 6px;
  border-radius: 1px;
  cursor: pointer;
  border: 1px solid transparent;
}
.fp-confirm {
  background: #c81e1e;
  color: #ffffff;
}
.fp-confirm:hover { background: #991b1b; }
.fp-dismiss {
  background: #ffffff;
  color: #374151;
  border-color: #c5c9d1;
}
.fp-dismiss:hover { background: #f4f5f6; border-color: #0d0d0d; }
.fp-error {
  margin-top: 4px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #c81e1e;
}
</style>
