<script setup>
import { ref, onMounted, onUnmounted, nextTick, watch } from 'vue';
import { useRoute } from 'vue-router';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'leaflet.heat';
import { ICONS } from './icons.js';
import { SHELTER_ICON, STATUS_COLOR_VIVID } from '../iconography.js';
import { useGovForecastOverlay } from '../composables/useGovForecastOverlay.js';

const props = defineProps({
  reports:         { type: Array, default: () => [] },
  disasters:       { type: Array, default: () => [] },
  shelters:        { type: Array, default: () => [] },
  heatmapData:     { type: Array, default: () => [] },
  gridCells:       { type: Array, default: () => [] },
  inferredStates:  { type: Array, default: () => [] },
  showHeatmap:     { type: Boolean, default: false },
  showGridOverlay: { type: Boolean, default: false },
  selectedGridId:  { type: String, default: '' },
  layers:          { type: Object, default: null },
});
const emit = defineEmits(['markerClick', 'move', 'gridClick']);

const mapEl = ref(null);
const route = useRoute();
const { overlay: govOverlay } = useGovForecastOverlay();

let map              = null;
let reportLayer      = null;
let shelterLayer     = null;
let disasterLayer    = null;
let building3dLayer  = null;
let gridOverlayLayer = null;
let govOverlayLayer  = null;
let heatmapLayer    = null;
let resizeObserver = null;
let hasFittedOnce  = false;
let rafResizeId    = null;

// Gov EOC map palette — one source of truth shared with the Admin console and
// the Gov dashboard (iconography.js STATUS_COLOR_VIVID): safe green, rescued
// blue, every other status a red graduated by importance.
const STATUS_COLORS = STATUS_COLOR_VIVID;

const SHELTER_COLOR = '#1B3A6B';

/** Inline an AppIcon-vocabulary glyph as raw SVG markup for a Leaflet divIcon. */
function glyph(name, color, size) {
  const inner = ICONS[name] || ICONS.ellipse;
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none"
    stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

// Every report marker is a person glyph (no per-status icon shape, no gender
// data on the report) — colour and ring size carry the urgency instead.
function reportIcon(status, priority) {
  const color = STATUS_COLORS[status] || '#475569';
  const size  = priority === 0 ? 26 : priority === 1 ? 20 : 16;
  const ring  = priority === 0 ? `box-shadow:0 0 0 4px ${color}33;` : '';
  return L.divIcon({
    className: '',
    html: `<span class="rs-marker" style="width:${size}px;height:${size}px;background:${color};
            border:2px solid #fff;border-radius:50%;${ring}">
            ${glyph('person', '#fff', Math.round(size * 0.62))}</span>`,
    iconSize:   [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

function shelterIcon(type) {
  const name = SHELTER_ICON[type] || 'business';
  return L.divIcon({
    className: '',
    html: `<span class="rs-marker" style="width:22px;height:22px;background:${SHELTER_COLOR};
            border-radius:5px;border:2px solid #fff;">${glyph(name, '#fff', 14)}</span>`,
    iconSize:   [22, 22],
    iconAnchor: [11, 11],
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function floorToneColor(reports) {
  if (reports.some((r) => ['need_help', 'injured', 'awaiting_response'].includes(r.status))) {
    return { top: '#ef4444', left: '#b91c1c', right: '#dc2626', badge: '#dc2626' };
  }
  if (reports.some((r) => ['missing', 'potentially_missing', 'verified_missing'].includes(r.status))) {
    return { top: '#f59e0b', left: '#b45309', right: '#d97706', badge: '#d97706' };
  }
  if (reports.some((r) => r.status === 'rescued')) {
    return { top: '#3b82f6', left: '#1d4ed8', right: '#2563eb', badge: '#2563eb' };
  }
  return { top: '#22c55e', left: '#15803d', right: '#16a34a', badge: '#16a34a' };
}

function build3dBuildingSvg(title, floorBuckets) {
  const ordered = [...floorBuckets].sort((a, b) => a.floor_num - b.floor_num); // bottom -> top
  const totalPeople = ordered.reduce((sum, f) => sum + f.reports.length, 0);
  const shown = ordered.slice(-10); // show up to 10 occupied/key levels cleanly in SVG
  const slabH = 10;
  const stepY = 12;
  const baseY = 148;
  const cx = 74;
  const halfW = 36;
  const skewY = 11;

  let slabs = '';
  shown.forEach((fb, idx) => {
    const y = baseY - idx * stepY;
    const c = floorToneColor(fb.reports);
    const leftFace  = `${cx - halfW},${y} ${cx},${y + skewY} ${cx},${y + skewY + slabH} ${cx - halfW},${y + slabH}`;
    const rightFace = `${cx},${y + skewY} ${cx + halfW},${y} ${cx + halfW},${y + slabH} ${cx},${y + skewY + slabH}`;
    const topFace   = `${cx},${y - skewY} ${cx + halfW},${y} ${cx},${y + skewY} ${cx - halfW},${y}`;

    let dots = '';
    fb.reports.slice(0, 8).forEach((_, pi) => {
      const col = pi % 4;
      const row = Math.floor(pi / 4);
      const dx = cx - 18 + col * 11;
      const dy = y - 4 + row * 5;
      dots += `<circle cx="${dx}" cy="${dy}" r="2.7" fill="#fff" stroke="${c.left}" stroke-width="1.1" />`;
    });

    slabs += `<polygon points="${leftFace}" fill="${c.left}" fill-opacity="0.92" stroke="#0f172a" stroke-width="0.6" />`;
    slabs += `<polygon points="${rightFace}" fill="${c.right}" fill-opacity="0.92" stroke="#0f172a" stroke-width="0.6" />`;
    slabs += `<polygon points="${topFace}" fill="${c.top}" fill-opacity="0.9" stroke="#ffffff" stroke-width="0.7" />`;
    slabs += dots;
    slabs += `<text x="${cx + halfW + 4}" y="${y + 7}" font-size="7.5" font-weight="800" fill="#0f172a" stroke="#ffffff" stroke-width="2" paint-order="stroke">${escapeHtml(fb.label)}</text>`;
  });

  const roofY = Math.max(18, baseY - shown.length * stepY - 12);
  return `<svg width="148" height="176" viewBox="0 0 148 176" xmlns="http://www.w3.org/2000/svg" style="filter:drop-shadow(0 6px 10px rgba(15,23,42,0.45));overflow:visible">
    <ellipse cx="${cx}" cy="${baseY + 20}" rx="42" ry="12" fill="rgba(15,23,42,0.32)" />
    ${slabs}
    <rect x="8" y="${roofY - 16}" width="132" height="20" rx="5" fill="#0f172a" stroke="#38bdf8" stroke-width="1.2" />
    <text x="${cx}" y="${roofY - 3}" text-anchor="middle" font-size="8.5" font-weight="800" fill="#ffffff">${escapeHtml(title)} · ${totalPeople} ppl</text>
  </svg>`;
}

function build3dPopupHtml(title, floorBuckets) {
  const topDown = [...floorBuckets].sort((a, b) => b.floor_num - a.floor_num);
  const rows = topDown.map((fb) => {
    const c = floorToneColor(fb.reports);
    const chips = fb.reports.map((r) => {
      const note = r.medical_notes ? ` — ${escapeHtml(r.medical_notes)}` : '';
      return `<div style="font-size:10px;padding:2px 4px;margin-top:2px;background:#f8fafc;border-left:3px solid ${c.badge};border-radius:2px"><strong>${escapeHtml(r.name)}</strong> (${escapeHtml(r.status)})${note}</div>`;
    }).join('');
    return `<div style="margin-bottom:5px"><span style="display:inline-block;background:${c.badge};color:#fff;font-weight:700;font-size:10px;padding:1px 5px;border-radius:3px">${escapeHtml(fb.label)} · ${fb.reports.length}</span>${chips}</div>`;
  }).join('');
  return `<div style="max-height:220px;overflow-y:auto;font-family:sans-serif"><div style="font-weight:800;font-size:12px;margin-bottom:6px;color:#0f172a">3D Floor View — ${escapeHtml(title)}</div>${rows}</div>`;
}

function render3dBuildings() {
  if (!building3dLayer) return;
  building3dLayer.clearLayers();

  const floorReports = props.reports.filter(
    (r) => typeof r.floor_num === 'number' && typeof r.lat === 'number' && typeof r.lng === 'number'
  );
  if (floorReports.length === 0) return;

  // Group nearby multi-floor reports into a single 3D building marker (~400m box)
  const clusters = [];
  for (const r of floorReports) {
    const match = clusters.find(
      (c) => Math.abs(c.lat - r.lat) < 0.004 && Math.abs(c.lng - r.lng) < 0.004
    );
    if (match) match.reports.push(r);
    else clusters.push({ lat: r.lat, lng: r.lng, reports: [r] });
  }

  for (const cl of clusters) {
    const byFloor = new Map();
    for (const r of cl.reports) {
      const f = byFloor.get(r.floor_num) || {
        floor_num: r.floor_num,
        label: r.floor || (r.floor_num === 0 ? 'G/F' : `${r.floor_num}/F`),
        reports: [],
      };
      f.reports.push(r);
      byFloor.set(r.floor_num, f);
    }
    if (byFloor.size < 2) continue;

    const avgLat = cl.reports.reduce((s, r) => s + r.lat, 0) / cl.reports.length;
    const avgLng = cl.reports.reduce((s, r) => s + r.lng, 0) / cl.reports.length;
    const isHsbc = Math.abs(avgLat - 22.2800) < 0.004 && Math.abs(avgLng - 114.1594) < 0.004;
    const isAlc  = Math.abs(avgLat - 22.2439) < 0.004 && Math.abs(avgLng - 114.1552) < 0.004;
    const title = isHsbc ? 'HSBC 3D' : isAlc ? 'Ap Lei Chau 3D' : 'Building 3D';
    const fullTitle = isHsbc
      ? 'HSBC Main Building (Central)'
      : isAlc
        ? 'Ap Lei Chau Coastal Tower (South HK)'
        : 'Multi-Floor Building';
    const floorBuckets = [...byFloor.values()];

    const marker = L.marker([avgLat, avgLng], {
      icon: L.divIcon({
        className: 'rs-3d-building-pin',
        html: build3dBuildingSvg(title, floorBuckets),
        iconSize: [148, 176],
        iconAnchor: [74, 152],
      }),
      zIndexOffset: 650,
    });
    marker.bindPopup(build3dPopupHtml(fullTitle, floorBuckets), { maxWidth: 280 });
    marker.on('click', () => {
      hasFittedOnce = true;
      map.setView([avgLat, avgLng], Math.max(map.getZoom(), 16), { animate: true });
    });
    marker.addTo(building3dLayer);
  }
}

const LAT_DEG_PER_250M = 0.25 / 111.32;
const LNG_DEG_PER_250M = 0.25 / (111.32 * Math.cos((22.3 * Math.PI) / 180));

function gridIdFor(lat, lng) {
  const minLat = Math.floor(lat / LAT_DEG_PER_250M) * LAT_DEG_PER_250M;
  const minLng = Math.floor(lng / LNG_DEG_PER_250M) * LNG_DEG_PER_250M;
  const cLat = Number((minLat + LAT_DEG_PER_250M / 2).toFixed(5));
  const cLng = Number((minLng + LNG_DEG_PER_250M / 2).toFixed(5));
  return `grid_${cLat}_${cLng}`;
}

function renderGridOverlay() {
  if (!gridOverlayLayer) return;
  gridOverlayLayer.clearLayers();
  if ((!props.showGridOverlay && !props.selectedGridId) || !Array.isArray(props.gridCells)) return;

  for (const g of props.gridCells) {
    const isSelected = Boolean(props.selectedGridId && g.grid_id === props.selectedGridId);
    if (!props.showGridOverlay && !isSelected) continue;

    let bounds = g.bounds;
    if (!Array.isArray(bounds) && typeof g.center_lat === 'number' && typeof g.center_lng === 'number') {
      bounds = [
        [g.center_lat - LAT_DEG_PER_250M / 2, g.center_lng - LNG_DEG_PER_250M / 2],
        [g.center_lat + LAT_DEG_PER_250M / 2, g.center_lng + LNG_DEG_PER_250M / 2],
      ];
    }
    if (!bounds) continue;
    const st = g.status || 'ACTIVE';
    const score = Math.round(g.danger_score || 0);
    const color = st === 'CLEARED'
      ? '#16a34a'
      : st === 'PARTIALLY_CLEARED'
        ? '#2563eb'
        : score > 50
          ? '#dc2626'
          : score > 20
            ? '#f97316'
            : '#eab308';
    const rect = L.rectangle(
      bounds,
      isSelected
        ? {
            color: '#0284c7',
            weight: 3.5,
            dashArray: null,
            fillColor: '#38bdf8',
            fillOpacity: 0.22,
          }
        : {
            color,
            weight: 1.5,
            dashArray: '4 3',
            fillColor: color,
            fillOpacity: st === 'CLEARED' ? 0.06 : 0.14,
          }
    );
    rect.bindTooltip(
      `<strong>${escapeHtml(g.grid_id)}</strong><br>Status: ${escapeHtml(st)}<br>Score: ${score}`,
      { sticky: true }
    );
    rect.on('click', () => emit('gridClick', g.grid_id));
    rect.addTo(gridOverlayLayer);
    if (isSelected) rect.bringToFront();
  }
}

function renderHeatmap() {
  if (!map) return;
  if (heatmapLayer) {
    map.removeLayer(heatmapLayer);
    heatmapLayer = null;
  }
  const mapSize = map.getSize();
  if (!props.showHeatmap || !L.heatLayer || mapSize.x <= 0 || mapSize.y <= 0) return;

  const clearedGridIds = new Set(
    (props.gridCells || []).filter((g) => g.status === 'CLEARED').map((g) => g.grid_id)
  );

  const heatPoints = [];
  if (Array.isArray(props.reports) && props.reports.length > 0) {
    for (const r of props.reports) {
      if (typeof r.lat !== 'number' || typeof r.lng !== 'number') continue;
      if (r.status === 'rescued' || r.status === 'deceased') continue;
      if (clearedGridIds.has(gridIdFor(r.lat, r.lng))) continue;

      let intensity = 0.25;
      if (r.reported_by === 'family') intensity = 0.78;
      else if (['need_help', 'injured'].includes(r.status)) intensity = 0.95;
      else if (['missing', 'awaiting_response', 'potentially_missing', 'verified_missing'].includes(r.status)) intensity = 0.65;
      else if (r.status === 'safe') intensity = 0.20;

      heatPoints.push([r.lat, r.lng, intensity]);
    }
    for (const s of (props.inferredStates || [])) {
      if (s.status !== 'HIGH_RISK_MISSING') continue;
      if (typeof s.lat !== 'number' || typeof s.lng !== 'number') continue;
      if (clearedGridIds.has(gridIdFor(s.lat, s.lng))) continue;
      heatPoints.push([s.lat, s.lng, 0.65]);
    }
  } else if (props.heatmapData.length > 0) {
    for (const p of props.heatmapData) {
      if (typeof p.lat !== 'number' || typeof p.lng !== 'number') continue;
      heatPoints.push([p.lat, p.lng, Math.min(1, Math.max(0.15, (p.weight || 10) / 50))]);
    }
  }

  if (heatPoints.length > 0) {
    // Premier League / Opta-style smooth multi-color KDE density gradient
    heatmapLayer = L.heatLayer(heatPoints, {
      radius: 26,
      blur: 18,
      minOpacity: 0.35,
      max: 1.55,
      maxZoom: 15,
      gradient: {
        0.12: '#1d4ed8',
        0.28: '#06b6d4',
        0.45: '#22c55e',
        0.64: '#eab308',
        0.82: '#f97316',
        1.00: '#dc2626',
      },
    }).addTo(map);
  }
}

function renderAll() {
  if (!map || !reportLayer || !shelterLayer) return;

  reportLayer.clearLayers();
  for (const r of props.reports) {
    const isFuzzy = typeof r.fuzzy_lat === 'number' && typeof r.fuzzy_lng === 'number';
    if (typeof r.lat !== 'number' || typeof r.lng !== 'number') {
      if (!isFuzzy) continue;
    }

    const lat = isFuzzy ? r.fuzzy_lat : r.lat;
    const lng = isFuzzy ? r.fuzzy_lng : r.lng;
    const statusLabel = (r.status || '').replace(/_/g, ' ').toUpperCase();
    
    let sourceIcon = '📱';
    let sourceColor = '#16a34a';
    let sourceBg = '#dcfce7';
    let sourceLabel = 'App Report';
    const sType = r.reported_by === 'family' ? 'proxy' : (r.source || 'app').toLowerCase();
    
    if (sType.includes('sms') || sType === '1-tap sms') {
      sourceIcon = '✉️'; sourceColor = '#2563eb'; sourceBg = '#dbeafe'; sourceLabel = '1-Tap SMS';
    } else if (sType.includes('mesh')) {
      sourceIcon = '📶'; sourceColor = '#0369a1'; sourceBg = '#e0f2fe'; sourceLabel = 'Mesh Relay';
    } else if (sType.includes('proxy')) {
      sourceIcon = '🌐'; sourceColor = '#ca8a04'; sourceBg = '#fef9c3'; sourceLabel = 'Proxy';
    } else if (sType.includes('tsp') || sType.includes('inference')) {
      sourceIcon = '📡'; sourceColor = '#9333ea'; sourceBg = '#f3e8ff'; sourceLabel = 'TSP Inference';
    }

    const badgeHtml = `<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border-radius:4px;font-size:9px;font-weight:bold;background:${sourceBg};color:${sourceColor};margin-top:4px;">${sourceIcon} ${sourceLabel}</span>`;
    const tooltipHtml = `<strong>${r.name}</strong><br>${statusLabel}` +
      (r.distance_km != null ? `<br>${r.distance_km.toFixed(1)} km` : '') +
      (isFuzzy ? `<br><em>Approximate Location</em>` : '') +
      `<br>${badgeHtml}`;

    let mapItem;
    if (isFuzzy) {
      mapItem = L.circle([lat, lng], {
        radius: r.fuzzy_radius_m || 250,
        color: STATUS_COLORS[r.status] || '#475569',
        fillColor: STATUS_COLORS[r.status] || '#475569',
        fillOpacity: 0.2,
        weight: 2
      });
    } else {
      mapItem = L.marker([lat, lng], { icon: reportIcon(r.status, r.priority ?? 3) });
    }

    mapItem.bindTooltip(tooltipHtml, { sticky: true });
    mapItem.on('click', () => { 
      emit('markerClick', r.id); 
      if (isFuzzy) {
        map.fitBounds(mapItem.getBounds());
      } else {
        map.flyTo([lat, lng], Math.max(map.getZoom(), 14)); 
      }
    });
    mapItem.addTo(reportLayer);
  }

  shelterLayer.clearLayers();
  for (const s of props.shelters) {
    if (typeof s.lat !== 'number' || typeof s.lng !== 'number') continue;
    const marker = L.marker([s.lat, s.lng], { icon: shelterIcon(s.type) });
    marker.bindTooltip(
      `<strong>${s.name}</strong><br><em>${s.type}</em>` +
      (s.capacity ? `<br>Capacity: ${s.capacity}` : '') +
      (s.phone    ? `<br>${s.phone}`               : ''),
      { sticky: true }
    );
    marker.on('click', () => map.flyTo([s.lat, s.lng], Math.max(map.getZoom(), 14)));
    marker.addTo(shelterLayer);
  }

  disasterLayer.clearLayers();
  for (const d of props.disasters) {
    if (typeof d.lat !== 'number' || typeof d.lng !== 'number') continue;
    const color = d.zone_color || (d.type === 'fire' ? '#dc2626' : d.type === 'landslide' ? '#d97706' : d.type === 'tsunami' ? '#0284c7' : '#16335A');
    if (Array.isArray(d.affected_zone) && d.affected_zone.length >= 3) {
      const poly = L.polygon(d.affected_zone, {
        color,
        fillColor:   color,
        fillOpacity: 0.18,
        weight:      2.5,
        dashArray:   '6 4',
      });
      poly.bindTooltip(`<strong>${(d.type || '').toUpperCase()}</strong><br>${d.description || ''}`, { sticky: true });
      poly.on('click', () => map.fitBounds(poly.getBounds().pad(0.15)));
      poly.addTo(disasterLayer);
    } else {
      const circle = L.circle([d.lat, d.lng], {
        radius:      (d.radius_km || 1) * 1000,
        color,
        fillColor:   color,
        fillOpacity: 0.06,
        weight:      2,
        dashArray:   '6 4',
      });
      circle.bindTooltip(`<strong>${(d.type || '').toUpperCase()}</strong><br>${d.radius_km} km radius${d.description ? `<br>${d.description}` : ''}`, { sticky: true });
      circle.on('click', () => map.fitBounds(circle.getBounds().pad(0.2)));
      circle.addTo(disasterLayer);
    }
  }

  render3dBuildings();
  renderGridOverlay();
  renderGovOverlay();
  renderHeatmap();

  if (!hasFittedOnce) {
    fitToContent();
  }
}

/**
 * Render Phase 3B replay or +15m/+30m forecast contours and drift arrow.
 * DOUBLE-GUARDED (FR-8.5): renders strictly when `route.path === '/gov'` AND
 * `govOverlay.active === true` so FamilyView.vue and TabHeatmap3D.vue never
 * display gov command overlays.
 */
function renderGovOverlay() {
  if (!map || !govOverlayLayer) return;
  govOverlayLayer.clearLayers();
  if (route.path !== '/gov' || !govOverlay.active) return;

  const isForecast = govOverlay.mode === 'forecast';
  const cells = isForecast ? govOverlay.forecastCells : govOverlay.replayCells;

  for (const c of cells || []) {
    const score = isForecast ? (Number(c.predicted_score) || 0) : (Number(c.danger_score) || 0);
    if (score <= 0) continue;

    let bounds = c.bounds;
    if (!Array.isArray(bounds) || bounds.length < 2) {
      if (typeof c.center_lat !== 'number' || typeof c.center_lng !== 'number') continue;
      const halfLat = 0.25 / 111.32 / 2;
      const halfLng = 0.25 / (111.32 * Math.cos((22.3 * Math.PI) / 180)) / 2;
      bounds = [
        [c.center_lat - halfLat, c.center_lng - halfLng],
        [c.center_lat + halfLat, c.center_lng + halfLng],
      ];
    }

    const isEmerging = isForecast && Boolean(c.emerging_high_risk);
    const color = isForecast
      ? (isEmerging ? '#d97706' : '#dc2626')
      : (score >= 10 ? '#9333ea' : '#6366f1');

    const rect = L.rectangle(bounds, {
      color,
      weight: isEmerging ? 2.5 : 1.5,
      dashArray: isForecast ? '6 4' : '3 3',
      fillColor: color,
      fillOpacity: isEmerging ? 0.28 : 0.16,
    });

    const title = isForecast
      ? `+${govOverlay.horizonMin}m Forecast · ${escapeHtml(c.grid_id)}`
      : `Replay (${escapeHtml(govOverlay.replayLabel)}) · ${escapeHtml(c.grid_id)}`;
    const popLine = isForecast
      ? (c.population_known ? `<br>Exposed: ${c.exposed_population} people` : '<br>Exposed: Unknown (no telemetry)')
      : '';
    rect.bindTooltip(`<strong>${title}</strong><br>Score: ${score}${popLine}`, { sticky: true });
    rect.addTo(govOverlayLayer);
  }

  // Draw observed migration drift arrow when forecasting with a migration vector
  if (isForecast && govOverlay.migrationVector && govOverlay.centroid) {
    const { lat, lng } = govOverlay.centroid;
    const { d_lat, d_lng, compass, speed_m_per_15m } = govOverlay.migrationVector;
    if (typeof lat === 'number' && typeof lng === 'number' && (d_lat || d_lng)) {
      const scale = Math.max(1, govOverlay.horizonMin / 15);
      const endLat = lat + (Number(d_lat) || 0) * scale;
      const endLng = lng + (Number(d_lng) || 0) * scale;
      const arrow = L.polyline([[lat, lng], [endLat, endLng]], {
        color: '#b45309',
        weight: 3,
        dashArray: '8 4',
      });
      arrow.bindTooltip(
        `<strong>Drift Vector: ${escapeHtml(compass)}</strong><br>${speed_m_per_15m} m / 15m`,
        { sticky: true }
      );
      arrow.addTo(govOverlayLayer);
    }
  }
}

function fitToContent() {
  if (!map) return;
  const polygonPts = [];
  for (const d of props.disasters) {
    if (Array.isArray(d.affected_zone) && d.affected_zone.length >= 3) {
      for (const v of d.affected_zone) {
        if (Array.isArray(v) && typeof v[0] === 'number' && typeof v[1] === 'number') polygonPts.push(v);
      }
    }
  }
  const pts = [
    ...props.reports.filter((r) => typeof (r.fuzzy_lat ?? r.lat) === 'number').map((r) => [r.fuzzy_lat ?? r.lat, r.fuzzy_lng ?? r.lng]),
    ...props.shelters.filter((s) => typeof s.lat === 'number').map((s) => [s.lat, s.lng]),
    ...props.disasters.filter((d) => typeof d.lat === 'number').map((d) => [d.lat, d.lng]),
    ...polygonPts,
  ];
  if (pts.length > 0) {
    const size = map.getSize();
    if (size.x > 0 && size.y > 0) {
      try {
        map.fitBounds(L.latLngBounds(pts).pad(0.2));
        hasFittedOnce = true;
      } catch {}
    }
  }
}

onMounted(() => {
  if (!mapEl.value) return;
  map = L.map(mapEl.value, { center: [22.3, 114.1], zoom: 6, zoomControl: true });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '© OpenStreetMap contributors',
    maxZoom: 19,
  }).addTo(map);

  reportLayer      = L.layerGroup().addTo(map);
  shelterLayer     = L.layerGroup().addTo(map);
  disasterLayer    = L.layerGroup().addTo(map);
  building3dLayer  = L.layerGroup().addTo(map);
  gridOverlayLayer = L.layerGroup().addTo(map);
  govOverlayLayer  = L.layerGroup().addTo(map);

  // Surface the live map centre so callers can show real, updating coordinates.
  map.on('moveend', () => {
    const c = map.getCenter();
    emit('move', { lat: c.lat, lng: c.lng });
  });

  renderAll();
  nextTick(() => {
    if (map) {
      try {
        map.invalidateSize({ animate: false });
        renderHeatmap();
        if (!hasFittedOnce) fitToContent();
      } catch {}
    }
  });
  if (typeof ResizeObserver !== 'undefined' && mapEl.value) {
    resizeObserver = new ResizeObserver(() => {
      if (!map) return;
      if (rafResizeId) cancelAnimationFrame(rafResizeId);
      rafResizeId = requestAnimationFrame(() => {
        if (!map) return;
        try {
          map.invalidateSize({ animate: false });
          renderHeatmap();
          if (!hasFittedOnce) fitToContent();
        } catch {}
      });
    });
    resizeObserver.observe(mapEl.value);
  }
});

watch(
  () => [props.reports, props.shelters, props.disasters, props.heatmapData, props.gridCells, props.inferredStates, props.showHeatmap, props.showGridOverlay, props.selectedGridId],
  renderAll,
  { deep: true }
);

watch(
  () => [route.path, govOverlay.active, govOverlay.mode, govOverlay.horizonMin, govOverlay.replayCells, govOverlay.forecastCells, govOverlay.migrationVector],
  renderGovOverlay,
  { deep: true }
);

onUnmounted(() => {
  if (govOverlayLayer) { govOverlayLayer.clearLayers(); govOverlayLayer = null; }
  if (rafResizeId) { cancelAnimationFrame(rafResizeId); rafResizeId = null; }
  if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; }
  if (map) { map.remove(); map = null; }
});

// Callable from the parent — e.g. clicking a person/facility in a side list
// pans the map to it, same as clicking the marker itself.
function flyTo(lat, lng, zoom = 14, exact = false) {
  if (map && typeof lat === 'number' && typeof lng === 'number') {
    hasFittedOnce = true;
    try {
      map.stop();
      map.invalidateSize({ animate: false });
      const targetZoom = exact ? zoom : Math.max(map.getZoom(), zoom);
      map.setView([lat, lng], targetZoom, { animate: true });
    } catch {}
  }
}
function fitBounds(bounds, pad = 0.12) {
  if (map && Array.isArray(bounds) && bounds.length >= 2) {
    hasFittedOnce = true;
    try {
      map.stop();
      map.invalidateSize({ animate: false });
      map.fitBounds(L.latLngBounds(bounds).pad(pad), { animate: true });
    } catch {}
  }
}
function invalidateSize() {
  if (map) {
    try {
      map.invalidateSize({ animate: false });
      renderHeatmap();
    } catch {}
  }
}
defineExpose({ flyTo, fitBounds, invalidateSize });
</script>

<template>
  <div ref="mapEl" class="leaflet-map"></div>
</template>
