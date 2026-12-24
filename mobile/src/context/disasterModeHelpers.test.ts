import { describe, it, expect, vi } from 'vitest';
import {
  applyDisasterDeactivated,
  computeDisasterGate,
  handleMissingAlertPayload,
  type DisasterLike,
  type LovedOneAlertLike,
} from './disasterModeHelpers';

const HK_LOC = { lat: 22.28, lng: 114.16 };

const D1: DisasterLike = {
  id: 'dis-1',
  active: true,
  lat: 22.28,
  lng: 114.16,
  radius_km: 5,
  severity: 5,
  started_at: 2000,
};

const D2: DisasterLike = {
  id: 'dis-2',
  active: true,
  lat: 22.281,
  lng: 114.161,
  radius_km: 5,
  severity: 3,
  started_at: 1000,
};

describe('P1-1 Mobile Socket.IO Event Parity (disasterModeHelpers)', () => {
  it('lifts the Disaster-Mode Gate and prunes lovedOneAlerts when the only active disaster is deactivated', () => {
    const flagged = new Set<string>(['dis-1']);
    const alerts: LovedOneAlertLike[] = [
      { id: 'lov-1', disaster: { id: 'dis-1' } },
      { id: 'lov-2', disaster: { id: 'dis-other' } },
    ];

    const next = applyDisasterDeactivated({
      disasters: [D1],
      serverFlaggedIds: flagged,
      lovedOneAlerts: alerts,
      payload: { id: 'dis-1' },
    });

    expect(next.changed).toBe(true);
    expect(next.disasters).toEqual([]);
    expect(next.serverFlaggedIds.has('dis-1')).toBe(false);
    expect(next.lovedOneAlerts).toEqual([{ id: 'lov-2', disaster: { id: 'dis-other' } }]);

    const gate = computeDisasterGate(next.disasters, HK_LOC, new Set(), next.serverFlaggedIds);
    expect(gate.inDisasterZone).toBe(false);
    expect(gate.activeDisaster).toBeNull();
  });

  it('keeps the Disaster-Mode Gate active and transitions cleanly to D2 when D1 & D2 overlap and D1 is deactivated', () => {
    const flagged = new Set<string>(['dis-1', 'dis-2']);
    const initialGate = computeDisasterGate([D1, D2], HK_LOC, new Set(), flagged);
    expect(initialGate.activeDisaster?.id).toBe('dis-1');

    const next = applyDisasterDeactivated({
      disasters: [D1, D2],
      serverFlaggedIds: flagged,
      lovedOneAlerts: [],
      payload: { id: 'dis-1' },
    });

    const gate = computeDisasterGate(next.disasters, HK_LOC, new Set(), next.serverFlaggedIds);
    expect(gate.inDisasterZone).toBe(true);
    expect(gate.activeDisaster?.id).toBe('dis-2');
  });

  it('safely ignores null or missing id payloads on disaster_deactivated', () => {
    const flagged = new Set<string>(['dis-1']);
    const resNull = applyDisasterDeactivated({
      disasters: [D1],
      serverFlaggedIds: flagged,
      lovedOneAlerts: [],
      payload: null,
    });
    const resEmpty = applyDisasterDeactivated({
      disasters: [D1],
      serverFlaggedIds: flagged,
      lovedOneAlerts: [],
      payload: {},
    });

    expect(resNull.changed).toBe(false);
    expect(resNull.disasters).toHaveLength(1);
    expect(resEmpty.changed).toBe(false);
    expect(resEmpty.disasters).toHaveLength(1);
  });

  it('handles missing_alert non-blockingly without throwing on rejected refresh or empty payloads', () => {
    const refreshOk = vi.fn().mockResolvedValue(undefined);
    const r1 = handleMissingAlertPayload({ ids: ['rep-1', 'rep-2'] }, refreshOk);
    expect(r1.ids).toEqual(['rep-1', 'rep-2']);
    expect(r1.triggeredRefresh).toBe(true);
    expect(refreshOk).toHaveBeenCalledTimes(1);

    const refreshFail = vi.fn().mockRejectedValue(new Error('offline'));
    expect(() => handleMissingAlertPayload({ ids: ['rep-3'] }, refreshFail)).not.toThrow();

    const refreshUnused = vi.fn();
    const rEmpty = handleMissingAlertPayload(null, refreshUnused);
    expect(rEmpty.ids).toEqual([]);
    expect(rEmpty.triggeredRefresh).toBe(false);
    expect(refreshUnused).not.toHaveBeenCalled();
  });
});
