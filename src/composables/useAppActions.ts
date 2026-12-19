import { getCurrentWindow } from '@tauri-apps/api/window'
import { t } from '../i18n'
import { launcherLines } from '../lib/agents'
import { runFormat } from '../lib/editorFormat'
import { playMacro, toggleMacroRecording } from '../lib/editorMacro'
import { normalizeWebUrl } from '../lib/openUrl'
import type { AppActionId } from '../lib/shortcuts'
import { pickFolder, ptyGetCwd } from '../lib/tauri'
import { globalMode } from '../lib/window'
import { useAgentStore } from '../stores/agents'
import { useDiagnosticsStore } from '../stores/diagnostics'
import { useGitStore } from '../stores/git'
import { useLiveSessionsStore } from '../stores/liveSessions'
import { useProjectStore } from '../stores/project'
import { useSearchStore } from '../stores/search'
import { FONT_SIZE_DEFAULT, FONT_SIZE_MAX, FONT_SIZE_MIN, useSettingsStore } from '../stores/settings'
import { useSidebarStore } from '../stores/sidebar'
import { useStatusMessageStore } from '../stores/statusMessage'
import { useTabStore } from '../stores/tabs'
import { useWorktreeStore } from '../stores/worktree'
import type { ShellType, SidebarPanel } from '../types/tab'
import { confirmAndExit } from './useBusyExit'
import { promptDialog } from './useConfirmDialog'
import { openMoveProjectMenu } from './useMoveProjectMenu'
import { useOutlineSource } from './useOutlineSource'
import { useShortcutsModal } from './useShortcutsModal'
import { type LiveTerminal, resolveTargetTerminal } from './useTerminalInject'
import { restartWslManually } from './useWslRecovery'

/**
 * 新しいターミナルのシェルと cwd。プロジェクトを持たないウィンドウは設定の `globalShell`
 * で開く。ここを `undefined` にすると、バックエンドの `host_default()`（Windows なら
 * PowerShell）に落ちて、WSL を既定にしている環境で「+」と `Ctrl+T` が別のシェルを起動する。
 *
 * **`useAppActions` の外に置く**（#381）。ストアを 2 つ読むだけなので、ログインのターミナル
 * （`useAgentUsage`）のように「新規ターミナルと同じ場所で開きたい」側が、アクション表
 * 全体を組み立てずに使える。
 */
export function terminalPlace(shellOverride?: ShellType): { cwd?: string; shell?: ShellType } {
  if (globalMode.value) return { shell: shellOverride ?? useSettingsStore().globalShell }
  const projectStore = useProjectStore()
  const project = projectStore.currentProject
  // cwd は `activeRoot`（選択中の worktree）。`project.root` を読むと、worktree を
  // 切り替えたウィンドウで開いた新しいターミナルだけが main を指す（#269）。
  return project ? { cwd: projectStore.activeRoot, shell: shellOverride ?? project.shell } : {}
}

/**
 * 今見えているエディタのカーソルの行をホスティングサービスで開く / リンクをコピーする（#540）。
 * エディタのタブが前に無いときは、何も起きなかったと分かるように知らせる。
 */
function shareFileLinkOfEditor(mode: 'open' | 'copy') {
  const src = useOutlineSource().current.value
  if (src) src.shareFileLink(mode)
  else useStatusMessageStore().show({ text: t('fileLink.unavailable'), variant: 'warn' })
}

/**
 * ショートカットと macOS メニューが共有するアクション表（#254）。
 *
 * 同じ操作の入口が 2 つある（window の keydown と、ネイティブメニューの
 * menu event）。**実装をここに 1 本だけ置き**、両方はキー／メニュー id からこの
 * id への対応表だけを持つ。片方にしか無い動作が生まれると、macOS では
 * メニューが正・Windows ではキーが正、という食い違いになる。
 *
 * ここに足したアクションは `KeyboardShortcuts.vue` とマニュアルにも反映する。
 */
export function useAppActions(): Record<AppActionId, () => void> & {
  /**
   * 新規ターミナル。**タブバーの「+」と ▾ もこれを通す**（`TabPane.vue`）。
   * シェルの決め方が入口ごとに割れると、同じ「新規ターミナル」が別のシェルを
   * 起動する（実際に `Ctrl+T` だけがグローバルモードの `globalShell` を無視していた）。
   *
   * `shellOverride` は ▾ から明示的に選んだシェル。
   */
  openTerminal: (shellOverride?: ShellType) => void
  /**
   * `Mod+1`〜`Mod+9` でタブへ飛ぶ。**`9` は最後のタブ**（ブラウザ・ターミナルの
   * 慣習）。数字の解釈をここに置くのは、呼び出し側で `9` を特別扱いすると
   * 入口ごとに規則が割れるため。メニューには載せないので `AppActionId` の外側。
   */
  selectTabByDigit: (digit: string) => void
  /**
   * エージェントの起動コマンドを走らせる新しいターミナルのタブ（#375。タブバーの ▾）。
   * シェルと cwd の決め方は `openTerminal` と同じ。`cwd` を渡すとそこで開く（#432。記録が
   * worktree にある過去セッションの再開。新しいタブなので `cd` を流さず、開く場所を変える）。
   */
  openAgentTab: (command: string, title: string, cwd?: string | null) => void
  /**
   * タブバーの「+」（#375）。設定の `tabAddOpens` に従って開く。`agent` で使える
   * エージェントが無ければターミナルに落ちる（押して何も起きないよりよい）。
   * **`menu` のときは呼ばれない**（そちらは TabBar がメニューを開く）。
   */
  openFromTabAdd: () => void
  /**
   * 新しいターミナルのシェルと cwd（`openTerminal` と同じ決め方）。タブバーの ▾ が、これから開く
   * ターミナルのシェルでエージェントを探すのに使う（決め方を 2 か所に書かないため）。
   */
  terminalPlace: (shellOverride?: ShellType) => { cwd?: string; shell?: ShellType }
  /**
   * ターミナルの現在地をプロジェクトとして登録する（#373）。タブの右クリックメニューが、
   * **そのタブ**を相手に呼ぶ（パレットの行は相手を省いて、流し込みと同じ規則で選ぶ）。
   */
  registerTerminalCwd: (tab?: LiveTerminal) => void
} {
  // タブ・プロジェクト・設定はどの消費者も使うので先に取り、パネルや git のように
  // 一部のアクションでしか要らないものはクロージャの中で取る（`TabPane` は
  // `openTerminal` 目的でこれを呼ぶので、そこで無関係なストアを起こさない）。
  const tabStore = useTabStore()
  const projectStore = useProjectStore()
  const settings = useSettingsStore()
  const shortcutsModal = useShortcutsModal()

  async function pickAndOpenDirectory() {
    const path = await pickFolder(projectStore.pickerStartDir())
    if (!path) return
    projectStore.showSwitcher = false
    await projectStore.openDirectory(path)
  }

  /**
   * ターミナルの現在地をプロジェクトとして登録する（#373）。
   *
   * **プロジェクトパネルのフォームにあった自動補完の置き換え**。あちらはフォームを開いた
   * だけで「今見ているターミナル」の cwd を欄に入れていたので、登録したいディレクトリとは
   * 限らない値が黙って入った。こちらは押したときだけ動く。
   *
   * `tab` を渡すのはタブの右クリックメニュー（そのタブが相手）。省くとパレットからの
   * 経路で、流し込み先と同じ規則（`resolveTargetTerminal`）で選ぶ。
   */
  async function registerTerminalCwd(tab?: LiveTerminal) {
    const status = useStatusMessageStore()
    const target = tab ?? resolveTargetTerminal()
    if (!target) {
      status.show({ text: t('project.registerCwdNoTerminal'), variant: 'warn' })
      return
    }
    // Git Bash の MSYS パス（`/c/Users/x`）は `pty_get_cwd` が直して返す。名前を
    // 付けられない場所（`/usr/bin`）は `null` になるので、ここは同じ枝で受ける。
    const cwd = await ptyGetCwd(target.ptyId).catch(() => null)
    if (!cwd) {
      status.show({ text: t('project.registerCwdNoDir'), variant: 'warn' })
      return
    }
    // **シェルも渡す**: WSL の native な cwd（`/home/…`）には distro が乗っていないので、
    // これが無いとグローバルモードで Windows のプロジェクトとして組み立てられる。
    await projectStore.openDirectoryAsProject(cwd, globalMode.value ? 'window' : 'switch', target.shell)
  }

  function zoomFont(step: number) {
    const editor = tabStore.activeTab?.kind === 'editor'
    const current = editor ? settings.editorFontSize : settings.fontSize
    const next = step === 0 ? FONT_SIZE_DEFAULT : Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, current + step))
    if (editor) settings.editorFontSize = next
    else settings.fontSize = next
  }

  function togglePanel(panel: SidebarPanel) {
    useSidebarStore().togglePanel(panel)
  }

  /**
   * 全体検索を開く（#307）。**ここだけトグルしない**: このキーは「検索したい」という
   * 意思表示なので、開いているときに押しても閉じない（VSCode と同じ）。押すたびに入力欄へ
   * フォーカスを戻し、選択していれば入れ直す。
   */
  function openSearch() {
    // **グローバルモードでは何もしない。** サイドバーを描かないので `SearchPanel` は一生
    // マウントされず、開いたパネルとして書いた値だけが localStorage に残って次に開く
    // プロジェクトウィンドウの既定パネルを変えてしまう。8 つのパネルアクションのうち
    // **キーを持つのはこれだけ**なので、グローバルウィンドウから飛んでくるのもこれだけ。
    if (globalMode.value) return
    useSearchStore().requestOpen(editorSelection())
    useSidebarStore().openPanel('search')
  }

  /** 選択が長すぎたら検索語として使わない（minify 済みの 1 行を全選択したときなど）。 */
  const MAX_SEED_LEN = 200

  /**
   * アクティブなエディタで選択している文字列。**`useOutlineSource` の登録を借りる**:
   * `EditorTab` は自分がアクティブでなくなったところで `clear` するので、ここに入って
   * いるのは常に「今見えているエディタ」の生きた `EditorView` になる。
   *
   * **切り出す前に弾く。** `Ctrl+A` のあとに押すと、文書全体（最大 2MB）を文字列にして
   * から改行を見つけて捨てることになる。行番号の比較は木を降りるだけで済む。
   */
  function editorSelection(): string | null {
    const view = useOutlineSource().current.value?.view
    if (!view) return null
    const { from, to } = view.state.selection.main
    if (from === to || to - from > MAX_SEED_LEN) return null
    const { doc } = view.state
    if (doc.lineAt(from).number !== doc.lineAt(to).number) return null
    // 空白だけの選択も捨てる。インデントをドラッグで選んだまま押すと、入力欄が
    // 空白で埋まって結果が全部消える。
    const text = doc.sliceString(from, to)
    return text.trim() ? text : null
  }

  function openTerminal(shellOverride?: ShellType) {
    tabStore.addTerminalTab(terminalPlace(shellOverride))
  }

  function openAgentTab(command: string, title: string, cwd?: string | null) {
    const place = terminalPlace()
    tabStore.addTerminalTab({ ...place, cwd: cwd ?? place.cwd, autoStart: command, title })
  }

  function openFromTabAdd() {
    switch (settings.tabAddOpens) {
      case 'editor':
        tabStore.addBlankEditorTab()
        return
      case 'browser':
        tabStore.addBrowserTab('')
        return
      case 'agent':
        void openFirstAgent()
        return
      default:
        openTerminal()
    }
  }

  /**
   * 起動行の先頭を、**これから開くターミナルのシェル**で見つかったものから選ぶ（ターミナルに
   * 重ねて出す起動ボタンの本体と同じ並び）。最後に見ていたタブのシェルの答えを使うと、別の
   * シェルでしか見つからないコマンドを走らせる。まだ聞いていなければ先に聞く（べき等）。
   */
  async function openFirstAgent() {
    const place = terminalPlace()
    const agents = useAgentStore()
    await agents.prefetch(place.shell, place.cwd ?? '')
    const launcher = agents.launchersFor(place.shell)[0]
    const first = launcher ? launcherLines(launcher)[0] : undefined
    if (first) openAgentTab(first.command, first.label)
    else openTerminal()
  }

  return {
    quickOpen: () => projectStore.toggleQuickOpen(),
    // フォルダを選んで、登録せずに開く（#230 の一時プロジェクト）。グローバルモードの
    // ウィンドウはプロジェクトを持たないので、別ウィンドウで開く（スイッチャーの
    // 「ディレクトリを開く」と同じ判断）。
    openDirectory: () => void pickAndOpenDirectory(),
    // **表の行は引数を取らない**（`Record<AppActionId, () => void>`）が、タブの右クリック
    // メニューは相手のタブを渡す。戻り値の型が交差なので、どちらの呼び方も通る。
    registerTerminalCwd: (tab?: LiveTerminal) => void registerTerminalCwd(tab),
    // 行き先を選ぶメニューを開くだけ（#469）。移せないもの（登録せずに開いたディレクトリ）は、
    // 黙って何も起きないより理由を出す。
    moveProject: () => {
      const id = projectStore.currentProject?.id
      if (!id) return
      if (projectStore.canMoveProject(id)) openMoveProjectMenu(id)
      // 理由を言えるのは一時プロジェクトだけ（管理者のウィンドウ #138 も移せないが、
      // あちらに「登録してください」と出すと嘘になる）。
      else if (projectStore.isTransient) {
        useStatusMessageStore().show({ text: t('project.moveUnavailable'), variant: 'warn' })
      }
    },
    projectSwitcher: () => projectStore.toggleSwitcher(),
    // セッションの一覧の順で移る（#748）。一覧を持つストアはサイドバーが作るが、ここで呼んでも同じものを得る。
    nextLiveSession: () => void useLiveSessionsStore().step(1, false),
    prevLiveSession: () => void useLiveSessionsStore().step(-1, false),
    nextWaitingSession: () => void useLiveSessionsStore().step(1, true),
    previousProject: () => {
      if (!projectStore.openPreviousProject()) {
        useStatusMessageStore().show({ text: t('project.noPreviousProject'), variant: 'warn' })
      }
    },
    newTerminal: () => openTerminal(),
    restartWsl: restartWslManually,
    newFile: () => tabStore.addBlankEditorTab(),
    /**
     * **タブが尽きたら何もしない（#301）。** ウィンドウを閉じてよいかを決めるのはここでは
     * なく `App.vue` の `tabs.length` の watcher で、あちらはタブが尽きる全経路（コンテキスト
     * メニューの一括クローズ、プロセス終了による自動クローズ）を見ている。ここで閉じると、
     * 保持しているプロジェクトを失う条件が `Mod+W` にだけぶら下がる（理由は `heldIds`）。
     */
    closeTab: () => {
      if (tabStore.activeTabId) tabStore.closeTab(tabStore.activeTabId)
    },
    // `close()` は CloseRequested を経由するので、close-to-tray・実行中ターミナルの
    // 確認・セッション保存という既存の閉じる経路にそのまま乗る。
    closeWindow: () => void getCurrentWindow().close(),
    settings: () => tabStore.addSettingsTab(),
    nextTab: () => tabStore.cycleTab('next'),
    prevTab: () => tabStore.cycleTab('prev'),
    manual: () => tabStore.addManualTab(),
    openBrowser: async () => {
      const url = await promptDialog(t('browser.prompt'), 'https://', 'https://example.atlassian.net')
      const trimmed = url?.trim()
      if (!trimmed || trimmed === 'https://') return
      tabStore.addBrowserTab(normalizeWebUrl(trimmed))
    },
    shortcuts: () => shortcutsModal.toggle(),
    // エディタタブ以外では何もしない（履歴を出す対象が無い）。メニューには載せない。
    gitHistory: () => {
      const active = tabStore.activeTab
      if (active?.kind === 'editor') tabStore.addHistoryTab({ filePath: active.path, root: projectStore.activeRoot })
    },
    // キーボードマクロ（#180）。対象は今見えているエディタ（`editorSelection` と同じく
    // `useOutlineSource` の登録を借りる）。記録はエディタに届いた打鍵を拾うので、
    // パレットを閉じたらフォーカスをエディタへ戻す。
    macroRecord: () => {
      toggleMacroRecording()
      useOutlineSource().current.value?.view.focus()
    },
    macroPlay: () => {
      const view = useOutlineSource().current.value?.view
      if (!view) return
      playMacro(view)
      view.focus()
    },
    // クイック整形（#366）。種別は登録の `langId`（そのタブの種別。shebang と StatusBar の手動の
    // 上書きを含む、#456）で、右クリックとキーの入口と同じ値になる。
    format: () => {
      const src = useOutlineSource().current.value
      if (src) void runFormat(src.view, 'auto', src.langId)
    },
    // blame（#510）。表示の上書きはタブが持つので、登録された切り替えを呼ぶだけ。
    blameInline: () => useOutlineSource().current.value?.toggleBlame('inline'),
    blameGutter: () => useOutlineSource().current.value?.toggleBlame('gutter'),
    // ホスティングサービスで開く（#540）。段取りはタブの登録の先（`lib/fileLink.ts`）。
    openFileOnRemote: () => shareFileLinkOfEditor('open'),
    copyFileLink: () => shareFileLinkOfEditor('copy'),
    // macOS の ⌘Q。predefined の Quit と違い、走っているコマンドがあれば確認を挟む
    // （#178。閉じる経路と同じ確認で、ここだけ素通りすると全ウィンドウの PTY が黙って死ぬ）。
    quit: () => void confirmAndExit(),
    // 文字の大きさ（#260）。**見ているものに効かせる**: エディタのタブならエディタの、
    // それ以外（ターミナル・チャット・ログ）ならターミナルのフォント。設定画面まで
    // 行かずに変えられることが目的なので、今フォーカスしている面が対象で自然。
    fontIncrease: () => zoomFont(1),
    fontDecrease: () => zoomFont(-1),
    fontReset: () => zoomFont(0),
    // パネル（#270）。トグルなので、開いているものをもう一度選ぶと閉じる（アイコンを
    // クリックしたときと同じ挙動）。**検索だけは例外**で、キーを持つぶん「検索したい」と
    // いう意思表示に対して閉じるのは答えになっていない（#307）。
    panelFiles: () => togglePanel('files'),
    panelGit: () => togglePanel('git'),
    panelSearch: openSearch,
    panelDocker: () => togglePanel('docker'),
    panelDb: () => togglePanel('db'),
    panelTasks: () => togglePanel('tasks'),
    panelOutline: () => togglePanel('outline'),
    panelDiagnostics: () => togglePanel('diagnostics'),
    panelIssues: () => togglePanel('issues'),
    panelCi: () => togglePanel('ci'),
    panelSessions: () => togglePanel('sessions'),
    panelProjects: () => togglePanel('projects'),
    panelBrowser: () => togglePanel('browser'),
    // 失敗の通知はストア側（`setError`）。入口ごとに書くと、どれかが漏れる。
    gitFetch: () => void useGitStore().fetchRemote(),
    gitPull: () => void useGitStore().pull(),
    gitPush: () => void useGitStore().push(),
    gitRefresh: () => void useGitStore().refreshAll(),
    // ダイアログは App.vue に 1 つ（#478）。入口はステータスバーのメニューとここ。
    createWorktree: () => useWorktreeStore().openCreateDialog(),
    diagnosticsRun: () => void useDiagnosticsStore().run(),
    // 作業領域の分割（#308）。開いたときに何を右へ出すかまでストアが決める。
    toggleSplit: () => tabStore.toggleSplit(),
    /** 打鍵の行き先を反対のペインへ渡す。分割していなければ何もしない。 */
    focusOtherPane: () => tabStore.focusOtherPane(),
    /** 見ているタブを反対のペインへ送る。分割していなければ、これが分割の入口になる。 */
    moveTabToOtherPane: () => tabStore.moveTabToOtherPane(),
    openTerminal,
    openAgentTab,
    openFromTabAdd,
    terminalPlace,
    selectTabByDigit: (digit: string) => {
      // フォーカスのあるペインの中で数える（#308）。両ペインを合わせた並びだと、
      // 画面の「左から n 番目」と一致しない。
      const list = tabStore.focusedTabs
      const index = digit === '9' ? list.length - 1 : Number(digit) - 1
      const tab = list[index]
      if (tab) tabStore.setActiveTab(tab.id)
    },
  }
}
