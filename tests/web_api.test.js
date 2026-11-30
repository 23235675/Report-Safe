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

  it('submitQuickReply should post to /api/reports/quick', async () => {
    const mockResponse = { ok: true, data: { id: 123 } };
    
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => mockResponse
    });

    const result = await api.submitQuickReply('fake-token', 'SAFE', 12.34, 56.78);
    
    expect(global.fetch).toHaveBeenCalledWith('http://localhost:3000/api/reports/quick', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ token: 'fake-token', status: 'SAFE', lat: 12.34, lng: 56.78 })
    }));
    expect(result).toEqual(mockResponse);
  });
});
