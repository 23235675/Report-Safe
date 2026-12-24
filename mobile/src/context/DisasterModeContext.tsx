import React, {
  createContext, useContext, useEffect, useRef, useState, useCallback,
} from 'react';
import {
  API_BASE_URL, getStats, getDisasters, getPublicAdvisories,
  currentUserId, getIncident, respondToIncident,
} from '../api/apiClient';
import { resolveLocationWithSource, DEFAULT_LOCATION, type LocationSource } from '../utils/location';
import type {
  Stats, Disaster, IncidentDetail, IncidentResponder,
  PublicPosture, PublicEvacuationAdvisory,
} from '../api/apiClient';
import { advisoryDismissKey } from '../utils/grid';
import {
  withinRadiusKm,
  computeDisasterGate,
  applyDisasterDeactivated,
  handleMissingAlertPayload,
} from './disasterModeHelpers';

export interface LovedOneAlertItem {
  id: string;
  affectedName: string;
  disaster: Disaster;
}
import { outboxDb } from '../db/outboxDb';
import { userStorage } from '../db/userStorage';
import { notificationService } from '../services/notificationService';
import { translateStandalone } from '../i18n';

/**
 * Disaster mode is the heart of the mobile = emergency / web = data-collection
 * split. A mobile device is the ONLY device that:
 *   1. registers its location + role so the server can target it,
 *   2. enters "disaster mode" when it is inside an active disaster radius, and
 *   3. is forced to confirm its safety before any other feature is usable.
 *
 * This provider owns the app's single Socket.IO connection (so the device is
 * tracked exactly once) and is the single source of truth for live stats,
 * active disasters, and the disaster-mode gate.
 */

const SOCKET_EVENTS = {
  REGISTER:                        'register',
  DISASTER_ALERT:                  'disaster_alert',
  DISASTER_DEACTIVATED:            'disaster_deactivated',
  DISASTER_PUBLIC_POSTURE_CHANGED: 'disaster:public_posture_changed',
  DISASTER_EVACUATION_ADVISORY:    'disaster:evacuation_advisory',
  LOVED_ONE_ALERT:                 'loved_one_alert',
  STATS_UPDATE:                    'stats_update',
  MISSING_ALERT:                   'missing_alert',
  INCIDENT_ALERT:                  'incident_alert',
  INCIDENT_UPDATE:                 'incident_update',
  INCIDENT_RESOLVED:               'incident_resolved',
} as const;

const ACK_KEY = 'rs_ack_disasters';

const EMPTY_STATS: Stats = {
  total: 0, safe: 0, injured: 0, need_help: 0,
  awaiting_response: 0, potentially_missing: 0, missing: 0,
  verified_missing: 0, rescued: 0, deceased: 0, active_disasters: 0,
};

interface DisasterModeValue {
  stats: Stats;
  disasters: Disaster[];
  pending: number;
  loading: boolean;
  loaded: boolean;
  error: boolean;
  connected: boolean;
  /** The disaster the user is in-zone for and has not yet responded to. */
  activeDisaster: Disaster | null;
  inDisasterMode: boolean;
  /**
   * True while the device is inside (or server-flagged for) any active disaster
   * zone, regardless of whether the user has already self-reported. Unlike
   * `inDisasterMode` this survives acknowledgement — used to reveal
   * disaster-only features (e.g. the shelters map) after the gate is cleared.
   */
  inDisasterZone: boolean;
  /** Best-known device location (falls back to a HK default). */
  location: { lat: number; lng: number };
  /** Whether location came from real GPS, dev override, or HK-centre fallback. */
  locationSource: LocationSource;
  /** Sanitized +15m preemptive evacuation advisories (FR-9.2 / FR-9.5). */
  publicAdvisories: PublicEvacuationAdvisory[];
  dismissedAdvisories: Set<string>;
  dismissAdvisory: (disasterId: string, gridId: string) => void;
  refresh: () => Promise<void>;
  /** Mark a disaster as responded-to, dismissing the gate for it. */
  acknowledgeDisaster: (id: string) => void;
  /**
   * Mark EVERY currently in-zone disaster as responded-to. Reporting your
   * safety is a statement about you, not one disaster — so a single report
   * clears the gate even when overlapping zones stack you into many at once.
   */
  acknowledgeAllInZone: () => void;
  /** In-app alerts for loved ones inside a disaster zone (socket path, open app). */
  lovedOneAlerts: LovedOneAlertItem[];
  dismissLovedOneAlert: (id: string) => void;
  /**
   * CFR: a nearby emergency this opted-in responder has been alerted to (detail
   * + AEDs + co-responder roster). Drives the IncidentResponseScreen. Null when
   * none active. NON-gating — unlike a disaster, it never blocks the app.
   */
  activeIncident: IncidentDetail | null;
  /** Set this responder's status for the active incident. 'declined' dismisses it. */
  /** Open a CFR incident by id (shows the full-screen response screen). */
  openIncident: (id: string) => Promise<void>;
  respondToActiveIncident: (status: 'enroute' | 'onscene' | 'declined') => Promise<void>;
  /** Dismiss the active incident screen without changing status. */
  dismissIncident: () => void;
}

const DisasterModeContext = createContext<DisasterModeValue | null>(null);

function loadAck(): Set<string> {
  try {
    const raw = userStorage.get(ACK_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function persistAck(set: Set<string>): void {
  try {
    userStorage.set(ACK_KEY, JSON.stringify([...set]));
  } catch {
    /* best-effort */
  }
}

export function DisasterModeProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const [stats, setStats]                 = useState<Stats>(EMPTY_STATS);
  const [disasters, setDisasters]         = useState<Disaster[]>([]);
  const [pending, setPending]             = useState(0);
  const [loading, setLoading]             = useState(true);
  const [loaded, setLoaded]               = useState(false);
  const [error, setError]                 = useState(false);
  const [connected, setConnected]         = useState(false);
  const [activeDisaster, setActiveDisaster] = useState<Disaster | null>(null);
  const [inDisasterZone, setInDisasterZone] = useState(false);
  const [location, setLocation]           = useState(DEFAULT_LOCATION);
  const [locationSource, setLocationSource] = useState<LocationSource>('fallback');
  const [publicAdvisories, setPublicAdvisories] = useState<PublicEvacuationAdvisory[]>([]);
  const [dismissedAdvisories, setDismissedAdvisories] = useState<Set<string>>(() => new Set());
  const [lovedOneAlerts, setLovedOneAlerts] = useState<LovedOneAlertItem[]>([]);
  const [activeIncident, setActiveIncident] = useState<IncidentDetail | null>(null);

  // Refs read inside socket handlers (avoid stale closures).
  const disastersRef    = useRef<Disaster[]>([]);
  const locRef          = useRef(DEFAULT_LOCATION);
  const ackRef          = useRef<Set<string>>(new Set());
  const serverFlaggedRef = useRef<Set<string>>(new Set()); // ids the server alerted us about (⇒ in-zone)
  const loadedRef       = useRef(false);

  /** Recompute the gate from current disasters + location + acknowledgements. */
  const recompute = useCallback(() => {
    const gate = computeDisasterGate(
      disastersRef.current,
      locRef.current,
      ackRef.current,
      serverFlaggedRef.current,
    );
    setInDisasterZone(gate.inDisasterZone);
    setActiveDisaster(gate.activeDisaster);
  }, []);

  const applyDisasters = useCallback((list: Disaster[]) => {
    disastersRef.current = list;
    setDisasters(list);
    recompute();
  }, [recompute]);

  const refresh = useCallback(async () => {
    try {
      const [s, d, adv] = await Promise.all([getStats(), getDisasters(), getPublicAdvisories()]);
      setStats(s);
      applyDisasters(d);
      setPublicAdvisories(adv);
      setError(false);
      loadedRef.current = true;
      setLoaded(true);
    } catch {
      if (!loadedRef.current) setError(true);
    } finally {
      setLoading(false);
    }
    // Pending count is non-critical — never let SQLite block the UI.
    try {
      const pendingReports = await outboxDb.getPending();
      setPending(pendingReports.length);
    } catch {
      /* ignore */
    }
  }, [applyDisasters]);

  const dismissAdvisory = useCallback((disasterId: string, gridId: string) => {
    setDismissedAdvisories((prev) => {
      const next = new Set(prev);
      next.add(advisoryDismissKey(disasterId, gridId));
      return next;
    });
  }, []);

  const dismissLovedOneAlert = useCallback((id: string) => {
    setLovedOneAlerts((prev) => prev.filter((a) => a.id !== id));
  }, []);

  /** Fetch full incident detail (incident + AEDs + roster) and open the screen. */
  const openIncident = useCallback(async (id: string) => {
    try {
      const detail = await getIncident(id);
      if (detail?.incident?.status === 'active') setActiveIncident(detail);
    } catch {
      /* not a responder for this incident, or it's gone — ignore */
    }
  }, []);

  const dismissIncident = useCallback(() => setActiveIncident(null), []);

  const respondToActiveIncident = useCallback(
    async (status: 'enroute' | 'onscene' | 'declined') => {
      const current = activeIncident;
      if (!current) return;
      try {
        await respondToIncident(current.incident.id, {
          status,
          lat: locRef.current.lat,
          lng: locRef.current.lng,
        });
      } catch {
        /* best-effort — still update the UI below */
      }
      if (status === 'declined') { setActiveIncident(null); return; }
      // Reflect my own status in the local roster immediately.
      const uid = currentUserId();
      setActiveIncident((prev) => {
        if (!prev) return prev;
        const mine: IncidentResponder = {
          user_id: uid || 'me', name: translateStandalone('incident.you'), status,
          eta_seconds: null, lat: locRef.current.lat, lng: locRef.current.lng, updated_at: Date.now(),
        };
        const others = prev.responders.filter((r) => r.user_id !== uid);
        return { ...prev, responders: [mine, ...others] };
      });
    },
    [activeIncident],
  );

  const acknowledgeDisaster = useCallback((id: string) => {
    ackRef.current.add(id);
    persistAck(ackRef.current);
    recompute();
  }, [recompute]);

  const acknowledgeAllInZone = useCallback(() => {
    for (const d of disastersRef.current) {
      if (
        d.active !== false &&
        (serverFlaggedRef.current.has(d.id) || withinRadiusKm(locRef.current, d, d.radius_km))
      ) {
        ackRef.current.add(d.id);
      }
    }
    persistAck(ackRef.current);
    recompute();
  }, [recompute]);

  useEffect(() => {
    ackRef.current = loadAck();
    let socket: any = null;
    let mounted = true;

    // Tapping a disaster push (incl. cold-start from a closed app) flags that
    // disaster as in-zone and re-evaluates the gate, so the user lands directly
    // on the safety screen rather than the home tab. A loved_one_alert tap must
    // NOT do this — the recipient isn't in the zone, so it never gates them.
    const offTap = notificationService.addDisasterTapListener((id, type) => {
      if (id && type !== 'loved_one_alert') serverFlaggedRef.current.add(id);
      refresh().then(() => recompute()).catch(() => {});
    });

    // Tapping a responder push (incl. cold start) opens that incident's screen.
    const offIncidentTap = notificationService.addIncidentTapListener((id) => {
      openIncident(id).catch(() => {});
    });

    (async () => {
      await refresh(); // initial data (uses default location until GPS resolves)

      const resolved = await resolveLocationWithSource();
      if (!mounted) return;
      const loc = { lat: resolved.lat, lng: resolved.lng };
      locRef.current = loc;
      setLocation(loc);
      setLocationSource(resolved.source);
      recompute(); // re-evaluate the gate now that real location is known

      // Register this device for REMOTE push with its real location, so the
      // server can wake the app with a disaster alert even when it's closed
      // (the socket below only covers the app while it's running). Best-effort.
      notificationService.registerForRemotePush(loc).catch(() => {});

      try {
        const { io } = await import('socket.io-client');
        socket = io(API_BASE_URL, { transports: ['websocket'] });
        socket.on('connect', () => {
          setConnected(true);
          // Identify as a mobile device (so the server targets disaster alerts
          // here) AND by user id (so a loved_one_alert can reach this open app
          // when one of our confirmed links is in a zone).
          socket.emit(SOCKET_EVENTS.REGISTER, {
            lat: loc.lat,
            lng: loc.lng,
            userType: 'mobile',
            userId: currentUserId(),
          });
        });
        socket.on('disconnect', () => setConnected(false));
        socket.on(SOCKET_EVENTS.STATS_UPDATE, (s: Stats) => setStats(s));
        socket.on(SOCKET_EVENTS.DISASTER_ALERT, (d: Disaster) => {
          // A targeted alert means the server placed us inside this radius.
          serverFlaggedRef.current.add(d.id);
          const next = disastersRef.current.find((x) => x.id === d.id)
            ? disastersRef.current.map((x) => (x.id === d.id ? d : x))
            : [d, ...disastersRef.current];
          applyDisasters(next);
          notificationService.notifyDisaster(d); // fire local OS notification
        });
        socket.on(SOCKET_EVENTS.DISASTER_DEACTIVATED, (payload: { id?: string }) => {
          const next = applyDisasterDeactivated({
            disasters: disastersRef.current,
            serverFlaggedIds: serverFlaggedRef.current,
            lovedOneAlerts: [],
            payload,
          });
          if (payload?.id) {
            // Immediately purge cached evacuation advisory & loved-one alerts for deactivated disaster (FR-9.1).
            setPublicAdvisories((prev) => prev.filter((a) => a.disaster_id !== payload.id));
            setLovedOneAlerts((prev) => prev.filter((a) => a.disaster.id !== payload.id));
          }
          if (!next.changed && !payload?.id) return;
          serverFlaggedRef.current = next.serverFlaggedIds;
          applyDisasters(next.disasters);
        });
        socket.on(
          SOCKET_EVENTS.DISASTER_PUBLIC_POSTURE_CHANGED,
          (payload: { disaster_id?: string; public_posture?: PublicPosture | null }) => {
            if (!payload?.disaster_id) return;
            const exists = disastersRef.current.some((d) => d.id === payload.disaster_id);
            if (!exists) return;
            const next = disastersRef.current.map((d) =>
              d.id === payload.disaster_id
                ? { ...d, public_posture: payload.public_posture ?? null }
                : d,
            );
            applyDisasters(next);
          },
        );
        socket.on(
          SOCKET_EVENTS.DISASTER_EVACUATION_ADVISORY,
          (advisory: PublicEvacuationAdvisory) => {
            if (!advisory?.disaster_id) return;
            setPublicAdvisories((prev) => {
              const others = prev.filter((a) => a.disaster_id !== advisory.disaster_id);
              return [...others, advisory];
            });
          },
        );
        socket.on(SOCKET_EVENTS.MISSING_ALERT, (payload: { ids?: string[] }) => {
          handleMissingAlertPayload(payload, () => refresh());
        });
        // A confirmed loved one is inside an affected zone. Notify ONLY — do not
        // flag a disaster or recompute the gate: the recipient isn't in the zone,
        // so they must never enter disaster mode from this.
        socket.on(
          SOCKET_EVENTS.LOVED_ONE_ALERT,
          (payload: { affectedName?: string; disaster: Disaster }) => {
            if (payload?.disaster) {
              const alertId = `lov-${payload.disaster.id}-${Date.now()}`;
              setLovedOneAlerts((prev) => [
                ...prev,
                { id: alertId, affectedName: payload.affectedName ?? '', disaster: payload.disaster },
              ]);
              notificationService.notifyLovedOne(payload.affectedName || '', payload.disaster);
            }
          },
        );

        // CFR: a nearby emergency this responder was matched to. Fetch detail
        // (AEDs + roster) and open the screen + fire a local alert. NON-gating.
        socket.on(SOCKET_EVENTS.INCIDENT_ALERT, (incident: { id: string } & Record<string, any>) => {
          if (!incident?.id) return;
          notificationService.notifyIncident(incident as any);
          openIncident(incident.id).catch(() => {});
        });
        // A co-responder changed status/position — merge into the open roster.
        socket.on(SOCKET_EVENTS.INCIDENT_UPDATE, (payload: { incidentId: string; response: IncidentResponder }) => {
          setActiveIncident((prev) => {
            if (!prev || !payload?.response || prev.incident.id !== payload.incidentId) return prev;
            const others = prev.responders.filter((r) => r.user_id !== payload.response.user_id);
            return { ...prev, responders: [...others, payload.response] };
          });
        });
        // The incident was resolved/stood down — close the screen.
        socket.on(SOCKET_EVENTS.INCIDENT_RESOLVED, (payload: { id: string }) => {
          setActiveIncident((prev) => (prev && prev.incident.id === payload?.id ? null : prev));
        });
      } catch (err) {
        console.error('[DisasterModeProvider] socket init failed:', err);
      }
    })();

    return () => {
      mounted = false;
      offTap();
      offIncidentTap();
      if (socket) socket.disconnect();
    };
  }, [refresh, recompute, applyDisasters, openIncident]);

  const value: DisasterModeValue = {
    stats, disasters, pending, loading, loaded, error, connected,
    activeDisaster,
    inDisasterMode: activeDisaster != null,
    inDisasterZone,
    location,
    locationSource,
    publicAdvisories,
    dismissedAdvisories,
    dismissAdvisory,
    refresh,
    acknowledgeDisaster,
    acknowledgeAllInZone,
    lovedOneAlerts,
    dismissLovedOneAlert,
    activeIncident,
    openIncident,
    respondToActiveIncident,
    dismissIncident,
  };

  return <DisasterModeContext.Provider value={value}>{children}</DisasterModeContext.Provider>;
}

export function useDisasterMode(): DisasterModeValue {
  const ctx = useContext(DisasterModeContext);
  if (!ctx) throw new Error('useDisasterMode must be used within a DisasterModeProvider');
  return ctx;
}
