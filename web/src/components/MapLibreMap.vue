<script setup>
import { ref, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { useRoute } from 'vue-router';
import { Map as MapLibreGLMap, NavigationControl, LngLatBounds, setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import { ColumnLayer, PathLayer, PolygonLayer, ScatterplotLayer } from '@deck.gl/layers';
import { Box, Building2, Layers, ShieldPlus, X } from 'lucide-vue-next';
import { STATUS_COLOR_VIVID, STATUS_LABEL } from '../iconography.js';
import { useGovForecastOverlay } from '../composables/useGovForecastOverlay.js';
import { fetchHkBuildings, fetchHkOfficialShelters } from '../api.js';
import {
  extractPrimaryOuterRing,
  findActiveDangerGridForBuilding,
  estimateBuildingFloors,
  assignReportsToBuildings,
  pointInPolygon,
} from '../lib/building3d.js';

// Ensure MapLibre v6 Web Worker resolves reliably in both Vite dev (monorepo hoisted node_modules) and production build
setWorkerUrl(maplibreWorkerUrl);

const OPENFREEMAP_TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
const LANDSD_HK_TC_LABEL_URL =
  'https://mapapi.hkmapservice.gov.hk/gs/api/v1.0.0/xyz/label/hk/tc/WGS84/{z}/{x}/{y}.png';

// Default camera: Hong Kong (Victoria Harbour / Central & Kowloon)
const HK_DEFAULT_CENTER = [114.1694, 22.3027];
const HK_DEFAULT_ZOOM = 14.2;
const HK_DEFAULT_PITCH = 52;
const HK_DEFAULT_BEARING = -18;

const LAT_DEG_PER_250M = 0.25 / 111.32;
const LNG_DEG_PER_250M = 0.25 / (111.32 * Math.cos((22.3 * Math.PI) / 180));

const props = defineProps({
  reports:          { type: Array, default: () => [] },
  disasters:        { type: Array, default: () => [] },
  shelters:         { type: Array, default: () => [] },
  heatmapData:      { type: Array, default: () => [] },
  gridCells:        { type: Array, default: () => [] },
  inferredStates:   { type: Array, default: () => [] },
  showHeatmap:      { type: Boolean, default: false },
  showGridOverlay:  { type: Boolean, default: false },
  selectedGridId:   { type: String, default: '' },
  layers:           { type: Object, default: null },
  // Optional 3D / basemap toggles (safe defaults; preserves LeafletMap.vue contract)
  show3dBuildings:      { type: Boolean, default: true },
  showHkLabels:         { type: Boolean, default: true },
  show3dSosColumns:     { type: Boolean, default: true },
  offlineFallback:      { type: Boolean, default: false },
  showOfficialShelters: { type: Boolean, default: false },
  showCsdiBuildings:    { type: Boolean, default: false },
});

// Matches LeafletMap.vue emit signatures 100%:
// - markerClick(reportId: string)
// - gridClick(gridId: string)
// - move({ lat: number, lng: number })
const emit = defineEmits(['markerClick', 'move', 'gridClick', 'buildingClick']);

const mapEl = ref(null);
const route = useRoute();
const { overlay: govOverlay } = useGovForecastOverlay();

const basemapDegraded = ref(false);
const labelsDegraded = ref(false);
const webglError = ref('');
const hoverInfo = ref(null);
const is3dMode = ref(true);
const activeBuildingDrawer = ref(null);
const officialSheltersOn = ref(props.showOfficialShelters);
const csdiBuildingsOn = ref(props.showCsdiBuildings);
const officialSheltersData = ref([]);
const csdiBuildingsData = ref([]);
const hkGeoStatus = ref({ shelters: '', buildings: '' });

let map = null;
let deckOverlay = null;
let lastDeckSosClickAt = 0;
let lastDeckBuildingClickAt = 0;
let csdiFetchSeq = 0;
let csdiDebounceTimer = null;

function normalizeCsdiFeature(f, idx = 0) {
  const ring = extractPrimaryOuterRing(f?.geometry);
  if (ring.length < 3) return null;
  const p = f.properties || {};
  return {
    key: `csdi-${p.csuid || idx}`,
    source: 'csdi',
    csuid: p.csuid || '',
    name_tc: p.name_tc || '',
    name_en: p.name_en || '',
    district: p.district || '',
    height_m: p.height_m ?? null,
    floors: p.floors ?? null,
    building_type: p.building_type || 'Building',
    ring,
  };
}

function handleBuildingPicked(building, x, y) {
  if (!building || !Array.isArray(building.ring) || building.ring.length < 3) return;
  const activeGrid = findActiveDangerGridForBuilding(building.ring, props.gridCells);
  if (!activeGrid) {
    const meta = estimateBuildingFloors(building);
    const title = building.name_tc || building.name_en || 'Unnamed Building';
    hoverInfo.value = {
      x: Number(x) || 24,
      y: Number(y) || 24,
      source: 'csdi-building',
      title,
      badge: `${building.source === 'csdi' ? 'CSDI' : 'OPENFREEMAP'} · ${meta.label}`,
      color: '#52525b',
      lines: [
        building.name_en && building.name_tc ? building.name_en : '',
        'No active zone alerts',
      ].filter(Boolean),
    };
    return;
  }

  // Build deduplicated candidate list (all loaded CSDI buildings + clicked building if OpenFreeMap)
  const candidates = [];
  const seenKeys = new Set();
  for (let i = 0; i < csdiBuildingsData.value.length; i += 1) {
    const nb = normalizeCsdiFeature(csdiBuildingsData.value[i], i);
    if (nb && !seenKeys.has(nb.key)) {
      seenKeys.add(nb.key);
      candidates.push(nb);
    }
  }
  if (!seenKeys.has(building.key)) {
    candidates.push(building);
  }

  const assignedMap = assignReportsToBuildings(props.reports, candidates, 35);
  const matchedReports = assignedMap.get(building.key) || [];
  hoverInfo.value = null;
  emit('buildingClick', {
    building,
    activeGrid,
    reports: matchedReports,
  });
}
let resizeObserver = null;
let rafResizeId = null;
let hasFittedOnce = false;

function hexToRgba(hex, alpha = 230) {
  const clean = String(hex || '#ef4444').replace('#', '');
  if (clean.length !== 6) return [239, 68, 68, alpha];
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
    alpha,
  ];
}

function gridIdFor(lat, lng) {
  const minLat = Math.floor(lat / LAT_DEG_PER_250M) * LAT_DEG_PER_250M;
  const minLng = Math.floor(lng / LNG_DEG_PER_250M) * LNG_DEG_PER_250M;
  const cLat = Number((minLat + LAT_DEG_PER_250M / 2).toFixed(5));
  const cLng = Number((minLng + LNG_DEG_PER_250M / 2).toFixed(5));
  return `grid_${cLat}_${cLng}`;
}

function urgencyRank(status) {
  switch (status) {
    case 'need_help':           return 5;
    case 'injured':             return 5;
    case 'verified_missing':    return 4;
    case 'missing':             return 4;
    case 'awaiting_response':   return 3;
    case 'potentially_missing': return 3;
    case 'deceased':            return 2;
    case 'rescued':             return 1;
    case 'safe':                return 0;
    default:                    return 1;
  }
}

function sosColumnColor(status) {
  switch (status) {
    case 'need_help':
    case 'injured':
      return [239, 68, 68, 235];
    case 'verified_missing':
    case 'missing':
      return [249, 115, 22, 230];
    case 'awaiting_response':
    case 'potentially_missing':
      return [245, 158, 11, 225];
    case 'rescued':
      return [56, 189, 248, 220];
    case 'safe':
      return [34, 197, 94, 200];
    case 'deceased':
      return [148, 163, 184, 210];
    default:
      return hexToRgba(STATUS_COLOR_VIVID[status] || '#ef4444', 220);
  }
}

function floorBadgeHex(reports) {
  if (reports.some((r) => ['need_help', 'injured', 'awaiting_response'].includes(r.status))) return '#ef4444';
  if (reports.some((r) => ['missing', 'potentially_missing', 'verified_missing'].includes(r.status))) return '#f59e0b';
  if (reports.some((r) => r.status === 'rescued')) return '#38bdf8';
  return '#22c55e';
}

/** Build GeoJSON FeatureCollection for native MapLibre heatmap layer (parity with LeafletMap.vue). */
function buildHeatmapGeoJson() {
  const features = [];
  if (!props.showHeatmap) return { type: 'FeatureCollection', features };

  const clearedGridIds = new Set(
    (props.gridCells || []).filter((g) => g.status === 'CLEARED').map((g) => g.grid_id)
  );

  if (Array.isArray(props.reports) && props.reports.length > 0) {
    for (const r of props.reports) {
      const lat = r.fuzzy_lat ?? r.lat;
      const lng = r.fuzzy_lng ?? r.lng;
      if (typeof lat !== 'number' || typeof lng !== 'number') continue;
      if (r.status === 'rescued' || r.status === 'deceased') continue;
      if (clearedGridIds.has(gridIdFor(lat, lng))) continue;

      let intensity = 0.25;
      if (r.reported_by === 'family') intensity = 0.78;
      else if (['need_help', 'injured'].includes(r.status)) intensity = 0.95;
      else if (['missing', 'awaiting_response', 'potentially_missing', 'verified_missing'].includes(r.status)) intensity = 0.65;
      else if (r.status === 'safe') intensity = 0.20;

      features.push({
        type: 'Feature',
        properties: { weight: intensity },
        geometry: { type: 'Point', coordinates: [lng, lat] },
      });
    }
    for (const s of (props.inferredStates || [])) {
      if (s.status !== 'HIGH_RISK_MISSING') continue;
      if (typeof s.lat !== 'number' || typeof s.lng !== 'number') continue;
      if (clearedGridIds.has(gridIdFor(s.lat, s.lng))) continue;
      features.push({
        type: 'Feature',
        properties: { weight: 0.65 },
        geometry: { type: 'Point', coordinates: [s.lng, s.lat] },
      });
    }
  } else if (Array.isArray(props.heatmapData) && props.heatmapData.length > 0) {
    for (const p of props.heatmapData) {
      if (typeof p.lat !== 'number' || typeof p.lng !== 'number') continue;
      features.push({
        type: 'Feature',
        properties: { weight: Math.min(1, Math.max(0.15, (p.weight || 10) / 50)) },
        geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
      });
    }
  }

  return { type: 'FeatureCollection', features };
}

/**
 * Local dark tactical MapLibre style JSON.
 * Always initializes immediately even when external tile servers are offline.
 */
function buildStyleSpec(offline = false) {
  const sources = {
    'rs-heatmap-source': {
      type: 'geojson',
      data: buildHeatmapGeoJson(),
    },
  };
  const layers = [
    {
      id: 'eoc-dark-background',
      type: 'background',
      paint: { 'background-color': '#090f1d' },
    },
  ];

  if (!offline) {
    sources.openmaptiles = {
      type: 'vector',
      url: OPENFREEMAP_TILEJSON_URL,
      attribution: '© OpenFreeMap · © OpenMapTiles · © OpenStreetMap contributors',
    };

    sources['hk-landsd-labels'] = {
      type: 'raster',
      tiles: [LANDSD_HK_TC_LABEL_URL],
      tileSize: 256,
      maxzoom: 20,
      attribution: '© 香港特別行政區政府地政總署 Lands Department, HKSAR',
    };

    layers.push(
      {
        id: 'water',
        type: 'fill',
        source: 'openmaptiles',
        'source-layer': 'water',
        paint: { 'fill-color': '#0d1b2e' },
      },
      {
        id: 'landcover-park',
        type: 'fill',
        source: 'openmaptiles',
        'source-layer': 'park',
        paint: { 'fill-color': '#0f2224', 'fill-opacity': 0.55 },
      },
      {
        id: 'landuse-urban',
        type: 'fill',
        source: 'openmaptiles',
        'source-layer': 'landuse',
        paint: { 'fill-color': '#111a2c', 'fill-opacity': 0.45 },
      },
      {
        id: 'roads-minor',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'transportation',
        filter: ['match', ['get', 'class'], ['motorway', 'trunk', 'primary'], false, true],
        paint: {
          'line-color': '#1e293b',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.4, 16, 2.2],
        },
      },
      {
        id: 'roads-major',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'transportation',
        filter: ['match', ['get', 'class'], ['motorway', 'trunk', 'primary'], true, false],
        paint: {
          'line-color': '#334155',
          'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.8, 16, 3.6],
        },
      },
      {
        id: 'buildings-2d-footprint',
        type: 'fill',
        source: 'openmaptiles',
        'source-layer': 'building',
        minzoom: 11,
        paint: { 'fill-color': '#172236', 'fill-opacity': 0.7 },
      },
      {
        id: 'buildings-3d-extrusion',
        type: 'fill-extrusion',
        source: 'openmaptiles',
        'source-layer': 'building',
        minzoom: 12,
        layout: {
          visibility: props.show3dBuildings && is3dMode.value ? 'visible' : 'none',
        },
        paint: {
          'fill-extrusion-color': [
            'interpolate',
            ['linear'],
            ['coalesce', ['get', 'render_height'], ['get', 'height'], 18],
            0,   '#1a2639',
            40,  '#22334d',
            100, '#2c4263',
            200, '#3b5882',
            350, '#4f73a6',
          ],
          'fill-extrusion-height': [
            'interpolate',
            ['linear'],
            ['zoom'],
            12, 0,
            12.6, ['coalesce', ['get', 'render_height'], ['get', 'height'], 18],
          ],
          'fill-extrusion-base': [
            'coalesce',
            ['get', 'render_min_height'],
            ['get', 'min_height'],
            0,
          ],
          'fill-extrusion-opacity': 0.86,
          'fill-extrusion-vertical-gradient': true,
        },
      },
      {
        id: 'hk-landsd-tc-labels',
        type: 'raster',
        source: 'hk-landsd-labels',
        layout: {
          visibility: props.showHkLabels ? 'visible' : 'none',
        },
        paint: {
          'raster-opacity': 0.92,
          'raster-contrast': 0.15,
          'raster-brightness-min': 0.08,
        },
      }
    );
  }

  // Native KDE-style Heatmap Layer (works both online & offline)
  layers.push({
    id: 'rs-heatmap-layer',
    type: 'heatmap',
    source: 'rs-heatmap-source',
    layout: {
      visibility: props.showHeatmap ? 'visible' : 'none',
    },
    paint: {
      'heatmap-weight': ['coalesce', ['get', 'weight'], 0.5],
      'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 10, 0.8, 16, 2.2],
      'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 10, 18, 15, 32],
      'heatmap-opacity': 0.72,
      'heatmap-color': [
        'interpolate',
        ['linear'],
        ['heatmap-density'],
        0.0,  'rgba(29, 78, 216, 0)',
        0.15, '#1d4ed8',
        0.32, '#06b6d4',
        0.50, '#22c55e',
        0.68, '#eab308',
        0.84, '#f97316',
        1.0,  '#dc2626',
      ],
    },
  });

  return {
    version: 8,
    name: 'Report Safe HK EOC Dark 3D',
    sources,
    layers,
  };
}

function buildFloorBuckets(reports) {
  const byFloor = new Map();
  for (const r of reports) {
    if (typeof r.floor_num !== 'number') continue;
    const f = byFloor.get(r.floor_num) || {
      floor_num: r.floor_num,
      label: r.floor || (r.floor_num === 0 ? 'G/F' : `${r.floor_num}/F`),
      reports: [],
    };
    f.reports.push(r);
    byFloor.set(r.floor_num, f);
  }
  return [...byFloor.values()]
    .sort((a, b) => b.floor_num - a.floor_num)
    .map((fb) => ({
      ...fb,
      color: floorBadgeHex(fb.reports),
    }));
}

/**
 * Aggregate exact-GPS reports (~55m) into 3D SOS / crisis pillars; keep fuzzy
 * reports separate so public/family privacy circles render with accurate radii.
 */
function buildReportVisuals() {
  const clusters = [];
  const fuzzyCircles = [];

  for (const r of props.reports) {
    const isFuzzy = typeof r.fuzzy_lat === 'number' && typeof r.fuzzy_lng === 'number' && typeof r.lat !== 'number';
    const lat = isFuzzy ? r.fuzzy_lat : (r.lat ?? r.fuzzy_lat);
    const lng = isFuzzy ? r.fuzzy_lng : (r.lng ?? r.fuzzy_lng);
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;

    if (isFuzzy) {
      fuzzyCircles.push({
        report: r,
        position: [lng, lat],
        radius: r.fuzzy_radius_m || 250,
        color: sosColumnColor(r.status),
      });
      continue;
    }

    let bucket = clusters.find(
      (c) => Math.abs(c.lat - lat) < 0.0005 && Math.abs(c.lng - lng) < 0.0005
    );
    if (!bucket) {
      bucket = {
        lat,
        lng,
        reports: [],
        urgentCount: 0,
        maxRank: -1,
        topStatus: r.status || 'safe',
        maxFloor: 0,
      };
      clusters.push(bucket);
    }
    bucket.reports.push(r);
    const rank = urgencyRank(r.status);
    if (rank >= 3) bucket.urgentCount += 1;
    if (rank > bucket.maxRank) {
      bucket.maxRank = rank;
      bucket.topStatus = r.status || 'safe';
    }
    if (typeof r.floor_num === 'number' && r.floor_num > bucket.maxFloor) {
      bucket.maxFloor = r.floor_num;
    }
  }

  const columns = clusters.map((c) => {
    const count = c.reports.length;
    const avgLat = c.reports.reduce((s, r) => s + (r.lat ?? r.fuzzy_lat), 0) / count;
    const avgLng = c.reports.reduce((s, r) => s + (r.lng ?? r.fuzzy_lng), 0) / count;
    const primary = [...c.reports].sort((a, b) => urgencyRank(b.status) - urgencyRank(a.status))[0];
    const floorBuckets = buildFloorBuckets(c.reports);
    const elevation = is3dMode.value
      ? Math.min(650, 45 + c.maxRank * 48 + c.urgentCount * 36 + count * 16 + c.maxFloor * 3.5)
      : 12;

    return {
      position: [avgLng, avgLat],
      lat: avgLat,
      lng: avgLng,
      count,
      urgentCount: c.urgentCount,
      status: c.topStatus,
      elevation,
      color: sosColumnColor(c.topStatus),
      primary,
      reports: c.reports,
      floorBuckets,
    };
  });

  return { columns, fuzzyCircles };
}

function gridPolygonFor(g) {
  if (Array.isArray(g.bounds) && g.bounds.length >= 2) {
    const [[south, west], [north, east]] = g.bounds;
    return [
      [west, south],
      [east, south],
      [east, north],
      [west, north],
      [west, south],
    ];
  }
  if (typeof g.center_lat === 'number' && typeof g.center_lng === 'number') {
    const south = g.center_lat - LAT_DEG_PER_250M / 2;
    const north = g.center_lat + LAT_DEG_PER_250M / 2;
    const west = g.center_lng - LNG_DEG_PER_250M / 2;
    const east = g.center_lng + LNG_DEG_PER_250M / 2;
    return [
      [west, south],
      [east, south],
      [east, north],
      [west, north],
      [west, south],
    ];
  }
  return null;
}

function openBuildingDrawerIfMultiFloor(col) {
  if (!col || col.floorBuckets.length < 2) {
    activeBuildingDrawer.value = null;
    return;
  }
  const isHsbc = Math.abs(col.lat - 22.2800) < 0.004 && Math.abs(col.lng - 114.1594) < 0.004;
  const isAlc = Math.abs(col.lat - 22.2439) < 0.004 && Math.abs(col.lng - 114.1552) < 0.004;
  activeBuildingDrawer.value = {
    title: isHsbc
      ? 'HSBC Main Building (Central)'
      : isAlc
        ? 'Ap Lei Chau Coastal Tower (South HK)'
        : (col.primary?.name || 'Multi-Floor Building'),
    totalPeople: col.count,
    urgentCount: col.urgentCount,
    floors: col.floorBuckets,
  };
}

function buildDeckLayers() {
  const deckLayers = [];
  const layerFlags = props.layers || {};

  // 1. Disaster affected zones (polygons + circle fallback)
  if (layerFlags.disasters !== false && Array.isArray(props.disasters) && props.disasters.length > 0) {
    const zonePolys = [];
    const zoneCircles = [];

    for (const d of props.disasters) {
      if (Array.isArray(d.affected_zone) && d.affected_zone.length >= 3) {
        zonePolys.push({
          disaster: d,
          polygon: d.affected_zone.map(([lat, lng]) => [lng, lat]),
        });
      } else if (typeof d.lat === 'number' && typeof d.lng === 'number') {
        zoneCircles.push({
          disaster: d,
          position: [d.lng, d.lat],
          radius: (d.radius_km || 1) * 1000,
        });
      }
    }

    if (zonePolys.length > 0) {
      deckLayers.push(
        new PolygonLayer({
          id: 'rs-disaster-zones',
          data: zonePolys,
          getPolygon: (d) => d.polygon,
          getFillColor: [220, 38, 38, 42],
          getLineColor: [248, 113, 113, 210],
          lineWidthMinPixels: 2,
          stroked: true,
          filled: true,
          pickable: true,
          onHover: ({ object, x, y }) => {
            if (object?.disaster) {
              hoverInfo.value = {
                x,
                y,
                source: 'disaster',
                title: object.disaster.name || String(object.disaster.type || 'Disaster').toUpperCase(),
                badge: String(object.disaster.type || 'alert').toUpperCase(),
                color: '#ef4444',
                lines: [
                  `Severity: ${object.disaster.severity ?? '—'}`,
                  object.disaster.description || 'Active hazard perimeter',
                ],
              };
            } else if (hoverInfo.value?.source === 'disaster') {
              hoverInfo.value = null;
            }
          },
        })
      );
    }

    if (zoneCircles.length > 0) {
      deckLayers.push(
        new ScatterplotLayer({
          id: 'rs-disaster-circles',
          data: zoneCircles,
          radiusUnits: 'meters',
          getPosition: (d) => d.position,
          getRadius: (d) => d.radius,
          getFillColor: [220, 38, 38, 24],
          getLineColor: [248, 113, 113, 185],
          lineWidthMinPixels: 2,
          stroked: true,
          filled: true,
          pickable: false,
        })
      );
    }
  }

  // 2. 250m Danger Grid Overlay
  if ((props.showGridOverlay || props.selectedGridId) && Array.isArray(props.gridCells)) {
    const visibleCells = props.gridCells
      .map((g) => {
        const isSelected = Boolean(props.selectedGridId && g.grid_id === props.selectedGridId);
        if (!props.showGridOverlay && !isSelected) return null;
        const polygon = gridPolygonFor(g);
        if (!polygon) return null;
        return { cell: g, polygon, isSelected };
      })
      .filter(Boolean);

    if (visibleCells.length > 0) {
      deckLayers.push(
        new PolygonLayer({
          id: 'rs-danger-grid',
          data: visibleCells,
          getPolygon: (d) => d.polygon,
          getFillColor: (d) => {
            if (d.isSelected) return [56, 189, 248, 85];
            const st = d.cell.status || 'ACTIVE';
            const score = Number(d.cell.danger_score || 0);
            if (st === 'CLEARED') return [34, 197, 94, 28];
            if (st === 'PARTIALLY_CLEARED') return [59, 130, 246, 55];
            if (score > 50) return [220, 38, 38, 72];
            if (score > 20) return [249, 115, 22, 58];
            return [234, 179, 8, 45];
          },
          getLineColor: (d) => (d.isSelected ? [56, 189, 248, 255] : [248, 113, 113, 170]),
          lineWidthMinPixels: 1.5,
          stroked: true,
          filled: true,
          pickable: true,
          onClick: ({ object }) => {
            if (object?.cell?.grid_id) emit('gridClick', object.cell.grid_id);
          },
          onHover: ({ object, x, y }) => {
            if (object?.cell) {
              const score = Math.round(object.cell.danger_score || 0);
              hoverInfo.value = {
                x,
                y,
                source: 'grid',
                title: object.cell.grid_id || '250m Grid',
                badge: object.cell.status || 'ACTIVE',
                color: score > 50 ? '#ef4444' : '#f59e0b',
                lines: [`Danger Score: ${score}`, 'Click to inspect grid sector'],
              };
            } else if (hoverInfo.value?.source === 'grid') {
              hoverInfo.value = null;
            }
          },
        })
      );
    }
  }

  // 3. Gov Forecast / Replay Overlay + Drift Vector (strictly double-guarded for /gov)
  if (route.path === '/gov' && govOverlay.active) {
    const isForecast = govOverlay.mode === 'forecast';
    const cells = isForecast ? govOverlay.forecastCells : govOverlay.replayCells;
    const govPolys = (cells || [])
      .map((c) => {
        const score = isForecast ? (Number(c.predicted_score) || 0) : (Number(c.danger_score) || 0);
        if (score <= 0) return null;
        const polygon = gridPolygonFor(c);
        return polygon ? { cell: c, polygon, score, isEmerging: isForecast && Boolean(c.emerging_high_risk) } : null;
      })
      .filter(Boolean);

    if (govPolys.length > 0) {
      deckLayers.push(
        new PolygonLayer({
          id: 'rs-gov-forecast-overlay',
          data: govPolys,
          getPolygon: (d) => d.polygon,
          getFillColor: (d) => {
            if (isForecast) return d.isEmerging ? [217, 119, 6, 85] : [220, 38, 38, 65];
            return d.score >= 10 ? [147, 51, 234, 72] : [99, 102, 241, 58];
          },
          getLineColor: (d) => {
            if (isForecast) return d.isEmerging ? [245, 158, 11, 240] : [248, 113, 113, 220];
            return [192, 132, 252, 220];
          },
          lineWidthMinPixels: 2,
          stroked: true,
          filled: true,
          pickable: true,
          onHover: ({ object, x, y }) => {
            if (object?.cell) {
              const popLine = isForecast
                ? (object.cell.population_known
                  ? `Exposed: ${object.cell.exposed_population} people`
                  : 'Exposed: Unknown (no telemetry)')
                : `Replay: ${govOverlay.replayLabel || 'Snapshot'}`;
              hoverInfo.value = {
                x,
                y,
                source: 'gov-overlay',
                title: isForecast
                  ? `+${govOverlay.horizonMin}m Forecast · ${object.cell.grid_id}`
                  : `Replay · ${object.cell.grid_id}`,
                badge: `Score: ${Math.round(object.score)}`,
                color: object.isEmerging ? '#f59e0b' : '#a855f7',
                lines: [popLine],
              };
            } else if (hoverInfo.value?.source === 'gov-overlay') {
              hoverInfo.value = null;
            }
          },
        })
      );
    }

    // Migration drift vector arrow when forecasting
    if (isForecast && govOverlay.migrationVector && govOverlay.centroid) {
      const { lat, lng } = govOverlay.centroid;
      const { d_lat, d_lng, compass, speed_m_per_15m } = govOverlay.migrationVector;
      if (typeof lat === 'number' && typeof lng === 'number' && (d_lat || d_lng)) {
        const scale = Math.max(1, govOverlay.horizonMin / 15);
        const endLat = lat + (Number(d_lat) || 0) * scale;
        const endLng = lng + (Number(d_lng) || 0) * scale;
        deckLayers.push(
          new PathLayer({
            id: 'rs-gov-drift-vector',
            data: [{
              path: [[lng, lat], [endLng, endLat]],
              compass,
              speed: speed_m_per_15m,
            }],
            getPath: (d) => d.path,
            getColor: [245, 158, 11, 240],
            getWidth: 5,
            widthMinPixels: 3,
            pickable: true,
            onHover: ({ object, x, y }) => {
              if (object) {
                hoverInfo.value = {
                  x,
                  y,
                  source: 'drift',
                  title: `Drift Vector: ${object.compass || '—'}`,
                  badge: `+${govOverlay.horizonMin}m Forecast`,
                  color: '#f59e0b',
                  lines: [`${object.speed ?? 0} m / 15m`],
                };
              } else if (hoverInfo.value?.source === 'drift') {
                hoverInfo.value = null;
              }
            },
          })
        );
      }
    }
  }

  // 4. Shelters & Facilities
  if (layerFlags.shelters !== false && Array.isArray(props.shelters) && props.shelters.length > 0) {
    const shelterData = props.shelters.filter(
      (s) => typeof s.lat === 'number' && typeof s.lng === 'number'
    );
    if (shelterData.length > 0) {
      deckLayers.push(
        new ScatterplotLayer({
          id: 'rs-shelters',
          data: shelterData,
          getPosition: (s) => [s.lng, s.lat],
          getRadius: 42,
          radiusMinPixels: 7,
          radiusMaxPixels: 16,
          getFillColor: [14, 165, 233, 235],
          getLineColor: [255, 255, 255, 255],
          lineWidthMinPixels: 2,
          stroked: true,
          pickable: true,
          onClick: ({ object }) => {
            if (object) flyTo(object.lat, object.lng, 15);
          },
          onHover: ({ object, x, y }) => {
            if (object) {
              const cap = object.capacity ? `Capacity: ${object.occupancy ?? 0} / ${object.capacity}` : 'Emergency Shelter';
              hoverInfo.value = {
                x,
                y,
                source: 'shelter',
                title: object.name || 'Shelter',
                badge: String(object.type || 'shelter').toUpperCase(),
                color: '#0ea5e9',
                lines: [cap, object.district || object.address || ''],
              };
            } else if (hoverInfo.value?.source === 'shelter') {
              hoverInfo.value = null;
            }
          },
        })
      );
    }
  }

  // 4b. Official Hong Kong HAD Temporary Shelters (via Express cached proxy)
  if (officialSheltersOn.value && officialSheltersData.value.length > 0) {
    deckLayers.push(
      new ScatterplotLayer({
        id: 'rs-hk-official-shelters',
        data: officialSheltersData.value,
        getPosition: (s) => [s.lng, s.lat],
        getRadius: 48,
        radiusMinPixels: 7,
        radiusMaxPixels: 15,
        getFillColor: [20, 184, 166, 235],
        getLineColor: [240, 253, 250, 255],
        lineWidthMinPixels: 2,
        stroked: true,
        pickable: true,
        onClick: ({ object }) => {
          if (object) flyTo(object.lat, object.lng, 15.5);
        },
        onHover: ({ object, x, y }) => {
          if (object) {
            hoverInfo.value = {
              x,
              y,
              source: 'hk-official-shelter',
              title: object.name || '官方臨時庇護中心',
              badge: `官方 HAD · ${object.district || '香港'}`,
              color: '#14b8a6',
              lines: [object.address || object.name_en || '民政事務總署臨時庇護中心'],
            };
          } else if (hoverInfo.value?.source === 'hk-official-shelter') {
            hoverInfo.value = null;
          }
        },
      })
    );
  }

  // 4c. Hong Kong CSDI Building Footprints + Height Metadata (via Express cached proxy)
  if (csdiBuildingsOn.value && csdiBuildingsData.value.length > 0) {
    const csdiPolys = csdiBuildingsData.value
      .map((f, idx) => normalizeCsdiFeature(f, idx))
      .filter(Boolean)
      .map((nb) => ({
        building: nb,
        props: nb,
        polygon: nb.ring,
      }));

    if (csdiPolys.length > 0) {
      deckLayers.push(
        new PolygonLayer({
          id: 'rs-hk-csdi-buildings',
          data: csdiPolys,
          getPolygon: (d) => d.polygon,
          getFillColor: [45, 212, 191, 48],
          getLineColor: [45, 212, 191, 225],
          lineWidthMinPixels: 2,
          stroked: true,
          filled: true,
          pickable: true,
          onClick: ({ object, x, y }) => {
            if (!object?.building) return;
            if (Date.now() - lastDeckSosClickAt < 120) return;
            lastDeckBuildingClickAt = Date.now();
            handleBuildingPicked(object.building, x, y);
          },
          onHover: ({ object, x, y }) => {
            if (object?.props) {
              const p = object.props;
              const title = p.name_tc || p.name_en || p.csuid || 'CSDI Building';
              const meta = [
                p.name_en && p.name_tc ? p.name_en : '',
                p.height_m ? `高度：${p.height_m}m${p.floors ? ` (${p.floors} 層)` : ''}` : '',
                p.district ? `分區：${p.district} · ${p.building_type || 'Building'}` : '',
              ].filter(Boolean);
              hoverInfo.value = {
                x,
                y,
                source: 'csdi-building',
                title,
                badge: 'CSDI 官方建築資料',
                color: '#2dd4bf',
                lines: meta.length > 0 ? meta : ['地政總署 CSDI 永久建築物輪廓'],
              };
            } else if (hoverInfo.value?.source === 'csdi-building') {
              hoverInfo.value = null;
            }
          },
        })
      );
    }
  }

  // 5. Inferred Missing / TSP Risk Rings
  if (Array.isArray(props.inferredStates) && props.inferredStates.length > 0) {
    const inferredData = props.inferredStates.filter(
      (st) => typeof st.lat === 'number' && typeof st.lng === 'number'
    );
    if (inferredData.length > 0) {
      deckLayers.push(
        new ScatterplotLayer({
          id: 'rs-inferred-risk',
          data: inferredData,
          getPosition: (st) => [st.lng, st.lat],
          getRadius: (st) => 60 + Math.min(180, Number(st.risk_score || 30) * 1.6),
          radiusMinPixels: 10,
          getFillColor: [245, 158, 11, 55],
          getLineColor: [251, 191, 36, 220],
          lineWidthMinPixels: 1.5,
          stroked: true,
          pickable: false,
        })
      );
    }
  }

  // 6. Reports: Fuzzy Privacy Circles + Deck.gl 3D SOS Columns
  if (props.show3dSosColumns && layerFlags.reports !== false) {
    const { columns, fuzzyCircles } = buildReportVisuals();

    if (fuzzyCircles.length > 0) {
      deckLayers.push(
        new ScatterplotLayer({
          id: 'rs-fuzzy-privacy-circles',
          data: fuzzyCircles,
          radiusUnits: 'meters',
          getPosition: (d) => d.position,
          getRadius: (d) => d.radius,
          getFillColor: (d) => [d.color[0], d.color[1], d.color[2], 55],
          getLineColor: [129, 140, 248, 220],
          lineWidthMinPixels: 2,
          stroked: true,
          filled: true,
          pickable: true,
          onClick: ({ object }) => {
            if (object?.report?.id) emit('markerClick', object.report.id);
          },
        })
      );
    }

    if (columns.length > 0) {
      deckLayers.push(
        new ColumnLayer({
          id: 'rs-3d-sos-columns',
          data: columns,
          diskResolution: 12,
          radius: 24,
          extruded: true,
          elevationScale: 1,
          getPosition: (d) => d.position,
          getFillColor: (d) => d.color,
          getLineColor: [255, 255, 255, 190],
          getElevation: (d) => d.elevation,
          lineWidthMinPixels: 1,
          stroked: true,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 110],
          onClick: ({ object }) => {
            if (!object?.primary) return;
            lastDeckSosClickAt = Date.now();
            openBuildingDrawerIfMultiFloor(object);
            emit('markerClick', object.primary.id);
          },
          onHover: ({ object, x, y }) => {
            if (object) {
              const floors = object.floorBuckets.map((f) => f.label).slice(0, 4);
              const label = STATUS_LABEL[object.status] || object.status;
              hoverInfo.value = {
                x,
                y,
                source: 'sos',
                title: object.primary?.name || 'SOS Cluster',
                badge: `${label} · ${object.count}人`,
                color: object.urgentCount > 0 ? '#ef4444' : '#22c55e',
                lines: [
                  object.urgentCount > 0
                    ? `緊急求救 / 失聯：${object.urgentCount} 宗`
                    : '狀態穩定 / 已報平安',
                  floors.length > 0 ? `2.5D 樓層分佈：${floors.join(', ')}（點擊展開）` : '點擊查看詳細資料',
                ],
              };
            } else if (hoverInfo.value?.source === 'sos') {
              hoverInfo.value = null;
            }
          },
        })
      );
    }
  }

  return deckLayers;
}

function syncDeckLayers() {
  if (!deckOverlay) return;
  try {
    deckOverlay.setProps({ layers: buildDeckLayers() });
  } catch {}
}

function syncHeatmapSource() {
  if (!map || !map.isStyleLoaded()) return;
  try {
    const src = map.getSource('rs-heatmap-source');
    if (src) src.setData(buildHeatmapGeoJson());
    if (map.getLayer('rs-heatmap-layer')) {
      map.setLayoutProperty('rs-heatmap-layer', 'visibility', props.showHeatmap ? 'visible' : 'none');
    }
  } catch {}
}

function syncMapLayerVisibility() {
  if (!map || !map.isStyleLoaded()) return;
  try {
    if (map.getLayer('buildings-3d-extrusion')) {
      map.setLayoutProperty(
        'buildings-3d-extrusion',
        'visibility',
        props.show3dBuildings && is3dMode.value ? 'visible' : 'none'
      );
    }
    if (map.getLayer('hk-landsd-tc-labels')) {
      map.setLayoutProperty(
        'hk-landsd-tc-labels',
        'visibility',
        props.showHkLabels ? 'visible' : 'none'
      );
    }
    if (map.getLayer('rs-heatmap-layer')) {
      map.setLayoutProperty('rs-heatmap-layer', 'visibility', props.showHeatmap ? 'visible' : 'none');
    }
  } catch {}
}

async function loadOfficialShelters() {
  try {
    const res = await fetchHkOfficialShelters();
    officialSheltersData.value = Array.isArray(res?.shelters) ? res.shelters : [];
    hkGeoStatus.value = { ...hkGeoStatus.value, shelters: res?.source_status || 'fallback' };
  } catch {
    hkGeoStatus.value = { ...hkGeoStatus.value, shelters: 'fallback' };
  }
  syncDeckLayers();
}

function csdiFeatureKey(f, fallbackIdx = 0) {
  const p = f?.properties || {};
  if (p.csuid) return String(p.csuid);
  if (f?.id) return String(f.id);
  const firstPt = f?.geometry?.coordinates?.[0]?.[0];
  if (Array.isArray(firstPt)) return `${firstPt[0]},${firstPt[1]}`;
  return `csdi-${fallbackIdx}`;
}

async function loadCsdiBuildings() {
  let bbox = null;
  if (map) {
    const zoom = map.getZoom();
    if (zoom < 12.5) return;
    const b = map.getBounds();
    const sw = b.getSouthWest();
    const ne = b.getNorthEast();
    if (ne.lng - sw.lng <= 0.45 && ne.lat - sw.lat <= 0.45) {
      bbox = [sw.lng, sw.lat, ne.lng, ne.lat];
    } else {
      return;
    }
  }
  const seq = ++csdiFetchSeq;
  try {
    const res = await fetchHkBuildings(bbox);
    if (seq !== csdiFetchSeq) return;
    const incoming = Array.isArray(res?.geojson?.features) ? res.geojson.features : [];
    if (incoming.length > 0) {
      const merged = new Map();
      csdiBuildingsData.value.forEach((f, i) => merged.set(csdiFeatureKey(f, i), f));
      incoming.forEach((f, i) => merged.set(csdiFeatureKey(f, i), f));
      csdiBuildingsData.value = [...merged.values()];
    }
    hkGeoStatus.value = { ...hkGeoStatus.value, buildings: res?.source_status || 'fallback' };
  } catch {
    if (seq !== csdiFetchSeq) return;
    hkGeoStatus.value = { ...hkGeoStatus.value, buildings: 'fallback' };
  }
  syncDeckLayers();
}

function scheduleCsdiReload() {
  if (csdiDebounceTimer) clearTimeout(csdiDebounceTimer);
  csdiDebounceTimer = setTimeout(() => {
    csdiDebounceTimer = null;
    loadCsdiBuildings();
  }, 400);
}

function toggleOfficialShelters() {
  officialSheltersOn.value = !officialSheltersOn.value;
  if (officialSheltersOn.value && officialSheltersData.value.length === 0) {
    loadOfficialShelters();
  } else {
    syncDeckLayers();
  }
}

function toggleCsdiBuildings() {
  csdiBuildingsOn.value = !csdiBuildingsOn.value;
  if (csdiBuildingsOn.value) {
    loadCsdiBuildings();
  } else {
    syncDeckLayers();
  }
}

function toggle2d3d() {
  is3dMode.value = !is3dMode.value;
  if (map) {
    try {
      map.easeTo({
        pitch: is3dMode.value ? HK_DEFAULT_PITCH : 0,
        bearing: is3dMode.value ? HK_DEFAULT_BEARING : 0,
        duration: 500,
      });
    } catch {}
  }
  syncMapLayerVisibility();
  syncDeckLayers();
}

function fitToContent() {
  if (!map) return;
  const pts = [
    ...props.reports
      .filter((r) => typeof (r.fuzzy_lat ?? r.lat) === 'number' && typeof (r.fuzzy_lng ?? r.lng) === 'number')
      .map((r) => [r.fuzzy_lng ?? r.lng, r.fuzzy_lat ?? r.lat]),
    ...props.shelters
      .filter((s) => typeof s.lat === 'number' && typeof s.lng === 'number')
      .map((s) => [s.lng, s.lat]),
    ...props.disasters
      .filter((d) => typeof d.lat === 'number' && typeof d.lng === 'number')
      .map((d) => [d.lng, d.lat]),
  ];
  if (pts.length === 0) return;

  try {
    const bounds = new LngLatBounds(pts[0], pts[0]);
    for (const p of pts) bounds.extend(p);
    map.fitBounds(bounds, {
      padding: 64,
      maxZoom: 15.5,
      pitch: is3dMode.value ? HK_DEFAULT_PITCH : 0,
      bearing: is3dMode.value ? HK_DEFAULT_BEARING : 0,
      duration: 600,
    });
    hasFittedOnce = true;
  } catch {}
}

function initMap() {
  if (!mapEl.value) return;
  basemapDegraded.value = props.offlineFallback;
  labelsDegraded.value = props.offlineFallback;
  webglError.value = '';

  try {
    map = new MapLibreGLMap({
      container: mapEl.value,
      style: buildStyleSpec(props.offlineFallback),
      center: HK_DEFAULT_CENTER,
      zoom: HK_DEFAULT_ZOOM,
      pitch: is3dMode.value ? HK_DEFAULT_PITCH : 0,
      bearing: is3dMode.value ? HK_DEFAULT_BEARING : 0,
      maxPitch: 75,
      antialias: true,
      attributionControl: true,
    });
  } catch (err) {
    webglError.value = err?.message || 'WebGL initialization failed';
    return;
  }

  map.addControl(new NavigationControl({ visualizePitch: true }), 'top-right');

  deckOverlay = new MapLibreOverlay({
    interleaved: false,
    layers: buildDeckLayers(),
  });
  map.addControl(deckOverlay);

  map.on('error', (evt) => {
    const srcId = evt?.sourceId || '';
    const msg = String(evt?.error?.message || '');
    if (evt?.error?.status === 404 && srcId === 'hk-landsd-labels') return;
    console.warn('[MapLibreMap error]', srcId || 'style', msg || evt);
    if (srcId === 'hk-landsd-labels' || msg.includes('hkmapservice.gov.hk')) {
      labelsDegraded.value = true;
    } else if (srcId === 'openmaptiles' || msg.includes('openfreemap.org') || evt?.error) {
      basemapDegraded.value = true;
    }
  });

  map.on('sourcedata', (evt) => {
    if (!evt?.isSourceLoaded) return;
    if (evt.sourceId === 'openmaptiles' && !props.offlineFallback) {
      basemapDegraded.value = false;
    }
    if (evt.sourceId === 'hk-landsd-labels' && !props.offlineFallback) {
      labelsDegraded.value = false;
    }
  });

  map.on('load', () => {
    syncMapLayerVisibility();
    syncHeatmapSource();
    syncDeckLayers();
    if (!hasFittedOnce && props.reports.length > 0) {
      fitToContent();
    }
  });

  map.on('moveend', () => {
    if (!map) return;
    const c = map.getCenter();
    emit('move', { lat: c.lat, lng: c.lng });
    scheduleCsdiReload();
  });

  // Dual-source building picking fallback (strictly lower priority than 3D SOS columns & CSDI Deck layer)
  map.on('click', (evt) => {
    if (!map) return;
    if (Date.now() - lastDeckSosClickAt < 140 || Date.now() - lastDeckBuildingClickAt < 140) return;

    // Double-check Deck.gl SOS column & CSDI building priority at this pixel
    if (deckOverlay && typeof deckOverlay.pickObject === 'function') {
      const sosHit = deckOverlay.pickObject({
        x: evt.point.x,
        y: evt.point.y,
        layerIds: ['rs-3d-sos-columns'],
      });
      if (sosHit?.object) return;
    }

    // Check if clicked coordinate falls inside any loaded CSDI building polygon (even when CSDI overlay is off)
    const clickLng = evt.lngLat.lng;
    const clickLat = evt.lngLat.lat;
    for (let i = 0; i < csdiBuildingsData.value.length; i += 1) {
      const nb = normalizeCsdiFeature(csdiBuildingsData.value[i], i);
      if (nb && pointInPolygon(clickLng, clickLat, nb.ring)) {
        handleBuildingPicked(nb, evt.point.x, evt.point.y);
        return;
      }
    }

    // Fallback: OpenFreeMap rendered 3D/2D building features
    const bLayers = ['buildings-3d-extrusion', 'buildings-2d-footprint'].filter((id) => map.getLayer(id));
    if (bLayers.length === 0) return;
    const feats = map.queryRenderedFeatures(evt.point, { layers: bLayers });
    const feat = feats && feats[0];
    if (!feat?.geometry) return;
    const ring = extractPrimaryOuterRing(feat.geometry);
    if (ring.length < 3) return;
    const p = feat.properties || {};
    handleBuildingPicked(
      {
        key: `ofm-${feat.id ?? `${clickLat.toFixed(5)}-${clickLng.toFixed(5)}`}`,
        source: 'openfreemap',
        name_tc: String(p['name:zh'] || p.name_zh || '').trim(),
        name_en: String(p['name:en'] || p.name_en || p.name || '').trim(),
        district: '',
        height_m: Number(p.render_height ?? p.height ?? 0) || null,
        floors: Number(p['building:levels'] ?? p.levels ?? 0) || null,
        building_type: String(p.class || 'Building'),
        ring,
      },
      evt.point.x,
      evt.point.y
    );
  });

  // Preload CSDI building metadata silently for accurate building name/height/floors on click
  if (csdiBuildingsData.value.length === 0) {
    loadCsdiBuildings();
  }

  nextTick(() => {
    try {
      map?.resize();
    } catch {}
  });

  if (typeof ResizeObserver !== 'undefined' && mapEl.value) {
    resizeObserver = new ResizeObserver(() => {
      if (!map) return;
      if (rafResizeId) cancelAnimationFrame(rafResizeId);
      rafResizeId = requestAnimationFrame(() => {
        try {
          map?.resize();
        } catch {}
      });
    });
    resizeObserver.observe(mapEl.value);
  }
}

watch(
  () => props.showOfficialShelters,
  (val) => {
    officialSheltersOn.value = val;
    if (val && officialSheltersData.value.length === 0) loadOfficialShelters();
    else syncDeckLayers();
  }
);

watch(
  () => props.showCsdiBuildings,
  (val) => {
    csdiBuildingsOn.value = val;
    if (val && csdiBuildingsData.value.length === 0) loadCsdiBuildings();
    else syncDeckLayers();
  }
);

onMounted(() => {
  initMap();
  if (officialSheltersOn.value) loadOfficialShelters();
  if (csdiBuildingsOn.value) loadCsdiBuildings();
});

watch(
  () => [
    props.reports,
    props.shelters,
    props.disasters,
    props.heatmapData,
    props.gridCells,
    props.inferredStates,
    props.showHeatmap,
    props.showGridOverlay,
    props.selectedGridId,
    props.layers,
    props.show3dSosColumns,
  ],
  () => {
    syncHeatmapSource();
    syncDeckLayers();
  },
  { deep: true }
);

watch(
  () => [
    route.path,
    govOverlay.active,
    govOverlay.mode,
    govOverlay.horizonMin,
    govOverlay.replayCells,
    govOverlay.forecastCells,
    govOverlay.migrationVector,
  ],
  syncDeckLayers,
  { deep: true }
);

watch(
  () => [props.show3dBuildings, props.showHkLabels],
  syncMapLayerVisibility
);

watch(
  () => props.offlineFallback,
  (isOffline) => {
    if (!map) return;
    basemapDegraded.value = isOffline;
    labelsDegraded.value = isOffline;
    try {
      map.setStyle(buildStyleSpec(isOffline));
      map.once('style.load', () => {
        syncMapLayerVisibility();
        syncHeatmapSource();
        syncDeckLayers();
      });
    } catch {}
  }
);

onUnmounted(() => {
  if (csdiDebounceTimer) {
    clearTimeout(csdiDebounceTimer);
    csdiDebounceTimer = null;
  }
  if (rafResizeId) {
    cancelAnimationFrame(rafResizeId);
    rafResizeId = null;
  }
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  if (map && deckOverlay) {
    try {
      map.removeControl(deckOverlay);
      deckOverlay.finalize?.();
    } catch {}
    deckOverlay = null;
  }
  if (map) {
    try {
      map.remove();
    } catch {}
    map = null;
  }
});

// Callable from parent — matches LeafletMap.vue exposed API
function flyTo(lat, lng, zoom = 14, exact = false, options = {}) {
  if (!map || typeof lat !== 'number' || typeof lng !== 'number') return;
  hasFittedOnce = true;
  try {
    const targetZoom = exact ? zoom : Math.max(map.getZoom(), zoom);
    map.flyTo({
      center: [lng, lat],
      zoom: targetZoom,
      pitch: typeof options.pitch === 'number' ? options.pitch : map.getPitch(),
      bearing: typeof options.bearing === 'number' ? options.bearing : map.getBearing(),
      duration: 900,
    });
  } catch {}
}

function fitBounds(bounds, pad = 0.12) {
  if (!map || !Array.isArray(bounds) || bounds.length < 2) return;
  hasFittedOnce = true;
  try {
    const mlBounds = new LngLatBounds();
    for (const pt of bounds) {
      if (Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number') {
        mlBounds.extend([pt[1], pt[0]]);
      }
    }
    const px = Math.round(Math.max(24, Math.min(120, pad * 320)));
    map.fitBounds(mlBounds, { padding: px, duration: 700 });
  } catch {}
}

function invalidateSize() {
  try {
    map?.resize();
  } catch {}
}

function setPitch(pitch) {
  if (!map || typeof pitch !== 'number') return;
  is3dMode.value = pitch > 0;
  try {
    map.easeTo({ pitch, duration: 500 });
  } catch {}
  syncMapLayerVisibility();
  syncDeckLayers();
}

defineExpose({ flyTo, fitBounds, invalidateSize, setPitch });
</script>

<template>
  <div class="rs-maplibre-wrap">
    <div ref="mapEl" class="rs-maplibre-canvas"></div>

    <!-- One-click 2D / 3D + HK Official Geo Layer HUD -->
    <div class="rs-map-hud-stack">
      <button
        type="button"
        class="rs-dim-toggle"
        :title="is3dMode ? '切換至 2D 俯視地圖' : '切換至 3D 建築傾斜地圖'"
        @click="toggle2d3d"
      >
        <Box v-if="is3dMode" class="h-3.5 w-3.5" />
        <Layers v-else class="h-3.5 w-3.5" />
        <span>{{ is3dMode ? '3D' : '2D' }}</span>
      </button>
      <button
        type="button"
        class="rs-dim-toggle"
        :class="{ active: officialSheltersOn }"
        title="切換 DATA.GOV.HK 民政事務總署官方臨時庇護中心"
        @click="toggleOfficialShelters"
      >
        <ShieldPlus class="h-3.5 w-3.5" />
        <span>HAD</span>
      </button>
      <button
        type="button"
        class="rs-dim-toggle"
        :class="{ active: csdiBuildingsOn }"
        title="切換地政總署 CSDI 官方建築名稱與高度圖層"
        @click="toggleCsdiBuildings"
      >
        <Building2 class="h-3.5 w-3.5" />
        <span>CSDI</span>
      </button>
    </div>

    <!-- Quiet offline-cache indicator when HK geo proxy serves bundled fallback -->
    <div
      v-if="
        (officialSheltersOn && hkGeoStatus.shelters === 'fallback') ||
        (csdiBuildingsOn && hkGeoStatus.buildings === 'fallback')
      "
      class="rs-hkgeo-fallback-chip"
      role="status"
    >
      HK 地理數據：離線快取
    </div>

    <!-- 2.5D Multi-Floor Building Clearance Popover -->
    <div v-if="activeBuildingDrawer" class="rs-floor-drawer">
      <div class="rs-floor-head">
        <div>
          <div class="rs-floor-kicker">2.5D FLOOR VIEW</div>
          <strong class="rs-floor-title">{{ activeBuildingDrawer.title }}</strong>
        </div>
        <button type="button" class="rs-floor-close" aria-label="Close floor view" @click="activeBuildingDrawer = null">
          <X class="h-4 w-4" />
        </button>
      </div>
      <div class="rs-floor-meta">
        <span>CLUSTER · ~55M RADIUS</span> ·
        <span>{{ activeBuildingDrawer.totalPeople }} PEOPLE</span> ·
        <span>{{ activeBuildingDrawer.urgentCount }} URGENT</span>
      </div>
      <div class="rs-floor-list">
        <div v-for="fb in activeBuildingDrawer.floors" :key="fb.floor_num" class="rs-floor-row">
          <span class="rs-floor-tag" :style="{ background: fb.color }">{{ fb.label }} · {{ fb.reports.length }}</span>
          <div class="rs-floor-people">
            <div v-for="r in fb.reports" :key="r.id || r.name" class="rs-floor-person">
              <strong>{{ r.name }}</strong>
              <span class="rs-floor-status">({{ STATUS_LABEL[r.status] || r.status }})</span>
              <span v-if="r.medical_notes" class="rs-floor-note">— {{ r.medical_notes }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Offline / degraded tile banner (never blocks interaction) -->
    <div v-if="basemapDegraded || labelsDegraded" class="rs-maplibre-degraded" role="status">
      <span class="rs-degraded-dot"></span>
      <span v-if="offlineFallback">離線備援模式 · 深色畫布與 Deck.gl 3D 數據圖層正常運作</span>
      <span v-else-if="basemapDegraded && labelsDegraded">外部底圖與地政總署圖磚暫時無法連線 · 已切換深色備援模式</span>
      <span v-else-if="basemapDegraded">OpenFreeMap 向量圖磚載入異常 · 數據圖層與標籤維持運作</span>
      <span v-else>地政總署中文標籤圖磚暫時無法連線 · 3D 建築與數據圖層維持運作</span>
    </div>

    <!-- WebGL fallback notice -->
    <div v-if="webglError" class="rs-maplibre-error" role="alert">
      <strong>3D 地圖初始化失敗（WebGL）</strong>
      <p>{{ webglError }}</p>
    </div>

    <!-- Interactive Deck.gl hover tooltip -->
    <div
      v-if="hoverInfo"
      class="rs-maplibre-tooltip"
      :style="{ left: `${hoverInfo.x + 14}px`, top: `${hoverInfo.y + 14}px` }"
    >
      <div class="rs-tt-head">
        <span class="rs-tt-dot" :style="{ background: hoverInfo.color }"></span>
        <strong class="rs-tt-title">{{ hoverInfo.title }}</strong>
      </div>
      <div class="rs-tt-badge">{{ hoverInfo.badge }}</div>
      <div v-for="(line, idx) in hoverInfo.lines.filter(Boolean)" :key="idx" class="rs-tt-line">
        {{ line }}
      </div>
    </div>
  </div>
</template>

<style scoped>
.rs-maplibre-wrap {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 320px;
  background: #090f1d;
  overflow: hidden;
}

.rs-maplibre-canvas {
  width: 100%;
  height: 100%;
}

.rs-map-hud-stack {
  position: absolute;
  top: 108px;
  right: 10px;
  z-index: 12;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.rs-dim-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid rgba(148, 163, 184, 0.35);
  background: rgba(15, 23, 42, 0.9);
  color: #cbd5e1;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.04em;
  cursor: pointer;
  backdrop-filter: blur(8px);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
}

.rs-dim-toggle.active {
  border-color: rgba(45, 212, 191, 0.75);
  color: #2dd4bf;
  background: rgba(13, 36, 46, 0.94);
}

.rs-dim-toggle:hover {
  background: rgba(30, 41, 59, 0.95);
  border-color: rgba(56, 189, 248, 0.7);
  color: #38bdf8;
}

.rs-hkgeo-fallback-chip {
  position: absolute;
  left: 12px;
  bottom: 10px;
  z-index: 10;
  padding: 3px 8px;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.3);
  color: #94a3b8;
  font-size: 11px;
  pointer-events: none;
  backdrop-filter: blur(6px);
}

.rs-floor-drawer {
  position: absolute;
  left: 12px;
  top: 12px;
  z-index: 16;
  width: 280px;
  max-height: 70%;
  display: flex;
  flex-direction: column;
  padding: 12px;
  border-radius: 10px;
  background: rgba(11, 19, 36, 0.95);
  border: 1px solid rgba(56, 189, 248, 0.4);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.5);
  color: #f1f5f9;
  backdrop-filter: blur(10px);
}

.rs-floor-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}

.rs-floor-kicker {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: #38bdf8;
}

.rs-floor-title {
  font-size: 13px;
  font-weight: 800;
  color: #f8fafc;
}

.rs-floor-close {
  border: none;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  padding: 2px;
}

.rs-floor-close:hover {
  color: #f8fafc;
}

.rs-floor-meta {
  margin-top: 4px;
  font-size: 11px;
  color: #94a3b8;
  padding-bottom: 8px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.18);
}

.rs-floor-list {
  margin-top: 8px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.rs-floor-tag {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 800;
  color: #fff;
}

.rs-floor-people {
  margin-top: 4px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.rs-floor-person {
  font-size: 11px;
  color: #e2e8f0;
  background: rgba(30, 41, 59, 0.7);
  padding: 3px 6px;
  border-radius: 4px;
}

.rs-floor-status {
  color: #93c5fd;
  margin-left: 4px;
}

.rs-floor-note {
  color: #fcd34d;
  margin-left: 4px;
}

.rs-maplibre-degraded {
  position: absolute;
  left: 12px;
  bottom: 34px;
  z-index: 10;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 11px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.88);
  border: 1px solid rgba(245, 158, 11, 0.5);
  color: #fde68a;
  font-size: 12px;
  backdrop-filter: blur(8px);
  pointer-events: none;
}

.rs-degraded-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #f59e0b;
  box-shadow: 0 0 8px rgba(245, 158, 11, 0.8);
}

.rs-maplibre-error {
  position: absolute;
  inset: 16px;
  z-index: 20;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  background: rgba(9, 15, 29, 0.94);
  border: 1px solid rgba(239, 68, 68, 0.5);
  border-radius: 10px;
  color: #fecaca;
  text-align: center;
  padding: 20px;
}

.rs-maplibre-tooltip {
  position: absolute;
  z-index: 15;
  pointer-events: none;
  min-width: 170px;
  max-width: 260px;
  padding: 9px 11px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.94);
  border: 1px solid rgba(148, 163, 184, 0.35);
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.45);
  color: #f8fafc;
  font-size: 12px;
  line-height: 1.4;
  backdrop-filter: blur(8px);
}

.rs-tt-head {
  display: flex;
  align-items: center;
  gap: 7px;
}

.rs-tt-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
}

.rs-tt-title {
  font-size: 13px;
  font-weight: 700;
}

.rs-tt-badge {
  margin-top: 3px;
  font-size: 11px;
  font-weight: 600;
  color: #93c5fd;
}

.rs-tt-line {
  margin-top: 2px;
  color: #cbd5e1;
  font-size: 11px;
}
</style>
