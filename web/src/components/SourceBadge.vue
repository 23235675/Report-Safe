<template>
  <div class="source-badge" :class="sourceType" :title="tooltipText">
    <span class="icon">{{ icon }}</span>
    <span class="label">{{ label }}</span>
  </div>
</template>

<script setup>
import { computed } from 'vue';

const props = defineProps({
  source: { type: String, required: true },
  timestamp: { type: [String, Number], default: '' },
  details: { type: String, default: '' }
});

const sourceType = computed(() => {
  const s = props.source.toLowerCase();
  if (s.includes('sms') || s === '1-tap sms') return 'sms';
  if (s.includes('mesh')) return 'mesh';
  if (s.includes('proxy')) return 'proxy';
  if (s.includes('tsp') || s.includes('inference')) return 'tsp';
  return 'app'; // default
});

const icon = computed(() => {
  switch (sourceType.value) {
    case 'sms': return '✉️';
    case 'mesh': return '📶';
    case 'proxy': return '🌐';
    case 'tsp': return '📡';
    case 'app': default: return '📱';
  }
});

const label = computed(() => {
  switch (sourceType.value) {
    case 'sms': return '1-Tap SMS';
    case 'mesh': return 'Mesh Relay';
    case 'proxy': return 'Proxy';
    case 'tsp': return 'TSP Inference';
    case 'app': default: return 'App Report';
  }
});

const tooltipText = computed(() => {
  let text = props.details || label.value;
  if (props.timestamp) {
    text += ` at ${new Date(props.timestamp).toLocaleString()}`;
  }
  return text;
});
</script>

<style scoped>
.source-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 9px;
  font-weight: bold;
  cursor: help;
}
.source-badge.app { background: #dcfce7; color: #16a34a; }
.source-badge.sms { background: #dbeafe; color: #2563eb; }
.source-badge.mesh { background: #e0f2fe; color: #0369a1; }
.source-badge.proxy { background: #fef9c3; color: #ca8a04; }
.source-badge.tsp { background: #f3e8ff; color: #9333ea; }
</style>