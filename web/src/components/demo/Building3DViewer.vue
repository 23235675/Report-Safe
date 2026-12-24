<script setup>
import { ref, computed } from 'vue';

const props = defineProps({
  floors:            { type: Array, default: () => [] }, // top -> bottom [{ num, label, reports, tone }]
  selectedFloor:     { type: Number, default: 22 },
  buildingName:      { type: String, default: "1 Queen's Rd Central · HSBC Main Building" },
  selectedPersonId:  { type: String, default: '' },
  theme:             { type: String, default: 'demo' }, // 'demo' | 'eoc'
  footprintClipPath: { type: String, default: '' },
  aspectRatio:       { type: Number, default: 1.55 },
  showChips:         { type: Boolean, default: true },
});

const emit = defineEmits(['selectFloor', 'selectPerson']);

const rotZ   = ref(-36);
const tiltX  = ref(58);
const spread = ref(28);

const orderedBottomUp = computed(() =>
  [...props.floors].sort((a, b) => a.num - b.num)
);

const totalHeightPx = computed(() => Math.max(240, orderedBottomUp.value.length * spread.value + 140));

const plateDims = computed(() => {
  const ratio = Math.max(0.55, Math.min(2.0, Number(props.aspectRatio) || 1.55));
  const baseW = ratio >= 1 ? 220 : Math.round(165 * ratio);
  const baseH = ratio >= 1 ? Math.round(220 / ratio) : 165;
  return { width: `${baseW}px`, height: `${baseH}px` };
});

const towerStyle = computed(() => ({
  ...plateDims.value,
  transform: `rotateX(${tiltX.value}deg) rotateZ(${rotZ.value}deg)`,
}));

const footprintStyle = computed(() => (
  props.footprintClipPath ? { clipPath: props.footprintClipPath } : {}
));

function setView(preset) {
  if (preset === 'iso') {
    tiltX.value = 58;
    rotZ.value = -36;
    spread.value = 28;
  } else if (preset === 'front') {
    tiltX.value = 78;
    rotZ.value = 0;
    spread.value = 32;
  } else if (preset === 'top') {
    tiltX.value = 18;
    rotZ.value = 0;
    spread.value = 16;
  }
}

const FALLBACK_SLOTS = [
  { x: 16, y: 24 }, { x: 34, y: 22 }, { x: 52, y: 24 }, { x: 70, y: 24 },
  { x: 85, y: 28 }, { x: 18, y: 50 }, { x: 39, y: 48 }, { x: 61, y: 50 },
  { x: 82, y: 54 }, { x: 22, y: 76 }, { x: 50, y: 78 }, { x: 76, y: 76 },
];

function personPos(report, index) {
  if (typeof report.floor_x === 'number' && typeof report.floor_y === 'number') {
    return {
      left: `${Math.max(10, Math.min(90, report.floor_x))}%`,
      top: `${Math.max(12, Math.min(88, report.floor_y))}%`,
    };
  }
  const s = FALLBACK_SLOTS[index % FALLBACK_SLOTS.length];
  return { left: `${s.x}%`, top: `${s.y}%` };
}

function statusClass(status) {
  if (props.theme === 'eoc') {
    if (['need_help', 'injured', 'missing', 'awaiting_response', 'potentially_missing', 'verified_missing'].includes(status)) {
      return 'p-red';
    }
    return 'p-mono';
  }
  if (['need_help', 'injured'].includes(status)) return 'p-red';
  if (['missing', 'awaiting_response', 'potentially_missing', 'verified_missing'].includes(status)) return 'p-amber';
  if (status === 'rescued') return 'p-blue';
  return 'p-green';
}

function plateTransform(idx) {
  return { ...plateDims.value, transform: `translateZ(${idx * spread.value}px)` };
}

function onPersonClick(floorNum, report) {
  emit('selectFloor', floorNum);
  emit('selectPerson', report);
}
</script>

<template>
  <div class="b3d-wrap" :class="{ 'b3d-eoc': theme === 'eoc' }">
    <!-- Camera Toolbar -->
    <div class="b3d-toolbar">
      <div class="b3d-presets">
        <button type="button" class="b3d-btn" @click="setView('iso')">Isometric 3D</button>
        <button type="button" class="b3d-btn" @click="setView('front')">Front Cutaway</button>
        <button type="button" class="b3d-btn" @click="setView('top')">Top-Down</button>
      </div>
      <div class="b3d-sliders">
        <label>Rotate <input v-model.number="rotZ" type="range" min="-180" max="180" /></label>
        <label>Tilt <input v-model.number="tiltX" type="range" min="15" max="82" /></label>
        <label>Explode <input v-model.number="spread" type="range" min="16" max="46" /></label>
      </div>
    </div>

    <!-- True CSS 3D Scene -->
    <div class="b3d-stage" :style="{ minHeight: Math.min(500, Math.max(330, totalHeightPx)) + 'px' }">
      <div class="b3d-scene">
        <div class="b3d-tower" :style="towerStyle">
          <!-- Ground Base -->
          <div class="b3d-ground">
            <div v-if="footprintClipPath" class="b3d-ground-shape" :style="footprintStyle"></div>
            <span>{{ buildingName }}</span>
          </div>

          <!-- Floor Plates -->
          <div
            v-for="(row, idx) in orderedBottomUp"
            :key="row.num"
            class="b3d-floor"
            :class="[row.tone, { selected: selectedFloor === row.num, 'has-footprint': Boolean(footprintClipPath) }]"
            :style="plateTransform(idx)"
            @click.stop="emit('selectFloor', row.num)"
          >
            <div v-if="footprintClipPath" class="b3d-plate-shape" :class="[row.tone, { selected: selectedFloor === row.num }]" :style="footprintStyle"></div>
            <div v-else class="b3d-rooms">
              <span>W</span><span>N-Core</span><span>E</span>
              <span>Stair</span><span>Lobby</span><span>S-Hall</span>
            </div>
            <div class="b3d-label">{{ row.label }} ({{ row.reports.length }})</div>

            <!-- Upright People Pins at Distinct Indoor Coordinates -->
            <div
              v-for="(r, pi) in row.reports"
              :key="r.id"
              class="b3d-person-anchor"
              :style="personPos(r, pi)"
              :title="`${r.name} — ${r.status}${r.floor_zone ? ' | ' + r.floor_zone : ''}`"
              @click.stop="onPersonClick(row.num, r)"
            >
              <div class="b3d-person" :class="[statusClass(r.status), { active: selectedPersonId === r.id }]">
                <span class="b3d-head"></span>
                <span class="b3d-body"></span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-if="theme === 'eoc'" class="b3d-legend">
        <span><i class="lg-dot lg-red"></i>Distress / Unverified</span>
        <span><i class="lg-dot lg-mono"></i>Safe / Rescued</span>
      </div>
      <div v-else class="b3d-legend">
        <span><i class="lg-dot lg-red"></i>Need Help / Injured</span>
        <span><i class="lg-dot lg-amber"></i>Missing / Awaiting</span>
        <span><i class="lg-dot lg-blue"></i>Rescued</span>
        <span><i class="lg-dot lg-green"></i>Safe</span>
      </div>
    </div>

    <!-- Quick-Jump Floor Pills -->
    <div v-if="showChips" class="b3d-floor-chips">
      <button
        v-for="row in floors"
        :key="row.num"
        type="button"
        class="b3d-chip"
        :class="[row.tone, { selected: selectedFloor === row.num }]"
        @click="emit('selectFloor', row.num)"
      >
        {{ row.label }} <small>({{ row.reports.length }})</small>
      </button>
    </div>
  </div>
</template>

<style scoped>
.b3d-wrap { display: flex; flex-direction: column; gap: 8px; }
.b3d-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; background: #0f172a; color: #e2e8f0; padding: 7px 10px; border-radius: 8px; font-size: 11px; }
.b3d-presets { display: flex; gap: 5px; }
.b3d-btn { background: #1e293b; color: #f8fafc; border: 1px solid #334155; border-radius: 5px; padding: 4px 8px; font-size: 10.5px; font-weight: 700; cursor: pointer; }
.b3d-btn:hover { background: #334155; border-color: #38bdf8; }
.b3d-sliders { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.b3d-sliders label { display: flex; align-items: center; gap: 5px; font-size: 10.5px; color: #cbd5e1; }
.b3d-sliders input[type="range"] { width: 68px; cursor: pointer; }

.b3d-stage {
  position: relative;
  background: radial-gradient(circle at 50% 42%, #1e293b 0%, #0f172a 100%);
  border-radius: 10px;
  border: 1px solid #334155;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px 10px 40px;
}
.b3d-scene {
  perspective: 1200px;
  width: 280px;
  height: 260px;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 145px;
}
.b3d-tower {
  position: relative;
  width: 230px;
  height: 145px;
  transform-style: preserve-3d;
  transition: transform 0.25s ease;
}
.b3d-ground {
  position: absolute;
  inset: -18px;
  background: rgba(15, 23, 42, 0.85);
  border: 1.5px dashed #475569;
  border-radius: 6px;
  transform: translateZ(-10px);
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding-bottom: 4px;
  font-size: 9px;
  font-weight: 700;
  color: #94a3b8;
  text-align: center;
}
.b3d-floor {
  position: absolute;
  width: 230px;
  height: 145px;
  border-radius: 4px;
  border: 1.5px solid rgba(255, 255, 255, 0.45);
  box-shadow: 0 3px 0 rgba(15, 23, 42, 0.55);
  background: rgba(148, 163, 184, 0.2);
  transform-style: preserve-3d;
  cursor: pointer;
  pointer-events: auto;
  transition: transform 0.22s ease, box-shadow 0.2s, border-color 0.2s;
}
.b3d-floor:hover { border-color: #ffffff; filter: brightness(1.12); }
.b3d-floor.selected { border: 2.5px solid #38bdf8; box-shadow: 0 0 20px rgba(56, 189, 248, 0.8); }
.b3d-floor.red   { background: rgba(239, 68, 68, 0.44); border-color: #fca5a5; }
.b3d-floor.amber { background: rgba(245, 158, 11, 0.44); border-color: #fcd34d; }
.b3d-floor.blue  { background: rgba(59, 130, 246, 0.44); border-color: #93c5fd; }
.b3d-floor.green { background: rgba(34, 197, 94, 0.40); border-color: #86efac; }
.b3d-floor.empty { background: rgba(100, 116, 139, 0.16); border-color: rgba(148, 163, 184, 0.35); }

.b3d-rooms {
  position: absolute;
  inset: 0;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  grid-template-rows: repeat(2, 1fr);
  pointer-events: none;
}
.b3d-rooms span {
  border: 0.5px solid rgba(255, 255, 255, 0.2);
  font-size: 7.5px;
  color: rgba(255, 255, 255, 0.48);
  padding: 2px 3px;
  font-weight: 700;
}
.b3d-label {
  position: absolute;
  right: -62px;
  top: 50%;
  transform: translateY(-50%);
  background: rgba(15, 23, 42, 0.92);
  color: #f8fafc;
  font-family: monospace;
  font-size: 9.5px;
  font-weight: 800;
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid rgba(255,255,255,0.22);
  white-space: nowrap;
}
.b3d-person-anchor {
  position: absolute;
  transform-style: preserve-3d;
  cursor: pointer;
}
.b3d-person {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  transform: translate(-50%, -100%) rotateX(-90deg);
  transform-origin: bottom center;
  transition: transform 0.15s;
}
.b3d-person.active {
  transform: translate(-50%, -100%) rotateX(-90deg) scale(1.45);
}
.b3d-head {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  background: #fff;
  border: 1.5px solid #0f172a;
}
.b3d-body {
  width: 8.5px;
  height: 10.5px;
  border-radius: 3px 3px 1px 1px;
  border: 1px solid #fff;
}
.b3d-person.p-red .b3d-body   { background: #dc2626; box-shadow: 0 0 7px #ef4444; }
.b3d-person.p-amber .b3d-body { background: #d97706; box-shadow: 0 0 6px #f59e0b; }
.b3d-person.p-blue .b3d-body  { background: #2563eb; box-shadow: 0 0 6px #3b82f6; }
.b3d-person.p-green .b3d-body { background: #16a34a; box-shadow: 0 0 6px #22c55e; }
.b3d-person.active .b3d-head  { border-color: #38bdf8; box-shadow: 0 0 8px #38bdf8; }

.b3d-legend {
  position: absolute;
  bottom: 8px;
  left: 10px;
  right: 10px;
  display: flex;
  justify-content: center;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 10.5px;
  color: #cbd5e1;
}
.b3d-legend span { display: inline-flex; align-items: center; gap: 4px; }
.lg-dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; }
.lg-red { background: #ef4444; }
.lg-amber { background: #f59e0b; }
.lg-blue { background: #3b82f6; }
.lg-green { background: #22c55e; }

.b3d-floor-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.b3d-chip {
  border: 1.5px solid #cbd5e1;
  background: #f8fafc;
  color: #0f172a;
  font-family: monospace;
  font-size: 10.5px;
  font-weight: 700;
  padding: 4px 7px;
  border-radius: 5px;
  cursor: pointer;
}
.b3d-chip.red   { background: #fee2e2; border-color: #f87171; color: #991b1b; }
.b3d-chip.amber { background: #fef3c7; border-color: #fbbf24; color: #92400e; }
.b3d-chip.blue  { background: #dbeafe; border-color: #60a5fa; color: #1d4ed8; }
.b3d-chip.green { background: #dcfce7; border-color: #4ade80; color: #166534; }
.b3d-chip.selected { outline: 2px solid #0284c7; outline-offset: 1px; }

/* Real GeoJSON footprint shape layer inside floor plate */
.b3d-floor.has-footprint {
  background: transparent !important;
  border-color: transparent !important;
  box-shadow: none !important;
}
.b3d-plate-shape {
  position: absolute;
  inset: 0;
  background: rgba(148, 163, 184, 0.25);
  pointer-events: none;
}
.b3d-ground-shape {
  position: absolute;
  inset: 14px;
  background: rgba(113, 113, 122, 0.16);
  pointer-events: none;
}

/* ── Style C EOC Single-Hue (Grayscale + Red) Theme Override ── */
.b3d-eoc {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-variant-numeric: tabular-nums;
}
.b3d-eoc .b3d-toolbar {
  background: #f8f9fa;
  color: #111318;
  border: 1px solid #e2e4e8;
  border-radius: 1px;
  padding: 6px 8px;
}
.b3d-eoc .b3d-btn {
  background: #ffffff;
  color: #111318;
  border: 1px solid #d4d6dc;
  border-radius: 1px;
  font-family: inherit;
  font-size: 9.5px;
  text-transform: uppercase;
  padding: 3px 8px;
}
.b3d-eoc .b3d-btn:hover {
  background: #111318;
  color: #ffffff;
  border-color: #111318;
}
.b3d-eoc .b3d-sliders label {
  color: #52525b;
  font-size: 9.5px;
  text-transform: uppercase;
}
.b3d-eoc .b3d-sliders input[type="range"] {
  accent-color: #111318;
}
.b3d-eoc .b3d-stage {
  background: #f4f5f6;
  border: 1px solid #e2e4e8;
  border-radius: 1px;
}
.b3d-eoc .b3d-ground {
  background: #ffffff;
  border: 1px dashed #a1a1aa;
  border-radius: 1px;
  color: #52525b;
}
.b3d-eoc .b3d-plate-shape {
  background: rgba(161, 161, 170, 0.24);
  outline: 1px solid #a1a1aa;
}
.b3d-eoc .b3d-plate-shape.crit {
  background: rgba(239, 68, 68, 0.28);
}
.b3d-eoc .b3d-plate-shape.mono {
  background: rgba(82, 82, 91, 0.22);
}
.b3d-eoc .b3d-plate-shape.selected {
  background: rgba(17, 19, 24, 0.16);
}
.b3d-eoc .b3d-plate-shape.crit.selected {
  background: rgba(239, 68, 68, 0.45);
}
.b3d-eoc .b3d-label {
  background: #111318;
  color: #ffffff;
  border: 1px solid #111318;
  border-radius: 1px;
  font-size: 9px;
}
.b3d-eoc .b3d-floor.crit .b3d-label {
  background: #c81e1e;
  border-color: #c81e1e;
}
.b3d-eoc .b3d-person.p-red .b3d-body {
  background: #ef4444;
  box-shadow: none;
  border-color: #111318;
}
.b3d-eoc .b3d-person.p-mono .b3d-body {
  background: #52525b;
  box-shadow: none;
  border-color: #111318;
}
.b3d-eoc .b3d-person.active .b3d-head {
  border-color: #ef4444;
  box-shadow: none;
}
.b3d-eoc .b3d-legend {
  color: #52525b;
  font-size: 9.5px;
}
.b3d-eoc .lg-mono {
  background: #52525b;
}
</style>
