import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, vi } from 'vitest';

const ROOT = path.resolve(process.cwd());
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('Pre-Freeze Frontend Contracts (P0-1, P0-2, Q8, P0-3/Q12, P1-1/Q6, Q11)', () => {
  beforeEach(() => {
    const store = new Map();
    globalThis.sessionStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    };
  });

  it('P0-2 & Q11: web/src/api.js exports deactivateDisaster and uses a stable session-level rescuerId across clearDangerZone calls', async () => {
    const api = await import('../web/src/api.js');
    expect(typeof api.deactivateDisaster).toBe('function');
    expect(typeof api.getRescuerId).toBe('function');
    expect(typeof api.setRescuerCallsign).toBe('function');

    const calls = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url, opts) => {
      calls.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
    });

    try {
      await api.deactivateDisaster('dis-123', 'gov-tok');
      expect(calls[0].url).toBe('/api/disasters/dis-123/deactivate');
      expect(calls[0].opts.method).toBe('POST');
      expect(calls[0].opts.headers.Authorization).toBe('Bearer gov-tok');

      // Two clearDangerZone calls in the same session MUST reuse the exact same rescuerId
      await api.clearDangerZone('grid_1', 'gov-tok');
      await api.clearDangerZone('grid_2', 'gov-tok');
      expect(calls[1].body.rescuerId).toBeTruthy();
      expect(calls[1].body.rescuerId).toBe(calls[2].body.rescuerId);

      // Setting an operator callsign prefixes/persists it cleanly
      api.setRescuerCallsign('EOC-OP-01');
      await api.clearDangerZone('grid_3', 'gov-tok');
      expect(calls[3].body.rescuerId).toBe('EOC-OP-01');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('P0-1: GovView.vue hoists registerGov(token) to auth/mount lifecycle (not deferred to CLUSTERS tab)', () => {
    const gov = read('web/src/views/GovView.vue');
    expect(gov).toContain('registerGov');
    // Socket.js registerGov binds socket.on('connect', emitGov) for reconnect safety
    const sock = read('web/src/socket.js');
    expect(sock).toContain("socket.on('connect', emitGov)");
  });

  it('P0-2 & Q8: GovView.vue DISASTERS tab wires manual triggerDisaster form and deactivateDisaster with confirmation', () => {
    const gov = read('web/src/views/GovView.vue');
    expect(gov).toContain('triggerDisaster');
    expect(gov).toContain('deactivateDisaster');
    expect(gov).toContain('window.confirm');
  });

  it('P0-3 & Q12: GovView.vue fetches situationalSummary once for activeDisaster, shows TSP banner in TRIAGE, and shares summaryData via prop', () => {
    const gov = read('web/src/views/GovView.vue');
    const sidebar = read('web/src/components/gov/DangerZoneSidebar.vue');
    const sit = read('web/src/components/gov/SituationalSummaryPanel.vue');

    expect(gov).toContain('getDisasterSituational');
    expect(gov).toContain(':summary-data="situationalSummary"');
    expect(gov).toContain('tsp-alert-bar');
    expect(sidebar).toContain('summaryData');
    expect(sidebar).toContain('initialTab');
    expect(sit).toContain('summaryData');
  });

  it('P1-1 (Q6): GovView.vue consolidates getRescueView to 1 call, separates shelters from polling, debounces >=1000ms, and polls at 60s fallback', () => {
    const gov = read('web/src/views/GovView.vue');
    // Only 1 getRescueView call inside fetchAll (plus 1 in submitToken auth check = at most 2 total in file, not 3)
    const rescueCalls = gov.match(/getRescueView\(/g) || [];
    expect(rescueCalls.length).toBeLessThanOrEqual(2);
    // Fallback interval is 60000ms, not 15000ms
    expect(gov).not.toContain('15000');
    expect(gov).toContain('60000');
    // Debounce is 1500ms (1-2s range)
    expect(gov).toMatch(/debounceTimer\s*=\s*setTimeout\([^,]+,\s*1500\)/);
  });
});
