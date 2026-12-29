<script setup lang="ts">
/**
 * 今動いているエージェントのセッションの詳細（#625 / #633 / #748）。簡易表示はサイドバーのパネル
 * （`AgentSessionsPanel.vue`）で、こちらはアカウントの見出し（2 つ以上あるときだけ）と、状態ごとか
 * プロジェクトごとの見出しの下に 1 セッション 1 行で、パネルの幅に収まらない欄（ディレクトリ・起動した時刻・pid・版）まで並べる。一覧・並べ方・折り畳みはパネルと同じストア
 * （`stores/liveSessions.ts`）で、このタブが見えているあいだはストアが自分で短い間隔に切り替える。
 */
import { ArrowRight, ChevronDown, ChevronRight, Folder, Plus, RefreshCw } from 'lucide-vue-next'
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from '../../i18n'
import { LIVE_STATUS_ICONS } from '../../lib/liveSessionIcons'
import {
  groupLiveSessions,
  LIVE_TAB_ACCOUNT_KEY,
  liveSessionJumpKey,
  liveStatusKey,
  selectedSections,
} from '../../lib/liveSessions'
import { basename, stripTrailingSep } from '../../lib/paths'
import { loadJson, saveJson } from '../../lib/storage'
import { type LiveSessionRow, useLiveSessionsStore } from '../../stores/liveSessions'
import { useProjectStore } from '../../stores/project'
import { useTabStore } from '../../stores/tabs'
import ColorDot from '../ColorDot.vue'
import HelpButton from '../HelpButton.vue'
import LiveAccountHeading from '../LiveAccountHeading.vue'
// biome-ignore lint/style/useImportType: template の <LiveLaunchMenu> で使う（biome は template を読まない）
import LiveLaunchMenu from '../LiveLaunchMenu.vue'
import LiveManageButton from '../LiveManageButton.vue'
// biome-ignore lint/style/useImportType: template の <LiveSessionMenu> で使う（biome は template を読まない）
import LiveSessionMenu from '../LiveSessionMenu.vue'
import LiveStateMark from '../LiveStateMark.vue'
import LiveStatusMarks from '../LiveStatusMarks.vue'
import LiveViewToggle from '../LiveViewToggle.vue'
import ProjectIcon from '../ProjectIcon.vue'
import TerminalPeekMark from '../TerminalPeekMark.vue'

const props = defineProps<{ tabId: string }>()

const { t } = useI18n()
const store = useLiveSessionsStore()
const menu = useTemplateRef<InstanceType<typeof LiveSessionMenu>>('menu')
const launchMenu = useTemplateRef<InstanceType<typeof LiveLaunchMenu>>('launchMenu')
const projectStore = useProjectStore()
const tabStore = useTabStore()

// 右クリックのメニューは body へ出しているので、タブが隠れたら自分で閉じる（`tabs.md` の
// 「body へ Teleport したものは、隠れたときに自分で畳む」。残るとブラウザのタブも隠れたままになる）。
// チラ見（`TerminalPeekMark`）はここで閉じなくてよい（印が隠れたことを、取り直しのたびに部品が自分で見る）。
watch(
  () => tabStore.isTabVisible(props.tabId),
  (visible) => {
    if (!visible) {
      menu.value?.close()
      launchMenu.value?.close()
    }
  },
)

/**
 * 選んでいるアカウント（`liveListKey`。null は「すべて」。#633）。localStorage に置き、次に開いたときも
 * 引き継ぐ（マシンの中だけ）。**一覧から消えたアカウントを選んでいたら「すべて」を出す**が、保存した値は
 * 消さない（そのアカウントでまたセッションが動き出せば戻る）。
 */
const selected = ref<string | null>(loadSelected())
function loadSelected(): string | null {
  const v = loadJson<unknown>(LIVE_TAB_ACCOUNT_KEY, null)
  return typeof v === 'string' ? v : null
}
function selectAccount(key: string | null) {
  selected.value = key
  saveJson(LIVE_TAB_ACCOUNT_KEY, key)
}
/** 出すアカウント。一覧が 1 つなら切り替えを出さないので、全部（＝その 1 つ）。 */
const shownSections = computed(() =>
  store.showHeadings ? selectedSections(store.sections, selected.value) : store.sections,
)
/** 切り替えで選ばれて見えているもの（選んでいたアカウントが消えていれば「すべて」）。 */
const shownKey = computed(() => (store.sections.some((s) => s.key === selected.value) ? selected.value : null))

/**
 * 見出しの横の要約（「返答待ち 1 · 稼働中 2」）。空のグループは言わない。**数えるのは出しているアカウント**
 * （切り替えで 1 つを選んでいれば、そのアカウントだけ）。
 */
const summary = computed(() =>
  groupLiveSessions(shownSections.value.flatMap((s) => s.sessions))
    .map((g) => `${t(liveStatusKey(g.status))} ${g.sessions.length}`)
    .join(' · '),
)

/** 1 列目の名前。Claude Code が付けた名前、無ければディレクトリ名。 */
function handle(row: LiveSessionRow): string {
  return row.name ?? basename(stripTrailingSep(row.cwd))
}

/** 1 列目の 2 段目。pid（Codex は持たない）と版。 */
function subline(row: LiveSessionRow): string {
  return [row.pid !== null && `pid ${row.pid}`, row.version && `v${row.version}`].filter(Boolean).join(' · ')
}

/**
 * 最後に取り直した時刻。**相対時刻（「たった今」）にしない**: 描き直すのは取り直したときだけ
 * なので、ウィンドウが後ろにあってポーリングが止まっていると、古い一覧でも「たった今」のまま残る。
 */
function updatedLabel(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/** 起動した時刻。日付が今日なら時刻だけ。 */
function startedLabel(ms: number | null): string | null {
  if (!ms) return null
  const d = new Date(ms)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
</script>

<template>
  <div class="agent-sessions">
    <header class="head">
      <h1>{{ t('sidebar.sessions') }}</h1>
      <span v-if="summary" class="summary">{{ summary }}</span>
      <div class="head-actions">
        <span v-if="store.checkedAt" class="updated">
          {{ t('liveSessions.updated', { when: updatedLabel(store.checkedAt) }) }}
        </span>
        <LiveManageButton :size="14" />
        <LiveViewToggle :size="14" />
        <button class="icon-btn" :disabled="store.loading" :title="t('common.refresh')" @click="store.refresh()">
          <RefreshCw :size="14" :stroke-width="2" :class="{ spin: store.loading }" />
        </button>
        <HelpButton page="terminal-and-agents.md#エージェントのセッション一覧" :size="15" />
      </div>
    </header>

    <p v-if="!projectStore.currentProject" class="empty">{{ t('liveSessions.noProject') }}</p>
    <template v-else>
      <p v-if="!store.showHeadings && (store.account || store.configDir)" class="account selectable">
        <span v-if="store.account">{{ store.account }}</span>
        <span v-if="store.configDir" class="mono">{{ store.configDir }}</span>
      </p>

      <!-- アカウントの切り替え（#633。2 つ以上あるときだけ）。「すべて」は見出し付きで全部を並べる。 -->
      <div v-if="store.showHeadings" class="account-switch">
        <button
          :aria-pressed="shownKey === null"
          :class="{ active: shownKey === null }"
          @click="selectAccount(null)"
        >
          {{ t('liveSessions.allAccounts') }}
        </button>
        <button
          v-for="section in store.sections"
          :key="section.key"
          :aria-pressed="shownKey === section.key"
          :class="{ active: shownKey === section.key }"
          :title="`${section.title}\n${section.configDir}`"
          @click="selectAccount(section.key)"
        >
          <LiveAccountHeading class="switch-title" :heading="section.heading" />
          <span v-if="section.waiting > 0" class="switch-waiting">
            <component :is="LIVE_STATUS_ICONS.waiting" :size="12" :stroke-width="2" />{{ section.waiting }}
          </span>
          <span class="switch-count">{{ section.total }}</span>
        </button>
      </div>

      <p v-if="store.sections.length === 0" class="empty">{{ t(store.emptyKey) }}</p>

      <div v-for="section in shownSections" :key="section.key" class="account-section">
        <!-- アカウントの見出し（2 つ以上あるときだけ。#633）。設定ディレクトリも添える。 -->
        <div v-if="store.showHeadings" class="account-head selectable" :title="section.title">
          <LiveAccountHeading class="account-title" :heading="section.heading" :size="14" />
          <span class="mono">{{ section.configDir }}</span>
        </div>
        <p v-if="section.total === 0" class="empty" :class="{ compact: store.showHeadings }">
          {{ t(store.emptyKey) }}
        </p>
        <template v-for="entry in store.sectionEntries(section)" :key="entry.key">
          <!-- 状態の見出し（状態ごとの表示）。 -->
          <h2 v-if="entry.kind === 'status'" class="group-head" :class="entry.status">
            <component :is="LIVE_STATUS_ICONS[entry.status]" :size="14" :stroke-width="2" />
            <span>{{ t(liveStatusKey(entry.status)) }}</span>
            <span class="count">{{ entry.count }}</span>
          </h2>
          <!-- プロジェクトのグループ（#203）の見出し（プロジェクトごとの表示。#748）。 -->
          <h2 v-else-if="entry.kind === 'group'" class="group-head">
            <Folder :size="14" :stroke-width="2" />
            <span>{{ entry.name }}</span>
          </h2>
          <!-- プロジェクト（「その他」も）。パネルと同じく畳め、「+」でそこにエージェントを起動する。 -->
          <div
            v-else-if="entry.kind === 'folder'"
            class="folder-head"
            :class="{ here: entry.folder.project?.id === projectStore.currentProject?.id }"
          >
            <button
              class="folder-toggle"
              :aria-expanded="!entry.collapsed"
              @click="store.setFolderCollapsed(entry.folder.key, !entry.collapsed)"
            >
              <component :is="entry.collapsed ? ChevronRight : ChevronDown" :size="14" :stroke-width="2" />
              <template v-if="entry.folder.project">
                <ProjectIcon :icon="entry.folder.project.icon" />
                <ColorDot :color="entry.folder.project.color" />
              </template>
              <span class="folder-name">{{ entry.folder.project?.name ?? t('liveSessions.other') }}</span>
              <LiveStatusMarks v-if="entry.collapsed" :sessions="entry.folder.sessions" />
              <span v-else class="count">{{ entry.folder.sessions.length }}</span>
            </button>
            <span class="folder-root mono selectable">
              {{ entry.folder.project?.root ?? t('liveSessions.otherHint') }}
            </span>
            <button
              v-if="entry.folder.project"
              class="icon-btn"
              :title="t('liveSessions.launchIn', { name: entry.folder.project.name })"
              :aria-label="t('liveSessions.launchIn', { name: entry.folder.project.name })"
              @click="launchMenu?.open($event, entry.folder.project)"
            >
              <Plus :size="14" :stroke-width="2" />
            </button>
          </div>
          <div
            v-else
            class="row"
            :class="{ here: entry.row.here, child: entry.inFolder, stale: entry.stale }"
            :title="entry.stale ? t('liveSessions.stale') : undefined"
            @contextmenu="menu?.open($event, entry.row)"
          >
            <div class="col-handle">
              <LiveStateMark class="row-state" :status="entry.row.status" :stale="entry.stale" />
              <div class="handle-text selectable">
                <div class="handle mono" :title="entry.row.sessionId">{{ handle(entry.row) }}</div>
                <div class="sub mono">{{ subline(entry.row) }}</div>
              </div>
            </div>
            <div class="col-main selectable">
              <!-- 題が無いセッションは、1 列目の名前と同じものを繰り返さない。 -->
              <div v-if="entry.row.title || entry.row.tabId" class="title">
                <!-- ホバーでターミナルの今の表示をチラ見する（#631。パネルと同じ印）。 -->
                <!-- 押すとそのタブへ移る（パネルと違って行そのものは押せないので、印に付ける）。 -->
                <TerminalPeekMark
                  v-if="entry.row.tabId"
                  class="tab-mark"
                  :title="t(liveSessionJumpKey(entry.row))"
                  :peekable="entry.row.peekable"
                  :resolve="() => store.tabForSession(entry.row)"
                  @click="store.jump(entry.row)"
                />
                <span v-if="entry.row.title">{{ entry.row.title }}</span>
              </div>
              <div v-if="entry.row.waitingFor" class="sub wait">
                {{ t('liveSessions.waitingFor', { reason: entry.row.waitingFor }) }}
              </div>
              <div class="sub mono">{{ entry.row.cwd }}</div>
            </div>
            <div class="col-place selectable">
              <!-- プロジェクトのアイコンと色（#748）。名前を読まずに見分けられるように。 -->
              <div class="place" :class="{ muted: !entry.row.project }">
                <template v-if="entry.row.project">
                  <ProjectIcon :icon="entry.row.project.icon" />
                  <ColorDot :color="entry.row.project.color" />
                </template>
                <span>{{ entry.row.project?.name ?? t('liveSessions.unregistered') }}</span>
              </div>
              <div v-if="entry.row.gitBranch" class="sub branch">{{ entry.row.gitBranch }}</div>
            </div>
            <div class="col-time">
              <div>{{ store.since(entry.row.statusSince) ?? '—' }}</div>
              <div v-if="startedLabel(entry.row.startedAt)" class="sub">
                {{ t('liveSessions.startedAt', { when: startedLabel(entry.row.startedAt) ?? '' }) }}
              </div>
            </div>
            <div class="col-jump">
              <button class="jump" :title="t(liveSessionJumpKey(entry.row))" @click="store.jump(entry.row)">
                <span>{{ t('liveSessions.jump') }}</span>
                <ArrowRight :size="13" :stroke-width="2" />
              </button>
            </div>
          </div>
        </template>
      </div>
      <LiveSessionMenu ref="menu" />
      <LiveLaunchMenu ref="launchMenu" />
    </template>
  </div>
</template>

<style scoped>
.agent-sessions {
  height: 100%;
  overflow-y: auto;
  padding: 18px 24px 28px;
  background: var(--bg-primary);
  color: var(--text-primary);
}

/* 見出しの行。題・要約・右寄せの更新時刻と操作。 */
.head {
  display: flex;
  align-items: baseline;
  gap: 12px;
  flex-wrap: wrap;
  max-width: 1100px;
  margin-bottom: 4px;
}

.head h1 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
  color: var(--text-active);
}

.summary {
  font-size: 13px;
  color: var(--text-secondary);
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  align-self: center;
}

.updated {
  font-size: 12px;
  color: var(--text-secondary);
}

.icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  color: var(--text-secondary);
  background: none;
  border: none;
  border-radius: 4px;
  cursor: pointer;
}

.icon-btn:hover:not(:disabled) {
  color: var(--text-active);
  background: var(--bg-tertiary);
}

.icon-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.account {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  margin: 0 0 18px;
  font-size: 12px;
  color: var(--text-secondary);
}

.mono {
  font-family: var(--font-mono, monospace);
}

/* アカウントの切り替え（#633）。選んでいるものだけ地を塗る。 */
.account-switch {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-width: 1100px;
  margin: 8px 0 20px;
}

.account-switch button {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 360px;
  padding: 3px 10px;
  font-size: 12px;
  color: var(--text-secondary);
  background: none;
  border: 1px solid var(--border-color);
  border-radius: 12px;
  cursor: pointer;
}

.account-switch button:hover {
  color: var(--text-active);
}

.account-switch button.active {
  color: var(--on-accent);
  background: var(--accent);
  border-color: var(--accent);
}

/* 中身（アイコンとアカウント）は `LiveAccountHeading.vue`。省略はあちらの `who` が持つ。 */
.switch-title {
  min-width: 0;
}

/* 返答待ちは状態の見出しと同じ緑。選んでいるものの上では読める色に振り替える。 */
.switch-waiting {
  display: flex;
  align-items: center;
  gap: 2px;
  color: var(--success);
}

.account-switch button.active .switch-waiting,
.account-switch button.active .switch-count {
  color: var(--on-accent-muted);
}

/* アカウントの見出し（#633）。状態の見出しより 1 段上。 */
.account-section {
  max-width: 1100px;
}

.account-section + .account-section {
  margin-top: 30px;
}

.account-head {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin: 0 0 12px;
  font-size: 12px;
  color: var(--text-secondary);
}

.account-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-active);
}

.empty.compact {
  margin: 0;
}

/* 状態の見出し。パネルと同じアイコン。下の線で行の並びと区切る。 */
.group-head {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  padding: 0 4px 7px;
  border-bottom: 1px solid var(--border-color);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-secondary);
}

/* 返答待ちだけ色を付ける（パネルと同じ）。 */
.group-head.waiting {
  color: var(--success);
}

.group-head .count {
  font-weight: 400;
}

/* 見出し同士の間を空ける（アカウントの見出しのすぐ下の見出しは詰める）。 */
.group-head:not(:first-child, .account-head + .group-head, .empty + .group-head) {
  margin-top: 22px;
}

/* プロジェクトの行（#748）。押すと子の行を開閉する。root と「+」を右に並べる。 */
.folder-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 4px 4px;
  border-bottom: 1px solid var(--border-color);
}

.folder-head.here {
  box-shadow: inset 2px 0 0 var(--accent);
}

.folder-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 0;
  background: none;
  border: none;
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-active);
  cursor: pointer;
}

.folder-toggle .count {
  font-weight: 400;
  color: var(--text-secondary);
}

.folder-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.folder-root {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  color: var(--text-secondary);
}

/* 1 セッション 1 行。名前・題と場所・プロジェクト・時間・移動の 5 列。 */
.row {
  display: grid;
  grid-template-columns: minmax(150px, 1.1fr) minmax(0, 3fr) minmax(120px, 1.3fr) 7.5em auto;
  gap: 4px 20px;
  align-items: start;
  padding: 10px 4px;
  border-bottom: 1px solid var(--border-color);
  font-size: 13px;
}

.row:hover {
  background: var(--tab-hover-bg, var(--bg-secondary));
}

/* 今見ているプロジェクトのセッション。パネルと同じく左に印を付ける。 */
.row.here {
  box-shadow: inset 2px 0 0 var(--accent);
}

.col-handle {
  display: flex;
  gap: 8px;
  min-width: 0;
}

/* プロジェクトの下に子として並ぶ行（#748）。 */
.row.child {
  padding-left: 24px;
}

/* 長く動いていないセッション（#748。パネルと同じ）。 */
.row.stale {
  opacity: 0.55;
}

/* 状態の印の形と色は `LiveStateMark.vue`（パネルと共有）。 */
.row-state {
  margin-top: 6px;
  margin-left: 4px;
}

.place {
  display: flex;
  align-items: center;
  gap: 5px;
}

.handle-text,
.col-main,
.col-place {
  min-width: 0;
}

.handle {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-active);
}

.title {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-active);
  overflow-wrap: anywhere;
}

/* 印の形は `TerminalPeekMark.vue`。押すとタブへ移る（行の「移動」と同じ）。 */
.tab-mark {
  cursor: pointer;
}

.sub {
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.sub.wait {
  color: var(--success);
}

.sub.branch {
  color: var(--accent);
}

.muted {
  color: var(--text-secondary);
}

.col-time {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.jump {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  font-size: 12px;
  color: var(--text-primary);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: 4px;
  cursor: pointer;
  white-space: nowrap;
}

.jump:hover {
  color: var(--text-active);
  border-color: var(--accent);
}

.empty {
  margin: 12px 0 0;
  font-size: 12px;
  color: var(--text-secondary);
}
</style>
