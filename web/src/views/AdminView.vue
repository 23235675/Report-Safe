<script setup>
import { ref, computed, onMounted } from 'vue';
import { AlertTriangle, Check, ChevronLeft, ChevronRight, Edit3, Plus, RefreshCw, Search, Trash2, X } from 'lucide-vue-next';
import {
  adminLogin, adminGetStats, adminGetAudit,
  adminListUsers, adminCreateUser, adminUpdateUser, adminDeleteUser,
  adminListReports, adminCreateReport, adminUpdateReport, adminDeleteReport,
  adminListDisasters, adminCreateDisaster, adminUpdateDisaster, adminDeleteDisaster,
  adminListLinks, adminUpdateLink, adminDeleteLink,
  adminListDevices, adminDeleteDevice,
  adminGetAutoTrigger, adminSetAutoTrigger,
  adminGetFrontlineAutoTrigger, adminSetFrontlineAutoTrigger,
  adminGetFrontline, adminListIncidents, adminGetTsp,
  confirmSignalCandidate, dismissSignalCandidate,
  getAdminToken, getAdminUser, setAdminSession, clearAdminSession,
} from '../api.js';

// ── Auth ──────────────────────────────────────────────────────────────────────
const adminToken = ref(getAdminToken() || '');
const adminUser  = ref(getAdminUser());
const loginPhone = ref('');
const loginPass  = ref('');
const loginError = ref(null);
const loginBusy  = ref(false);

async function login() {
  loginError.value = null;
  loginBusy.value  = true;
  try {
    const res = await adminLogin(loginPhone.value.trim(), loginPass.value);
    setAdminSession(res);
    adminToken.value = res.access_token;
    adminUser.value  = res.user;
    loginPass.value  = '';
    await Promise.all([loadEngineSettings(), switchTab('overview')]);
  } catch (e) {
    loginError.value = e.message || 'Login failed';
  } finally {
    loginBusy.value = false;
  }
}

function logout() {
  clearAdminSession();
  adminToken.value = '';
  adminUser.value  = null;
  rows.value       = {};
  stats.value      = null;
}

// ── Tab management ────────────────────────────────────────────────────────────
// Two-letter section codes (no emoji) for a restrained government-console look.
const TABS = [
  { id: 'overview',  label: 'Overview',   code: 'OV' },
  { id: 'users',     label: 'Users',      code: 'US' },
  { id: 'reports',   label: 'Reports',    code: 'RP' },
  { id: 'disasters', label: 'Disasters',  code: 'DS' },
  { id: 'frontline', label: 'Frontline',  code: 'FR' },
  { id: 'incidents', label: 'Incidents',  code: 'IN' },
  { id: 'tsp',       label: 'TSP Towers', code: 'TS' },
  { id: 'links',     label: 'Links',      code: 'LK' },
  { id: 'devices',   label: 'Devices',    code: 'DV' },
  { id: 'audit',     label: 'Audit Log',  code: 'AU' },
];

const activeTab   = ref('overview');
const loading     = ref(false);
const error       = ref(null);
const rows        = ref({});    // { tabId: [] }
const totals      = ref({});    // { tabId: number }
const stats       = ref(null);
const frontlineData = ref({ signals: [], candidates: [] });
const tspData       = ref({ towers: [], inferred: [] });
const candidateBusy = ref('');
const searchQ     = ref('');
const offset      = ref(0);
const PAGE        = 100;
const autoTriggerEnabled          = ref(false);
const autoTriggerBusy             = ref(false);
const frontlineAutoTriggerEnabled = ref(true);
const frontlineAutoTriggerBusy    = ref(false);
const pendingEngineToggle         = ref(null); // { engine: 'hko' | 'frontline', nextEnabled: boolean }

async function loadAutoTrigger() {
  try {
    const res = await adminGetAutoTrigger();
    autoTriggerEnabled.value = Boolean(res?.enabled);
  } catch { /* ignore */ }
}

async function loadFrontlineAutoTrigger() {
  try {
    const res = await adminGetFrontlineAutoTrigger();
    frontlineAutoTriggerEnabled.value = res?.enabled !== undefined ? Boolean(res.enabled) : true;
  } catch { /* ignore */ }
}

async function loadEngineSettings() {
  await Promise.all([loadAutoTrigger(), loadFrontlineAutoTrigger()]);
}

function requestEngineToggle(engine, nextEnabled) {
  pendingEngineToggle.value = { engine, nextEnabled: Boolean(nextEnabled) };
}

async function confirmEngineToggle() {
  if (!pendingEngineToggle.value) return;
  const { engine, nextEnabled } = pendingEngineToggle.value;
  error.value = null;
  if (engine === 'hko') {
    autoTriggerBusy.value = true;
    try {
      const res = await adminSetAutoTrigger(nextEnabled);
      autoTriggerEnabled.value = Boolean(res?.enabled);
      pendingEngineToggle.value = null;
      if (activeTab.value === 'overview') await loadTab('overview');
    } catch (e) {
      error.value = e.message || 'Failed to update HKO auto-trigger setting';
    } finally {
      autoTriggerBusy.value = false;
    }
  } else {
    frontlineAutoTriggerBusy.value = true;
    try {
      const res = await adminSetFrontlineAutoTrigger(nextEnabled);
      frontlineAutoTriggerEnabled.value = Boolean(res?.enabled);
      pendingEngineToggle.value = null;
      if (activeTab.value === 'overview' || activeTab.value === 'frontline') {
        await loadTab(activeTab.value);
      }
    } catch (e) {
      error.value = e.message || 'Failed to update Frontline auto-trigger setting';
    } finally {
      frontlineAutoTriggerBusy.value = false;
    }
  }
}

async function handleConfirmCandidate(cand) {
  candidateBusy.value = cand.id;
  error.value = null;
  try {
    await confirmSignalCandidate(cand.id, {}, adminToken.value);
    await loadTab('frontline');
  } catch (e) {
    error.value = e.message || 'Failed to confirm candidate';
  } finally {
    candidateBusy.value = '';
  }
}

async function handleDismissCandidate(cand) {
  candidateBusy.value = cand.id;
  error.value = null;
  try {
    await dismissSignalCandidate(cand.id, { reason: 'Dismissed by Admin' }, adminToken.value);
    await loadTab('frontline');
  } catch (e) {
    error.value = e.message || 'Failed to dismiss candidate';
  } finally {
    candidateBusy.value = '';
  }
}

onMounted(() => {
  if (adminToken.value) {
    loadEngineSettings();
    loadTab(activeTab.value);
  }
});

// ── Per-tab column filters ──────────────────────────────────────────────────
// Empty string = "not set". A blank default per key is the reset baseline.
const FILTER_DEFAULTS = {
  users:     { role: '', user_type: '', consent: '', has_email: '' },
  reports:   { status: '', reported_by: '', user_type: '', disaster_id: '' },
  disasters: { active: '', type: '' },
  incidents: { status: '' },
  devices:   { platform: '', located: '', linked: '' },
  links:     { status: '' },
  audit:     { action: '', entity: '' },
};
function freshFilters() {
  return JSON.parse(JSON.stringify(FILTER_DEFAULTS));
}
const filters = ref(freshFilters());

// Static option lists for the dropdowns (severity-ordered where it matters).
const REPORT_STATUSES = ['need_help', 'injured', 'missing', 'verified_missing',
  'potentially_missing', 'awaiting_response', 'rescued', 'deceased', 'safe'];
const DISASTER_TYPES  = ['typhoon', 'flood', 'earthquake', 'landslide', 'fire', 'tsunami', 'other'];
// Populated lazily for the Reports → Disaster dropdown.
const disasterOptions = ref([]);

function filterParams(tab) {
  const f = filters.value[tab] || {};
  const p = {};
  for (const [k, v] of Object.entries(f)) if (v !== '') p[k] = v;
  return p;
}
function hasFilters(tab) {
  return Object.values(filters.value[tab] || {}).some((v) => v !== '');
}
function applyFilters(tab) {
  offset.value = 0;
  loadTab(tab, searchQ.value, 0);
}
function clearFilters(tab) {
  filters.value[tab] = { ...FILTER_DEFAULTS[tab] };
  applyFilters(tab);
}

async function ensureDisasterOptions() {
  if (disasterOptions.value.length) return;
  try {
    const res = await adminListDisasters();
    disasterOptions.value = res.rows || [];
  } catch { /* dropdown just stays empty */ }
}

async function switchTab(tab) {
  activeTab.value = tab;
  error.value     = null;
  searchQ.value   = '';
  offset.value    = 0;
  filters.value[tab] = { ...FILTER_DEFAULTS[tab] };
  if (tab === 'reports') ensureDisasterOptions();
  if (tab === 'disasters' || tab === 'overview' || tab === 'frontline') loadEngineSettings();
  await loadTab(tab);
}

async function loadTab(tab, q = '', off = 0) {
  loading.value = true;
  error.value   = null;
  try {
    if (tab === 'overview') {
      stats.value = await adminGetStats();
      if (stats.value?.engines) {
        autoTriggerEnabled.value = Boolean(stats.value.engines.hko_auto_trigger);
        frontlineAutoTriggerEnabled.value = Boolean(stats.value.engines.frontline_auto_trigger);
      }
    } else if (tab === 'users') {
      const res = await adminListUsers({ q, limit: PAGE, offset: off, ...filterParams('users') });
      rows.value   = { ...rows.value, users: res.rows };
      totals.value = { ...totals.value, users: res.total };
    } else if (tab === 'reports') {
      const res = await adminListReports({ q, limit: PAGE, offset: off, ...filterParams('reports') });
      rows.value   = { ...rows.value, reports: res.rows };
      totals.value = { ...totals.value, reports: res.total };
    } else if (tab === 'disasters') {
      const res = await adminListDisasters(filterParams('disasters'));
      rows.value   = { ...rows.value, disasters: res.rows };
    } else if (tab === 'frontline') {
      const res = await adminGetFrontline();
      frontlineData.value = {
        signals: Array.isArray(res?.signals) ? res.signals : [],
        candidates: Array.isArray(res?.candidates) ? res.candidates : [],
      };
      if (res?.auto_trigger_enabled !== undefined) {
        frontlineAutoTriggerEnabled.value = Boolean(res.auto_trigger_enabled);
      }
    } else if (tab === 'incidents') {
      const res = await adminListIncidents(filterParams('incidents'));
      rows.value = { ...rows.value, incidents: Array.isArray(res) ? res : [] };
    } else if (tab === 'tsp') {
      const res = await adminGetTsp();
      tspData.value = {
        towers: Array.isArray(res?.towers) ? res.towers : [],
        inferred: Array.isArray(res?.inferred) ? res.inferred : [],
      };
    } else if (tab === 'links') {
      const res = await adminListLinks({ q, limit: PAGE, offset: off, ...filterParams('links') });
      rows.value   = { ...rows.value, links: res.rows };
      totals.value = { ...totals.value, links: res.total };
    } else if (tab === 'devices') {
      const res = await adminListDevices({ limit: PAGE, offset: off, ...filterParams('devices') });
      rows.value   = { ...rows.value, devices: res.rows };
      totals.value = { ...totals.value, devices: res.total };
    } else if (tab === 'audit') {
      const res = await adminGetAudit(filterParams('audit'));
      rows.value   = { ...rows.value, audit: res.rows };
    }
  } catch (e) {
    error.value = e.message || 'Failed to load data';
  } finally {
    loading.value = false;
  }
}

async function doSearch() {
  offset.value = 0;
  await loadTab(activeTab.value, searchQ.value, 0);
}

async function prevPage() {
  if (offset.value <= 0) return;
  offset.value = Math.max(0, offset.value - PAGE);
  await loadTab(activeTab.value, searchQ.value, offset.value);
}
async function nextPage() {
  const total = totals.value[activeTab.value] ?? 0;
  if (offset.value + PAGE >= total) return;
  offset.value += PAGE;
  await loadTab(activeTab.value, searchQ.value, offset.value);
}

// ── Form (shared create/edit panel) ──────────────────────────────────────────
const showForm  = ref(false);
const formMode  = ref('create');   // 'create' | 'edit'
const editId    = ref(null);
const formData  = ref({});
const formBusy  = ref(false);
const formError = ref(null);

const FORM_FIELDS = {
  users: [
    { key: 'phone',           label: 'Phone',           required: true },
    { key: 'name',            label: 'Name',            required: true },
    { key: 'email',           label: 'Email',           required: false },
    { key: 'personal_id',     label: 'HKID',            required: false },
    { key: 'role',            label: 'Role',            required: false, type: 'select',
      options: ['citizen','volunteer','government','super_admin'] },
    { key: 'user_type',       label: 'User Type',       required: false, type: 'select',
      options: ['mobile','web'] },
    { key: 'password',        label: 'Password',        required: false, type: 'password',
      note: 'Required for super_admin. Leave blank to keep existing.' },
    { key: 'privacy_consent', label: 'Privacy Consent', required: false, type: 'checkbox' },
  ],
  reports: [
    { key: 'name',          label: 'Name',          required: true },
    { key: 'status',        label: 'Status',        required: true, type: 'select',
      options: ['safe','injured','need_help','awaiting_response','potentially_missing',
                'missing','verified_missing','rescued','deceased'] },
    { key: 'lat',           label: 'Latitude',      required: true, type: 'number' },
    { key: 'lng',           label: 'Longitude',     required: true, type: 'number' },
    { key: 'phone',         label: 'Phone',         required: false },
    { key: 'personal_id',   label: 'HKID',          required: false },
    { key: 'medical_notes', label: 'Medical Notes', required: false, type: 'textarea' },
    { key: 'disaster_id',   label: 'Disaster ID',   required: false },
  ],
  disasters: [
    { key: 'type',        label: 'Type',        required: true, type: 'select',
      options: ['typhoon','flood','earthquake','landslide','fire','tsunami','other'] },
    { key: 'severity',    label: 'Severity 1–5',required: false, type: 'number' },
    { key: 'magnitude',   label: 'Magnitude',   required: false, type: 'number' },
    { key: 'lat',         label: 'Latitude',    required: true,  type: 'number' },
    { key: 'lng',         label: 'Longitude',   required: true,  type: 'number' },
    { key: 'radius_km',   label: 'Radius (km)', required: true,  type: 'number' },
    { key: 'description', label: 'Description', required: false, type: 'textarea' },
    { key: 'active',      label: 'Active',      required: false, type: 'checkbox' },
  ],
};

function openCreate(tab) {
  formMode.value  = 'create';
  editId.value    = null;
  formData.value  = tab === 'disasters' ? { active: true } : {};
  formError.value = null;
  showForm.value  = true;
}

function openEdit(tab, row) {
  formMode.value  = 'edit';
  editId.value    = row.id;
  formData.value  = { ...row };
  formError.value = null;
  showForm.value  = true;
}

function closeForm() { showForm.value = false; formData.value = {}; formError.value = null; }

async function submitForm() {
  formBusy.value  = true;
  formError.value = null;
  const tab = activeTab.value;
  try {
    if (tab === 'users') {
      if (formMode.value === 'create') await adminCreateUser(formData.value);
      else                             await adminUpdateUser(editId.value, formData.value);
    } else if (tab === 'reports') {
      if (formMode.value === 'create') await adminCreateReport(formData.value);
      else                             await adminUpdateReport(editId.value, formData.value);
    } else if (tab === 'disasters') {
      if (formMode.value === 'create') await adminCreateDisaster(formData.value);
      else                             await adminUpdateDisaster(editId.value, formData.value);
    }
    closeForm();
    await loadTab(tab, searchQ.value, offset.value);
  } catch (e) {
    formError.value = e.message || 'Save failed';
  } finally {
    formBusy.value = false;
  }
}

// ── Delete ────────────────────────────────────────────────────────────────────
const deleteTarget = ref(null);   // { tab, row }
const deleteBusy   = ref(false);

function confirmDelete(tab, row) { deleteTarget.value = { tab, row }; }

async function doDelete() {
  if (!deleteTarget.value) return;
  deleteBusy.value = true;
  const { tab, row } = deleteTarget.value;
  try {
    if (tab === 'users')     await adminDeleteUser(row.id);
    else if (tab === 'reports')   await adminDeleteReport(row.id);
    else if (tab === 'disasters') await adminDeleteDisaster(row.id);
    else if (tab === 'links')     await adminDeleteLink(row.id);
    else if (tab === 'devices')   await adminDeleteDevice(row.id);
    deleteTarget.value = null;
    await loadTab(tab, searchQ.value, offset.value);
  } catch (e) {
    error.value = e.message || 'Delete failed';
    deleteTarget.value = null;
  } finally {
    deleteBusy.value = false;
  }
}

// ── Inline link status edit ───────────────────────────────────────────────────
async function setLinkStatus(row, status) {
  try {
    await adminUpdateLink(row.id, { status });
    await loadTab('links', searchQ.value, offset.value);
  } catch (e) {
    error.value = e.message;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function fmt(ts) {
  if (!ts) return '—';
  return new Date(Number(ts)).toLocaleString('en-HK', { dateStyle: 'short', timeStyle: 'short' });
}
function shortId(id) { return id ? id.split('-')[0] : '—'; }
const currentRows = computed(() => rows.value[activeTab.value] ?? []);
const canPage      = computed(() => ['users','reports','links','devices'].includes(activeTab.value));
const total        = computed(() => totals.value[activeTab.value] ?? currentRows.value.length);
</script>

<template>
  <!-- ════════ LOGIN ════════ -->
  <div v-if="!adminToken" class="login-wrap">
    <div class="login-card">
      <div class="login-logo">
        <div class="crest">報</div>
        <h1>Report Safe</h1>
        <p class="login-sub">Internal Administration Console</p>
        <div class="classification">RESTRICTED · GOVERNMENT USE ONLY</div>
      </div>
      <form @submit.prevent="login" class="login-form">
        <label class="field-label">Phone number</label>
        <input v-model="loginPhone" class="login-input" type="tel" placeholder="+852 9xxx xxxx"
               autocomplete="username" required />
        <label class="field-label" style="margin-top:14px">Password</label>
        <input v-model="loginPass" class="login-input" type="password" placeholder="••••••••"
               autocomplete="current-password" required />
        <div v-if="loginError" class="login-error">{{ loginError }}</div>
        <button class="login-btn" type="submit" :disabled="loginBusy">
          {{ loginBusy ? 'Signing in…' : 'Sign in' }}
        </button>
      </form>
      <p class="login-note">Restricted access — government personnel only</p>
    </div>
  </div>

  <!-- ════════ ADMIN PANEL ════════ -->
  <div v-else class="admin-wrap eoc-dark" data-theme="eoc-dark">

    <!-- Top toolbar (with always-visible Dual Auto-Trigger Controls) -->
    <header class="admin-header">
      <div class="header-brand">
        <span class="header-crest">報</span>
        <span class="header-title">Report Safe</span>
        <span class="header-div">/</span>
        <span class="header-sub">Admin Console</span>
      </div>
      <div class="header-engines">
        <div class="sc-binary-wrap" title="HKO weather & quake auto-activation engine">
          <span class="sc-binary-lbl">HKO AUTO</span>
          <button
            type="button"
            class="sc-binary-btn"
            :class="autoTriggerEnabled ? 'sc-binary-on' : 'sc-binary-idle'"
            :disabled="autoTriggerBusy || autoTriggerEnabled"
            @click="requestEngineToggle('hko', true)"
          >
            <Check v-if="autoTriggerEnabled" class="h-2.5 w-2.5" /> ON
          </button>
          <button
            type="button"
            class="sc-binary-btn"
            :class="!autoTriggerEnabled ? 'sc-binary-off' : 'sc-binary-idle'"
            :disabled="autoTriggerBusy || !autoTriggerEnabled"
            @click="requestEngineToggle('hko', false)"
          >
            OFF
          </button>
        </div>
        <div class="sc-binary-wrap" title="Frontline multi-source fusion (999 / CFATS / Social / TSP) Level 3 auto-activation">
          <span class="sc-binary-lbl">FRONTLINE AUTO</span>
          <button
            type="button"
            class="sc-binary-btn"
            :class="frontlineAutoTriggerEnabled ? 'sc-binary-on' : 'sc-binary-idle'"
            :disabled="frontlineAutoTriggerBusy || frontlineAutoTriggerEnabled"
            @click="requestEngineToggle('frontline', true)"
          >
            <Check v-if="frontlineAutoTriggerEnabled" class="h-2.5 w-2.5" /> ON
          </button>
          <button
            type="button"
            class="sc-binary-btn"
            :class="!frontlineAutoTriggerEnabled ? 'sc-binary-off' : 'sc-binary-idle'"
            :disabled="frontlineAutoTriggerBusy || !frontlineAutoTriggerEnabled"
            @click="requestEngineToggle('frontline', false)"
          >
            OFF
          </button>
        </div>
      </div>
      <div class="header-right">
        <span class="header-user">{{ adminUser?.name || adminUser?.phone }}</span>
        <button class="logout-btn" @click="logout">Sign out</button>
      </div>
    </header>

    <div class="admin-body">
      <!-- Sidebar -->
      <nav class="admin-sidebar">
        <button
          v-for="tab in TABS" :key="tab.id"
          class="nav-item"
          :class="{ active: activeTab === tab.id }"
          @click="switchTab(tab.id)"
        >
          <span class="nav-code">{{ tab.code }}</span>
          <span class="nav-label">{{ tab.label }}</span>
        </button>
      </nav>

      <!-- Main content -->
      <main class="admin-main">

        <!-- Error banner -->
        <div v-if="error" class="err-banner">
          <AlertTriangle class="h-4 w-4 shrink-0" />
          <span>{{ error }}</span>
          <button @click="error = null" class="err-close" aria-label="Dismiss"><X class="h-3.5 w-3.5" /></button>
        </div>

        <!-- ── OVERVIEW ── -->
        <section v-if="activeTab === 'overview'">
          <div class="tbl-toolbar">
            <h2 class="section-heading">System & Database Overview</h2>
            <button class="btn btn-sm inline-flex items-center gap-1" @click="loadTab('overview')">
              <RefreshCw class="h-3 w-3" /> Refresh
            </button>
          </div>
          <div v-if="!stats && !loading" class="empty-msg">
            <button class="btn btn-primary" @click="loadTab('overview')">Load stats</button>
          </div>
          <div v-if="loading" class="loading-msg">Loading…</div>
          <template v-if="stats">
            <div class="stats-grid">
              <div class="stat-box">
                <div class="stat-num">{{ stats.users?.total ?? 0 }}</div>
                <div class="stat-lbl">Total Users</div>
                <div class="stat-sub">
                  {{ stats.users?.citizen }} citizen ·
                  {{ stats.users?.government }} gov ·
                  {{ stats.users?.super_admin }} admin
                </div>
              </div>
              <div class="stat-box">
                <div class="stat-num">{{ stats.reports?.total ?? 0 }}</div>
                <div class="stat-lbl">Reports</div>
                <div class="stat-sub">
                  {{ stats.reports?.safe }} safe ·
                  {{ stats.reports?.injured }} injured ·
                  <span :class="{ 'txt-crit': (stats.reports?.need_help ?? 0) > 0 }">{{ stats.reports?.need_help }} need help</span>
                </div>
              </div>
              <div class="stat-box">
                <div class="stat-num" :class="{ 'txt-crit': (stats.disasters?.active ?? 0) > 0 }">{{ stats.disasters?.total ?? 0 }}</div>
                <div class="stat-lbl">Disasters</div>
                <div class="stat-sub">{{ stats.disasters?.active }} currently active</div>
              </div>
              <div class="stat-box">
                <div class="stat-num">{{ stats.links?.total ?? 0 }}</div>
                <div class="stat-lbl">Account Links</div>
                <div class="stat-sub">
                  {{ stats.links?.confirmed }} confirmed ·
                  {{ stats.links?.pending }} pending
                </div>
              </div>
              <div class="stat-box">
                <div class="stat-num">{{ stats.devices?.total ?? 0 }}</div>
                <div class="stat-lbl">Registered Devices</div>
                <div class="stat-sub">push-enabled mobile devices</div>
              </div>
              <div class="stat-box">
                <div class="stat-num">{{ stats.audits?.total ?? 0 }}</div>
                <div class="stat-lbl">Audit Events</div>
                <div class="stat-sub">all admin actions logged</div>
              </div>
            </div>

            <!-- Engines, Infrastructure & PDPO Retention Summary -->
            <div class="ov-sub-heading">SYSTEM ENGINES, INFRASTRUCTURE & PDPO RETENTION</div>
            <div class="stats-grid">
              <div class="stat-box">
                <div class="stat-num" :class="{ 'txt-crit': (stats.engines?.pending_candidates ?? 0) > 0 }">
                  {{ stats.engines?.pending_candidates ?? 0 }}
                </div>
                <div class="stat-lbl">Auto-Trigger Engines</div>
                <div class="stat-sub mono-sub">
                  HKO: {{ autoTriggerEnabled ? 'ON' : 'OFF' }} · FRONTLINE: {{ frontlineAutoTriggerEnabled ? 'ON' : 'OFF' }} · {{ stats.engines?.recent_signals ?? 0 }} signals
                </div>
              </div>
              <div class="stat-box">
                <div class="stat-num" :class="{ 'txt-crit': (stats.infrastructure?.active_danger_grids ?? 0) > 0 }">
                  {{ stats.infrastructure?.active_danger_grids ?? 0 }}
                </div>
                <div class="stat-lbl">Active 250m Danger Grids</div>
                <div class="stat-sub">
                  {{ stats.infrastructure?.incidents_active ?? 0 }} active CFR incidents
                </div>
              </div>
              <div class="stat-box">
                <div class="stat-num">{{ stats.infrastructure?.shelters ?? 0 }} / {{ stats.infrastructure?.aed_locations ?? 0 }}</div>
                <div class="stat-lbl">Shelters / AED Facilities</div>
                <div class="stat-sub">
                  TSP Towers: {{ stats.infrastructure?.tsp_towers_total ?? 0 }}
                  (<span :class="{ 'txt-crit': (stats.infrastructure?.tsp_towers_down ?? 0) > 0 }">{{ stats.infrastructure?.tsp_towers_down ?? 0 }} down</span>)
                </div>
              </div>
              <div class="stat-box">
                <div class="stat-num">{{ stats.retention?.retention_days > 0 ? `${stats.retention.retention_days}d` : 'OFF' }}</div>
                <div class="stat-lbl">PDPO Retention Sweep</div>
                <div class="stat-sub">
                  Snapshots: {{ stats.retention?.snapshot_retention_hours ?? 168 }}h · Signals TTL: {{ stats.retention?.signal_ttl_min ?? 60 }}m
                </div>
              </div>
            </div>
          </template>
        </section>

        <!-- ── USERS ── -->
        <section v-if="activeTab === 'users'">
          <div class="tbl-toolbar">
            <h2 class="section-heading">Users</h2>
            <div class="toolbar-right">
              <form @submit.prevent="doSearch" class="search-form">
                <input v-model="searchQ" class="search-input" placeholder="Search name / phone…" />
                <button class="btn btn-sm inline-flex items-center gap-1" type="submit"><Search class="h-3 w-3" /> Search</button>
              </form>
              <button class="btn btn-primary btn-sm inline-flex items-center gap-1" @click="openCreate('users')"><Plus class="h-3 w-3" /> New User</button>
            </div>
          </div>
          <div class="filter-bar">
            <select v-model="filters.users.role" class="filter-select" @change="applyFilters('users')">
              <option value="">Role · all</option>
              <option value="citizen">Citizen</option>
              <option value="volunteer">Volunteer</option>
              <option value="government">Government</option>
              <option value="super_admin">Super Admin</option>
            </select>
            <select v-model="filters.users.user_type" class="filter-select" @change="applyFilters('users')">
              <option value="">Type · all</option>
              <option value="mobile">Mobile</option>
              <option value="web">Web</option>
            </select>
            <select v-model="filters.users.consent" class="filter-select" @change="applyFilters('users')">
              <option value="">Consent · any</option>
              <option value="true">Consent given</option>
              <option value="false">No consent</option>
            </select>
            <select v-model="filters.users.has_email" class="filter-select" @change="applyFilters('users')">
              <option value="">Email · any</option>
              <option value="true">Has email</option>
              <option value="false">No email</option>
            </select>
            <button v-if="hasFilters('users')" class="filter-clear inline-flex items-center gap-1" @click="clearFilters('users')"><X class="h-3 w-3" /> Clear</button>
          </div>
          <div v-if="loading" class="loading-msg">Loading…</div>
          <div v-else-if="!currentRows.length" class="empty-msg">No users found.</div>
          <div v-else class="tbl-wrap">
            <table class="data-tbl">
              <thead>
                <tr>
                  <th>ID</th><th>Phone</th><th>Name</th><th>Email</th>
                  <th>HKID</th><th>Role</th><th>Type</th><th>Consent</th>
                  <th>Created</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="u in currentRows" :key="u.id">
                  <td class="mono" :title="u.id">{{ shortId(u.id) }}</td>
                  <td>{{ u.phone }}</td>
                  <td>{{ u.name || '—' }}</td>
                  <td>{{ u.email || '—' }}</td>
                  <td class="mono">{{ u.personal_id || '—' }}</td>
                  <td><span class="role-badge" :class="'role-' + u.role">{{ u.role }}</span></td>
                  <td>{{ u.user_type }}</td>
                  <td class="mono">{{ u.privacy_consent ? '[YES]' : '[NO]' }}</td>
                  <td class="small-date">{{ fmt(u.created_at) }}</td>
                  <td class="actions">
                    <button class="btn btn-xs btn-edit inline-flex items-center gap-1" @click="openEdit('users', u)"><Edit3 class="h-3 w-3" /> Edit</button>
                    <button class="btn btn-xs btn-del inline-flex items-center gap-1" @click="confirmDelete('users', u)"><Trash2 class="h-3 w-3" /> Del</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- ── REPORTS ── -->
        <section v-if="activeTab === 'reports'">
          <div class="tbl-toolbar">
            <h2 class="section-heading">Status Reports</h2>
            <div class="toolbar-right">
              <form @submit.prevent="doSearch" class="search-form">
                <input v-model="searchQ" class="search-input" placeholder="Search name / phone…" />
                <button class="btn btn-sm inline-flex items-center gap-1" type="submit"><Search class="h-3 w-3" /> Search</button>
              </form>
              <button class="btn btn-primary btn-sm inline-flex items-center gap-1" @click="openCreate('reports')"><Plus class="h-3 w-3" /> New Report</button>
            </div>
          </div>
          <div class="filter-bar">
            <select v-model="filters.reports.status" class="filter-select" @change="applyFilters('reports')">
              <option value="">Status · all</option>
              <option v-for="s in REPORT_STATUSES" :key="s" :value="s">{{ s.replace(/_/g, ' ') }}</option>
            </select>
            <select v-model="filters.reports.reported_by" class="filter-select" @change="applyFilters('reports')">
              <option value="">Source · all</option>
              <option value="self">Self-reported</option>
              <option value="family">By family</option>
            </select>
            <select v-model="filters.reports.user_type" class="filter-select" @change="applyFilters('reports')">
              <option value="">Origin · all</option>
              <option value="mobile">Mobile</option>
              <option value="web">Web</option>
            </select>
            <select v-model="filters.reports.disaster_id" class="filter-select" @change="applyFilters('reports')">
              <option value="">Disaster · all</option>
              <option value="__any__">In any disaster zone</option>
              <option value="__none__">No disaster zone</option>
              <option v-for="d in disasterOptions" :key="d.id" :value="d.id">
                {{ d.type }} — {{ shortId(d.id) }}
              </option>
            </select>
            <button v-if="hasFilters('reports')" class="filter-clear inline-flex items-center gap-1" @click="clearFilters('reports')"><X class="h-3 w-3" /> Clear</button>
          </div>
          <div v-if="loading" class="loading-msg">Loading…</div>
          <div v-else-if="!currentRows.length" class="empty-msg">No reports found.</div>
          <div v-else class="tbl-wrap">
            <table class="data-tbl">
              <thead>
                <tr>
                  <th>ID</th><th>Name</th><th>Status</th>
                  <th>Lat</th><th>Lng</th><th>Phone</th><th>HKID</th>
                  <th>Medical Notes</th><th>Linked User</th>
                  <th>Relays</th><th>Updated</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in currentRows" :key="r.id">
                  <td class="mono" :title="r.id">{{ shortId(r.id) }}</td>
                  <td>
                    {{ r.user_name || r.name }}
                    <span v-if="r.user_name && r.name && r.user_name !== r.name" class="dim" style="font-size:11px;"> (rpt: {{ r.name }})</span>
                  </td>
                  <td><span class="status-badge" :class="'st-' + r.status">{{ r.status }}</span></td>
                  <td class="mono">{{ Number(r.lat).toFixed(4) }}</td>
                  <td class="mono">{{ Number(r.lng).toFixed(4) }}</td>
                  <td>{{ r.phone || '—' }}</td>
                  <td class="mono">{{ r.personal_id || '—' }}</td>
                  <td class="notes-cell">{{ r.medical_notes || '—' }}</td>
                  <td>{{ r.user_name || '—' }}<br v-if="r.user_name" /><span class="dim">{{ r.user_phone || '' }}</span></td>
                  <td>{{ r.relay_count }}</td>
                  <td class="small-date">{{ fmt(r.updated_at) }}</td>
                  <td class="actions">
                    <button class="btn btn-xs btn-edit inline-flex items-center gap-1" @click="openEdit('reports', r)"><Edit3 class="h-3 w-3" /> Edit</button>
                    <button class="btn btn-xs btn-del inline-flex items-center gap-1" @click="confirmDelete('reports', r)"><Trash2 class="h-3 w-3" /> Del</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- ── DISASTERS ── -->
        <section v-if="activeTab === 'disasters'">
          <div class="tbl-toolbar">
            <h2 class="section-heading">Disasters</h2>
            <div class="toolbar-right">
              <div class="sc-binary-wrap" title="Toggle automatic disaster activation from live HKO extreme-weather/quake feeds">
                <span class="sc-binary-lbl">HKO AUTO-TRIGGER</span>
                <button
                  type="button"
                  class="sc-binary-btn"
                  :class="autoTriggerEnabled ? 'sc-binary-on' : 'sc-binary-idle'"
                  :disabled="autoTriggerBusy || autoTriggerEnabled"
                  @click="requestEngineToggle('hko', true)"
                >
                  <Check v-if="autoTriggerEnabled" class="h-2.5 w-2.5" /> ON
                </button>
                <button
                  type="button"
                  class="sc-binary-btn"
                  :class="!autoTriggerEnabled ? 'sc-binary-off' : 'sc-binary-idle'"
                  :disabled="autoTriggerBusy || !autoTriggerEnabled"
                  @click="requestEngineToggle('hko', false)"
                >
                  OFF
                </button>
              </div>
              <button class="btn btn-primary btn-sm inline-flex items-center gap-1" @click="openCreate('disasters')"><Plus class="h-3 w-3" /> New Disaster</button>
            </div>
          </div>
          <div class="filter-bar">
            <select v-model="filters.disasters.active" class="filter-select" @change="applyFilters('disasters')">
              <option value="">Status · all</option>
              <option value="true">Active</option>
              <option value="false">Ended</option>
            </select>
            <select v-model="filters.disasters.type" class="filter-select" @change="applyFilters('disasters')">
              <option value="">Type · all</option>
              <option v-for="t in DISASTER_TYPES" :key="t" :value="t">{{ t }}</option>
            </select>
            <button v-if="hasFilters('disasters')" class="filter-clear inline-flex items-center gap-1" @click="clearFilters('disasters')"><X class="h-3 w-3" /> Clear</button>
          </div>
          <div v-if="loading" class="loading-msg">Loading…</div>
          <div v-else-if="!currentRows.length" class="empty-msg">No disasters found.</div>
          <div v-else class="tbl-wrap">
            <table class="data-tbl">
              <thead>
                <tr>
                  <th>ID</th><th>Type</th><th>Severity</th><th>Magnitude</th>
                  <th>Lat</th><th>Lng</th><th>Radius km</th>
                  <th>Description</th><th>Active</th><th>Started</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="d in currentRows" :key="d.id">
                  <td class="mono" :title="d.id">{{ shortId(d.id) }}</td>
                  <td>{{ d.type }}</td>
                  <td>{{ d.severity ?? '—' }}</td>
                  <td>{{ d.magnitude ?? '—' }}</td>
                  <td class="mono">{{ Number(d.lat).toFixed(4) }}</td>
                  <td class="mono">{{ Number(d.lng).toFixed(4) }}</td>
                  <td>{{ d.radius_km }}</td>
                  <td class="notes-cell">{{ d.description || '—' }}</td>
                  <td>
                    <span :class="d.active ? 'pill-green' : 'pill-grey'">
                      {{ d.active ? 'Active' : 'Ended' }}
                    </span>
                  </td>
                  <td class="small-date">{{ fmt(d.started_at) }}</td>
                  <td class="actions">
                    <button class="btn btn-xs btn-edit inline-flex items-center gap-1" @click="openEdit('disasters', d)"><Edit3 class="h-3 w-3" /> Edit</button>
                    <button class="btn btn-xs btn-del inline-flex items-center gap-1" @click="confirmDelete('disasters', d)"><Trash2 class="h-3 w-3" /> Del</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- ── FRONTLINE SIGNALS & AUTO-TRIGGER ── -->
        <section v-if="activeTab === 'frontline'">
          <div class="tbl-toolbar">
            <h2 class="section-heading">Frontline Fusion & Auto-Trigger</h2>
            <div class="toolbar-right">
              <div class="sc-binary-wrap" title="When OFF, Level 3 auto-activation degrades to Level 2 PENDING_CONFIRM for commander approval">
                <span class="sc-binary-lbl">LEVEL 3 AUTO-ACTIVATE</span>
                <button
                  type="button"
                  class="sc-binary-btn"
                  :class="frontlineAutoTriggerEnabled ? 'sc-binary-on' : 'sc-binary-idle'"
                  :disabled="frontlineAutoTriggerBusy || frontlineAutoTriggerEnabled"
                  @click="requestEngineToggle('frontline', true)"
                >
                  <Check v-if="frontlineAutoTriggerEnabled" class="h-2.5 w-2.5" /> ON
                </button>
                <button
                  type="button"
                  class="sc-binary-btn"
                  :class="!frontlineAutoTriggerEnabled ? 'sc-binary-off' : 'sc-binary-idle'"
                  :disabled="frontlineAutoTriggerBusy || !frontlineAutoTriggerEnabled"
                  @click="requestEngineToggle('frontline', false)"
                >
                  OFF
                </button>
              </div>
              <button class="btn btn-sm inline-flex items-center gap-1" @click="loadTab('frontline')">
                <RefreshCw class="h-3 w-3" /> Refresh
              </button>
            </div>
          </div>

          <div class="rule-strip">
            <span><strong>TIER 1 OFFICIAL:</strong> 999_call, cfats_fire</span>
            <span><strong>TIER 2 INFRA:</strong> tsp_anomaly, traffic_ais</span>
            <span><strong>TIER 3 CROWD:</strong> social_sensor, bystander_app (max WATCH)</span>
            <span><strong>ESCALATION:</strong> L1 WATCH → L2 PENDING_CONFIRM → L3 AUTO ({{ frontlineAutoTriggerEnabled ? 'ACTIVE' : 'SUPPRESSED → L2' }})</span>
          </div>

          <div class="ov-sub-heading">TRIGGER CANDIDATES ({{ frontlineData.candidates.length }})</div>
          <div v-if="loading" class="loading-msg">Loading…</div>
          <div v-else-if="!frontlineData.candidates.length" class="empty-msg">No trigger candidates recorded.</div>
          <div v-else class="tbl-wrap" style="margin-bottom: 14px;">
            <table class="data-tbl">
              <thead>
                <tr>
                  <th>ID</th><th>Status</th><th>Type</th><th>Signals</th><th>Sources</th>
                  <th>Coords</th><th>Reasons</th><th>Updated</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="c in frontlineData.candidates" :key="c.id">
                  <td class="mono" :title="c.id">{{ shortId(c.id) }}</td>
                  <td>
                    <span class="status-badge" :class="c.status === 'PENDING_CONFIRM' || c.status === 'AUTO_ACTIVATED' ? 'st-need_help' : 'st-deceased'">
                      {{ c.status }}
                    </span>
                  </td>
                  <td>{{ c.suggested_type || 'emergency' }}</td>
                  <td class="mono">{{ c.signal_count ?? 0 }}</td>
                  <td class="mono">{{ (c.distinct_sources || []).join(', ') || '—' }}</td>
                  <td class="mono">{{ c.lat != null ? `${Number(c.lat).toFixed(4)}, ${Number(c.lng).toFixed(4)}` : '—' }}</td>
                  <td class="notes-cell dim">{{ (c.reason_codes || []).join(', ') || '—' }}</td>
                  <td class="small-date">{{ fmt(c.updated_at) }}</td>
                  <td class="actions">
                    <template v-if="c.status === 'PENDING_CONFIRM'">
                      <button class="btn btn-xs btn-primary" :disabled="candidateBusy === c.id" @click="handleConfirmCandidate(c)">Confirm</button>
                      <button class="btn btn-xs btn-del" :disabled="candidateBusy === c.id" @click="handleDismissCandidate(c)">Dismiss</button>
                    </template>
                    <span v-else class="dim">—</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="ov-sub-heading">RECENT FRONTLINE SIGNALS ({{ frontlineData.signals.length }})</div>
          <div v-if="!loading && !frontlineData.signals.length" class="empty-msg">No active frontline signals in window.</div>
          <div v-else-if="!loading" class="tbl-wrap">
            <table class="data-tbl">
              <thead>
                <tr>
                  <th>Observed</th><th>Source</th><th>Tier</th><th>Coords</th>
                  <th>Tags</th><th>Summary</th><th>Attached</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="s in frontlineData.signals" :key="s.id">
                  <td class="small-date">{{ fmt(s.observed_at) }}</td>
                  <td class="mono">{{ s.source_type }}</td>
                  <td><span class="status-badge" :class="s.trust_tier === 'TIER_1_OFFICIAL' ? 'st-need_help' : 'st-deceased'">{{ s.trust_tier }}</span></td>
                  <td class="mono">{{ s.lat != null ? `${Number(s.lat).toFixed(4)}, ${Number(s.lng).toFixed(4)}` : '—' }}</td>
                  <td class="mono">{{ (s.life_threat_tags || []).join(', ') || '—' }}</td>
                  <td class="notes-cell">{{ s.summary || '—' }}</td>
                  <td class="mono dim">{{ s.attached_disaster_id ? `D:${shortId(s.attached_disaster_id)}` : s.attached_candidate_id ? `C:${shortId(s.attached_candidate_id)}` : '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- ── INCIDENTS (CFR) ── -->
        <section v-if="activeTab === 'incidents'">
          <div class="tbl-toolbar">
            <h2 class="section-heading">CFR Incidents</h2>
            <button class="btn btn-sm inline-flex items-center gap-1" @click="loadTab('incidents')">
              <RefreshCw class="h-3 w-3" /> Refresh
            </button>
          </div>
          <div class="filter-bar">
            <select v-model="filters.incidents.status" class="filter-select" @change="applyFilters('incidents')">
              <option value="">Status · all</option>
              <option value="active">Active</option>
              <option value="resolved">Resolved</option>
            </select>
            <button v-if="hasFilters('incidents')" class="filter-clear inline-flex items-center gap-1" @click="clearFilters('incidents')"><X class="h-3 w-3" /> Clear</button>
          </div>
          <div v-if="loading" class="loading-msg">Loading…</div>
          <div v-else-if="!currentRows.length" class="empty-msg">No CFR incidents found.</div>
          <div v-else class="tbl-wrap">
            <table class="data-tbl">
              <thead>
                <tr>
                  <th>ID</th><th>Type</th><th>Access</th><th>Coords</th>
                  <th>Status</th><th>Responders</th><th>Created</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="inc in currentRows" :key="inc.id">
                  <td class="mono" :title="inc.id">{{ shortId(inc.id) }}</td>
                  <td>{{ inc.type }}</td>
                  <td class="mono">{{ inc.is_public ? '[PUBLIC]' : '[RESIDENTIAL]' }}</td>
                  <td class="mono">{{ inc.lat != null ? `${Number(inc.lat).toFixed(4)}, ${Number(inc.lng).toFixed(4)}` : '—' }}</td>
                  <td>
                    <span class="status-badge" :class="inc.status === 'active' ? 'st-need_help' : 'st-deceased'">
                      {{ inc.status }}
                    </span>
                  </td>
                  <td class="mono">
                    {{ inc.responder_counts?.total ?? 0 }} total · {{ inc.responder_counts?.enroute ?? 0 }} enroute · {{ inc.responder_counts?.onscene ?? 0 }} onscene
                  </td>
                  <td class="small-date">{{ fmt(inc.created_at) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- ── TSP TOWERS & INFERRED STATES ── -->
        <section v-if="activeTab === 'tsp'">
          <div class="tbl-toolbar">
            <h2 class="section-heading">TSP Towers & Inferred States</h2>
            <button class="btn btn-sm inline-flex items-center gap-1" @click="loadTab('tsp')">
              <RefreshCw class="h-3 w-3" /> Refresh
            </button>
          </div>
          <div v-if="loading" class="loading-msg">Loading…</div>
          <template v-else>
            <div class="ov-sub-heading">TELECOM TOWERS ({{ tspData.towers.length }})</div>
            <div v-if="!tspData.towers.length" class="empty-msg">No TSP towers registered.</div>
            <div v-else class="tbl-wrap" style="margin-bottom: 14px;">
              <table class="data-tbl">
                <thead>
                  <tr><th>Tower ID</th><th>Name / District</th><th>Status</th><th>Coords</th><th>Updated</th></tr>
                </thead>
                <tbody>
                  <tr v-for="tw in tspData.towers" :key="tw.id || tw.tower_id">
                    <td class="mono">{{ tw.tower_id || shortId(tw.id) }}</td>
                    <td>{{ tw.name || tw.district || '—' }}</td>
                    <td>
                      <span class="status-badge" :class="['offline', 'down', 'degraded'].includes(String(tw.status || '').toLowerCase()) ? 'st-need_help' : 'st-safe'">
                        {{ tw.status || 'online' }}
                      </span>
                    </td>
                    <td class="mono">{{ tw.lat != null ? `${Number(tw.lat).toFixed(4)}, ${Number(tw.lng).toFixed(4)}` : '—' }}</td>
                    <td class="small-date">{{ fmt(tw.updated_at) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div class="ov-sub-heading">INFERRED MISSING / RISK STATES ({{ tspData.inferred.length }})</div>
            <div v-if="!tspData.inferred.length" class="empty-msg">No TSP inferred states recorded.</div>
            <div v-else class="tbl-wrap">
              <table class="data-tbl">
                <thead>
                  <tr><th>Subscriber</th><th>Risk Score</th><th>Confidence</th><th>Inferred Status</th><th>Tower</th><th>Updated</th></tr>
                </thead>
                <tbody>
                  <tr v-for="st in tspData.inferred" :key="st.id || st.subscriber_token">
                    <td class="mono">{{ shortId(st.subscriber_token || st.id) }}</td>
                    <td class="mono" :class="{ 'txt-crit': Number(st.risk_score || 0) >= 60 }">{{ st.risk_score ?? '—' }}</td>
                    <td class="mono">{{ st.confidence ?? '—' }}</td>
                    <td>
                      <span class="status-badge" :class="Number(st.risk_score || 0) >= 60 ? 'st-need_help' : 'st-deceased'">
                        {{ st.status || st.inferred_status || 'monitored' }}
                      </span>
                    </td>
                    <td class="mono">{{ st.last_tower_id || '—' }}</td>
                    <td class="small-date">{{ fmt(st.updated_at) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
        </section>

        <!-- ── LINKS ── -->
        <section v-if="activeTab === 'links'">
          <div class="tbl-toolbar">
            <h2 class="section-heading">Account Links</h2>
            <div class="toolbar-right">
              <form @submit.prevent="doSearch" class="search-form">
                <input v-model="searchQ" class="search-input" placeholder="Search name / phone…" />
                <button class="btn btn-sm inline-flex items-center gap-1" type="submit"><Search class="h-3 w-3" /> Search</button>
              </form>
            </div>
          </div>
          <div class="filter-bar">
            <select v-model="filters.links.status" class="filter-select" @change="applyFilters('links')">
              <option value="">Status · all</option>
              <option value="confirmed">Confirmed</option>
              <option value="pending">Pending</option>
              <option value="blocked">Blocked</option>
            </select>
            <button v-if="hasFilters('links')" class="filter-clear inline-flex items-center gap-1" @click="clearFilters('links')"><X class="h-3 w-3" /> Clear</button>
          </div>
          <div v-if="loading" class="loading-msg">Loading…</div>
          <div v-else-if="!currentRows.length" class="empty-msg">No links found.</div>
          <div v-else class="tbl-wrap">
            <table class="data-tbl">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>User A</th><th>Phone A</th>
                  <th>User B</th><th>Phone B</th>
                  <th>Status</th><th>Confirmed</th><th>Created</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="l in currentRows" :key="l.id">
                  <td class="mono" :title="l.id">{{ shortId(l.id) }}</td>
                  <td>{{ l.user_a_name || '—' }}</td>
                  <td>{{ l.user_a_phone }}</td>
                  <td>{{ l.user_b_name || '—' }}</td>
                  <td>{{ l.user_b_phone }}</td>
                  <td>
                    <select class="inline-select" :value="l.status" @change="setLinkStatus(l, $event.target.value)">
                      <option value="pending">pending</option>
                      <option value="confirmed">confirmed</option>
                      <option value="blocked">blocked</option>
                    </select>
                  </td>
                  <td class="small-date">{{ fmt(l.confirmed_at) }}</td>
                  <td class="small-date">{{ fmt(l.created_at) }}</td>
                  <td class="actions">
                    <button class="btn btn-xs btn-del inline-flex items-center gap-1" @click="confirmDelete('links', l)"><Trash2 class="h-3 w-3" /> Del</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- ── DEVICES ── -->
        <section v-if="activeTab === 'devices'">
          <div class="tbl-toolbar">
            <h2 class="section-heading">Device Push Tokens</h2>
          </div>
          <div class="filter-bar">
            <select v-model="filters.devices.platform" class="filter-select" @change="applyFilters('devices')">
              <option value="">Platform · all</option>
              <option value="ios">iOS</option>
              <option value="android">Android</option>
            </select>
            <select v-model="filters.devices.located" class="filter-select" @change="applyFilters('devices')">
              <option value="">Location · any</option>
              <option value="true">Has GPS (push-targetable)</option>
              <option value="false">No GPS</option>
            </select>
            <select v-model="filters.devices.linked" class="filter-select" @change="applyFilters('devices')">
              <option value="">Account · any</option>
              <option value="true">Linked to user</option>
              <option value="false">Unlinked</option>
            </select>
            <button v-if="hasFilters('devices')" class="filter-clear inline-flex items-center gap-1" @click="clearFilters('devices')"><X class="h-3 w-3" /> Clear</button>
          </div>
          <div v-if="loading" class="loading-msg">Loading…</div>
          <div v-else-if="!currentRows.length" class="empty-msg">No devices found.</div>
          <div v-else class="tbl-wrap">
            <table class="data-tbl">
              <thead>
                <tr>
                  <th>ID</th><th>User</th><th>Phone</th>
                  <th>Platform</th><th>Token (prefix)</th>
                  <th>Lat</th><th>Lng</th><th>Updated</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="d in currentRows" :key="d.id">
                  <td class="mono" :title="d.id">{{ shortId(d.id) }}</td>
                  <td>{{ d.user_name || '—' }}</td>
                  <td>{{ d.user_phone || '—' }}</td>
                  <td>{{ d.platform }}</td>
                  <td class="mono dim">{{ d.token?.slice(0, 20) }}…</td>
                  <td>{{ d.lat != null ? Number(d.lat).toFixed(4) : '—' }}</td>
                  <td>{{ d.lng != null ? Number(d.lng).toFixed(4) : '—' }}</td>
                  <td class="small-date">{{ fmt(d.updated_at) }}</td>
                  <td class="actions">
                    <button class="btn btn-xs btn-del inline-flex items-center gap-1" @click="confirmDelete('devices', d)"><Trash2 class="h-3 w-3" /> Del</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- ── AUDIT LOG ── -->
        <section v-if="activeTab === 'audit'">
          <div class="tbl-toolbar">
            <h2 class="section-heading">Audit Log</h2>
            <button class="btn btn-sm inline-flex items-center gap-1" @click="loadTab('audit', '', 0)"><RefreshCw class="h-3 w-3" /> Refresh</button>
          </div>
          <div class="filter-bar">
            <select v-model="filters.audit.action" class="filter-select" @change="applyFilters('audit')">
              <option value="">Action · all</option>
              <option value="create">Create</option>
              <option value="update">Update</option>
              <option value="delete">Delete</option>
              <option value="login">Login</option>
            </select>
            <select v-model="filters.audit.entity" class="filter-select" @change="applyFilters('audit')">
              <option value="">Entity · all</option>
              <option value="users">Users</option>
              <option value="reports">Reports</option>
              <option value="disasters">Disasters</option>
              <option value="account_links">Account links</option>
              <option value="device_push_tokens">Devices</option>
            </select>
            <button v-if="hasFilters('audit')" class="filter-clear inline-flex items-center gap-1" @click="clearFilters('audit')"><X class="h-3 w-3" /> Clear</button>
          </div>
          <div v-if="loading" class="loading-msg">Loading…</div>
          <div v-else-if="!currentRows.length" class="empty-msg">No audit events yet.</div>
          <div v-else class="tbl-wrap">
            <table class="data-tbl">
              <thead>
                <tr><th>Time</th><th>Action</th><th>Entity</th><th>Entity ID</th><th>Actor</th><th>Details</th></tr>
              </thead>
              <tbody>
                <tr v-for="a in currentRows" :key="a.id">
                  <td class="small-date">{{ fmt(a.created_at) }}</td>
                  <td><span class="action-badge" :class="'act-' + a.action">{{ a.action }}</span></td>
                  <td>{{ a.entity }}</td>
                  <td class="mono dim" :title="a.entity_id">{{ shortId(a.entity_id) }}</td>
                  <td>{{ a.actor }}</td>
                  <td class="notes-cell dim">{{ a.details || '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- Pagination -->
        <div v-if="canPage && !loading" class="pagination">
          <span class="page-info">
            {{ offset + 1 }}–{{ Math.min(offset + PAGE, total) }} of {{ total }}
          </span>
          <button class="btn btn-sm inline-flex items-center gap-1" :disabled="offset <= 0" @click="prevPage"><ChevronLeft class="h-3 w-3" /> Prev</button>
          <button class="btn btn-sm inline-flex items-center gap-1" :disabled="offset + PAGE >= total" @click="nextPage">Next <ChevronRight class="h-3 w-3" /></button>
        </div>

      </main>
    </div>

    <!-- ════ CREATE / EDIT MODAL ════ -->
    <div v-if="showForm" class="modal-overlay eoc-dark" @click.self="closeForm">
      <div class="modal-card">
        <div class="modal-header">
          <h3>{{ formMode === 'create' ? 'New' : 'Edit' }} {{ activeTab.replace(/s$/, '') }}</h3>
          <button class="modal-close" aria-label="Close" @click="closeForm"><X class="h-4 w-4" /></button>
        </div>
        <form @submit.prevent="submitForm" class="modal-form">
          <template v-for="field in FORM_FIELDS[activeTab] || []" :key="field.key">
            <label class="field-label">
              {{ field.label }}
              <span v-if="field.required" class="req">*</span>
              <span v-if="field.note" class="field-note"> — {{ field.note }}</span>
            </label>
            <textarea v-if="field.type === 'textarea'" v-model="formData[field.key]"
                      class="login-input" rows="3" :placeholder="field.label" />
            <select v-else-if="field.type === 'select'" v-model="formData[field.key]"
                    class="login-input">
              <option value="">— select —</option>
              <option v-for="opt in field.options" :key="opt" :value="opt">{{ opt }}</option>
            </select>
            <label v-else-if="field.type === 'checkbox'" class="checkbox-row">
              <input type="checkbox" v-model="formData[field.key]" />
              {{ field.label }}
            </label>
            <input v-else v-model="formData[field.key]" class="login-input"
                   :type="field.type || 'text'" :placeholder="field.label"
                   :required="field.required && formMode === 'create'" />
          </template>
          <div v-if="formError" class="login-error">{{ formError }}</div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" @click="closeForm">Cancel</button>
            <button type="submit" class="btn btn-primary" :disabled="formBusy">
              {{ formBusy ? 'Saving…' : (formMode === 'create' ? 'Create' : 'Save changes') }}
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- ════ DELETE CONFIRM ════ -->
    <div v-if="deleteTarget" class="modal-overlay eoc-dark" @click.self="deleteTarget = null">
      <div class="modal-card modal-sm">
        <div class="modal-header">
          <h3>Confirm deletion</h3>
          <button class="modal-close" aria-label="Close" @click="deleteTarget = null"><X class="h-4 w-4" /></button>
        </div>
        <p class="confirm-msg">
          Permanently delete this
          <strong>{{ deleteTarget.tab.replace(/s$/, '') }}</strong>?
          This cannot be undone.
        </p>
        <div class="modal-actions">
          <button class="btn btn-ghost" @click="deleteTarget = null">Cancel</button>
          <button class="btn btn-danger" :disabled="deleteBusy" @click="doDelete">
            {{ deleteBusy ? 'Deleting…' : 'Delete' }}
          </button>
        </div>
      </div>
    </div>

    <!-- ════ AUTO-TRIGGER ENGINE CONFIRM MODAL ════ -->
    <div v-if="pendingEngineToggle" class="modal-overlay eoc-dark" @click.self="pendingEngineToggle = null">
      <div class="modal-card modal-sm">
        <div class="modal-header">
          <h3>Confirm Engine Change</h3>
          <button class="modal-close" aria-label="Close" @click="pendingEngineToggle = null"><X class="h-4 w-4" /></button>
        </div>
        <p class="confirm-msg">
          <template v-if="pendingEngineToggle.engine === 'hko'">
            Set <strong>HKO AUTO-TRIGGER</strong> to <strong>{{ pendingEngineToggle.nextEnabled ? 'ON' : 'OFF' }}</strong>?
            {{ pendingEngineToggle.nextEnabled ? 'Severe HKO weather/quake advisories will automatically activate disaster mode.' : 'HKO feeds will no longer auto-activate disasters.' }}
          </template>
          <template v-else>
            Set <strong>FRONTLINE AUTO-TRIGGER (Level 3)</strong> to <strong>{{ pendingEngineToggle.nextEnabled ? 'ON' : 'OFF' }}</strong>?
            {{ pendingEngineToggle.nextEnabled
              ? 'High-confidence Tier 1 bursts (999 + CFATS) will automatically activate disaster mode.'
              : 'Signals will still ingest and generate Level 2 PENDING_CONFIRM candidates for commander review; only Level 3 automatic activation is suppressed.' }}
          </template>
        </p>
        <div class="modal-actions">
          <button class="btn btn-ghost" :disabled="autoTriggerBusy || frontlineAutoTriggerBusy" @click="pendingEngineToggle = null">Cancel</button>
          <button class="btn btn-primary" :disabled="autoTriggerBusy || frontlineAutoTriggerBusy" @click="confirmEngineToggle">
            {{ (autoTriggerBusy || frontlineAutoTriggerBusy) ? 'Updating…' : 'Confirm & Audit' }}
          </button>
        </div>
      </div>
    </div>

  </div>
</template>

<style scoped>
/* ── Style C: Industrial Terminal Pure Charcoal Dark Backend (|B - R| = 0) ── */
.admin-wrap {
  display:flex; flex-direction:column; height:100vh;
  background:#0d0d0d; color:#ebebeb;
  font-family:'Inter','PingFang HK','Noto Sans TC',-apple-system,system-ui,sans-serif;
  font-variant-numeric:tabular-nums; font-size:13px;
}
.admin-body { display:flex; flex:1; overflow:hidden; }

/* ── Top toolbar ─────────────────────────────────────────────── */
.admin-header { display:flex; align-items:center; justify-content:space-between;
  padding:0 18px; height:46px; background:#141414; color:#ebebeb; border-bottom:1px solid #2b2b2b; flex-shrink:0; }
.header-brand { display:flex; align-items:center; gap:9px; }
.header-crest { display:flex; align-items:center; justify-content:center; width:26px; height:26px;
  background:#1c1c1c; border:1px solid #404040; color:#e5e5e5; font-size:14px; font-weight:800; border-radius:2px; }
.header-title { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:13px; font-weight:700; letter-spacing:.04em; color:#ebebeb; text-transform:uppercase; }
.header-div   { color:#404040; font-weight:300; }
.header-sub   { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11.5px; color:#8f8f8f; font-weight:600; }
.header-right { display:flex; align-items:center; gap:10px; }
.header-engines { display:flex; align-items:center; gap:10px; }
.header-user  { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11.5px; color:#a3a3a3; }
.logout-btn   { padding:5px 11px; background:#1c1c1c; border:1px solid #2b2b2b;
  color:#e5e5e5; border-radius:2px; cursor:pointer; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11px; font-weight:700; }
.logout-btn:hover { background:#262626; border-color:#525252; color:#ffffff; }

/* ── Sidebar ─────────────────────────────────────────────────── */
.admin-sidebar { width:204px; background:#141414; border-right:1px solid #2b2b2b; display:flex; flex-direction:column;
  padding:10px 8px; gap:2px; flex-shrink:0; overflow-y:auto; }
.nav-item { display:flex; align-items:center; gap:10px; padding:7px 10px;
  background:transparent; border:1px solid transparent; border-left:2px solid transparent; color:#8f8f8f; cursor:pointer;
  text-align:left; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11.5px; font-weight:600; border-radius:1px;
  transition:background .1s, color .1s; width:100%; }
.nav-item:hover  { background:#1c1c1c; color:#ebebeb; }
.nav-item.active { background:#1c1c1c; border-color:#2b2b2b; border-left-color:#e5e5e5; color:#ebebeb; }
.nav-code { display:inline-flex; align-items:center; justify-content:center; width:22px; height:18px; background:#0d0d0d; border:1px solid #2b2b2b; border-radius:1px; font-size:9.5px; font-weight:800; color:#8f8f8f; }
.nav-item.active .nav-code { background:#e5e5e5; border-color:#e5e5e5; color:#0d0d0d; }
.nav-label { flex:1; }
.sc-binary-wrap { display:inline-flex; align-items:center; gap:0; border:1px solid #2b2b2b; background:#141414; border-radius:2px; overflow:hidden; }
.sc-binary-lbl { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:9.5px; font-weight:700; color:#8f8f8f; padding:0 8px; letter-spacing:.04em; }
.sc-binary-btn { display:inline-flex; align-items:center; gap:3px; padding:5px 8px; border:none; border-left:1px solid #2b2b2b; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10px; font-weight:800; cursor:pointer; }
.sc-binary-on { background:#e5e5e5; color:#0d0d0d; }
.sc-binary-off { background:#262626; color:#ebebeb; }
.sc-binary-idle { background:#141414; color:#6e6e6e; }
.ov-sub-heading { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10.5px; font-weight:700; letter-spacing:.06em; color:#8f8f8f; margin:16px 0 8px; }
.rule-strip { display:flex; flex-wrap:wrap; gap:8px 16px; padding:8px 12px; background:#141414; border:1px solid #2b2b2b; border-left:3px solid #ef4444; border-radius:1px; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10.5px; color:#a3a3a3; margin-bottom:12px; }
.rule-strip strong { color:#ebebeb; }
.txt-crit { color:#ef4444 !important; font-weight:800; }
.mono-sub { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10.5px; }

/* ── Main workspace ──────────────────────────────────────────── */
.admin-main { flex:1; min-width:0; overflow:auto; padding:16px 20px; background:#0d0d0d; }

/* ── Section heading ─────────────────────────────────────────── */
.section-heading { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:15px; font-weight:700; letter-spacing:.03em; text-transform:uppercase; color:#ebebeb; margin:0; }

/* ── Toolbar ─────────────────────────────────────────────────── */
.tbl-toolbar  { display:flex; align-items:center; justify-content:space-between; margin-bottom:10px; gap:10px; }
.toolbar-right { display:flex; align-items:center; gap:8px; }
.search-form  { display:flex; gap:5px; }
.search-input { padding:5px 9px; border:1px solid #2b2b2b; border-radius:2px;
  font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11.5px; width:220px; background:#141414; color:#ebebeb; }
.search-input:focus { outline:none; border-color:#737373; }

/* ── Data container (ultra-dense 28-30px industrial grid table) ── */
.tbl-wrap { max-width:100%; overflow-x:auto; overflow-y:auto; border:1px solid #2b2b2b; background:#141414; border-radius:2px; }
.data-tbl { width:100%; table-layout:auto; border-collapse:collapse; font-size:11.5px; font-variant-numeric:tabular-nums; color:#e5e5e5; }
.data-tbl th { background:#181818; color:#8f8f8f; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-weight:700; font-size:10px;
  text-transform:uppercase; letter-spacing:.05em; padding:7px 8px;
  border-bottom:1px solid #2b2b2b; border-right:1px solid #222222; text-align:left; white-space:nowrap; }
.data-tbl td { padding:5px 8px; height:29px; border-bottom:1px solid #222222; border-right:1px solid #1e1e1e; vertical-align:middle; word-break:break-word; }
.data-tbl tr:last-child td { border-bottom:none; }
.data-tbl tr:hover td { background:#1c1c1c; }
.mono       { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11px; color:#d4d4d4; max-width:120px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dim        { color:#6e6e6e; }
.small-date { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10.5px; color:#8f8f8f; white-space:nowrap; }
.notes-cell { max-width:140px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.actions    { white-space:nowrap; }

/* ── Status & Role indicators (aligned 1:1 with /gov: boxless single-red + grayscale) ── */
.role-badge    { padding:0; border:none; background:transparent; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10px; font-weight:700;
  text-transform:uppercase; letter-spacing:.04em; color:#d4d4d4; }

.status-badge { padding:0; border:none; background:transparent; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:.04em; color:#a3a3a3; }
.st-safe, .st-rescued, .st-deceased { color:#a3a3a3; }
.st-missing, .st-verified_missing, .st-need_help, .st-injured, .st-potentially_missing, .st-awaiting_response { color:#ef4444; }

.pill-green { padding:0; border:none; background:transparent; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10px; font-weight:800; text-transform:uppercase; color:#ef4444; }
.pill-grey  { padding:0; border:none; background:transparent; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10px; font-weight:700; text-transform:uppercase; color:#737373; }

.action-badge { padding:0; border:none; background:transparent; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10px; font-weight:700; text-transform:uppercase; color:#d4d4d4; }

/* ── Buttons (sharp 2px monochrome CTA) ──────────────────────── */
.btn { padding:5px 11px; border-radius:2px; cursor:pointer;
  font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11px; font-weight:700; transition:background .1s, border-color .1s;
  background:#1c1c1c; color:#e5e5e5; border:1px solid #333333; }
.btn:hover:not(:disabled) { background:#262626; border-color:#525252; color:#ffffff; }
.btn:disabled { opacity:.45; cursor:not-allowed; }
.btn-primary  { background:#e5e5e5; color:#0d0d0d; border-color:#e5e5e5; font-weight:800; }
.btn-primary:hover:not(:disabled) { background:#ffffff; color:#0d0d0d; }
.btn-ghost    { background:transparent; color:#b5b5b5; border-color:#333333; }
.btn-ghost:hover:not(:disabled)  { background:#1c1c1c; color:#ebebeb; }
.btn-danger   { background:#b91c1c; color:#ffffff; border-color:#b91c1c; }
.btn-danger:hover:not(:disabled) { background:#991b1b; }
.btn-sm       { padding:5px 10px; font-size:11px; }
.btn-xs       { padding:2px 7px; font-size:10px; }
.btn-edit     { background:#1c1c1c; color:#ebebeb; border-color:#404040; }
.btn-edit:hover:not(:disabled) { background:#2b2b2b; }
.btn-del      { background:#241414; color:#f87171; border-color:#522020; }
.btn-del:hover:not(:disabled)  { background:#381a1a; color:#fecaca; }

/* ── Filter bar ──────────────────────────────────────────────── */
.filter-bar { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:10px; }
.filter-select { padding:4px 8px; border:1px solid #2b2b2b; border-radius:2px;
  font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11px; line-height:1.3; background:#141414; color:#e5e5e5; cursor:pointer;
  max-width:190px; }
.filter-select:hover  { border-color:#525252; }
.filter-select:focus  { outline:none; border-color:#8f8f8f; }
.filter-clear { margin-left:auto; padding:4px 9px; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11px; font-weight:700;
  background:transparent; border:1px solid #2b2b2b; color:#e5e5e5; cursor:pointer; border-radius:2px; }
.filter-clear:hover { background:#1c1c1c; }

.inline-select { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11px; padding:3px 6px; border:1px solid #2b2b2b;
  border-radius:2px; background:#141414; color:#e5e5e5; }

/* ── Stats grid ──────────────────────────────────────────────── */
.stats-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(200px,1fr)); gap:10px; margin-top:12px; }
.stat-box   { background:#141414; border:1px solid #2b2b2b; border-radius:2px; padding:14px; }
.stat-num   { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:26px; font-weight:800; color:#ebebeb; line-height:1; }
.stat-lbl   { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11px; font-weight:700; text-transform:uppercase; color:#8f8f8f; margin-top:6px; }
.stat-sub   { font-size:11px; color:#6e6e6e; margin-top:4px; }

/* ── Pagination ──────────────────────────────────────────────── */
.pagination { display:flex; align-items:center; gap:8px; margin-top:10px; padding:0 2px; }
.page-info  { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:11px; color:#8f8f8f; margin-right:auto; }

/* ── Error / loading ─────────────────────────────────────────── */
.err-banner { display:flex; align-items:center; gap:10px; padding:8px 12px;
  background:#241414; border:1px solid #5c2020; border-radius:2px; color:#fca5a5;
  font-weight:600; margin-bottom:10px; }
.err-close  { margin-left:auto; background:none; border:none; cursor:pointer;
  color:#fca5a5; font-size:15px; }
.loading-msg { color:#8f8f8f; padding:16px 0; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:12px; }
.empty-msg   { color:#8f8f8f; padding:16px 0; display:flex; gap:10px; align-items:center; font-size:12px; }

/* ── Login (pure charcoal, zero gradient) ────────────────────── */
.login-wrap { min-height:100vh; display:flex; align-items:center; justify-content:center;
  background:#0d0d0d; }
.login-card { width:380px; background:#141414; border:1px solid #2b2b2b; border-radius:2px; padding:34px 30px;
  border-top:2px solid #e5e5e5; color:#ebebeb; }
.login-logo { text-align:center; margin-bottom:24px; }
.crest      { display:inline-flex; align-items:center; justify-content:center; width:46px; height:46px;
  background:#1c1c1c; border:1px solid #404040; color:#ebebeb; font-size:24px; font-weight:800; border-radius:2px; margin-bottom:12px; }
.login-logo h1 { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:18px; font-weight:800; color:#ebebeb; margin:0; letter-spacing:.04em; text-transform:uppercase; }
.login-sub  { font-size:12px; color:#8f8f8f; margin:4px 0 0; }
.classification { margin-top:12px; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10px; font-weight:700; letter-spacing:1px;
  color:#f87171; padding:5px 0; border-top:1px solid #2b2b2b; border-bottom:1px solid #2b2b2b; }
.login-form    { display:flex; flex-direction:column; }
.field-label   { font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:10.5px; font-weight:700; color:#a3a3a3; margin-bottom:4px;
  text-transform:uppercase; letter-spacing:.04em; }
.field-note    { font-size:10.5px; text-transform:none; color:#737373; font-weight:400; }
.login-input   { padding:8px 10px; border:1px solid #2b2b2b; border-radius:2px;
  font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:12.5px; color:#ebebeb; background:#0d0d0d; width:100%;
  box-sizing:border-box; }
.login-input:focus { outline:none; border-color:#737373; }
.login-error { margin:10px 0 0; padding:7px 10px; background:#241414; border:1px solid #5c2020;
  border-radius:2px; font-size:12px; color:#fca5a5; font-weight:600; }
.login-btn   { margin-top:16px; padding:10px; background:#e5e5e5; color:#0d0d0d;
  border:none; border-radius:2px; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:12.5px; font-weight:800; text-transform:uppercase;
  cursor:pointer; }
.login-btn:hover:not(:disabled) { background:#ffffff; }
.login-btn:disabled { opacity:.5; cursor:not-allowed; }
.login-note  { text-align:center; font-size:11px; color:#6e6e6e; margin-top:16px; }

/* ── Modal (solid dark overlay, flat surface) ────────────────── */
.modal-overlay { position:fixed; inset:0; background:rgba(0,0,0,.78);
  display:flex; align-items:center; justify-content:center; z-index:1000; }
.modal-card  { background:#141414; border:1px solid #363636; color:#ebebeb; border-radius:2px; width:480px; max-width:96vw;
  max-height:90vh; overflow-y:auto; }
.modal-sm    { width:380px; }
.modal-header{ display:flex; align-items:center; justify-content:space-between;
  padding:14px 18px 10px; border-bottom:1px solid #2b2b2b; }
.modal-header h3 { margin:0; font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace; font-size:13.5px; font-weight:800; text-transform:uppercase; color:#ebebeb; }
.modal-close { background:none; border:none; font-size:16px; cursor:pointer; color:#8f8f8f; }
.modal-close:hover { color:#ebebeb; }
.modal-form  { display:flex; flex-direction:column; gap:8px; padding:14px 18px; }
.modal-actions { display:flex; gap:8px; justify-content:flex-end; margin-top:10px;
  padding-top:12px; border-top:1px solid #2b2b2b; }
.req         { color:#f87171; }
.checkbox-row { display:flex; align-items:center; gap:8px; font-size:12.5px; color:#d4d4d4;
  font-weight:600; cursor:pointer; }
.confirm-msg { padding:14px 18px; color:#d4d4d4; line-height:1.5; margin:0; }
</style>
