<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useRoute, useRouter, RouterLink } from 'vue-router';
import { getStats, getDisasters } from '../api.js';
import { useSocket } from '../socket.js';
import DisasterBanner from '../components/DisasterBanner.vue';
import AppIcon from '../components/AppIcon.vue';
import { DISASTER_ICON, severityInfo } from '../iconography.js';
import { t, severityKey, disasterTypeLabel } from '../i18n/index.js';

const route      = useRoute();
const router     = useRouter();
const authNotice = ref(route.query.authRequired === 'true');
const quickSearch = ref('');

const stats     = ref({ total: 0, safe: 0, injured: 0, need_help: 0, awaiting_response: 0, potentially_missing: 0, missing: 0, active_disasters: 0 });
const disasters = ref([]);
const dismissed = ref(false);
const loading   = ref(true);
const loaded    = ref(false);
const error     = ref(false);

const typeFilter = ref('all');

const { onStatsUpdate, onDisasterAlert, onDisasterDeactivated } = useSocket();
let offStats = null, offAlert = null, offDeactivated = null;

const isActive       = computed(() => stats.value.active_disasters > 0 || disasters.value.length > 0);
const latestDisaster = computed(() => disasters.value[0] ?? null);
const missingTotal   = computed(() => (stats.value.potentially_missing || 0) + (stats.value.missing || 0));

const availableTypes    = computed(() => [...new Set(disasters.value.map((d) => d.type).filter(Boolean))]);
const filteredDisasters = computed(() =>
  typeFilter.value === 'all'
    ? disasters.value
    : disasters.value.filter((d) => d.type === typeFilter.value)
);

const ribbonText = computed(() => {
  if (!isActive.value) return t('home.ribbonClear');
  const n = disasters.value.length;
  return t(n === 1 ? 'home.ribbonActiveOne' : 'home.ribbonActiveMany', { n });
});

function severityLabel(d) {
  return { text: t(`severity.${severityKey(d.severity)}`), cls: severityInfo(d.severity).cls };
}

function typeIcon(type) {
  return DISASTER_ICON[type?.toLowerCase()] || 'warning';
}

function lastUpdatedText(d) {
  const ts = d.ended_at || d.started_at;
  if (!ts) return '—';
  try { return new Date(Number(ts)).toLocaleString(); } catch { return '—'; }
}

function onQuickSearch() {
  const q = quickSearch.value.trim();
  if (!q) {
    router.push('/family');
    return;
  }
  router.push({ path: '/family', query: { q } });
}

async function load() {
  loading.value = true;
  error.value = false;
  try {
    const r = await getStats({ excludeWeb: true }); stats.value = r.stats || r;
    const d = await getDisasters(); disasters.value = d.disasters || [];
    loaded.value = true;
  } catch {
    if (!loaded.value) error.value = true;
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  load();
  offStats = onStatsUpdate(async (s) => {
    stats.value = s;
    if (s.active_disasters !== disasters.value.length) {
      try {
        const d = await getDisasters();
        disasters.value = d.disasters || [];
      } catch { /* ignore transient error */ }
    }
  });
  offAlert = onDisasterAlert((d) => {
    const idx = disasters.value.findIndex((x) => x.id === d.id);
    if (idx === -1) disasters.value = [d, ...disasters.value];
    else disasters.value = disasters.value.map((x) => (x.id === d.id ? d : x));
    dismissed.value = false;
  });
  offDeactivated = onDisasterDeactivated(({ id }) => {
    disasters.value = disasters.value.filter((x) => x.id !== id);
  });
});
onUnmounted(() => { offStats?.(); offAlert?.(); offDeactivated?.(); });
</script>

<template>
  <div class="home">

    <div class="ds-header">
      <h1>{{ $t('home.pageTitle') }}</h1>
    </div>

    <div v-if="authNotice" class="msg msg-info" style="margin-bottom: var(--sp-5);">
      {{ $t('home.authNotice') }}
    </div>

    <DisasterBanner v-if="latestDisaster && !dismissed" :disaster="latestDisaster" @close="dismissed = true" />

    <div v-if="loading && !loaded" class="state-loading"><span class="spinner"></span> {{ $t('home.loading') }}</div>

    <div v-else-if="error" class="state-block">
      <div class="state-icon is-error"><AppIcon name="cloud-offline" :size="26" /></div>
      <p class="state-title">{{ $t('home.cantReach') }}</p>
      <p class="state-sub">{{ $t('home.cantReachSub') }}</p>
      <button class="btn-secondary-outline" @click="load" style="margin-top: var(--sp-2);"><AppIcon name="refresh" :size="14" /> {{ $t('common.retry') }}</button>
    </div>

    <template v-else>
      <div class="status-ribbon" :class="isActive ? 'ribbon-active' : 'ribbon-clear'">
        <AppIcon :name="isActive ? 'warning' : 'shield-checkmark'" :size="18" />
        <span class="ribbon-text">{{ ribbonText }}</span>
        <RouterLink to="/family" class="ribbon-cta inline-ico"><AppIcon name="search" :size="14" /> {{ $t('home.findSomeone') }}</RouterLink>
      </div>

      <!-- Primary outside-zone task: look up a family member immediately from Home -->
      <form class="quick-find-card" @submit.prevent="onQuickSearch">
        <div class="qf-head">
          <div class="qf-title inline-ico"><AppIcon name="people" :size="15" /> {{ $t('home.findFamilyTitle') }}</div>
          <p class="qf-sub">{{ $t('home.findFamilySub') }}</p>
        </div>
        <div class="qf-row">
          <div class="qf-input-wrap">
            <AppIcon name="search" :size="16" style="color: var(--text-lo);" />
            <input
              v-model="quickSearch"
              type="search"
              class="qf-input"
              :placeholder="$t('home.findFamilyPlaceholder')"
              autocomplete="off"
            />
          </div>
          <button type="submit" class="btn-pine-action">
            <AppIcon name="arrow-forward" :size="15" /> {{ $t('common.search') }}
          </button>
        </div>
      </form>

      <div class="stats-group">
        <RouterLink to="/status" class="global-stats" title="View full status breakdown">
          <div class="gs-item">
            <span class="gs-val" style="color: var(--text-hi);">{{ stats.total }}</span>
            <span class="gs-lbl inline-ico"><AppIcon name="list" :size="13" style="color: var(--text-lo);" /> {{ $t('home.statReports') }}</span>
          </div>
          <div class="gs-div"></div>
          <div class="gs-item">
            <span class="gs-val" style="color: var(--safe);">{{ stats.safe }}</span>
            <span class="gs-lbl inline-ico"><AppIcon name="checkmark-circle" :size="13" style="color: var(--safe);" /> {{ $t('home.statSafe') }}</span>
          </div>
          <div class="gs-div"></div>
          <div class="gs-item">
            <span class="gs-val" style="color: var(--injured);">{{ stats.injured }}</span>
            <span class="gs-lbl inline-ico"><AppIcon name="medkit" :size="13" style="color: var(--injured);" /> {{ $t('home.statInjured') }}</span>
          </div>
          <div class="gs-div"></div>
          <div class="gs-item">
            <span class="gs-val" style="color: var(--need-help);">{{ stats.need_help }}</span>
            <span class="gs-lbl inline-ico"><AppIcon name="alert-circle" :size="13" style="color: var(--need-help);" /> {{ $t('home.statNeedHelp') }}</span>
          </div>
          <div class="gs-div"></div>
          <div class="gs-item">
            <span class="gs-val" style="color: var(--missing);">{{ missingTotal }}</span>
            <span class="gs-lbl inline-ico"><AppIcon name="person-remove" :size="13" style="color: var(--missing);" /> {{ $t('home.statMissing') }}</span>
          </div>
          <div class="gs-arrow"><AppIcon name="chevron-forward" :size="14" /></div>
        </RouterLink>
        <div class="stats-scope-note">{{ $t('home.statsScopeNote') }}</div>
      </div>

      <div v-if="disasters.length > 0" class="section-block">
        <div class="section-hd">
          <h2 class="section-title">{{ $t('home.affectedZones') }}</h2>
          <span class="section-count">{{ filteredDisasters.length }}</span>
        </div>

        <div v-if="availableTypes.length > 1" class="ds-filters">
          <button class="ds-chip" :class="{ on: typeFilter === 'all' }" @click="typeFilter = 'all'">{{ $t('home.filterAll') }}</button>
          <button
            v-for="ty in availableTypes"
            :key="ty"
            class="ds-chip"
            :class="{ on: typeFilter === ty }"
            @click="typeFilter = ty"
          >
            <AppIcon :name="typeIcon(ty)" :size="13" /> {{ disasterTypeLabel(ty) }}
          </button>
        </div>

        <div class="zone-list">
          <div v-for="d in filteredDisasters" :key="d.id" class="zone-row">
            <span class="zone-icon"><AppIcon :name="typeIcon(d.type)" :size="20" /></span>
            <div class="zone-main">
              <div class="zone-title-row">
                <span class="zone-name">{{ disasterTypeLabel(d.type) }}</span>
                <span class="dc-sev" :class="severityLabel(d).cls">{{ severityLabel(d).text }}</span>
              </div>
              <div class="zone-loc">{{ d.description || `${Number(d.lat).toFixed(3)}, ${Number(d.lng).toFixed(3)}` }}</div>
              <div class="zone-meta">
                <span class="inline-ico"><AppIcon name="navigate" :size="12" /> {{ d.radius_km }} km</span>
                <span class="inline-ico"><AppIcon name="time" :size="12" /> {{ $t('home.lastUpdated') }} {{ lastUpdatedText(d) }}</span>
              </div>
              <div class="zone-actions">
                <RouterLink :to="`/family?disaster_id=${d.id}`" class="dc-btn dc-btn-primary">{{ $t('home.findSomeone') }}</RouterLink>
                <RouterLink :to="`/shelters?disaster_id=${d.id}`" class="dc-btn dc-btn-shelter">{{ $t('home.shelters') }}</RouterLink>
                <RouterLink :to="`/report?disaster_id=${d.id}`" class="dc-btn dc-btn-secondary">{{ $t('home.reportStatus') }}</RouterLink>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-else class="state-block">
        <div class="state-icon is-safe"><AppIcon name="shield-checkmark" :size="28" /></div>
        <p class="state-title">{{ $t('home.noActive') }}</p>
        <p class="state-sub">{{ $t('home.noActiveSub') }}</p>
      </div>
    </template>

  </div>
</template>

<style scoped>
.home {
  display: flex;
  flex-direction: column;
  gap: var(--sp-5);
  max-width: 820px;
  margin: 0 auto;
  padding: var(--sp-5);
}

/* Page Header and Titles */
.ds-header { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-3); flex-wrap: wrap; }
.ds-header h1 { font-size: 26px; font-weight: 700; color: var(--text-hi); margin: 0; }

/* Control Buttons */
.btn-pine-action {
  background: var(--gov-blue);
  color: #ffffff; border: none;
  padding: 0 var(--sp-4);
  height: 38px;
  font-size: 13px; font-weight: 600;
  border-radius: var(--radius-sm);
  cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
  white-space: nowrap;
}
.btn-pine-action:hover { background: var(--accent-hover); }

.btn-secondary-outline {
  background: var(--bg-panel); color: var(--text-md);
  border: 1px solid var(--border-strong);
  padding: var(--sp-2) var(--sp-4);
  font-size: 13px; font-weight: 500;
  border-radius: var(--radius-sm); cursor: pointer;
}
.btn-secondary-outline:hover { background: var(--bg-raised); border-color: var(--text-lo); }

/* Status Ribbon */
.status-ribbon {
  display: flex; align-items: center; gap: var(--sp-3);
  padding: var(--sp-3) var(--sp-4); border-radius: var(--radius-sm);
  font-size: 13.5px; font-weight: 500; border: 1px solid var(--border-strong);
}
.ribbon-active  { background: var(--accent-hover); border-color: var(--accent-hover); color: #ffffff; }
.ribbon-clear   { background: var(--gov-blue-dim); border-color: var(--gov-blue-border); color: var(--gov-blue-text); }
.ribbon-text    { flex: 1; }
.ribbon-cta     { padding: var(--sp-1) var(--sp-3); background: #ffffff; color: var(--gov-blue-text); border-radius: 2px; font-size: 12px; font-weight: 700; text-decoration: none; white-space: nowrap; }
.ribbon-cta:hover { background: var(--gov-blue-dim); }

/* Quick Family Search Card */
.quick-find-card {
  display: flex; flex-direction: column; gap: var(--sp-3);
  padding: var(--sp-4); background: var(--bg-panel);
  border: 1px solid var(--gov-blue-border);
  border-left: 3px solid var(--gov-blue);
  border-radius: var(--radius-sm);
}
.qf-head { display: flex; flex-direction: column; gap: 2px; }
.qf-title { font-size: 14px; font-weight: 700; color: var(--gov-blue-text); }
.qf-sub { font-size: 12.5px; color: var(--text-lo); margin: 0; }
.qf-row { display: flex; gap: var(--sp-2); }
.qf-input-wrap {
  flex: 1; display: flex; align-items: center; gap: var(--sp-2);
  height: 38px; padding: 0 var(--sp-3);
  background: var(--bg-canvas); border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
}
.qf-input-wrap:focus-within { border-color: var(--gov-blue); background: var(--bg-panel); }
.qf-input {
  flex: 1; border: none; background: transparent; outline: none;
  font-size: 13.5px; color: var(--text-hi); min-width: 0;
}

/* Global Stats Panel Grid */
.stats-group { display: flex; flex-direction: column; gap: 6px; }
.global-stats {
  display: flex; align-items: center; justify-content: space-around;
  padding: var(--sp-4); background: var(--bg-panel); border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm); text-decoration: none; cursor: pointer;
  gap: var(--sp-2);
}
.global-stats:hover { border-color: var(--gov-blue); }
.gs-item  { display: flex; flex-direction: column; align-items: center; gap: var(--sp-1); flex-shrink: 0; }
.gs-val   { font-size: 24px; font-weight: 700; line-height: 1; font-variant-numeric: tabular-nums; font-family: var(--font-mono); }
.gs-lbl   { font-size: 11px; color: var(--text-lo); font-weight: 600; text-transform: uppercase; }
.gs-div   { width: 1px; height: 34px; background: var(--border-line); }
.gs-arrow { color: var(--text-lo); }
.stats-scope-note { font-size: 11.5px; color: var(--text-lo); text-align: right; }

/* Filter Horizontal Pine Row */
.ds-filters {
  display: flex; gap: var(--sp-1); flex-wrap: wrap;
  background: var(--gov-blue);
  border-radius: var(--radius-sm); padding: 4px 8px;
}
.ds-chip {
  display: inline-flex; align-items: center; gap: 6px;
  height: 34px; padding: 0 var(--sp-3); background: transparent;
  border: none; border-bottom: 3px solid transparent;
  font-size: 13px; font-weight: 500; color: #d5ebe9; cursor: pointer;
}
.ds-chip:hover { color: #ffffff; }
.ds-chip.on { font-weight: 700; color: #ffffff; border-bottom-color: #ffffff; background: rgba(255, 255, 255, 0.12); }

/* Zone Records Sheets */
.section-block { display: flex; flex-direction: column; gap: var(--sp-3); }
.section-hd { display: flex; align-items: center; gap: var(--sp-2); }
.section-title { font-size: 16px; font-weight: 700; color: var(--text-hi); margin: 0; }
.section-count { display: inline-flex; align-items: center; justify-content: center; background: var(--gov-blue); color: white; padding: 2px 7px; font-size: 11px; font-weight: 700; border-radius: 10px; font-family: var(--font-mono); }
.zone-list { display: flex; flex-direction: column; gap: var(--sp-2); }
.zone-row {
  display: flex; gap: var(--sp-4); background: var(--bg-panel);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm); padding: var(--sp-4);
}
.zone-icon { display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px; background: var(--gov-blue-dim); color: var(--gov-blue); border-radius: 4px; flex-shrink: 0; }
.zone-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.zone-title-row { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); }
.zone-name { font-size: 15px; font-weight: 700; color: var(--text-hi); }
.zone-loc  { font-size: 13.5px; color: var(--text-md); }
.zone-meta { display: flex; gap: var(--sp-4); font-size: 12px; color: var(--text-lo); flex-wrap: wrap; }
.zone-actions { display: flex; gap: var(--sp-2); margin-top: var(--sp-2); flex-wrap: wrap; }

/* Action Links */
.dc-btn { flex: 1; min-width: 110px; padding: 8px var(--sp-2); text-align: center; border-radius: var(--radius-sm); font-size: 12.5px; font-weight: 600; text-decoration: none; }
.dc-btn-primary { background: var(--gov-blue); color: #ffffff; }
.dc-btn-primary:hover { background: var(--accent-hover); }
.dc-btn-secondary { background: var(--bg-panel); color: var(--text-md); border: 1px solid var(--border-strong); }
.dc-btn-secondary:hover { background: var(--bg-raised); }
.dc-btn-shelter { background: var(--gov-blue-dim); color: var(--gov-blue-text); border: 1px solid var(--gov-blue-border); }
.dc-btn-shelter:hover { background: #e2f2f0; }

/* Severity Scale System badges — neutral monochrome system tag */
.dc-sev { padding: 2px 8px; border-radius: 2px; font-size: 11px; font-weight: 700; text-transform: uppercase; font-family: var(--font-mono); letter-spacing: 0.02em; border: 1px solid var(--border-strong); }
.sev-extreme,
.sev-severe,
.sev-moderate,
.sev-minor { background: var(--bg-raised); color: var(--text-hi); }

@media (max-width: 600px) {
  .home { padding: var(--sp-3); }
  .qf-row { flex-direction: column; }
  .global-stats { flex-wrap: wrap; gap: var(--sp-3); }
  .gs-div { display: none; }
}
</style>
