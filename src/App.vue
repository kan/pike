<script setup lang="ts">
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { nextTick, onMounted, watch } from 'vue'
import AboutDialog from './components/AboutDialog.vue'
import ConfirmDialog from './components/ConfirmDialog.vue'
import CreateWorktreeDialog from './components/CreateWorktreeDialog.vue'
import DbConnectDialog from './components/DbConnectDialog.vue'
import KeyboardShortcuts from './components/KeyboardShortcuts.vue'
import SideBar from './components/layout/SideBar.vue'
import StatusBar from './components/layout/StatusBar.vue'
import TabPane from './components/layout/TabPane.vue'
import MoveProjectMenu from './components/MoveProjectMenu.vue'
import ProjectSwitcher from './components/ProjectSwitcher.vue'
import QuickOpen from './components/QuickOpen.vue'
import { initAgentNotice } from './composables/useAgentNotice'
import { initAgentRun } from './composables/useAgentRun'
import { useAppMenu } from './composables/useAppMenu'
import { confirmAndExit, confirmBusyExit } from './composables/useBusyExit'
import { initCliOpen, peekInitialCliAction } from './composables/useCliOpen'
import { dockerLogRouter } from './composables/useDockerLogRouter'
import { type FsChangeEntry, fsWatcher, isRecentlySaved } from './composables/useFsWatcher'
import { useKeyboardShortcuts } from './composables/useKeyboardShortcuts'
import { initPikeRun } from './composables/usePikeRun'
import { ptyRouter } from './composables/usePtyRouter'
import { initWslRecovery } from './composables/useWslRecovery'
import { useI18n } from './i18n'
import { AGENTS } from './lib/agents'
import { clearAliasCache } from './lib/jumpTo/resolveImport'
import { clearGlobalComponentsCache } from './lib/jumpTo/vueComponent'
import { resolveNotifier } from './lib/notify'
import { normalizeSep, repoPath } from './lib/paths'
import {
  fsExistingPaths,
  isElevated,
  projectForWindow,
  traySetCloseToTray,
  windowCloseQuitsApp,
  windowRestore,
  windowSetBackdrop,
} from './lib/tauri'
import { elevated, ephemeralWindow, globalMode, isGlobalWindow, isMainWindow } from './lib/window'
import { useAgentUsageStore } from './stores/agentUsage'
import { useDiagnosticsStore } from './stores/diagnostics'
import { useGitStore } from './stores/git'
import { useProjectStore } from './stores/project'
import { useSettingsStore } from './stores/settings'
import { useSyncStore } from './stores/sync'
import { useTabStore } from './stores/tabs'
import { useWorktreeStore } from './stores/worktree'
import type { ProjectConfig } from './types/project'
import type { Tab } from './types/tab'

const { t } = useI18n()

const projectStore = useProjectStore()
const tabStore = useTabStore()
const gitStore = useGitStore()
const worktreeStore = useWorktreeStore()
/** 使用量のポーリングは**表 1 行につき 1 本**（#263）。増やしてもここは触らない。 */
const agentUsageStores = AGENTS.map((a) => useAgentUsageStore(a.id))
const diagStore = useDiagnosticsStore()
const settingsStore = useSettingsStore()
// 設定の同期（#403）。main は同期の依頼を受ける口を、他のウィンドウは状態を受ける口を
// ここで開く（どのパネルも開かれていなくても、依頼と衝突の印が届くように）。
useSyncStore()

useKeyboardShortcuts()
// macOS のメニューバーからの操作（#254）。他の OS ではメニューが無いので発火しない。
useAppMenu()

// Keep the Rust close-to-tray flag (#161) in sync with the setting. Only the
// main window owns the sync (one process-global atomic); a toggle in any other
// window broadcasts to the main store via the cross-window settings sync, so
// main's watch still fires. Matches the isMainWindow gate on the tray tooltip.
if (isMainWindow()) {
  watch(
    () => settingsStore.closeToTray,
    (v) => traySetCloseToTray(v).catch(() => {}),
    { immediate: true },
  )
}

// Window background transparency (issue #162). Every window applies the native
// backdrop to itself and mirrors the surface alpha into a CSS variable, so
// panels/terminal/editor go translucent together. Runs in all windows (unlike
// close-to-tray) because the backdrop is per-window.
//
// The native call also carries the theme's opaque base color, so it re-runs on a
// light/dark switch — but only in the opaque mode, which is the only one that
// uses that color. The opacity slider deliberately does NOT trigger it either:
// only CSS consumes the alpha, and dragging would fire an IPC call per frame.
watch(
  [() => settingsStore.windowBackdrop, () => settingsStore.darkMode],
  async ([kind], prev) => {
    if (kind !== 'none' && prev?.[0] === kind) return
    // Read --bg-primary-rgb after the data-theme swap has landed, so the native
    // background matches what CSS paints (theme.css stays the single source).
    await nextTick()
    const baseRgb = getComputedStyle(document.documentElement).getPropertyValue('--bg-primary-rgb')
    void windowSetBackdrop(kind, baseRgb).catch(() => {})
  },
  { immediate: true },
)
watch(
  () => settingsStore.surfaceAlpha,
  (alpha) => {
    // This single variable makes every --bg-* surface translucent at once.
    // Popups stay opaque but tint themselves from this alpha too (--popup-lift in
    // theme.css), so nothing else has to be pushed from here. The value itself
    // (opaque mode, slider, the unfocused-acrylic lift of #277) is the store's
    // job — the terminal reads the same one.
    document.documentElement.style.setProperty('--surface-alpha', String(alpha))
  },
  { immediate: true },
)

const isDebug = import.meta.env.DEV

// プロジェクトカラー（#121）はサイドバーのアイコン列が面で塗る（#298）。ここにあった
// ウィンドウ左端の 3px の線は、同じ色の面がちょうどその位置に来て見えなくなるので落とした。

/**
 * タイトルは**今見せているプロジェクトだけ**にする（#305）。#264 でうしろに保持中のものを
 * 並べていたが、抱えるほど長くなってタスクバーで煩かった。保持しているものは
 * `ProjectSelect` のプルダウンとプロジェクトパネルの「保持中」で分かる。
 */
watch(
  [() => projectStore.currentProject?.name, () => projectStore.isTransient, elevated],
  ([name, isTransient, isAdmin]) => {
    // A directory opened without registering it (#230) is titled apart from a
    // project: several windows sit side by side in the taskbar, and the one
    // whose tabs are not being saved should say so where they are compared.
    const key = isTransient ? 'app.titleWithDirectory' : 'app.titleWithProject'
    let base = name ? t(key, { name }) : t('app.title')
    if (isAdmin) base = `${t('app.adminTitlePrefix')} ${base}`
    const title = isDebug ? `[DEBUG] ${base}` : base
    getCurrentWindow().setTitle(title)
  },
  { immediate: true },
)

// Centralized git polling lifecycle
watch(
  () => projectStore.currentProject?.id,
  (id) => {
    if (id) {
      gitStore.startPolling()
      worktreeStore.startPolling()
      for (const s of agentUsageStores) s.startPolling()
    } else {
      gitStore.stopPolling()
      worktreeStore.stopPolling()
      worktreeStore.reset()
      for (const s of agentUsageStores) s.stopPolling()
    }
  },
)

// File watcher lifecycle — keyed on the active root so it follows worktree
// switches (not just project switches) from a single owner.
watch(
  () => projectStore.activeRoot,
  async (root) => {
    // Drop jumpTo caches when the root changes so resolved paths don't bleed
    // across projects or worktrees (which may have different config).
    clearAliasCache()
    clearGlobalComponentsCache()
    const project = projectStore.currentProject
    if (project && root) {
      await fsWatcher.start(project.shell, root)
    } else {
      await fsWatcher.stop()
    }
  },
)

// `tsconfig.app.json` / `tsconfig.base.json` too: the alias lookup reads them
// through `references` and `extends` (#398).
const ALIAS_CONFIG_NAMES = /[\\/](?:tsconfig|jsconfig)[^\\/]*\.json$|[\\/]vite\.config\.(?:[mc]?js|ts)$/
const MAIN_FILE_NAMES = /[\\/]main\.(?:[mc]?js|ts)$/

/**
 * 作業ツリーの差分のタブか。ディスクの書き換えで古くなるのはこれだけ（コミットの差分は
 * 変わらず、staged は index と HEAD の比較なので作業ツリーの書き換えでは動かない）。
 * 取り直しはタブの側（#321）。
 */
function isWorktreeDiff(tab: Tab): tab is Extract<Tab, { kind: 'diff' }> {
  return tab.kind === 'diff' && !tab.commitHash && !tab.staged
}

fsWatcher.onFileChange((files: FsChangeEntry[]) => {
  let aliasInvalidated = false
  let globalsInvalidated = false
  for (const change of files) {
    if (!aliasInvalidated && ALIAS_CONFIG_NAMES.test(change.path)) {
      clearAliasCache()
      aliasInvalidated = true
    }
    if (!globalsInvalidated && MAIN_FILE_NAMES.test(change.path)) {
      clearGlobalComponentsCache()
      globalsInvalidated = true
    }
    // **印を消費するのはここだけ**（`useFsWatcher` の doc）。`continue` ではなく値に受けるのは、
    // diff タブが**自分の保存でも**追いつく必要があるため（#321）。あちらは「今のファイルとの
    // 差分」を見せるものなので、書いたのが自分か他人かで区別する意味が無い。
    const selfWrite = isRecentlySaved(change.path)
    // Separator-insensitive compare: tab paths can mix `/` and `\` on Windows
    // (git emits `/`), while the native watcher always emits `\`.
    const changedPath = normalizeSep(change.path)
    // 監視しているのは `activeRoot` だけなので、変更は今のプロジェクトのタブにしか当たらない。
    for (const tab of tabStore.visibleTabs) {
      if (isWorktreeDiff(tab)) {
        // **基準はタブが開いたときの root**（#321）。`activeRoot` を読むと、worktree で
        // 開いたタブが main の同名ファイルの変更に反応して、別の worktree の差分へ
        // 黙って化ける。監視しているのは `activeRoot` 配下なので、いま見ていない
        // worktree のタブにはそもそも当たらない（それが正しい）。
        const full = repoPath(tab.root, tab.filePath, projectStore.currentProject?.shell)
        if (full && normalizeSep(full) === changedPath) tab.staleAt = Date.now()
      }
      if (selfWrite) continue
      if (tab.kind === 'editor' && tab.path && normalizeSep(tab.path) === changedPath) {
        tab.externalChange = change.kind === 'delete' ? 'deleted' : 'modified'
      }
    }
  }
  // Re-check diagnostics on source changes (throttled; no-op until the user has
  // opened the Problems panel at least once).
  diagStore.triggerAutoRun()
})

// 監視が張り直された（#433）。止まっていたあいだの変更は届いていないので、**今のプロジェクトの
// タブは全部変わったものとして扱う**（上の受け手が 1 件ずつやっていることを、対象を選ばずに行う）。
//
// **編集中のタブには外部変更の警告バーが出る。** 実際には変わっていないこともあるが、
// 確かめずに黙っていると、止まっていたあいだにエージェントが書いた内容を次の保存が上書きする。
// 消せる誤検知のほうを採る（`useFsWatcher` の `selfWrites` と同じ判断）。未編集のタブは
// 読み直すだけで、見えていないものは見えたときまで読み直しを遅らせる（`EditorTab` の
// `reloadWhenShown`。開いているタブを一斉に読むと、WSL では 1 枚につき `wsl.exe` が 3 本立つ）。
//
// **消えたファイルは先に見分ける。** `modified` を立てると未編集のタブは読み直しに進み、
// 読み直しは無いファイルを空の新規ファイルとして返すので、本文も Undo の履歴も消える。
// 削除の知らせ（`deleted`）ならバーが出るだけで、バッファは残って書き戻せる。確かめられ
// なかったとき（WSL が落ちている等）はエディタに触らない。
//
// **通知の取りこぼし（`missed`、#789）では、エディタに中身を比べさせる**（`check`）。ビルドの
// あいだに繰り返し届くので、上のように全部変わったものとして扱うと、変わっていないタブの Undo の
// 履歴が消え、編集中のタブには警告バーが出続けて自動保存も止まる。診断も起こさない（`cargo check`
// などがビルドと資源を取り合い、その書き込みでまた通知があふれる）。
fsWatcher.onResync(async (reason) => {
  clearAliasCache()
  clearGlobalComponentsCache()
  if (reason !== 'missed') diagStore.triggerAutoRun()
  const paths: string[] = []
  for (const tab of tabStore.visibleTabs) {
    if (isWorktreeDiff(tab)) tab.staleAt = Date.now()
    else if (tab.kind === 'editor' && tab.path) {
      if (reason === 'missed') tab.externalChange = 'check'
      else paths.push(tab.path)
    }
  }
  if (paths.length === 0) return
  const existing = await fsExistingPaths(projectStore.shellForIO, paths).catch(() => null)
  if (!existing) return
  const found = new Set(existing)
  // 待っているあいだにタブが変わりうるので、渡したパスに含まれるものだけを触る。
  const asked = new Set(paths)
  for (const tab of tabStore.visibleTabs) {
    if (tab.kind === 'editor' && tab.path && asked.has(tab.path)) {
      tab.externalChange = found.has(tab.path) ? 'modified' : 'deleted'
    }
  }
})

// Global-mode windows exist only for their tabs: closing the last one closes
// the window (Windows Terminal-like lifecycle). --wait windows usually close
// via the wait signal first; this also covers plain file/terminal windows.
watch(
  () => tabStore.tabs.length,
  (len, prev) => {
    if (globalMode.value && prev > 0 && len === 0) {
      getCurrentWindow().close()
    }
  },
)

onMounted(async () => {
  // Swallow OS file drops that no component handled: with Tauri's native
  // drag-drop disabled, the webview's default action for an unhandled drop is
  // navigating to the file — which replaces the app (all PTY sessions die).
  // These bubble-phase listeners run after component handlers, so handled
  // drops (terminal, chat, tab bar) are unaffected.
  window.addEventListener('dragover', (e) => e.preventDefault())
  window.addEventListener('drop', (e) => e.preventDefault())

  // Elevation is static per process; resolve once so the shield indicator and
  // window title reflect an admin instance (#138).
  isElevated()
    .then((v) => {
      elevated.value = v
    })
    .catch(() => {})

  // エージェントの入力待ちの通知（#265）もここで受け始める。届くのは PTY が上がった
  // あとだが、ルーター群と同じく「このウィンドウ宛てのイベントの受け口」なので隣に置く。
  // エージェントの状態（#437）も同じ配送で届く。
  // WSL が固まった知らせと再起動の経過（#769）も、ターミナルを開く前に受け始める。
  await Promise.all([
    ptyRouter.init(),
    dockerLogRouter.init(),
    fsWatcher.init(),
    initAgentNotice(),
    initAgentRun(),
    initPikeRun(),
    initWslRecovery(),
  ])

  // 別のウィンドウからプロジェクトが移ってきた（#469）。**起動の続きより前に張る**: このあと
  // プロジェクトの復元を待つあいだに知らせが来ると、荷物が Rust に預けられたまま残り、
  // そのターミナルは出力を預かられたまま黙る。荷物は取りに行く形（取り出しは 1 回きり）
  // なので、下の起動時の受け取りと重なっても二重にはならない。
  void getCurrentWindow().listen('project_moved_in', () => {
    void projectStore.receiveMovedProjects({ show: true })
  })

  // Which project this window shows comes from the backend window_projects map
  // (seeded at build), not the opaque label. null for main/global windows.
  // 見せているプロジェクトと、前回保持していたもの（#264）を 1 回で受け取る。
  const windowSession = await projectForWindow()
  if (windowSession) {
    await projectStore.loadProjects()
    // 移動のために作られたウィンドウ（#469）は、**開く前に**タブを受け取る。先に開くと、
    // `adoptProject` がタブの無いプロジェクトとしてセッションを復元し、運ばれてきた
    // ターミナルと二重になる。他の経路では荷物が無く、何もしない。
    await projectStore.receiveMovedProjects()
    // Handed the project (jump list, tray, another window), so it can be one the
    // sync file brought in and nobody cloned here yet (#212).
    await projectStore.adoptProject(windowSession.shown)
    // 復元で開かれたウィンドウは、前回保持していたものを引き継ぐ（#264）。他の経路
    // （ジャンプリスト等）では空なので、何もしないのと同じ。
    projectStore.setHeldProjects(windowSession.held)
  } else if (isGlobalWindow()) {
    // Global window: no project context; initCliOpen opens the requested tabs.
  } else {
    // Cold start with real-file args ("Open with", drag onto pike.exe,
    // `pike file.rs`): open a lean global-mode editor instead of restoring
    // projects. last_project.txt stays untouched for the next plain launch.
    const initial = await peekInitialCliAction()
    if (initial.action === 'openFiles' || initial.action === 'openTerminal') {
      globalMode.value = true
    } else if (initial.action === 'openProject') {
      // Elevated admin relaunch from a project window (#138): open the project
      // in normal mode (initCliOpen switches + adds the terminal). Mark the
      // window ephemeral so it never persists its lean session over the real one.
      ephemeralWindow.value = true
    } else {
      // 通知からのコールドスタート（#334）は、**復元してから**そのプロジェクトへ行く
      // （飛ばすと `project_add_open` の全量書き直しで、前回開いていた他のウィンドウの
      // 記録が `last_project.txt` から消える。通知のクリックは受け身の操作なので、そこで
      // 失わせない）。順序と待ち合わせ（#340）は `restoreLastProject` が持つ。
      await projectStore.restoreLastProject(initial.action === 'focusProject' ? initial.id : undefined)
    }
  }

  await initCliOpen()

  // Broadcast + self-filter (PTY/Docker と同方式): keep every window's
  // in-memory project copies fresh so stale full-object writes (flushSession /
  // switchProject) can't clobber edits made in another window.
  const ownLabel = getCurrentWindow().label
  listen<{ sourceLabel: string; config: ProjectConfig }>('project_updated', (event) => {
    if (event.payload.sourceLabel === ownLabel) return
    projectStore.applyExternalUpdate(event.payload.config)
  })
  // id の付け替え（#463）。付け替えたウィンドウは自分で当て終えている。
  listen<{ sourceLabel: string; oldId: string; config: ProjectConfig }>('project_renamed', (event) => {
    if (event.payload.sourceLabel === ownLabel) return
    projectStore.applyRename(event.payload.oldId, event.payload.config)
  })
  // Same for the group list, which lives in its own file and would otherwise
  // only be current in the window that changed it.
  listen<{ sourceLabel: string; groups: string[] }>('project_groups_updated', (event) => {
    if (event.payload.sourceLabel === ownLabel) return
    projectStore.applyExternalGroups(event.payload.groups)
  })

  tabStore.$subscribe(() => projectStore.saveSessionDebounced())
  // 開いているウィンドウの記録（`last_project.txt`）はここで触らない（#264）。あれは
  // 生きているウィンドウからの全量書き直しなので、まだ生きているこのウィンドウを
  // 消してもらうことはできない。実際の削除は Rust の `Destroyed` が行う。
  // 閉じるときは、見せていたプロジェクトから「離れた」ことも記録する（#754）。
  window.addEventListener('beforeunload', () => {
    projectStore.markCurrentLeft()
    void projectStore.saveSessionNow()
  })

  // Main window: close-to-tray (#161). Main hides instead of closing and Pike
  // stays resident in the tray. Keep polling alive so the tray usage tooltip
  // stays fresh and restore is instant; just checkpoint the session. Show a
  // one-time hint the first time so the window "vanishing" isn't confusing.
  if (isMainWindow()) {
    listen('main-minimized-to-tray', async () => {
      await projectStore.saveSessionNow()
      if (!localStorage.getItem('pike:tray-hint-shown')) {
        localStorage.setItem('pike:tray-hint-shown', '1')
        const notify = await resolveNotifier()
        // 復帰は Rust に任せる（`windowRestore`）。素の `show()` では論理的に閉じた
        // main のフラグが落ちないうえ、`show` は `core:window:default` に無いので
        // permission エラーで何も起きない（#265 で気付いた）。
        notify?.(t('tray.hintTitle'), t('tray.hintBody'), () => void windowRestore())
      }
    })
    // Tray "Open Project…" → open the switcher in the (now shown) main window.
    listen('tray-open-switcher', () => {
      projectStore.showSwitcher = true
    })
    // closeToTray off with other windows open: main only hides (#202), so it
    // keeps nothing but its session checkpoint — no tray hint, since the setting
    // says Pike is not living in the tray.
    getCurrentWindow().listen('main-window-hidden', () => {
      projectStore.markCurrentLeft()
      void projectStore.saveSessionNow()
    })
    // closeToTray off and main is the last window: closing it quits Pike and
    // kills every window's PTYs, so Rust hands the decision here first (#178).
    // トレイの「終了」は Rust が数えた件数を載せてくる（ウィンドウの close は載せない）。
    getCurrentWindow().listen<number | null>('main-exit-requested', (e) => void confirmAndExit(e.payload ?? undefined))
  } else {
    // Child windows (project / global): closing one kills its own PTYs, and no
    // Rust handler intercepts it, so confirm here and veto if declined (#178).
    // When it is the last one, the close quits Pike (#202) — then the whole
    // app's terminals are at stake, not just this window's tabs.
    getCurrentWindow().onCloseRequested(async (event) => {
      const ok = (await windowCloseQuitsApp().catch(() => false))
        ? await confirmBusyExit()
        : await tabStore.confirmBusyTerminals(tabStore.tabs)
      if (!ok) event.preventDefault()
    })
  }
})
</script>

<template>
  <div class="app">
    <div class="app-main">
      <SideBar v-if="!globalMode" side="left" />
      <TabPane />
      <!-- 右のサイドバー（#749）。パネルを 1 つも割り振っていなければ何も描かない。 -->
      <SideBar v-if="!globalMode" side="right" />
    </div>
    <StatusBar />
    <!-- Global mode keeps the switcher: Ctrl+Shift+P opens the picked project
         in its own window (this window stays project-less). -->
    <ProjectSwitcher />
    <QuickOpen v-if="!globalMode" />
    <!-- 入口（切替のプルダウン・プロジェクトパネル・パレット）がどれもプロジェクトを持つ
         ウィンドウにしか無い。 -->
    <MoveProjectMenu v-if="!globalMode" />
    <!-- worktree の作成（#478）。入口（ステータスバーのメニュー・パレット）はプロジェクトを
         持つウィンドウにしか無い。 -->
    <CreateWorktreeDialog v-if="!globalMode" />
    <!-- DB ビューワの接続（#632）。入口（DB パネル・DB タブ・Docker パネル）はプロジェクトを
         持つウィンドウにしか無い。 -->
    <DbConnectDialog v-if="!globalMode" />
    <ConfirmDialog />
    <KeyboardShortcuts />
    <AboutDialog />
  </div>
</template>

<style scoped>
.app {
  position: relative;
  width: 100vw;
  height: 100vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.app-main {
  flex: 1;
  display: flex;
  min-height: 0;
}
</style>
