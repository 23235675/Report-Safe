<template>
  <Teleport to="body">
    <div v-if="open && building" class="b3m-backdrop eoc-light" @click.self="emit('close')">
      <div class="b3m-modal">
        <!-- Header -->
        <div class="b3m-header">
          <div class="b3m-head-main">
            <div class="b3m-title-row">
              <span class="b3m-title">{{ displayName }}</span>
              <span class="b3m-tag">[{{ building.source === 'csdi' ? 'CSDI' : 'OPENFREEMAP' }}]</span>
              <span class="b3m-tag" :class="{ 'tag-est': floorMeta.estimated }">
                [{{ floorMeta.estimated ? 'EST' : 'OFFICIAL' }} · {{ floorMeta.label }}]
              </span>
            </div>
            <div class="b3m-sub">
              <span v-if="building.name_en && building.name_tc">{{ building.name_en }} · </span>
              <span v-if="building.district">{{ building.district }} · </span>
              <span>Sector {{ sectorCoord }}</span>
              <span> · {{ buildingReports.length }} report(s) mapped</span>
            </div>
          </div>
          <button type="button" class="b3m-close" aria-label="Close" @click="emit('close')">
            <X class="h-4 w-4" />
          </button>
        </div>

        <!-- 3-Column Body: Elevation Spine | Windowed 3D Cutaway | Floor Roster & Clearance -->
        <div class="b3m-body">
          <!-- Column 1: Full Building Elevation Spine (1F..NF) -->
          <div class="b3m-spine">
            <div class="b3m-col-head">
              <span>ELEVATION</span>
              <span>{{ windowed.totalFloors }}F</span>
            </div>
            <div class="b3m-spine-list">
              <button
                v-for="fl in windowed.elevationSpine"
                :key="fl.num"
                type="button"
                class="b3m-spine-row"
                :class="{
                  active: !showUnspecified && selectedFloor === fl.num,
                  crit: fl.hasCritical,
                  populated: fl.hasReports && !fl.hasCritical,
                }"
                @click="selectFloor(fl.num)"
              >
                <span class="sp-lbl">{{ fl.label }}</span>
                <span v-if="fl.count > 0" class="sp-cnt">{{ fl.count }}</span>
              </button>
            </div>
            <button
              v-if="windowed.unspecifiedReports.length > 0"
              type="button"
              class="b3m-unspec-btn"
              :class="{ active: showUnspecified }"
              @click="showUnspecified = true"
            >
              <span>[UNSPECIFIED]</span>
              <strong>{{ windowed.unspecifiedReports.length }}</strong>
            </button>
          </div>

          <!-- Column 2: Windowed 3D Multi-Floor Cutaway (Reused Building3DViewer) -->
          <div class="b3m-stage-col">
            <div class="b3m-stage-bar">
              <div class="b3m-mode-group">
                <button
                  type="button"
                  class="b3m-mode-btn"
                  :class="{ active: windowMode === 'active' }"
                  @click="windowMode = 'active'"
                >
                  ACTIVE FLOORS
                </button>
                <button
                  type="button"
                  class="b3m-mode-btn"
                  :class="{ active: windowMode === 'focus' }"
                  @click="windowMode = 'focus'"
                >
                  FOCUS ±4F
                </button>
              </div>
              <span class="b3m-window-note">
                Showing {{ windowed.visibleFloors.length }} / {{ windowed.elevationSpine.length }} floors
              </span>
            </div>

            <Building3DViewer
              theme="eoc"
              :floors="windowed.visibleFloors"
              :selected-floor="selectedFloor"
              :building-name="displayName"
              :selected-person-id="selectedPersonId"
              :footprint-clip-path="footprint.clipPath"
              :aspect-ratio="footprint.aspectRatio"
              :show-chips="false"
              @select-floor="selectFloor"
              @select-person="onSelectPerson"
            />
          </div>

          <!-- Column 3: Selected Floor Roster & Sector Floor Clearance -->
          <div class="b3m-roster-col">
            <div class="b3m-col-head">
              <span>{{ showUnspecified ? 'UNSPECIFIED FLOOR' : currentFloorLabel }}</span>
              <span class="b3m-roster-counts">
                <strong v-if="currentCriticalCount > 0" class="txt-red">{{ currentCriticalCount }} DISTRESS</strong>
                <span>{{ currentFloorReports.length }} TOTAL</span>
              </span>
            </div>

            <div class="b3m-roster-list">
              <div v-if="currentFloorReports.length === 0" class="b3m-empty">
                No reports mapped to {{ showUnspecified ? 'unspecified floor' : currentFloorLabel }}.
              </div>
              <div
                v-for="r in currentFloorReports"
                :key="r.id"
                class="b3m-person-row"
                :class="{ crit: isCritical(r.status), selected: selectedPersonId === r.id }"
                @click="onSelectPerson(r)"
              >
                <div class="b3m-person-top">
                  <strong class="b3m-person-name">{{ r.name || 'Unnamed' }}</strong>
                  <span class="b3m-person-status" :class="{ 'txt-red': isCritical(r.status) }">
                    {{ formatStatus(r.status) }}
                  </span>
                </div>
                <div class="b3m-person-meta">
                  <span v-if="r.approx" class="b3m-approx">[~APPROX]</span>
                  <span v-if="r.phone">{{ r.phone }}</span>
                  <span v-if="r.source">[{{ String(r.source).toUpperCase() }}]</span>
                </div>
                <div v-if="r.medical_notes" class="b3m-person-notes">{{ r.medical_notes }}</div>
              </div>
            </div>

            <!-- Floor Clearance Control (Honest 250m Sector Scope Disclosure) -->
            <div v-if="token && activeGrid?.grid_id" class="b3m-clear-box">
              <div class="b3m-clear-title">FLOOR CLEARANCE (250M SECTOR)</div>
              <div class="b3m-clear-inputs">
                <label>
                  FROM
                  <input v-model.number="clearFrom" type="number" class="b3m-num-in" />
                </label>
                <label>
                  TO
                  <input v-model.number="clearTo" type="number" class="b3m-num-in" />
                </label>
                <button
                  type="button"
                  class="b3m-clear-btn"
                  :disabled="clearBusy"
                  @click="confirmingClear = true; clearFeedback = ''"
                >
                  CLEAR
                </button>
              </div>

              <!-- Secondary Confirmation with Explicit 250m Sector Warning -->
              <div v-if="confirmingClear" class="b3m-confirm-panel">
                <div class="b3m-confirm-warn">
                  <strong>SCOPE WARNING:</strong> Clearing <strong>{{ clearFrom }}F–{{ clearTo }}F</strong>
                  applies to the <strong>ENTIRE 250m danger sector ({{ sectorCoord }})</strong>,
                  not only {{ displayName }}.
                </div>
                <div class="b3m-confirm-actions">
                  <button type="button" class="b3m-btn-ghost" :disabled="clearBusy" @click="confirmingClear = false">
                    CANCEL
                  </button>
                  <button type="button" class="b3m-btn-danger" :disabled="clearBusy" @click="executeClear">
                    {{ clearBusy ? 'CLEARING…' : 'CONFIRM SECTOR CLEAR' }}
                  </button>
                </div>
              </div>

              <div v-if="clearFeedback" class="b3m-feedback" :class="{ err: clearIsError }">
                {{ clearFeedback }}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { X } from 'lucide-vue-next';
import Building3DViewer from '../demo/Building3DViewer.vue';
import { clearDangerZone } from '../../api.js';
import {
  estimateBuildingFloors,
  normalizeFootprintClipPath,
  buildWindowedFloors,
  formatGridCoord,
} from '../../lib/building3d.js';

const props = defineProps({
  open:            { type: Boolean, default: false },
  building:        { type: Object, default: null },
  activeGrid:      { type: Object, default: null },
  buildingReports: { type: Array, default: () => [] },
  token:           { type: String, default: '' },
});

const emit = defineEmits(['close', 'cleared', 'selectPerson']);

const selectedFloor = ref(0);
const showUnspecified = ref(false);
const selectedPersonId = ref('');
const windowMode = ref('active');
const clearFrom = ref(0);
const clearTo = ref(0);
const confirmingClear = ref(false);
const clearBusy = ref(false);
const clearFeedback = ref('');
const clearIsError = ref(false);

const CRITICAL_SET = new Set([
  'need_help',
  'injured',
  'missing',
  'verified_missing',
  'potentially_missing',
  'awaiting_response',
]);

function isCritical(status) {
  return CRITICAL_SET.has(status);
}

function formatStatus(status) {
  return String(status || 'unknown').replace(/_/g, ' ').toUpperCase();
}

const displayName = computed(() => {
  const b = props.building;
  if (!b) return 'Unnamed Building';
  return b.name_tc || b.name_en || 'Unnamed Building';
});

const sectorCoord = computed(() => formatGridCoord(props.activeGrid?.grid_id));

const floorMeta = computed(() => estimateBuildingFloors(props.building || {}));

const footprint = computed(() => normalizeFootprintClipPath(props.building?.ring || []));

const windowed = computed(() =>
  buildWindowedFloors({
    totalFloors: floorMeta.value.totalFloors,
    reports: props.buildingReports,
    selectedFloor: selectedFloor.value,
    maxWindow: 8,
    mode: windowMode.value,
  })
);

const currentFloorLabel = computed(() => {
  const n = selectedFloor.value;
  if (n === 0) return 'G/F';
  if (n < 0) return `B${Math.abs(n)}`;
  return `${n}/F`;
});

const currentFloorReports = computed(() => {
  if (showUnspecified.value) return windowed.value.unspecifiedReports;
  const row = windowed.value.elevationSpine.find((f) => f.num === selectedFloor.value);
  return row ? row.reports : [];
});

const currentCriticalCount = computed(() =>
  currentFloorReports.value.filter((r) => isCritical(r.status)).length
);

function selectFloor(num) {
  showUnspecified.value = false;
  selectedFloor.value = num;
  clearFrom.value = num;
  clearTo.value = num;
  confirmingClear.value = false;
}

function onSelectPerson(report) {
  if (!report?.id) return;
  selectedPersonId.value = report.id;
  emit('selectPerson', report.id);
}

async function executeClear() {
  if (!props.activeGrid?.grid_id || !props.token) return;
  clearBusy.value = true;
  clearFeedback.value = '';
  clearIsError.value = false;
  try {
    const lo = Math.min(Number(clearFrom.value) || 0, Number(clearTo.value) || 0);
    const hi = Math.max(Number(clearFrom.value) || 0, Number(clearTo.value) || 0);
    const res = await clearDangerZone(props.activeGrid.grid_id, props.token, {
      floor_from: lo,
      floor_to: hi,
    });
    if (res && res.ok !== false) {
      confirmingClear.value = false;
      clearFeedback.value = `Cleared ${lo}F–${hi}F in sector ${sectorCoord.value}.`;
      emit('cleared', props.activeGrid.grid_id);
    } else {
      clearIsError.value = true;
      clearFeedback.value = res?.error || 'Failed to clear floor range.';
    }
  } catch (err) {
    clearIsError.value = true;
    clearFeedback.value = err?.message || 'Failed to clear floor range.';
  } finally {
    clearBusy.value = false;
  }
}

watch(
  () => [props.open, props.building?.key],
  ([isOpen]) => {
    if (!isOpen || !props.building) return;
    confirmingClear.value = false;
    clearFeedback.value = '';
    clearIsError.value = false;
    selectedPersonId.value = '';
    const init = buildWindowedFloors({
      totalFloors: floorMeta.value.totalFloors,
      reports: props.buildingReports,
      selectedFloor: null,
      maxWindow: 8,
      mode: 'active',
    });
    selectedFloor.value = init.activeFloor;
    showUnspecified.value =
      init.elevationSpine.every((f) => !f.hasReports) && init.unspecifiedReports.length > 0;
    clearFrom.value = init.activeFloor;
    clearTo.value = init.activeFloor;
  },
  { immediate: true }
);

function onKeydown(e) {
  if (props.open && e.key === 'Escape') {
    emit('close');
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onUnmounted(() => window.removeEventListener('keydown', onKeydown));
</script>

<style scoped>
/* ── Style C Single-Hue (Grayscale + Red) 3D Building Inspector Modal ── */
.b3m-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(13, 13, 13, 0.62);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2600;
  padding: 16px;
}
.b3m-modal {
  background: #ffffff;
  border: 2px solid #0d0d0d;
  border-radius: 1px;
  width: min(940px, 95vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  font-family: 'Inter', 'PingFang HK', 'Noto Sans TC', system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
}
.b3m-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  padding: 10px 14px;
  background: #0d0d0d;
  color: #f5f5f5;
  flex-shrink: 0;
}
.b3m-head-main { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.b3m-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.b3m-title { font-size: 13px; font-weight: 800; color: #ffffff; }
.b3m-tag {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  font-weight: 700;
  color: #d4d4d8;
}
.b3m-tag.tag-est { color: #a1a1aa; }
.b3m-sub {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #a1a1aa;
}
.b3m-close {
  border: 0;
  background: transparent;
  color: #f5f5f5;
  cursor: pointer;
  padding: 2px;
}
.b3m-close:hover { color: #ef4444; }

.b3m-body {
  display: grid;
  grid-template-columns: 112px minmax(0, 1fr) 290px;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.b3m-col-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 8px;
  background: #f8f9fa;
  border-bottom: 1px solid #e2e4e8;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  font-weight: 700;
  color: #111318;
  flex-shrink: 0;
}

/* Elevation Spine */
.b3m-spine {
  display: flex;
  flex-direction: column;
  border-right: 1px solid #e2e4e8;
  min-height: 0;
  background: #ffffff;
}
.b3m-spine-list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}
.b3m-spine-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  padding: 4px 8px;
  border: none;
  border-bottom: 1px solid #f0f1f4;
  border-left: 3px solid transparent;
  background: #ffffff;
  color: #71717a;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  font-weight: 600;
  cursor: pointer;
  text-align: left;
}
.b3m-spine-row:hover { background: #f4f5f6; color: #111318; }
.b3m-spine-row.populated { border-left-color: #71717a; color: #111318; }
.b3m-spine-row.crit { border-left-color: #ef4444; color: #c81e1e; font-weight: 800; }
.b3m-spine-row.active { background: #111318; color: #ffffff; border-left-color: #ef4444; }
.sp-cnt { font-weight: 800; }
.b3m-unspec-btn {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-top: 1px dashed #a1a1aa;
  background: repeating-linear-gradient(-45deg, #fafafa, #fafafa 4px, #f4f5f6 4px, #f4f5f6 8px);
  color: #111318;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 700;
  cursor: pointer;
}
.b3m-unspec-btn.active { background: #111318; color: #ffffff; }

/* Stage Column */
.b3m-stage-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px;
  overflow-y: auto;
  background: #ffffff;
  min-width: 0;
}
.b3m-stage-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.b3m-mode-group { display: inline-flex; border: 1px solid #d4d6dc; }
.b3m-mode-btn {
  padding: 3px 8px;
  border: none;
  background: #ffffff;
  color: #52525b;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 700;
  cursor: pointer;
}
.b3m-mode-btn.active { background: #111318; color: #ffffff; }
.b3m-window-note {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  color: #71717a;
}

/* Roster & Clearance Column */
.b3m-roster-col {
  display: flex;
  flex-direction: column;
  border-left: 1px solid #e2e4e8;
  min-height: 0;
  background: #ffffff;
}
.b3m-roster-counts { display: inline-flex; gap: 6px; font-size: 9px; color: #52525b; }
.txt-red { color: #c81e1e; font-weight: 800; }
.b3m-roster-list { flex: 1; overflow-y: auto; display: flex; flex-direction: column; }
.b3m-empty {
  padding: 16px 10px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #71717a;
}
.b3m-person-row {
  padding: 7px 10px;
  border-bottom: 1px solid #e2e4e8;
  border-left: 4px solid #9ca3af;
  cursor: pointer;
  background: #ffffff;
}
.b3m-person-row.crit { border-left-color: #ef4444; }
.b3m-person-row:hover, .b3m-person-row.selected { background: #f4f5f6; }
.b3m-person-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 11px; }
.b3m-person-name { color: #111318; }
.b3m-person-status {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 800;
  color: #52525b;
}
.b3m-person-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  color: #71717a;
}
.b3m-approx { color: #111318; font-weight: 700; }
.b3m-person-notes {
  margin-top: 3px;
  font-size: 10px;
  color: #52525b;
  line-height: 1.35;
}

/* Clearance Box */
.b3m-clear-box {
  border-top: 1px solid #e2e4e8;
  padding: 8px 10px;
  background: #f8f9fa;
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}
.b3m-clear-title {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 700;
  color: #52525b;
  letter-spacing: 0.04em;
}
.b3m-clear-inputs { display: flex; align-items: flex-end; gap: 6px; }
.b3m-clear-inputs label {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 8.5px;
  font-weight: 700;
  color: #52525b;
}
.b3m-num-in {
  width: 100%;
  height: 24px;
  padding: 0 5px;
  border: 1px solid #d4d6dc;
  border-radius: 1px;
  background: #ffffff;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #111318;
  box-sizing: border-box;
}
.b3m-clear-btn {
  height: 24px;
  padding: 0 10px;
  background: #111318;
  color: #ffffff;
  border: 1px solid #111318;
  border-radius: 1px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 700;
  cursor: pointer;
}
.b3m-clear-btn:hover { background: #c81e1e; border-color: #c81e1e; }
.b3m-confirm-panel {
  border: 1px dashed #ef4444;
  background: #ffffff;
  padding: 7px 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.b3m-confirm-warn { font-size: 10px; color: #111318; line-height: 1.4; }
.b3m-confirm-warn strong { color: #c81e1e; }
.b3m-confirm-actions { display: flex; justify-content: flex-end; gap: 6px; }
.b3m-btn-ghost {
  height: 24px;
  padding: 0 8px;
  background: #ffffff;
  color: #52525b;
  border: 1px solid #d4d6dc;
  border-radius: 1px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 700;
  cursor: pointer;
}
.b3m-btn-danger {
  height: 24px;
  padding: 0 8px;
  background: #c81e1e;
  color: #ffffff;
  border: 1px solid #c81e1e;
  border-radius: 1px;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9px;
  font-weight: 700;
  cursor: pointer;
}
.b3m-feedback {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  color: #111318;
}
.b3m-feedback.err { color: #c81e1e; }
</style>
