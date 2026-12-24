import { reactive } from 'vue';

/**
 * Scoped reactive overlay state for authenticated `/gov` Leaflet map layers
 * (Timeline replay contours + +15m/+30m spatiotemporal forecast contours & drift vector).
 *
 * Security / Privacy invariant:
 *   - Stores ZERO citizen PII (only aggregate 250m grid bounds, scores, and bearings).
 *   - LeafletMap.vue renders these layers ONLY when `route.path === '/gov' && overlay.active === true`.
 *   - DangerZoneSidebar.vue calls `clearGovOverlay()` in `onUnmounted()`.
 */
const state = reactive({
  active: false,
  mode: 'live', // 'live' | 'replay' | 'forecast'
  horizonMin: 15,
  replayLabel: '',
  replayCells: [],
  forecastCells: [],
  migrationVector: null,
  centroid: null,
});

export function setReplayOverlay({ cells = [], label = '', centroid = null } = {}) {
  state.active = true;
  state.mode = 'replay';
  state.replayLabel = label;
  state.replayCells = Array.isArray(cells) ? cells : [];
  state.forecastCells = [];
  state.migrationVector = null;
  state.centroid = centroid;
}

export function setForecastOverlay({ cells = [], horizonMin = 15, migrationVector = null, centroid = null } = {}) {
  state.active = true;
  state.mode = 'forecast';
  state.horizonMin = horizonMin;
  state.replayLabel = '';
  state.replayCells = [];
  state.forecastCells = Array.isArray(cells) ? cells : [];
  state.migrationVector = migrationVector;
  state.centroid = centroid;
}

export function clearGovOverlay() {
  state.active = false;
  state.mode = 'live';
  state.horizonMin = 15;
  state.replayLabel = '';
  state.replayCells = [];
  state.forecastCells = [];
  state.migrationVector = null;
  state.centroid = null;
}

export function useGovForecastOverlay() {
  return {
    overlay: state,
    setReplayOverlay,
    setForecastOverlay,
    clearGovOverlay,
  };
}
