<script setup lang="ts">
import { useI18n } from '../i18n'
import { absoluteDate } from '../lib/paths'

/**
 * 一覧の取得に失敗したときに、一覧の上へ出す帯（issue パネルと CI パネルが共有）。前に取れた
 * 一覧を残して出しているときは、いつのものかを添える（#795）。
 */
defineProps<{
  error: string
  /** 出している一覧を取った時刻（epoch ms）。残している一覧が無ければ null。 */
  shownSince: number | null
}>()

const { t } = useI18n()
</script>

<template>
  <div class="list-error">
    <div class="panel-error-strip selectable">{{ error }}</div>
    <!-- 帯に混ぜない: 帯は長いエラーを高さで切るので、後ろに続けると見えなくなる。 -->
    <div v-if="shownSince !== null" class="stale-note">
      {{ t('common.staleList', { time: absoluteDate(new Date(shownSince).toISOString()) }) }}
    </div>
  </div>
</template>

<style scoped>
.stale-note {
  margin: 0 8px 6px;
  color: var(--text-secondary);
  font-size: 11px;
}
</style>
