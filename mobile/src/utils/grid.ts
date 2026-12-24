import type { PublicEvacuationAdvisory, PublicEvacuationCell } from '../api/apiClient';
import type { LocationSource } from './location';

/**
 * 250m × 250m grid utilities mirrored 1:1 from server/src/lib/geo.js
 * so mobile preemptive evacuation matching aligns identically with Phase 3 forecasts.
 */

const EARTH_RADIUS_M = 6_371_000;
export const LAT_DEG_PER_250M = 0.25 / 111.32;
export const LNG_DEG_PER_250M = 0.25 / (111.32 * Math.cos((22.3 * Math.PI) / 180));
export const ADVISORY_MARGIN_M = 100;

export interface GridCell {
  ix: number;
  iy: number;
  cLat: number;
  cLng: number;
  gridId: string;
  bounds: [[number, number], [number, number]];
}

export function gridCellFromIndices(ix: number, iy: number): GridCell {
  const minLat = ix * LAT_DEG_PER_250M;
  const minLng = iy * LNG_DEG_PER_250M;
  const maxLat = (ix + 1) * LAT_DEG_PER_250M;
  const maxLng = (iy + 1) * LNG_DEG_PER_250M;
  const gridLat = minLat + LAT_DEG_PER_250M / 2;
  const gridLng = minLng + LNG_DEG_PER_250M / 2;
  const cLat = Number(gridLat.toFixed(5));
  const cLng = Number(gridLng.toFixed(5));
  return {
    ix,
    iy,
    cLat,
    cLng,
    gridId: `grid_${cLat}_${cLng}`,
    bounds: [
      [Number(minLat.toFixed(6)), Number(minLng.toFixed(6))],
      [Number(maxLat.toFixed(6)), Number(maxLng.toFixed(6))],
    ],
  };
}

export function getGridCell(lat: number, lng: number): GridCell {
  const ix = Math.floor(lat / LAT_DEG_PER_250M);
  const iy = Math.floor(lng / LNG_DEG_PER_250M);
  return gridCellFromIndices(ix, iy);
}

export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const sLat = Math.sin(dLat / 2);
  const sLng = Math.sin(dLng / 2);
  const a = sLat * sLat + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * sLng * sLng;
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Shortest distance in metres from a point to a 250m cell bounding box (0 if inside).
 */
export function distanceToCellBoundsMeters(
  lat: number,
  lng: number,
  bounds: [[number, number], [number, number]],
): number {
  const [minLat, minLng] = bounds[0];
  const [maxLat, maxLng] = bounds[1];
  const clampedLat = Math.max(minLat, Math.min(maxLat, lat));
  const clampedLng = Math.max(minLng, Math.min(maxLng, lng));
  if (clampedLat === lat && clampedLng === lng) return 0;
  return haversineMeters(lat, lng, clampedLat, clampedLng);
}

export function advisoryDismissKey(disasterId: string, gridId: string): string {
  return `${disasterId}:${gridId}`;
}

export interface MatchedEvacuationAdvisory {
  advisory: PublicEvacuationAdvisory;
  cell: PublicEvacuationCell;
  distanceMeters: number;
}

/**
 * Determine whether the citizen's current GPS falls inside or within 100m of an
 * active, non-expired, non-dismissed +15m emerging cell (FR-9.5).
 * Silently returns null when locationSource === 'fallback' (GPS denied).
 */
export function matchEvacuationAdvisory(
  advisories: PublicEvacuationAdvisory[],
  location: { lat: number; lng: number },
  locationSource: LocationSource,
  dismissedKeys: Set<string>,
  nowMs: number = Date.now(),
): MatchedEvacuationAdvisory | null {
  if (locationSource === 'fallback') return null;
  if (!Array.isArray(advisories) || advisories.length === 0) return null;

  const userCell = getGridCell(location.lat, location.lng);
  let best: MatchedEvacuationAdvisory | null = null;

  for (const adv of advisories) {
    if (!adv || !adv.disaster_id || nowMs > adv.expires_at) continue;
    if (adv.confidence !== 'MEDIUM' && adv.confidence !== 'HIGH') continue;
    for (const cell of adv.emerging_cells || []) {
      if (dismissedKeys.has(advisoryDismissKey(adv.disaster_id, cell.grid_id))) continue;
      const dist = cell.grid_id === userCell.gridId
        ? 0
        : distanceToCellBoundsMeters(location.lat, location.lng, cell.bounds);
      if (dist <= ADVISORY_MARGIN_M) {
        if (!best || dist < best.distanceMeters) {
          best = { advisory: adv, cell, distanceMeters: dist };
        }
      }
    }
  }

  return best;
}
