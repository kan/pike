<script setup lang="ts">
/**
 * プロジェクトの行の「+」から出す、エージェントの起動メニュー（#748）。パネル（`AgentSessionsPanel.vue`）と
 * 詳細のタブ（`AgentSessionsTab.vue`）が同じものを使う。並べるのは、そのプロジェクトのシェルで使える起動行を
 * 平らにしたもの（タブバーの ▾ の上段と同じ一覧。`agentLaunchers` の順）。
 *
 * 選ぶと、そのプロジェクトを見せているウィンドウで新しいターミナルのタブを開いて起動する（`launchIn`。
 * 行き先の決め方はセッションへ飛ぶときと同じ）。作りは右クリックのメニュー（`LiveSessionMenu.vue`）と同じ。
 */
import { computed, ref, useTemplateRef } from 'vue'
import { useAnchoredPopup } from '../composables/useAnchoredPopup'
import { useI18n } from '../i18n'
import { launcherLines } from '../lib/agents'
import { useOverlay } from '../lib/overlay'
import { useAgentStore } from '../stores/agents'
import { useLiveSessionsStore } from '../stores/liveSessions'
import type { ProjectConfig } from '../types/project'

const { t } = useI18n()
const store = useLiveSessionsStore()
const agents = useAgentStore()

const project = ref<ProjectConfig | null>(null)
/** シェルに使えるエージェントを聞いているあいだ（聞き終わるまで「見つからない」と言わない）。 */
const probing = ref(false)
useOverlay(() => project.value !== null)
const { style, placeAt, reset } = useAnchoredPopup(useTemplateRef<HTMLElement>('menuEl'))

const lines = computed(() =>
  project.value ? agents.launchersFor(project.value.shell).flatMap((l) => launcherLines(l)) : [],
)

async function open(e: MouseEvent, target: ProjectConfig) {
  e.preventDefault()
  e.stopPropagation()
  project.value = target
  reset()
  const anchor = (e.currentTarget as HTMLElement | null)?.getBoundingClientRect()
  await placeAt(anchor ? { x: anchor.left, y: anchor.bottom } : { x: e.clientX, y: e.clientY })
  window.addEventListener('mousedown', close, { once: true })
  // まだ聞いていないシェルなら聞く（べき等。答えが来れば `lines` が埋まる）。
  probing.value = true
  await agents.prefetch(target.shell, target.root).catch(() => {})
  if (project.value === target) probing.value = false
}

function close() {
  project.value = null
  probing.value = false
  reset()
}

function run(command: string, label: string) {
  const target = project.value
  close()
  if (target) void store.launchIn(target, command, label)
}

defineExpose({ open, close })
</script>

<template>
  <Teleport to="body">
    <div v-if="project" ref="menuEl" class="panel-ctx-menu popup-surface launch-menu" :style="style" @mousedown.stop>
      <div class="launch-head">{{ t('liveSessions.launchIn', { name: project.name }) }}</div>
      <button v-for="(line, i) in lines" :key="`${i}:${line.command}`" @click="run(line.command, line.label)">
        {{ line.label }}
      </button>
      <div v-if="lines.length === 0" class="launch-empty">
        {{ probing ? t('common.loading') : t('liveSessions.noLaunchers') }}
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.launch-menu {
  min-width: 200px;
}

.launch-head,
.launch-empty {
  padding: 4px 12px;
  font-size: 11px;
  color: var(--text-secondary);
}
</style>
