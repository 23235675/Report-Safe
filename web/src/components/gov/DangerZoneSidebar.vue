<template>
  <div class="danger-zone-sidebar">
    <div class="form-title">HIGH-RISK CLUSTERS · {{ clusters.length }}</div>
    <div class="cyber-queue-stack">
      <div v-for="cluster in clusters" :key="cluster.id" class="cyber-list-row cyber-queue-item" @click="onClusterClick(cluster)">
        <div class="row-flex-meta">
          <strong>{{ cluster.name || 'Zone ' + cluster.id }}</strong>
          <span :class="['severity', cluster.severity.toLowerCase()]">{{ cluster.severity }}</span>
        </div>
        <div class="row-flex-desc" style="display: flex; justify-content: space-between; align-items: center;">
          <span>Score: {{ cluster.reportCount }} | Updated: {{ timeSince(cluster.updatedAt) }}</span>
          <button class="clear-btn" @click.stop="clearZone(cluster.id)">Clear Zone</button>
        </div>
      </div>
      <div v-if="clusters.length === 0" class="cyber-empty-notice">No high-risk clusters detected.</div>
    </div>
  </div>
</template>

<script setup>
import { defineProps, defineEmits } from 'vue';
import { request, authHeader } from '../../api.js';

defineProps({
  clusters: {
    type: Array,
    default: () => []
  }
});

const emit = defineEmits(['select']);

function onClusterClick(cluster) {
  emit('select', cluster);
}

async function clearZone(tileId) {
  if (!confirm(`Are you sure you want to clear zone ${tileId}? This will downgrade active emergencies inside it.`)) return;
  try {
    const res = await request(`/api/zones/${tileId}/clear`, {
      method: 'POST',
      headers: authHeader(),
      body: JSON.stringify({ rescuerId: 'gov-user', timestamp: new Date().toISOString() })
    });
    if (res.ok) {
      alert('Zone cleared successfully.');
      // Ideally refresh the parent or remove from list.
    } else {
      alert('Failed to clear zone: ' + (res.error || 'Unknown error'));
    }
  } catch (err) {
    alert('Error clearing zone');
    console.error(err);
  }
}

function timeSince(ts) {
  if (!ts) return 'Just now';
  const diff = Date.now() - new Date(ts).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'Just now';
  if (min < 60) return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  return `${hrs}h ago`;
}
</script>

<style scoped>
.danger-zone-sidebar {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.form-title {
  font-size: 10px;
  font-weight: bold;
  color: #6b7280;
  letter-spacing: 0.02em;
  margin-bottom: 8px;
}
.cyber-list-row {
  padding: 8px;
  border-bottom: 1px solid #e5e7eb;
  cursor: pointer;
  background: #fff;
}
.cyber-list-row:hover {
  background: #f9fafb;
}
.row-flex-meta {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11px;
  color: #111827;
}
.severity {
  font-size: 9px;
  font-weight: bold;
  padding: 2px 4px;
  border-radius: 2px;
}
.severity.critical { background: #fee2e2; color: #dc2626; }
.severity.high { background: #ffedd5; color: #d97706; }
.severity.medium { background: #fef9c3; color: #ca8a04; }
.row-flex-desc {
  font-size: 10px;
  color: #6b7280;
  margin-top: 4px;
}
.clear-btn {
  background: #ef4444;
  color: white;
  border: none;
  padding: 2px 6px;
  border-radius: 3px;
  font-size: 9px;
  cursor: pointer;
}
.clear-btn:hover { background: #dc2626; }
</style>