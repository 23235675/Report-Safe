import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock import.meta.env
vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:3000');

// Mock fetch before importing api.js
global.fetch = vi.fn();

// We need to dynamic import to ensure the mock is active before the module is evaluated
const api = await import('../web/src/api.js');

describe('Web API - getHeatmap & submitQuickReply', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('getHeatmap should fetch from /api/zones/heatmap and return the heatmap data', async () => {
    const mockResponse = { ok: true, data: [{ lat: 10, lng: 20, weight: 0.8 }] };
    
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => mockResponse
    });

    const result = await api.getHeatmap();
    
    expect(global.fetch).toHaveBeenCalledWith('http://localhost:3000/api/zones/heatmap', expect.any(Object));
    expect(result).toEqual({ ok: true, data: mockResponse.data, heatmap: mockResponse.data });
  });

  it('submitQuickReply should post to /api/quick-reply/:token', async () => {
    const mockResponse = { ok: true, data: { id: 123 } };
    
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => mockResponse
    });

    const result = await api.submitQuickReply('fake-token', 'SAFE', 12.34, 56.78);
    
    expect(global.fetch).toHaveBeenCalledWith('http://localhost:3000/api/quick-reply/fake-token', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ token: 'fake-token', status: 'SAFE', lat: 12.34, lng: 56.78 })
    }));
    expect(result).toEqual(mockResponse);
  });

  it('request preserves Content-Type: application/json even when auth headers are passed', async () => {
    global.fetch.mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: {} }) });
    api.setAuthSession({ access_token: 'tok-abc' });
    await api.submitReport({ id: 'r1', name: 'Test', status: 'injured' });
    const [, fetchOpts] = global.fetch.mock.calls[0];
    expect(fetchOpts.headers['Content-Type']).toBe('application/json');
    expect(fetchOpts.headers.Authorization).toBe('Bearer tok-abc');
  });

  it('clearDangerZone sends gov Bearer token and valid UUID rescuerId', async () => {
    global.fetch.mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: { status: 'CLEARED' } }) });
    await api.clearDangerZone('grid_22.3_114.2', 'GOV-TEST-TOKEN', { floor_from: 1, floor_to: 5 });
    const [url, fetchOpts] = global.fetch.mock.calls[0];
    expect(url).toBe('http://localhost:3000/api/zones/grid_22.3_114.2/clear');
    expect(fetchOpts.headers.Authorization).toBe('Bearer GOV-TEST-TOKEN');
    expect(fetchOpts.headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(fetchOpts.body);
    expect(body.rescuerId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(body.floor_from).toBe(1);
    expect(body.floor_to).toBe(5);
  });
});
