<script setup>
import { ref, computed, onMounted, onUnmounted, nextTick, watch } from 'vue';
import { ChevronDown, ChevronUp, PanelBottomClose, PanelBottomOpen, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, User, X } from 'lucide-vue-next';
import {
  getRescueView,
  getDisasters,
  getShelters,
  createIncident,
  getActiveIncidents,
  resolveIncident,
  getHeatmap,
  triggerDisaster,
  deactivateDisaster,
  getDisasterSituational,
  getRescuerId,
  setRescuerCallsign,
  listMissingPersons,
  createMissingPerson,
  updateMissingPerson,
  closeMissingPerson,
} from '../api.js';
import { GOV_TOKEN_KEY } from '../router/index.js';
import { useSocket } from '../socket.js';
import TriageRow from '../components/TriageRow.vue';
import MapLibreMap from '../components/MapLibreMap.vue';
import DangerZoneSidebar from '../components/gov/DangerZoneSidebar.vue';
import SituationalSummaryPanel from '../components/gov/SituationalSummaryPanel.vue';
import TimelineScrubberPanel from '../components/gov/TimelineScrubberPanel.vue';
import ForecastPanel from '../components/gov/ForecastPanel.vue';
import Building3DModal from '../components/gov/Building3DModal.vue';
import { clearGovOverlay } from '../composables/useGovForecastOverlay.js';
import { STATUS_SHORT } from '../iconography.js';

// ── Auth ──────────────────────────────────────────────────────────
const token         = ref(sessionStorage.getItem(GOV_TOKEN_KEY) || '');
const needsAuth     = ref(!token.value);
const passwordInput = ref('');
const operatorCallsign = ref(getRescuerId());
const authError     = ref(null);
const authBusy      = ref(false);

// ── Shared Situational Summary (Q12: single fetch, shared via prop) ──
const situationalSummary = ref(null);
const sidebarInitialTab  = ref('ops');
const tspUnresponsiveCount = computed(() => Number(situationalSummary.value?.headcounts?.unresponsive) || 0);

function openTspRoster() {
  sidebarInitialTab.value = 'present';
  activeSection.value = 'clusters';
}

// ── Manual Disaster Trigger / Deactivate (Q8 / P0-2) ─────────────
const disasterForm = ref({
  type: 'fire',
  description: '',
  severity: 4,
  lat: '22.28000',
  lng: '114.15800',
  radius_km: 5,
});
const disasterBusy = ref(false);
const disasterMsg  = ref(null);
const DISASTER_TYPES = [
  { v: 'fire',      label: 'Fire' },
  { v: 'flood',     label: 'Flood / Rainstorm' },
  { v: 'typhoon',   label: 'Typhoon' },
  { v: 'landslide', label: 'Landslide' },
  { v: 'earthquake', label: 'Earthquake' },
  { v: 'tsunami',   label: 'Tsunami' },
];

function snapDisasterCenter() {
  disasterForm.value.lat = center.value.lat.toFixed(5);
  disasterForm.value.lng = center.value.lng.toFixed(5);
}

async function submitManualDisaster() {
  disasterMsg.value = null;
  const lat = Number(disasterForm.value.lat);
  const lng = Number(disasterForm.value.lng);
  const radiusKm = Number(disasterForm.value.radius_km);
  const severity = Number(disasterForm.value.severity);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    disasterMsg.value = { level: 'error', text: 'Enter valid coordinates.' };
    return;
  }
  if (!Number.isFinite(radiusKm) || radiusKm <= 0 || radiusKm > 200) {
    disasterMsg.value = { level: 'error', text: 'Radius must be between 0.1 and 200 km.' };
    return;
  }
  const confirmed = window.confirm(
    `Confirm TRIGGER ${disasterForm.value.type.toUpperCase()} (Severity ${severity}, Radius ${radiusKm} km)? This will alert mobile devices inside the zone.`
  );
  if (!confirmed) return;
  disasterBusy.value = true;
  try {
    const res = await triggerDisaster({
      type: disasterForm.value.type,
      description: disasterForm.value.description.trim() || `${disasterForm.value.type.toUpperCase()} — EOC manual trigger`,
      severity,
      lat,
      lng,
      radius_km: radiusKm,
    }, token.value);
    if (res?.disaster === null) {
      disasterMsg.value = { level: 'warn', text: res.message || 'Suppressed — an active disaster already covers this area.' };
    } else {
      disasterMsg.value = { level: 'info', text: 'Disaster triggered and zone alerts dispatched.' };
      disasterForm.value.description = '';
      addAlert(`TRIGGERED: ${disasterForm.value.type.toUpperCase()} (${radiusKm} km)`, 'critical');
      await fetchAll();
      await loadShelters();
    }
  } catch (e) {
    disasterMsg.value = { level: 'error', text: e.message || 'Failed to trigger disaster.' };
  } finally {
    disasterBusy.value = false;
  }
}

async function handleDeactivateDisaster(d) {
  if (!d?.id) return;
  const confirmed = window.confirm(
    `Confirm DEACTIVATE ${(d.type || 'DISASTER').toUpperCase()} (${d.description || d.id.slice(0, 8)})? Mobile Disaster-Mode gates for this zone will lift immediately.`
  );
  if (!confirmed) return;
  try {
    await deactivateDisaster(d.id, token.value);
    addAlert(`DEACTIVATED: ${(d.type || 'DISASTER').toUpperCase()}`, 'info');
    if (selectedDisasterId.value === d.id) selectedDisasterId.value = null;
    await fetchAll();
  } catch (e) {
    addAlert(`Failed to deactivate disaster: ${e.message}`, 'warn');
  }
}

// ── Missing Person Case Management (P1-3) ────────────────────────
const missingCases = ref([]);
const missingForm  = ref({ name: '', notes: '' });
const missingBusy  = ref(false);
const missingMsg   = ref(null);

async function loadMissingCases() {
  if (!token.value) return;
  try {
    missingCases.value = (await listMissingPersons(token.value)).cases || [];
  } catch { /* non-fatal */ }
}

async function openMissingCase() {
  missingMsg.value = null;
  if (!missingForm.value.name.trim()) {
    missingMsg.value = { level: 'error', text: 'Person name is required.' };
    return;
  }
  missingBusy.value = true;
  try {
    await createMissingPerson({
      name: missingForm.value.name.trim(),
      notes: missingForm.value.notes.trim() || null,
      last_seen_lat: center.value.lat,
      last_seen_lng: center.value.lng,
    }, token.value);
    missingForm.value = { name: '', notes: '' };
    missingMsg.value = { level: 'info', text: 'Missing-person case opened.' };
    addAlert('MISSING CASE opened and broadcast to EOC', 'warn');
    await loadMissingCases();
  } catch (e) {
    missingMsg.value = { level: 'error', text: e.message || 'Failed to open case.' };
  } finally {
    missingBusy.value = false;
  }
}

async function markCaseInvestigating(c) {
  try {
    await updateMissingPerson(c.id, { case_status: 'investigating' }, token.value);
    await loadMissingCases();
  } catch (e) {
    addAlert(`Failed to update case: ${e.message}`, 'warn');
  }
}

async function handleCloseMissingCase(c) {
  if (!window.confirm(`Close missing-person case for ${c.name}?`)) return;
  try {
    await closeMissingPerson(c.id, token.value);
    addAlert(`MISSING CASE closed: ${c.name}`, 'info');
    await loadMissingCases();
  } catch (e) {
    addAlert(`Failed to close case: ${e.message}`, 'warn');
  }
}

// ── Map / query state ─────────────────────────────────────────────
const center = ref({ lat: 22.3193, lng: 114.1694 }); // Hong Kong
const radius = ref(20);

// ── Data ──────────────────────────────────────────────────────────
const allResults  = ref([]);
const allResultsGlobal = ref([]); // unscoped by disaster — fixed wide radius, "all data"
const disasters   = ref([]);
const shelters    = ref([]);
const sheltersGlobal = ref([]); // unscoped by disaster — fixed wide radius
const loading     = ref(false);
const dockTab       = ref('timeline');
const leftCollapsed  = ref(false);
const rightCollapsed = ref(false);
const dockCollapsed  = ref(false);
const logCollapsed   = ref(false);
const activeBuildingModal = ref(null);

function onBuildingClick(payload) {
  if (!payload?.building || !payload?.activeGrid) return;
  activeBuildingModal.value = payload;
}

function onBuildingPersonSelect(reportId) {
  if (!reportId) return;
  selectedPersonId.value = reportId;
}

const workspaceGridStyle = computed(() => {
  const cols = [];
  if (!leftCollapsed.value) cols.push('308px');
  cols.push('minmax(480px, 1fr)');
  if (!rightCollapsed.value) cols.push('318px');
  return { gridTemplateColumns: cols.join(' ') };
});

function detailStatusClass(st) {
  if (['need_help', 'missing', 'verified_missing', 'injured', 'potentially_missing', 'awaiting_response'].includes(st)) return 'st-crit';
  return 'st-mono';
}

function genderSymbol(g) {
  const norm = String(g || '').trim().toLowerCase();
  if (norm === 'male' || norm === 'm') return '♂';
  if (norm === 'female' || norm === 'f') return '♀';
  return '';
}

function genderTitle(g) {
  const norm = String(g || '').trim().toLowerCase();
  if (norm === 'male' || norm === 'm') return 'Male';
  if (norm === 'female' || norm === 'f') return 'Female';
  return 'Gender unspecified';
}
const highlightId = ref(null);
const selectedPersonId = ref(null);
const heatmapData = ref([]);
const rawGrids    = ref([]);
const clusters    = ref([]);

// Map scope: 'all' shows every user/shelter/disaster zone; 'disaster' scopes
// to the currently selected disaster's radius (same data as the side panels).
const mapScope = ref('all');

// ── Sidebar nav active section ────────────────────────────────────
const activeSection = ref('rescue-queue');
const triageSort    = ref('latest'); // 'latest' | 'priority'

// ── Status filters ────────────────────────────────────────────────
const statusFilters = ref({
  need_help:           true,
  injured:             true,
  awaiting_response:   true,
  potentially_missing: true,
  missing:             true,
  verified_missing:    true,
  rescued:             true,
  safe:                true,
});

// ── Map layer visibility ──────────────────────────────────────────
const mapLayers = ref({
  need_help:           true,
  injured:             true,
  awaiting_response:   true,
  potentially_missing: true,
  missing:             true,
  verified_missing:    true,
  rescued:             true,
  safe:                true,
  shelters:            true,
  hospitals:           true,
  heatmap:             true,
  gridOverlay:         false,
  officialShelters:    false,
  csdiBuildings:       false,
});

// ── Alert log (ring buffer, last 20) ─────────────────────────────
const alerts = ref([]);

function addAlert(msg, level = 'info') {
  const ts = new Date().toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });
  alerts.value = [{ ts, msg, level }, ...alerts.value].slice(0, 20);
}

// ── CFR: responder dispatch ───────────────────────────────────────
const incidents = ref([]);
const cfrForm   = ref({ type: 'cardiac_arrest', lat: '', lng: '', is_public: true });
const cfrBusy   = ref(false);
const cfrMsg    = ref(null);
const INCIDENT_TYPES = [
  { v: 'cardiac_arrest', label: 'Cardiac arrest' },
  { v: 'fire',           label: 'Fire' },
  { v: 'trauma',         label: 'Trauma' },
  { v: 'other',          label: 'Other' },
];

async function loadIncidents() {
  if (!token.value) return;
  try {
    incidents.value = (await getActiveIncidents(token.value)).incidents || [];
  } catch { /* 401 handled by fetchAll */ }
}

function useMapCenter() {
  cfrForm.value.lat = center.value.lat.toFixed(5);
  cfrForm.value.lng = center.value.lng.toFixed(5);
}

async function dispatchIncident() {
  cfrMsg.value = null;
  const lat = Number(cfrForm.value.lat), lng = Number(cfrForm.value.lng);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    cfrMsg.value = { level: 'error', text: 'Enter valid coordinates.' };
    return;
  }
  cfrBusy.value = true;
  try {
    const res = await createIncident(
      { type: cfrForm.value.type, lat, lng, is_public: cfrForm.value.is_public },
      token.value,
    );
    if (res.incident === null) {
      cfrMsg.value = { level: 'warn', text: 'Suppressed — an active incident already covers this location.' };
    } else {
      cfrMsg.value = { level: 'info', text: `Dispatched — ${res.matched} responder(s) alerted.` };
      addAlert(`INCIDENT: ${cfrForm.value.type} dispatched — ${res.matched} responder(s) alerted`, 'critical');
    }
    await loadIncidents();
  } catch (e) {
    cfrMsg.value = { level: 'error', text: e.message || 'Dispatch failed.' };
  } finally {
    cfrBusy.value = false;
  }
}

async function standDown(id) {
  try { await resolveIncident(id, token.value); await loadIncidents(); }
  catch (e) { addAlert(`Failed to stand down incident: ${e.message}`, 'warn'); }
}

// ── Real-time ─────────────────────────────────────────────────────
const {
  registerGov,
  onDisasterAlert,
  onDisasterDeactivated,
  onStatsUpdate,
  onMissingAlert,
  onIncidentUpdate,
  onIncidentResolved,
} = useSocket();
let stopGovReg = null;
let offAlert = null, offDeactivated = null, offStats = null, offMissing = null, offIncUpdate = null, offIncResolved = null;

function bindGovRoom(tok) {
  if (stopGovReg) { stopGovReg(); stopGovReg = null; }
  if (tok) {
    // Registers GOV_ROOM immediately and re-registers automatically on Socket.IO reconnect.
    stopGovReg = registerGov(tok);
  }
}

const triageScrollEl = ref(null);
let debounceTimer = null;
let refreshTimer  = null;

function scheduleFetch() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => { if (token.value) fetchAll(); }, 1500);
}

// ── Computed ──────────────────────────────────────────────────────
const scopedResults = computed(() => {
  if (mapScope.value === 'all') return allResultsGlobal.value;
  const d = activeDisaster.value;
  if (!d) return allResults.value;
  const byDisaster = allResultsGlobal.value.filter((r) => r.disaster_id === d.id);
  return byDisaster.length > 0 ? byDisaster : allResults.value;
});

const filteredResults = computed(() =>
  scopedResults.value.filter((r) => statusFilters.value[r.status] ?? true)
);

const latestSortedResults = computed(() =>
  [...filteredResults.value].sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
);

const p1 = computed(() => filteredResults.value.filter((r) => r.priority === 0));
const p2 = computed(() => filteredResults.value.filter((r) => r.priority === 1));
const p3 = computed(() => filteredResults.value.filter((r) => r.priority >= 2));

const selectedDisasterId = ref(null);
watch(selectedDisasterId, () => {
  clearGovOverlay();
});
const activeDisaster = computed(() => {
  if (selectedDisasterId.value) return disasters.value.find((d) => d.id === selectedDisasterId.value) || null;
  return disasters.value[0] || null;
});

// In 'all' scope every active disaster zone is drawn; in 'disaster' scope
// only the one currently selected on the DISASTERS tab.
const mapDisasterZones = computed(() => {
  const list = mapScope.value === 'all' ? disasters.value : (activeDisaster.value ? [activeDisaster.value] : []);
  return list.map((d) => ({
    lat: d.lat,
    lng: d.lng,
    radius_km: d.radius_km,
    type: d.type,
    id: d.id,
    description: d.description,
    affected_zone: d.affected_zone,
    zone_color: d.zone_color,
  }));
});

// Great-circle distance (km) — used to scope facilities to a disaster zone.
function kmBetween(aLat, aLng, bLat, bLng) {
  const R = 6371, toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(bLat - aLat), dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// ALL → every report. BY DISASTER → only reports linked to the selected
// disaster (report.disaster_id), nothing else. Layer toggles still apply.
const mapReports = computed(() => {
  const d = activeDisaster.value;
  const base = mapScope.value === 'all'
    ? allResultsGlobal.value
    : (d ? allResultsGlobal.value.filter((r) => r.disaster_id === d.id) : []);
  return base.filter((r) => mapLayers.value[r.status] ?? true);
});

// ALL → every facility. BY DISASTER → only facilities inside the selected
// disaster's zone (within its radius).
const mapShelters = computed(() => {
  const d = activeDisaster.value;
  const base = mapScope.value === 'all'
    ? sheltersGlobal.value
    : (d ? sheltersGlobal.value.filter((s) => kmBetween(d.lat, d.lng, s.lat, s.lng) <= d.radius_km) : []);
  return base.filter((s) => {
    if (s.type === 'hospital' || s.type === 'clinic') return mapLayers.value.hospitals;
    return mapLayers.value.shelters;
  });
});

const selectedPerson = computed(() =>
  selectedPersonId.value
    ? allResultsGlobal.value.find((r) => r.id === selectedPersonId.value) ||
      allResults.value.find((r) => r.id === selectedPersonId.value) || null
    : null
);

// Track seen reports so live refreshes stream newly arrived / updated reports
// into EOC REALTIME TRANSMISSION LOGS instead of sitting on STANDBY.
let hasLoadedReportsOnce = false;
const seenReportVersions = new Map();

function recordIncomingReports(nextList) {
  if (!hasLoadedReportsOnce) {
    for (const r of nextList) {
      seenReportVersions.set(r.id, `${r.status}:${r.updated_at || 0}`);
    }
    hasLoadedReportsOnce = true;
    return;
  }
  const changed = [];
  for (const r of nextList) {
    const ver = `${r.status}:${r.updated_at || 0}`;
    if (seenReportVersions.get(r.id) !== ver) {
      changed.push(r);
    }
  }
  seenReportVersions.clear();
  for (const r of nextList) {
    seenReportVersions.set(r.id, `${r.status}:${r.updated_at || 0}`);
  }
  if (changed.length === 0) return;
  if (changed.length > 10) {
    addAlert(`SYNC: ${changed.length} report(s) updated across active zones`, 'info');
    return;
  }
  changed
    .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
    .slice(0, 5)
    .forEach((r) => {
      const level = ['need_help', 'injured'].includes(r.status) ? 'critical' : r.status === 'safe' || r.status === 'rescued' ? 'info' : 'warn';
      const fl = r.floor ? ` (${r.floor})` : '';
      const src = r.reported_by === 'family' ? 'proxy' : (r.source || 'app');
      addAlert(`REPORT: ${r.name}${fl} → ${(r.status || '').toUpperCase()} [${src}]`, level);
    });
}

// ── Actions ───────────────────────────────────────────────────────
async function loadShelters() {
  try {
    const lat = center.value.lat, lng = center.value.lng, r = radius.value;
    const shelterGlobalRes = await getShelters({ lat, lng, radius: 500 });
    const list = shelterGlobalRes.shelters || [];
    sheltersGlobal.value = list;
    shelters.value = list.filter((s) => kmBetween(lat, lng, s.lat, s.lng) <= r * 2);
  } catch { /* non-fatal */ }
}

async function loadSituational(disasterId) {
  if (!token.value || !disasterId) {
    situationalSummary.value = null;
    return;
  }
  try {
    const res = await getDisasterSituational(disasterId, token.value);
    situationalSummary.value = res?.data || null;
  } catch { /* non-fatal */ }
}

async function fetchAll() {
  if (!token.value) return;
  loading.value = true;
  try {
    const lat = center.value.lat, lng = center.value.lng, r = radius.value;
    // Consolidated P1-3: single wide getRescueView fetch + client-side radius filter;
    // shelters are loaded once on mount/disaster change via loadShelters().
    const [globalRes, disasterRes, heatRes] = await Promise.all([
      getRescueView(lat, lng, 1000, token.value),
      getDisasters(),
      getHeatmap().catch(() => ({ heatmap: { points: [], clusters: [] } })),
    ]);
    const globalList = globalRes.results || [];
    allResultsGlobal.value = globalList;
    allResults.value = globalList.filter((item) => {
      if (typeof item.distance_km === 'number') return item.distance_km <= r;
      if (typeof item.lat === 'number' && typeof item.lng === 'number') {
        return kmBetween(lat, lng, item.lat, item.lng) <= r;
      }
      return true;
    });
    recordIncomingReports(allResultsGlobal.value);
    disasters.value = disasterRes.disasters || [];
    const rawHeatmap = heatRes.heatmap || [];
    if (Array.isArray(rawHeatmap)) {
      rawGrids.value = rawHeatmap;
      heatmapData.value = rawHeatmap.map(g => ({ lat: g.weighted_lat ?? g.center_lat, lng: g.weighted_lng ?? g.center_lng, weight: g.danger_score }));
      clusters.value = rawHeatmap.map(g => ({
        id: g.grid_id,
        name: 'Grid ' + g.grid_id.replace('grid_', ''),
        lat: g.center_lat,
        lng: g.center_lng,
        status: g.status || 'ACTIVE',
        counts: g.counts || null,
        floorSummary: Array.isArray(g.floor_summary) ? g.floor_summary : [],
        severity: g.danger_score > 50 ? 'CRITICAL' : g.danger_score > 20 ? 'HIGH' : 'MEDIUM',
        reportCount: Math.round(g.danger_score),
        updatedAt: Date.now()
      }));
    } else {
      heatmapData.value = rawHeatmap.points || [];
      clusters.value = rawHeatmap.clusters || [];
    }

    const activeId = activeDisaster.value?.id || null;
    await Promise.all([
      loadIncidents(),
      loadSituational(activeId),
    ]);
  } catch (err) {
    if (err.status === 401) {
      sessionStorage.removeItem(GOV_TOKEN_KEY);
      token.value = '';
      bindGovRoom('');
      needsAuth.value = true;
    }
  } finally {
    loading.value = false;
  }
}

async function submitToken() {
  authBusy.value  = true;
  authError.value = null;
  try {
    await getRescueView(center.value.lat, center.value.lng, radius.value, passwordInput.value);
    token.value = passwordInput.value;
    sessionStorage.setItem(GOV_TOKEN_KEY, token.value);
    if (operatorCallsign.value) setRescuerCallsign(operatorCallsign.value);
    bindGovRoom(token.value);
    needsAuth.value     = false;
    passwordInput.value = '';
    await Promise.all([fetchAll(), loadShelters()]);
    addAlert('Dashboard authenticated. Live data feed active.', 'info');
  } catch (err) {
    authError.value = err.status === 401
      ? 'Invalid token. Access denied.'
      : 'Could not verify token. Please try again.';
  } finally {
    authBusy.value = false;
  }
}

const leafletMapRef = ref(null);

function onMarkerClick(reportId) {
  highlightId.value    = reportId;
  selectedPersonId.value = reportId;
  activeSection.value  = 'rescue-queue';
  nextTick(() => {
    const el     = document.getElementById(`triage-${reportId}`);
    const scroll = triageScrollEl.value;
    if (el && scroll) scroll.scrollTop = el.offsetTop - scroll.clientHeight / 2;
  });
  const r = allResultsGlobal.value.find((x) => x.id === reportId) || allResults.value.find((x) => x.id === reportId);
  if (r) leafletMapRef.value?.flyTo(r.lat, r.lng);
}

function onClusterSelect(cluster) {
  if (leafletMapRef.value && cluster.lat != null && cluster.lng != null) {
    leafletMapRef.value.flyTo(cluster.lat, cluster.lng);
  }
}

// Keep the header coordinates honest: track the live map centre as the user
// pans, zooms, selects a disaster, or flies to a marker.
function onMapMove({ lat, lng }) {
  center.value = { lat, lng };
}

function selectDisaster(d) {
  selectedDisasterId.value = d.id;
  center.value = { lat: d.lat, lng: d.lng };
  radius.value = d.radius_km;
  if (Array.isArray(d.affected_zone) && d.affected_zone.length >= 3) {
    leafletMapRef.value?.fitBounds(d.affected_zone, 0.15);
  } else if (typeof d.lat === 'number' && typeof d.lng === 'number') {
    leafletMapRef.value?.flyTo(d.lat, d.lng, 14, true);
  }
  fetchAll();
  loadShelters();
}

function logout() {
  sessionStorage.removeItem(GOV_TOKEN_KEY);
  token.value = '';
  bindGovRoom('');
  needsAuth.value = true;
}

watch(needsAuth, (auth) => {
  if (!auth) nextTick(() => leafletMapRef.value?.invalidateSize());
});
watch(activeSection, () => {
  nextTick(() => leafletMapRef.value?.invalidateSize());
});

onMounted(() => {
  if (token.value) {
    bindGovRoom(token.value);
    fetchAll();
    loadShelters();
  }
  // Socket.IO event-driven refresh is primary; 60s fallback poll preserves Cosmos RU budget (P1-3).
  refreshTimer = setInterval(() => { if (token.value) fetchAll(); }, 60000);

  offAlert  = onDisasterAlert((d) => {
    const idx = disasters.value.findIndex((x) => x.id === d.id);
    if (idx === -1) disasters.value = [d, ...disasters.value];
    else disasters.value = disasters.value.map((x) => (x.id === d.id ? d : x));
    addAlert(`ALERT: ${d.type.toUpperCase()} detected — ${d.description || d.radius_km + 'km radius'}`, 'critical');
    scheduleFetch();
  });
  offDeactivated = onDisasterDeactivated(() => {
    addAlert('Disaster zone deactivated — refreshing dashboard', 'info');
    if (token.value) scheduleFetch();
  });
  offStats = onStatsUpdate(() => {
    if (token.value) scheduleFetch();
  });
  offMissing = onMissingAlert((payload) => {
    addAlert(`${payload.ids.length} report(s) escalated to Potentially Missing`, 'warn');
    scheduleFetch();
  });
  offIncUpdate   = onIncidentUpdate(() => { loadIncidents(); });
  offIncResolved = onIncidentResolved(() => { loadIncidents(); });
});

onUnmounted(() => {
  if (debounceTimer) clearTimeout(debounceTimer);
  if (refreshTimer)  clearInterval(refreshTimer);
  if (stopGovReg)    stopGovReg();
  offAlert?.();
  offDeactivated?.();
  offStats?.();
  offMissing?.();
  offIncUpdate?.();
  offIncResolved?.();
});

// ── Display helpers ───────────────────────────────────────────────
const STATUS_LABEL = STATUS_SHORT;

function relativeTime(ts) {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1)  return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}
</script>

<template>
  <!-- ── Auth Gate — same design as the Admin console login ─────── -->
  <div v-if="needsAuth" class="login-wrap">
    <div class="login-card">
      <div class="login-logo">
        <div class="crest">報</div>
        <h1>Report Safe</h1>
        <p class="login-sub">Government EOC Dashboard</p>
        <div class="classification">RESTRICTED · GOVERNMENT USE ONLY</div>
      </div>
      <form @submit.prevent="submitToken" class="login-form">
        <label class="field-label">Access token</label>
        <input v-model="passwordInput" class="login-input" type="password" placeholder="GOV-SECRET-KEY..." autocomplete="off" autofocus required />
        <label class="field-label">Operator Callsign (optional, for clearance audit)</label>
        <input v-model="operatorCallsign" class="login-input" type="text" placeholder="EOC-OP-01" autocomplete="off" />
        <div v-if="authError" class="login-error">{{ authError }}</div>
        <button class="login-btn" type="submit" :disabled="authBusy">
          {{ authBusy ? 'Verifying…' : 'Sign in' }}
        </button>
      </form>
      <p class="login-note">Restricted access — government personnel only</p>
    </div>
  </div>

  <div v-else class="dashboard-root-dark eoc-light">

      <div class="dashboard-grid-workspace" :style="workspaceGridStyle">

        <!-- ── LEFT: Tactical routing ──────────────────────────────── -->
        <div v-if="!leftCollapsed" class="pane-column">
          <div class="pane-header-strip">
            <span class="pane-title">TACTICAL ROUTING CONTROL</span>
            <div class="pane-badge-status" :class="{ scanning: loading }">{{ loading ? 'FETCHING' : 'READY' }}</div>
          </div>

          <div class="pane-navigation-tabs">
            <button :class="{ active: activeSection === 'rescue-queue' }" @click="activeSection = 'rescue-queue'">TRIAGE</button>
            <button :class="{ active: activeSection === 'incidents' }" @click="activeSection = 'incidents'">DISASTERS</button>
            <button :class="{ active: activeSection === 'cfr' }" @click="activeSection = 'cfr'">DISPATCH</button>
            <button :class="{ active: activeSection === 'clusters' }" @click="activeSection = 'clusters'">CLUSTERS</button>
            <button :class="{ active: activeSection === 'missing' }" @click="activeSection = 'missing'; loadMissingCases()">MISSING</button>
            <button :class="{ active: activeSection === 'tools' }" @click="activeSection = 'tools'">LAYERS</button>
          </div>

          <div class="pane-inner-scroller">

            <!-- TRIAGE -->
            <div v-if="activeSection === 'rescue-queue'" class="sub-wrapper">
              <!-- TSP Passive Unresponsive Alert Banner (P0-3 / Q12) -->
              <button
                v-if="tspUnresponsiveCount > 0"
                type="button"
                class="tsp-alert-bar"
                @click="openTspRoster"
              >
                <span>TSP PASSIVE UNRESPONSIVE: {{ tspUnresponsiveCount }} IN ZONE</span>
                <span class="tsp-alert-cta">OPEN ROSTER →</span>
              </button>

              <!-- Sort order toggle: Latest incoming first vs Priority tier -->
              <div class="triage-sort-row">
                <button :class="{ active: triageSort === 'latest' }" @click="triageSort = 'latest'">LATEST FIRST</button>
                <button :class="{ active: triageSort === 'priority' }" @click="triageSort = 'priority'">BY PRIORITY</button>
              </div>

              <!-- Status filters (core EOC control) -->
              <div class="filter-chip-row">
                <button
                  v-for="(on, key) in statusFilters"
                  :key="key"
                  class="filter-chip"
                  :class="{ on }"
                  @click="statusFilters[key] = !statusFilters[key]"
                >{{ STATUS_LABEL[key] }}</button>
              </div>

              <div ref="triageScrollEl" class="cyber-queue-stack">
                <template v-if="triageSort === 'latest'">
                  <div v-if="latestSortedResults.length > 0" class="queue-category">
                    <div class="category-divider text-blue">LATEST REPORTS (NEWEST FIRST) · {{ latestSortedResults.length }}</div>
                    <div v-for="(r, i) in latestSortedResults" :id="`triage-${r.id}`" :key="r.id" class="cyber-queue-item" @click="onMarkerClick(r.id)">
                      <TriageRow :report="r" :index="i" :highlight="highlightId === r.id" />
                    </div>
                  </div>
                </template>
                <template v-else>
                  <div v-if="p1.length > 0" class="queue-category">
                    <div class="category-divider text-red">CRITICAL PRIORITY P1 · {{ p1.length }}</div>
                    <div v-for="(r, i) in p1" :id="`triage-${r.id}`" :key="r.id" class="cyber-queue-item" @click="onMarkerClick(r.id)">
                      <TriageRow :report="r" :index="i" :highlight="highlightId === r.id" />
                    </div>
                  </div>
                  <div v-if="p2.length > 0" class="queue-category">
                    <div class="category-divider text-orange">MEDICAL ESCALATION P2 · {{ p2.length }}</div>
                    <div v-for="(r, i) in p2" :id="`triage-${r.id}`" :key="r.id" class="cyber-queue-item" @click="onMarkerClick(r.id)">
                      <TriageRow :report="r" :index="p1.length + i" :highlight="highlightId === r.id" />
                    </div>
                  </div>
                  <div v-if="p3.length > 0" class="queue-category">
                    <div class="category-divider text-yellow">MONITOR / WELFARE P3 · {{ p3.length }}</div>
                    <div v-for="(r, i) in p3" :id="`triage-${r.id}`" :key="r.id" class="cyber-queue-item" @click="onMarkerClick(r.id)">
                      <TriageRow :report="r" :index="p1.length + p2.length + i" :highlight="highlightId === r.id" />
                    </div>
                  </div>
                </template>
                <div v-if="filteredResults.length === 0" class="cyber-empty-notice">No records match current parameters.</div>
              </div>
            </div>

            <!-- DISASTERS -->
            <div v-if="activeSection === 'incidents'" class="sub-wrapper cyber-form-layout">
              <div class="form-title">MANUAL DISASTER TRIGGER</div>
              <div class="field-wrap">
                <label>Hazard Type</label>
                <select v-model="disasterForm.type" class="cyber-select">
                  <option v-for="dt in DISASTER_TYPES" :key="dt.v" :value="dt.v">{{ dt.label }}</option>
                </select>
              </div>
              <div class="field-wrap">
                <label>Title / Description</label>
                <input v-model="disasterForm.description" class="cyber-field" placeholder="e.g. Central High-Rise Fire" />
              </div>
              <div class="field-row-split">
                <div class="field-wrap">
                  <label>Severity (1–5)</label>
                  <input v-model.number="disasterForm.severity" type="number" min="1" max="5" class="cyber-field" />
                </div>
                <div class="field-wrap">
                  <label>Radius (km)</label>
                  <input v-model.number="disasterForm.radius_km" type="number" min="0.5" max="200" step="0.5" class="cyber-field" />
                </div>
              </div>
              <div class="field-row-split">
                <div class="field-wrap">
                  <label>Lat</label>
                  <input v-model="disasterForm.lat" class="cyber-field" />
                </div>
                <div class="field-wrap">
                  <label>Lng</label>
                  <input v-model="disasterForm.lng" class="cyber-field" />
                </div>
              </div>
              <button type="button" class="cyber-btn-dim" @click="snapDisasterCenter">SNAP MAP CENTER</button>
              <button type="button" class="cyber-btn-bright" :disabled="disasterBusy" @click="submitManualDisaster">
                {{ disasterBusy ? 'TRIGGERING…' : 'TRIGGER DISASTER MODE' }}
              </button>
              <div v-if="disasterMsg" class="form-feedback-banner" :class="disasterMsg.level">{{ disasterMsg.text }}</div>

              <div class="form-title" style="margin-top:14px;">ACTIVE DISASTERS · {{ disasters.length }}</div>
              <div v-for="d in disasters" :key="d.id" class="cyber-list-row" :class="{ active: activeDisaster?.id === d.id }" @click="selectDisaster(d)">
                <div class="row-flex-meta">
                  <strong>{{ d.type }}</strong>
                  <span>{{ d.radius_km }} KM</span>
                </div>
                <div class="row-flex-desc">{{ d.description }}</div>
                <div class="row-flex-meta" style="margin-top:6px;">
                  <span style="font-size:10px;opacity:0.7;">SEV {{ d.severity ?? '—' }}</span>
                  <button type="button" class="disaster-deact-btn" @click.stop="handleDeactivateDisaster(d)">DEACTIVATE</button>
                </div>
              </div>
              <div v-if="disasters.length === 0" class="cyber-empty-notice">No active disasters.</div>
            </div>

            <!-- DISPATCH (CFR) -->
            <div v-if="activeSection === 'cfr'" class="sub-wrapper cyber-form-layout">
              <div class="form-title">DEPLOY EMERGENCY UNIT</div>
              <div class="field-wrap">
                <label>Profile Classification</label>
                <select v-model="cfrForm.type" class="cyber-select">
                  <option v-for="it in INCIDENT_TYPES" :key="it.v" :value="it.v">{{ it.label }}</option>
                </select>
              </div>
              <div class="field-row-split">
                <div class="field-wrap">
                  <label>Lat</label>
                  <input v-model="cfrForm.lat" class="cyber-field" />
                </div>
                <div class="field-wrap">
                  <label>Lng</label>
                  <input v-model="cfrForm.lng" class="cyber-field" />
                </div>
              </div>
              <label class="topology-checkbox-item">
                <input type="checkbox" v-model="cfrForm.is_public" />
                <span>Public place (residential → verified responders only)</span>
              </label>
              <button class="cyber-btn-dim" @click="useMapCenter">SNAP CENTER POINT</button>
              <button class="cyber-btn-bright" :disabled="cfrBusy" @click="dispatchIncident">{{ cfrBusy ? 'DISPATCHING…' : 'EXECUTE UNIT DISPATCH' }}</button>
              <div v-if="cfrMsg" class="form-feedback-banner" :class="cfrMsg.level">{{ cfrMsg.text }}</div>

              <div class="form-title" style="margin-top:14px;">ACTIVE INCIDENTS · {{ incidents.length }}</div>
              <div v-for="inc in incidents" :key="inc.id" class="cyber-list-row" style="cursor:default;">
                <div class="row-flex-meta">
                  <strong>{{ inc.type }}<span v-if="!inc.is_public"> · residential</span></strong>
                  <button class="cyber-btn-dim" style="padding:2px 6px;" @click="standDown(inc.id)">STAND DOWN</button>
                </div>
                <div class="row-flex-desc">
                  {{ inc.lat.toFixed(4) }}, {{ inc.lng.toFixed(4) }}
                  · {{ inc.responder_counts.responders }} resp · {{ inc.responder_counts.enroute }} en route · {{ inc.responder_counts.onscene }} on scene
                </div>
              </div>
              <div v-if="incidents.length === 0" class="cyber-empty-notice">No active incidents.</div>
            </div>

            <!-- CLUSTERS (Heatmap) -->
            <div v-if="activeSection === 'clusters'" class="sub-wrapper" style="padding: 0;">
              <DangerZoneSidebar
                :clusters="clusters"
                :token="token"
                :summary-data="situationalSummary"
                :initial-tab="sidebarInitialTab"
                @select="onClusterSelect"
                @cleared="fetchAll"
              />
            </div>

            <!-- LAYERS / TOOLS -->
            <!-- MISSING PERSON CASES (P1-3) -->
            <div v-if="activeSection === 'missing'" class="sub-wrapper cyber-form-layout">
              <div class="form-title">OPEN MISSING-PERSON CASE</div>
              <div class="field-wrap">
                <label>Full Name</label>
                <input v-model="missingForm.name" class="cyber-field" placeholder="e.g. Chan Tai Man" />
              </div>
              <div class="field-wrap">
                <label>Notes / Last Seen</label>
                <input v-model="missingForm.notes" class="cyber-field" placeholder="e.g. Last seen 12/F Central" />
              </div>
              <button type="button" class="cyber-btn-bright" :disabled="missingBusy" @click="openMissingCase">
                {{ missingBusy ? 'OPENING…' : 'OPEN CASE' }}
              </button>
              <div v-if="missingMsg" class="form-feedback-banner" :class="missingMsg.level">{{ missingMsg.text }}</div>

              <div class="form-title" style="margin-top:14px;">OPEN CASES · {{ missingCases.length }}</div>
              <div v-for="c in missingCases" :key="c.id" class="cyber-list-row" style="cursor:default;">
                <div class="row-flex-meta">
                  <strong>{{ c.name }}</strong>
                  <span style="font-size:10px;text-transform:uppercase;">{{ c.case_status }}</span>
                </div>
                <div v-if="c.notes" class="row-flex-desc">{{ c.notes }}</div>
                <div class="row-flex-meta" style="margin-top:6px;gap:6px;">
                  <button v-if="c.case_status === 'active'" type="button" class="cyber-btn-dim" style="padding:2px 6px;" @click="markCaseInvestigating(c)">INVESTIGATING</button>
                  <button type="button" class="disaster-deact-btn" @click="handleCloseMissingCase(c)">CLOSE</button>
                </div>
              </div>
              <div v-if="missingCases.length === 0" class="cyber-empty-notice">No open missing-person cases.</div>
            </div>

            <!-- LAYERS -->
            <div v-if="activeSection === 'tools'" class="sub-wrapper">
              <div class="form-title">TOPOLOGICAL FILTERS</div>
              <div class="topology-grid">
                <label v-for="(on, key) in mapLayers" :key="key" class="topology-checkbox-item">
                  <input type="checkbox" v-model="mapLayers[key]" />
                  <span>{{ STATUS_LABEL[key] || (key === 'heatmap' ? 'Danger Heatmap (PL KDE)' : key === 'gridOverlay' ? '250m Grid Overlay' : key === 'officialShelters' ? 'DATA.GOV.HK Official Shelters (HAD)' : key === 'csdiBuildings' ? 'CSDI Building Footprints & Height' : key === 'shelters' ? 'Shelters' : 'Hospitals') }}</span>
                </label>
              </div>
            </div>
          </div>
        </div>

        <!-- ── CENTER: Map + collapsible Timeline / Forecast dock ─── -->
        <div class="pane-column center-workspace-pane">
          <div class="pane-header-strip">
            <div class="pane-header-controls">
              <button
                type="button"
                class="pane-toggle-btn"
                :title="leftCollapsed ? 'Show left panel' : 'Close left panel'"
                @click="leftCollapsed = !leftCollapsed"
              >
                <PanelLeftOpen v-if="leftCollapsed" class="h-3.5 w-3.5" />
                <PanelLeftClose v-else class="h-3.5 w-3.5" />
                <span>LEFT</span>
              </button>
              <span class="pane-title">OPERATIONAL MAP</span>
            </div>
            <div class="pane-header-controls">
              <span class="pane-coordinates">{{ center.lat.toFixed(4) }}°N · {{ center.lng.toFixed(4) }}°E</span>
              <button
                type="button"
                class="pane-toggle-btn"
                :title="dockCollapsed ? 'Show bottom panel' : 'Close bottom panel'"
                @click="dockCollapsed = !dockCollapsed"
              >
                <PanelBottomOpen v-if="dockCollapsed" class="h-3.5 w-3.5" />
                <PanelBottomClose v-else class="h-3.5 w-3.5" />
                <span>BOTTOM</span>
              </button>
              <button
                type="button"
                class="pane-toggle-btn"
                :title="rightCollapsed ? 'Show right panel' : 'Close right panel'"
                @click="rightCollapsed = !rightCollapsed"
              >
                <span>RIGHT</span>
                <PanelRightOpen v-if="rightCollapsed" class="h-3.5 w-3.5" />
                <PanelRightClose v-else class="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div class="gis-map-viewport">
            <div class="map-scope-toggle">
              <button :class="{ active: mapScope === 'all' }" @click="mapScope = 'all'">ALL</button>
              <button :class="{ active: mapScope === 'disaster' }" @click="mapScope = 'disaster'">BY DISASTER</button>
            </div>
            <MapLibreMap ref="leafletMapRef" :reports="mapReports" :disasters="mapDisasterZones" :shelters="mapShelters" :heatmapData="heatmapData" :gridCells="rawGrids" :showHeatmap="mapLayers.heatmap" :showGridOverlay="mapLayers.gridOverlay" :showOfficialShelters="mapLayers.officialShelters" :showCsdiBuildings="mapLayers.csdiBuildings" :layers="mapLayers" @markerClick="onMarkerClick" @buildingClick="onBuildingClick" @move="onMapMove" />
          </div>

          <!-- Bottom EOC Dock: Single-pane TIMELINE | FORECAST switcher + collapse -->
          <div class="pane-analytics-dock" :class="{ collapsed: dockCollapsed }">
            <div class="dock-tab-bar">
              <div class="dock-tabs">
                <button
                  type="button"
                  class="dock-tab-btn"
                  :class="{ active: !dockCollapsed && dockTab === 'timeline' }"
                  @click="dockTab = 'timeline'; dockCollapsed = false"
                >
                  TIMELINE
                </button>
                <button
                  type="button"
                  class="dock-tab-btn"
                  :class="{ active: !dockCollapsed && dockTab === 'forecast' }"
                  @click="dockTab = 'forecast'; dockCollapsed = false"
                >
                  FORECAST
                </button>
              </div>
              <button
                type="button"
                class="dock-collapse-btn"
                :aria-label="dockCollapsed ? 'Expand dock' : 'Collapse dock'"
                @click="dockCollapsed = !dockCollapsed"
              >
                <span>{{ dockCollapsed ? 'EXPAND' : 'HIDE' }}</span>
                <ChevronUp v-if="dockCollapsed" class="h-3 w-3" />
                <ChevronDown v-else class="h-3 w-3" />
              </button>
            </div>
            <div v-if="!dockCollapsed" class="dock-body">
              <TimelineScrubberPanel v-if="dockTab === 'timeline'" :disaster-id="activeDisaster?.id || ''" :token="token" />
              <ForecastPanel v-else :disaster-id="activeDisaster?.id || ''" :token="token" />
            </div>
          </div>
        </div>

        <!-- ── RIGHT: Target Inspector + Situation + Collapsible Event Log ── -->
        <div v-if="!rightCollapsed" class="pane-column right-workspace-pane">

          <div v-if="selectedPerson" class="pane-sub-segment separation-border">
            <div class="pane-header-strip">
              <span class="pane-title">PERSON DETAIL</span>
              <button class="dismiss-btn" aria-label="Dismiss inspector" @click="selectedPersonId = null"><X class="h-3.5 w-3.5" /></button>
            </div>
            <div class="inspector-profile-card">
              <div class="profile-summary-row">
                <span class="gender-symbol-badge" :title="genderTitle(selectedPerson.gender)" :aria-label="genderTitle(selectedPerson.gender)">
                  <template v-if="genderSymbol(selectedPerson.gender)">{{ genderSymbol(selectedPerson.gender) }}</template>
                  <User v-else class="h-4 w-4" />
                </span>
                <div>
                  <div class="name-header-text">{{ selectedPerson.name }}</div>
                  <div class="detail-status-text" :class="detailStatusClass(selectedPerson.status)">
                    {{ (STATUS_LABEL[selectedPerson.status] || (selectedPerson.status || '').replace(/_/g, ' ')).toUpperCase() }}
                  </div>
                </div>
              </div>
              <div class="profile-technical-sheet">
                <div class="sheet-data-node"><span>COORDINATES</span><strong>{{ selectedPerson.lat?.toFixed(4) }}, {{ selectedPerson.lng?.toFixed(4) }}</strong></div>
                <div class="sheet-data-node"><span>DISTANCE</span><strong>{{ selectedPerson.distance_km?.toFixed(2) }} KM</strong></div>
                <div class="sheet-data-node"><span>UPDATED</span><strong>{{ relativeTime(selectedPerson.updated_at) }}</strong></div>
                <div class="sheet-data-node"><span>PHONE</span><strong>{{ selectedPerson.phone || '—' }}</strong></div>
                <div v-if="selectedPerson.medical_notes" class="medical-directive-alert">
                  <span class="directive-lbl">MEDICAL NOTES</span>
                  <p class="directive-body">{{ selectedPerson.medical_notes }}</p>
                </div>
              </div>
            </div>
          </div>

          <div class="pane-sub-segment separation-border sit-dock">
            <SituationalSummaryPanel :disaster-id="activeDisaster?.id || ''" :token="token" :summary-data="situationalSummary" />
          </div>

          <div class="pane-sub-segment log-dock" :class="{ collapsed: logCollapsed }">
            <button type="button" class="pane-header-strip log-header-btn" @click="logCollapsed = !logCollapsed">
              <span class="pane-title">EVENT LOG ({{ alerts.length }})</span>
              <ChevronUp v-if="logCollapsed" class="h-3 w-3 text-zinc-500" />
              <ChevronDown v-else class="h-3 w-3 text-zinc-500" />
            </button>
            <div v-if="!logCollapsed" class="live-stream-logger">
              <div v-for="(a, i) in alerts" :key="i" class="stream-line-node" :class="a.level">
                <span class="line-timestamp">[{{ a.ts }}]</span>
                <span class="line-message-body">{{ a.msg }}</span>
              </div>
              <div v-if="alerts.length === 0" class="stream-empty-prompt">No events logged</div>
            </div>
          </div>

          <div class="pane-bottom-action-dock">
            <button class="btn-system-abort" @click="logout">END EOC SESSION</button>
          </div>
        </div>

      </div>

      <Building3DModal
        :open="Boolean(activeBuildingModal)"
        :building="activeBuildingModal?.building || null"
        :active-grid="activeBuildingModal?.activeGrid || null"
        :building-reports="activeBuildingModal?.reports || []"
        :token="token"
        @close="activeBuildingModal = null"
        @cleared="fetchAll"
        @select-person="onBuildingPersonSelect"
      />
  </div>
</template>

<style scoped>
/* ── Style C: Industrial Terminal Light EOC Theme ── */
.dashboard-root-dark {
  display: flex;
  flex-direction: column;
  height: 100vh;
  width: 100vw;
  background-color: #f4f5f6;
  color: #0f172a;
  font-family: 'Inter', 'PingFang HK', 'Noto Sans TC', -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  box-sizing: border-box;
  padding: 6px;
  gap: 6px;
}

/* Auth — Style C Industrial Terminal Light Login Gate */
.login-wrap { min-height:100vh; display:flex; align-items:center; justify-content:center;
  background:#f4f5f6; font-family:'Inter','PingFang HK','Noto Sans TC',-apple-system,system-ui,sans-serif; }
.login-card { width:380px; background:#ffffff; border:1px solid #d1d5db; border-top:3px solid #0d0d0d; border-radius:2px; padding:34px 30px; }
.login-logo { text-align:center; margin-bottom:24px; }
.crest      { display:inline-flex; align-items:center; justify-content:center; width:46px; height:46px;
  background:#0d0d0d; color:#ffffff; font-size:24px; font-weight:800; border-radius:2px; margin-bottom:12px; }
.login-logo h1 { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:18px; font-weight:800; color:#0f172a; margin:0; letter-spacing:.04em; text-transform:uppercase; }
.login-sub  { font-size:12px; color:#64748b; margin:4px 0 0; }
.classification { margin-top:12px; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10px; font-weight:700; letter-spacing:1px;
  color:#dc2626; padding:5px 0; border-top:1px solid #e2e4e8; border-bottom:1px solid #e2e4e8; }
.login-form    { display:flex; flex-direction:column; }
.field-label   { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10.5px; font-weight:700; color:#475569; margin-bottom:4px;
  text-transform:uppercase; letter-spacing:.04em; }
.login-input   { padding:8px 10px; border:1px solid #d1d5db; border-radius:2px;
  font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:12.5px; color:#0f172a; background:#ffffff; width:100%;
  box-sizing:border-box; }
.login-input:focus { outline:none; border-color:#0d0d0d; }
.login-error { margin:10px 0 0; padding:7px 10px; background:#fef2f2; border-left:3px solid #dc2626;
  border-radius:1px; font-size:12px; color:#b91c1c; font-weight:600; }
.login-btn   { margin-top:16px; padding:10px; background:#0d0d0d; color:#ffffff;
  border:none; border-radius:2px; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:12.5px; font-weight:800; text-transform:uppercase;
  cursor:pointer; }
.login-btn:hover:not(:disabled) { background:#262626; }
.login-btn:disabled { opacity:.5; cursor:not-allowed; }
.login-note  { text-align:center; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10.5px; color:#64748b; margin-top:16px; }

.text-red { color: #ef4444; }
.text-orange { color: #ef4444; }
.text-yellow { color: #52525b; }
.text-blue { color: #111318; }

/* ── Dashboard Grid Structure (Style C Industrial Terminal) ── */
.dashboard-grid-workspace { display: grid; grid-template-columns: 308px minmax(480px, 1fr) 318px; gap: 6px; flex: 1; min-height: 0; overflow-x: auto; }
.pane-column { background: #ffffff; border-radius: 1px; border: 1px solid #e2e4e8; display: flex; flex-direction: column; overflow: hidden; min-width: 0; }
.pane-header-strip { padding: 6px 10px; background: #f8f9fa; border-bottom: 1px solid #e2e4e8; display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-shrink: 0; }
.pane-header-controls { display: inline-flex; align-items: center; gap: 8px; }
.pane-toggle-btn { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 6px; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9px; font-weight: 700; color: #52525b; background: #ffffff; border: 1px solid #d4d6dc; border-radius: 1px; cursor: pointer; }
.pane-toggle-btn:hover { color: #111318; border-color: #111318; background: #f4f5f6; }
.pane-title { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; font-weight: 700; letter-spacing: 0.05em; color: #0f172a; }

/* ── Navigation Strip (Non-overlapping 5 monospace tabs) ── */
.pane-navigation-tabs { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); background: #f8f9fa; border-bottom: 1px solid #e2e4e8; flex-shrink: 0; }
.pane-navigation-tabs button { padding: 7px 2px; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; font-weight: 700; letter-spacing: -0.01em; white-space: nowrap; background: transparent; border: none; border-bottom: 2px solid transparent; color: #64748b; cursor: pointer; }
.pane-navigation-tabs button.active { color: #0f172a; border-bottom-color: #0d0d0d; background: #ffffff; }

.pane-inner-scroller { flex: 1; overflow-y: auto; padding: 8px; }
.sub-wrapper { display: flex; flex-direction: column; gap: 6px; }

/* Status filter chips (uniform 24px/28px control baseline) */
.triage-sort-row { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
.triage-sort-row button { height: 28px; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; font-weight: 700; padding: 0 6px; border-radius: 1px; background: #ffffff; border: 1px solid #d4d6dc; color: #52525b; cursor: pointer; }
.triage-sort-row button.active { background: #111318; color: #ffffff; border-color: #111318; }
.filter-chip-row { display: flex; flex-wrap: wrap; gap: 4px; }
.filter-chip { height: 24px; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9px; font-weight: 600; padding: 0 6px; border-radius: 1px; background: #ffffff; border: 1px solid #e2e4e8; color: #71717a; cursor: pointer; }
.filter-chip.on { background: #f4f5f6; color: #111318; border-color: #a1a1aa; font-weight: 700; }

/* ── Triage Queue Stack (Compact Hairline List Rows) ── */
.cyber-queue-stack { display: flex; flex-direction: column; gap: 6px; }
.queue-category { display: flex; flex-direction: column; gap: 0; }
.category-divider { font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; font-weight: 700; padding: 4px 0 3px; border-bottom: 1px solid #e2e4e8; margin-bottom: 0; letter-spacing: 0.03em; }
.cyber-queue-item { background: #ffffff; border: none; border-bottom: 1px solid #e2e4e8; padding: 4px 2px; border-radius: 0; cursor: pointer; }
.cyber-queue-item:hover { background: #f8f9fa; }
.cyber-empty-notice { padding: 14px; text-align: center; color: #64748b; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 10.5px; }

/* ── Primary Map Content Core Layout (2px Industrial Terminal Bezel) ── */
.center-workspace-pane { display: flex; flex-direction: column; min-width: 0; }
.gis-map-viewport { flex: 1; min-height: 240px; min-width: 0; width: 100%; position: relative; background: #0d0d0d; border: 2px solid #0d0d0d; box-sizing: border-box; }
/* Dark low-contrast attribution corner pill on dark map */
.gis-map-viewport :deep(.maplibregl-ctrl-attrib) {
  background: rgba(13, 13, 13, 0.78) !important;
  color: #a1a1aa !important;
  border: 1px solid #2b2b2b !important;
  border-radius: 1px !important;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace !important;
  font-size: 9px !important;
  line-height: 1.3 !important;
  padding: 2px 6px !important;
  margin: 0 6px 6px 0 !important;
}
.gis-map-viewport :deep(.maplibregl-ctrl-attrib a) {
  color: #d4d4d8 !important;
  text-decoration: none !important;
}
.gis-map-viewport :deep(.maplibregl-ctrl-attrib-button) {
  background-color: rgba(24, 24, 27, 0.9) !important;
  filter: invert(0.85);
}
.map-scope-toggle { position: absolute; top: 10px; left: 10px; z-index: 1000; display: flex; background: #0d0d0d; border: 1px solid #2b2b2b; border-radius: 1px; overflow: hidden; }
.map-scope-toggle button { height: 26px; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; font-weight: 700; padding: 0 9px; background: #141414; border: none; color: #8f8f8f; cursor: pointer; }
.map-scope-toggle button.active { background: #e5e5e5; color: #0d0d0d; }
/* Single-pane collapsible TIMELINE | FORECAST dock */
.pane-analytics-dock { border-top: 1px solid #e2e4e8; display: flex; flex-direction: column; background: #ffffff; flex-shrink: 0; }
.dock-tab-bar { height: 28px; display: flex; align-items: center; justify-content: space-between; background: #f8f9fa; border-bottom: 1px solid #e2e4e8; padding: 0 8px 0 0; }
.pane-analytics-dock.collapsed .dock-tab-bar { border-bottom: none; }
.dock-tabs { display: flex; height: 100%; }
.dock-tab-btn { height: 100%; padding: 0 12px; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9.5px; font-weight: 700; letter-spacing: 0.05em; background: transparent; border: none; border-right: 1px solid #e2e4e8; border-bottom: 2px solid transparent; color: #71717a; cursor: pointer; }
.dock-tab-btn.active { color: #111318; background: #ffffff; border-bottom-color: #111318; }
.dock-collapse-btn { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 6px; font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace; font-size: 9px; font-weight: 700; color: #52525b; background: transparent; border: 1px solid #d4d6dc; border-radius: 1px; cursor: pointer; }
.dock-collapse-btn:hover { background: #ffffff; color: #111318; border-color: #111318; }
.dock-body { max-height: 196px; overflow-y: auto; padding: 8px 10px; box-sizing: border-box; }

/* ── Radar chart ── */
.radar-half { gap: 2px; }
.radar-header { display: flex; align-items: center; justify-content: space-between; }
.radar-max-btn { font-size: 9px; font-weight: bold; padding: 2px 6px; background: #f3f4f6; border: 1px solid #e5e7eb; border-radius: 3px; color: #374151; cursor: pointer; font-family: inherit; }
.radar-max-btn:hover { background: #e5e7eb; }
.radar-svg { flex: 1; min-height: 0; width: 100%; }
.radar-ring { fill: none; stroke: #e5e7eb; stroke-width: 0.6; }
.radar-spoke { stroke: #e5e7eb; stroke-width: 0.6; }
.radar-baseline { fill: rgba(156,163,175,0.25); stroke: rgba(156,163,175,0.6); stroke-width: 1; }
.radar-current { fill: rgba(31,78,135,0.25); stroke: #1f4e87; stroke-width: 1.5; }
.radar-label { font-size: 7px; font-weight: bold; fill: #6b7280; text-anchor: middle; dominant-baseline: middle; }

/* Radar maximize overlay */
.radar-overlay { position: fixed; inset: 0; background: rgba(17,24,39,0.55); display: flex; align-items: center; justify-content: center; z-index: 1000; }
.radar-modal { background: #fff; border-radius: 6px; padding: 16px; width: min(560px, 90vw); box-shadow: 0 12px 40px rgba(0,0,0,0.3); display: flex; flex-direction: column; gap: 8px; }
.radar-svg-lg { height: 440px; }
.radar-legend { display: flex; gap: 18px; font-size: 10px; font-weight: bold; color: #374151; justify-content: center; }
.radar-legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 4px; vertical-align: middle; }
.radar-legend .sw-current { background: rgba(31,78,135,0.25); border: 1.5px solid #1f4e87; }
.radar-legend .sw-baseline { background: rgba(156,163,175,0.25); border: 1px solid rgba(156,163,175,0.6); }

/* Real status distribution bar */
.dist-bar { display: flex; height: 14px; border-radius: 3px; overflow: hidden; background: #f3f4f6; }
.dist-seg { height: 100%; flex-shrink: 0; }
.dist-legend { display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 8px; color: #6b7280; }
.dist-legend-item { display: flex; align-items: center; gap: 3px; }
.dist-legend-item i { width: 6px; height: 6px; border-radius: 1px; display: inline-block; }

/* Priority load bars */

/* ── Right Panel Information Elements ── */
.pane-sub-segment { display: flex; flex-direction: column; flex-shrink: 0; }
.variable-growth-fill { flex: 1; min-height: 0; }
.separation-border { border-bottom: 1px solid #e5e7eb; }
.default-pad { padding-bottom: 10px; }
.inspector-profile-card { padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
.profile-summary-row { display: flex; gap: 8px; align-items: center; }
.gender-symbol-badge {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; flex-shrink: 0;
  background: #f4f5f6; border: 1px solid #d4d6dc; border-radius: 1px;
  color: #111318; font-size: 16px; font-weight: 700; line-height: 1;
}
.name-header-text { font-size: 13px; font-weight: 700; color: #111318; line-height: 1.2; }
.detail-status-text {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px; font-weight: 800; letter-spacing: 0.04em;
  background: transparent; border: none; padding: 0; margin-top: 2px;
}
.detail-status-text.st-crit { color: #ef4444; }
.detail-status-text.st-mono { color: #3f3f46; }
.profile-technical-sheet { display: flex; flex-direction: column; gap: 5px; }
.sheet-data-node { display: flex; justify-content: space-between; font-size: 11px; gap: 8px; }
.sheet-data-node span { color: #6b7280; }
.sheet-data-node strong { color: #111827; text-align: right; }
.medical-directive-alert { background: #fef2f2; border: 1px solid #fecaca; padding: 6px; border-radius: 3px; margin-top: 4px; }
.directive-lbl { font-size: 9px; font-weight: bold; color: #dc2626; display: block; }
.directive-body { font-size: 11px; color: #111827; margin: 2px 0 0 0; }

/* Proportion ring */
.metric-proportion-row { display: flex; align-items: center; gap: 14px; padding: 8px 12px 0; }
.proportional-ring-wrap { position: relative; display: inline-flex; }
.percentage-label { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); font-size: 9px; font-weight: bold; color: #111827; }
.proportional-legend-list { display: flex; flex-direction: column; gap: 4px; font-size: 9px; font-weight: bold; color: #374151; }
.bullet-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; margin-right: 4px; }
.clear-green { background: #16a34a; } .clear-red { background: #dc2626; }

/* Facilities */
.facility-list { max-height: 110px; overflow-y: auto; }
.facility-row { display: flex; align-items: center; gap: 8px; padding: 5px 12px; border-bottom: 1px solid #f3f4f6; font-size: 11px; cursor: pointer; }
.facility-row:hover { background: #f3f4f6; }
.facility-name { color: #374151; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.facility-meta { color: #9ca3af; font-size: 9px; flex-shrink: 0; }

/* Realtime Logging */
.live-stream-logger { flex: 1; overflow-y: auto; padding: 8px 12px; display: flex; flex-direction: column; gap: 5px; background: #f9fafb; }
.stream-line-node { font-size: 10px; line-height: 1.3; display: flex; gap: 6px; border-bottom: 1px solid #eef0f3; padding-bottom: 2px; }
.line-timestamp { color: #9ca3af; flex-shrink: 0; }
.line-message-body { color: #374151; }
.stream-line-node.critical .line-message-body { color: #dc2626; font-weight: bold; }
.stream-line-node.warn .line-message-body { color: #d97706; }
.stream-empty-prompt { color: #9ca3af; font-size: 10px; }

/* Forms */
.cyber-form-layout { display: flex; flex-direction: column; gap: 8px; }
.form-title { font-size: 10px; font-weight: bold; color: #6b7280; letter-spacing: 0.02em; }
.field-wrap { display: flex; flex-direction: column; gap: 3px; }
.field-wrap label { font-size: 9px; color: #6b7280; font-weight: bold; }
.cyber-select, .cyber-field { background: #fff; border: 1px solid #d1d5db; padding: 5px; border-radius: 3px; color: #111827; font-family: inherit; font-size: 11px; }
.field-row-split { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.cyber-btn-bright { background: #1f4e87; color: #fff; border: none; padding: 6px; border-radius: 3px; font-weight: bold; cursor: pointer; font-family: inherit; font-size: 11px; }
.cyber-btn-dim { background: #f3f4f6; color: #374151; border: 1px solid #d1d5db; padding: 5px; border-radius: 3px; font-size: 10px; cursor: pointer; font-family: inherit; }
.form-feedback-banner { font-size: 11px; padding: 5px; border-radius: 3px; background: #f3f4f6; }
.form-feedback-banner.error { color: #dc2626; }
.form-feedback-banner.warn { color: #d97706; }
.range-box { display: flex; flex-direction: column; gap: 4px; }
.range-labels { display: flex; justify-content: space-between; font-size: 10px; color: #6b7280; }
.cyber-slider { width: 100%; }
.topology-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
.topology-checkbox-item { display: flex; align-items: center; gap: 5px; font-size: 10px; color: #6b7280; cursor: pointer; }
.topology-checkbox-item input[type="checkbox"] { accent-color: #1f4e87; }
.pane-bottom-action-dock { padding: 8px; border-top: 1px solid #e5e7eb; background: #f9fafb; }
.btn-system-abort { width: 100%; padding: 6px; color: #6b7280; background: transparent; border: 1px solid #e5e7eb; border-radius: 3px; font-size: 10px; font-weight: bold; cursor: pointer; font-family: inherit; }
.btn-system-abort:hover { color: #dc2626; background: #fef2f2; border-color: #fecaca; }
.pane-badge-status { background: #f3f4f6; color: #6b7280; font-size: 8px; padding: 1px 4px; border-radius: 2px; font-weight: bold; }
.pane-badge-status.scanning { color: #d97706; }
.cyber-list-row { padding: 6px; border-bottom: 1px solid #e5e7eb; cursor: pointer; background: #fff; }
.cyber-list-row.active { border-left: 2px solid #1f4e87; background: #eff6ff; }
.row-flex-meta { display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: #111827; }
.row-flex-desc { font-size: 10px; color: #6b7280; margin-top: 2px; }
.pane-coordinates { font-size: 9px; color: #9ca3af; }
.dismiss-btn { background: transparent; border: none; color: #6b7280; font-size: 16px; cursor: pointer; line-height: 1; }
.no-bg { background: transparent !important; }
.dock-scroll { overflow-y: auto; max-height: 220px; padding: 8px; }
.right-workspace-pane { display: flex; flex-direction: column; min-height: 0; }
.sit-dock { flex: 1; min-height: 0; overflow-y: auto; padding: 8px; background: #ffffff; }
.log-dock { flex-shrink: 0; display: flex; flex-direction: column; border-top: 1px solid #e2e4e8; }
.log-header-btn { width: 100%; height: 28px; border: none; border-bottom: 1px solid #e2e4e8; cursor: pointer; text-align: left; }
.log-dock.collapsed .log-header-btn { border-bottom: none; }
.log-dock .live-stream-logger { max-height: 112px; min-height: 44px; overflow-y: auto; }

/* Style C 2-color rationing & micro-layout normalization for TriageRow inside /gov */
.cyber-queue-item :deep(*) {
  border-radius: 1px !important;
  box-shadow: none !important;
  font-variant-numeric: tabular-nums;
}
.cyber-queue-item :deep(.triage-row),
.cyber-queue-item :deep(.row-card) {
  border: none !important;
  border-left: 4px solid #9ca3af !important;
  padding: 5px 4px 5px 10px !important;
  background: transparent !important;
  gap: 6px !important;
}
.cyber-queue-item :deep(.triage-row.p1) {
  border-left: 4px solid #ef4444 !important;
}
.cyber-queue-item :deep(.triage-row.p2) {
  border-left: 4px solid #ef4444 !important;
}
.cyber-queue-item :deep(.triage-row.highlight) {
  background: #f4f5f6 !important;
  border-left-color: #111318 !important;
}
.cyber-queue-item :deep(.triage-rank) {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace !important;
  font-size: 10px !important;
  font-weight: 700 !important;
  color: #71717a !important;
  min-width: 18px !important;
}
.cyber-queue-item :deep(.status-icon),
.cyber-queue-item :deep(.st-icon),
.cyber-queue-item :deep(.badge svg),
.cyber-queue-item :deep(.source-badge svg),
.cyber-queue-item :deep(.muted svg) {
  display: none !important;
}
/* Boxless bright coloured text for ALL status levels in /gov */
.cyber-queue-item :deep(.badge) {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace !important;
  font-size: 9.5px !important;
  font-weight: 800 !important;
  letter-spacing: 0.04em !important;
  text-transform: uppercase !important;
  border-radius: 0 !important;
  padding: 0 !important;
  background: transparent !important;
  border: none !important;
  color: #3f3f46 !important;
}
.cyber-queue-item :deep(.triage-row.p2 .badge),
.cyber-queue-item :deep(.badge-injured),
.cyber-queue-item :deep(.badge-awaiting),
.cyber-queue-item :deep(.badge-pot-missing),
.cyber-queue-item :deep(.triage-row.p1 .badge),
.cyber-queue-item :deep(.badge-need-help),
.cyber-queue-item :deep(.badge-missing) {
  color: #ef4444 !important;
  background: transparent !important;
  border: none !important;
}
.cyber-queue-item :deep(.floor-tag),
.cyber-queue-item :deep(.source-badge) {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace !important;
  font-size: 9px !important;
  font-weight: 600 !important;
  color: #52525b !important;
  background: transparent !important;
  border: none !important;
  padding: 0 !important;
  white-space: nowrap !important;
}
.cyber-queue-item :deep(.floor-tag)::before,
.cyber-queue-item :deep(.source-badge)::before {
  content: '[';
}
.cyber-queue-item :deep(.floor-tag)::after,
.cyber-queue-item :deep(.source-badge)::after {
  content: ']';
}
.cyber-queue-item :deep(.muted) {
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace !important;
  font-size: 9.5px !important;
  line-height: 1.45 !important;
  color: #52525b !important;
}
/* Keep metadata & phone flowing inline to prevent orphan leading dot wrap */
.cyber-queue-item :deep(.muted .inline-ico) {
  display: inline !important;
  color: #52525b !important;
}
.cyber-queue-item :deep(.triage-row.p1 .muted .inline-ico[style*="need-help"]) {
  color: #c81e1e !important;
}
.tsp-alert-bar {
  width: 100%;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 7px 10px;
  margin-bottom: 8px;
  background: #fef3c7;
  border: 1.5px solid #d97706;
  color: #92400e;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.04em;
  cursor: pointer;
}
.tsp-alert-bar:hover {
  background: #fde68a;
}
.tsp-alert-cta {
  text-decoration: underline;
}
.disaster-deact-btn {
  padding: 2px 7px;
  border: 1px solid #dc2626;
  background: #fff;
  color: #dc2626;
  font-family: 'IBM Plex Mono', 'SF Mono', ui-monospace, monospace;
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  cursor: pointer;
}
.disaster-deact-btn:hover {
  background: #dc2626;
  color: #fff;
}
</style>
