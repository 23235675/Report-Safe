<script setup>
import { ref, computed, onMounted } from 'vue';
import VirtualPhoneSimulator from '../components/demo/VirtualPhoneSimulator.vue';
import TabHeatmap3D from '../components/demo/TabHeatmap3D.vue';
import TabMeshRelay from '../components/demo/TabMeshRelay.vue';
import TabTspConfidence from '../components/demo/TabTspConfidence.vue';

const activeTab = ref('heatmap'); // heatmap | mesh | tsp
const showPhone = ref(true);
const loading   = ref(false);
const cfrPreset = ref('hsbc');

const state = ref({
  disasters: [],
  reports: [],
  users: [],
  towers: [],
  dangerGrids: [],
  inferredStates: [],
  incidents: [],
  shelters: [],
  inferred: {},
  stats: {},
  activeSockets: 0,
});

const eventLogs = ref([]);

function pushLog(msg, ok = true) {
  const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });
  eventLogs.value = [{ ts, msg, ok }, ...eventLogs.value].slice(0, 40);
}

async function apiJson(path, options = {}) {
  const res = await fetch(`/api/admin/demo${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

async function refreshState() {
  try {
    const json = await apiJson('/state');
    state.value = json.data || state.value;
  } catch (err) {
    pushLog(`Failed to load state: ${err.message}`, false);
  }
}

async function loadScenario(scenario, label) {
  loading.value = true;
  try {
    const json = await apiJson('/load-scenario', {
      method: 'POST',
      body: JSON.stringify({ scenario }),
    });
    const d = json.data || {};
    pushLog(`Loaded "${label}": ${d.disasters} disasters, ${d.reports} reports, ${d.dangerGrids} grids (${d.preservedUsersCount} users kept)`);
    if (scenario === 'case1') activeTab.value = 'heatmap';
    else if (scenario === 'case2') activeTab.value = 'mesh';
    else if (scenario === 'case3') activeTab.value = 'tsp';
    await refreshState();
  } catch (err) {
    pushLog(`Scenario load failed: ${err.message}`, false);
  } finally {
    loading.value = false;
  }
}

async function resetEmergencyOnly() {
  loading.value = true;
  try {
    await apiJson('/reset', { method: 'POST' });
    pushLog('Cleared all emergency data (all user accounts preserved).');
    await refreshState();
  } catch (err) {
    pushLog(`Reset failed: ${err.message}`, false);
  } finally {
    loading.value = false;
  }
}

async function patchDisaster(d, patch) {
  loading.value = true;
  try {
    await apiJson(`/disaster/${encodeURIComponent(d.id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    pushLog(`Updated disaster ${d.id}: ${JSON.stringify(patch)}`);
    await refreshState();
  } catch (err) {
    pushLog(`Disaster update failed: ${err.message}`, false);
  } finally {
    loading.value = false;
  }
}

async function triggerCfr() {
  loading.value = true;
  try {
    const json = await apiJson('/cfr', {
      method: 'POST',
      body: JSON.stringify({ action: 'trigger', preset: cfrPreset.value }),
    });
    if (json.data?.duplicate) {
      pushLog('An active CFR incident already exists at that location.');
    } else {
      pushLog(`Dispatched 999 CFR (${cfrPreset.value}) — alerted ${json.data?.matched ?? 0} responder(s)`);
    }
    await refreshState();
  } catch (err) {
    pushLog(`CFR dispatch failed: ${err.message}`, false);
  } finally {
    loading.value = false;
  }
}

async function resolveCfr(id) {
  loading.value = true;
  try {
    await apiJson('/cfr', {
      method: 'POST',
      body: JSON.stringify({ action: 'resolve', incident_id: id }),
    });
    pushLog(`Resolved CFR incident: ${id}`);
    await refreshState();
  } catch (err) {
    pushLog(`CFR resolve failed: ${err.message}`, false);
  } finally {
    loading.value = false;
  }
}

const activeDisasterCount = computed(() => state.value.disasters.filter((d) => d.active !== false).length);
const activeGridCount     = computed(() => state.value.dangerGrids.filter((g) => g.danger_score > 0).length);
const activeIncidents     = computed(() => state.value.incidents.filter((i) => i.status === 'active'));

onMounted(() => {
  refreshState();
});
</script>

<template>
  <div class="demo-shell">
    <!-- Top Header -->
    <header class="demo-topbar">
      <div>
        <h1>Report Safe · Algorithm Showcase &amp; Testing Workbench</h1>
        <p>Live backend-synced demonstrations for 250m/3D Floors, Offline Bluetooth Mesh Relay, and TSP Confidence Scoring</p>
      </div>
      <div class="topbar-links">
        <a href="/gov" target="_blank">Open /gov Command Center ↗</a>
        <a href="/family" target="_blank">Open /family ↗</a>
        <a href="/" target="_blank">Open / Home ↗</a>
        <button class="btn-outline" @click="showPhone = !showPhone">
          {{ showPhone ? 'Hide Virtual Phone' : 'Show Virtual Phone' }}
        </button>
      </div>
    </header>

    <div class="demo-body">
      <main class="demo-main">
        <!-- Fixed Scenario Preset Bar -->
        <section class="scenario-bar">
          <button class="btn-pine" :disabled="loading" @click="loadScenario('all', 'All 3 HK Cases')">Load All 3 HK Cases</button>
          <button class="btn-fire" :disabled="loading" @click="loadScenario('case1', 'Case 1: HSBC Fire')">Case 1: HSBC Fire (滙豐總行)</button>
          <button class="btn-land" :disabled="loading" @click="loadScenario('case2', 'Case 2: Shing Mun Tunnel')">Case 2: Shing Mun Tunnel (城門隧道)</button>
          <button class="btn-sea" :disabled="loading" @click="loadScenario('case3', 'Case 3: T10 + Tsunami')">Case 3: T10 + Tsunami (港島南區)</button>
          <button class="btn-danger" :disabled="loading" @click="resetEmergencyOnly">Clear Emergency Data</button>
          <button class="btn-sm" :disabled="loading" @click="refreshState">↻ Refresh</button>
        </section>

        <!-- Compact Live KPI Strip -->
        <section class="kpi-strip">
          <div class="kpi"><span class="k-val">{{ activeDisasterCount }}</span><span class="k-lbl">Active Disasters</span></div>
          <div class="kpi alert"><span class="k-val">{{ state.stats.need_help || 0 }}</span><span class="k-lbl">Need Help</span></div>
          <div class="kpi warn"><span class="k-val">{{ state.stats.injured || 0 }}</span><span class="k-lbl">Injured</span></div>
          <div class="kpi"><span class="k-val">{{ (state.stats.missing || 0) + (state.stats.potentially_missing || 0) }}</span><span class="k-lbl">Missing</span></div>
          <div class="kpi safe"><span class="k-val">{{ state.stats.safe || 0 }}</span><span class="k-lbl">Safe</span></div>
          <div class="kpi"><span class="k-val">{{ activeGridCount }}</span><span class="k-lbl">Active 250m Grids</span></div>
          <div class="kpi"><span class="k-val">{{ state.inferred.HIGH_RISK_MISSING || 0 }} / {{ state.inferred.UNRESPONSIVE || 0 }}</span><span class="k-lbl">High Risk / Blind Zone</span></div>
          <div class="kpi"><span class="k-val">{{ state.activeSockets }}</span><span class="k-lbl">Live Sockets</span></div>
        </section>

        <!-- 3 Focused Algorithm Tabs -->
        <nav class="algo-tabs">
          <button :class="{ active: activeTab === 'heatmap' }" @click="activeTab = 'heatmap'">
            1. 250m Zone &amp; 3D Building Floors
          </button>
          <button :class="{ active: activeTab === 'mesh' }" @click="activeTab = 'mesh'">
            2. Offline Bluetooth Mesh Relay
          </button>
          <button :class="{ active: activeTab === 'tsp' }" @click="activeTab = 'tsp'">
            3. TSP Inference &amp; Confidence Score
          </button>
        </nav>

        <!-- Tab Body -->
        <TabHeatmap3D
          v-if="activeTab === 'heatmap'"
          :disasters="state.disasters"
          :reports="state.reports"
          :danger-grids="state.dangerGrids"
          :inferred-states="state.inferredStates"
          :users="state.users"
          @synced="refreshState"
          @log="pushLog"
        />
        <TabMeshRelay
          v-else-if="activeTab === 'mesh'"
          @synced="refreshState"
          @log="pushLog"
        />
        <TabTspConfidence
          v-else-if="activeTab === 'tsp'"
          :towers="state.towers"
          :inferred-states="state.inferredStates"
          @synced="refreshState"
          @log="pushLog"
        />

        <!-- Collapsible More Controls & Live Sync Log -->
        <details class="more-drawer">
          <summary>More Controls &amp; Live Sync Log ({{ eventLogs.length }} events)</summary>
          <div class="drawer-body">
            <div class="drawer-grid">
              <div>
                <h4>Active Disasters Toggle</h4>
                <div v-for="d in state.disasters" :key="d.id" class="mini-row">
                  <span><strong>{{ d.type.toUpperCase() }}</strong> · {{ d.id }}</span>
                  <button class="btn-xs" :class="d.active ? 'btn-danger' : 'btn-safe'" @click="patchDisaster(d, { active: !d.active })">
                    {{ d.active ? 'Deactivate' : 'Reactivate' }}
                  </button>
                </div>
              </div>

              <div>
                <h4>999 CFR Dispatch</h4>
                <div class="cfr-inline">
                  <select v-model="cfrPreset">
                    <option value="hsbc">HSBC Main Building (Central)</option>
                    <option value="stanley">Stanley Plaza Waterfront</option>
                    <option value="shingmun">Shing Mun Tunnels (West)</option>
                  </select>
                  <button class="btn-xs btn-danger" @click="triggerCfr">Trigger CFR</button>
                </div>
                <div v-for="inc in activeIncidents" :key="inc.id" class="mini-row">
                  <span>{{ inc.type }} — {{ inc.address }}</span>
                  <button class="btn-xs" @click="resolveCfr(inc.id)">Resolve</button>
                </div>
              </div>
            </div>

            <div class="log-box">
              <div v-if="eventLogs.length === 0" class="muted">No actions recorded yet.</div>
              <div v-for="(l, i) in eventLogs" :key="i" class="log-item" :class="{ err: !l.ok }">
                <span class="log-ts">{{ l.ts }}</span> {{ l.msg }}
              </div>
            </div>
          </div>
        </details>
      </main>

      <!-- Right Sticky Virtual Citizen Phone -->
      <aside v-if="showPhone" class="demo-phone-pane">
        <VirtualPhoneSimulator
          :users="state.users"
          :disasters="state.disasters"
          :incidents="state.incidents"
          @synced="refreshState"
          @log="pushLog"
        />
      </aside>
    </div>
  </div>
</template>

<style scoped>
.demo-shell { min-height: 100vh; background: #f1f5f9; color: #0f172a; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
.demo-topbar { background: #0f172a; color: #fff; padding: 12px 18px; display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; }
.demo-topbar h1 { margin: 0; font-size: 17px; }
.demo-topbar p { margin: 2px 0 0; font-size: 11.5px; color: #94a3b8; }
.topbar-links { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.topbar-links a { color: #e2e8f0; text-decoration: none; font-size: 11.5px; background: #1e293b; padding: 6px 10px; border-radius: 6px; }
.topbar-links a:hover { background: #334155; }
.btn-outline { background: transparent; color: #34d399; border: 1px solid #34d399; border-radius: 6px; padding: 6px 10px; font-size: 11.5px; cursor: pointer; font-weight: 700; }
.demo-body { display: flex; gap: 16px; padding: 14px 18px; align-items: flex-start; }
.demo-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 12px; }
.demo-phone-pane { position: sticky; top: 14px; flex-shrink: 0; }
.scenario-bar { display: flex; flex-wrap: wrap; gap: 7px; background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 10px; }
.kpi-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(98px, 1fr)); gap: 7px; }
.kpi { background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px; text-align: center; }
.k-val { display: block; font-size: 18px; font-weight: 800; color: #0f172a; }
.k-lbl { font-size: 10.5px; color: #64748b; }
.kpi.alert .k-val { color: #dc2626; }
.kpi.warn .k-val { color: #ea580c; }
.kpi.safe .k-val { color: #16a34a; }
.algo-tabs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
.algo-tabs button { padding: 11px 10px; border: 1.5px solid #cbd5e1; background: #fff; color: #334155; border-radius: 9px; font-size: 12.5px; font-weight: 800; cursor: pointer; transition: 0.15s; }
.algo-tabs button:hover { border-color: #1B4D3E; }
.algo-tabs button.active { background: #1B4D3E; color: #fff; border-color: #1B4D3E; }
.more-drawer { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 10px 14px; }
.more-drawer summary { cursor: pointer; font-weight: 700; font-size: 12.5px; color: #334155; }
.drawer-body { margin-top: 10px; display: flex; flex-direction: column; gap: 10px; }
.drawer-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.drawer-grid h4 { margin: 0 0 6px; font-size: 12px; color: #0f172a; }
.mini-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 11.5px; padding: 5px 0; border-bottom: 1px solid #eef2f7; }
.cfr-inline { display: flex; gap: 6px; margin-bottom: 6px; }
.cfr-inline select { flex: 1; padding: 5px 7px; border: 1px solid #cbd5e1; border-radius: 5px; font-size: 11.5px; }
.log-box { max-height: 160px; overflow-y: auto; background: #0f172a; color: #e2e8f0; border-radius: 6px; padding: 10px; font-family: monospace; font-size: 11px; }
.log-item { padding: 2px 0; }
.log-item.err { color: #fca5a5; }
.log-ts { color: #38bdf8; margin-right: 6px; }
.muted { font-size: 11.5px; color: #94a3b8; }
button { cursor: pointer; border: none; border-radius: 6px; font-weight: 700; }
button:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-pine { background: #1B4D3E; color: #fff; padding: 7px 11px; font-size: 11.5px; }
.btn-fire { background: #dc2626; color: #fff; padding: 7px 11px; font-size: 11.5px; }
.btn-land { background: #d97706; color: #fff; padding: 7px 11px; font-size: 11.5px; }
.btn-sea { background: #0284c7; color: #fff; padding: 7px 11px; font-size: 11.5px; }
.btn-safe { background: #16a34a; color: #fff; padding: 4px 8px; font-size: 11px; }
.btn-danger { background: #991b1b; color: #fff; padding: 7px 11px; font-size: 11.5px; }
.btn-sm { background: #e2e8f0; color: #0f172a; padding: 7px 11px; font-size: 11.5px; }
.btn-xs { background: #e2e8f0; color: #0f172a; padding: 4px 8px; font-size: 11px; }
@media (max-width: 1180px) {
  .demo-body { flex-direction: column; }
  .algo-tabs, .drawer-grid { grid-template-columns: 1fr; }
}
</style>
