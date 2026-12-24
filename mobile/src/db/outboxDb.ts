import * as SQLite from 'expo-sqlite';
import type { PendingReport, BystanderSignalPayload } from '../api/apiClient';

/**
 * Local durable outbox backed by Expo SQLite.
 *
 * The never-lose-a-report invariant relies on this: every report is written
 * here before any delivery attempt, and only removed/marked once delivered.
 */

export type OutboxStatus = 'pending' | 'sent' | 'relayed';

export interface OutboxRow {
  id: string;
  payload: PendingReport;
  status: OutboxStatus;
  relay_peer_id: string | null;
  created_at: number;
  updated_at: number;
}

/** Hard cap on outbox rows (C3). Only DELIVERED rows are ever evicted to stay
 *  under it — a pending (undelivered) report is never dropped. */
const MAX_ROWS = 200;

/** Bystander signals expire after 10 minutes so stale offline taps never pollute
 *  the live 3-minute frontline fusion window (FR-9.3 / NFR-SEC-07). */
export const SIGNAL_OUTBOX_TTL_MS = 10 * 60 * 1000;

export interface SignalOutboxRow {
  id: string;
  payload: BystanderSignalPayload;
  status: 'pending' | 'sent';
  created_at: number;
  expires_at: number;
}

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = SQLite.openDatabaseAsync('outbox.db').then(async (db) => {
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS outbox (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          status TEXT DEFAULT 'pending',
          relay_peer_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mesh_relays (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          signature TEXT NOT NULL,
          status TEXT DEFAULT 'pending',
          from_peer_id TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS signal_outbox (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          status TEXT DEFAULT 'pending',
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
      `);
      return db;
    });
  }
  return dbPromise;
}

interface RawRow {
  id: string;
  payload: string;
  status: OutboxStatus;
  relay_peer_id: string | null;
  created_at: number;
  updated_at: number;
}

function toRow(raw: RawRow): OutboxRow {
  return {
    id: raw.id,
    payload: JSON.parse(raw.payload) as PendingReport,
    status: raw.status,
    relay_peer_id: raw.relay_peer_id,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
  };
}

/**
 * Insert a report as pending. Idempotent: a duplicate id is ignored.
 */
export async function enqueue(report: PendingReport): Promise<void> {
  try {
    const db = await getDb();
    const now = Date.now();
    await db.runAsync(
      `INSERT OR IGNORE INTO outbox (id, payload, status, relay_peer_id, created_at, updated_at)
       VALUES (?, ?, 'pending', NULL, ?, ?)`,
      [report.id, JSON.stringify(report), report.created_at || now, now]
    );
    // Bound the table: evict the OLDEST delivered rows (sent/relayed) beyond the
    // cap. Pending rows are never touched, so the never-lose invariant holds.
    await db.runAsync(
      `DELETE FROM outbox WHERE id IN (
         SELECT id FROM outbox WHERE status != 'pending' ORDER BY updated_at DESC
         LIMIT -1 OFFSET ?
       )`,
      [MAX_ROWS]
    );
  } catch (err) {
    console.error('[outboxDb.enqueue] failed to enqueue report:', err);
    throw err;
  }
}

/**
 * Return all reports still awaiting delivery.
 */
export async function getPending(): Promise<PendingReport[]> {
  try {
    const db = await getDb();
    const rows = await db.getAllAsync<RawRow>(
      `SELECT * FROM outbox WHERE status = 'pending' ORDER BY created_at ASC`
    );
    return rows.map((r) => JSON.parse(r.payload) as PendingReport);
  } catch (err) {
    console.error('[outboxDb.getPending] failed to read pending reports:', err);
    return [];
  }
}

/**
 * Fetch a single report payload by id (or null if absent).
 */
export async function getById(id: string): Promise<PendingReport | null> {
  try {
    const db = await getDb();
    const row = await db.getFirstAsync<RawRow>(
      `SELECT * FROM outbox WHERE id = ?`,
      [id]
    );
    return row ? (JSON.parse(row.payload) as PendingReport) : null;
  } catch (err) {
    console.error('[outboxDb.getById] failed to read report:', err);
    return null;
  }
}

/**
 * Mark a report as delivered over the internet.
 */
export async function markSent(id: string): Promise<void> {
  try {
    const db = await getDb();
    await db.runAsync(
      `UPDATE outbox SET status = 'sent', updated_at = ? WHERE id = ?`,
      [Date.now(), id]
    );
  } catch (err) {
    console.error('[outboxDb.markSent] failed to mark sent:', err);
    throw err;
  }
}

/**
 * Mark a report as relayed via a mesh peer.
 */
export async function markRelayed(id: string, peerId: string): Promise<void> {
  try {
    const db = await getDb();
    await db.runAsync(
      `UPDATE outbox SET status = 'relayed', relay_peer_id = ?, updated_at = ? WHERE id = ?`,
      [peerId, Date.now(), id]
    );
  } catch (err) {
    console.error('[outboxDb.markRelayed] failed to mark relayed:', err);
    throw err;
  }
}

export interface MeshRelayRow {
  id: string;
  payload: PendingReport;
  signature: string;
  status: string;
  from_peer_id: string;
}

export async function enqueueMeshRelay(report: PendingReport, peerId: string, signature: string): Promise<void> {
  try {
    const db = await getDb();
    const now = Date.now();
    await db.runAsync(
      `INSERT OR IGNORE INTO mesh_relays (id, payload, signature, status, from_peer_id, created_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
      [report.id, JSON.stringify(report), signature, peerId, now]
    );
  } catch (err) {
    console.error('[outboxDb.enqueueMeshRelay] failed:', err);
  }
}

export async function getPendingMeshRelays(): Promise<MeshRelayRow[]> {
  try {
    const db = await getDb();
    const rows = await db.getAllAsync<{ id: string; payload: string; signature: string; status: string; from_peer_id: string }>(
      `SELECT * FROM mesh_relays WHERE status = 'pending' ORDER BY created_at ASC`
    );
    return rows.map((r) => ({
      id: r.id,
      payload: JSON.parse(r.payload) as PendingReport,
      signature: r.signature,
      status: r.status,
      from_peer_id: r.from_peer_id
    }));
  } catch (err) {
    console.error('[outboxDb.getPendingMeshRelays] failed:', err);
    return [];
  }
}

export async function markMeshRelaysSent(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    const db = await getDb();
    const placeholders = ids.map(() => '?').join(',');
    await db.runAsync(
      `UPDATE mesh_relays SET status = 'sent' WHERE id IN (${placeholders})`,
      ids
    );
  } catch (err) {
    console.error('[outboxDb.markMeshRelaysSent] failed:', err);
  }
}

/**
 * Return every row (any status) — used for diagnostics / pending counts.
 */
export async function getAll(): Promise<OutboxRow[]> {
  try {
    const db = await getDb();
    const rows = await db.getAllAsync<RawRow>(
      `SELECT * FROM outbox ORDER BY created_at DESC`
    );
    return rows.map(toRow);
  } catch (err) {
    console.error('[outboxDb.getAll] failed to read outbox:', err);
    return [];
  }
}

/**
 * Enqueue a bystander hazard signal with a strict 10-minute expiry TTL (FR-9.3).
 */
export async function enqueueSignal(
  payload: BystanderSignalPayload,
  nowMs: number = Date.now(),
): Promise<void> {
  try {
    const db = await getDb();
    const expiresAt = nowMs + SIGNAL_OUTBOX_TTL_MS;
    await db.runAsync(
      `INSERT OR IGNORE INTO signal_outbox (id, payload, status, created_at, expires_at)
       VALUES (?, ?, 'pending', ?, ?)`,
      [payload.idempotency_key, JSON.stringify(payload), nowMs, expiresAt],
    );
  } catch (err) {
    console.error('[outboxDb.enqueueSignal] failed:', err);
    throw err;
  }
}

/**
 * Purge expired signals and return remaining pending signals in FIFO order.
 */
export async function getPendingSignals(nowMs: number = Date.now()): Promise<SignalOutboxRow[]> {
  try {
    const db = await getDb();
    await db.runAsync(`DELETE FROM signal_outbox WHERE status = 'pending' AND expires_at <= ?`, [nowMs]);
    const rows = await db.getAllAsync<{
      id: string; payload: string; status: 'pending' | 'sent'; created_at: number; expires_at: number;
    }>(
      `SELECT * FROM signal_outbox WHERE status = 'pending' AND expires_at > ? ORDER BY created_at ASC`,
      [nowMs],
    );
    return rows.map((r) => ({
      id: r.id,
      payload: JSON.parse(r.payload) as BystanderSignalPayload,
      status: r.status,
      created_at: r.created_at,
      expires_at: r.expires_at,
    }));
  } catch (err) {
    console.error('[outboxDb.getPendingSignals] failed:', err);
    return [];
  }
}

export async function markSignalSent(id: string): Promise<void> {
  try {
    const db = await getDb();
    await db.runAsync(`UPDATE signal_outbox SET status = 'sent' WHERE id = ?`, [id]);
  } catch (err) {
    console.error('[outboxDb.markSignalSent] failed:', err);
  }
}

export async function markSignalDropped(id: string): Promise<void> {
  try {
    const db = await getDb();
    await db.runAsync(`DELETE FROM signal_outbox WHERE id = ?`, [id]);
  } catch (err) {
    console.error('[outboxDb.markSignalDropped] failed:', err);
  }
}

export const outboxDb = {
  enqueue,
  getPending,
  getById,
  markSent,
  markRelayed,
  getAll,
  enqueueMeshRelay,
  getPendingMeshRelays,
  markMeshRelaysSent,
  enqueueSignal,
  getPendingSignals,
  markSignalSent,
  markSignalDropped,
};
