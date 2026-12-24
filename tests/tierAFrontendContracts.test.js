import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';

const ROOT = path.resolve(process.cwd());
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('Tier A Frontend & Mobile Software Hardening (GAP-11, P1-3, GAP-15)', () => {
  it('GAP-11 & P1-3: web/src/api.js exports requestOtp and missing-persons CRUD helpers with proper HTTP contracts', async () => {
    const api = await import('../web/src/api.js');
    expect(typeof api.requestOtp).toBe('function');
    expect(typeof api.listMissingPersons).toBe('function');
    expect(typeof api.createMissingPerson).toBe('function');
    expect(typeof api.updateMissingPerson).toBe('function');
    expect(typeof api.closeMissingPerson).toBe('function');

    const calls = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url, opts) => {
      calls.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) };
    });

    try {
      await api.requestOtp('+85291234567');
      expect(calls[0].url).toBe('/api/users/request-otp');
      expect(calls[0].opts.method).toBe('POST');

      await api.listMissingPersons('gov-tok');
      expect(calls[1].url).toBe('/api/missing-persons');
      expect(calls[1].opts.headers.Authorization).toBe('Bearer gov-tok');

      await api.createMissingPerson({ name: 'Missing Citizen', notes: 'Last seen Central' }, 'gov-tok');
      expect(calls[2].url).toBe('/api/missing-persons');
      expect(calls[2].opts.method).toBe('POST');

      await api.updateMissingPerson('mp-1', { case_status: 'investigating' }, 'gov-tok');
      expect(calls[3].url).toBe('/api/missing-persons/mp-1');
      expect(calls[3].opts.method).toBe('PUT');

      await api.closeMissingPerson('mp-1', 'gov-tok');
      expect(calls[4].url).toBe('/api/missing-persons/mp-1');
      expect(calls[4].opts.method).toBe('DELETE');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('GAP-11: AccountView.vue wires optional OTP request and code verification flow', () => {
    const acc = read('web/src/views/AccountView.vue');
    expect(acc).toContain('requestOtp');
    expect(acc).toContain('otpCode');
  });

  it('P1-3: GovView.vue wires Missing Person Cases management tab (list, open, close)', () => {
    const gov = read('web/src/views/GovView.vue');
    expect(gov).toContain('listMissingPersons');
    expect(gov).toContain('createMissingPerson');
    expect(gov).toContain('closeMissingPerson');
    expect(gov).toContain("activeSection === 'missing'");
  });

  it('GAP-15: mobile apiClient.ts supports requestOtp and PendingReport.location_precision', () => {
    const mobApi = read('mobile/src/api/apiClient.ts');
    expect(mobApi).toContain('location_precision?:');
    expect(mobApi).toContain('/api/users/request-otp');
  });
});
