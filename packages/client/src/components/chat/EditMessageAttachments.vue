<template>
  <div class="edit-context" role="status">
    <div class="edit-header">{{ $t('chat.editMessageActive') }} <button type="button" @click="$emit('cancel')">{{ $t('common.cancel') }}</button></div>
    <div v-if="files.length" class="edit-files">
      <span v-for="file in files" :key="file.id" class="edit-file">
        {{ file.name }} <button v-if="file.source === 'auto_text'" type="button" @click="$emit('editOriginal', file.id)">{{ $t('chat.editLongOriginal') }}</button> <button type="button" :aria-label="$t('chat.removeEditAttachment', { name: file.name })" @click="$emit('remove', file.id)">×</button>
      </span>
    </div>
  </div>
</template>
<script setup lang="ts">
import type { Attachment } from '@/types'
defineProps<{ files: Attachment[] }>()
defineEmits<{ cancel: []; remove: [id: string]; editOriginal: [id: string] }>()
</script>
<style scoped>
.edit-context { padding: 8px 12px; color: var(--text-secondary); font-size: 13px; }
.edit-header, .edit-files { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.edit-header button, .edit-file button { border: 0; color: var(--accent); background: transparent; cursor: pointer; }
.edit-files { margin-top: 6px; }
.edit-file { border: 1px solid var(--border-color); border-radius: 6px; padding: 3px 6px; overflow-wrap: anywhere; }
</style>
