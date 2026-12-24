<template>
  <Teleport to="body">
    <div v-if="open" class="pdm-backdrop eoc-light" @click.self="emit('close')">
      <div class="pdm-modal">
        <div class="pdm-header">
          <div>
            <div class="pdm-title">PDPO-AUDITED PEOPLE ROSTER</div>
            <div class="pdm-sub">
              Scope: <strong>{{ scopeLabel }}</strong> · {{ total }} person(s)
            </div>
          </div>
          <button type="button" class="pdm-close" aria-label="Close" @click="emit('close')"><X class="h-4 w-4" /></button>
        </div>

        <div v-if="loading" class="pdm-state">Loading roster…</div>
        <div v-else-if="errorMsg" class="pdm-error">{{ errorMsg }}</div>
        <div v-else-if="rows.length === 0" class="pdm-state">No matching people in this scope.</div>

        <div v-else class="pdm-list">
          <div v-for="row in rows" :key="row.actor_id" class="pdm-row">
            <div class="pdm-row-top">
              <span :class="['pdm-prio', prioClass(row.priority_label)]">{{ row.priority_label }}</span>
              <strong class="pdm-name">{{ row.name || (row.tier === 'TIER_3_TSP' ? 'TSP Subscriber' : 'Unnamed') }}</strong>
              <span class="pdm-status">{{ row.status || 'unknown' }}</span>
            </div>
            <div class="pdm-row-meta">
              <span class="pdm-chip">{{ tierLabel(row.tier) }}</span>
              <span class="pdm-chip">{{ row.source }}</span>
              <span v-if="row.floor" class="pdm-chip pdm-floor">{{ row.floor }}</span>
              <span v-if="row.updated_at" class="pdm-time">{{ formatAge(row.updated_at) }}</span>
            </div>
            <div class="pdm-row-details">
              <span>Phone: <strong>{{ row.phone || '—' }}</strong></span>
              <span>HKID: <strong>{{ row.personal_id || '—' }}</strong></span>
              <span v-if="typeof row.lat === 'number' && typeof row.lng === 'number'">
                GPS: {{ row.lat.toFixed(4) }}, {{ row.lng.toFixed(4) }}
              </span>
            </div>
            <div v-if="row.medical_notes" class="pdm-notes">{{ row.medical_notes }}</div>
          </div>
        </div>

        <div class="pdm-footer">
          <span class="pdm-audit-note">Access audited to audit_logs (HKID masked)</span>
          <div class="pdm-pager">
            <button type="button" class="pdm-btn" :disabled="offset === 0 || loading" @click="prevPage">Prev</button>
            <span class="pdm-page-info">{{ pageLabel }}</span>
            <button type="button" class="pdm-btn" :disabled="offset + limit >= total || loading" @click="nextPage">Next</button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { X } from 'lucide-vue-next';
import { getDisasterRoster } from '../../api.js';

const props = defineProps({
  open:       { type: Boolean, default: false },
  disasterId: { type: String, default: '' },
  token:      { type: String, default: '' },
  bucket:     { type: String, default: 'all' },
  gridId:     { type: String, default: '' },
});

const emit = defineEmits(['close']);

const rows = ref([]);
const total = ref(0);
const limit = 25;
const offset = ref(0);
const loading = ref(false);
const errorMsg = ref('');

function formatGridLabel(gridId) {
  const m = String(gridId || '').match(/^(?:grid_|Grid\s*)?(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)$/i);
  if (!m) return String(gridId || '—');
  return `${Number(m[1]).toFixed(3)}°N, ${Number(m[2]).toFixed(3)}°E`;
}

const scopeLabel = computed(() => {
  const parts = [];
  if (props.gridId) parts.push(`Sector ${formatGridLabel(props.gridId)}`);
  if (props.bucket && props.bucket !== 'all') parts.push(props.bucket.toUpperCase());
  return parts.length ? parts.join(' · ') : 'ALL IN ZONE';
});

const pageLabel = computed(() => {
  if (total.value === 0) return '0 / 0';
  const start = offset.value + 1;
  const end = Math.min(offset.value + limit, total.value);
  return `${start}–${end} / ${total.value}`;
});

function prioClass(label) {
  if (label === 'P1') return 'p1';
  if (label === 'P2') return 'p2';
  if (label === 'P3') return 'p3';
  return 'p4';
}

function tierLabel(tier) {
  if (tier === 'TIER_1_DIRECT') return 'Direct';
  if (tier === 'TIER_2_PROXY') return 'Proxy';
  return 'TSP';
}

function formatAge(ts) {
  const mins = Math.max(0, Math.round((Date.now() - Number(ts)) / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  return `${Math.round(mins / 60)}h ago`;
}

async function fetchRoster() {
  if (!props.open || !props.disasterId || !props.token) return;
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await getDisasterRoster(
      props.disasterId,
      {
        grid_id: props.gridId || undefined,
        bucket: props.bucket || 'all',
        limit,
        offset: offset.value,
      },
      props.token
    );
    rows.value = Array.isArray(res?.data) ? res.data : [];
    total.value = Number(res?.meta?.total) || rows.value.length;
  } catch (err) {
    errorMsg.value = err.message || 'Failed to load roster';
  } finally {
    loading.value = false;
  }
}

function prevPage() {
  if (offset.value === 0) return;
  offset.value = Math.max(0, offset.value - limit);
  fetchRoster();
}

function nextPage() {
  if (offset.value + limit >= total.value) return;
  offset.value += limit;
  fetchRoster();
}

function onKeydown(e) {
  if (props.open && e.key === 'Escape') {
    emit('close');
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown);
});

watch(
  () => [props.open, props.disasterId, props.bucket, props.gridId],
  ([isOpen]) => {
    if (isOpen) {
      offset.value = 0;
      fetchRoster();
    }
  },
  { immediate: true }
);
</script>

<style scoped>
.pdm-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2500;
  padding: 16px;
}
.pdm-modal {
  background: #ffffff;
  border: 2px solid #0d0d0d;
  border-radius: 2px;
  width: min(640px, 96vw);
  max-height: 82vh;
  display: flex;
  flex-direction: column;
  font-family: 'Inter', 'PingFang HK', 'Noto Sans TC', -apple-system, system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
}
.pdm-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  padding: 10px 14px;
  background: #0d0d0d;
  color: #ebebeb;
}
.pdm-title {
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.06em;
}
.pdm-sub {
  font-size: 11px;
  color: #cbd5e1;
  margin-top: 2px;
}
.pdm-close {
  border: 0;
  background: transparent;
  color: #f8fafc;
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
}
.pdm-list {
  flex: 1;
  overflow-y: auto;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0;
}
.pdm-row {
  border: none;
  border-bottom: 1px solid #e2e4e8;
  border-left: 3px solid #0d0d0d;
  border-radius: 0;
  padding: 8px 12px;
  background: #ffffff;
}
.pdm-row:hover { background: #f8f9fa; }
.pdm-row-top {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.pdm-prio {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  font-weight: 800;
  padding: 0;
  border-radius: 0;
  border: none;
  background: transparent;
}
.pdm-prio.p1 { color: #ef4444; }
.pdm-prio.p2 { color: #ef4444; }
.pdm-prio.p3 { color: #52525b; }
.pdm-prio.p4 { color: #71717a; }
.pdm-name { color: #0f172a; flex: 1; }
.pdm-status {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  font-weight: 700;
  text-transform: uppercase;
  color: #0f172a;
}
.pdm-row-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
  align-items: center;
}
.pdm-chip {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  padding: 0;
  border-radius: 0;
  background: transparent;
  color: #475569;
  font-weight: 600;
}
.pdm-chip::before { content: '['; }
.pdm-chip::after { content: ']'; }
.pdm-floor { color: #0f172a; font-weight: 700; }
.pdm-time { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; color: #64748b; margin-left: auto; }
.pdm-row-details {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 4px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10.5px;
  color: #334155;
}
.pdm-notes {
  margin-top: 4px;
  font-size: 10.5px;
  color: #7f1d1d;
  background: #fef2f2;
  border-left: 3px solid #dc2626;
  padding: 3px 6px;
}
.pdm-state { padding: 20px; text-align: center; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 11px; color: #64748b; }
.pdm-error { padding: 14px; font-size: 11px; color: #b91c1c; background: #fef2f2; }
.pdm-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 14px;
  border-top: 1px solid #e2e4e8;
  background: #f4f5f6;
}
.pdm-audit-note { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; color: #64748b; }
.pdm-pager { display: flex; align-items: center; gap: 6px; }
.pdm-btn {
  padding: 3px 9px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  font-weight: 700;
  border: 1px solid #d1d5db;
  border-radius: 1px;
  background: #ffffff;
  color: #0f172a;
  cursor: pointer;
}
.pdm-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.pdm-page-info { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 10px; color: #334155; font-variant-numeric: tabular-nums; }
</style>
