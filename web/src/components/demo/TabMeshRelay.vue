<script setup>
import { ref, computed } from 'vue';

const emit = defineEmits(['synced', 'log']);

function makePhone(index) {
  const letters = ['A', 'B', 'C', 'D', 'E'];
  const letter = letters[index] || String(index + 1);
  return {
    id: `mesh-phone-${letter.toLowerCase()}`,
    label: `Phone ${letter}`,
    location: `Shing Mun Tunnel (${(0.4 + index * 0.4).toFixed(1)} km inside)`,
    lat: Number((22.3808 - index * 0.0005).toFixed(6)),
    lng: Number((114.142 + index * 0.008).toFixed(6)),
    outbox: [],
    synced: false,
  };
}

const offlinePhones = ref([makePhone(0), makePhone(1)]);
const relayQueue = ref([]);
const scanning = ref(false);
const scannedOnce = ref(false);
const uploading = ref(false);
const uploadResult = ref(null);

const totalOutboxCount = computed(() =>
  offlinePhones.value.reduce((sum, p) => sum + p.outbox.length, 0)
);

function addOfflinePhone() {
  if (offlinePhones.value.length >= 5) return;
  offlinePhones.value = [...offlinePhones.value, makePhone(offlinePhones.value.length)];
}

function createOfflineReport(phone, status) {
  const packet = {
    sourcePhone: phone.label,
    reportId: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    status,
    lat: phone.lat,
    lng: phone.lng,
    signature: 'valid_sig',
  };
  phone.outbox = [packet, ...phone.outbox];
  phone.synced = false;
  uploadResult.value = null;
  emit('log', `${phone.label} (No Internet): saved signed "${status}" packet to local outbox`);
}

function scanViaBluetooth() {
  if (totalOutboxCount.value === 0) {
    emit('log', 'Tap Need Help / Injured / Safe on at least one offline phone first.', false);
    return;
  }
  scanning.value = true;
  setTimeout(() => {
    const collected = [];
    for (const p of offlinePhones.value) {
      for (const pkt of p.outbox) {
        collected.push(pkt);
      }
      if (p.outbox.length > 0) p.synced = true;
    }
    relayQueue.value = collected;
    scannedOnce.value = true;
    scanning.value = false;
    emit('log', `Bluetooth Relay Phone scanned nearby & collected ${collected.length} signed packet(s)`);
  }, 550);
}

async function uploadBatchRelay() {
  if (relayQueue.value.length === 0) return;
  uploading.value = true;
  uploadResult.value = null;
  try {
    const payload = {
      relayId: crypto.randomUUID(),
      reports: relayQueue.value.map((pkt) => ({
        originalPayload: {
          reportId: pkt.reportId,
          timestamp: pkt.timestamp,
          status: pkt.status,
          lat: pkt.lat,
          lng: pkt.lng,
        },
        signature: pkt.signature,
      })),
    };
    const res = await fetch('/api/reports/batch-relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);

    uploadResult.value = {
      processed: json.data?.processed ?? 0,
      total: json.data?.total ?? relayQueue.value.length,
      relayId: payload.relayId,
    };
    // Clear transferred outboxes
    for (const p of offlinePhones.value) {
      p.outbox = [];
      p.synced = false;
    }
    relayQueue.value = [];
    emit('log', `Helper Phone uploaded ${uploadResult.value.processed}/${uploadResult.value.total} Mesh packets to /api/reports/batch-relay -> live on /gov`);
    emit('synced');
  } catch (err) {
    emit('log', `Batch relay failed: ${err.message}`, false);
  } finally {
    uploading.value = false;
  }
}

function resetStage() {
  offlinePhones.value = [makePhone(0), makePhone(1)];
  relayQueue.value = [];
  scannedOnce.value = false;
  uploadResult.value = null;
}
</script>

<template>
  <div class="mesh-stage">
    <div class="stage-intro">
      <div>
        <h3>Offline Bluetooth Mesh Relay — Shing Mun Tunnels Blackout Demo</h3>
        <p>
          Shows how trapped phones with <strong>no internet</strong> store signed reports locally, and how
          <strong>one passing phone with Bluetooth + 5G</strong> collects and uploads all nearby reports in a single batch.
        </p>
      </div>
      <button class="btn-xs" @click="resetStage">Reset Stage</button>
    </div>

    <div class="three-col">
      <!-- STEP 1: Offline Phones -->
      <div class="stage-col">
        <div class="col-head">
          <span class="step-num">1</span>
          <span>Offline Trapped Phones (No Internet)</span>
          <button v-if="offlinePhones.length < 5" class="btn-xs" @click="addOfflinePhone">+ Add Phone</button>
        </div>

        <div v-for="p in offlinePhones" :key="p.id" class="phone-card" :class="{ linked: p.synced }">
          <div class="phone-top">
            <strong>{{ p.label }}</strong>
            <span class="net-off">NO INTERNET</span>
          </div>
          <div class="phone-sub">{{ p.location }}</div>
          <div class="phone-btns">
            <button class="btn-red" @click="createOfflineReport(p, 'need_help')">Need Help</button>
            <button class="btn-amber" @click="createOfflineReport(p, 'injured')">Injured</button>
            <button class="btn-green" @click="createOfflineReport(p, 'safe')">Safe</button>
          </div>
          <div class="outbox-status">
            <span>Local Outbox: <strong>{{ p.outbox.length }}</strong> packet(s)</span>
            <span v-if="p.synced" class="bt-ok">Sent via Bluetooth</span>
            <span v-else class="server-zero">0 sent to server</span>
          </div>
        </div>
      </div>

      <!-- STEP 2: Bluetooth Collector -->
      <div class="stage-col middle-col">
        <div class="col-head">
          <span class="step-num">2</span>
          <span>Helper Phone (Bluetooth Relay)</span>
        </div>

        <div class="relay-card" :class="{ scanning }">
          <div class="relay-icon">📶 Bluetooth</div>
          <div class="relay-sub">Walks past trapped phones inside the tunnel and collects every signed packet automatically.</div>
          <button class="btn-blue full" :disabled="scanning || totalOutboxCount === 0" @click="scanViaBluetooth">
            {{ scanning ? 'Scanning nearby phones…' : `Scan Nearby via Bluetooth (${totalOutboxCount} waiting)` }}
          </button>
        </div>

        <div class="queue-box">
          <div class="queue-title">Relay Queue ({{ relayQueue.length }} signed packets)</div>
          <div v-if="relayQueue.length === 0" class="muted">
            {{ scannedOnce ? 'Queue ready to upload or add more offline reports.' : 'Waiting for Bluetooth scan…' }}
          </div>
          <div v-for="pkt in relayQueue" :key="pkt.reportId" class="pkt-row">
            <div>
              <strong>{{ pkt.sourcePhone }}</strong> · <span class="pkt-status">{{ pkt.status }}</span>
              <div class="pkt-meta">ID: {{ pkt.reportId.slice(0, 8) }} · sig: {{ pkt.signature }} · TTL: 72h</div>
            </div>
          </div>
        </div>
      </div>

      <!-- STEP 3: Real Server Upload -->
      <div class="stage-col">
        <div class="col-head">
          <span class="step-num">3</span>
          <span>Regain 5G &amp; Batch Upload</span>
        </div>

        <div class="upload-card">
          <div class="relay-sub">
            When the Helper Phone exits the tunnel and gets internet, it submits all collected reports to the real API:
            <code>POST /api/reports/batch-relay</code>
          </div>
          <button
            class="btn-pine full"
            :disabled="uploading || relayQueue.length === 0"
            @click="uploadBatchRelay"
          >
            {{ uploading ? 'Uploading…' : `Exit Tunnel & Upload All (${relayQueue.length})` }}
          </button>
        </div>

        <div v-if="uploadResult" class="success-box">
          <div class="suc-title">Uploaded &amp; Verified by Server</div>
          <div>Processed: <strong>{{ uploadResult.processed }} / {{ uploadResult.total }}</strong></div>
          <div class="pkt-meta">Relay ID: {{ uploadResult.relayId }}</div>
          <div class="pkt-meta">Check <strong>/gov</strong> to see every relayed person appear with their GPS pin and Mesh provenance!</div>
        </div>

        <div class="info-box">
          <strong>Anti-Duplicate &amp; Security Guards:</strong>
          <ul>
            <li>Each packet carries a unique UUID (duplicates only bump <code>relay_count</code>)</li>
            <li>72-hour TTL drops expired packets</li>
            <li>Signature verified before saving to MongoDB</li>
          </ul>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mesh-stage { display: flex; flex-direction: column; gap: 12px; }
.stage-intro { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px; display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.stage-intro h3 { margin: 0 0 4px; font-size: 14px; color: #0f172a; }
.stage-intro p { margin: 0; font-size: 12px; color: #475569; }
.three-col { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
.stage-col { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
.col-head { display: flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 800; color: #0f172a; }
.step-num { width: 22px; height: 22px; border-radius: 50%; background: #1B4D3E; color: #fff; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; flex-shrink: 0; }
.phone-card { background: #f8fafc; border: 1.5px solid #cbd5e1; border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
.phone-card.linked { border-color: #2563eb; background: #eff6ff; }
.phone-top { display: flex; justify-content: space-between; align-items: center; font-size: 12px; }
.net-off { font-size: 9px; font-weight: 800; background: #fef3c7; color: #92400e; padding: 2px 6px; border-radius: 10px; }
.phone-sub { font-size: 11px; color: #64748b; }
.phone-btns { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; }
.outbox-status { display: flex; justify-content: space-between; font-size: 10.5px; color: #334155; }
.server-zero { color: #b45309; font-weight: 700; }
.bt-ok { color: #1d4ed8; font-weight: 700; }
.relay-card, .upload-card { background: #f8fafc; border: 1.5px dashed #64748b; border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
.relay-card.scanning { border-color: #2563eb; background: #eff6ff; }
.relay-icon { font-size: 14px; font-weight: 800; color: #1d4ed8; }
.relay-sub { font-size: 11.5px; color: #475569; line-height: 1.4; }
.queue-box { background: #0f172a; color: #f8fafc; border-radius: 8px; padding: 10px; min-height: 130px; display: flex; flex-direction: column; gap: 6px; }
.queue-title { font-size: 11px; font-weight: 700; color: #38bdf8; }
.pkt-row { background: #1e293b; border-radius: 6px; padding: 6px 8px; font-size: 11px; }
.pkt-status { color: #fbbf24; font-weight: 700; }
.pkt-meta { font-family: monospace; font-size: 10px; color: #94a3b8; margin-top: 2px; }
.success-box { background: #ecfdf5; border: 1.5px solid #16a34a; border-radius: 8px; padding: 10px; font-size: 12px; color: #065f46; display: flex; flex-direction: column; gap: 3px; }
.suc-title { font-weight: 800; }
.info-box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px; font-size: 11px; color: #334155; }
.info-box ul { margin: 4px 0 0; padding-left: 16px; }
.muted { font-size: 11px; color: #94a3b8; }
button { cursor: pointer; border: none; border-radius: 6px; font-weight: 700; font-size: 11px; padding: 6px 8px; }
button:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-xs { background: #e2e8f0; color: #0f172a; padding: 4px 8px; margin-left: auto; }
.btn-red { background: #dc2626; color: #fff; }
.btn-amber { background: #d97706; color: #fff; }
.btn-green { background: #16a34a; color: #fff; }
.btn-blue { background: #2563eb; color: #fff; padding: 8px; }
.btn-pine { background: #1B4D3E; color: #fff; padding: 8px; }
.full { width: 100%; }
@media (max-width: 1100px) {
  .three-col { grid-template-columns: 1fr; }
}
</style>
