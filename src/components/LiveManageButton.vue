<script setup lang="ts">
/**
 * 裏のセッションを操作する画面（`claude agents`）を新しいターミナルで開くボタン（#809）。セッションの
 * パネルと詳細のタブが同じものを置く。今のプロジェクトのシェルでエージェントが見つかったときだけ出す。
 * **アカウントは選ばない**（ふつうに開いたターミナルで打つのと同じもの）。
 */
import { ListTree } from 'lucide-vue-next'
import { computed, watch } from 'vue'
import { useAppActions } from '../composables/useAppActions'
import { useI18n } from '../i18n'
import { useAgentStore } from '../stores/agents'
import { useProjectStore } from '../stores/project'

withDefaults(defineProps<{ size?: number }>(), { size: 13 })

const { t } = useI18n()
const agentStore = useAgentStore()
const projectStore = useProjectStore()
const { openAgentTab } = useAppActions()

const shell = computed(() => projectStore.currentProject?.shell)
const managers = computed(() => agentStore.managersFor(shell.value))

// 答えはシェルごとに覚えてあるので、開くたびに聞いてよい（`agentStore` の doc）。
watch(
  () => projectStore.currentProject?.id,
  (id) => {
    if (id) void agentStore.prefetch(shell.value, projectStore.activeRoot)
  },
  { immediate: true },
)
</script>

<template>
  <button
    v-for="m in managers"
    :key="m.id"
    class="mode-side-btn"
    :aria-label="t('liveSessions.manage', { command: m.command })"
    :title="t('liveSessions.manage', { command: m.command })"
    :data-testid="`sessions-manage-${m.id}`"
    @click="openAgentTab(m.command, m.command)"
  >
    <ListTree :size="size" :stroke-width="2" />
  </button>
</template>