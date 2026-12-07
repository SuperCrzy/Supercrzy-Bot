<template>
  <div v-if="items.length" class="attachment-read-status" role="status">
    <div v-for="(item, index) in items" :key="index">{{ item.inline ? $t('chat.attachmentReadInline', { n: item.n }) : item.missing ? $t('chat.attachmentReadNotRecorded', { n: item.n }) : $t('chat.attachmentReadProgress', { n: item.n, read: item.read, total: item.total }) }}</div>
    <small v-if="items.some(item => !item.missing && !item.inline)">{{ $t('chat.attachmentReadDisclaimer') }}</small>
  </div>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import type { ChatFlowNode } from '@/types'
import { attachmentReadCoverage } from '@/utils/attachment-read-coverage'
const props = defineProps<{ flow?: ChatFlowNode[]; expectedIds?: string[]; inlineIds?: string[] }>()
const items = computed(() => {
  const coverage = attachmentReadCoverage(props.flow)
  if (!props.expectedIds?.length) return coverage.map((entry, index) => ({ ...entry, n: index + 1, missing: false, inline: false }))
  return props.expectedIds.flatMap((id, index) => {
    if (props.inlineIds?.includes(id)) return [{ id, version: '', read: 0, total: 0, n: index + 1, missing: false, inline: true }]
    const matches = coverage.filter(entry => entry.id === id)
    return matches.length ? matches.map(entry => ({ ...entry, n: index + 1, missing: false, inline: false })) : [{ id, version: '', read: 0, total: 0, n: index + 1, missing: true, inline: false }]
  })
})
</script>
<style scoped>
.attachment-read-status { margin-top: 8px; padding: 8px 10px; border: 1px solid var(--border-color); border-radius: 8px; color: var(--text-secondary); font-size: 12px; }
.attachment-read-status small { display: block; margin-top: 3px; opacity: .8; }
</style>
