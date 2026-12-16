<script setup lang="ts">
/**
 * セッション 1 つの状態の印（#625 / #748）。ふつうは `theme.css` の `.live-state-dot`（色は状態ごと）で、
 * **長く動いていないアイドルのセッションだけ雪の結晶にする**（`isStaleLiveSession`。Herdr の作法）。
 * パネルの行・詳細のタブの行・畳んだまとまりの印の列が共有する。位置は置いた側が決める。
 */
import { Snowflake } from 'lucide-vue-next'
import type { LiveStatus } from '../types/liveSession'

defineProps<{ status: LiveStatus; stale?: boolean }>()
</script>

<template>
  <Snowflake v-if="stale && status === 'idle'" class="live-state-snow" :size="9" :stroke-width="2.5" />
  <span v-else class="live-state-dot" :class="status" />
</template>

<style scoped>
/* 点（7px）と同じ場所に収まるよう、少しだけ大きい枠で描く。色はアイドルの点と同じ淡色。 */
.live-state-snow {
  flex-shrink: 0;
  color: var(--text-secondary);
}
</style>
