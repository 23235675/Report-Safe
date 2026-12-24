<script setup>
import { cn } from '@/lib/utils';

const props = defineProps({
  class: { type: String, default: '' },
});
</script>

<template>
  <h3 :class="cn('text-sm font-bold leading-none tracking-tight text-foreground', props.class)">
    <slot />
  </h3>
</template>
