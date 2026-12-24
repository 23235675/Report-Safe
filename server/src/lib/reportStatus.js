'use strict';

/**
 * Canonical 9-status report enum & normalization helper (Single Source of Truth).
 * Grounded in docs/architecture/02-canonical-data-model.md.
 */

const CANONICAL_STATUSES = Object.freeze([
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

const CANONICAL_SET = new Set(CANONICAL_STATUSES);

const ACTIVE_DISTRESS_ONLY = Object.freeze([
  'need_help',
  'injured',
  'awaiting_response',
]);

const MISSING_STATUSES = Object.freeze([
  'missing',
  'potentially_missing',
  'verified_missing',
]);

/** All 6 unresolved distress/missing statuses (TSP CONFIRMED_DISTRESS & zone clearance). */
const DISTRESS_STATUSES = Object.freeze([
  ...ACTIVE_DISTRESS_ONLY,
  ...MISSING_STATUSES,
]);

/** Resolved/closed report statuses (PDPO retention purge & active-vs-resolved erasure split). */
const RESOLVED_STATUSES = Object.freeze([
  'safe',
  'rescued',
  'deceased',
]);

/** Direct citizen statuses that override passive TSP inference to CONFIRMED_SAFE. */
const SAFE_OVERRIDE_STATUSES = Object.freeze([
  'safe',
  'rescued',
]);

/** Legacy uppercase aliases retained temporarily for zone clearance DB backward compatibility. */
const LEGACY_CLEARANCE_ALIASES = Object.freeze([
  'UNRESPONSIVE',
  'MISSING',
]);

const ALIAS_MAP = Object.freeze({
  safe: 'safe',
  distress: 'need_help',
  trapped: 'need_help',
  unresponsive: 'awaiting_response',
  missing: 'missing',
});

/**
 * Normalize a canonical or legacy ingress status string to one of the 9 canonical
 * lowercase values. Returns `fallback` (default `null`) if unrecognized.
 *
 * @param {unknown} raw
 * @param {{ fallback?: string | null }} [opts]
 * @returns {string | null}
 */
function normalizeStatus(raw, { fallback = null } = {}) {
  if (typeof raw !== 'string') return fallback;
  const lower = raw.trim().toLowerCase();
  if (!lower) return fallback;
  if (CANONICAL_SET.has(lower)) return lower;
  if (Object.prototype.hasOwnProperty.call(ALIAS_MAP, lower)) {
    return ALIAS_MAP[lower];
  }
  return fallback;
}

module.exports = {
  CANONICAL_STATUSES,
  ACTIVE_DISTRESS_ONLY,
  MISSING_STATUSES,
  DISTRESS_STATUSES,
  RESOLVED_STATUSES,
  SAFE_OVERRIDE_STATUSES,
  LEGACY_CLEARANCE_ALIASES,
  normalizeStatus,
};
