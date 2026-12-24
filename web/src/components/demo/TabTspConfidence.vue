<script setup>
import { ref, computed } from 'vue';

const props = defineProps({
  towers:         { type: Array, default: () => [] },
  inferredStates: { type: Array, default: () => [] },
});

const emit = defineEmits(['synced', 'log']);

const insideZone    = ref(true);
const towerStatus   = ref('UP');
const silentMinutes = ref(95);
const replyStatus   = ref('none');
const busy          = ref(false);
const spotlight     = ref(null);

const currentSpotlight = computed(() =>
  spotlight.value ||
  props.inferredStates.find((s) => s.subscriber_token === 'demo-tsp-spotlight') ||
  null
);

async function runSpotlightSim() {
  busy.value = true;
  try {
    const res = await fetch('/api/admin/demo/tsp-sim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscriber_token: 'demo-tsp-spotlight',
        tower_id: 'TOWER-SOUTH-ABERDEEN',
        inside_zone: insideZone.value,
        silent_minutes: silentMinutes.value,
        tower_status: towerStatus.value,
        reply_status: replyStatus.value,
      }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    spotlight.value = json.data;
    emit('log', `TSP Simulator -> ${json.data.status} (Risk ${json.data.risk_score}% | Confidence ${json.data.confidence_score}%)`);
    emit('synced');
  } catch (err) {
    emit('log', `TSP sim failed: ${err.message}`, false);
  } finally {
    busy.value = false;
  }
}

async function runMassOutage(clear = false) {
  busy.value = true;
  try {
    const res = await fetch('/api/admin/demo/mass-outage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tower_id: 'TOWER-SOUTH-ABERDEEN', count: 8, clear }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    if (clear) {
      emit('log', 'Cleared simulated mass-outage devices.');
    } else {
      emit('log', `Simulated ${json.data.inserted} offline phones on UP tower -> ${json.data.areaOutageCount} flagged AREA_OUTAGE_SUSPECTED`);
    }
    emit('synced');
  } catch (err) {
    emit('log', `Mass outage sim failed: ${err.message}`, false);
  } finally {
    busy.value = false;
  }
}

async function toggleTower(tower) {
  const nextStatus = tower.status === 'UP' ? 'DOWN' : 'UP';
  busy.value = true;
  try {
    const res = await fetch('/api/admin/demo/tower', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tower_id: tower.tower_id, status: nextStatus }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    if (tower.tower_id === 'TOWER-SOUTH-ABERDEEN') towerStatus.value = nextStatus;
    emit('log', `Tower ${tower.tower_id} switched to ${nextStatus} -> TSP scores recomputed`);
    emit('synced');
  } catch (err) {
    emit('log', `Tower toggle failed: ${err.message}`, false);
  } finally {
    busy.value = false;
  }
}

function setPreset(patch) {
  if (patch.insideZone !== undefined) insideZone.value = patch.insideZone;
  if (patch.towerStatus !== undefined) towerStatus.value = patch.towerStatus;
  if (patch.silentMinutes !== undefined) silentMinutes.value = patch.silentMinutes;
  if (patch.replyStatus !== undefined) replyStatus.value = patch.replyStatus;
  runSpotlightSim();
}
</script>

<template>
  <div class="tsp-wrap">
    <div class="top-grid">
      <!-- Interactive Controls -->
      <div class="card">
        <h3>TSP Confidence Score Sandbox (Real Backend Calculation)</h3>
        <p class="sub">
          Toggle conditions for one test citizen to see exactly how <code>tspInferenceEngine.js</code> calculates
          the <strong>Missing Risk Score</strong> and <strong>Confidence Score</strong>.
        </p>

        <div class="ctrl-group">
          <div class="lbl">1. Citizen GPS Location</div>
          <div class="seg">
            <button :class="{ active: insideZone }" @click="setPreset({ insideZone: true })">Inside Disaster Zone</button>
            <button :class="{ active: !insideZone }" @click="setPreset({ insideZone: false })">Walked Out of Zone</button>
          </div>
        </div>

        <div class="ctrl-group">
          <div class="lbl">2. Cell Tower Status</div>
          <div class="seg">
            <button :class="{ active: towerStatus === 'UP' }" @click="setPreset({ towerStatus: 'UP' })">Tower UP (Normal)</button>
            <button :class="{ active: towerStatus === 'DOWN' }" @click="setPreset({ towerStatus: 'DOWN' })">Tower DOWN (Broken)</button>
          </div>
        </div>

        <div class="ctrl-group">
          <div class="lbl">3. Silent Duration (No Signal)</div>
          <div class="seg three">
            <button :class="{ active: silentMinutes <= 30 }" @click="setPreset({ silentMinutes: 10 })">10 min</button>
            <button :class="{ active: silentMinutes > 30 && silentMinutes <= 120 }" @click="setPreset({ silentMinutes: 95 })">95 min (&gt;1h)</button>
            <button :class="{ active: silentMinutes > 120 }" @click="setPreset({ silentMinutes: 150 })">150 min (&gt;2h)</button>
          </div>
        </div>

        <div class="ctrl-group">
          <div class="lbl">4. Citizen Direct Reply / Override</div>
          <div class="seg four">
            <button :class="{ active: replyStatus === 'none' }" @click="setPreset({ replyStatus: 'none' })">No Reply</button>
            <button :class="{ active: replyStatus === 'safe' }" @click="setPreset({ replyStatus: 'safe' })">Safe (SMS)</button>
            <button :class="{ active: replyStatus === 'need_help' }" @click="setPreset({ replyStatus: 'need_help' })">SOS</button>
            <button :class="{ active: replyStatus === 'proxy' }" @click="setPreset({ replyStatus: 'proxy' })">Family Proxy</button>
          </div>
        </div>

        <div class="mass-box">
          <strong>Mass-Outage Auto-Protection (≥70% &amp; ≥5 Phones Silent on UP Tower)</strong>
          <div class="mass-btns">
            <button class="btn-amber" :disabled="busy" @click="runMassOutage(false)">
              Simulate 8 Phones Offline Together
            </button>
            <button class="btn-xs" :disabled="busy" @click="runMassOutage(true)">
              Clear Mass Outage
            </button>
          </div>
        </div>
      </div>

      <!-- Live Calculation Breakdown -->
      <div class="card result-card">
        <h3>Live Algorithm Output &amp; Formula Breakdown</h3>
        <div v-if="!currentSpotlight" class="empty">
          Click any toggle on the left to run the real TSP calculation engine.
        </div>
        <template v-else>
          <div class="status-banner" :class="currentSpotlight.status">
            <div>
              <div class="st-small">INFERRED STATUS</div>
              <div class="st-main">{{ currentSpotlight.status }}</div>
              <div class="st-reason">Reason: <code>{{ currentSpotlight.reason }}</code></div>
            </div>
            <div class="gauges">
              <div class="gauge">
                <div class="g-val">{{ currentSpotlight.risk_score ?? 0 }}%</div>
                <div class="g-lbl">Missing Risk</div>
              </div>
              <div class="gauge">
                <div class="g-val">{{ currentSpotlight.confidence_score ?? 0 }}%</div>
                <div class="g-lbl">Confidence</div>
              </div>
            </div>
          </div>

          <div class="bar-track">
            <div class="bar-fill" :class="currentSpotlight.status" :style="{ width: (currentSpotlight.risk_score ?? 0) + '%' }"></div>
          </div>

          <div class="breakdown-list">
            <div v-for="(item, idx) in (currentSpotlight.breakdown || [])" :key="idx" class="bd-row">
              <div>
                <strong>{{ item.factor }}</strong>
                <div class="bd-note">{{ item.note }}</div>
              </div>
              <span class="bd-delta">{{ item.delta }}</span>
            </div>
          </div>
        </template>
      </div>
    </div>

    <!-- All Towers & Inferred Table -->
    <div class="bottom-grid">
      <div class="card">
        <h3>All Hong Kong Cell Towers (UP ↔ DOWN)</h3>
        <div v-for="tw in towers" :key="tw.tower_id" class="tower-row">
          <div>
            <strong>{{ tw.tower_id }}</strong>
            <div class="bd-note">{{ tw.name || '' }}</div>
          </div>
          <button
            class="btn-sm"
            :class="tw.status === 'UP' ? 'btn-green' : 'btn-red'"
            :disabled="busy"
            @click="toggleTower(tw)"
          >
            {{ tw.status === 'UP' ? 'UP (Click to Shut Down)' : 'DOWN (Click to Restore)' }}
          </button>
        </div>
      </div>

      <div class="card">
        <h3>Live Inferred States ({{ inferredStates.length }})</h3>
        <div class="tbl-scroll">
          <table class="mini-tbl">
            <thead>
              <tr><th>Subscriber</th><th>Status</th><th>Risk</th><th>Conf.</th><th>Reason</th></tr>
            </thead>
            <tbody>
              <tr v-for="s in inferredStates.slice(0, 25)" :key="s.subscriber_token">
                <td class="mono">{{ (s.subscriber_token || '').slice(0, 14) }}</td>
                <td><span class="pill" :class="s.status">{{ s.status }}</span></td>
                <td>{{ s.risk_score ?? '—' }}%</td>
                <td>{{ s.confidence_score ?? '—' }}%</td>
                <td class="mono">{{ s.reason || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tsp-wrap { display: flex; flex-direction: column; gap: 12px; }
.top-grid, .bottom-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.card { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px; }
.card h3 { margin: 0 0 6px; font-size: 13.5px; color: #0f172a; }
.sub { margin: 0 0 10px; font-size: 11.5px; color: #475569; }
.ctrl-group { margin-bottom: 9px; }
.lbl { font-size: 11px; font-weight: 700; color: #334155; margin-bottom: 4px; }
.seg { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.seg.three { grid-template-columns: repeat(3, 1fr); }
.seg.four { grid-template-columns: repeat(4, 1fr); }
.seg button { padding: 6px; border: 1px solid #cbd5e1; background: #f8fafc; color: #1e293b; border-radius: 6px; font-size: 11px; font-weight: 700; cursor: pointer; }
.seg button.active { background: #1B4D3E; color: #fff; border-color: #1B4D3E; }
.mass-box { margin-top: 10px; background: #fffbeb; border: 1px solid #f59e0b; border-radius: 8px; padding: 9px; font-size: 11px; display: flex; flex-direction: column; gap: 6px; }
.mass-btns { display: flex; gap: 6px; }
.status-banner { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 12px; border-radius: 8px; background: #e2e8f0; color: #0f172a; margin-bottom: 8px; }
.status-banner.HIGH_RISK_MISSING, .status-banner.CONFIRMED_DISTRESS { background: #fee2e2; color: #991b1b; }
.status-banner.UNRESPONSIVE { background: #fef3c7; color: #92400e; }
.status-banner.ACTIVE_EMERGENCY { background: #f3e8ff; color: #6b21a8; }
.status-banner.CONFIRMED_SAFE, .status-banner.LIKELY_SAFE { background: #dcfce7; color: #166534; }
.st-small { font-size: 9px; font-weight: 800; letter-spacing: 0.05em; }
.st-main { font-size: 18px; font-weight: 900; }
.st-reason { font-size: 11px; margin-top: 2px; }
.gauges { display: flex; gap: 8px; }
.gauge { background: rgba(255,255,255,0.75); border-radius: 8px; padding: 6px 10px; text-align: center; min-width: 68px; }
.g-val { font-size: 19px; font-weight: 900; }
.g-lbl { font-size: 9.5px; font-weight: 700; }
.bar-track { height: 8px; background: #e2e8f0; border-radius: 4px; overflow: hidden; margin-bottom: 10px; }
.bar-fill { height: 100%; background: #475569; transition: width 0.25s; }
.bar-fill.HIGH_RISK_MISSING, .bar-fill.CONFIRMED_DISTRESS { background: #dc2626; }
.bar-fill.UNRESPONSIVE { background: #f59e0b; }
.bar-fill.CONFIRMED_SAFE, .bar-fill.LIKELY_SAFE { background: #16a34a; }
.breakdown-list { display: flex; flex-direction: column; gap: 6px; }
.bd-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 7px 10px; font-size: 11.5px; }
.bd-note { font-size: 10.5px; color: #64748b; }
.bd-delta { font-family: monospace; font-weight: 800; font-size: 11px; background: #0f172a; color: #fff; padding: 3px 7px; border-radius: 4px; white-space: nowrap; }
.tower-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid #eef2f7; font-size: 11.5px; }
.tbl-scroll { max-height: 220px; overflow: auto; }
.mini-tbl { width: 100%; border-collapse: collapse; font-size: 11px; }
.mini-tbl th { position: sticky; top: 0; background: #1f4e87; color: #fff; padding: 5px 6px; text-align: left; }
.mini-tbl td { padding: 5px 6px; border-bottom: 1px solid #eef2f7; }
.mono { font-family: monospace; font-size: 10px; }
.pill { padding: 2px 5px; border-radius: 8px; font-size: 9.5px; font-weight: 700; background: #e2e8f0; }
.pill.HIGH_RISK_MISSING, .pill.CONFIRMED_DISTRESS { background: #fee2e2; color: #991b1b; }
.pill.UNRESPONSIVE { background: #fef3c7; color: #92400e; }
.pill.CONFIRMED_SAFE, .pill.LIKELY_SAFE { background: #dcfce7; color: #166534; }
.empty { font-size: 12px; color: #64748b; padding: 18px 0; text-align: center; }
button { cursor: pointer; border: none; border-radius: 6px; font-weight: 700; }
button:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-amber { background: #d97706; color: #fff; padding: 6px 10px; font-size: 11px; }
.btn-xs { background: #e2e8f0; color: #0f172a; padding: 6px 10px; font-size: 11px; }
.btn-sm { padding: 5px 8px; font-size: 10.5px; }
.btn-green { background: #16a34a; color: #fff; }
.btn-red { background: #dc2626; color: #fff; }
@media (max-width: 1100px) {
  .top-grid, .bottom-grid { grid-template-columns: 1fr; }
}
</style>
