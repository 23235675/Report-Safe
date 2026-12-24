import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PendingReport } from '../mobile/src/api/apiClient';

/**
 * The mobile sync service depends on Expo-native modules (expo-sqlite, NetInfo)
 * that cannot load under Node. We replace each dependency with an in-memory
 * fake so the 3-layer fallback logic can be tested in isolation.
 */

const mocks = vi.hoisted(() => {
  type Entry = { payload: PendingReport; status: string; relay_peer_id: string | null };
  const store = new Map<string, Entry>();
  const meshRelays: Array<{ id: string; payload: PendingReport; signature: string }> = [];
  const state = { connected: false, peers: [] as Array<{ id: string; signalStrength: number; hasInternet: boolean }> };
  let receiveCb: ((reports: PendingReport[], fromPeer: { id: string; signalStrength: number; hasInternet: boolean }) => void) | null = null;
  // apiClient.submitReport resolves to { ok, id? }; syncService destructures { ok }.
  const apiSubmit = vi.fn(async (_r: PendingReport) => ({ ok: true }));
  const batchRelay = vi.fn(async (_relayId: string, _reports: any[]) => ({ ok: true, processed: _reports.length, total: _reports.length }));
  const sendToPeer = vi.fn(async () => true);
  return {
    store,
    meshRelays,
    state,
    apiSubmit,
    batchRelay,
    sendToPeer,
    setReceiveCb: (cb: typeof receiveCb) => { receiveCb = cb; },
    getReceiveCb: () => receiveCb,
  };
});

vi.mock('../mobile/src/api/apiClient', () => ({
  submitReport: mocks.apiSubmit,
  batchRelayReports: mocks.batchRelay,
  API_BASE_URL: 'http://localhost:3001',
}));

vi.mock('../mobile/src/db/outboxDb', () => ({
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
      if (e) {
        e.status = 'relayed';
        e.relay_peer_id = peerId;
      }
    }),
    getAll: vi.fn(async () => [...mocks.store.values()]),
    enqueueMeshRelay: vi.fn(async (payload: PendingReport, _peerId: string, signature: string) => {
      mocks.meshRelays.push({ id: `relay-${mocks.meshRelays.length + 1}`, payload, signature });
    }),
    getPendingMeshRelays: vi.fn(async () => [...mocks.meshRelays]),
    markMeshRelaysSent: vi.fn(async (ids: string[]) => {
      for (const id of ids) {
        const idx = mocks.meshRelays.findIndex((m) => m.id === id);
        if (idx !== -1) mocks.meshRelays.splice(idx, 1);
      }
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
    onReceive: vi.fn((cb: any) => { mocks.setReceiveCb(cb); }),
    stop: vi.fn(),
  },
}));

import { submitReport, attemptDelivery, initMeshListener } from '../mobile/src/services/syncService';

function makeReport(id = 'rep-1'): PendingReport {
  return {
    id,
    name: 'Mei Wong',
    status: 'safe',
    lat: 25.03,
    lng: 121.56,
    created_at: Date.now(),
  };
}

beforeEach(() => {
  mocks.store.clear();
  mocks.meshRelays.length = 0;
  mocks.state.connected = false;
  mocks.state.peers = [];
  mocks.apiSubmit.mockClear();
  mocks.batchRelay.mockClear();
  mocks.sendToPeer.mockClear();
});

describe('syncService 3-layer fallback', () => {
  it('offline + no peers keeps reports pending in the outbox', async () => {
    const result = await submitReport(makeReport());
    expect(result).toEqual({ delivered: 0, relayed: 0, queued: 1 });
    expect(mocks.store.get('rep-1')!.status).toBe('pending');
    expect(mocks.apiSubmit).not.toHaveBeenCalled();
    expect(mocks.sendToPeer).not.toHaveBeenCalled();
  });

  it('relays via the strongest peer when one is available', async () => {
    mocks.state.peers = [
      { id: 'peer-weak', signalStrength: 30, hasInternet: false },
      { id: 'peer-strong', signalStrength: 88, hasInternet: true },
    ];
    const result = await submitReport(makeReport());

    expect(result.relayed).toBe(1);
    expect(result.delivered).toBe(0);
    expect(mocks.sendToPeer).toHaveBeenCalledTimes(1);
    // The strongest peer must be chosen.
    expect(mocks.sendToPeer.mock.calls[0][0].id).toBe('peer-strong');
    expect(mocks.store.get('rep-1')!.status).toBe('relayed');
    expect(mocks.store.get('rep-1')!.relay_peer_id).toBe('peer-strong');
  });

  it('delivers directly over the internet when online', async () => {
    mocks.state.connected = true;
    const result = await submitReport(makeReport());

    expect(result).toMatchObject({ delivered: 1, relayed: 0, queued: 0 });
    expect(mocks.apiSubmit).toHaveBeenCalledTimes(1);
    expect(mocks.store.get('rep-1')!.status).toBe('sent');
  });

  it('enqueue is idempotent for a duplicate UUID', async () => {
    await submitReport(makeReport('dup'));
    await submitReport(makeReport('dup'));
    expect(mocks.store.size).toBe(1);
  });

  it('attemptDelivery with an empty outbox returns all-zero', async () => {
    const result = await attemptDelivery();
    expect(result).toEqual({ delivered: 0, relayed: 0, queued: 0 });
  });

  it('H1: a 429 keeps the report pending (transient), not dropped', async () => {
    mocks.state.connected = true;
    mocks.apiSubmit.mockResolvedValueOnce({ ok: false, status: 429, error: 'slow down' });
    const result = await submitReport(makeReport('rep-429'));
    expect(result.delivered).toBe(0);
    expect(mocks.store.get('rep-429')!.status).toBe('pending'); // still retriable
  });

  it('H1: a real validation 422 is permanent (dropped from the queue)', async () => {
    mocks.state.connected = true;
    mocks.apiSubmit.mockResolvedValueOnce({ ok: false, status: 422, error: 'bad data' });
    const result = await submitReport(makeReport('rep-422'));
    expect(result.rejected).toBe(1);
    expect(mocks.store.get('rep-422')!.status).toBe('sent'); // consumed (won't retry)
  });

  it('C3: a failed mesh relay keeps the report pending and re-flushes on reconnect', async () => {
    // The real MockMeshTransport now returns false (no real transport → never
    // claim delivery). Simulate that: the report must stay pending, not relayed.
    mocks.state.peers = [{ id: 'peer-strong', signalStrength: 88, hasInternet: true }];
    mocks.sendToPeer.mockResolvedValueOnce(false);
    const offline = await submitReport(makeReport('rep-c3'));
    expect(offline.relayed).toBe(0);
    expect(mocks.store.get('rep-c3')!.status).toBe('pending');

    // Connectivity returns → the whole pending queue flushes to the server.
    mocks.state.connected = true;
    const online = await attemptDelivery();
    expect(online.delivered).toBe(1);
    expect(mocks.store.get('rep-c3')!.status).toBe('sent');
  });

  it('flushes queued mesh_relays even when own pending queue is empty, and never deletes on failure', async () => {
    mocks.state.connected = true;
    mocks.meshRelays.push({
      id: 'relay-row-1',
      payload: makeReport('peer-rep-1'),
      signature: 'valid_sig',
    });

    // First attempt fails (400) → must NOT delete peer packet
    mocks.batchRelay.mockResolvedValueOnce({ ok: false, status: 400, error: 'bad uuid' } as any);
    await attemptDelivery();
    expect(mocks.batchRelay).toHaveBeenCalledTimes(1);
    expect(mocks.batchRelay.mock.calls[0][0]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(mocks.meshRelays.length).toBe(1);

    // Second attempt succeeds → marked sent
    mocks.batchRelay.mockResolvedValueOnce({ ok: true, processed: 1, total: 1 });
    await attemptDelivery();
    expect(mocks.meshRelays.length).toBe(0);
  });

  it('initMeshListener enqueues peer packets with valid_sig aligned to cryptoHelper', async () => {
    initMeshListener();
    const cb = mocks.getReceiveCb();
    expect(cb).toBeTypeOf('function');
    cb!([makeReport('mesh-rx-1')], { id: 'peer-1', signalStrength: 90, hasInternet: false });
    await new Promise((r) => setTimeout(r, 10));
    expect(mocks.meshRelays.length).toBe(1);
    expect(mocks.meshRelays[0].signature).toBe('valid_sig');
  });
});
