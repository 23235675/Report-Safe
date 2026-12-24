<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { io } from 'socket.io-client';

const props = defineProps({
  users:     { type: Array, default: () => [] },
  disasters: { type: Array, default: () => [] },
  incidents: { type: Array, default: () => [] },
});

const emit = defineEmits(['synced', 'log']);

const GPS_PRESETS = [
  { id: 'hsbc',     label: 'HSBC Main Building (Central)', lat: 22.2800, lng: 114.1594 },
  { id: 'shingmun', label: 'Shing Mun Tunnels (Inside)',   lat: 22.3788, lng: 114.1587 },
  { id: 'aberdeen', label: 'Aberdeen / Ap Lei Chau',       lat: 22.2442, lng: 114.1552 },
  { id: 'repulse',  label: 'Repulse Bay',                  lat: 22.2363, lng: 114.1973 },
  { id: 'stanley',  label: 'Stanley',                      lat: 22.2192, lng: 114.2121 },
  { id: 'mongkok',  label: 'Safe Zone (Mong Kok)',         lat: 22.3193, lng: 114.1694 },
];

const selectedUserId = ref('');
const selectedGpsId  = ref('hsbc');
const offlineMode    = ref(false);
const activeTab      = ref('home');

const sessionUser = ref(null);
const accessToken = ref('');
const authBusy    = ref(false);

const phoneSocket     = ref(null);
const socketConnected = ref(false);
const liveAlerts      = ref([]);
const lovedOneAlert   = ref(null);
const cfrModal        = ref(null);
const toast           = ref('');

// Report tab state
const reportMode  = ref('self');
const reportName  = ref('');
const reportPhone = ref('');
const reportFloor = ref('');
const reportNotes = ref('');
const reportStat  = ref('need_help');
const reportBusy  = ref(false);
const meshQueue   = ref([]);

// Quick-reply SMS modal
const smsPreviewOpen = ref(false);
const smsToken       = ref('');
const smsBusy        = ref(false);

// Family tab state
const familyQuery   = ref('');
const familyResults = ref([]);
const familyLinks   = ref([]);
const familyBusy    = ref(false);

// Shelters tab state
const shelters  = ref([]);
const aeds      = ref([]);
const placeBusy = ref(false);

// Account CFR state
const cfrOptIn  = ref(false);
const cfrSkills = ref(['cpr', 'aed']);
const cfrRadius = ref(1.5);
const cfrBusy   = ref(false);

const currentGps = computed(() => GPS_PRESETS.find((g) => g.id === selectedGpsId.value) || GPS_PRESETS[0]);

function haversineKm(aLat, aLng, bLat, bLng) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const nearbyDisasters = computed(() =>
  props.disasters.filter((d) =>
    d.active !== false &&
    typeof d.lat === 'number' &&
    typeof d.lng === 'number' &&
    haversineKm(currentGps.value.lat, currentGps.value.lng, d.lat, d.lng) <= (d.radius_km || 1)
  )
);

const availableStatuses = computed(() => {
  const base = [
    { key: 'safe',              label: 'Safe',              color: '#16a34a' },
    { key: 'injured',           label: 'Injured',           color: '#ea580c' },
    { key: 'need_help',         label: 'Need Help',         color: '#dc2626' },
    { key: 'awaiting_response', label: 'Awaiting Response', color: '#d97706' },
  ];
  return reportMode.value === 'proxy' ? base.filter((s) => s.key !== 'safe') : base;
});

watch(reportMode, (mode) => {
  if (mode === 'proxy' && reportStat.value === 'safe') {
    reportStat.value = 'need_help';
  }
});

function showToast(msg) {
  toast.value = msg;
  setTimeout(() => { if (toast.value === msg) toast.value = ''; }, 3200);
}

function registerPhoneSocket() {
  if (!phoneSocket.value || !socketConnected.value || offlineMode.value) return;
  phoneSocket.value.emit('register', {
    lat: currentGps.value.lat,
    lng: currentGps.value.lng,
    userType: 'mobile',
    userId: sessionUser.value?.id || null,
  });
}

async function mintPhoneSession(userId) {
  if (!userId) return;
  authBusy.value = true;
  try {
    const res = await fetch('/api/admin/demo/phone-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId }),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) {
      showToast(json.error || 'Could not start phone session');
      return;
    }
    sessionUser.value = json.data.user;
    accessToken.value = json.data.accessToken;
    cfrOptIn.value = !!json.data.user.responder_opt_in;
    cfrSkills.value = Array.isArray(json.data.user.responder_skills) && json.data.user.responder_skills.length
      ? [...json.data.user.responder_skills]
      : ['cpr', 'aed'];
    cfrRadius.value = Number(json.data.user.responder_max_radius_km) || 1.5;
    smsToken.value = json.data.user.id || 'demo-sms-token';
    registerPhoneSocket();
    emit('log', `Virtual Phone signed in as: ${json.data.user.name || json.data.user.phone}`);
    if (activeTab.value === 'family') loadFamilyLinks();
  } catch (err) {
    showToast(`Error: ${err.message}`);
  } finally {
    authBusy.value = false;
  }
}

watch(() => props.users, (list) => {
  if (!selectedUserId.value && list.length > 0) {
    selectedUserId.value = list[0].id;
    mintPhoneSession(list[0].id);
  }
}, { immediate: true });

watch(selectedUserId, (id) => {
  if (id && id !== sessionUser.value?.id) mintPhoneSession(id);
});

watch(selectedGpsId, () => {
  registerPhoneSocket();
  if (activeTab.value === 'shelters') loadNearbyPlaces();
  emit('log', `Virtual Phone moved to: ${currentGps.value.label}`);
});

watch(offlineMode, (off) => {
  if (off) {
    phoneSocket.value?.disconnect();
    socketConnected.value = false;
    emit('log', 'Virtual Phone switched to Offline / Mesh Mode');
  } else {
    phoneSocket.value?.connect();
    emit('log', 'Virtual Phone reconnected to 5G Live');
  }
});

watch(activeTab, (tab) => {
  if (tab === 'shelters') loadNearbyPlaces();
  if (tab === 'family') loadFamilyLinks();
});

async function submitPhoneReport(quickStatus = null) {
  if (!sessionUser.value || !accessToken.value) {
    showToast('Select a citizen account first');
    return;
  }
  const status = quickStatus || reportStat.value;
  const isProxy = !quickStatus && reportMode.value === 'proxy';
  const targetName = isProxy ? reportName.value.trim() : (sessionUser.value.name || 'Mobile Citizen');
  if (!targetName) {
    showToast('Enter the family member name');
    return;
  }

  if (offlineMode.value) {
    const packet = {
      reportId: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      status,
      lat: currentGps.value.lat,
      lng: currentGps.value.lng,
      floor: reportFloor.value.trim() || null,
      notes: reportNotes.value.trim() || `Offline packet (${currentGps.value.label})`,
      name: targetName,
    };
    meshQueue.value = [packet, ...meshQueue.value];
    showToast(`Saved to Offline Outbox (${meshQueue.value.length})`);
    emit('log', `Offline packet queued: ${targetName} [${status}]`);
    return;
  }

  reportBusy.value = true;
  try {
    const body = {
      id: crypto.randomUUID(),
      name: targetName,
      status,
      lat: isProxy ? null : currentGps.value.lat,
      lng: isProxy ? null : currentGps.value.lng,
      phone: isProxy ? (reportPhone.value.trim() || null) : (sessionUser.value.phone || null),
      floor: reportFloor.value.trim() || undefined,
      medical_notes: reportNotes.value.trim() || (quickStatus ? `Virtual Phone check-in (${currentGps.value.label})` : null),
      reported_by: isProxy ? 'family' : 'self',
      reporter_name: isProxy ? (sessionUser.value.name || 'Family Proxy') : null,
      user_type: isProxy ? 'web' : 'mobile',
      disaster_id: nearbyDisasters.value[0]?.id || null,
    };
    const res = await fetch('/api/reports', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken.value}`,
      },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) {
      showToast(json.error || `Submit failed (${res.status})`);
      return;
    }
    reportNotes.value = '';
    showToast(`Synced to server (${status})`);
    emit('log', `Virtual Phone submitted real API report: ${targetName} -> ${status} (${currentGps.value.label})`);
    emit('synced');
  } catch (err) {
    showToast(`Network error: ${err.message}`);
  } finally {
    reportBusy.value = false;
  }
}

async function flushMeshRelay() {
  if (meshQueue.value.length === 0) return;
  reportBusy.value = true;
  try {
    const relayPayload = {
      relayId: crypto.randomUUID(),
      reports: meshQueue.value.map((p) => ({
        originalPayload: {
          reportId: p.reportId,
          timestamp: p.timestamp,
          status: p.status,
          lat: p.lat,
          lng: p.lng,
        },
        signature: 'valid_sig',
      })),
    };
    const res = await fetch('/api/reports/batch-relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(relayPayload),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) {
      showToast(json.error || 'Mesh relay failed');
      return;
    }
    const processed = json.data?.processed ?? 0;
    meshQueue.value = [];
    showToast(`Relayed ${processed} offline packet(s)`);
    emit('log', `Virtual Phone Mesh Relay uploaded ${processed} packet(s)`);
    emit('synced');
  } catch (err) {
    showToast(`Mesh error: ${err.message}`);
  } finally {
    reportBusy.value = false;
  }
}

async function sendOneTapSms(status) {
  smsBusy.value = true;
  const tok = (smsToken.value || sessionUser.value?.id || 'demo-sms').replace(/[^a-zA-Z0-9_-]/g, '');
  try {
    const res = await fetch(`/api/quick-reply/${encodeURIComponent(tok)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status,
        lat: currentGps.value.lat,
        lng: currentGps.value.lng,
        additional_info: `1-Tap SMS reply (${currentGps.value.label})`,
      }),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) {
      showToast(json.error || 'SMS reply failed');
      return;
    }
    smsPreviewOpen.value = false;
    showToast(`1-Tap SMS sent: ${status}`);
    emit('log', `1-Tap SMS (/r/${tok}) synced: ${status}`);
    emit('synced');
  } catch (err) {
    showToast(`SMS error: ${err.message}`);
  } finally {
    smsBusy.value = false;
  }
}

async function respondToCfr(status) {
  if (!cfrModal.value || !accessToken.value) return;
  try {
    const res = await fetch(`/api/incidents/${cfrModal.value.id}/respond`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken.value}`,
      },
      body: JSON.stringify({
        status,
        lat: currentGps.value.lat,
        lng: currentGps.value.lng,
        eta_seconds: status === 'enroute' ? 180 : 0,
      }),
    });
    if (res.ok) {
      showToast(status === 'enroute' ? 'En Route' : status === 'onscene' ? 'Arrived On Scene' : 'Declined');
      emit('log', `CFR response: ${sessionUser.value?.name} -> ${status}`);
      if (status === 'declined') cfrModal.value = null;
      emit('synced');
    } else {
      const json = await res.json();
      showToast(json.error || 'CFR response failed');
    }
  } catch (err) {
    showToast(`CFR error: ${err.message}`);
  }
}

async function searchFamily() {
  if (!familyQuery.value.trim()) return;
  familyBusy.value = true;
  try {
    const res = await fetch(`/api/reports/search?q=${encodeURIComponent(familyQuery.value.trim())}`);
    const json = await res.json();
    familyResults.value = json.data || [];
  } catch {
    familyResults.value = [];
  } finally {
    familyBusy.value = false;
  }
}

async function loadFamilyLinks() {
  if (!sessionUser.value || !accessToken.value) return;
  try {
    const res = await fetch(`/api/users/${encodeURIComponent(sessionUser.value.id)}/links`, {
      headers: { Authorization: `Bearer ${accessToken.value}` },
    });
    const json = await res.json();
    familyLinks.value = json.data || [];
  } catch {
    familyLinks.value = [];
  }
}

async function loadNearbyPlaces() {
  placeBusy.value = true;
  try {
    const { lat, lng } = currentGps.value;
    const [shRes, aedRes] = await Promise.all([
      fetch(`/api/shelters?lat=${lat}&lng=${lng}&radius=25`),
      fetch(`/api/aed?lat=${lat}&lng=${lng}&radius=10`),
    ]);
    const shJson = await shRes.json();
    const aedJson = await aedRes.json();
    shelters.value = shJson.data || [];
    aeds.value = aedJson.data || [];
  } catch {
    shelters.value = [];
    aeds.value = [];
  } finally {
    placeBusy.value = false;
  }
}

async function saveCfrProfile() {
  if (!sessionUser.value || !accessToken.value) return;
  cfrBusy.value = true;
  try {
    const res = await fetch(`/api/users/${encodeURIComponent(sessionUser.value.id)}/responder`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken.value}`,
      },
      body: JSON.stringify({
        responder_opt_in: cfrOptIn.value,
        responder_skills: cfrOptIn.value ? cfrSkills.value : [],
        responder_max_radius_km: Number(cfrRadius.value) || 1.5,
      }),
    });
    if (res.ok) {
      showToast(cfrOptIn.value ? 'First Responder Alerts ON' : 'First Responder Alerts OFF');
      emit('log', `Updated CFR profile: ${sessionUser.value.name} (${cfrOptIn.value ? 'ON' : 'OFF'})`);
      emit('synced');
    } else {
      const json = await res.json();
      showToast(json.error || 'Update failed');
    }
  } catch (err) {
    showToast(`Error: ${err.message}`);
  } finally {
    cfrBusy.value = false;
  }
}

onMounted(() => {
  const s = io({ autoConnect: true, transports: ['polling', 'websocket'] });
  phoneSocket.value = s;

  s.on('connect', () => {
    socketConnected.value = true;
    registerPhoneSocket();
  });
  s.on('disconnect', () => {
    socketConnected.value = false;
  });
  s.on('disaster_alert', (d) => {
    liveAlerts.value = [{ ts: new Date().toLocaleTimeString(), text: `ALERT: ${d.type.toUpperCase()} — ${d.description || ''}` }, ...liveAlerts.value].slice(0, 5);
    showToast(`Disaster alert: ${d.type}`);
    emit('log', `Virtual Phone received disaster_alert (${d.type})`);
  });
  s.on('disaster_deactivated', ({ id }) => {
    liveAlerts.value = [{ ts: new Date().toLocaleTimeString(), text: `CLEARED: ${id}` }, ...liveAlerts.value].slice(0, 5);
    showToast('Disaster alert cleared');
    emit('log', `Virtual Phone received disaster_deactivated (${id})`);
  });
  s.on('loved_one_alert', (payload) => {
    lovedOneAlert.value = payload;
    showToast(`Family alert: ${payload.affectedName}`);
    emit('log', `Virtual Phone received loved_one_alert (${payload.affectedName})`);
  });
  s.on('incident_alert', (inc) => {
    cfrModal.value = inc;
    showToast('999 CFR Dispatch Received!');
    emit('log', `Virtual Phone received incident_alert (${inc.address || inc.type})`);
  });
  s.on('incident_resolved', ({ id }) => {
    if (cfrModal.value?.id === id) cfrModal.value = null;
    emit('log', `Virtual Phone received incident_resolved (${id})`);
  });
});

onUnmounted(() => {
  phoneSocket.value?.disconnect();
  phoneSocket.value = null;
});
</script>

<template>
  <div class="vp-wrap">
    <div class="vp-controls">
      <div class="vp-ctrl-title">Virtual Citizen Phone (Live API + Socket.IO)</div>
      <div class="vp-ctrl-row">
        <label>Citizen Account</label>
        <select v-model="selectedUserId" :disabled="authBusy">
          <option v-for="u in users" :key="u.id" :value="u.id">
            {{ u.name }} ({{ u.phone || u.role }})
          </option>
        </select>
      </div>
      <div class="vp-ctrl-row">
        <label>Simulated GPS Location</label>
        <select v-model="selectedGpsId">
          <option v-for="g in GPS_PRESETS" :key="g.id" :value="g.id">
            {{ g.label }}
          </option>
        </select>
      </div>
      <label class="vp-offline-toggle">
        <input v-model="offlineMode" type="checkbox" />
        <span>No Internet / Offline Mesh Mode</span>
      </label>
    </div>

    <div class="vp-device">
      <div class="vp-notch"></div>
      <div class="vp-statusbar" :class="{ offline: offlineMode }">
        <span>14:00</span>
        <span class="vp-net-badge">
          {{ offlineMode ? 'NO INTERNET · MESH' : (socketConnected ? '5G · LIVE' : 'CONNECTING…') }}
        </span>
      </div>

      <div class="vp-screen">
        <div v-if="toast" class="vp-toast">{{ toast }}</div>

        <div v-if="cfrModal" class="vp-cfr-alert">
          <div class="vp-cfr-head">999 CFR Emergency Dispatch</div>
          <div class="vp-cfr-body">
            <strong>{{ cfrModal.type }}</strong>
            <div>{{ cfrModal.address }}</div>
            <div class="vp-cfr-note">{{ cfrModal.notes }}</div>
          </div>
          <div class="vp-cfr-actions">
            <button class="vp-btn-primary" @click="respondToCfr('enroute')">En Route</button>
            <button class="vp-btn-safe" @click="respondToCfr('onscene')">Arrived</button>
            <button class="vp-btn-muted" @click="respondToCfr('declined')">Dismiss</button>
          </div>
        </div>

        <div v-if="lovedOneAlert" class="vp-loved-banner">
          <span>Family member <strong>{{ lovedOneAlert.affectedName }}</strong> is inside a disaster zone</span>
          <button @click="lovedOneAlert = null">✕</button>
        </div>

        <!-- TAB 1: HOME -->
        <div v-if="activeTab === 'home'" class="vp-page">
          <div class="vp-app-header">
            <span class="vp-brand-dot">報</span>
            <div>
              <div class="vp-app-name">Report Safe</div>
              <div class="vp-app-sub">{{ currentGps.label }}</div>
            </div>
          </div>

          <div v-if="nearbyDisasters.length > 0" class="vp-disaster-card">
            <div class="vp-dc-title">Disaster Mode Active (Inside Alert Zone)</div>
            <div v-for="d in nearbyDisasters" :key="d.id" class="vp-dc-item">
              <span class="vp-dc-type">{{ (d.type || '').toUpperCase() }}</span>
              <span class="vp-dc-desc">{{ d.description }}</span>
            </div>
          </div>
          <div v-else class="vp-safe-card">
            Current location is outside active alert zones
          </div>

          <div class="vp-quick-grid">
            <button class="vp-qbtn safe" :disabled="reportBusy" @click="submitPhoneReport('safe')">I'm Safe</button>
            <button class="vp-qbtn help" :disabled="reportBusy" @click="submitPhoneReport('need_help')">Need Help</button>
            <button class="vp-qbtn inj" :disabled="reportBusy" @click="submitPhoneReport('injured')">Injured</button>
          </div>

          <button class="vp-sms-btn" @click="smsPreviewOpen = !smsPreviewOpen">
            Simulate 1-Tap SMS Reply Link
          </button>

          <div v-if="smsPreviewOpen" class="vp-sms-box">
            <div class="vp-sms-title">SMS link: /r/{{ smsToken || 'demo' }}</div>
            <div class="vp-sms-actions">
              <button class="vp-btn-safe" :disabled="smsBusy" @click="sendOneTapSms('SAFE')">Reply Safe</button>
              <button class="vp-btn-danger" :disabled="smsBusy" @click="sendOneTapSms('DISTRESS')">Reply SOS</button>
            </div>
          </div>

          <div v-if="meshQueue.length > 0" class="vp-mesh-card">
            <div>Offline Mesh Queue: <strong>{{ meshQueue.length }}</strong> packet(s) waiting</div>
            <button class="vp-btn-primary" :disabled="reportBusy" @click="flushMeshRelay">
              Upload via Bluetooth Mesh Relay
            </button>
          </div>

          <div v-if="liveAlerts.length > 0" class="vp-feed">
            <div class="vp-feed-title">Live Push Log</div>
            <div v-for="(al, i) in liveAlerts" :key="i" class="vp-feed-item">
              <small>{{ al.ts }}</small> {{ al.text }}
            </div>
          </div>
        </div>

        <!-- TAB 2: FAMILY -->
        <div v-else-if="activeTab === 'family'" class="vp-page">
          <div class="vp-page-title">Family Search</div>
          <form class="vp-search-row" @submit.prevent="searchFamily">
            <input v-model="familyQuery" placeholder="Search name or phone…" />
            <button type="submit" :disabled="familyBusy">Search</button>
          </form>
          <div v-if="familyResults.length > 0" class="vp-list">
            <div v-for="r in familyResults" :key="r.user_id || r.id" class="vp-list-item">
              <div class="vp-li-top">
                <strong>{{ r.name }}</strong>
                <span class="vp-pill">{{ r.status || 'No report' }}</span>
              </div>
              <div class="vp-li-sub">
                {{ r.phone_masked || '' }}
                <span v-if="r.fuzzy_lat != null"> · 500m privacy circle</span>
              </div>
            </div>
          </div>
          <div class="vp-section-sub">Linked Family ({{ familyLinks.length }})</div>
          <div v-if="familyLinks.length === 0" class="vp-empty">No linked family members yet</div>
          <div v-for="lk in familyLinks" :key="lk.id" class="vp-list-item">
            <div class="vp-li-top">
              <strong>{{ lk.partner_name || lk.partner_phone || 'Link' }}</strong>
              <span class="vp-pill">{{ lk.status }}</span>
            </div>
          </div>
        </div>

        <!-- TAB 3: REPORT -->
        <div v-else-if="activeTab === 'report'" class="vp-page">
          <div class="vp-page-title">Submit Status Report</div>
          <div class="vp-seg">
            <button :class="{ active: reportMode === 'self' }" @click="reportMode = 'self'">Self Report</button>
            <button :class="{ active: reportMode === 'proxy' }" @click="reportMode = 'proxy'">Family Proxy</button>
          </div>

          <template v-if="reportMode === 'proxy'">
            <input v-model="reportName" class="vp-input" placeholder="Relative's full name (required)" />
            <input v-model="reportPhone" class="vp-input" placeholder="Relative's phone (optional)" />
          </template>

          <div class="vp-status-list">
            <button
              v-for="s in availableStatuses"
              :key="s.key"
              class="vp-status-opt"
              :class="{ selected: reportStat === s.key }"
              :style="reportStat === s.key ? { borderColor: s.color, backgroundColor: s.color + '18', color: s.color } : {}"
              @click="reportStat = s.key"
            >
              {{ s.label }}
            </button>
          </div>

          <input v-model="reportFloor" class="vp-input" placeholder="Floor (e.g. 24/F, G/F)" />
          <textarea v-model="reportNotes" class="vp-input" rows="2" placeholder="Medical notes / situation"></textarea>

          <button class="vp-btn-primary full" :disabled="reportBusy" @click="submitPhoneReport(null)">
            {{ offlineMode ? 'Save to Offline Mesh Queue' : 'Submit Report (Sync Live)' }}
          </button>

          <button v-if="meshQueue.length > 0" class="vp-btn-warn full" :disabled="reportBusy" @click="flushMeshRelay">
            Relay {{ meshQueue.length }} Queued Packet(s)
          </button>
        </div>

        <!-- TAB 4: SHELTERS -->
        <div v-else-if="activeTab === 'shelters'" class="vp-page">
          <div class="vp-page-title">Nearby Shelters &amp; AEDs</div>
          <div v-if="placeBusy" class="vp-empty">Loading nearby places…</div>
          <template v-else>
            <div class="vp-section-sub">Shelters ({{ shelters.length }})</div>
            <div v-for="s in shelters" :key="s.id" class="vp-list-item">
              <div class="vp-li-top">
                <strong>{{ s.name }}</strong>
                <span class="vp-pill">{{ s.distance_km != null ? s.distance_km.toFixed(1) + ' km' : '' }}</span>
              </div>
              <div class="vp-li-sub">{{ s.address }} · Cap {{ s.capacity || '—' }}</div>
            </div>
            <div class="vp-section-sub">AED Locations ({{ aeds.length }})</div>
            <div v-for="a in aeds" :key="a.id" class="vp-list-item">
              <div class="vp-li-top">
                <strong>{{ a.name }}</strong>
                <span class="vp-pill">{{ a.distance_km != null ? a.distance_km.toFixed(2) + ' km' : '' }}</span>
              </div>
              <div class="vp-li-sub">{{ a.floor || '' }} · {{ a.available_hours || '' }}</div>
            </div>
          </template>
        </div>

        <!-- TAB 5: ACCOUNT -->
        <div v-else class="vp-page">
          <div class="vp-page-title">Account &amp; First Responder (CFR)</div>
          <div v-if="sessionUser" class="vp-profile-card">
            <div><strong>{{ sessionUser.name }}</strong></div>
            <div class="vp-li-sub">{{ sessionUser.phone }} · {{ sessionUser.role }}</div>
            <div class="vp-li-sub">Socket: {{ socketConnected && !offlineMode ? 'Online' : 'Offline' }}</div>
          </div>
          <div class="vp-cfr-settings">
            <label class="vp-offline-toggle">
              <input v-model="cfrOptIn" type="checkbox" />
              <span>Opt in to 999 Community First Responder alerts</span>
            </label>
            <div v-if="cfrOptIn" class="vp-ctrl-row">
              <label>Response Radius (km)</label>
              <input v-model.number="cfrRadius" type="number" step="0.5" min="0.5" max="5" class="vp-input" />
            </div>
            <button class="vp-btn-primary full" :disabled="cfrBusy" @click="saveCfrProfile">
              Save Responder Profile
            </button>
          </div>
        </div>
      </div>

      <nav class="vp-tabbar">
        <button :class="{ active: activeTab === 'home' }" @click="activeTab = 'home'">🏠<span>Home</span></button>
        <button :class="{ active: activeTab === 'family' }" @click="activeTab = 'family'">👨‍👩‍👧<span>Family</span></button>
        <button :class="{ active: activeTab === 'report' }" @click="activeTab = 'report'">🆘<span>Report</span></button>
        <button :class="{ active: activeTab === 'shelters' }" @click="activeTab = 'shelters'">🏥<span>Shelters</span></button>
        <button :class="{ active: activeTab === 'account' }" @click="activeTab = 'account'">👤<span>Account</span></button>
      </nav>
    </div>
  </div>
</template>

<style scoped>
.vp-wrap { width: 355px; flex-shrink: 0; display: flex; flex-direction: column; gap: 10px; }
.vp-controls { background: #0f172a; color: #e2e8f0; border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 7px; font-size: 11.5px; }
.vp-ctrl-title { font-weight: 700; font-size: 12.5px; color: #34d399; }
.vp-ctrl-row { display: flex; flex-direction: column; gap: 3px; }
.vp-ctrl-row select { width: 100%; padding: 5px 8px; border-radius: 6px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; font-size: 11.5px; }
.vp-offline-toggle { display: flex; align-items: center; gap: 7px; cursor: pointer; font-size: 11.5px; }
.vp-device { width: 355px; height: 680px; background: #111827; border-radius: 34px; padding: 10px; box-shadow: 0 18px 44px rgba(0, 0, 0, 0.3); display: flex; flex-direction: column; overflow: hidden; border: 3px solid #374151; }
.vp-notch { width: 100px; height: 16px; background: #000; border-radius: 12px; margin: 0 auto 6px; flex-shrink: 0; }
.vp-statusbar { background: #1B4D3E; color: #fff; display: flex; justify-content: space-between; align-items: center; padding: 6px 14px; font-size: 11px; font-weight: 700; border-radius: 18px 18px 0 0; flex-shrink: 0; }
.vp-statusbar.offline { background: #92400e; }
.vp-screen { flex: 1; background: #F7F9F8; overflow-y: auto; padding: 12px; position: relative; display: flex; flex-direction: column; gap: 10px; }
.vp-toast { position: sticky; top: 0; z-index: 20; background: #111827; color: #fff; font-size: 11.5px; padding: 7px 10px; border-radius: 8px; text-align: center; }
.vp-cfr-alert { background: #fef2f2; border: 2px solid #dc2626; border-radius: 10px; padding: 10px; font-size: 11.5px; }
.vp-cfr-head { font-weight: 800; color: #991b1b; margin-bottom: 4px; }
.vp-cfr-note { color: #7f1d1d; margin-top: 2px; }
.vp-cfr-actions { display: flex; gap: 6px; margin-top: 8px; }
.vp-loved-banner { background: #fff7ed; border: 1px solid #fb923c; color: #9a3412; border-radius: 8px; padding: 8px 10px; display: flex; justify-content: space-between; align-items: center; font-size: 11.5px; }
.vp-loved-banner button { background: none; border: none; cursor: pointer; font-weight: 700; }
.vp-page { display: flex; flex-direction: column; gap: 9px; }
.vp-app-header { display: flex; align-items: center; gap: 10px; }
.vp-brand-dot { width: 32px; height: 32px; border-radius: 9px; background: #1B4D3E; color: #fff; font-weight: 800; display: flex; align-items: center; justify-content: center; font-size: 16px; }
.vp-app-name { font-weight: 800; font-size: 14.5px; color: #111827; }
.vp-app-sub { font-size: 11px; color: #6b7280; }
.vp-disaster-card { background: #fef2f2; border: 1.5px solid #dc2626; border-radius: 10px; padding: 9px; font-size: 11.5px; display: flex; flex-direction: column; gap: 5px; }
.vp-dc-title { font-weight: 800; color: #991b1b; }
.vp-dc-item { display: flex; flex-direction: column; gap: 2px; border-top: 1px solid #fecaca; padding-top: 4px; }
.vp-dc-type { font-weight: 700; color: #b91c1c; font-size: 10.5px; }
.vp-dc-desc { color: #374151; font-size: 10.5px; line-height: 1.3; }
.vp-safe-card { background: #ecfdf5; border: 1px solid #6ee7b7; color: #065f46; border-radius: 10px; padding: 9px; font-size: 11.5px; font-weight: 600; }
.vp-quick-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 7px; }
.vp-qbtn { border: none; border-radius: 9px; padding: 11px 4px; color: #fff; font-weight: 700; font-size: 11.5px; cursor: pointer; }
.vp-qbtn.safe { background: #16a34a; }
.vp-qbtn.help { background: #dc2626; }
.vp-qbtn.inj  { background: #ea580c; }
.vp-sms-btn { background: #eff6ff; border: 1px solid #93c5fd; color: #1d4ed8; border-radius: 8px; padding: 8px; font-size: 11.5px; font-weight: 700; cursor: pointer; }
.vp-sms-box { background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 9px; font-size: 11.5px; }
.vp-sms-title { font-family: monospace; font-size: 10.5px; margin-bottom: 7px; color: #334155; }
.vp-sms-actions { display: flex; gap: 7px; }
.vp-mesh-card { background: #fffbeb; border: 1px solid #f59e0b; border-radius: 8px; padding: 9px; font-size: 11.5px; display: flex; flex-direction: column; gap: 7px; }
.vp-feed { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 8px; }
.vp-feed-title { font-size: 10.5px; font-weight: 700; color: #4b5563; margin-bottom: 4px; }
.vp-feed-item { font-size: 10.5px; color: #1f2937; padding: 3px 0; border-top: 1px solid #f3f4f6; }
.vp-page-title { font-size: 14.5px; font-weight: 800; color: #1B4D3E; }
.vp-search-row { display: flex; gap: 6px; }
.vp-search-row input { flex: 1; padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 11.5px; }
.vp-search-row button { background: #1B4D3E; color: #fff; border: none; border-radius: 6px; padding: 0 10px; font-size: 11.5px; cursor: pointer; }
.vp-list { display: flex; flex-direction: column; gap: 6px; }
.vp-list-item { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px 9px; font-size: 11.5px; }
.vp-li-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
.vp-li-sub { font-size: 10.5px; color: #64748b; margin-top: 2px; }
.vp-pill { background: #e2e8f0; color: #1e293b; border-radius: 10px; padding: 2px 6px; font-size: 10px; font-weight: 700; }
.vp-section-sub { font-size: 11px; font-weight: 700; color: #475569; margin-top: 4px; }
.vp-empty { font-size: 11.5px; color: #94a3b8; text-align: center; padding: 10px; }
.vp-seg { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.vp-seg button { padding: 6px; border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; font-size: 11.5px; font-weight: 700; cursor: pointer; }
.vp-seg button.active { background: #1B4D3E; color: #fff; border-color: #1B4D3E; }
.vp-input { width: 100%; box-sizing: border-box; padding: 7px 9px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 11.5px; background: #fff; }
.vp-status-list { display: flex; flex-direction: column; gap: 5px; }
.vp-status-opt { padding: 7px 9px; border: 1.5px solid #e2e8f0; background: #fff; border-radius: 7px; font-size: 11.5px; font-weight: 700; text-align: left; cursor: pointer; }
.vp-profile-card, .vp-cfr-settings { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 10px; display: flex; flex-direction: column; gap: 7px; font-size: 11.5px; }
.vp-btn-primary, .vp-btn-safe, .vp-btn-danger, .vp-btn-warn, .vp-btn-muted { border: none; border-radius: 6px; padding: 7px 10px; font-size: 11.5px; font-weight: 700; cursor: pointer; }
.vp-btn-primary { background: #1B4D3E; color: #fff; }
.vp-btn-safe { background: #16a34a; color: #fff; }
.vp-btn-danger { background: #dc2626; color: #fff; }
.vp-btn-warn { background: #d97706; color: #fff; }
.vp-btn-muted { background: #e5e7eb; color: #374151; }
.full { width: 100%; padding: 8px; }
.vp-tabbar { background: #fff; border-top: 1px solid #e5e7eb; display: grid; grid-template-columns: repeat(5, 1fr); padding: 6px 4px; border-radius: 0 0 18px 18px; flex-shrink: 0; }
.vp-tabbar button { background: none; border: none; display: flex; flex-direction: column; align-items: center; font-size: 14px; color: #6b7280; cursor: pointer; gap: 1px; }
.vp-tabbar button span { font-size: 10px; font-weight: 600; }
.vp-tabbar button.active { color: #1B4D3E; }
</style>
