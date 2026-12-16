<script setup lang="ts">
/**
 * 「今どのプロジェクトを見ているか」の表示と、保持しているプロジェクトへの切替（#298）。
 *
 * **置き場所はサイドバーのパネルの開閉で変わる。** 開いていればサイドバーの最上部
 * （アイコン列とパネルにまたがる帯）、閉じていればタブバーの左。どちらも `SideBar.vue` /
 * `TabPane.vue` が `v-if` で出し分けるだけで、この部品は自分がどちらに居るかを知らない。
 * 畳んだサイドバーは 48px しかなく名前が読めないので、そこには置かない。
 *
 * #264 のチップ列（タブバー左に保持中のぶんを横並び）の置き換え。あれは保持している数だけ
 * 横幅を取ってタブを圧迫していたので、常に 1 つのボタンに畳んでプルダウンへ移した。
 */
import { ArrowRightFromLine, ChevronDown, FolderOpen, ListX, Pin, Terminal, X } from 'lucide-vue-next'
import { computed, nextTick, onUnmounted, ref, useTemplateRef } from 'vue'
import { useDragAndDrop } from '../../composables/useDragAndDrop'
import { openMoveProjectMenu } from '../../composables/useMoveProjectMenu'
import { useProjectAccent } from '../../composables/useProjectAccent'
import type { TerminalPeekHandle } from '../../composables/useTerminalPeek'
import { useI18n } from '../../i18n'
import { useOverlay } from '../../lib/overlay'
import { fuzzyMatch, relativeTime } from '../../lib/paths'
import { sideOf } from '../../lib/reorder'
import { actionChord } from '../../lib/shortcuts'
import { useProjectStore } from '../../stores/project'
import { useTabStore } from '../../stores/tabs'
import ColorDot from '../ColorDot.vue'
import ProjectIcon from '../ProjectIcon.vue'
import TerminalPeekPopup from '../TerminalPeekPopup.vue'

const { t } = useI18n()
const projectStore = useProjectStore()
const tabStore = useTabStore()
const accent = useProjectAccent()

const open = ref(false)

/**
 * 入力待ちのエージェントを抱えた、**保持中の**プロジェクト（#265）。今見ているものを
 * 数えないのは、そのぶんはタブの印が言っていて、ここに出しても行き先が今いる場所に
 * なるため。「保持中（＝今は見せていない）」の定義はストアの `parkedProjectIds` が持つ。
 *
 * 出典は `tabStore.awaitingProjectIds`（タブの印の集約）なので、答えれば勝手に下りる
 * （数えるのは「答えるまで」。理由はあちらの doc）。ここで消す処理は持たない。
 */
const awaitingIds = computed(
  () => new Set(projectStore.parkedProjectIds.filter((id) => tabStore.awaitingProjectIds.has(id))),
)

// 行き先の一覧はストアの `heldProjects` をそのまま出す（並びも、一時プロジェクトを
// 入れない理由も、あちらの `heldIds` の doc が正本）。以前ここにあった「現在地を末尾に
// 足す」フォールバックは、タブを 1 つも持たないプロジェクトも保持に載るようになった
// ぶん要らなくなった（#301）。

/**
 * バーの下地。**プロジェクトカラーを設定していればそれを敷く**（サイドバーのアイコン列と
 * 同じ色なので、展開しているあいだ 2 つで 1 つの帯に見える）。未設定なら `--tab-hover-bg`:
 * サイドバー（`--bg-secondary`）ともタブバー（`--bg-tertiary`）とも違う 1 段だけ持ち上げた
 * 面で、どちらに置いても周囲から浮く（既定値は CSS 側）。
 *
 * ホバーは `--popup-lift-color`（ダークは白 / ライトは黒）を少し混ぜる。色を上書きせず
 * 混ぜるだけなので、プリセットの黄色から紫までどの下地でも同じ向きに変化する。
 */
const barStyle = computed(() =>
  accent.bg.value ? { '--project-bar-bg': accent.bg.value, '--project-bar-fg': accent.fg.value } : {},
)

/**
 * 行に出す「最後に離れた時刻」（#754。「3 時間前」）。今見ている行と、記録の無い行には出さない。
 *
 * **開いたときに 1 回だけ読む**（`open` を依存にする）。時刻は localStorage にあって反応しないうえ、
 * 「今」に対する相対なので、開いているあいだ数え直す必要も無い。並べ替えには使わない（#741 で
 * 自動の並べ替えは入れないと決めた）。
 */
const leftLabels = computed(() => {
  const labels = new Map<string, string>()
  if (!open.value) return labels
  for (const p of projectStore.heldProjects) {
    if (p.id === projectStore.currentProject?.id) continue
    const at = projectStore.leftAt(p.id)
    if (at !== null) labels.set(p.id, relativeTime(at))
  }
  return labels
})

// --- キーワードでの絞り込みとキーボードでの選択（#741） ---

/**
 * 絞り込みの語。**一致はプロジェクトスイッチャーと同じ `fuzzyMatch` で名前に当て、並びは
 * 変えない**（押す位置を覚えておけるように。並べ替えたい人はドラッグで直す）。対象は保持中の
 * ものだけで、登録済みの全部から探すのはスイッチャーの役目。
 *
 * **入力欄は件数に依らず常に出す**（利用者の判断）。件数で出し分けると、同じ操作で開いた
 * 画面の形が変わる。
 */
const query = ref('')

/**
 * 入力待ちのものだけに絞る（#751）。語の絞り込みと重ねて効き、並びは変えない。
 *
 * **入力待ちが 1 つも無ければ効かせない**（切り替えのボタンも出さない）。開いているあいだに
 * 最後の 1 つが答えられると、絞ったままでは一覧が空になり、戻すボタンも消えて戻れない。
 * 閉じたら外す（語と同じく、開くたびに全部が見える状態から始める）。
 */
const awaitingOnly = ref(false)
const filtered = computed(() => {
  const q = query.value.trim()
  const onlyAwaiting = awaitingOnly.value && awaitingIds.value.size > 0
  return projectStore.heldProjects.filter(
    (p) => (!onlyAwaiting || awaitingIds.value.has(p.id)) && (!q || fuzzyMatch(p.name, q)),
  )
})

function toggleAwaitingOnly() {
  awaitingOnly.value = !awaitingOnly.value
  selectedId.value = null
  // 押したあとも続けて打てるように、入力欄へ戻す。
  filterInput.value?.focus()
}

/**
 * キーボードで選んでいる行。**id で持つ**（添字だと、開いているあいだに保持が増減したとき
 * 別の行を指す）。一覧に居なくなったら既定へ戻る。
 */
const selectedId = ref<string | null>(null)

/**
 * 既定の選択は**今見ているもの以外の先頭**。開いて `Enter` だけで行き先へ移れるようにする
 * （今いる場所を選んでも何も起きない）。絞り込んで今いる場所しか残らなければそれを指す。
 */
const selected = computed(() => {
  const list = filtered.value
  return (
    list.find((p) => p.id === selectedId.value) ??
    list.find((p) => p.id !== projectStore.currentProject?.id) ??
    list[0] ??
    null
  )
})

const filterInput = useTemplateRef<HTMLInputElement>('filterInput')
/**
 * 開く前にフォーカスを持っていた要素。`Esc` で閉じたらそこへ返す。
 *
 * **ボタンの `mousedown` で取る**（`click` では遅い）。押した時点でフォーカスはボタンへ
 * 移るので、`toggle` で読むとボタン自身になる。
 */
let focusBefore: HTMLElement | null = null

function rememberFocus() {
  if (open.value) return
  focusBefore = document.activeElement instanceof HTMLElement ? document.activeElement : null
}

function onFilterKeydown(e: KeyboardEvent) {
  // IME の変換中の Enter / Esc は確定と取り消しなので、切り替えにも閉じるにも使わない。
  if (e.isComposing) return
  if (e.key === 'Escape') {
    e.preventDefault()
    // 他の Esc の受け口（ダイアログやパネル）まで届かせない。閉じるのはこのメニューだけ。
    e.stopPropagation()
    const back = focusBefore
    closeMenu()
    // 開く前に打っていた場所（たいていターミナル）へ返す。入力欄が消えたあとフォーカスは
    // body に落ち、打鍵がどこにも届かなくなる。
    if (back?.isConnected) back.focus()
    return
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    const list = filtered.value
    const at = list.findIndex((p) => p.id === selected.value?.id)
    // 端は「添字が外れる」ことで止まる（スイッチャーと同じ）。
    const next = list[at + (e.key === 'ArrowDown' ? 1 : -1)]
    if (next) selectedId.value = next.id
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    if (selected.value) choose(selected.value.id)
  }
}

function toggle() {
  if (open.value) {
    closeMenu()
  } else {
    // **先に他のポップアップを閉じる。** この帯は常に見えているので、歯車メニューや
    // StatusBar のドロップダウンを開いたまま押されうる。ルートで内側の mousedown を
    // 止める（下）ぶん、それらの「外側の mousedown で閉じる」が発火しないため、合成した
    // mousedown を 1 回投げて肩代わりする（`main.ts` の `closeOverlays` と同じ手）。
    window.dispatchEvent(new MouseEvent('mousedown'))
    open.value = true
    // 開いたらすぐ打てるように（#741）。入力欄は `v-if` の中なので描かれてから。
    void nextTick().then(() => filterInput.value?.focus())
    // 他のメニュー（ColorSelect / SideBar の歯車 / StatusBar）と同じ規約: 開いたときに
    // window の mousedown を once で張り、ルート要素が内側の mousedown を止める。
    setTimeout(() => window.addEventListener('mousedown', closeMenu, { once: true }))
  }
}

function closeMenu() {
  open.value = false
  // 絞り込みは開くたびに空から始める（前の語が残ると、一覧が欠けて見える）。
  query.value = ''
  awaitingOnly.value = false
  selectedId.value = null
  // 次にキーボードで開いたとき（`mousedown` が無い）に、前の回の要素へ返さない。そのあいだに
  // 切り替えていれば、それは隠れた別のプロジェクトのターミナルでありうる。
  focusBefore = null
  window.removeEventListener('mousedown', closeMenu)
  // **チラ見も一緒に閉じる（#319）。** アイコンは一覧の中にあるので、ホバーしたまま
  // 閉じると**アンカーごと消えて `mouseleave` が来ない**。部品も次の取り直しでアンカーの
  // 消失に気付いて閉じるが、それを待たずにすぐ閉じる。
  peek.value?.hide()
}

function choose(id: string) {
  closeMenu()
  // 今いるプロジェクトを選んだときに何もしないのは `openProject` の持ち物（#354）。
  void projectStore.openProject(id, 'switch')
}

function release(id: string) {
  closeMenu()
  void projectStore.releaseProject(id)
}

// --- 行のドラッグでの並べ替え（#741）。形はサイドバーのアイコン列（#364）と同じ ---

const { dragId, startDrag, resetDrag } = useDragAndDrop()
const drop = ref<{ id: string; side: 'top' | 'bottom' } | null>(null)

function onDragOver(e: DragEvent, id: string) {
  // ピン留めの内と外をまたぐ移動は受けない（ストアの `canMoveHeld` と同じ述語で印も出さない）。
  if (!dragId.value || !projectStore.canMoveHeld(dragId.value, id)) {
    drop.value = null
    return
  }
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  const side = sideOf(e)
  // dragover は連続して届くので、変わったときだけ書く。
  if (drop.value?.id !== id || drop.value.side !== side) drop.value = { id, side }
}

function onDrop(id: string) {
  const moved = dragId.value
  const side = drop.value?.side
  endDrag()
  // 印が出ていない（受けない）ところに落としたときは何もしない。
  if (moved && side && moved !== id) projectStore.moveHeldProject(moved, id, side)
}

function endDrag() {
  resetDrag()
  drop.value = null
}

function releaseIdle() {
  closeMenu()
  void projectStore.releaseIdleProjects()
}

function releaseOthers() {
  closeMenu()
  void projectStore.releaseOtherProjects()
}

function openSwitcher() {
  closeMenu()
  projectStore.toggleSwitcher()
}

/**
 * 別のウィンドウへ移す（#469）。行き先は共有のメニュー（`MoveProjectMenu`）で選ぶ。
 * **一覧を閉じる前に開く**（あちらが押したボタンの位置を測る。閉じるとボタンごと消える）。
 */
function move(id: string, event: MouseEvent) {
  openMoveProjectMenu(id, event.currentTarget)
  closeMenu()
}

// --- ターミナルのチラ見（#319）。ポップアップの実体は `TerminalPeekPopup.vue`（#631 で切り出した） ---

/**
 * ターミナルを持つプロジェクト（アイコンを出すかの判定）。
 *
 * **行の `v-if` から `terminalForProject` を呼ばないこと。** あれは `tabs`（パーク中も
 * 含む全部）を舐めるので、行ごとに O(タブ数)。しかもテンプレートの関数呼び出しは
 * 再描画のたびに走る。computed なら `tabs` が変わったときだけ組み直せばよく、行あたりは
 * `has` の 1 回で済む。
 */
const projectsWithTerminal = computed(() => {
  const ids = new Set<string>()
  for (const tab of tabStore.tabs) {
    if (tab.kind === 'terminal' && tab.projectId) ids.add(tab.projectId)
  }
  return ids
})

const peek = useTemplateRef<TerminalPeekHandle>('peek')
// 手前に浮くものは数える（#396。ブラウザのタブの子 webview を隠すため）。チラ見の
// ポップアップは一覧の行から出るので、`open` が真のあいだにしか存在しない（だから
// `TerminalPeekPopup` には `nested` を渡す）。
useOverlay(() => open.value)

function startPeek(projectId: string, event: MouseEvent) {
  // 対象は**そのプロジェクトで最後に選んでいたターミナル**。ホバー中にも変わりうるので、取り直すたびに引く。
  void peek.value?.show(() => tabStore.terminalForProject(projectId), event.currentTarget as HTMLElement)
}

onUnmounted(() => {
  window.removeEventListener('mousedown', closeMenu)
})
</script>

<template>
  <div v-if="projectStore.currentProject" class="project-select" :style="barStyle" @mousedown.stop>
    <button
      class="project-btn"
      :title="projectStore.currentProject.root"
      @mousedown="rememberFocus"
      @click="toggle"
    >
      <ProjectIcon :icon="projectStore.currentProject.icon" />
      <span class="project-name">{{ projectStore.currentProject.name }}</span>
      <!-- 入力待ちの印（#265）は `▾` に重ねる。押せば行き先の一覧が出るので、印と
           そこへ行く手段が同じ場所にある。 -->
      <span class="chevron-wrap">
        <ChevronDown :size="14" :stroke-width="2" class="chevron" />
        <span v-if="awaitingIds.size > 0" class="awaiting-dot" :title="t('agent.awaitingProject')" />
      </span>
    </button>
    <div v-if="open" class="project-menu popup-surface">
      <div class="menu-filter-row">
        <input
          ref="filterInput"
          v-model="query"
          class="menu-filter"
          :placeholder="t('project.filterHeld')"
          spellcheck="false"
          @input="selectedId = null"
          @keydown="onFilterKeydown"
        />
        <button
          v-if="awaitingIds.size > 0"
          type="button"
          class="awaiting-toggle"
          :class="{ on: awaitingOnly }"
          :aria-pressed="awaitingOnly"
          :title="awaitingOnly ? t('project.showAllHeld') : t('project.showAwaitingHeld')"
          @click="toggleAwaitingOnly"
        >
          <span class="awaiting-dot" />
          {{ awaitingIds.size }}
        </button>
      </div>
      <div v-if="filtered.length === 0" class="menu-empty">{{ t('projectSwitcher.noMatch') }}</div>
      <div
        v-for="entry in filtered"
        :key="entry.id"
        class="menu-row"
        :class="{
          current: entry.id === projectStore.currentProject.id,
          selected: entry.id === selected?.id,
          dragging: dragId === entry.id,
          'drop-top': drop?.id === entry.id && drop.side === 'top',
          'drop-bottom': drop?.id === entry.id && drop.side === 'bottom',
        }"
        :title="entry.root"
        draggable="true"
        @click="choose(entry.id)"
        @mouseenter="selectedId = entry.id"
        @dragstart="startDrag($event, entry.id)"
        @dragover="onDragOver($event, entry.id)"
        @drop.prevent="onDrop(entry.id)"
        @dragend="endDrag"
      >
        <ProjectIcon :icon="entry.icon" />
        <ColorDot :color="entry.color" />
        <span class="row-name">{{ entry.name }}</span>
        <span v-if="leftLabels.has(entry.id)" class="row-left-at" :title="t('project.leftAt')">
          {{ leftLabels.get(entry.id) }}
        </span>
        <span v-if="awaitingIds.has(entry.id)" class="awaiting-dot" :title="t('agent.awaitingProject')" />
        <!--
          ターミナルのチラ見（#319）。**アイコンだけをホバー対象にする**: 行全体だと、
          切り替えようとして通っただけでポップアップが出る。押したときは行と同じ
          （そのプロジェクトへ切り替える）なので、クリックは止めない。
        -->
        <span
          v-if="projectsWithTerminal.has(entry.id)"
          class="row-peek"
          :title="t('project.peek')"
          @mouseenter="startPeek(entry.id, $event)"
          @mouseleave="peek?.hide()"
        >
          <Terminal :size="12" :stroke-width="2" />
        </span>
        <!--
          ピン留め（#741）。ピン留めした行は先頭に並び、一括解除の対象から外れる。
          **ピン留めしたものは常に印を出し**、していない行はホバーしたときだけ出す（全行に
          同じ印が並ぶと、どれがピン留めか読めない）。現在地の行にも出す。
        -->
        <button
          class="row-pin"
          :class="{ pinned: projectStore.isPinnedHeld(entry.id) }"
          :title="projectStore.isPinnedHeld(entry.id) ? t('project.unpinHeld') : t('project.pinHeld')"
          @click.stop="projectStore.togglePinnedHeld(entry.id)"
        >
          <Pin :size="12" :stroke-width="2" />
        </button>
        <!--
          別のウィンドウへ移す（#469）。**現在地の行にも出す**: 「このプロジェクトは
          あっちのウィンドウで」と思うのは、たいてい今見ているもの。
        -->
        <button
          v-if="projectStore.canMoveProject(entry.id)"
          class="row-move"
          :title="t('project.moveToWindow')"
          @click.stop="move(entry.id, $event)"
        >
          <ArrowRightFromLine :size="12" :stroke-width="2" />
        </button>
        <!--
          解除は現在地以外だけ（#264）。現在地に出すと「今見ているプロジェクトのタブを
          全部閉じる」になり、保持の解除とは別の操作になる。

          **「保持中」の印は出さない**: この一覧はそもそも保持しているものしか並ばないので、
          全行に同じ印が付くだけになる。
        -->
        <button
          v-if="entry.id !== projectStore.currentProject.id"
          class="row-close"
          :title="tabStore.hasTabsFor(entry.id) ? t('project.release') : t('project.forget')"
          @click.stop="release(entry.id)"
        >
          <X :size="12" :stroke-width="2" />
        </button>
      </div>
      <!-- 区切るものが無いとき（起動直後に一時プロジェクトだけ、など）は線を出さない。 -->
      <div v-if="projectStore.heldProjects.length > 0" class="menu-divider" />
      <button class="menu-item" @click="openSwitcher">
        <FolderOpen :size="14" :stroke-width="2" />
        <span>{{ t('project.openSwitcher') }}</span>
        <span class="ctx-key">{{ actionChord('projectSwitcher') }}</span>
      </button>
      <!-- 一括解除（#741 / #753）。外す候補（今見ていない、ピン留めしていない保持中のもの）が無ければ出さない。 -->
      <template v-if="projectStore.idleReleaseCandidateIds.length > 0">
        <button class="menu-item" :disabled="projectStore.releasingBulk" @click="releaseIdle">
          <ListX :size="14" :stroke-width="2" />
          <span>{{ t('project.releaseIdle') }}</span>
        </button>
        <button class="menu-item" :disabled="projectStore.releasingBulk" @click="releaseOthers">
          <ListX :size="14" :stroke-width="2" />
          <span>{{ t('project.releaseOthers') }}</span>
        </button>
      </template>
    </div>
    <!--
      チラ見のポップアップ（#319）。中で `body` へ Teleport する（理由は部品の側）。
      **ルート要素の中に置く。** 外に出すとテンプレートのルートが 2 つになり、親
      （`SideBar` / `TabBar`）が渡している `class` と `style` が自動継承されなくなる。
    -->
    <TerminalPeekPopup ref="peek" nested />
  </div>
</template>

<style scoped>
.project-select {
  position: relative;
  min-width: 0;
  /* プロジェクトカラーが無いときの下地。サイドバー（`--bg-secondary`）ともタブバー
     （`--bg-tertiary`）とも違う 1 段持ち上げた面なので、どちらに置いても周囲から浮く。
     **不透明な値を持つ**: 透過（#162）の合成は下の `.project-btn` が 1 回だけ行うので、
     ここで `--tab-hover-bg`（合成済み）を入れると alpha が二重にかかる。 */
  --project-bar-bg: rgb(var(--tab-hover-bg-rgb));
  --project-bar-fg: var(--text-primary);
}

/* **高さと文字はタブに揃える**（`--tabbar-height`・12px）。タブバーに置いたときに隣の
   タブと 1 行に並び、サイドバーに置いたときもタブバーと同じ高さの帯になる。 */
.project-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  height: var(--tabbar-height);
  padding: 0 10px;
  border: none;
  /* 周囲と同じく `--surface-alpha` で合成する（#162）。ここだけ不透明に塗ると、透過や
     アクリルのときにバーだけ板になる。 */
  background: color-mix(in srgb, var(--project-bar-bg) calc(var(--surface-alpha) * 100%), transparent);
  color: var(--project-bar-fg);
  font-size: 12px;
  cursor: pointer;
}

/* 下地を差し替えず `--popup-lift-color`（ダークは白 / ライトは黒）を混ぜる。プリセットの
   黄色から紫までどの色の上でも同じ向きに変化する。 */
.project-btn:hover {
  background: color-mix(
    in srgb,
    color-mix(in srgb, var(--project-bar-bg) 88%, var(--popup-lift-color)) calc(var(--surface-alpha) * 100%),
    transparent
  );
}

.project-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

/* 下地がプロジェクトカラーのときは名前と同じ色にする（灰のままだと黄色や明るい緑の上で
   コントラストが落ちる）。 */
.chevron {
  flex-shrink: 0;
  color: var(--project-bar-fg);
  opacity: 0.7;
}

/* `▾` の右上に重ねる（#265）。**枠を下地の色で描く**ので、プロジェクトカラーの上でも
   矢印と溶け合わずに読める。 */
.chevron-wrap {
  position: relative;
  flex-shrink: 0;
  display: flex;
  align-items: center;
}

.chevron-wrap .awaiting-dot {
  position: absolute;
  top: -1px;
  right: -3px;
  border: 1px solid var(--project-bar-bg);
}

.awaiting-dot {
  flex-shrink: 0;
  box-sizing: content-box;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--success);
}

.project-menu {
  position: absolute;
  top: 100%;
  left: 0;
  /* ボタンの幅いっぱいに開き、狭いときだけ 220px まで広がる（中身が折り返さない下限）。
     上限を置くのは、パネルを広げたときにメニューだけが間延びしないため。 */
  min-width: max(100%, 220px);
  max-width: 360px;
  margin-top: 2px;
  padding: 4px 0;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: 4px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  z-index: 1000;
}

/* **`box-sizing` を明示する。** このリポジトリはグローバルなリセットを置いていないので、
   `<div>` の行は `content-box` のままで `width: 100%` に padding が上乗せされ、右へ 20px
   はみ出す（`<button>` の行は UA 既定が border-box なのではみ出さず、行によって幅が違う
   という形で出る）。 */
.menu-row,
.menu-item {
  display: flex;
  align-items: center;
  gap: 6px;
  box-sizing: border-box;
  width: 100%;
  padding: 5px 10px;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 12px;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}

.menu-item:hover {
  background: var(--tab-hover-bg);
}

.menu-row.current {
  background: var(--tab-active-bg);
}

/* キーボードの選択とマウスの位置は 1 つの印にまとめる（#741。行の `mouseenter` が選択を
   動かす）。`:hover` を別に塗ると、キーで動かしたあともマウスの下の行が光って 2 行が選ばれて
   見える。現在地の塗りより後に置き、選んだ現在地も選択の色で示す。 */
.menu-row.selected {
  background: var(--tab-hover-bg);
}

.menu-filter-row {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 2px 6px 4px;
}

.menu-filter {
  display: block;
  box-sizing: border-box;
  flex: 1;
  min-width: 0;
  padding: 4px 6px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: 12px;
  outline: none;
}

.menu-filter:focus {
  border-color: var(--accent);
}

/* 入力待ちだけに絞る（#751）。行の印と同じ緑の点に件数を添える。押している間は枠を緑にする。 */
.awaiting-toggle {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px 6px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: none;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.awaiting-toggle:hover {
  color: var(--text-primary);
}

.awaiting-toggle.on {
  border-color: var(--success);
  color: var(--text-primary);
}

.menu-empty {
  padding: 5px 10px;
  color: var(--text-secondary);
  font-size: 12px;
}

/* ドラッグでの並べ替え（#741）。入る位置を行の上下の線で示す（サイドバーのアイコン列と同じ）。 */
.menu-row.dragging {
  opacity: 0.4;
}

.menu-row.drop-top {
  box-shadow: inset 0 2px 0 var(--accent);
}

.menu-row.drop-bottom {
  box-shadow: inset 0 -2px 0 var(--accent);
}

.row-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 最後に離れた時刻（#754）。名前より控えめに、縮めない（名前のほうを省略する）。 */
.row-left-at {
  flex-shrink: 0;
  color: var(--text-secondary);
  font-size: 11px;
  white-space: nowrap;
}

/* 押せる大きさを確保する（アイコン 12px のままだと当たり判定が小さい）。**行の右端に
   貼り付けない**: `.row-name` の `flex: 1` で右へ寄るので、行の padding のぶんだけ内側に入る。 */
.row-close,
.row-move,
.row-pin {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 3px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

/* ピン留め（#741）。していない行では、その行を選んでいる（ホバー・キーボード）ときだけ出す。
   `visibility` で隠すのは、出し入れで右の ✕ の位置が動かないようにするため。 */
.row-pin:not(.pinned) {
  visibility: hidden;
}

.menu-row.selected .row-pin {
  visibility: visible;
}

.row-pin.pinned {
  color: var(--accent);
}

/* 壊す操作ではないので、チラ見のアイコンと同じ控えめなホバーにする（✕ の赤と分ける）。 */
.row-pin:hover,
.row-move:hover {
  background: var(--bg-tertiary);
  color: var(--text-primary);
}

.row-close:hover {
  background: var(--danger);
  color: var(--on-accent);
}

.menu-divider {
  height: 1px;
  margin: 4px 0;
  background: var(--border);
}

/* --- ターミナルのチラ見（#319） --- */

.row-peek {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 3px;
  color: var(--text-secondary);
}

.row-peek:hover {
  background: var(--bg-tertiary);
  color: var(--text-primary);
}
</style>
