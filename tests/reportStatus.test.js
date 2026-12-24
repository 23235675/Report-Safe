import { describe, it, expect } from 'vitest';
const {
  CANONICAL_STATUSES,
  DISTRESS_STATUSES,
  RESOLVED_STATUSES,
  LEGACY_CLEARANCE_ALIASES,
  normalizeStatus,
} = require('../server/src/lib/reportStatus');

describe('P0-1 Canonical Report Status Helper (reportStatus.js)', () => {
  it('exposes the 9 canonical lowercase statuses and disjoint active/resolved sets', () => {
    expect(CANONICAL_STATUSES).toEqual([
      'safe',
      'injured',
      'need_help',
      'awaiting_response',
      'potentially_missing',
      'missing',
      'verified_missing',
      'rescued',
      'deceased',
    ]);
    expect(DISTRESS_STATUSES).toEqual(
      expect.arrayContaining(['need_help', 'awaiting_response', 'injured', 'potentially_missing', 'missing', 'verified_missing'])
    );
    expect(RESOLVED_STATUSES).toEqual(['safe', 'rescued', 'deceased']);
    expect(LEGACY_CLEARANCE_ALIASES).toEqual(expect.arrayContaining(['UNRESPONSIVE', 'MISSING']));
  });

  it('normalizes legacy uppercase and quick-reply aliases to canonical lowercase statuses', () => {
    expect(normalizeStatus('UNRESPONSIVE')).toBe('awaiting_response');
    expect(normalizeStatus('unresponsive')).toBe('awaiting_response');
    expect(normalizeStatus('MISSING')).toBe('missing');
    expect(normalizeStatus('SAFE')).toBe('safe');
    expect(normalizeStatus('DISTRESS')).toBe('need_help');
    expect(normalizeStatus('trapped')).toBe('need_help');
    expect(normalizeStatus('TRAPPED')).toBe('need_help');
    expect(normalizeStatus('injured')).toBe('injured');
    expect(normalizeStatus('need_help')).toBe('need_help');
    expect(normalizeStatus('awaiting_response')).toBe('awaiting_response');
    expect(normalizeStatus('potentially_missing')).toBe('potentially_missing');
    expect(normalizeStatus('verified_missing')).toBe('verified_missing');
    expect(normalizeStatus('rescued')).toBe('rescued');
    expect(normalizeStatus('deceased')).toBe('deceased');
  });

  it('returns fallback (or null) for unknown statuses', () => {
    expect(normalizeStatus('bogus')).toBeNull();
    expect(normalizeStatus('', { fallback: 'need_help' })).toBe('need_help');
    expect(normalizeStatus(null, { fallback: 'need_help' })).toBe('need_help');
  });
});
