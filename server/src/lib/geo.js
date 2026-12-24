'use strict';

/**
 * Geo utilities implemented from scratch for MongoDB and Azure Cosmos DB.
 * Uses latitude/longitude bounding boxes plus exact Haversine distance checks.
 * No geospatial database extension or external package is required.
 */

const EARTH_RADIUS_KM = 6371;

// 250m grid size in degrees (Hong Kong reference latitude ≈ 22.3°N).
// Shared one-way by heatmapEngine.js, dangerZones.js, and reportStore.js.
const LAT_DEG_PER_250M = 0.25 / 111.32;
const LNG_DEG_PER_250M = 0.25 / (111.32 * Math.cos((22.3 * Math.PI) / 180));

/**
 * Construct a deterministic 250m × 250m grid cell directly from integer grid indices (ix, iy).
 * Computing neighbors via integer offsets (ix + dLat, iy + dLng) guarantees zero floating-point
 * boundary drift between `getGridCell()` and `getNeighborhoodGridIds()`.
 */
function gridCellFromIndices(ix, iy) {
  const minLat = ix * LAT_DEG_PER_250M;
  const minLng = iy * LNG_DEG_PER_250M;
  const maxLat = (ix + 1) * LAT_DEG_PER_250M;
  const maxLng = (iy + 1) * LNG_DEG_PER_250M;
  const gridLat = minLat + (LAT_DEG_PER_250M / 2);
  const gridLng = minLng + (LNG_DEG_PER_250M / 2);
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

/**
 * Snap a (lat, lng) coordinate to its deterministic 250m × 250m grid cell.
 * @param {number} lat
 * @param {number} lng
 * @returns {{ ix: number, iy: number, cLat: number, cLng: number, gridId: string, bounds: [[number, number], [number, number]] }}
 */
function getGridCell(lat, lng) {
  const ix = Math.floor(lat / LAT_DEG_PER_250M);
  const iy = Math.floor(lng / LNG_DEG_PER_250M);
  return gridCellFromIndices(ix, iy);
}

/**
 * Return the 9 deterministic 250m × 250m grid_ids forming the 3×3 neighborhood
 * centered on (lat, lng) using exact integer grid indices (zero float drift, zero $near).
 * @param {number} lat
 * @param {number} lng
 * @returns {string[]}
 */
function getNeighborhoodGridIds(lat, lng) {
  const ix = Math.floor(lat / LAT_DEG_PER_250M);
  const iy = Math.floor(lng / LNG_DEG_PER_250M);
  const ids = [];
  for (let dLat = -1; dLat <= 1; dLat++) {
    for (let dLng = -1; dLng <= 1; dLng++) {
      ids.push(gridCellFromIndices(ix + dLat, iy + dLng).gridId);
    }
  }
  return ids;
}

/**
 * Convert degrees to radians.
 * @param {number} deg
 * @returns {number}
 */
function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle distance between two points in kilometres (Haversine formula).
 * @param {number} lat1
 * @param {number} lng1
 * @param {number} lat2
 * @param {number} lng2
 * @returns {number} distance in km
 */
function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const a =
    sinLat * sinLat +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      sinLng *
      sinLng;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Whether `point` is within `radiusKm` of `center`.
 * @param {{lat:number,lng:number}} point
 * @param {{lat:number,lng:number}} center
 * @param {number} radiusKm
 * @returns {boolean}
 */
function isWithinRadius(point, center, radiusKm) {
  const distance = haversineKm(point.lat, point.lng, center.lat, center.lng);
  return distance <= radiusKm;
}

module.exports = {
  EARTH_RADIUS_KM,
  LAT_DEG_PER_250M,
  LNG_DEG_PER_250M,
  gridCellFromIndices,
  getGridCell,
  getNeighborhoodGridIds,
  haversineKm,
  isWithinRadius,
};
