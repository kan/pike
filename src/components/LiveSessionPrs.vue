<script setup lang="ts">
/**
 * セッションが作った PR の番号（#814）。サイドバーのパネルと詳細のタブが共有する。押すと PR のページを
 * ブラウザのタブで開く（issue パネルの行と同じ）。色の意味は `claude agents` に合わせる（`prTone`）。
 * `max` を超えたぶんは、手当ての要るものを残して `+N` にする。
 */
import { computed } from 'vue'
import { useI18n } from '../i18n'
import { type PrTone, prAttention, prNumber, prTone } from '../lib/liveSessions'
import { type LiveSessionRow, useLiveSessionsStore } from '../stores/liveSessions'
import { useTabStore } from '../stores/tabs'

const props = defineProps<{ row: LiveSessionRow; max: number }>()

const { t } = useI18n()
const store = useLiveSessionsStore()
const tabStore = useTabStore()

const TONE_ORDER: readonly PrTone[] = ['attention', 'ok', 'muted', 'merged']

const prs = computed(() =>
  (props.row.job?.prs ?? [])
    .map((url) => {
      const status = store.prStatus(props.row, url)
      const attention = prAttention(status)
      const state = status && (status.state === 'open' && status.draft ? 'draft' : status.state)
      return {
        url,
        label: `#${prNumber(url)}`,
        tone: prTone(status),
        title: [
          url,
          state && t(`liveSessions.pr.${state}`),
          attention
            ? t(`liveSessions.review.${attention}`)
            : status?.state === 'open' && status.checks === 'pending' && t('issues.checksPending'),
        ]
          .filter(Boolean)
          .join('\n'),
      }
    })
    .sort((a, b) => TONE_ORDER.indexOf(a.tone) - TONE_ORDER.indexOf(b.tone)),
)
const more = computed(() => prs.value.slice(props.max))
</script>

<template>
  <span v-if="prs.length > 0" class="live-prs">
    <button
      v-for="pr in prs.slice(0, max)"
      :key="pr.url"
      class="link-btn pr"
      :class="pr.tone"
      :title="pr.title"
      data-testid="session-pr"
      @click.stop="tabStore.addBrowserTab(pr.url)"
    >
      {{ pr.label }}
    </button>
    <span v-if="more.length > 0" class="more" :title="more.map((pr) => pr.url).join('\n')">+{{ more.length }}</span>
  </span>
</template>

<style scoped>
.live-prs {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  font-size: 11px;
}

.pr {
  font-size: inherit;
  color: var(--text-secondary);
}

.pr.attention {
  color: var(--alert-warning);
}

.pr.ok {
  color: var(--success);
}

.pr.merged {
  color: var(--alert-important);
}

.more {
  color: var(--text-secondary);
}
</style>
