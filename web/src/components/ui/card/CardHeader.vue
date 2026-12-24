<script setup>
import { cn } from '@/lib/utils';

const props = defineProps({
  class: { type: String, default: '' },
});
</script>

<template>
  <div :class="cn('flex flex-col gap-1 px-4 py-3 border-b border-border/70', props.class)">
    <slot />
  </div>
</template>
