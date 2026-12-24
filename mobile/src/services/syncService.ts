import * as apiClient from '../api/apiClient';
import type { PendingReport, BystanderSignalPayload } from '../api/apiClient';
import { outboxDb } from '../db/outboxDb';
import { meshTransport } from '../mesh/MockMeshTransport';
import { connectivityWatcher } from './connectivityWatcher';

/**
 * 3-layer resilient delivery:
 *   1. Direct internet (apiClient)
 *   2. Mesh relay to the strongest nearby peer
 *   3. Stay queued locally until a path appears
 */

export interface DeliveryResult {
  delivered: number;
  relayed: number;
  queued: number;
  /** Permanently rejected by the server (4xx) — removed from the queue, not retried. */
  rejected?: number;
  /** The server's reason for a permanent rejection (shown to the user). */
  error?: string;
}

/**
 * Only a real validation failure is permanent (H1). 400 = malformed,
 * 422 = semantically rejected (e.g. web proxy "safe"). Auth (401/403),
 * throttling (429), timeout (408) and 5xx are all transient → keep queued.
 */
function isPermanentRejection(status?: number): boolean {
  return status === 400 || status === 422;
}

/**
 * Initialize mesh listener
 */
export function initMeshListener() {
  meshTransport.onReceive(async (reports, fromPeer) => {
    for (const report of reports) {
      // Development-phase signature aligned with server cryptoHelper.js until device PKI keys are provisioned.
      const mockSignature = 'valid_sig';
      await outboxDb.enqueueMeshRelay(report, fromPeer.id, mockSignature);
    }
    // Try to deliver if we have internet
    attemptDelivery();
  });
}

/**
 * Submit a report. Always persists to the local outbox first, then attempts
 * delivery through the available layers.
 */
export async function submitReport(report: PendingReport): Promise<DeliveryResult> {
  try {
    // Layer 0: durable local write — never lose a report.
    await outboxDb.enqueue(report);
    return attemptDelivery(report.id);
  } catch (err) {
    console.error('[syncService.submitReport] failed to submit report:', err);
    return { delivered: 0, relayed: 0, queued: 1 };
  }
}

function makeRelayUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Attempt to deliver one report (by id) or the whole pending queue.
 */
export async function attemptDelivery(reportId?: string): Promise<DeliveryResult> {
  try {
    let pending: PendingReport[];
    if (reportId) {
      const one = await outboxDb.getById(reportId);
      pending = one ? [one] : [];
    } else {
      pending = await outboxDb.getPending();
    }

    const connected = await connectivityWatcher.isConnected();

    // Flush any queued peer mesh relays whenever internet is available,
    // even if this device has zero own pending reports.
    if (connected) {
      const meshRelays = await outboxDb.getPendingMeshRelays();
      if (meshRelays.length > 0) {
        const relayPayload = meshRelays.map(r => ({
          originalPayload: {
            reportId: r.payload.id,
            timestamp: new Date(r.payload.created_at).toISOString(),
            status: r.payload.status,
            lat: r.payload.lat,
            lng: r.payload.lng,
            ...(r.payload.floor != null ? { floor: r.payload.floor } : {}),
            ...(r.payload.medical_notes != null ? { medical_notes: r.payload.medical_notes } : {}),
          },
          signature: r.signature
        }));

        const relayId = makeRelayUuid();
        const result = await apiClient.batchRelayReports(relayId, relayPayload);
        // Never-lose invariant: only mark mesh relays sent when the server accepts them.
        if (result.ok) {
          await outboxDb.markMeshRelaysSent(meshRelays.map(r => r.id));
        }
      }
    }

    if (pending.length === 0) {
      if (connected) {
        await flushPendingSignals();
      }
      return { delivered: 0, relayed: 0, queued: 0 };
    }

    // Layer 1: Direct internet.
    if (connected) {
      let delivered = 0;
      let rejected = 0;
      let lastError: string | undefined;

      for (const report of pending) {
        const { ok, status, error } = await apiClient.submitReport(report);
        if (ok) {
          await outboxDb.markSent(report.id);
          delivered++;
        } else if (isPermanentRejection(status)) {
          // PERMANENT rejection (bad data — 400/422) → drop so it can't clog the
          // queue forever. Everything else (401/403/408/429/5xx/network) is
          // TRANSIENT and stays queued for the next attempt (H1: RFC 9110 makes
          // 429 retriable; an expired token refreshes; a 403 may be a transient
          // policy state). Never trade a never-lose for a 4xx drop.
          await outboxDb.markSent(report.id);
          rejected++;
          lastError = error;
        }
        // else: transient → leave queued.
      }
      // Emergency outbox ALWAYS flushes before bystander signal_outbox (FR-9.3).
      if (!reportId) {
        await flushPendingSignals();
      }
      return { delivered, relayed: 0, queued: pending.length - delivered - rejected, rejected, error: lastError };
    }

    // Layer 2: Mesh relay.
    const peers = await meshTransport.discoverPeers();
    if (peers.length > 0) {
      const bestPeer = [...peers].sort(
        (a, b) => b.signalStrength - a.signalStrength
      )[0]!;
      let relayed = 0;
      for (const report of pending) {
        const ok = await meshTransport.sendToPeer(bestPeer, [report]);
        if (ok) {
          await outboxDb.markRelayed(report.id, bestPeer.id);
          relayed++;
        }
      }
      return { delivered: 0, relayed, queued: pending.length - relayed };
    }

    // Layer 3: Stay queued.
    return { delivered: 0, relayed: 0, queued: pending.length };
  } catch (err) {
    console.error('[syncService.attemptDelivery] delivery attempt failed:', err);
    return { delivered: 0, relayed: 0, queued: reportId ? 1 : 0 };
  }
}

export interface SignalSubmitResult {
  delivered: boolean;
  queued: boolean;
  dropped?: boolean;
  deduplicated?: boolean;
  error?: string;
}

/**
 * Flush pending non-expired bystander signals over direct internet ONLY (never Mesh).
 * Skips cleanly when unauthenticated. Drops on permanent 400/422; marks sent on
 * 201 or 200 `{ ok: true, deduplicated: true }` (FR-9.3 / NFR-SEC-07).
 */
export async function flushPendingSignals(nowMs: number = Date.now()): Promise<{ delivered: number; dropped: number; queued: number }> {
  if (typeof outboxDb.getPendingSignals !== 'function' || typeof apiClient.submitBystanderSignal !== 'function') {
    return { delivered: 0, dropped: 0, queued: 0 };
  }
  if (typeof apiClient.hasAccessToken === 'function' && !apiClient.hasAccessToken()) {
    return { delivered: 0, dropped: 0, queued: 0 };
  }
  const pending = await outboxDb.getPendingSignals(nowMs);
  if (pending.length === 0) return { delivered: 0, dropped: 0, queued: 0 };

  let delivered = 0;
  let dropped = 0;
  for (const row of pending) {
    const res = await apiClient.submitBystanderSignal(row.payload);
    if (res.ok) {
      await outboxDb.markSignalSent(row.id);
      delivered++;
    } else if (isPermanentRejection(res.status)) {
      await outboxDb.markSignalDropped(row.id);
      dropped++;
    }
    // transient (401/403/429/5xx/network) -> stays pending until 10m expires_at
  }
  return { delivered, dropped, queued: pending.length - delivered - dropped };
}

/**
 * Submit a citizen bystander hazard signal with 10-minute offline outbox fallback.
 * Never relayed over peer Mesh (Mesh bandwidth is reserved for life-safety reports).
 */
export async function submitBystanderSignalQueued(
  payload: BystanderSignalPayload,
  nowMs: number = Date.now(),
): Promise<SignalSubmitResult> {
  await outboxDb.enqueueSignal(payload, nowMs);
  const connected = await connectivityWatcher.isConnected();
  const authed = typeof apiClient.hasAccessToken === 'function' ? apiClient.hasAccessToken() : true;
  if (!connected || !authed) {
    return { delivered: false, queued: true };
  }
  const res = await apiClient.submitBystanderSignal(payload);
  if (res.ok) {
    await outboxDb.markSignalSent(payload.idempotency_key);
    return { delivered: true, queued: false, deduplicated: Boolean(res.deduplicated) };
  }
  if (isPermanentRejection(res.status)) {
    await outboxDb.markSignalDropped(payload.idempotency_key);
    return { delivered: false, queued: false, dropped: true, error: res.error };
  }
  return { delivered: false, queued: true, error: res.error };
}
