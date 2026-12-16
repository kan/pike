<script setup lang="ts">
/**
 * 畳んだまとまり（アカウント・プロジェクト）に並べる、中のセッションの状態の印（#748）。返答待ちが先頭に来る
 * ように並べ、8 個を超えたぶんは `+N` にする（`liveStatusMarks`）。畳んでも、どこに返答待ちがあるかが分かる。
 */
import { computed } from 'vue'
import { liveRowKey, liveStatusMarks } from '../lib/liveSessions'
import { type LiveSessionRow, useLiveSessionsStore } from '../stores/liveSessions'
import LiveStateMark from './LiveStateMark.vue'

const props = defineProps<{ sessions: readonly LiveSessionRow[] }>()
const store = useLiveSessionsStore()
const shown = computed(() => liveStatusMarks(props.sessions))
</script>

<template>
  <span class="live-marks">
    <LiveStateMark v-for="row in shown.marks" :key="liveRowKey(row)" :status="row.status" :stale="store.isStale(row)" />
    <span v-if="shown.more > 0" class="more">+{{ shown.more }}</span>
  </span>
</template>

<style scoped>
.live-marks {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.more {
  font-size: 10px;
  font-weight: 400;
  color: var(--text-secondary);
}
</style>
