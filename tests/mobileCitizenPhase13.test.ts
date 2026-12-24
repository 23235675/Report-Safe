import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'module';
import type { PendingReport, PublicEvacuationAdvisory, BystanderSignalPayload } from '../mobile/src/api/apiClient';

const require = createRequire(import.meta.url);
const serverGeo = require('../server/src/lib/geo');

const mocks = vi.hoisted(() => {
  type ReportEntry = { payload: PendingReport; status: string; relay_peer_id: string | null };
  type SignalEntry = { id: string; payload: BystanderSignalPayload; status: string; created_at: number; expires_at: number };
  const store = new Map<string, ReportEntry>();
  const meshRelays: Array<{ id: string; payload: PendingReport; signature: string }> = [];
  const signals = new Map<string, SignalEntry>();
  const callOrder: string[] = [];
  const state = {
    connected: false,
    authenticated: true,
    peers: [] as Array<{ id: string; signalStrength: number; hasInternet: boolean }>,
  };

  const apiSubmit = vi.fn(async (r: PendingReport) => {
    callOrder.push(`report:${r.id}`);
    return { ok: true, id: r.id };
  });
  const apiSubmitSignal = vi.fn(async (s: BystanderSignalPayload) => {
    callOrder.push(`signal:${s.idempotency_key}`);
    return { ok: true, deduplicated: false };
  });
  const batchRelay = vi.fn(async (_relayId: string, _reports: any[]) => ({ ok: true, processed: _reports.length, total: _reports.length }));
  const sendToPeer = vi.fn(async () => true);

  return {
    store,
    meshRelays,
    signals,
    callOrder,
    state,
    apiSubmit,
    apiSubmitSignal,
    batchRelay,
    sendToPeer,
  };
});

vi.mock('../mobile/src/api/apiClient', () => ({
  submitReport: mocks.apiSubmit,
  submitBystanderSignal: mocks.apiSubmitSignal,
  hasAccessToken: vi.fn(() => mocks.state.authenticated),
  batchRelayReports: mocks.batchRelay,
  API_BASE_URL: 'http://localhost:3001',
}));

vi.mock('../mobile/src/db/outboxDb', () => ({
  SIGNAL_OUTBOX_TTL_MS: 10 * 60 * 1000,
  outboxDb: {
    enqueue: vi.fn(async (r: PendingReport) => {
      if (!mocks.store.has(r.id)) {
        mocks.store.set(r.id, { payload: r, status: 'pending', relay_peer_id: null });
      }
    }),
    getPending: vi.fn(async () =>
      [...mocks.store.values()].filter((e) => e.status === 'pending').map((e) => e.payload)
    ),
    getById: vi.fn(async (id: string) =>
      mocks.store.has(id) ? mocks.store.get(id)!.payload : null
    ),
    markSent: vi.fn(async (id: string) => {
      const e = mocks.store.get(id);
      if (e) e.status = 'sent';
    }),
    markRelayed: vi.fn(async (id: string, peerId: string) => {
      const e = mocks.store.get(id);
      if (e) { e.status = 'relayed'; e.relay_peer_id = peerId; }
    }),
    getAll: vi.fn(async () => [...mocks.store.values()]),
    enqueueMeshRelay: vi.fn(async (payload: PendingReport, _peerId: string, signature: string) => {
      mocks.meshRelays.push({ id: payload.id, payload, signature });
    }),
    getPendingMeshRelays: vi.fn(async () => [...mocks.meshRelays]),
    markMeshRelaysSent: vi.fn(async (ids: string[]) => {
      for (const id of ids) {
        const idx = mocks.meshRelays.findIndex((m) => m.id === id);
        if (idx !== -1) mocks.meshRelays.splice(idx, 1);
      }
    }),
    enqueueSignal: vi.fn(async (payload: BystanderSignalPayload, nowMs = Date.now()) => {
      const id = payload.idempotency_key;
      if (!mocks.signals.has(id)) {
        mocks.signals.set(id, {
          id,
          payload,
          status: 'pending',
          created_at: nowMs,
          expires_at: nowMs + 10 * 60 * 1000,
        });
      }
    }),
    getPendingSignals: vi.fn(async (nowMs = Date.now()) => {
      for (const [id, entry] of mocks.signals.entries()) {
        if (entry.status === 'pending' && entry.expires_at <= nowMs) {
          mocks.signals.delete(id);
        }
      }
      return [...mocks.signals.values()]
        .filter((e) => e.status === 'pending')
        .sort((a, b) => a.created_at - b.created_at);
    }),
    markSignalSent: vi.fn(async (id: string) => {
      const e = mocks.signals.get(id);
      if (e) e.status = 'sent';
    }),
    markSignalDropped: vi.fn(async (id: string) => {
      mocks.signals.delete(id);
    }),
  },
}));

vi.mock('../mobile/src/services/connectivityWatcher', () => ({
  connectivityWatcher: {
    isConnected: vi.fn(async () => mocks.state.connected),
    startWatching: vi.fn(),
    stopWatching: vi.fn(),
  },
  isConnected: vi.fn(async () => mocks.state.connected),
}));

vi.mock('../mobile/src/mesh/MockMeshTransport', () => ({
  meshTransport: {
    discoverPeers: vi.fn(async () => mocks.state.peers),
    sendToPeer: mocks.sendToPeer,
    onReceive: vi.fn(),
    stop: vi.fn(),
  },
}));

import { getGridCell, matchEvacuationAdvisory } from '../mobile/src/utils/grid';
import { submitReport, submitBystanderSignalQueued, attemptDelivery } from '../mobile/src/services/syncService';

describe('FR-9.5 — Mobile 250m grid & +15m preemptive evacuation matching', () => {
  it('matches server/src/lib/geo.js 250m gridId 1:1', () => {
    const serverCell = serverGeo.getGridCell(22.2800, 114.1594);
    const mobileCell = getGridCell(22.2800, 114.1594);
    expect(mobileCell.gridId).toBe(serverCell.gridId);
    expect(mobileCell.ix).toBe(serverCell.ix);
    expect(mobileCell.iy).toBe(serverCell.iy);
  });

  it('triggers inside cell and within 100m of bounds, ignores >100m, suppresses fallback GPS, and auto-hides after expires_at', () => {
    const cell = serverGeo.getGridCell(22.2800, 114.1642);
    const now = 1_766_800_000_000;
    const advisory: PublicEvacuationAdvisory = {
      disaster_id: 'dis-p3',
      horizon_min: 15,
      confidence: 'HIGH',
      avoid_direction: 'W',
      safe_direction: 'E',
      expires_at: now + 15 * 60_000,
      emerging_cells: [{
        grid_id: cell.gridId,
        center_lat: cell.cLat,
        center_lng: cell.cLng,
        bounds: cell.bounds,
      }],
    };

    // Inside cell with real GPS -> match
    const inside = matchEvacuationAdvisory([advisory], { lat: cell.cLat, lng: cell.cLng }, 'gps', new Set(), now);
    expect(inside?.advisory.disaster_id).toBe('dis-p3');
    expect(inside?.cell.grid_id).toBe(cell.gridId);

    // ~60m outside north bound -> match (within 100m margin)
    const nearNorthLat = cell.bounds[1][0] + 0.00054; // ~60m
    const near = matchEvacuationAdvisory([advisory], { lat: nearNorthLat, lng: cell.cLng }, 'dev_override', new Set(), now);
    expect(near?.advisory.disaster_id).toBe('dis-p3');

    // ~300m outside -> no match
    const farLat = cell.bounds[1][0] + 0.0028;
    expect(matchEvacuationAdvisory([advisory], { lat: farLat, lng: cell.cLng }, 'gps', new Set(), now)).toBeNull();

    // Fallback GPS (permission denied) -> silently suppressed even if coords overlap
    expect(matchEvacuationAdvisory([advisory], { lat: cell.cLat, lng: cell.cLng }, 'fallback', new Set(), now)).toBeNull();

    // Expired (Date.now() > expires_at) -> auto-hidden even offline
    expect(matchEvacuationAdvisory([advisory], { lat: cell.cLat, lng: cell.cLng }, 'gps', new Set(), advisory.expires_at + 1)).toBeNull();

    // Dismissed per (disaster_id, grid_id) -> hidden
    const dismissed = new Set([`dis-p3:${cell.gridId}`]);
    expect(matchEvacuationAdvisory([advisory], { lat: cell.cLat, lng: cell.cLng }, 'gps', dismissed, now)).toBeNull();
  });
});

describe('FR-9.3 / FR-9.4 — Signal outbox priority, 10m TTL, dedupe, no-Mesh & floor/medical_notes pass-through', () => {
  beforeEach(() => {
    mocks.store.clear();
    mocks.meshRelays.length = 0;
    mocks.signals.clear();
    mocks.callOrder.length = 0;
    mocks.state.connected = false;
    mocks.state.authenticated = true;
    mocks.state.peers = [];
    mocks.apiSubmit.mockClear();
    mocks.apiSubmitSignal.mockClear();
    mocks.batchRelay.mockClear();
    mocks.sendToPeer.mockClear();
  });

  it('queues bystander signal offline without ever relaying over Mesh, then flushes emergency outbox BEFORE signal_outbox on reconnect', async () => {
    mocks.state.peers = [{ id: 'peer-1', signalStrength: 95, hasInternet: true }];

    const sigRes = await submitBystanderSignalQueued({
      source_type: 'bystander_app',
      lat: 22.28,
      lng: 114.1594,
      severity: 4,
      life_threat_tags: ['fire', 'smoke'],
      summary: 'Visible smoke',
      idempotency_key: 'sig-1',
    });
    expect(sigRes.queued).toBe(true);
    expect(mocks.sendToPeer).not.toHaveBeenCalled();

    // Now queue an emergency report with floor & medical_notes while offline (no peers)
    mocks.state.peers = [];
    await submitReport({
      id: 'rep-sos-1',
      name: 'Chan Tai Man',
      status: 'need_help',
      lat: 22.28,
      lng: 114.1594,
      floor: '12/F',
      medical_notes: '濃煙、受困',
      created_at: Date.now(),
    });

    // Reconnect and flush -> emergency report MUST go before bystander signal
    mocks.state.connected = true;
    await attemptDelivery();

    expect(mocks.callOrder).toEqual(['report:rep-sos-1', 'signal:sig-1']);
    expect(mocks.apiSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'rep-sos-1', floor: '12/F', medical_notes: '濃煙、受困' })
    );
    expect(mocks.signals.get('sig-1')?.status).toBe('sent');
  });

  it('drops signal_outbox rows on 400/422, treats 200 deduplicated as sent, and skips flush when unauthenticated', async () => {
    mocks.state.connected = true;
    mocks.apiSubmitSignal.mockResolvedValueOnce({ ok: false, status: 400, error: 'Validation failed' });
    const bad = await submitBystanderSignalQueued({
      source_type: 'bystander_app',
      lat: 22.28,
      lng: 114.1594,
      severity: 3,
      life_threat_tags: ['fire'],
      idempotency_key: 'sig-400',
    });
    expect(bad.dropped).toBe(true);
    expect(mocks.signals.has('sig-400')).toBe(false);

    mocks.apiSubmitSignal.mockResolvedValueOnce({ ok: true, deduplicated: true });
    const dedup = await submitBystanderSignalQueued({
      source_type: 'bystander_app',
      lat: 22.28,
      lng: 114.1594,
      severity: 3,
      life_threat_tags: ['smoke'],
      idempotency_key: 'sig-dup',
    });
    expect(dedup.delivered).toBe(true);
    expect(mocks.signals.get('sig-dup')?.status).toBe('sent');

    // Unauthenticated: stays pending and does not call API
    mocks.state.authenticated = false;
    mocks.apiSubmitSignal.mockClear();
    const unauth = await submitBystanderSignalQueued({
      source_type: 'bystander_app',
      lat: 22.28,
      lng: 114.1594,
      severity: 3,
      life_threat_tags: ['flood'],
      idempotency_key: 'sig-unauth',
    });
    expect(unauth.queued).toBe(true);
    expect(mocks.apiSubmitSignal).not.toHaveBeenCalled();
  });

  it('preserves optional floor and medical_notes when flushing mesh_relays via batchRelayReports', async () => {
    mocks.meshRelays.push({
      id: 'mesh-rep-1',
      signature: 'valid_sig',
      payload: {
        id: 'mesh-rep-1',
        name: 'Mesh Victim',
        status: 'need_help',
        lat: 22.28,
        lng: 114.1594,
        floor: '18/F',
        medical_notes: '濃煙 (smoke), 受困 (trapped)',
        created_at: Date.now(),
      },
    });
    mocks.state.connected = true;
    await attemptDelivery();

    expect(mocks.batchRelay).toHaveBeenCalledTimes(1);
    const sentReports = mocks.batchRelay.mock.calls[0][1];
    expect(sentReports[0].originalPayload.floor).toBe('18/F');
    expect(sentReports[0].originalPayload.medical_notes).toBe('濃煙 (smoke), 受困 (trapped)');
  });
});
