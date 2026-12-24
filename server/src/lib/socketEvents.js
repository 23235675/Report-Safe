'use strict';

/**
 * Canonical Socket.IO event names shared by the server and all clients.
 * Keep this in sync with web/src/socket.js.
 */

const SOCKET_EVENTS = Object.freeze({
  // Client → Server
  REGISTER:     'register',
  REGISTER_GOV: 'register_gov',

  // Server → Client
  DISASTER_ALERT:                  'disaster_alert',
  DISASTER_DEACTIVATED:            'disaster_deactivated', // a disaster was ended (B20)
  DISASTER_PUBLIC_POSTURE_CHANGED: 'disaster:public_posture_changed', // sanitized public 2x2 posture (GLOBAL_ROOM)
  DISASTER_EVACUATION_ADVISORY:    'disaster:evacuation_advisory',    // sanitized +15m preemptive advisory (GLOBAL_ROOM)
  DISASTER_QUADRANT_CHANGED:       'disaster:quadrant_changed', // gov-only 2x2 quadrant / drift update
  SIGNAL_WATCH:              'signal:watch',              // gov-only Level 1 crowd-only watch alert
  TRIGGER_CANDIDATE:         'trigger:candidate',         // gov-only Level 2 dual-source candidate
  SIGNAL_AUTO_ACTIVATED:     'signal:auto_activated',     // gov-only Level 3 auto-activated disaster
  CRISIS_FORECAST_UPDATED:   'crisis:forecast_updated',   // gov-only Phase 3 snapshot & +15m/+30m forecast update
  LOVED_ONE_ALERT:           'loved_one_alert', // a confirmed loved one is inside an affected zone
  STATS_UPDATE:              'stats_update',
  MISSING_ALERT:             'missing_alert',   // one or more reports escalated to potentially_missing
  // CFR (Community First Responder) — opt-in, NON-gating (unlike disaster_alert)
  INCIDENT_ALERT:            'incident_alert',   // a 999/CAD dispatch is near an opted-in responder
  INCIDENT_UPDATE:           'incident_update',  // a co-responder changed status / position
  INCIDENT_RESOLVED:         'incident_resolved',// dispatch resolved / stood down the incident
});

/** The global room every connected socket joins. */
const GLOBAL_ROOM = 'all';

/** Authenticated government command room (never joined without valid GOV_TOKEN). */
const GOV_ROOM = 'gov';

module.exports = { SOCKET_EVENTS, GLOBAL_ROOM, GOV_ROOM };
