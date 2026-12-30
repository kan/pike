<script setup lang="ts">
/**
 * 今動いているエージェントのセッションの簡易表示（#625 / #633 / #748）。アカウントの見出し（2 つ以上
 * あるときだけ）の下に、状態ごと（返答待ち・稼働中・アイドル・最近）か、プロジェクトごと（グループ →
 * プロジェクト → セッション）に並べ、行を押すとそのセッションの居る場所へ飛ぶ（`liveSessions.jump`）。
 * 並べ方と折り畳みはストアが持ち、詳細のタブ（`AgentSessionsTab.vue`）と共有する。
 */
import { ChevronDown, ChevronRight, ExternalLink, Folder, Plus } from 'lucide-vue-next'
import { computed, nextTick, useTemplateRef } from 'vue'
import { useI18n } from '../../i18n'
import { LIVE_STATUS_ICONS } from '../../lib/liveSessionIcons'
import {
  liveProgress,
  liveSessionJumpKey,
  liveSessionLabel,
  liveStatusKey,
  panelLiveOrder,
} from '../../lib/liveSessions'
import { basename, stripTrailingSep } from '../../lib/paths'
import { type LiveSessionRow, useLiveSessionsStore } from '../../stores/liveSessions'
import { useProjectStore } from '../../stores/project'
import { useTabStore } from '../../stores/tabs'
import ColorDot from '../ColorDot.vue'
import LiveAccountHeading from '../LiveAccountHeading.vue'
// biome-ignore lint/style/useImportType: template の <LiveLaunchMenu> で使う（biome は template を読まない）
import LiveLaunchMenu from '../LiveLaunchMenu.vue'
import LiveManageButton from '../LiveManageButton.vue'
import LiveProgress from '../LiveProgress.vue'
// biome-ignore lint/style/useImportType: template の <LiveSessionMenu> で使う（biome は template を読まない）
import LiveSessionMenu from '../LiveSessionMenu.vue'
import LiveSessionPrs from '../LiveSessionPrs.vue'
import LiveStateMark from '../LiveStateMark.vue'
import LiveStatusMarks from '../LiveStatusMarks.vue'
import LiveViewToggle from '../LiveViewToggle.vue'
import ProjectIcon from '../ProjectIcon.vue'
import TerminalPeekMark from '../TerminalPeekMark.vue'

const { t } = useI18n()
const store = useLiveSessionsStore()
const menu = useTemplateRef<InstanceType<typeof LiveSessionMenu>>('menu')
const launchMenu = useTemplateRef<InstanceType<typeof LiveLaunchMenu>>('launchMenu')
const projectStore = useProjectStore()
const tabStore = useTabStore()

/** アカウントを畳む・開く（#633。折り畳みはストアが持つ）。 */
function toggleAccount(key: string, event: MouseEvent) {
  store.setAccountCollapsed(key, !store.isAccountCollapsed(key))
  // 畳むと見出しが下へ動く（`panelLiveOrder`）。動かすときに DOM の要素が付け直され、フォーカスが外れるので、
  // 押した見出しへ戻す（キーボードで続けて操作できるように）。
  const button = event.currentTarget as HTMLElement | null
  void nextTick(() => button?.focus())
}
/**
 * アカウントの並び。開いているものを固定の順で並べ、その下に畳んだものをまとめる（`panelLiveOrder`）。
 * 畳んだものはセッションの状態で動かない。
 */
const orderedSections = computed(() => panelLiveOrder(store.sections, store.isAccountCollapsed))

/**
 * 2 段目。どのプロジェクトか（無ければディレクトリ名）・ブランチ・今の状態になってからの時間。プロジェクトの
 * 下に子として並ぶ行（`inFolder`）は、プロジェクトの名前を繰り返さない（「その他」はディレクトリ名を残す）。
 */
function meta(row: LiveSessionRow, inFolder: boolean): string {
  const place = inFolder && row.project ? null : (row.project?.name ?? basename(stripTrailingSep(row.cwd)))
  return [place, row.gitBranch, store.since(row.statusSince)].filter(Boolean).join(' · ')
}

function tooltip(row: LiveSessionRow): string {
  const progress = liveProgress(row)
  const review = store.reviewOf(row)
  return [
    liveSessionLabel(row),
    row.name,
    row.cwd,
    progress && (progress.waiting ? t('liveSessions.waitingFor', { reason: progress.text }) : progress.text),
    review && t(`liveSessions.review.${review}`),
    store.isStale(row) && t('liveSessions.stale'),
    t(liveSessionJumpKey(row)),
  ]
    .filter(Boolean)
    .join('\n')
}
</script>

<template>
  <div class="sessions-panel" data-testid="sessions-panel">
    <div v-if="!projectStore.currentProject" class="empty">{{ t('liveSessions.noProject') }}</div>
    <template v-else>
      <div class="sessions-head">
        <!-- アカウントの見出しを出すときは、名前はそちらが言う（空の枠はボタンを右へ寄せるため残す）。 -->
        <span class="account" :title="store.showHeadings ? undefined : (store.configDir ?? '')">
          <template v-if="!store.showHeadings">{{ store.account ?? store.configDir ?? '' }}</template>
        </span>
        <LiveManageButton />
        <LiveViewToggle />
        <button class="detail-btn" data-testid="sessions-open-tab" @click="tabStore.addAgentSessionsTab()">
          <ExternalLink :size="12" :stroke-width="2" />
          <span>{{ t('liveSessions.details') }}</span>
        </button>
      </div>
      <div v-if="store.sections.length === 0" class="empty">{{ t(store.emptyKey) }}</div>
      <div v-for="section in orderedSections" :key="section.key" class="account-section">
        <!-- アカウントの見出し。押すと中身を開閉する（#633。畳んでも件数と返答待ちの数は見える）。 -->
        <button
          v-if="store.showHeadings"
          class="account-head"
          :title="`${section.title}\n${section.configDir}`"
          :aria-expanded="!store.isAccountCollapsed(section.key)"
          @click="toggleAccount(section.key, $event)"
        >
          <component
            :is="store.isAccountCollapsed(section.key) ? ChevronRight : ChevronDown"
            :size="12"
            :stroke-width="2"
          />
          <LiveAccountHeading class="account-title" :heading="section.heading" />
          <!-- 畳んだら中のセッションの状態の印を並べる（#748）。開いているあいだは返答待ちの数と合計。 -->
          <LiveStatusMarks v-if="store.isAccountCollapsed(section.key)" :sessions="section.sessions" />
          <template v-else>
            <span v-if="section.waiting > 0" class="account-waiting" :title="t('liveSessions.waiting')">
              <component :is="LIVE_STATUS_ICONS.waiting" :size="11" :stroke-width="2" />
              {{ section.waiting }}
            </span>
            <span class="count">{{ section.total }}</span>
          </template>
        </button>
        <template v-if="!store.showHeadings || !store.isAccountCollapsed(section.key)">
          <div v-if="section.total === 0" class="empty" :class="{ compact: store.showHeadings }">
            {{ t(store.emptyKey) }}
          </div>
          <template v-for="entry in store.sectionEntries(section)" :key="entry.key">
            <!-- 状態の見出し（状態ごとの表示）。 -->
            <div v-if="entry.kind === 'status'" class="group-head" :class="entry.status">
              <component :is="LIVE_STATUS_ICONS[entry.status]" :size="13" :stroke-width="2" />
              <span>{{ t(liveStatusKey(entry.status)) }}</span>
              <span class="count">{{ entry.count }}</span>
            </div>
            <!-- プロジェクトのグループ（#203）の見出し（プロジェクトごとの表示）。 -->
            <div v-else-if="entry.kind === 'group'" class="group-head">
              <Folder :size="13" :stroke-width="2" />
              <span class="group-name">{{ entry.name }}</span>
            </div>
            <!-- プロジェクト（「その他」も）。押すと子の行を開閉する。「+」でそこにエージェントを起動する。 -->
            <div
              v-else-if="entry.kind === 'folder'"
              class="folder-head"
              :class="{ here: entry.folder.project?.id === projectStore.currentProject?.id }"
            >
              <button
                class="folder-toggle"
                :aria-expanded="!entry.collapsed"
                :title="entry.folder.project ? entry.folder.project.root : t('liveSessions.otherHint')"
                @click="store.setFolderCollapsed(entry.folder.key, !entry.collapsed)"
              >
                <component :is="entry.collapsed ? ChevronRight : ChevronDown" :size="12" :stroke-width="2" />
                <template v-if="entry.folder.project">
                  <ProjectIcon :icon="entry.folder.project.icon" />
                  <ColorDot :color="entry.folder.project.color" />
                </template>
                <span class="folder-name">{{ entry.folder.project?.name ?? t('liveSessions.other') }}</span>
                <LiveStatusMarks v-if="entry.collapsed" :sessions="entry.folder.sessions" />
                <span v-else class="count">{{ entry.folder.sessions.length }}</span>
              </button>
              <button
                v-if="entry.folder.project"
                class="folder-add"
                :title="t('liveSessions.launchIn', { name: entry.folder.project.name })"
                :aria-label="t('liveSessions.launchIn', { name: entry.folder.project.name })"
                @click="launchMenu?.open($event, entry.folder.project)"
              >
                <Plus :size="12" :stroke-width="2" />
              </button>
            </div>
            <div
              v-else
              class="session-row"
              :class="{ here: entry.row.here, child: entry.inFolder, stale: entry.stale }"
              :title="tooltip(entry.row)"
              @click="store.jump(entry.row)"
              @contextmenu="menu?.open($event, entry.row)"
            >
              <LiveStateMark class="row-state" :row="entry.row" />
              <div class="session-text">
                <div class="session-title">{{ liveSessionLabel(entry.row) }}</div>
                <div class="session-meta">
                  <!-- どのプロジェクトのセッションかを、名前を読まずに見分けられるように（#748）。 -->
                  <template v-if="!entry.inFolder && entry.row.project">
                    <ProjectIcon class="meta-icon" :icon="entry.row.project.icon" />
                    <ColorDot :color="entry.row.project.color" />
                  </template>
                  <span class="meta-text">{{ meta(entry.row, entry.inFolder) }}</span>
                  <LiveSessionPrs class="meta-prs" :row="entry.row" :max="2" />
                </div>
                <LiveProgress :row="entry.row" />
              </div>
              <!--
                このウィンドウのターミナルで動いているもの。押すとそのタブへ移る（行と同じ）。
                ホバーするとターミナルの今の表示をチラ見する（#631）。
              -->
              <TerminalPeekMark
                v-if="entry.row.tabId"
                class="row-mark"
                :peekable="entry.row.peekable"
                :resolve="() => store.tabForSession(entry.row)"
              />
            </div>
          </template>
        </template>
      </div>
      <LiveSessionMenu ref="menu" />
      <LiveLaunchMenu ref="launchMenu" />
    </template>
  </div>
</template>

<style scoped>
/* スクロールはサイドバーの `.panel-content` に任せる（自分で持つと二重になる）。 */
.sessions-panel {
  padding: 4px 0;
}

.empty {
  padding: 12px;
  color: var(--text-secondary);
  font-size: 12px;
  text-align: center;
}

.sessions-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px 6px 12px;
  font-size: 11px;
  color: var(--text-secondary);
}

.account {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-btn {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  font-size: 11px;
  color: var(--text-secondary);
  background: none;
  border: 1px solid var(--border-color);
  border-radius: 4px;
  cursor: pointer;
  flex-shrink: 0;
}

.detail-btn:hover {
  color: var(--text-active);
}

.empty.compact {
  padding: 2px 12px 6px;
  text-align: left;
}

.account-section + .account-section {
  margin-top: 10px;
}

/* アカウントの見出し（#633）。状態の見出しより 1 段上なので、線で区切って強めに出す。 */
/* 押すと開閉する（ボタンの既定の見た目を外して、見出しとして描く）。 */
.account-head {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 4px 12px 4px 8px;
  background: none;
  border: none;
  border-top: 1px solid var(--border-color);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
}

.account-head:hover {
  background: var(--bg-tertiary);
}

/* 中身（アイコンとアカウント）は `LiveAccountHeading.vue`。ここは行の中で伸ばすだけ。 */
.account-title {
  flex: 1;
}

/* 畳んでいても返答待ちが分かるように、状態の見出しと同じ緑で出す。 */
.account-waiting {
  display: flex;
  align-items: center;
  gap: 2px;
  color: var(--success);
}

.account-head .count {
  font-weight: 400;
  color: var(--text-secondary);
}

.group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}

/* 見出し同士の間を空ける（先頭の見出しは、アカウントの見出しかパネルの上端のすぐ下に置く）。 */
.group-head:not(:first-child) {
  margin-top: 6px;
}

.group-name,
.folder-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* プロジェクトの行（#748）。押すと子の行を開閉する。「+」はホバーしたときだけ出す。 */
.folder-head {
  display: flex;
  align-items: center;
}

.folder-head:hover {
  background: var(--bg-tertiary);
}

/* 今見ているプロジェクト。セッションの行と同じく左に印を付ける。 */
.folder-head.here {
  box-shadow: inset 2px 0 0 var(--accent);
}

.folder-toggle {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 1;
  min-width: 0;
  padding: 3px 4px 3px 12px;
  background: none;
  border: none;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
}

.folder-name {
  flex: 1;
}

.folder-toggle .count {
  font-weight: 400;
  color: var(--text-secondary);
}

.folder-add {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-right: 8px;
  padding: 0;
  color: var(--text-secondary);
  background: none;
  border: none;
  border-radius: 3px;
  cursor: pointer;
  visibility: hidden;
}

.folder-head:hover .folder-add,
.folder-add:focus-visible {
  visibility: visible;
}

.folder-add:hover {
  color: var(--text-active);
  background: var(--bg-secondary);
}

/* 返答待ちだけ色を付ける（手を出さないと進まないもの）。入力待ちの知らせ（#265）と同じ緑。 */
.group-head.waiting {
  color: var(--success);
}

.group-head .count {
  margin-left: auto;
  font-weight: 400;
}

.session-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 4px 12px 4px 14px;
  cursor: pointer;
  font-size: 13px;
  color: var(--text-primary);
}

.session-row:hover {
  background: var(--bg-tertiary);
}

/* 今見ているプロジェクトのセッション。行を塗らず、左に印を付けるだけにする。 */
.session-row.here {
  box-shadow: inset 2px 0 0 var(--accent);
}

/* プロジェクトの下に子として並ぶ行（#748）。プロジェクトの名前の位置までずらす。 */
.session-row.child {
  padding-left: 30px;
}

/* 長く動いていないセッション（#748。`isStale`）。閉じ忘れたものを見つけやすく、目立たせない。 */
.session-row.stale {
  opacity: 0.55;
}

/* 状態の印の形と色は `LiveStateMark.vue`（詳細のタブと共有）。 */
.row-state {
  margin-top: 6px;
}

.session-text {
  flex: 1;
  min-width: 0;
}

.session-title,
.meta-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 2 段目の先頭にプロジェクトのアイコンと色（#748）。文字だけを省略する。 */
.session-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.meta-text {
  min-width: 0;
}

.meta-icon {
  font-size: 11px;
}

.session-meta {
  font-size: 11px;
  color: var(--text-secondary);
}

/* PR の番号は右端に寄せる（`claude agents` と同じ位置）。省略するのは左の文字のほう。 */
.meta-prs {
  margin-left: auto;
}

/* 印の形は `TerminalPeekMark.vue`。ここは行の中の位置だけ。 */
.row-mark {
  margin-top: 1px;
}
</style>
