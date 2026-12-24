<script setup>
import { computed } from 'vue';
import { cva } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold tracking-wide transition-colors',
  {
    variants: {
      variant: {
        default:     'border-primary/40 bg-primary/15 text-primary',
        secondary:   'border-border bg-secondary text-secondary-foreground',
        destructive: 'border-destructive/50 bg-destructive/15 text-destructive',
        outline:     'border-border text-foreground',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
);

const props = defineProps({
  variant: { type: String, default: 'default' },
  class:   { type: String, default: '' },
});

const classes = computed(() => cn(badgeVariants({ variant: props.variant }), props.class));
</script>

<template>
  <span :class="classes">
    <slot />
  </span>
</template>
