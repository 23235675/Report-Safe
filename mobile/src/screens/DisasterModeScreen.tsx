import React, { useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, ScrollView, ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { randomUUID } from 'expo-crypto';
import { Ionicons } from '@expo/vector-icons';
import { submitReport } from '../services/syncService';
import type { PendingReport, ReportStatus, Disaster } from '../api/apiClient';
import { userStorage } from '../db/userStorage';
import { useDisasterMode } from '../context/DisasterModeContext';
import { useTranslation } from '../i18n';
import { resolveLocationWithSource } from '../utils/location';
import {
  C, R, SHADOW, STATUS_ICON, DISASTER_ICON,
} from '../theme';

const USER_KEY = 'rs_user';

/** The three first-person statuses a person can self-report to clear the gate. */
const SAFETY_OPTIONS: { value: ReportStatus; subKey: string }[] = [
  { value: 'safe',      subKey: 'disasterMode.subSafe' },
  { value: 'injured',   subKey: 'disasterMode.subInjured' },
  { value: 'need_help', subKey: 'disasterMode.subNeedHelp' },
];

/** Optional 1-tap situation chips for CASE_1 / CASE_2 (structured medical_notes for Axis A & 2.5D heatmap). */
const SITUATION_CHIPS: { key: string; labelKey: string; token: string }[] = [
  { key: 'smoke',     labelKey: 'posture.tagSmoke',     token: '濃煙 (smoke)' },
  { key: 'fire',      labelKey: 'posture.tagFire',      token: '明火 (fire)' },
  { key: 'trapped',   labelKey: 'posture.tagTrapped',   token: '受困 (trapped)' },
  { key: 'injured',   labelKey: 'posture.tagInjured',   token: '受傷 (injured)' },
  { key: 'breathing', labelKey: 'posture.tagBreathing', token: '呼吸困難 (breathing difficulty)' },
];

function readProfile(): { name: string; phone: string | null } {
  try {
    const raw = userStorage.get(USER_KEY);
    if (!raw) return { name: '', phone: null };
    const p = JSON.parse(raw) as { name?: string | null; phone?: string | null };
    return { name: p.name || '', phone: p.phone || null };
  } catch {
    return { name: '', phone: null };
  }
}

interface Props {
  disaster: Disaster;
  /** Called once the user has reported their safety for this disaster. */
  onReported: () => void;
}

/**
 * Full-screen, non-dismissable gate shown when the device is inside an active
 * disaster zone. Replaces the entire tab navigator until the user confirms
 * their safety — enforcing "report your safety before using any other feature".
 */
export default function DisasterModeScreen({ disaster, onReported }: Props): React.JSX.Element {
  const { t, statusLabel, severityLabel, disasterTypeLabel } = useTranslation();
  const { connected } = useDisasterMode();
  const profile = readProfile();
  const [name,          setName]          = useState(profile.name);
  const [floor,         setFloor]         = useState('');
  const [selectedChips, setSelectedChips] = useState<string[]>([]);
  const [submitting,    setSubmitting]    = useState<ReportStatus | null>(null);
  const [error,         setError]         = useState<string | null>(null);

  const disasterType = disasterTypeLabel(disaster.type) || 'Disaster';
  const posture = disaster.public_posture ?? null;
  const isDegradedOffline = posture?.connectivity === 'DEGRADED_OFFLINE' || !connected;
  const isNonLethal = posture?.life_threat === false;

  function toggleChip(key: string): void {
    setSelectedChips((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  }

  async function report(status: ReportStatus): Promise<void> {
    if (!name.trim()) {
      setError(t('disasterMode.errName'));
      return;
    }
    setError(null);
    setSubmitting(status);
    try {
      const loc = await resolveLocationWithSource();
      const chipNotes = selectedChips
        .map((k) => SITUATION_CHIPS.find((c) => c.key === k)?.token)
        .filter((v): v is string => Boolean(v));
      const report: PendingReport = {
        id:            randomUUID(),
        name:          name.trim(),
        status,
        lat:           loc.lat,
        lng:           loc.lng,
        location_precision: loc.source,
        floor:         floor.trim() || null,
        medical_notes: chipNotes.length > 0 ? chipNotes.join(', ') : null,
        phone:         profile.phone,
        personal_id:   null,
        created_at:    Date.now(),
        disaster_id:   disaster.id,
        reported_by:   'self',
        reporter_name: null,
        user_type:     'mobile',
      };
      // submitReport always persists to the durable outbox first, so even if
      // delivery is queued offline the user has reported — clear the gate.
      await submitReport(report);
      onReported();
    } catch {
      // Report is durable in the outbox; let the user through rather than trap them.
      onReported();
    } finally {
      setSubmitting(null);
    }
  }

  return (
    <SafeAreaView style={S.safe} edges={['top', 'bottom']}>
      <ScrollView contentContainerStyle={S.container} keyboardShouldPersistTaps="handled">
        {/* Compact Disaster Header — keeps 3 life-safety actions above the fold */}
        <View style={S.hero}>
          <View style={S.heroTopRow}>
            <View style={S.heroIcon}>
              <Ionicons
                name={(DISASTER_ICON[disaster.type?.toLowerCase()] ?? 'alert-circle') as any}
                size={24}
                color={C.critical}
              />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <View style={S.alertBadgeInline}>
                <Ionicons name="warning" size={12} color={C.textInv} />
                <Text style={S.alertBadgeText}>{t('disasterMode.emergencyBadge')}</Text>
              </View>
              <Text style={S.heroTitle} numberOfLines={2}>{t('disasterMode.inYourArea', { type: disasterType })}</Text>
            </View>
          </View>
          <View style={S.heroMetaRow}>
            <View style={S.heroChip}>
              <Text style={S.heroChipText}>{severityLabel(disaster.severity)}</Text>
            </View>
            <View style={S.heroChip}>
              <Ionicons name="resize" size={12} color={C.textLo} />
              <Text style={S.heroChipText}>{t('disasterMode.kmRadius', { n: disaster.radius_km })}</Text>
            </View>
          </View>
          {disaster.description ? (
            <Text style={S.heroDesc} numberOfLines={2}>{disaster.description}</Text>
          ) : null}
        </View>

        {/* Adaptive 2×2 Posture Banners (FR-9.4) */}
        {isDegradedOffline ? (
          <View style={S.offlineBanner}>
            <Ionicons name="cloud-offline" size={18} color={C.awaiting} style={{ marginTop: 1 }} />
            <View style={{ flex: 1 }}>
              <Text style={S.offlineTitle}>{t('posture.offlineTitle')}</Text>
              <Text style={S.offlineBody}>{t('posture.offlineBody')}</Text>
            </View>
          </View>
        ) : null}

        {isNonLethal ? (
          <View style={S.calmBanner}>
            <Ionicons name="information-circle" size={18} color={C.govBlue} style={{ marginTop: 1 }} />
            <View style={{ flex: 1 }}>
              <Text style={S.calmTitle}>{t('posture.calmTitle')}</Text>
              <Text style={S.calmBody}>{t('posture.calmBody')}</Text>
            </View>
          </View>
        ) : null}

        {/* Name */}
        <Text style={S.fieldLabel}>{t('disasterMode.yourName')}</Text>
        <TextInput
          style={S.input}
          value={name}
          onChangeText={setName}
          placeholder={t('disasterMode.phName')}
          placeholderTextColor={C.textLo}
          autoComplete="name"
          editable={submitting === null}
        />

        {error ? (
          <View style={S.errorBox}>
            <Ionicons name="alert-circle" size={15} color={C.critical} />
            <Text style={S.errorText}>{error}</Text>
          </View>
        ) : null}

        {/* Safety actions — high-contrast semantic differentiation directly in thumb zone */}
        <Text style={[S.fieldLabel, { marginTop: 14 }]}>{t('disasterMode.iAmCurrently')}</Text>
        {SAFETY_OPTIONS.map((opt) => {
          const busy = submitting === opt.value;
          const disabled = submitting !== null;
          const isSafe = opt.value === 'safe';
          const isCritical = opt.value === 'need_help';
          const isInjured = opt.value === 'injured';
          const actionStyle = isCritical
            ? S.actionCritical
            : isSafe
              ? S.actionSafe
              : S.actionInjured;
          const iconBg = isCritical
            ? 'rgba(255,255,255,0.2)'
            : isSafe
              ? C.safeDim
              : C.injuredDim;
          const iconColor = isCritical ? C.textInv : isSafe ? C.safe : C.injured;
          const labelColor = isCritical ? C.textInv : isSafe ? C.safe : C.injured;
          const subColor = isCritical ? 'rgba(255,255,255,0.88)' : C.textMd;
          const chevColor = isCritical ? C.textInv : isInjured ? C.injured : C.safe;
          return (
            <TouchableOpacity
              key={opt.value}
              style={[S.action, actionStyle, disabled && !busy && S.actionDimmed]}
              onPress={() => report(opt.value)}
              disabled={disabled}
              activeOpacity={0.85}
            >
              <View style={[S.actionIcon, { backgroundColor: iconBg }]}>
                {busy ? (
                  <ActivityIndicator color={iconColor} />
                ) : (
                  <Ionicons name={(STATUS_ICON[opt.value] ?? 'ellipse') as any} size={26} color={iconColor} />
                )}
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[S.actionLabel, { color: labelColor }]}>{statusLabel(opt.value)}</Text>
                <Text style={[S.actionSub, { color: subColor }]}>{t(opt.subKey)}</Text>
              </View>
              <Ionicons name="chevron-forward" size={20} color={chevColor} />
            </TouchableOpacity>
          );
        })}

        {/* Optional compact floor + 1-tap hazard/medical chips (below primary 1-tap actions so SOS/Safe stay above fold) */}
        {!isNonLethal ? (
          <View style={S.optionalWrap}>
            <Text style={S.fieldLabel}>{t('posture.optionalDetails')}</Text>
            <TextInput
              style={S.inputCompact}
              value={floor}
              onChangeText={setFloor}
              placeholder={t('posture.floorPlaceholder')}
              placeholderTextColor={C.textLo}
              editable={submitting === null}
            />
            <View style={S.chipRow}>
              {SITUATION_CHIPS.map((chip) => {
                const active = selectedChips.includes(chip.key);
                return (
                  <TouchableOpacity
                    key={chip.key}
                    style={[S.chip, active && S.chipActive]}
                    onPress={() => toggleChip(chip.key)}
                    disabled={submitting !== null}
                    activeOpacity={0.8}
                  >
                    <Text style={[S.chipText, active && S.chipTextActive]}>{t(chip.labelKey)}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={S.reassure}>
          <Ionicons name="lock-closed" size={13} color={C.textLo} />
          <Text style={S.reassureText}>
            {t('disasterMode.reassure')}
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const S = StyleSheet.create({
  safe:      { flex: 1, backgroundColor: C.bgCanvas },
  container: { padding: 16, paddingBottom: 32 },

  alertBadgeInline: {
    flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 5,
    backgroundColor: C.critical, paddingHorizontal: 8, paddingVertical: 3,
    borderRadius: R.sm, marginBottom: 4,
  },
  alertBadgeText: { color: C.textInv, fontSize: 10, fontWeight: '800', letterSpacing: 0.7 },

  hero: {
    padding: 14, borderRadius: R.md,
    backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.criticalBorder,
    borderLeftWidth: 4, borderLeftColor: C.critical,
    marginBottom: 14, ...SHADOW.card,
  },
  heroTopRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  heroIcon: {
    width: 46, height: 46, borderRadius: R.md, backgroundColor: C.criticalDim,
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: C.criticalBorder, flexShrink: 0,
  },
  heroTitle:   { fontSize: 18, fontWeight: '800', color: C.textHi },
  heroMetaRow: { flexDirection: 'row', gap: 8, marginTop: 10 },
  heroChip: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    paddingHorizontal: 8, paddingVertical: 3, borderRadius: R.sm,
    backgroundColor: C.bgRaised, borderWidth: 1, borderColor: C.border,
  },
  heroChipText: { fontSize: 11, fontWeight: '700', color: C.textMd },
  heroDesc:     { fontSize: 13, color: C.textMd, lineHeight: 18, marginTop: 8 },

  fieldLabel: { fontSize: 12, fontWeight: '700', letterSpacing: 0.5, color: C.textMd, marginBottom: 6 },
  input: {
    backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.borderStrong,
    borderRadius: R.sm, paddingHorizontal: 14, paddingVertical: 11, fontSize: 16, color: C.textHi,
  },

  errorBox: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 7, marginTop: 10,
    padding: 11, borderRadius: R.sm, backgroundColor: C.criticalDim,
    borderWidth: 1, borderColor: C.criticalBorder,
  },
  errorText: { flex: 1, fontSize: 13, fontWeight: '600', color: C.critical, lineHeight: 18 },

  action: {
    flexDirection: 'row', alignItems: 'center', gap: 14,
    padding: 14, borderRadius: R.md, borderWidth: 1.5, marginBottom: 10,
    backgroundColor: C.bgPanel, borderColor: C.borderStrong,
    ...SHADOW.card,
  },
  actionSafe: {
    backgroundColor: C.bgPanel, borderColor: C.safe, borderLeftWidth: 5,
  },
  actionInjured: {
    backgroundColor: C.injuredDim, borderColor: C.injured, borderLeftWidth: 5,
  },
  actionCritical: {
    backgroundColor: C.critical, borderColor: C.critical,
  },
  actionDimmed: { opacity: 0.45 },
  actionIcon: {
    width: 52, height: 52, borderRadius: R.sm, backgroundColor: C.bgRaised,
    alignItems: 'center', justifyContent: 'center', flexShrink: 0,
  },
  actionLabel: { fontSize: 18, fontWeight: '800', color: C.textHi },
  actionSub:   { fontSize: 13, color: C.textLo, marginTop: 2 },

  reassure: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 7,
    marginTop: 12, paddingHorizontal: 4,
  },
  reassureText: { flex: 1, fontSize: 12, color: C.textLo, lineHeight: 17 },

  offlineBanner: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 10,
    padding: 13, borderRadius: R.md, marginBottom: 14,
    backgroundColor: C.awaitingDim, borderWidth: 1, borderColor: C.awaitingBorder,
  },
  offlineTitle: { fontSize: 13, fontWeight: '800', color: C.awaiting, marginBottom: 3 },
  offlineBody:  { fontSize: 12, color: C.textMd, lineHeight: 17 },

  calmBanner: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 10,
    padding: 13, borderRadius: R.md, marginBottom: 14,
    backgroundColor: C.govBlueDim, borderWidth: 1, borderColor: C.govBlue,
  },
  calmTitle: { fontSize: 13, fontWeight: '800', color: C.govBlue, marginBottom: 3 },
  calmBody:  { fontSize: 12, color: C.textMd, lineHeight: 17 },

  optionalWrap: { marginTop: 14 },
  inputCompact: {
    backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.borderStrong,
    borderRadius: R.sm, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, color: C.textHi,
  },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  chip: {
    paddingHorizontal: 11, paddingVertical: 7, borderRadius: R.pill,
    backgroundColor: C.bgPanel, borderWidth: 1, borderColor: C.borderStrong,
  },
  chipActive: { backgroundColor: C.criticalDim, borderColor: C.critical },
  chipText: { fontSize: 12, fontWeight: '700', color: C.textMd },
  chipTextActive: { color: C.critical },
});
