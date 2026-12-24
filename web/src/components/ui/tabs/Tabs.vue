<script setup>
import { TabsRoot, TabsList, TabsTrigger, TabsContent } from 'reka-ui';
import { cn } from '@/lib/utils';

const props = defineProps({
  modelValue:   { type: String, default: '' },
  defaultValue: { type: String, default: '' },
  tabs:         { type: Array, default: () => [] }, // [{ value, label }]
  class:        { type: String, default: '' },
});

const emit = defineEmits(['update:modelValue']);
</script>

<template>
  <TabsRoot
    :model-value="modelValue || undefined"
    :default-value="defaultValue || tabs[0]?.value"
    :class="cn('w-full', props.class)"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <TabsList class="inline-flex h-9 items-center gap-1 rounded-lg bg-muted p-1 text-muted-foreground">
      <TabsTrigger
        v-for="tab in tabs"
        :key="tab.value"
        :value="tab.value"
        class="inline-flex items-center justify-center whitespace-nowrap rounded-md px-3 py-1 text-xs font-semibold transition-all cursor-pointer data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-xs"
      >
        {{ tab.label }}
      </TabsTrigger>
    </TabsList>
    <TabsContent
      v-for="tab in tabs"
      :key="tab.value"
      :value="tab.value"
      class="mt-3 focus-visible:outline-none"
    >
      <slot :name="tab.value" />
    </TabsContent>
  </TabsRoot>
</template>
