<script setup lang="ts">
/**
 * セッションが待っているものか、途中経過（#814。`liveProgress`）。どちらも無ければ何も出さない。
 * サイドバーのパネルは 1 行に省略し（全文は行のツールチップ）、詳細のタブ（`full`）は見出しを添えて折り返す。
 */
import { computed } from 'vue'
import { useI18n } from '../i18n'
import { liveProgress } from '../lib/liveSessions'
import type { LiveSession } from '../types/liveSession'

const props = defineProps<{ row: LiveSession; full?: boolean }>()
const { t } = useI18n()
const progress = computed(() => liveProgress(props.row))
</script>

<template>
  <div v-if="progress" class="live-progress" :class="{ waiting: progress.waiting, full }">
    {{ full && progress.waiting ? t('liveSessions.waitingFor', { reason: progress.text }) : progress.text }}
  </div>
</template>

<style scoped>
.live-progress {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--text-secondary);
}

.live-progress.full {
  margin-top: 2px;
  white-space: normal;
  overflow-wrap: anywhere;
  font-size: 11.5px;
}

/* 返答待ちは状態の見出しと同じ緑。 */
.live-progress.waiting {
  color: var(--success);
}
</style>
