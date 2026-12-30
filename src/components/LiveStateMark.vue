<script setup lang="ts">
/**
 * セッション 1 つの状態の印（#625 / #748 / #814）。ふつうは `theme.css` の `.live-state-dot`（色は状態ごと）で、
 * アイドルのセッションのうち、**PR が利用者を待っているものは PR の形**（`sessionReview`。CI の失敗と変更要求は赤、
 * レビュー待ちは黄）、**長く動いていないものは雪の結晶**にする（`isStaleLiveSession`。Herdr の作法）。
 * パネルの行・詳細のタブの行・畳んだまとまりの印の列が共有する。位置は置いた側が決める。
 */
import { GitPullRequest, Snowflake } from 'lucide-vue-next'
import { computed } from 'vue'
import { type LiveSessionRow, useLiveSessionsStore } from '../stores/liveSessions'

const props = defineProps<{ row: LiveSessionRow }>()
const store = useLiveSessionsStore()
const status = computed(() => props.row.status)
const review = computed(() => store.reviewOf(props.row))
const stale = computed(() => store.isStale(props.row))
</script>

<template>
  <GitPullRequest v-if="review" class="live-state-icon" :class="`pr-${review}`" :size="9" :stroke-width="3" />
  <Snowflake v-else-if="stale && status === 'idle'" class="live-state-icon" :size="9" :stroke-width="2.5" />
  <span v-else class="live-state-dot" :class="status" />
</template>

<style scoped>
/* 点（7px）と同じ場所に収まるよう、少しだけ大きい枠で描く。色はアイドルの点と同じ淡色。 */
.live-state-icon {
  flex-shrink: 0;
  color: var(--text-secondary);
}

.live-state-icon.pr-failing,
.live-state-icon.pr-changes {
  color: var(--danger);
}

.live-state-icon.pr-review {
  color: var(--alert-warning);
}
</style>
