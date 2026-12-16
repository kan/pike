<script setup lang="ts">
/**
 * セッションの一覧の表示の切り替え（#748）。並べ方（状態ごと／プロジェクトごと）と、長く動いていないアイドルの
 * セッションを隠すか。値はストアが持ち、パネルと詳細のタブで共有する（片方で切り替えると、もう片方も変わる）。
 */
import { Activity, EyeOff, FolderTree } from 'lucide-vue-next'
import { computed } from 'vue'
import { useI18n } from '../i18n'
import type { LiveViewMode } from '../lib/liveSessions'
import { useLiveSessionsStore } from '../stores/liveSessions'
import { useSettingsStore } from '../stores/settings'

withDefaults(defineProps<{ size?: number }>(), { size: 13 })

const { t } = useI18n()
const store = useLiveSessionsStore()
const settings = useSettingsStore()

const MODES: { mode: LiveViewMode; icon: typeof Activity; key: string }[] = [
  { mode: 'status', icon: Activity, key: 'liveSessions.viewStatus' },
  { mode: 'project', icon: FolderTree, key: 'liveSessions.viewProject' },
]

const hiding = computed(() => store.hideStaleIdle && store.hiddenStaleCount > 0)
const hideTitle = computed(() =>
  hiding.value
    ? t('liveSessions.hideStaleCount', { count: String(store.hiddenStaleCount) })
    : t('liveSessions.hideStale'),
)
</script>

<template>
  <span class="live-view-controls">
    <!-- 薄く出す設定を止めているあいだは、隠すものが無いのでボタンも出さない。 -->
    <button
      v-if="settings.liveSessionsDimStale"
      class="hide-btn"
      :class="{ active: store.hideStaleIdle }"
      :aria-pressed="store.hideStaleIdle"
      :aria-label="t('liveSessions.hideStale')"
      :title="hideTitle"
      data-testid="sessions-hide-stale"
      @click="store.setHideStaleIdle(!store.hideStaleIdle)"
    >
      <EyeOff :size="size" :stroke-width="2" />
      <span v-if="hiding" class="hidden-count">{{ store.hiddenStaleCount }}</span>
    </button>
    <span class="mode-toggle" role="group">
      <button
        v-for="m in MODES"
        :key="m.mode"
        class="mode-btn"
        :class="{ active: store.viewMode === m.mode }"
        :aria-pressed="store.viewMode === m.mode"
        :aria-label="t(m.key)"
        :title="t(m.key)"
        :data-testid="`sessions-view-${m.mode}`"
        @click="store.setViewMode(m.mode)"
      >
        <component :is="m.icon" :size="size" :stroke-width="2" />
      </button>
    </span>
  </span>
</template>

<style scoped>
.live-view-controls {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

/* 見た目は `theme.css` の `.mode-toggle` / `.mode-btn`（設定画面の 2 択と同じ）。アイコンだけなので余白を詰める。 */
.mode-btn {
  padding: 1px 6px;
}

/* 隠す切り替えは 1 つのボタン。押しているあいだは、2 択の選んでいる側と同じ塗りにする。 */
.hide-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 5px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
}

.hide-btn:not(.active):hover {
  background: var(--tab-hover-bg);
  color: var(--text-primary);
}

.hide-btn.active {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}

.hidden-count {
  font-variant-numeric: tabular-nums;
}
</style>
