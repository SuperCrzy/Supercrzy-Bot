<template>
  <div class="goal-runs">
    <strong>{{ $t('goal.runsTitle') }}</strong>
    <p v-if="loading">{{ $t('goal.runsLoading') }}</p>
    <p v-else-if="error" class="goal-error" role="alert">{{ $t('goal.runsError') }}</p>
    <p v-else-if="!runs.length">{{ $t('goal.runsEmpty') }}</p>
    <details v-for="run in runs" v-else :key="run.id" class="goal-run">
      <summary>{{ new Date(run.started_at).toLocaleString(locale) }} · {{ $t(`goal.run_${run.status}`) }}</summary>
      <p class="goal-usage">{{ typeof run.reported_tokens === 'number' ? $t('goal.reportedTokens', { n: run.reported_tokens.toLocaleString(locale) }) : $t('goal.tokensUnknown') }}</p>
      <ol v-if="run.turns?.length" class="goal-turns"><li v-for="turn in run.turns" :key="turn.turn"><strong>{{ $t('goal.runTurn', { n: turn.turn }) }}</strong><p>{{ turn.summary }}</p></li></ol>
      <strong v-if="run.result">{{ $t('goal.runResult') }}</strong>
      <p>{{ run.result || $t('goal.runNoResult') }}</p>
    </details>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { GoalRun } from './goal-run-types'
defineProps<{ runs: GoalRun[]; error?: boolean; loading?: boolean }>()
const { locale } = useI18n({ useScope: 'global' })
</script>

<style scoped>
.goal-runs { margin-top: 10px; }
.goal-run { margin-top: 5px; color: var(--text-secondary); }
.goal-run summary { cursor: pointer; }
.goal-run p { max-height: 180px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.goal-usage { font-size: 12px; }
.goal-turns { padding-left: 20px; }
.goal-turns li { margin: 6px 0; }
.goal-error { color: var(--error, #c33); }
</style>
