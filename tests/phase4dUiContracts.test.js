'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

const ROOT = path.resolve(process.cwd());
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('Phase 4D — EOC UI & Admin Dark Console Contracts', () => {
  it('GovView.vue preserves crisp light style + Tactical Routing Control, removes legacy charts/facilities, and mounts Situational/Timeline/Forecast panels', () => {
    const gov = read('web/src/views/GovView.vue');

    // Keeps light theme (eoc-light), NOT dark AI theme
    expect(gov).toContain('eoc-light');
    expect(gov).not.toContain('eoc-dark');

    // Keeps Tactical Routing Control + MapLibreMap + EOC Realtime Logs
    expect(gov).toContain('TACTICAL ROUTING CONTROL');
    expect(gov).toContain('<MapLibreMap');
    expect(gov).toContain('EOC REALTIME TRANSMISSION LOGS');

    // Removed legacy bottom & right sections + hand-coded radar/ring SVGs
    expect(gov).not.toContain('STATUS DISTRIBUTION — BY DISASTER');
    expect(gov).not.toContain('RISK RADAR — CURRENT vs GLOBAL');
    expect(gov).not.toContain('ALLOCATION METRIC DISTRIBUTION');
    expect(gov).not.toContain('class="facility-list"');
    expect(gov).not.toContain('class="radar-svg"');

    // Mounts real Phase 3/4 core EOC panels directly in GovView right & bottom docks
    expect(gov).toContain('<SituationalSummaryPanel');
    expect(gov).toContain('<TimelineScrubberPanel');
    expect(gov).toContain('<ForecastPanel');

    // Style C Industrial Terminal: 2px charcoal map bezel + tabular-nums
    expect(gov).toContain('border: 2px solid #0d0d0d');
    expect(gov).toContain('tabular-nums');
  });

  it('AdminView.vue applies Style C zero-blue pure charcoal theme (.eoc-dark) while preserving full 7-tab backend architecture and zero embedded 3D map', () => {
    const admin = read('web/src/views/AdminView.vue');

    expect(admin).toContain('eoc-dark');
    expect(admin).not.toContain('MapLibreMap');
    expect(admin).toContain('#0d0d0d');
    expect(admin).toContain('#141414');
    expect(admin).not.toContain('backdrop-filter');
    expect(admin).not.toContain('radial-gradient');
    expect(admin).not.toContain('#060b16');

    // Preserves all 7 real operations tabs
    for (const tab of ['overview', 'users', 'reports', 'disasters', 'links', 'devices', 'audit']) {
      expect(admin).toContain(`'${tab}'`);
    }
    expect(admin).toContain('openCreate');
    expect(admin).toContain('openEdit');
    expect(admin).toContain('confirmDelete');
  });

  it('PeopleDrilldownModal.vue keeps Teleport to body, Escape close, and .eoc-light scoping', () => {
    const modal = read('web/src/components/gov/PeopleDrilldownModal.vue');
    expect(modal).toContain('<Teleport to="body">');
    expect(modal).toContain('eoc-light');
    expect(modal).toContain('Escape');
  });

  it('MapLibreMap.vue renders 3D SOS columns AFTER CSDI building footprints so SOS pillars have higher click priority', () => {
    const mapSrc = read('web/src/components/MapLibreMap.vue');
    const csdiIdx = mapSrc.indexOf("id: 'rs-hk-csdi-buildings'");
    const sosIdx = mapSrc.indexOf("id: 'rs-3d-sos-columns'");
    expect(csdiIdx).toBeGreaterThan(-1);
    expect(sosIdx).toBeGreaterThan(csdiIdx);
  });
});
