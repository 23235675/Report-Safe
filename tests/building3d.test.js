import { describe, it, expect } from 'vitest';
import {
  extractPrimaryOuterRing,
  findActiveDangerGridForBuilding,
  estimateBuildingFloors,
  normalizeFootprintClipPath,
  parseFloorNumber,
  assignReportsToBuildings,
  buildWindowedFloors,
  formatGridCoord,
} from '../web/src/lib/building3d.js';

const HSBC_RING = [
  [114.1590, 22.2797],
  [114.1598, 22.2797],
  [114.1598, 22.2803],
  [114.1590, 22.2803],
  [114.1590, 22.2797],
];

const ADJACENT_RING = [
  [114.1600, 22.2797],
  [114.1608, 22.2797],
  [114.1608, 22.2803],
  [114.1600, 22.2803],
  [114.1600, 22.2797],
];

describe('building3d spatial & floor utilities', () => {
  it('extractPrimaryOuterRing handles Polygon and MultiPolygon (picking largest outer ring)', () => {
    const poly = { type: 'Polygon', coordinates: [HSBC_RING] };
    expect(extractPrimaryOuterRing(poly)).toHaveLength(5);

    const smallAnnex = [
      [114.1500, 22.2700],
      [114.1501, 22.2700],
      [114.1501, 22.2701],
      [114.1500, 22.2701],
    ];
    const multi = {
      type: 'MultiPolygon',
      coordinates: [[smallAnnex], [HSBC_RING]],
    };
    const extracted = extractPrimaryOuterRing(multi);
    expect(extracted[0]).toEqual([114.1590, 22.2797]);
  });

  it('findActiveDangerGridForBuilding matches centroid or vertex in non-CLEARED grid and ignores CLEARED', () => {
    const activeGrid = {
      grid_id: 'grid_22.28000_114.15940',
      center_lat: 22.2800,
      center_lng: 114.1594,
      danger_score: 85,
      status: 'ACTIVE',
    };
    const clearedGrid = {
      grid_id: 'grid_22.28000_114.15940',
      center_lat: 22.2800,
      center_lng: 114.1594,
      danger_score: 90,
      status: 'CLEARED',
    };
    const farGrid = {
      grid_id: 'grid_22.35000_114.20000',
      center_lat: 22.3500,
      center_lng: 114.2000,
      danger_score: 70,
      status: 'ACTIVE',
    };

    expect(findActiveDangerGridForBuilding(HSBC_RING, [clearedGrid, farGrid])).toBeNull();
    const hit = findActiveDangerGridForBuilding(HSBC_RING, [clearedGrid, activeGrid, farGrid]);
    expect(hit?.grid_id).toBe('grid_22.28000_114.15940');
  });

  it('estimateBuildingFloors prefers explicit floors and estimates with Est. tag from height_m', () => {
    const explicit = estimateBuildingFloors({ floors: 88, height_m: 412, building_type: 'Commercial' });
    expect(explicit.totalFloors).toBe(88);
    expect(explicit.estimated).toBe(false);
    expect(explicit.label).toBe('88F (412m)');

    const estRes = estimateBuildingFloors({ floors: null, height_m: 96, building_type: 'Residential' });
    expect(estRes.totalFloors).toBe(32);
    expect(estRes.estimated).toBe(true);
    expect(estRes.label).toBe('Est. 32F (96m)');

    const estComm = estimateBuildingFloors({ floors: 0, height_m: 114, building_type: 'Commercial' });
    expect(estComm.totalFloors).toBe(30);
    expect(estComm.estimated).toBe(true);
    expect(estComm.label).toBe('Est. 30F (114m)');
  });

  it('normalizeFootprintClipPath produces valid CSS polygon without NaN', () => {
    const { clipPath, aspectRatio } = normalizeFootprintClipPath(HSBC_RING);
    expect(clipPath.startsWith('polygon(')).toBe(true);
    expect(clipPath.includes('NaN')).toBe(false);
    expect(aspectRatio).toBeGreaterThanOrEqual(0.55);
    expect(aspectRatio).toBeLessThanOrEqual(2.0);
  });

  it('parseFloorNumber handles HK floor formats and UNSPECIFIED fallback', () => {
    expect(parseFloorNumber('20/F')).toEqual({ num: 20, label: '20/F', unspecified: false });
    expect(parseFloorNumber('G/F')).toEqual({ num: 0, label: 'G/F', unspecified: false });
    expect(parseFloorNumber('B2')).toEqual({ num: -2, label: 'B2', unspecified: false });
    expect(parseFloorNumber('')).toEqual({ num: null, label: 'UNSPECIFIED', unspecified: true });
  });

  it('assignReportsToBuildings prevents duplicate assignment across adjacent buildings and tags approx', () => {
    const buildings = [
      { key: 'hsbc', name_en: 'HSBC Main Building', name_tc: '滙豐總行大廈', ring: HSBC_RING },
      { key: 'adj', name_en: 'Adjacent Tower', name_tc: '鄰座大廈', ring: ADJACENT_RING },
    ];
    const reports = [
      // Inside HSBC polygon -> exact
      { id: 'r1', lat: 22.2800, lng: 114.1594, floor: '20/F', status: 'need_help' },
      // Between HSBC and Adjacent (closer to HSBC: ~10m east of HSBC, ~10m west of Adj -> nearest wins ONCE)
      { id: 'r2', lat: 22.2800, lng: 114.15985, floor: '12/F', status: 'potentially_missing' },
      // Far away (500m away) -> unassigned
      { id: 'r3', lat: 22.2850, lng: 114.1650, floor: '5/F', status: 'safe' },
    ];

    const assigned = assignReportsToBuildings(reports, buildings, 35);
    const hsbcList = assigned.get('hsbc');
    const adjList = assigned.get('adj');

    // r1 inside HSBC (approx: false), r2 nearest to HSBC (approx: true), NOT duplicated in adj
    expect(hsbcList.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(hsbcList[0].approx).toBe(false);
    expect(hsbcList[1].approx).toBe(true);
    expect(adjList).toHaveLength(0);
  });

  it('buildWindowedFloors caps 88-floor skyscraper cutaway to <= 8 plates while keeping full spine & unspecified reports', () => {
    const reports = [
      { id: 'a', floor: '88/F', status: 'need_help' },
      { id: 'b', floor: '42/F', status: 'potentially_missing' },
      { id: 'c', floor: '', status: 'injured' },
    ];
    const res = buildWindowedFloors({
      totalFloors: 88,
      reports,
      selectedFloor: null,
      maxWindow: 8,
      mode: 'focus',
    });

    expect(res.elevationSpine).toHaveLength(89); // 88F down to G/F (0)
    expect(res.visibleFloors.length).toBeLessThanOrEqual(8);
    expect(res.unspecifiedReports).toHaveLength(1);
    expect(res.activeFloor).toBe(88);
    expect(formatGridCoord('grid_22.27924_114.16039')).toBe('22.279°N, 114.160°E');
  });
});
