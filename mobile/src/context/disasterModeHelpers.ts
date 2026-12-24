import { severityRank } from '../utils/severity';

export interface DisasterLike {
  id: string;
  active?: boolean;
  lat: number;
  lng: number;
  radius_km: number;
  severity?: number | string | null;
  started_at?: number | null;
}

export interface LovedOneAlertLike {
  id: string;
  disaster: { id: string };
}

/** Great-circle distance in km (Haversine) — mirrors server lib/geo.js. */
export function withinRadiusKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
  radiusKm: number,
): boolean {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) *
      Math.cos((b.lat * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s)) <= radiusKm;
}

/**
 * Pure computation of `inDisasterZone` and the highest-priority unacknowledged
 * `activeDisaster` driving the blocking Disaster-Mode Gate.
 */
export function computeDisasterGate<T extends DisasterLike>(
  disasters: T[],
  location: { lat: number; lng: number },
  ackIds: Set<string>,
  serverFlaggedIds: Set<string>,
): { inDisasterZone: boolean; activeDisaster: T | null } {
  const inDisasterZone = disasters.some(
    (d) =>
      d.active !== false &&
      (serverFlaggedIds.has(d.id) || withinRadiusKm(location, d, d.radius_km)),
  );
  const candidates = disasters.filter(
    (d) =>
      d.active !== false &&
      !ackIds.has(d.id) &&
      (serverFlaggedIds.has(d.id) || withinRadiusKm(location, d, d.radius_km)),
  );
  if (candidates.length === 0) {
    return { inDisasterZone, activeDisaster: null };
  }
  candidates.sort(
    (a, b) =>
      severityRank(b.severity) - severityRank(a.severity) ||
      (b.started_at ?? 0) - (a.started_at ?? 0),
  );
  return { inDisasterZone, activeDisaster: candidates[0] ?? null };
}

/**
 * Pure state transition for Socket.IO `disaster_deactivated` ({ id }).
 * Removes the deactivated disaster from active tracking and loved-one alerts;
 * safely ignores null/missing id payloads.
 */
export function applyDisasterDeactivated<
  T extends DisasterLike,
  L extends LovedOneAlertLike,
>(params: {
  disasters: T[];
  serverFlaggedIds: Set<string>;
  lovedOneAlerts: L[];
  payload: { id?: string | null } | null | undefined;
}): {
  disasters: T[];
  serverFlaggedIds: Set<string>;
  lovedOneAlerts: L[];
  changed: boolean;
} {
  const id = typeof params.payload?.id === 'string' && params.payload.id.trim()
    ? params.payload.id
    : null;
  if (!id) {
    return {
      disasters: params.disasters,
      serverFlaggedIds: params.serverFlaggedIds,
      lovedOneAlerts: params.lovedOneAlerts,
      changed: false,
    };
  }

  const nextFlagged = new Set(params.serverFlaggedIds);
  const hadFlag = nextFlagged.delete(id);
  const nextDisasters = params.disasters.filter((d) => d.id !== id);
  const nextAlerts = params.lovedOneAlerts.filter((a) => a.disaster.id !== id);
  const changed =
    hadFlag ||
    nextDisasters.length !== params.disasters.length ||
    nextAlerts.length !== params.lovedOneAlerts.length;

  return {
    disasters: nextDisasters,
    serverFlaggedIds: nextFlagged,
    lovedOneAlerts: nextAlerts,
    changed,
  };
}

/**
 * Non-blocking handler for Socket.IO `missing_alert` ({ ids: string[] }).
 * Triggers a best-effort refresh without throwing or interrupting the gate.
 */
export function handleMissingAlertPayload(
  payload: { ids?: unknown } | null | undefined,
  onRefresh: () => Promise<void> | void,
): { ids: string[]; triggeredRefresh: boolean } {
  const raw = Array.isArray(payload?.ids) ? payload.ids : [];
  const ids = raw.filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (ids.length === 0) {
    return { ids: [], triggeredRefresh: false };
  }
  try {
    const maybePromise = onRefresh();
    if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
      (maybePromise as Promise<void>).catch(() => {});
    }
  } catch {
    /* non-blocking */
  }
  return { ids, triggeredRefresh: true };
}
