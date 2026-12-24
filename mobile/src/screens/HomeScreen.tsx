import React, { useState, useCallback, useEffect } from 'react';
import {
  View, Text, StyleSheet, ScrollView, RefreshControl,
  TouchableOpacity, ActivityIndicator, Modal, Dimensions, TextInput,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { randomUUID } from 'expo-crypto';
import { Ionicons } from '@expo/vector-icons';
import { C, R, SHADOW, DISASTER_ICON, STATUS_ICON, statusColor, statusDim } from '../theme';
import { useDisasterMode } from '../context/DisasterModeContext';
import { useTranslation } from '../i18n';
import { getNearbyIncidents, getPeople, getShelters, hasAccessToken } from '../api/apiClient';
import type { NearbyIncident, CivilianReport } from '../api/apiClient';
import { userStorage } from '../db/userStorage';
import { outboxDb, type OutboxRow } from '../db/outboxDb';
import { resolveLocationWithSource } from '../utils/location';
import { matchEvacuationAdvisory } from '../utils/grid';
import { submitBystanderSignalQueued } from '../services/syncService';
import MapWebView, { type MapMarker } from '../components/MapWebView';
import VisibilityChip from '../components/VisibilityChip';

const BYSTANDER_TAGS = ['fire', 'smoke', 'drowning', 'collapse', 'crash', 'flood', 'explosion', 'hazmat'] as const;
const BYSTANDER_COOLDOWN_KEY = 'rs_bystander_cooldown_until';
const BYSTANDER_COOLDOWN_MS = 60_000;

// Severity is shown as a neutral grey badge (label carries the meaning) — aligned
// with the web's restrained, mostly-greyscale treatment. No status colour.
const SEV_NEUTRAL = { color: C.textMd, dim: C.bgRaised };

/** Statuses that constitute an active "need" worth surfacing nearby. */
const NEED_STATUSES = new Set(['need_help', 'injured', 'awaiting_response']);

/** Great-circle distance in km (small inline haversine). */
function distKm(a: { lat: number; lng: number }, lat: number, lng: number): number {
  const R_ = 6371, toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat - a.lat), dLng = toRad(lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_ * Math.asin(Math.sqrt(s));
}

export default function HomeScreen(): React.JSX.Element {
  const navigation = useNavigation<any>();
  const { t, severityLabel, disasterTypeLabel, statusLabel } = useTranslation();
  // Live data + the disaster-mode gate come from the app-wide provider, which
  // owns the single Socket.IO connection (so this device is tracked once).
  const {
    disasters, pending, loading, loaded, error, refresh, inDisasterZone,
    location, locationSource, publicAdvisories, dismissedAdvisories, dismissAdvisory, openIncident,
  } = useDisasterMode();
  const [refreshing, setRefreshing] = useState(false);
  const [showIncidents, setShowIncidents] = useState(false);
  const [incidents, setIncidents] = useState<NearbyIncident[]>([]);
  const [needPeople, setNeedPeople] = useState<(CivilianReport & { _km: number })[]>([]);
  const [markers, setMarkers] = useState<MapMarker[]>([]);
  const [mapFull, setMapFull] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [myLatestReport, setMyLatestReport] = useState<OutboxRow | null>(null);

  // Phase 2 Bystander Hazard Modal state (FR-9.3)
  const [showHazardModal, setShowHazardModal] = useState(false);
  const [hazardTags, setHazardTags] = useState<string[]>([]);
  const [hazardNote, setHazardNote] = useState('');
  const [hazardBusy, setHazardBusy] = useState(false);
  const [hazardErr, setHazardErr] = useState<string | null>(null);
  const [hazardMsg, setHazardMsg] = useState<{ kind: 'ok' | 'warn'; text: string } | null>(null);

  // Periodic clock tick so expired +15m advisories auto-hide even offline (FR-9.5).
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);

  const matchedAdvisory = matchEvacuationAdvisory(
    publicAdvisories,
    location,
    locationSource,
    dismissedAdvisories,
    nowMs,
  );

  function toggleHazardTag(tag: string): void {
    setHazardTags((prev) => (prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag]));
  }

  async function onSubmitBystander(): Promise<void> {
    setHazardErr(null);
    if (!hasAccessToken()) {
      setHazardErr(t('bystander.signInRequired'));
      return;
    }
    if (hazardTags.length === 0) {
      setHazardErr(t('bystander.errSelectTag'));
      return;
    }
    const cooldownRaw = userStorage.get(BYSTANDER_COOLDOWN_KEY);
    const cooldownUntil = cooldownRaw ? Number(cooldownRaw) : 0;
    const remainMs = cooldownUntil - Date.now();
    if (remainMs > 0) {
      setHazardErr(t('bystander.cooldownMsg', { s: Math.ceil(remainMs / 1000) }));
      return;
    }

    setHazardBusy(true);
    try {
      const locRes = await resolveLocationWithSource();
      if (locRes.source === 'fallback') {
        setHazardErr(t('bystander.gpsRequired'));
        return;
      }
      const res = await submitBystanderSignalQueued({
        source_type: 'bystander_app',
        lat: locRes.lat,
        lng: locRes.lng,
        severity: 4,
        life_threat_tags: hazardTags,
        summary: hazardNote.trim() ? hazardNote.trim().slice(0, 240) : null,
        idempotency_key: randomUUID(),
        observed_at: Date.now(),
      });
      if (res.dropped) {
        setHazardErr(res.error || t('bystander.droppedErr'));
        return;
      }
      userStorage.set(BYSTANDER_COOLDOWN_KEY, String(Date.now() + BYSTANDER_COOLDOWN_MS));
      setShowHazardModal(false);
      setHazardTags([]);
      setHazardNote('');
      setHazardMsg({
        kind: res.delivered ? 'ok' : 'warn',
        text: res.delivered ? t('bystander.sentOk') : t('bystander.queuedOffline'),
      });
    } catch {
      setHazardErr(t('bystander.droppedErr'));
    } finally {
      setHazardBusy(false);
    }
  }

  const loadNearby = useCallback(async () => {
    const [inc, people, shelters] = await Promise.all([
      getNearbyIncidents(location.lat, location.lng),
      getPeople(),
      // Shelter pins are disaster-only.
      inDisasterZone ? getShelters() : Promise.resolve([]),
    ]);
    setIncidents(inc);
    const need = people
      .filter((p) => p.status && NEED_STATUSES.has(p.status) && (p.fuzzy_lat ?? p.coarse_lat) != null && (p.fuzzy_lng ?? p.coarse_lng) != null)
      .map((p) => ({ ...p, _km: distKm({ lat: (p.fuzzy_lat ?? p.coarse_lat)!, lng: (p.fuzzy_lng ?? p.coarse_lng)! }, location.lat, location.lng) }))
      .sort((a, b) => a._km - b._km)
      .slice(0, 6);
    setNeedPeople(need);

    // Map pins: active cases always; shelters only in a disaster zone.
    const pins: MapMarker[] = [];
    for (const i of inc) pins.push({ id: `i:${i.id}`, lat: i.lat, lng: i.lng, color: C.critical, title: t('home.cfrIncident') });
    for (const p of need) pins.push({ id: `p:${p.id}`, lat: (p.fuzzy_lat ?? p.coarse_lat)!, lng: (p.fuzzy_lng ?? p.coarse_lng)!, color: statusColor(p.status || 'need_help'), title: p.name, subtitle: statusLabel(p.status || 'need_help') });
    for (const s of shelters) pins.push({ id: `s:${s.id}`, lat: s.lat, lng: s.lng, color: C.govBlue, title: s.name });
    setMarkers(pins);
  }, [location.lat, location.lng, inDisasterZone, t, statusLabel]);

  const loadMyLatestStatus = useCallback(async () => {
    try {
      const rows = await outboxDb.getAll();
      const latestSelf = rows.find((r) => r.payload?.reported_by !== 'family') ?? null;
      setMyLatestReport(latestSelf);
    } catch {
      setMyLatestReport(null);
    }
  }, []);

  useEffect(() => {
    loadMyLatestStatus();
  }, [loadMyLatestStatus, pending]);

  useEffect(() => { if (loaded) loadNearby(); }, [loaded, loadNearby]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([refresh(), loadNearby(), loadMyLatestStatus()]);
    setRefreshing(false);
  }, [refresh, loadNearby, loadMyLatestStatus]);

  const isActive = disasters.length > 0;
  const hasNeed = incidents.length > 0 || needPeople.length > 0;

  return (
    <ScrollView
      style={S.bg}
      contentContainerStyle={S.container}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={C.govBlue} />}
    >
      {/* ── Loading / error on first load ─────────────────────── */}
      {loading && !loaded ? (
        <View style={S.loadingBox}>
          <ActivityIndicator size="large" color={C.govBlue} />
          <Text style={S.loadingText}>{t('home.loading')}</Text>
        </View>
      ) : error && !loaded ? (
        <View style={S.errorBanner}>
          <Ionicons name="cloud-offline" size={18} color={C.critical} />
          <Text style={S.errorBannerText}>{t('home.cantReach')}</Text>
          <TouchableOpacity onPress={onRefresh} style={S.errorRetryBtn} activeOpacity={0.85}>
            <Ionicons name="refresh" size={15} color={C.critical} />
            <Text style={S.errorRetryText}>{t('common.retry')}</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {loaded ? (
      <>
      {/* ── Status ribbon (with inline pending-sync pill) ──────── */}
      <View style={[S.ribbon, isActive ? S.ribbonActive : S.ribbonClear]}>
        <Ionicons
          name={isActive ? 'warning' : 'shield-checkmark'}
          size={18}
          color={isActive ? C.critical : C.textMd}
        />
        <Text style={[S.ribbonText, { flex: 1, color: isActive ? C.critical : C.textMd }]}>
          {isActive
            ? t(disasters.length === 1 ? 'home.activeOne' : 'home.activeMany', { n: disasters.length })
            : t('home.allClear')}
        </Text>
        {pending > 0 ? (
          <View style={S.pendingPill}>
            <Ionicons name="cloud-offline" size={13} color={C.awaiting} />
            <Text style={S.pendingPillText}>{t('home.pending', { n: pending })}</Text>
          </View>
        ) : null}
      </View>

      {/* ── My Latest Status Card (personal sync confirmation + 1-tap update) ── */}
      <View style={S.myStatusCard}>
        <View style={S.myStatusHead}>
          <Text style={S.myStatusTitle}>{t('home.myStatusTitle')}</Text>
          <TouchableOpacity
            style={S.myStatusUpdateBtn}
            onPress={() => navigation.navigate('Report')}
            activeOpacity={0.8}
          >
            <Ionicons name="create-outline" size={14} color={C.govBlue} />
            <Text style={S.myStatusUpdateText}>{t('home.myStatusUpdate')}</Text>
          </TouchableOpacity>
        </View>
        {myLatestReport ? (() => {
          const st = myLatestReport.payload.status;
          const col = statusColor(st);
          const dim = statusDim(st);
          const syncTier = myLatestReport.status === 'pending' ? 'pending' : 'synced';
          return (
            <View style={S.myStatusBody}>
              <View style={[S.myStatusIcon, { backgroundColor: dim }]}>
                <Ionicons name={(STATUS_ICON[st] ?? 'ellipse') as any} size={20} color={col} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={[S.myStatusVal, { color: col }]} numberOfLines={1}>
                  {statusLabel(st)}
                </Text>
                <Text style={S.myStatusMeta} numberOfLines={1}>
                  {myLatestReport.status === 'relayed'
                    ? t('home.myStatusRelayed')
                    : new Date(myLatestReport.updated_at || myLatestReport.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </Text>
              </View>
              <VisibilityChip tier={syncTier} short />
            </View>
          );
        })() : (
          <Text style={S.myStatusEmpty}>{t('home.myStatusNone')}</Text>
        )}
      </View>

      {/* ── Phase 3: +15m Preemptive Evacuation Advisory Banner (non-blocking, FR-9.5) ── */}
      {matchedAdvisory ? (
        <View style={S.advisoryCard}>
          <View style={S.advisoryHead}>
            <Ionicons name="compass" size={16} color={C.awaiting} />
            <Text style={S.advisoryBadge}>{t('advisory.badge')}</Text>
            <TouchableOpacity
              style={{ marginLeft: 'auto', padding: 4 }}
              onPress={() => dismissAdvisory(matchedAdvisory.advisory.disaster_id, matchedAdvisory.cell.grid_id)}
              hitSlop={8}
            >
              <Ionicons name="close" size={16} color={C.textLo} />
            </TouchableOpacity>
          </View>
          <Text style={S.advisoryTitle}>{t('advisory.title')}</Text>
          <Text style={S.advisoryBody}>
            {t('advisory.body', {
              avoid: t(`advisory.dir_${matchedAdvisory.advisory.avoid_direction}`),
              safe: t(`advisory.dir_${matchedAdvisory.advisory.safe_direction}`),
            })}
          </Text>
          <View style={S.advisoryActions}>
            <TouchableOpacity
              style={S.advisoryBtn}
              onPress={() => navigation.navigate('Map')}
              activeOpacity={0.85}
            >
              <Ionicons name="navigate" size={15} color={C.textInv} />
              <Text style={S.advisoryBtnText}>{t('advisory.viewShelters')}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={S.advisoryDismissBtn}
              onPress={() => dismissAdvisory(matchedAdvisory.advisory.disaster_id, matchedAdvisory.cell.grid_id)}
              activeOpacity={0.85}
            >
              <Text style={S.advisoryDismissText}>{t('advisory.dismiss')}</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}

      {/* ── Phase 2: 1-Tap Bystander Sudden Hazard Report (always accessible, FR-9.3) ── */}
      <TouchableOpacity
        style={S.hazardEntry}
        onPress={() => { setHazardErr(null); setShowHazardModal(true); }}
        activeOpacity={0.85}
      >
        <View style={S.hazardEntryIcon}>
          <Ionicons name="flame" size={18} color={C.critical} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={S.hazardEntryTitle}>{t('bystander.cardTitle')}</Text>
          <Text style={S.hazardEntrySub}>{t('bystander.cardSub')}</Text>
        </View>
        <Ionicons name="chevron-forward" size={18} color={C.textLo} />
      </TouchableOpacity>

      {hazardMsg ? (
        <View style={[S.hazardToast, hazardMsg.kind === 'ok' ? S.hazardToastOk : S.hazardToastWarn]}>
          <Ionicons
            name={hazardMsg.kind === 'ok' ? 'checkmark-circle' : 'cloud-offline'}
            size={16}
            color={hazardMsg.kind === 'ok' ? C.safe : C.awaiting}
          />
          <Text style={[S.hazardToastText, { color: hazardMsg.kind === 'ok' ? C.safe : C.awaiting }]}>
            {hazardMsg.text}
          </Text>
          <TouchableOpacity onPress={() => setHazardMsg(null)} hitSlop={8}>
            <Ionicons name="close" size={15} color={C.textLo} />
          </TouchableOpacity>
        </View>
      ) : null}

      {/* ── Live map: active cases (always) + shelters (disaster only) ── */}
      <View style={S.mapWrap}>
        <MapWebView center={location} markers={markers} height={240} />
        <TouchableOpacity style={S.mapExpand} onPress={() => setMapFull(true)} activeOpacity={0.85}>
          <Ionicons name="expand" size={18} color={C.textHi} />
        </TouchableOpacity>
      </View>

      {/* Full-screen map */}
      <Modal visible={mapFull} animationType="slide" onRequestClose={() => setMapFull(false)}>
        <View style={S.fullWrap}>
          <MapWebView center={location} markers={markers} height={Dimensions.get('window').height} />
          <TouchableOpacity style={S.mapClose} onPress={() => setMapFull(false)} activeOpacity={0.85}>
            <Ionicons name="close" size={22} color={C.textHi} />
          </TouchableOpacity>
        </View>
      </Modal>

      {/* Phase 2: Bystander Sudden Hazard Report Modal (FR-9.3) */}
      <Modal visible={showHazardModal} transparent animationType="fade" onRequestClose={() => setShowHazardModal(false)}>
        <View style={S.modalOverlay}>
          <View style={S.modalCard}>
            <View style={S.modalHead}>
              <Text style={S.modalTitle}>{t('bystander.modalTitle')}</Text>
              <TouchableOpacity onPress={() => setShowHazardModal(false)} hitSlop={10}>
                <Ionicons name="close" size={20} color={C.textLo} />
              </TouchableOpacity>
            </View>
            <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }} keyboardShouldPersistTaps="handled">
              <Text style={S.modalSub}>{t('bystander.modalSub')}</Text>
              {!hasAccessToken() ? (
                <View style={S.authWarnBox}>
                  <Ionicons name="person-circle" size={16} color={C.awaiting} />
                  <Text style={S.authWarnText}>{t('bystander.signInRequired')}</Text>
                  <TouchableOpacity
                    style={S.authWarnBtn}
                    onPress={() => { setShowHazardModal(false); navigation.navigate('Account'); }}
                    activeOpacity={0.85}
                  >
                    <Text style={S.authWarnBtnText}>{t('bystander.goToAccount')}</Text>
                  </TouchableOpacity>
                </View>
              ) : null}
              {hazardErr ? (
                <View style={S.hazardErrBox}>
                  <Ionicons name="alert-circle" size={15} color={C.critical} />
                  <Text style={S.hazardErrText}>{hazardErr}</Text>
                </View>
              ) : null}
              <Text style={S.hazardLabel}>{t('bystander.tagsLabel')}</Text>
              <View style={S.hazardChipWrap}>
                {BYSTANDER_TAGS.map((tag) => {
                  const selected = hazardTags.includes(tag);
                  return (
                    <TouchableOpacity
                      key={tag}
                      style={[S.hazardChip, selected && S.hazardChipOn]}
                      onPress={() => toggleHazardTag(tag)}
                      activeOpacity={0.8}
                    >
                      <Text style={[S.hazardChipText, selected && S.hazardChipTextOn]}>
                        {t(`bystander.tag_${tag}`)}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
              <Text style={S.hazardLabel}>{t('bystander.noteLabel')}</Text>
              <TextInput
                style={S.hazardInput}
                value={hazardNote}
                onChangeText={setHazardNote}
                placeholder={t('bystander.notePlaceholder')}
                placeholderTextColor={C.textLo}
                maxLength={240}
                multiline
              />
              <View style={S.pdpoRow}>
                <Ionicons name="shield-checkmark" size={14} color={C.govBlue} />
                <Text style={S.pdpoText}>{t('bystander.pdpoReminder')}</Text>
              </View>
              <TouchableOpacity
                style={[S.hazardSubmitBtn, (hazardBusy || !hasAccessToken()) && { opacity: 0.5 }]}
                onPress={onSubmitBystander}
                disabled={hazardBusy || !hasAccessToken()}
                activeOpacity={0.85}
              >
                {hazardBusy ? (
                  <ActivityIndicator color={C.textInv} size="small" />
                ) : (
                  <Ionicons name="send" size={15} color={C.textInv} />
                )}
                <Text style={S.hazardSubmitText}>{t('bystander.submitBtn')}</Text>
              </TouchableOpacity>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* ── Nearby Emergency Need ─────────────────────────────── */}
      <View style={S.section}>
        <Text style={S.sectionTitle}>{t('home.nearbyNeed')}</Text>
        <Text style={S.sectionSub}>{t('home.nearbyNeedSub')}</Text>

        {!hasNeed ? (
          <View style={S.calmBox}>
            <Ionicons name="checkmark-circle" size={18} color={C.textLo} />
            <Text style={S.calmText}>{t('home.nearbyNone')}</Text>
          </View>
        ) : (
          <>
            {/* CFR incidents (responders only) — highest urgency, tap to respond */}
            {incidents.map((i) => (
              <TouchableOpacity key={i.id} style={[S.needRow, { borderColor: C.criticalBorder }]} onPress={() => openIncident(i.id)} activeOpacity={0.85}>
                <View style={[S.needIcon, { backgroundColor: C.criticalDim }]}>
                  <Ionicons name="pulse" size={20} color={C.critical} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={S.needTitle} numberOfLines={1}>{t('home.cfrIncident')}</Text>
                  <Text style={S.needMeta}>{t('home.awayKm', { n: i.distance_km.toFixed(1) })}</Text>
                </View>
                <View style={S.respondBtn}>
                  <Text style={S.respondText}>{t('home.respond')}</Text>
                </View>
              </TouchableOpacity>
            ))}

            {/* Public Need-Help people (coarse location) */}
            {needPeople.map((p) => {
              const col = statusColor(p.status || 'need_help');
              return (
                <View key={p.id} style={[S.needRow, { borderColor: C.border }]}>
                  <View style={[S.needIcon, { backgroundColor: C.bgRaised }]}>
                    <Ionicons name="person" size={20} color={col} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={S.needTitle} numberOfLines={1}>{p.name}</Text>
                    <Text style={[S.needMeta, { color: col }]}>
                      {statusLabel(p.status || 'need_help')} · {t('home.awayKm', { n: p._km.toFixed(1) })}
                    </Text>
                  </View>
                </View>
              );
            })}
          </>
        )}
      </View>

      {/* ── Shelter map button (disaster-only) ────────────────── */}
      {inDisasterZone ? (
        <TouchableOpacity style={S.mapBtn} onPress={() => navigation.navigate('Map')} activeOpacity={0.85}>
          <Ionicons name="map" size={18} color={C.govBlue} />
          <Text style={S.mapBtnText}>{t('home.viewMap')}</Text>
          <Ionicons name="chevron-forward" size={16} color={C.govBlue} style={{ marginLeft: 'auto' }} />
        </TouchableOpacity>
      ) : null}

      {/* ── Current incidents — hidden until the user opts to see them ── */}
      {disasters.length > 0 ? (
        <View style={S.section}>
          <TouchableOpacity style={S.toggleBtn} onPress={() => setShowIncidents((v) => !v)} activeOpacity={0.85}>
            <Ionicons name={showIncidents ? 'chevron-up' : 'list'} size={16} color={C.govBlue} />
            <Text style={S.toggleText}>
              {showIncidents ? t('home.hideIncidents') : t('home.showIncidents', { n: disasters.length })}
            </Text>
            <Ionicons name={showIncidents ? 'chevron-up' : 'chevron-down'} size={16} color={C.govBlue} style={{ marginLeft: 'auto' }} />
          </TouchableOpacity>

          {showIncidents ? disasters.map((d) => {
            const sev = SEV_NEUTRAL;
            return (
              <View key={d.id} style={S.disasterCard}>
                <View style={S.dcHead}>
                  <View style={[S.dcIcon, { backgroundColor: C.bgRaised }]}>
                    <Ionicons
                      name={(DISASTER_ICON[d.type?.toLowerCase()] ?? 'alert-circle') as any}
                      size={20}
                      color={C.textMd}
                    />
                  </View>
                  <View style={S.dcMeta}>
                    <Text style={S.dcName}>{disasterTypeLabel(d.type)}</Text>
                    {d.description ? <Text style={S.dcDesc} numberOfLines={1}>{d.description}</Text> : null}
                  </View>
                  <View style={[S.dcSev, { backgroundColor: sev.dim }]}>
                    <Text style={[S.dcSevText, { color: sev.color }]}>{severityLabel(d.severity)}</Text>
                  </View>
                </View>
                <View style={S.dcStat}>
                  <Ionicons name="resize" size={15} color={C.textLo} />
                  <Text style={S.dcStatVal}>{t('home.kmRadius', { n: d.radius_km })}</Text>
                </View>
                <View style={S.dcActions}>
                  <TouchableOpacity
                    style={[S.dcBtn, { backgroundColor: C.critical }]}
                    onPress={() => navigation.navigate('Report', { disasterId: d.id })}
                    activeOpacity={0.8}
                  >
                    <Ionicons name="megaphone" size={15} color={C.textInv} />
                    <Text style={[S.dcBtnText, { color: C.textInv }]}>{t('home.reportStatus')}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[S.dcBtn, { backgroundColor: C.govBlueDim, borderWidth: 1, borderColor: C.govBlue }]}
                    onPress={() => navigation.navigate('Family')}
                    activeOpacity={0.8}
                  >
                    <Ionicons name="people" size={15} color={C.govBlue} />
                    <Text style={[S.dcBtnText, { color: C.govBlue }]}>{t('home.findSomeone')}</Text>
                  </TouchableOpacity>
                </View>
              </View>
            );
          }) : null}
        </View>
      ) : (
        <View style={S.noDisasters}>
          <View style={S.noDisCheck}>
            <Ionicons name="shield-checkmark" size={26} color={C.govBlue} />
          </View>
          <Text style={S.noDisTitle}>{t('home.noActive')}</Text>
          <Text style={S.noDisSub}>{t('home.noActiveSub')}</Text>
        </View>
      )}
      </>
      ) : null}

    </ScrollView>
  );
}

const S = StyleSheet.create({
  bg:        { flex: 1, backgroundColor: C.bgCanvas },
  myStatusCard: {
    backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.border,
    borderRadius: R.md, padding: 12, marginBottom: 12, ...SHADOW.card,
  },
  myStatusHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  myStatusTitle: { fontSize: 11, fontWeight: '700', letterSpacing: 0.5, textTransform: 'uppercase', color: C.textLo },
  myStatusUpdateBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: R.sm, backgroundColor: C.govBlueDim },
  myStatusUpdateText: { fontSize: 12, fontWeight: '700', color: C.govBlue },
  myStatusBody: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  myStatusIcon: { width: 38, height: 38, borderRadius: R.sm, alignItems: 'center', justifyContent: 'center' },
  myStatusVal: { fontSize: 16, fontWeight: '800' },
  myStatusMeta: { fontSize: 12, color: C.textLo, marginTop: 1 },
  myStatusEmpty: { fontSize: 13, color: C.textLo },
  container: { flexGrow: 1, paddingBottom: 32 },

  ribbon: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingVertical: 12, paddingHorizontal: 16,
  },
  ribbonActive: { backgroundColor: C.criticalDim, borderBottomWidth: 1, borderBottomColor: C.criticalBorder },
  ribbonClear:  { backgroundColor: C.bgRaised,    borderBottomWidth: 1, borderBottomColor: C.border },
  ribbonText: { fontSize: 14, fontWeight: '600' },

  pendingPill: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    paddingHorizontal: 8, paddingVertical: 3, borderRadius: R.pill,
    backgroundColor: C.awaitingDim, borderWidth: 1, borderColor: C.awaitingBorder,
  },
  pendingPillText: { fontSize: 11, fontWeight: '700', color: C.awaiting },

  loadingBox: { paddingVertical: 56, alignItems: 'center', gap: 12 },
  loadingText: { fontSize: 13, color: C.textLo, fontWeight: '600' },
  errorBanner: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    margin: 16, padding: 14, borderRadius: R.md,
    backgroundColor: C.criticalDim, borderWidth: 1, borderColor: C.criticalBorder,
  },
  errorBannerText: { flex: 1, fontSize: 13, color: C.critical, fontWeight: '600', lineHeight: 18 },
  errorRetryBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    paddingHorizontal: 12, paddingVertical: 8, borderRadius: R.sm,
    backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.criticalBorder,
  },
  errorRetryText: { fontSize: 13, fontWeight: '700', color: C.critical },

  mapBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    marginHorizontal: 16, marginTop: 16, padding: 14, borderRadius: R.md,
    backgroundColor: C.govBlueDim, borderWidth: 1, borderColor: C.govBlue,
  },
  mapBtnText: { fontSize: 14, fontWeight: '700', color: C.govBlue },

  mapWrap: { paddingHorizontal: 16, paddingTop: 16 },
  mapExpand: {
    position: 'absolute', top: 26, right: 26, width: 36, height: 36, borderRadius: R.sm,
    backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.borderStrong,
    alignItems: 'center', justifyContent: 'center', ...SHADOW.card,
  },
  fullWrap: { flex: 1, backgroundColor: C.bgCanvas },
  mapClose: {
    position: 'absolute', top: 48, right: 16, width: 44, height: 44, borderRadius: R.sm,
    backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.borderStrong,
    alignItems: 'center', justifyContent: 'center', ...SHADOW.raised,
  },

  section: { paddingHorizontal: 16, paddingTop: 20 },
  sectionTitle: { fontSize: 14, fontWeight: '700', color: C.textHi, letterSpacing: 0.1 },
  sectionSub: { fontSize: 12, color: C.textLo, marginTop: 2, marginBottom: 12 },

  calmBox: {
    flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14,
    borderRadius: R.md, backgroundColor: C.bgRaised, borderWidth: 1, borderColor: C.border,
  },
  calmText: { flex: 1, fontSize: 13, color: C.textMd, fontWeight: '600' },

  needRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, marginBottom: 10,
    backgroundColor: C.bgPanel, borderRadius: R.md, borderWidth: 1, ...SHADOW.card,
  },
  needIcon: { width: 40, height: 40, borderRadius: R.sm, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  needTitle: { fontSize: 15, fontWeight: '700', color: C.textHi },
  needMeta: { fontSize: 12, color: C.textLo, marginTop: 2, fontWeight: '600' },
  respondBtn: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: R.sm, backgroundColor: C.critical, flexShrink: 0 },
  respondText: { fontSize: 13, fontWeight: '800', color: C.textInv },

  toggleBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 8, padding: 13,
    borderRadius: R.md, backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.border,
  },
  toggleText: { fontSize: 14, fontWeight: '700', color: C.govBlue },

  disasterCard: {
    backgroundColor: C.bgPanel, borderRadius: R.md,
    borderWidth: 1, borderColor: C.border,
    marginTop: 12, overflow: 'hidden',
    ...SHADOW.card,
  },
  dcHead: { flexDirection: 'row', alignItems: 'flex-start', padding: 14, gap: 12, borderBottomWidth: 1, borderBottomColor: C.border },
  dcIcon: { width: 40, height: 40, borderRadius: R.sm, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  dcMeta: { flex: 1 },
  dcName: { fontSize: 16, fontWeight: '700', color: C.textHi },
  dcDesc: { fontSize: 12, color: C.textLo, marginTop: 2 },
  dcSev:  { paddingHorizontal: 9, paddingVertical: 4, borderRadius: R.pill },
  dcSevText: { fontSize: 11, fontWeight: '700' },
  dcStat: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 10 },
  dcStatVal:  { fontSize: 15, fontWeight: '700', color: C.textHi },
  dcActions: {
    flexDirection: 'row', gap: 8, padding: 12,
    backgroundColor: C.bgRaised, borderTopWidth: 1, borderTopColor: C.border,
  },
  dcBtn: {
    flex: 1, flexDirection: 'row', gap: 6, paddingVertical: 10,
    borderRadius: R.sm, alignItems: 'center', justifyContent: 'center',
  },
  dcBtnText: { fontSize: 13, fontWeight: '700' },

  noDisasters: {
    margin: 16, padding: 28, alignItems: 'center',
    backgroundColor: C.bgPanel, borderRadius: R.md, borderWidth: 1, borderColor: C.border,
    ...SHADOW.card,
  },
  noDisCheck: {
    width: 56, height: 56, borderRadius: 28,
    backgroundColor: C.govBlueDim, borderWidth: 2, borderColor: C.border,
    alignItems: 'center', justifyContent: 'center', marginBottom: 14,
  },
  noDisTitle: { fontSize: 16, fontWeight: '700', color: C.textHi, marginBottom: 4 },
  noDisSub:   { fontSize: 13, color: C.textLo, textAlign: 'center', lineHeight: 18 },

  advisoryCard: {
    marginHorizontal: 16, marginTop: 14, padding: 14, borderRadius: R.md,
    backgroundColor: C.awaitingDim, borderWidth: 1.5, borderColor: C.awaitingBorder,
    ...SHADOW.card,
  },
  advisoryHead: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 6 },
  advisoryBadge: { fontSize: 11, fontWeight: '800', color: C.awaiting, letterSpacing: 0.5 },
  advisoryTitle: { fontSize: 15, fontWeight: '800', color: C.textHi, marginBottom: 4 },
  advisoryBody: { fontSize: 13, color: C.textMd, lineHeight: 19 },
  advisoryActions: { flexDirection: 'row', gap: 8, marginTop: 12 },
  advisoryBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    paddingVertical: 10, borderRadius: R.sm, backgroundColor: C.govBlue,
  },
  advisoryBtnText: { fontSize: 13, fontWeight: '700', color: C.textInv },
  advisoryDismissBtn: {
    paddingHorizontal: 14, paddingVertical: 10, borderRadius: R.sm,
    backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.borderStrong,
    alignItems: 'center', justifyContent: 'center',
  },
  advisoryDismissText: { fontSize: 13, fontWeight: '700', color: C.textMd },

  hazardEntry: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    marginHorizontal: 16, marginTop: 14, padding: 13, borderRadius: R.md,
    backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.criticalBorder,
    ...SHADOW.card,
  },
  hazardEntryIcon: {
    width: 38, height: 38, borderRadius: R.sm, backgroundColor: C.criticalDim,
    alignItems: 'center', justifyContent: 'center', flexShrink: 0,
  },
  hazardEntryTitle: { fontSize: 14, fontWeight: '800', color: C.textHi },
  hazardEntrySub: { fontSize: 12, color: C.textLo, marginTop: 2 },

  hazardToast: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    marginHorizontal: 16, marginTop: 10, padding: 11, borderRadius: R.sm, borderWidth: 1,
  },
  hazardToastOk: { backgroundColor: C.safeDim, borderColor: C.safeBorder },
  hazardToastWarn: { backgroundColor: C.awaitingDim, borderColor: C.awaitingBorder },
  hazardToastText: { flex: 1, fontSize: 12, fontWeight: '700', lineHeight: 17 },

  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'center', padding: 20 },
  modalCard: { backgroundColor: C.bgPanel, borderRadius: R.md, maxHeight: '88%', overflow: 'hidden' },
  modalHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 16, borderBottomWidth: 1, borderBottomColor: C.border },
  modalTitle: { fontSize: 16, fontWeight: '800', color: C.textHi },
  modalSub: { fontSize: 13, color: C.textLo, lineHeight: 18 },
  authWarnBox: {
    flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10, borderRadius: R.sm,
    backgroundColor: C.awaitingDim, borderWidth: 1, borderColor: C.awaitingBorder,
  },
  authWarnText: { flex: 1, fontSize: 12, color: C.awaiting, fontWeight: '600' },
  authWarnBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: R.sm, backgroundColor: C.govBlue },
  authWarnBtnText: { fontSize: 12, fontWeight: '700', color: C.textInv },
  hazardErrBox: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 8, padding: 10, borderRadius: R.sm,
    backgroundColor: C.criticalDim, borderWidth: 1, borderColor: C.criticalBorder,
  },
  hazardErrText: { flex: 1, fontSize: 12, color: C.critical, fontWeight: '600', lineHeight: 17 },
  hazardLabel: { fontSize: 12, fontWeight: '700', color: C.textMd, letterSpacing: 0.4 },
  hazardChipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  hazardChip: {
    paddingHorizontal: 12, paddingVertical: 8, borderRadius: R.pill,
    backgroundColor: C.bgCanvas, borderWidth: 1, borderColor: C.borderStrong,
  },
  hazardChipOn: { backgroundColor: C.criticalDim, borderColor: C.critical },
  hazardChipText: { fontSize: 13, fontWeight: '700', color: C.textMd },
  hazardChipTextOn: { color: C.critical },
  hazardInput: {
    borderWidth: 1, borderColor: C.borderStrong, borderRadius: R.sm,
    padding: 10, fontSize: 14, color: C.textHi, backgroundColor: C.bgCanvas,
    minHeight: 62, textAlignVertical: 'top',
  },
  pdpoRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pdpoText: { flex: 1, fontSize: 12, color: C.govBlue, fontWeight: '600' },
  hazardSubmitBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    paddingVertical: 12, borderRadius: R.sm, backgroundColor: C.critical, marginTop: 4,
  },
  hazardSubmitText: { fontSize: 14, fontWeight: '800', color: C.textInv },
});
