<script setup>
import {
  DialogRoot,
  DialogPortal,
  DialogOverlay,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from 'reka-ui';
import { X } from 'lucide-vue-next';
import { cn } from '@/lib/utils';

const props = defineProps({
  open:        { type: Boolean, default: false },
  title:       { type: String, default: '' },
  description: { type: String, default: '' },
  class:       { type: String, default: '' },
});

const emit = defineEmits(['update:open']);
</script>

<template>
  <DialogRoot :open="open" @update:open="emit('update:open', $event)">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs" />
      <DialogContent
        :class="cn(
          'eoc-dark fixed left-1/2 top-1/2 z-50 w-full max-w-2xl -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 text-card-foreground shadow-2xl focus:outline-none',
          props.class
        )"
      >
        <div class="flex items-start justify-between gap-4 border-b border-border/70 pb-3">
          <div>
            <DialogTitle v-if="title" class="text-base font-bold text-foreground">
              {{ title }}
            </DialogTitle>
            <DialogDescription v-if="description" class="mt-1 text-xs text-muted-foreground">
              {{ description }}
            </DialogDescription>
          </div>
          <DialogClose
            class="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
            aria-label="Close"
          >
            <X class="h-4 w-4" />
          </DialogClose>
        </div>
        <div class="mt-4 max-h-[75vh] overflow-y-auto">
          <slot />
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
