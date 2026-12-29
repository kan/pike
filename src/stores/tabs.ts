import { getCurrentWindow } from '@tauri-apps/api/window'
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { confirmDialog } from '../composables/useConfirmDialog'
import { ptyRouter } from '../composables/usePtyRouter'
import { t } from '../i18n'
import { type AgentSessionRef, respawnCommandFor } from '../lib/agents'
import { displayHost, formatLineRange } from '../lib/format'
import { MANUAL_INDEX } from '../lib/manual'
import { basename, normalizeSep, toRelativePath } from '../lib/paths'
import type { ProgramAlert, ProgramRecord } from '../lib/programStatus'
import { ptyIsBusy, ptyKill, waitSignalByPath } from '../lib/tauri'
import { markTerminalHandedOff, stashIncomingTerminal, type TerminalScreen } from '../lib/terminalHandoff'
import { windowFocused } from '../lib/window'
import type { GitLogEntry } from '../types/git'
import type { LastSession, SessionTabDef } from '../types/project'
import type {
  AgentRun,
  BrowserTab,
  CommitTab,
  DbTab,
  DiffTab,
  DockerLogsTab,
  EditorTab,
  HistoryTab,
  IssueTab,
  ManualTab,
  PaneId,
  PdfTab,
  PreviewTab,
  SettingsTab,
  ShellType,
  Tab,
  TabOwner,
  TerminalExit,
  TerminalTab,
} from '../types/tab'
import {
  canReorderTabs,
  findDbTab,
  isAgentWaiting,
  isProbeableTerminal,
  isSingletonTab,
  isUnsavedEditor,
  PANES,
} from '../types/tab'

/** ストアが持っているエディタのタブ（持ち主と置き場の欄を含む）。 */
type OpenEditorTab = Extract<Tab, { kind: 'editor' }>

let counter = 0

function genId(): string {
  return `tab-${Date.now()}-${++counter}`
}

/** ペインごとに選んでいるタブ（#308）。分割していないあいだ `right` は使わない。 */
type PaneSelection = Record<PaneId, string | null>

function emptySelection(): PaneSelection {
  return { left: null, right: null }
}

/** 別のウィンドウへ運ぶ、プロジェクト 1 つぶんのタブ（#469）。 */
export interface MovedTabs {
  tabs: Tab[]
  /** ペインごとに選んでいたタブ。一度も見せていないプロジェクトでは null。 */
  selection: PaneSelection | null
  /** 右のペインにタブを置いていたか（移動先でも分割を立てる）。 */
  split: boolean
  /** チラ見の対象（#319）。 */
  lastTerminalId: string | null
}

/** ウィンドウのあいだを渡る荷物（#469）。Rust は中身を読まずに預かる。 */
export interface MovedProject extends MovedTabs {
  id: string
  /** ターミナルのタブ id（移動元での id）→ 画面。書き出せなければ null。 */
  screens: Record<string, TerminalScreen | null>
}

export const useTabStore = defineStore('tabs', () => {
  /**
   * このウィンドウが持つ**全プロジェクトぶん**のタブ（#264）。プロジェクトを切り替えても
   * 捨てず、`ownerProjectId` で出し分ける。id から 1 つ引く用途はこちらを見る（タブの
   * コンポーネントは自分の id で引くので、パーク中でも中身は生きたまま動く）。
   */
  const tabs = ref<Tab[]>([])
  // Most recently activated terminal tab — the default target for "send to
  // terminal" actions triggered from non-terminal tabs (editor, diagnostics).
  const lastTerminalId = ref<string | null>(null)
  /**
   * プロジェクト → そこで最後に選んでいたターミナル（#319 のチラ見の対象）。
   *
   * **`lastTerminalId` とは別の問い。** あちらは「今このウィンドウで注入する先」で、
   * フォーカス基準（doc は下の watcher にある）。こちらは「そのプロジェクトで何が
   * 動いていたか」なので、エディタを開いて離れていても覚えている必要がある。
   *
   * **素の `Map`**（`activeByProject` と同じ）。読むのは `terminalForProject` だけで、
   * そこは呼ばれた時点の値を返す関数なので、reactive にしても誰も購読しない。
   */
  const lastTerminalByProject = new Map<string, string>()

  /** 今このウィンドウが見せているプロジェクト。空文字はグローバルモード。 */
  const ownerProjectId = ref('')

  /** 右のペインを出しているか（#308）。既定は分割なし。 */
  const split = ref(false)
  /**
   * キーボードの操作が向かうペイン。新しく開いたタブもここに入る（VS Code と同じ）。
   * 分割していないあいだは常に `left`。
   */
  const focusedPane = ref<PaneId>('left')
  /**
   * ペインごとに選んでいるタブ。分割していないあいだ `right` は使わない。
   *
   * **読むときは `activeInPane` / `isTabVisible` / `isTabFocused` を通すこと。** これを
   * 公開しているのは Pinia の state に載せるためで、**外から読ませるためではない**:
   * setup store が state に載せるのは `return` に含めた ref だけ（computed は載らない）で、
   * `App.vue` のセッション保存はその deep watch（`$subscribe`）で発火する。ここを外すと、
   * タブを切り替えても保存が走らない状態に戻る（`activeTabId` は computed なので、
   * あちらだけでは観測できない）。
   */
  const activeByPane = ref<PaneSelection>({ left: null, right: null })
  /** プロジェクトごとの最後の選択（ペインごと）。切り替えて戻ったとき同じタブに戻す。 */
  const activeByProject = new Map<string, PaneSelection>()

  /**
   * そのタブが実際に描かれるペイン（#308）。**`tab.pane` を直に読まないこと**: 分割して
   * いないあいだは右に置いたままのタブも左に出るので、解釈はここ 1 箇所に置く。
   */
  function paneOf(tab: Tab | null | undefined): PaneId {
    return split.value && tab?.pane === 'right' ? 'right' : 'left'
  }

  function otherPane(pane: PaneId): PaneId {
    return pane === 'left' ? 'right' : 'left'
  }

  /**
   * そのペインの選択を選び直す（#308）。**望みのタブが今そのペインに居ればそれ、
   * 居なければ末尾**。タブが消えたり移ったりする経路（閉じる・移す・切り替える・
   * 復元する）が全部ここを通るので、落とし先の規則が 1 つで済む。
   *
   * **閉じたときだけは別**（`closeTab`）。あちらは「閉じた位置の隣」を選ぶので、
   * 末尾に落とすこの規則とは違う。
   */
  function reselect(pane: PaneId, wanted: string | null = activeByPane.value[pane]) {
    const list = tabsIn(pane)
    activeByPane.value[pane] = list.some((t) => t.id === wanted) ? wanted : (list[list.length - 1]?.id ?? null)
  }

  /**
   * 打鍵の行き先を空のペインに置いたままにしない（#308）。**選択を配り直した経路は
   * 必ず通すこと**（プロジェクトの切り替えとセッションの復元）: 空のペインにフォーカスが
   * 載ると `activeTabId` が null になり、`Ctrl+W` も `Ctrl+Tab` も `Ctrl+1`〜`9` も
   * 無反応になる（画面の半分が空表示のまま、キーボードからは何も起きない）。
   */
  function focusPaneWithTabs() {
    const other = otherPane(focusedPane.value)
    if (!activeByPane.value[focusedPane.value] && activeByPane.value[other]) {
      focusedPane.value = other
    }
  }

  /**
   * タブバーとナビゲーションが見る一覧（#264）。**中身の描画はここを使わない**:
   * `TabPane` は `tabs` 全部をマウントしたまま `v-show` で出し分けているので、パークした
   * タブは「タブバーに出ない非アクティブタブ」になる。だから xterm もスクロールバックも
   * エージェントのセッションも、切り替えているあいだ生き続ける。
   *
   * **固定タブを先頭へ寄せる（#305）。** ブラウザの固定タブと同じで、留めたものは左端に
   * 集まる。並べ替えはここ 1 箇所で、`tabs` の順（＝作った順）は動かさない。
   *
   * **表示の都合ではなく、この一覧の順そのものを変える。** タブバーだけ並べ替えると、
   * `Ctrl+1`〜`9` やタブ移動、溢れたタブの一覧、セッションの書き出しが別の順を見ることに
   * なり、「左から n 番目」が画面と食い違う。グループ内は元の順のままなので、ドラッグでの
   * 並べ替えはそのまま効く。
   *
   * **2 つに分けた側を先に作り、それを繋いで `visibleTabs` にする。** タブバーは同じ境目で
   * 2 つの列に分けて描くので、あちらで濾し直すと同じ述語が 2 箇所に出るうえ、「先頭が
   * ピン留め」という不変条件がコメントでしか支えられなくなる。
   */
  const groupedTabs = computed(() => {
    const empty = () => ({ pinned: [] as Tab[], unpinned: [] as Tab[] })
    const groups: Record<PaneId, { pinned: Tab[]; unpinned: Tab[] }> = { left: empty(), right: empty() }
    for (const t of tabs.value) {
      if (t.projectId != null && t.projectId !== ownerProjectId.value) continue
      const group = groups[paneOf(t)]
      ;(t.pinned ? group.pinned : group.unpinned).push(t)
    }
    return groups
  })

  /**
   * 1 つのペインが持つタブ（#308）。タブバーはこれを 2 つの列に分けて描く。
   *
   * 分割していないときの `left` は分割前の `visibleTabs` と同じもので、`right` は空。
   * ペインを意識しない読み手（セッションの書き出し、一括クローズの母集合）は
   * 従来どおり `visibleTabs` を見る。
   */
  function pinnedTabsIn(pane: PaneId): Tab[] {
    return groupedTabs.value[pane].pinned
  }
  function unpinnedTabsIn(pane: PaneId): Tab[] {
    return groupedTabs.value[pane].unpinned
  }
  function tabsIn(pane: PaneId): Tab[] {
    return [...groupedTabs.value[pane].pinned, ...groupedTabs.value[pane].unpinned]
  }

  /** このプロジェクトの見えているタブ全部（両ペイン）。左 → 右の順。 */
  const visibleTabs = computed(() => [...tabsIn('left'), ...tabsIn('right')])
  /** フォーカスのあるペインのタブ。ナビゲーション（`Ctrl+1`〜`9`・タブ移動）の母集合。 */
  const focusedTabs = computed(() => tabsIn(focusedPane.value))

  /**
   * タブを持っているプロジェクトの id。**並びは最初のタブができた順**（＝`tabs` の並び）で、
   * 今どれを見せているかでは変わらない。切替チップの並びがこれなので、選ぶたびに順が
   * 入れ替わると狙って押せなくなる。
   */
  const projectIdsWithTabs = computed(() => [
    ...new Set(tabs.value.map((t) => t.projectId).filter((id): id is string => !!id)),
  ])

  /**
   * フォーカスのあるペインで選んでいるタブ（#308 で意味が変わった名前）。
   *
   * **代入すると、そのタブのあるペインへフォーカスが移る。** タブを開く 12 経路が
   * ここへ書くので、「開いたタブが見えて、そこが操作対象になる」がそのまま保たれる。
   * ペインを指定して開きたいときは、先に `moveTabToPane` で置き場を決めてから選ぶ。
   */
  const activeTabId = computed<string | null>({
    get: () => activeByPane.value[focusedPane.value],
    set: (id) => {
      if (id == null) {
        activeByPane.value[focusedPane.value] = null
        return
      }
      const pane = paneOf(tabs.value.find((t) => t.id === id))
      focusedPane.value = pane
      activeByPane.value[pane] = id
    },
  })

  /**
   * どちらかのペインで表示されているか（#308）。**タブのコンポーネントが「自分は
   * 描かれているか」を聞くのはこちら**（xterm の fit、PTY のリサイズ、再描画）。
   * 分割すると「見えている」タブが 2 枚になるので、`activeTabId` との比較では
   * 隠れていないほうが 0×0 のまま測られる。
   */
  function isTabVisible(id: string): boolean {
    if (activeByPane.value.left === id) return true
    return split.value && activeByPane.value.right === id
  }

  /**
   * フォーカスのあるペインで選ばれているか（#308）。**キーボードと結び付くもの**
   * （初期フォーカス、IME の退避、StatusBar のカーソル情報、アウトラインの登録）は
   * こちらを見る。見えているタブは 2 枚あっても、打鍵の行き先は 1 つしかない。
   */
  function isTabFocused(id: string): boolean {
    return activeTabId.value === id
  }

  /**
   * そのペインで選んでいるタブ（#308）。タブバーの強調とスクロールの追従が読む。
   * **`activeTabId` を読まないこと**: フォーカスの無いペインのバーまで「選択なし」に
   * なり、そちらのタブがどれも強調されなくなる。
   */
  function activeInPane(pane: PaneId): string | null {
    return activeByPane.value[pane]
  }

  const activeTab = computed(() => tabs.value.find((t) => t.id === activeTabId.value) ?? null)

  /**
   * タブを足す唯一の入口。**所有プロジェクトはここで付ける**（#264）: 作る側 12 箇所に
   * 書かせると、種別を増やしたときの付け忘れが「切り替えても消えないタブ」として出る。
   * シングルトン（設定・エージェント状態・マニュアル）はウィンドウに 1 つなので
   * プロジェクトに属させない（属させると「プロジェクトごとに 1 つ」になる）。
   */
  function pushTab(tab: Tab) {
    tabs.value.push({
      ...tab,
      // 渡されるのは `pike run`（#787）だけ。呼び出し元のターミナルと同じ持ち主にする。
      projectId: isSingletonTab(tab.kind) ? null : (tab.projectId ?? ownerProjectId.value),
      // 置き場も同じ理由でここで決める（#308）。開いたタブはフォーカスのあるペインに入る。
      pane: tab.pane ?? focusedPane.value,
    })
  }

  /**
   * あるプロジェクトのタブ全部（見せていないものも含む）。**`tabs` を直に濾す読み手を
   * ストアの外に増やさないための口**（#469 の移動が、運ぶ前の確認に使う）。
   */
  function tabsOfProject(id: string): Tab[] {
    return tabs.value.filter((t) => t.projectId === id)
  }

  /** そのプロジェクトのタブを既に持っているか（＝切り替えても復元が要らない）。 */
  function hasTabsFor(id: string): boolean {
    return tabs.value.some((t) => t.projectId === id)
  }

  /**
   * 見せるプロジェクトを差し替える（#264）。タブは消さない。
   *
   * **復元の要否はここから返さない**: 返すと「先に切り替えないと分からない」ことになり、
   * あとから問い直せない。呼び出し側は `hasTabsFor` で先に決める。
   */
  function setOwnerProject(id: string) {
    activeByProject.set(ownerProjectId.value, { ...activeByPane.value })
    ownerProjectId.value = id
    const remembered = activeByProject.get(id) ?? emptySelection()
    // **ペインごとに選び直す**（#308）。片方だけタブを持つプロジェクトがあるので、
    // 覚えていた側が空でも、もう片方の選択を巻き込まない。
    for (const pane of PANES) reselect(pane, remembered[pane])
    focusPaneWithTabs()
  }

  function addTerminalTab(options?: {
    id?: string
    title?: string
    pinned?: boolean
    autoStart?: string
    closeOnExit?: boolean
    keepOnError?: boolean
    cwd?: string
    shell?: ShellType
    /** 置き場（#308）。省略＝フォーカスのあるペイン。セッションの復元が使う。 */
    pane?: PaneId
    /** セッションの復元で、今回だけ `autoStart` の代わりに走らせるもの（#437）。 */
    restore?: TerminalTab['restore']
    /** 持ち主。省略＝今見せているプロジェクト。 */
    projectId?: string | null
    pikeRun?: boolean
    attachId?: string
    returnTo?: string
    /** 選ばずに足す（見ているタブもフォーカスも動かさない）。 */
    background?: boolean
  }): string {
    const id = options?.id ?? genId()
    pushTab({
      id,
      pane: options?.pane,
      projectId: options?.projectId,
      pikeRun: options?.pikeRun,
      attachId: options?.attachId,
      returnTo: options?.returnTo,
      restore: options?.restore,
      kind: 'terminal',
      title: options?.title ?? 'Shell',
      pinned: options?.pinned ?? false,
      ptyId: null,
      autoStart: options?.autoStart,
      closeOnExit: options?.closeOnExit,
      keepOnError: options?.keepOnError,
      cwd: options?.cwd,
      shell: options?.shell,
    })
    if (!options?.background) activeTabId.value = id
    return id
  }

  // Completion callbacks registered by runCommandTab, keyed by tab id. Fired
  // (once) by reportExit so callers never have to know how a terminal tab
  // records its exit.
  const exitHandlers = new Map<string, (exit: TerminalExit) => void>()

  /** 終わりを待っている呼び出し側に 1 回だけ伝える。**タブを一覧から外す経路は必ず通す**。 */
  function settleExit(id: string, exit: TerminalExit) {
    const handler = exitHandlers.get(id)
    exitHandlers.delete(id)
    handler?.(exit)
  }

  /** Run a one-off command in a terminal tab: title == command by default, the
   *  shell exits when the command does, and the tab closes with it. The shared
   *  "run this command" contract for the task runner, docker compose and project
   *  clone. `keepOnError` holds the tab open when the command fails, so the
   *  error stays readable. `onExit` fires with the command's exit code, or with
   *  -1 if the shell never started or the tab is closed first. */
  function runCommandTab(
    command: string,
    cwd: string | undefined,
    shell: ShellType,
    opts?: { title?: string; keepOnError?: boolean; onExit?: (code: number) => void },
  ): string {
    const id = addTerminalTab({
      title: opts?.title ?? command,
      autoStart: command,
      closeOnExit: true,
      keepOnError: opts?.keepOnError,
      cwd,
      shell,
    })
    const onExit = opts?.onExit
    if (onExit) {
      exitHandlers.set(id, (exit) => {
        // 渡した先でプロセスは続いているので、終わったことにはしない。
        if (exit !== 'moved') onExit(typeof exit === 'number' ? exit : -1)
      })
    }
    return id
  }

  /**
   * ターミナル `caller` から頼まれたコマンドを走らせる（`pike run`、#787）。`runCommandTab` と
   * 違い、**打鍵の行き先を動かさない**: 頼んだのは走っているプログラムで、利用者はその横で
   * 別のことを打っているかもしれない。
   *
   * 置き場は、呼び出し元が左のペインに見えていて、打鍵の行き先も左なら右のペイン（分割して
   * いなければ開く）。それ以外（呼び出し元が隠れている・右にある、利用者が右で作業している）は、
   * 呼び出し元と同じペインに選ばずに足す。気付かせるのは呼び出し側（`usePikeRun`）。
   */
  function runCommandBeside(
    caller: Tab,
    command: string,
    cwd: string,
    shell: ShellType,
    onExit: (exit: TerminalExit) => void,
  ): string {
    const beside = isTabVisible(caller.id) && paneOf(caller) === 'left' && focusedPane.value === 'left'
    if (beside && !split.value) openEmptyRight()
    const id = addTerminalTab({
      title: command,
      autoStart: command,
      closeOnExit: true,
      keepOnError: true,
      pikeRun: true,
      returnTo: (beside && activeByPane.value.right) || undefined,
      cwd,
      shell,
      projectId: caller.projectId,
      pane: beside ? 'right' : (caller.pane ?? 'left'),
      background: true,
    })
    exitHandlers.set(id, onExit)
    if (beside) activeByPane.value.right = id
    return id
  }

  /** Record a terminal's exit code (a failed spawn shows as -1) and notify any waiter. */
  function reportExit(id: string, exit: number | 'spawn') {
    const tab = tabs.value.find((t) => t.id === id)
    if (tab?.kind === 'terminal') {
      tab.exitCode = exit === 'spawn' ? -1 : exit
      // シェルごと終わったら、エージェントのセッションも無い（#437。`session.end` の
      // 知らせは、kill された claude からは届かないことがある）。
      tab.agentRun = undefined
    }
    settleExit(id, exit)
  }

  /**
   * Terminals in `list` that still have a process other than the shell running.
   * Tabs whose shell already exited are skipped, and a failing probe reports
   * "not busy" so a broken check never blocks closing (see `pty_is_busy`).   */
  async function busyTerminals(list: Tab[]): Promise<TerminalTab[]> {
    const candidates = list.filter(isProbeableTerminal)
    const flags = await Promise.all(candidates.map((t) => ptyIsBusy(t.ptyId).catch(() => false)))
    return candidates.filter((_, i) => flags[i])
  }

  /**
   * Ask before killing terminals that are still running something (#178).
   * Returns false only when the user declines. Shared by every path that tears
   * terminals down: closing a tab, closing many, and closing the window.
   *
   * プロジェクトの切り替えはもう聞かない（#264。タブを閉じないので、聞くことが無い）。
   */
  async function confirmBusyTerminals(list: Tab[]): Promise<boolean> {
    const busy = await busyTerminals(list)
    if (busy.length === 0) return true
    const names = busy.map((t) => t.title).join(', ')
    const msg =
      busy.length === 1
        ? t('confirm.terminalBusyClose', { name: names })
        : t('confirm.terminalBusyCloseMulti', { count: busy.length, names })
    return confirmDialog(msg)
  }

  async function closeTab(id: string) {
    const idx = tabs.value.findIndex((t) => t.id === id)
    if (idx === -1) return
    // 次にどれを出すかは**そのペインの並びの中の位置**で決める（#264 / #308）。`tabs` の
    // 位置は他プロジェクトのタブを含み、両ペインを合わせた並びは反対側へ飛びうる。
    const pane = paneOf(tabs.value[idx])
    const paneIdx = tabsIn(pane).findIndex((t) => t.id === id)
    if (tabs.value[idx].pinned) return

    // Confirm close if editor tab has unsaved changes (title ends with *)
    const tab = tabs.value[idx]
    if (isUnsavedEditor(tab)) {
      if (!(await confirmDialog(t('confirm.unsavedClose', { name: tab.title.slice(0, -2) })))) {
        return
      }
    }

    // Confirm close if a command is still running in the terminal (#178)
    if (!(await confirmBusyTerminals([tab]))) return

    // Kill PTY session before removing tab to prevent wsl.exe process leaks
    if (tab.kind === 'terminal' && tab.ptyId) {
      ptyRouter.unregister(tab.ptyId)
      await ptyKill(tab.ptyId).catch(() => {})
    }

    const hadRight = rightHasTabs()
    tabs.value.splice(idx, 1)
    untitledContent.delete(id)
    // Closing before the command finished still resolves the waiter, so nothing
    // waits on a gone tab.
    settleExit(id, 'closed')

    if (tab.kind === 'editor') {
      await signalWaitAndCloseWindow(tab.path)
    }

    if (activeByPane.value[pane] === id) {
      // **見えているタブから選ぶ**（#264）。全体から拾うと、パーク中の別プロジェクトの
      // タブがアクティブになり、タブバーは空なのに中身だけ出ている状態になる。
      //
      // **`activeTabId` ではなくペインの選択に書く**（#308）。フォーカスの無いペインの
      // タブを閉じただけで打鍵の行き先が動くと、閉じたのとは別の場所へ文字が入る。
      const list = tabsIn(pane)
      const back = tab.kind === 'terminal' && list.find((t) => t.id === tab.returnTo)
      activeByPane.value[pane] = (back || list[Math.min(paneIdx, list.length - 1)])?.id ?? null
    }
    collapseIfRightEmptied(hadRight)
  }

  async function clearAllTabs() {
    const kills = tabs.value
      .filter((t): t is TerminalTab & { ptyId: string } => t.kind === 'terminal' && !!t.ptyId)
      .map((t) => {
        ptyRouter.unregister(t.ptyId)
        return ptyKill(t.ptyId).catch(() => {})
      })
    await Promise.allSettled(kills)
    untitledContent.clear()
    tabs.value = []
    activeByPane.value = emptySelection()
  }

  /**
   * 見えるようになったターミナルの「気付いていない」印を下ろす（ベル由来の
   * `hasActivity` と、入力待ちの `awaitingInput` #265）。どちらも「まだ見ていない」
   * ことを言う印なので、そのタブを見た時点で役目が終わる。
   *
   * **キーはペインごとの選択で、`activeTabId` ではない。** 分割していると、フォーカスの
   * 無い側で選ばれたタブは `activeTabId` に現れないのに画面には出ている（タブバーの
   * 強調も `activeInPane` 基準）。あちらを契機にすると、ドットは `active` で隠れている
   * のに印が残り、あとでそのペインで別のタブを選んだ瞬間に古いドットが出る（#265 の
   * 印では、プロジェクト側のドットが消えないまま次の知らせまで抑止される）。
   */
  watch(
    () => PANES.map((p) => activeByPane.value[p]),
    (ids) => {
      for (const id of ids) if (id) clearTabMarks(id)
    },
  )

  /**
   * ウィンドウが前に出たときも下ろす（#265）。**選択が変わらないままフォーカスだけ
   * 戻る経路がある**（同じタブを見たまま alt-tab で戻る）ので、上の watcher だけだと
   * そこで印が残る。
   *
   * 残ると実害がある: 入力待ちの印は「もう知らせた」の意味も兼ねているので、立った
   * ままだと**同じターンの 2 回目以降の入力待ちが知らされない**（`Stop` はターンの
   * 終わりにしか来ない）。権限の確認が続けて出るのはこの機能の主目的なので、そこが
   * 黙るのはいちばん困る形。
   */
  watch(windowFocused, (focused) => {
    if (!focused) return
    for (const pane of PANES) {
      const id = activeByPane.value[pane]
      if (id) clearTabMarks(id)
    }
  })

  /** 「まだ見ていない」印を全部下ろす。**印を足すときはここにも 1 行。** */
  function clearTabMarks(tabId: string) {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (tab?.kind !== 'terminal') return
    tab.hasActivity = false
    tab.awaitingInput = false
    tab.programAlert = undefined
  }

  /**
   * 入力待ちの印を全部下ろす（#265）。知らせを「オフ」にしたときの後始末で、印は
   * 立てた本人（`useAgentNotice`）が消す。**`hasActivity` は触らない**（あちらは
   * ベル由来で、この設定とは無関係）。
   */
  function clearAllAwaiting() {
    for (const tab of tabs.value) {
      if (tab.kind === 'terminal') tab.awaitingInput = false
    }
  }

  // 注入先（`lastTerminalId`）は「直近アクティブなターミナル」で、**本当にフォーカス
  // 基準の問い**なので、こちらは `activeTabId` のまま。**チラ見の対象（#319）は同じ
  // 契機で更新するが、値はプロジェクトごとに分けて持つ**（上の doc）。
  watch(activeTabId, (newId) => {
    const tab = newId ? tabs.value.find((t) => t.id === newId) : null
    if (tab?.kind !== 'terminal') return
    lastTerminalId.value = tab.id
    if (tab.projectId) lastTerminalByProject.set(tab.projectId, tab.id)
  })

  /**
   * そのプロジェクトでチラ見するターミナル（#319）。
   *
   * **実在は読むときに確かめる**（`lastTerminalId` と同じ流儀）。閉じられたタブが表に
   * 残っても、ここで落ちて次の候補へ回るので、閉じる側に後始末を足さなくてよい。
   * 覚えていたものが無ければ、そのプロジェクトのターミナルのどれかを返す（一度も選ばず
   * 復元しただけのプロジェクトでも、動いているものが見える）。
   */
  function terminalForProject(projectId: string): string | null {
    const isLive = (id: string | undefined) =>
      !!id && tabs.value.some((t) => t.id === id && t.kind === 'terminal' && t.projectId === projectId)
    const remembered = lastTerminalByProject.get(projectId)
    if (isLive(remembered)) return remembered ?? null
    return tabs.value.find((t) => t.kind === 'terminal' && t.projectId === projectId)?.id ?? null
  }

  function setActiveTab(id: string) {
    // 実在の確認とペインの解決で `tabs` を 2 度舐めない（#308。パーク中の他プロジェクトの
    // タブも含む配列なので、切り替えのたびに 2 周するのは無駄）。
    const tab = tabs.value.find((t) => t.id === id)
    if (!tab) return
    focusedPane.value = paneOf(tab)
    activeByPane.value[focusedPane.value] = id
  }

  /**
   * ターミナルを選び、DOM のフォーカスまで渡す（#355）。文字列を流し込んだ側
   * （`useTerminalInject`）が使う。
   *
   * **`setActiveTab` だけでは足りない。** `TerminalTab` が xterm を focus するのは
   * 「打鍵の行き先になった」瞬間の watcher なので、**既にそのタブが選ばれていれば
   * 発火しない**。issue パネルの 🤖 を押したときがまさにそれで、文字列は届くのに
   * フォーカスは押したボタンに残る。
   */
  function focusTerminal(id: string) {
    const tab = tabs.value.find((t) => t.id === id)
    if (tab?.kind !== 'terminal') return
    setActiveTab(id)
    tab.focusRequested = Date.now()
  }

  function setPtyId(tabId: string, ptyId: string) {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (tab && tab.kind === 'terminal') {
      tab.ptyId = ptyId
    }
  }

  function markTabActivity(tabId: string) {
    if (activeTabId.value === tabId) return
    const tab = tabs.value.find((t) => t.id === tabId)
    if (tab?.kind !== 'terminal') return
    if (tab.hasActivity) return
    tab.hasActivity = true
  }

  /**
   * pty id からターミナルタブを引く（#265）。知らせが持っているのは `PIKE_PTY_ID` だけで、
   * タブ id は Pike の中にしかない。
   *
   * **`tabs` を見る**（`visibleTabs` ではない）。#264 でタブは切り替えても生きているので、
   * 見えていないプロジェクトのエージェントも答えを待ちうる —— むしろそれが、プロジェクト
   * 単位の印（`awaitingProjectIds`）が要る理由。
   */
  function terminalByPty(ptyId: string): (TerminalTab & TabOwner) | null {
    return tabs.value.find((t): t is TerminalTab & TabOwner => t.kind === 'terminal' && t.ptyId === ptyId) ?? null
  }

  /** エージェントの入力待ちの印を立てる / 下ろす（#265）。 */
  function markTabAwaiting(tabId: string, awaiting: boolean) {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (tab?.kind !== 'terminal') return
    tab.awaitingInput = awaiting
  }

  /** エージェントのセッションの状態を置く / 下ろす（#437）。 */
  function setAgentRun(tabId: string, run: AgentRun | undefined) {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (tab?.kind !== 'terminal') return
    tab.agentRun = run
  }

  /** id でターミナルのタブを引く（`terminalByPty` の id 版）。 */
  function terminalById(tabId: string): (TerminalTab & TabOwner) | null {
    return tabs.value.find((t): t is TerminalTab & TabOwner => t.kind === 'terminal' && t.id === tabId) ?? null
  }

  /** OSC 7501 の状態と「まだ見ていない」印を置く（#711。`useProgramStatus`）。 */
  function setProgramStatus(tabId: string, status: ProgramRecord | undefined, alert: ProgramAlert | undefined) {
    const tab = terminalById(tabId)
    if (!tab) return
    tab.programStatus = status
    tab.programAlert = alert
  }

  /** ターミナルのボタンから走らせたエージェントの起動行を覚える（#673。`TerminalTab.launchedCommand`）。 */
  function setLaunchedCommand(tabId: string, command: string) {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (tab?.kind !== 'terminal') return
    tab.launchedCommand = command
    tab.agentLeft = false
  }

  /** 利用者がエージェントを自分で抜けたかを覚える（#769。`TerminalTab.agentLeft`）。 */
  function setAgentLeft(tabId: string, left: boolean) {
    const tab = terminalById(tabId)
    if (!tab) return
    tab.agentLeft = left
    // 抜けたエージェントの起動行は、もう「いま動いているもの」ではない。
    if (left) tab.launchedCommand = undefined
  }

  /**
   * 止まったターミナルを、同じタブのまま新しいシェルで開き直す（#769。WSL の再起動のあと）。
   * エージェントのタブは続きから再開する（`respawnCommandFor`）。
   *
   * **1 回きりのコマンドのタブ（`closeOnExit`）は開き直さない。** タスクや clone を、頼まれて
   * いないのにもう一度走らせることになる。
   */
  function respawnTerminal(tabId: string) {
    const tab = terminalById(tabId)
    if (!tab || tab.closeOnExit) return
    tab.restore = respawnCommandFor(tab)
    tab.ptyId = null
    tab.exitCode = undefined
    tab.agentRun = undefined
    tab.programStatus = undefined
    tab.programAlert = undefined
    tab.awaitingInput = undefined
    tab.respawns = (tab.respawns ?? 0) + 1
  }

  /**
   * 復元で再開するセッションを覚える / 忘れる（#437。`TerminalTab.agentSession`）。
   * **再開の途中だという印（`restore.session`）もここで下ろす**: 相手が決まった時点で、
   * 「これから再開する」は済んでいる。
   */
  function setAgentSession(tabId: string, session: AgentSessionRef | undefined) {
    const tab = tabs.value.find((t) => t.id === tabId)
    if (tab?.kind !== 'terminal') return
    tab.agentSession = session
    if (tab.restore) tab.restore.session = undefined
  }

  /**
   * 入力待ちのタブを持つプロジェクト（#265）。`ProjectSelect` の緑のドットと、入力待ちだけに
   * 絞る切り替え（#751）はこれを読む。
   *
   * **数えるのは「答えるまで」**（`isAgentWaiting`。まだ見ていない印 `awaitingInput` と、
   * mod が報告する待ち `agentRun.phase`）。見ただけで下りる印だけを数えると、入力待ちの画面を
   * 一度見てから別のプロジェクトへ移ったとき、答えていないのに一覧から消える（#751 の利用者の判断）。
   *
   * **印はタブが持ち、これは集約**なので、「消す」処理を別に持たない（答えるかシェルが
   * 終われば下りる）。消え残りが出ないのはそのため。
   */
  const awaitingProjectIds = computed(() => {
    const ids = new Set<string>()
    for (const t of tabs.value) {
      if (t.kind === 'terminal' && isAgentWaiting(t) && t.projectId) ids.add(t.projectId)
    }
    return ids
  })

  function addEditorTab(options: {
    path: string
    readOnly?: boolean
    initialContent?: string
    titleSuffix?: string
    initialLine?: number
    initialViewMode?: EditorTab['initialViewMode']
    reload?: boolean
    /** 置き場（#308）。省略＝フォーカスのあるペイン。既にあるタブの置き場は動かさない。 */
    pane?: PaneId
  }): string {
    if (!options.initialContent) {
      const existing = findFileEditor(options.path)
      if (existing) {
        if (options.initialLine) {
          existing.initialLine = options.initialLine
        }
        if (options.reload) {
          existing.reloadRequested = Date.now()
        }
        activeTabId.value = existing.id
        return existing.id
      }
    }
    const id = genId()
    const fileName = basename(options.path) + (options.titleSuffix ?? '')
    pushTab({
      id,
      kind: 'editor',
      title: fileName,
      pinned: false,
      path: options.path,
      readOnly: options.readOnly,
      initialContent: options.initialContent,
      initialLine: options.initialLine,
      initialViewMode: options.initialViewMode,
      pane: options.pane,
    })
    activeTabId.value = id
    return id
  }

  /**
   * そのファイルを開いている（読み取り専用でない）エディタのタブ。Separator-insensitive:
   * the same file can be requested with `/` (git output) and `\` (file tree) on Windows —
   * never open it twice.
   */
  function findFileEditor(path: string): OpenEditorTab | undefined {
    const wanted = normalizeSep(path)
    return tabs.value.find(
      (t): t is OpenEditorTab => t.kind === 'editor' && normalizeSep(t.path) === wanted && !t.readOnly,
    )
  }

  /**
   * ペインごとに最後に選んだエディタのタブ（#746）。鍵はプロジェクトとペインの組で、
   * 保持中のプロジェクトのぶんも残す（切り替えて戻ったときに同じタブを開き直し先にする）。
   * 閉じたタブの id が残っても、読む側（`editorTabToReuse`）が実在を確かめて落とす。
   */
  const lastEditorByPane = new Map<string, string>()
  const lastEditorKey = (pane: PaneId) => `${ownerProjectId.value}\n${pane}`

  watch(
    () => PANES.map((p) => activeByPane.value[p]),
    (ids) => {
      ids.forEach((id, i) => {
        if (id && tabs.value.find((t) => t.id === id)?.kind === 'editor') {
          lastEditorByPane.set(lastEditorKey(PANES[i]), id)
        }
      })
    },
  )

  /**
   * ファイルを開くときに開き直してよいエディタのタブ（#746。設定 `editorOpenIn` が `reuse` の
   * とき `openPathInTab` が聞く）。**フォーカスのあるペインで最後に選んだエディタのタブ**で、
   * 今選んでいるタブがターミナルなどでも、そのペインのエディタのタブを探す。
   *
   * 次のときは null を返し、新しいタブで開かせる:
   * - そのファイルを既に開いているタブがある（今までどおりそのタブへ切り替える）
   * - 未保存の変更がある（`isUnsavedEditor`。大きなファイルビューアの入力欄の書きかけと、
   *   送っている途中の編集も `LargeFileViewer` の `dirty` から `*` に写っている）
   * - 固定タブ・読み取り専用（リビジョンのファイル）・無題のバッファ・中身を渡して作ったタブ
   *   （ファイルから読み直せないもの）
   *
   * `--wait` で待たれているかはここでは見ない（Rust に聞く非同期の問い合わせ。`openPathInTab`）。
   */
  function editorTabToReuse(path: string): OpenEditorTab | null {
    if (findFileEditor(path)) return null
    const pane = focusedPane.value
    const id = lastEditorByPane.get(lastEditorKey(pane))
    const tab = id ? tabs.value.find((t) => t.id === id) : undefined
    if (tab?.kind !== 'editor') return null
    if (tab.projectId !== ownerProjectId.value || paneOf(tab) !== pane) return null
    if (tab.pinned || tab.readOnly || !tab.path || tab.initialContent !== undefined) return null
    if (isUnsavedEditor(tab)) return null
    return tab
  }

  /**
   * エディタのタブで別のファイルを開き直す（#746）。**タブを同じ位置・同じペインの新しい id の
   * タブに差し替える**: `TabPane` はタブを id で描くので、コンポーネントが作り直され、前の
   * ファイルの状態（取り消しの履歴・スクロール位置・折り返しとミニマップと種別の上書き・blame・
   * 部分読み込みと大きなファイルビューア）を何も引き継がない。言語・入力支援のキー・アウトラインの
   * 登録もマウントのときに張られる。**`tab.path` を書き換えて同じコンポーネントを使い回す形は
   * 採らない**: 引き継がない状態を 1 つずつ戻すことになり、状態を足すたびに漏れる。
   *
   * 待っているあいだに未保存になった・閉じられたなどで開き直せなくなっていたら false を返す。
   */
  function reopenEditorTab(id: string, options: { path: string; initialLine?: number }): boolean {
    const old = editorTabToReuse(options.path)
    if (old?.id !== id) return false
    const idx = tabs.value.findIndex((t) => t.id === id)
    const newId = genId()
    tabs.value.splice(idx, 1, {
      id: newId,
      kind: 'editor',
      title: basename(options.path),
      pinned: false,
      path: options.path,
      initialLine: options.initialLine,
      projectId: old.projectId,
      pane: old.pane,
    })
    untitledContent.delete(id)
    activeTabId.value = newId
    return true
  }

  /** Non-reactive storage for untitled tab content to avoid $subscribe churn on every keystroke. */
  const untitledContent = new Map<string, string>()

  let untitledCounter = 0

  function addBlankEditorTab(options?: { title?: string; content?: string; pane?: PaneId }): string {
    untitledCounter++
    const title =
      options?.title ?? (untitledCounter === 1 ? t('editor.untitled') : t('editor.untitledN', { n: untitledCounter }))
    const content = options?.content ?? ''
    const id = genId()
    pushTab({
      id,
      kind: 'editor',
      title,
      pinned: false,
      path: '',
      initialContent: content,
      pane: options?.pane,
    })
    // **中身を持たせて作ったら、ここで `untitledContent` にも入れる**（#376）。あれを
    // 書くのは `EditorTab` の打鍵の経路だけなので、種を置かないと**一度も編集しないまま
    // 再起動したときに空のタブが復元される**。検索結果の書き出しで実際に出た。
    //
    // **復元の経路もここを通る**ので、種を置かないと「復元 → 触らない → もう一度再起動」
    // で消える（1 回目は残るぶん、気付くのが遅れる）。
    if (content) untitledContent.set(id, content)
    activeTabId.value = id
    return id
  }

  /**
   * 無題のタブの中身を差し替える（#376）。**時間のかかる書き出しを、先にタブを出してから
   * 埋めるため**にある（検索結果の書き出しは rg を上限 10,000 件で回し直すので、押してから
   * 数秒かかる。待っているあいだ何も出ないと、押せていないように見える）。
   *
   * `reloadRequested` は `EditorTab` が中身を読み直す合図で、無題のタブでは
   * `loadContent` が `initialContent` をそのまま返す。**閉じられていたら何もしない**
   * （待っているあいだに閉じられる）。
   */
  function setUntitledContent(id: string, content: string) {
    const tab = tabs.value.find((t) => t.id === id)
    if (tab?.kind !== 'editor' || tab.initialContent === undefined) return
    tab.initialContent = content
    // セッションへ出るのはこちら（`addBlankEditorTab` の種と同じ理由）。
    untitledContent.set(id, content)
    tab.reloadRequested = Date.now()
  }

  function addPreviewTab(options: { path: string; dataUrl: string; revision?: string }): string {
    const existing = tabs.value.find(
      (t): t is PreviewTab => t.kind === 'preview' && t.path === options.path && t.revision === options.revision,
    )
    if (existing) {
      existing.dataUrl = options.dataUrl
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    pushTab({
      id,
      kind: 'preview',
      title: revisionTitle(options.path, options.revision),
      pinned: false,
      path: options.path,
      dataUrl: options.dataUrl,
      revision: options.revision,
    })
    activeTabId.value = id
    return id
  }

  /** Tab title for a path, marked with the commit when it is a revision. */
  function revisionTitle(path: string, revision?: string): string {
    return revision ? `${basename(path)} (${revision})` : basename(path)
  }

  function addDockerLogsTab(options: { containerId: string; containerName: string }): string {
    const existing = tabs.value.find(
      (t): t is DockerLogsTab => t.kind === 'docker-logs' && t.containerId === options.containerId,
    )
    if (existing) {
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    pushTab({
      id,
      kind: 'docker-logs',
      title: `${options.containerName} logs`,
      pinned: false,
      containerId: options.containerId,
      containerName: options.containerName,
    })
    activeTabId.value = id
    return id
  }

  /**
   * DB ビューワ（#632）のタブを開く。**つなげたことを確かめた接続先だけを渡す**（確かめるのは
   * `stores/db.ts`）。同じ接続先のタブが今のプロジェクトにあれば、そのタブの接続先を差し替えて
   * 前に出す（パスワードを入れ直したときなど）。
   */
  function addDbTab(target: DbTab['target'], key: string, title: string): string {
    const existing = findDbTab(tabs.value, key, ownerProjectId.value)
    if (existing) {
      existing.target = target
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    pushTab({ id, kind: 'db', title, pinned: false, target, key })
    activeTabId.value = id
    return id
  }

  /** 同じ接続先の DB タブが今のプロジェクトにあれば前に出す。あれば true。 */
  function focusDbTab(key: string): boolean {
    const existing = findDbTab(tabs.value, key, ownerProjectId.value)
    if (existing) activeTabId.value = existing.id
    return !!existing
  }

  /**
   * DB タブの接続先を差し替える（タブの中の「接続先を変える」）。差し替え先と同じ接続先の
   * タブが別にあれば、そちらを前に出すだけにする（同じ接続先のタブを 2 枚にしない）。
   */
  function retargetDbTab(tabId: string, target: DbTab['target'], key: string, title: string): string {
    const other = findDbTab(tabs.value, key, ownerProjectId.value)
    const tab = tabs.value.find((t): t is Tab & DbTab => t.id === tabId && t.kind === 'db')
    if (!tab || (other && other.id !== tabId)) return addDbTab(target, key, title)
    Object.assign(tab, { target, key, title })
    activeTabId.value = tab.id
    return tab.id
  }

  /**
   * ファイル別の git log を開く。`filePath` は**絶対でもルート相対でもよい**。
   *
   * **形を揃えるのはここ 1 箇所**（#321）。呼び出し元は 7 つあり、ツリーと Git パネルは
   * ルート相対、エディタとタブバーは絶対（`EditorTab.path`）を渡していた。揃えていなかった
   * ころは、**同じファイルでも開いた場所によって別のタブになり**、`useActiveFile` の
   * 「いま見ているファイル」も絶対パスの側で壊れた文字列を作っていた（`joinPath(root, 絶対)`）。
   */
  function addHistoryTab(options: {
    filePath: string
    /** `DiffTab.root` と同じ（`addDiffTab` の doc を参照）。呼び出し側が渡す。 */
    root: string
    lineRange?: { start: number; end: number }
  }): string {
    const range = options.lineRange
    const filePath = toRelativePath(options.filePath, options.root)
    // `filePath` はルート相対なので、diff タブと同じく所有プロジェクトまで見る。
    const existing = tabs.value.find(
      (t): t is HistoryTab =>
        t.kind === 'history' &&
        t.filePath === filePath &&
        t.lineRange?.start === range?.start &&
        t.lineRange?.end === range?.end &&
        t.projectId === ownerProjectId.value,
    )
    if (existing) {
      // 開き直したときだけ更新する（`addDiffTab` と同じ）。
      existing.root = options.root
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    const suffix = range ? `(${formatLineRange(range)})` : '(history)'
    pushTab({
      id,
      kind: 'history',
      title: `${basename(filePath)} ${suffix}`,
      pinned: false,
      filePath,
      root: options.root,
      lineRange: range,
    })
    activeTabId.value = id
    return id
  }

  /** `focusSiteRule` を渡すと、そのドメインごとの差し込みルールまでスクロールして開く（#368）。 */
  function addSettingsTab(options: { focusSiteRule?: string } = {}): string {
    const focusRequest = options.focusSiteRule ? { siteRuleId: options.focusSiteRule, at: Date.now() } : undefined
    const existing = tabs.value.find((t): t is SettingsTab => t.kind === 'settings')
    if (existing) {
      if (focusRequest) existing.focusRequest = focusRequest
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    pushTab({ id, kind: 'settings', title: 'Settings', pinned: false, focusRequest })
    activeTabId.value = id
    return id
  }

  /**
   * 引数を持たないシングルトン（エージェント状態・同期の衝突）を開くか、前に出す。
   * タイトルは英語リテラル: 表示名は `tabDisplayTitle` が kind から i18n を引くので、
   * ここの値はフォールバック。
   */
  function openSimpleSingleton(
    kind: 'agent-status' | 'agent-sessions' | 'sync-conflicts' | 'sync-import',
    title: string,
  ): string {
    const existing = tabs.value.find((t) => t.kind === kind)
    if (existing) {
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    pushTab({ id, kind, title, pinned: false })
    activeTabId.value = id
    return id
  }

  function addAgentStatusTab(): string {
    return openSimpleSingleton('agent-status', 'Agent Status')
  }

  /** 今動いている Claude Code のセッションの詳細（#625）。 */
  function addAgentSessionsTab(): string {
    return openSimpleSingleton('agent-sessions', 'Agent Sessions')
  }

  /** 設定の同期の衝突を解消するタブ（#403）。 */
  function addSyncConflictsTab(): string {
    return openSimpleSingleton('sync-conflicts', 'Sync Conflicts')
  }

  /** インポートで取り込む項目を選ぶタブ（#403 の段階 5）。 */
  function addSyncImportTab(): string {
    return openSimpleSingleton('sync-import', 'Import Settings')
  }

  /** Open (or focus) the singleton manual viewer, navigating it to `page`. */
  function addManualTab(page: string = MANUAL_INDEX): string {
    const existing = tabs.value.find((t): t is ManualTab => t.kind === 'manual')
    if (existing) {
      existing.page = page
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    pushTab({ id, kind: 'manual', title: 'Manual', pinned: false, page })
    activeTabId.value = id
    return id
  }

  /**
   * コミットを 1 つ開く（#374）。**コミットと root ごとに 1 枚**で、既に開いていればそれを
   * 見せる。所有プロジェクトも見る理由は `addIssueTab` と同じ（別のリポジトリに同じハッシュは
   * まず無いが、同じリポジトリを別のプロジェクトとして登録していることはある）。
   */
  function addCommitTab(def: Omit<CommitTab, 'id' | 'kind' | 'title' | 'pinned'>): string {
    const existing = tabs.value.find(
      (t): t is CommitTab =>
        t.kind === 'commit' && t.hash === def.hash && t.root === def.root && t.projectId === ownerProjectId.value,
    )
    if (existing) {
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    const subject = def.message.split('\n')[0]
    pushTab({ id, kind: 'commit', title: `${def.hash.slice(0, 7)} ${subject}`, pinned: false, ...def })
    activeTabId.value = id
    return id
  }

  /**
   * 作業中の変更のタブを開く（#526）。**プロジェクトごとに 1 枚**で、既に開いていればそれを
   * 見せる。名前は `tabDisplayTitle` が i18n から引く（`title` は使わない）。
   */
  function addChangesTab(): string {
    const existing = tabs.value.find((t) => t.kind === 'changes' && t.projectId === ownerProjectId.value)
    if (existing) {
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    pushTab({ id, kind: 'changes', title: '', pinned: false })
    activeTabId.value = id
    return id
  }

  /** `git log` の 1 件からコミットタブを開く（Git パネルのグラフと、エディタの blame #510）。 */
  function addCommitTabFromLog(entry: GitLogEntry, root: string): string {
    return addCommitTab({
      hash: entry.hash,
      root,
      parent: entry.parents[0] ?? null,
      author: entry.author,
      date: entry.date,
      refs: entry.refs,
      message: entry.message,
    })
  }

  /**
   * issue を 1 件開く（#278）。**番号ごとに 1 枚**なので、既に開いていればそれを見せる。
   * 題名は取ってきてから `IssueTab` が入れる（開く時点では番号しか分からない）。
   *
   * **同じ番号でもプロジェクトが違えば別のタブ。** issue の番号はリポジトリごとに 1 から
   * 振られるので、プロジェクトをまたいで衝突する。所有者を見ないと、A で #12 を開いた
   * まま B に切り替えて B の #12 を押したとき、パーク中の A のタブが activeTabId に
   * なり、タブバーには何も出ないのに中身だけ A の #12 が見える。
   *
   * **同じ罠は `filePath` がルート相対の 2 つ（diff / history）にもある**ので、そちらも
   * 所有者まで見る。絶対パスで dedupe する種別（editor / preview / pdf）は distro 違いの
   * WSL プロジェクトで同じ綴りを持ちうるが、そちらは同じファイルを指しているので実害が無い。
   */
  function addIssueTab(number: number): string {
    const existing = tabs.value.find(
      (t): t is IssueTab => t.kind === 'issue' && t.number === number && t.projectId === ownerProjectId.value,
    )
    if (existing) {
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    pushTab({ id, kind: 'issue', title: `#${number}`, pinned: false, number })
    activeTabId.value = id
    return id
  }

  /**
   * 外部のページをタブで開く（#368）。同じ URL を開いているタブがこのプロジェクトに
   * あればそれを見せる（`addIssueTab` と同じく所有者まで見る）。
   */
  function addBrowserTab(
    url: string,
    options: {
      /** 新しいタブとして開く（同じ URL のタブがあっても使い回さない）。ページから開いたリンク用。 */
      forceNew?: boolean
      /** セッションの復元で、前回のタイトル・固定・置き場を戻す（#368）。 */
      title?: string
      pinned?: boolean
      pane?: PaneId
      mobile?: boolean
    } = {},
  ): string {
    // **空の URL は常に新しいタブ**（ブラウザパネルの「新しいタブ」）。使い回すと、
    // 開いたまま放ってある空のタブへ飛ぶだけになる。
    const existing =
      options.forceNew || !url
        ? undefined
        : tabs.value.find(
            (t): t is BrowserTab => t.kind === 'browser' && t.url === url && t.projectId === ownerProjectId.value,
          )
    if (existing) {
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    const title = options.title || (url ? displayHost(url) : t('browser.blankTitle'))
    pushTab({
      id,
      kind: 'browser',
      title,
      pinned: options.pinned ?? false,
      url,
      pane: options.pane,
      mobile: options.mobile,
    })
    activeTabId.value = id
    return id
  }

  function addPdfTab(options: { path: string; revision?: string; dataUrl?: string }): string {
    const existing = tabs.value.find(
      (t): t is PdfTab => t.kind === 'pdf' && t.path === options.path && t.revision === options.revision,
    )
    if (existing) {
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    pushTab({
      id,
      kind: 'pdf',
      title: revisionTitle(options.path, options.revision),
      pinned: false,
      path: options.path,
      revision: options.revision,
      dataUrl: options.dataUrl,
    })
    activeTabId.value = id
    return id
  }

  function addDiffTab(options: {
    filePath: string
    /**
     * `filePath` の基準（#321）。**呼び出し側が渡す**: ここで `activeRoot` を読むと
     * `project → tabs → project` の循環になる（`useActiveFile` と同じ理由）。
     */
    root: string
    diff: string
    commitHash?: string
    /** 範囲の差分の変更前の側（#758、`DiffTab.baseRev`）。`commitHash` と一緒に渡す。 */
    baseRev?: string
    staged?: boolean
    untracked?: boolean
    origPath?: string
  }): string {
    // Reuse existing diff tab for the same file+context.
    // **所有プロジェクトも見る**（`addIssueTab` と同じ理由）。`filePath` は**ルート相対**
    // なので、別のプロジェクトに同じ相対パスがあれば衝突する。見ないと、A のパーク中の
    // タブが `activeTabId` になって「タブバーには何も出ないのに中身だけ A のものが見える」
    // うえ、下の `existing.root` が A のタブの基準を B のものへ黙って書き換える。
    const existing = tabs.value.find(
      (t): t is DiffTab =>
        t.kind === 'diff' &&
        t.filePath === options.filePath &&
        t.commitHash === options.commitHash &&
        t.baseRev === options.baseRev &&
        t.staged === options.staged &&
        t.projectId === ownerProjectId.value,
    )
    if (existing) {
      existing.diff = options.diff
      // **取り直しの材料も更新する**（#321）。追跡状態やリネーム元は、同じタブを開き直す
      // あいだに変わりうる（`git add` したあとの再オープンなど）。**root も同じ扱い**:
      // 別の worktree で開き直したなら、それは人が明示的に頼んだ切り替えなので追従する
      // （黙って化けるのは、頼んでいない fs watcher 経由の取り直しのほう）。
      existing.root = options.root
      existing.untracked = options.untracked
      existing.origPath = options.origPath
      // 渡された差分は空白を無視していないので、見方も戻す（#453）。飛んでいる取得には、
      // 差し替わったことを知らせる（`DiffTab.opens`）。
      existing.ignoreSpace = false
      existing.opens = (existing.opens ?? 0) + 1
      activeTabId.value = existing.id
      return existing.id
    }
    const id = genId()
    const fileName = basename(options.filePath)
    const short = (rev: string) => rev.slice(0, 7)
    const title = options.commitHash
      ? options.baseRev
        ? `${fileName} (${short(options.baseRev)}..${short(options.commitHash)})`
        : `${fileName} (${short(options.commitHash)})`
      : `${fileName} (diff)`
    pushTab({
      id,
      kind: 'diff',
      title,
      pinned: false,
      filePath: options.filePath,
      root: options.root,
      diff: options.diff,
      commitHash: options.commitHash,
      baseRev: options.baseRev,
      staged: options.staged,
      untracked: options.untracked,
      origPath: options.origPath,
    })
    activeTabId.value = id
    return id
  }

  function setTabTitle(id: string, title: string) {
    const tab = tabs.value.find((t) => t.id === id)
    if (tab && tab.title !== title) {
      tab.title = title
    }
  }

  function togglePin(id: string) {
    const tab = tabs.value.find((t) => t.id === id)
    if (tab) {
      tab.pinned = !tab.pinned
    }
  }

  /**
   * `fromId` を `toId` の左右どちらかへ動かす（ドラッグでの並べ替え）。
   *
   * **id で受けて、断るかどうかもここで決める（#305）。** index で受けていたころは、
   * 固定タブと普通のタブをまたぐ組でも受け取って `tabs` を黙って並べ替えていた（表示は
   * `visibleTabs` が寄せたあとの順なので、画面上は何も起きない）。並べ替えの入口が
   * もう 1 つできたとき、そちらが同じガードを書き写すか、無言で効かないかのどちらかになる。
   */
  function reorderTab(fromId: string, toId: string, side: 'left' | 'right') {
    if (fromId === toId) return
    const from = tabs.value.find((t) => t.id === fromId)
    const to = tabs.value.find((t) => t.id === toId)
    if (!from || !to || !canReorderTabs(from, to)) return

    // ペインをまたぐドラッグは移動も兼ねる（#308）。置き場を先に変えてから並べ替える。
    if (paneOf(from) !== paneOf(to)) moveTabToPane(fromId, paneOf(to))

    const fromIndex = tabs.value.indexOf(from)
    let toIndex = tabs.value.indexOf(to)
    if (side === 'right') toIndex++
    // 先に抜くぶん、右へ動かすときは 1 つ手前になる。
    if (fromIndex < toIndex) toIndex--
    if (fromIndex === toIndex) return

    const [moved] = tabs.value.splice(fromIndex, 1)
    tabs.value.splice(toIndex, 0, moved)
  }

  /**
   * 渡されたタブを閉じる。**固定タブを除くのは呼び出し側の方針**なので、ここではしない
   * （一括クローズは除き、プロジェクトごと手放すときは含める）。
   *
   * 戻り値は「全部閉じたか」。確認（未保存のエディタ・実行中のターミナル）で断られた
   * ことを、呼び出し側が結果を数え直して推測しなくて済むようにするため。
   *
   * `confirmBusy: false` は、呼び出し側が直前に判定を済ませているとき用（#741 の一括解除と、#816 の
   * セッションの終了。前者は判定できなかったものまで外すので、ここの fail open の判定より厳しい）。
   * 1 枚ずつの `ptyIsBusy` をもう一度走らせない。
   */
  async function closeTabs(ids: string[], opts?: { confirmBusy?: boolean }): Promise<boolean> {
    const toClose = tabs.value.filter((t) => ids.includes(t.id))
    if (toClose.length === 0) return true

    const dirtyEditors = toClose.filter(isUnsavedEditor)
    if (dirtyEditors.length > 0) {
      const names = dirtyEditors.map((t) => t.title.slice(0, -2)).join(', ')
      const msg =
        dirtyEditors.length === 1
          ? t('confirm.unsavedClose', { name: names })
          : t('confirm.unsavedCloseMulti', { count: dirtyEditors.length, names })
      if (!(await confirmDialog(msg))) return false
    }

    // Same for terminals still running a command (#178)
    if (opts?.confirmBusy !== false && !(await confirmBusyTerminals(toClose))) return false

    // Kill PTY sessions before removing tabs to prevent wsl.exe process leaks
    const ptyKills = toClose
      .filter((t): t is TerminalTab & { ptyId: string } => t.kind === 'terminal' && !!t.ptyId)
      .map((t) => {
        ptyRouter.unregister(t.ptyId)
        return ptyKill(t.ptyId).catch(() => {})
      })
    await Promise.allSettled(ptyKills)

    // Signal all --wait processes, then close window if any were signaled
    let shouldClose = false
    for (const tab of toClose) {
      if (tab.kind === 'editor') {
        const signaled = await waitSignalByPath(tab.path).catch(() => false)
        if (signaled) shouldClose = true
      }
    }

    dropTabs((t) => toClose.includes(t), 'closed')

    if (shouldClose) {
      await getCurrentWindow()
        .close()
        .catch(() => {})
    }
    return true
  }

  /**
   * タブを一覧から外して、選択と分割を整える。**後始末（PTY・確認）は呼び出し側**:
   * 閉じる（`closeTabs`）と、別のウィンドウへ渡す（`detachProjectTabs`、#469）が通る。
   * どちらかを `exit` で受け、コマンドの終わりを待っている呼び出し側に伝える。
   */
  function dropTabs(gone: (tab: Tab) => boolean, exit: 'closed' | 'moved') {
    const hadRight = rightHasTabs()
    const dropped = tabs.value.filter(gone)
    tabs.value = tabs.value.filter((tab) => !dropped.includes(tab))
    for (const tab of dropped) settleExit(tab.id, exit)
    // 選択が消えたペインだけ選び直す（#308。生きていれば `reselect` が据え置く）。
    for (const pane of PANES) reselect(pane)
    collapseIfRightEmptied(hadRight)
  }

  /** Signal --wait processes for a file path; close window if any were waiting. */
  async function signalWaitAndCloseWindow(path: string) {
    const signaled = await waitSignalByPath(path).catch(() => false)
    if (signaled) {
      await getCurrentWindow()
        .close()
        .catch(() => {})
    }
  }

  // ここから下の一括操作とナビゲーションは、**見えているタブだけ**を対象にする（#264）。
  // パークしたタブは別のプロジェクトのものなので、「他を閉じる」「右側を閉じる」で
  // 巻き込んではいけない。
  //
  // **さらにペインの中だけを見る（#308）。** どれも 1 本のタブバーから出る操作なので、
  // 反対のペインのタブまで閉じるのは押した人の意図から外れる（VS Code のタブグループと
  // 同じ扱い）。母集合を `visibleTabs` に戻さないこと。
  /** 固定タブは残す（一括クローズの方針）。 */
  const unpinned = (list: Tab[]) => list.filter((t) => !t.pinned).map((t) => t.id)

  /** そのタブが今いるペイン。閉じる操作はここを母集合にする。 */
  function paneOfTab(id: string): PaneId {
    return paneOf(tabs.value.find((t) => t.id === id))
  }

  async function closeOtherTabs(keepId: string) {
    await closeTabs(unpinned(tabsIn(paneOfTab(keepId)).filter((t) => t.id !== keepId)))
  }

  async function closeTabsToRight(id: string) {
    const list = tabsIn(paneOfTab(id))
    const idx = list.findIndex((t) => t.id === id)
    if (idx === -1) return
    await closeTabs(unpinned(list.slice(idx + 1)))
  }

  // **対象のペインは呼び出し側が渡す**（既定値を置かない）。どれも 1 本のタブバーから
  // 出る操作なので、押されたバーが自分のペインを知っている。
  async function closeSavedTabs(pane: PaneId) {
    const ids = tabsIn(pane)
      .filter((t) => !t.pinned && !isUnsavedEditor(t))
      .map((t) => t.id)
    await closeTabs(ids)
  }

  async function closeAllTabs(pane: PaneId) {
    await closeTabs(unpinned(tabsIn(pane)))
  }

  /**
   * タブの持ち主を付け替える（#264）。一時プロジェクト（#230）を登録すると id が変わるので、
   * 付け替えないとそのウィンドウのタブが誰のものでもなくなり、二度と表示されない。
   */
  function renameProjectOwner(from: string, to: string) {
    for (const tab of tabs.value) {
      if (tab.projectId === from) tab.projectId = to
    }
    const active = activeByProject.get(from)
    if (active !== undefined) {
      activeByProject.delete(from)
      activeByProject.set(to, active)
    }
    // チラ見の対象（#319）も移す。**隣の `activeByProject` と揃える**: 移さなくても
    // `terminalForProject` の代替（そのプロジェクトの最初のターミナル）が拾うので
    // 壊れはしないが、覚えていた選択だけが登録のたびに黙って消える。
    const terminal = lastTerminalByProject.get(from)
    if (terminal !== undefined) {
      lastTerminalByProject.delete(from)
      lastTerminalByProject.set(to, terminal)
    }
    // 開き直し先のエディタ（#746）も移す。鍵が持ち主の id を含むので、移さないと登録した
    // 直後から別のエディタを選び直すまで、開き直しが効かなくなる。
    for (const pane of PANES) {
      const editor = lastEditorByPane.get(`${from}\n${pane}`)
      if (editor === undefined) continue
      lastEditorByPane.delete(`${from}\n${pane}`)
      lastEditorByPane.set(`${to}\n${pane}`, editor)
    }
    if (ownerProjectId.value === from) ownerProjectId.value = to
  }

  /** あるプロジェクトのタブを丸ごと閉じる（パークの解放。プロジェクト一覧から呼ぶ）。 */
  async function closeProjectTabs(projectId: string, opts?: { confirmBusy?: boolean }): Promise<boolean> {
    // 固定タブも含める。残すとそのプロジェクトのプロセスが動いたままになる。
    const ids = tabs.value.filter((t) => t.projectId === projectId).map((t) => t.id)
    const closed = await closeTabs(ids, opts)
    if (closed) activeByProject.delete(projectId)
    return closed
  }

  /**
   * あるプロジェクトのタブを、別のウィンドウへ運べる形で書き出す（#469）。**消さない**
   * （外すのは、移動先が受け取れると決まったあとの `detachProjectTabs`）。
   *
   * **タブはそのまま運ぶ。** どの種別もタブの欄だけから組み立て直せるように出来ている
   * （ターミナル以外は、移動先で開き直したのと同じになる）。ターミナルだけは PTY を
   * 引き継ぐので、画面を別に運ぶ（`lib/terminalHandoff.ts`）。
   *
   * 直すのは 3 つ:
   * - 無題のエディタは、打った中身を `initialContent` に写す（中身は `untitledContent` に
   *   あって、タブの欄には作ったときの値しか無い）
   * - 未保存のエディタの `*` を落とす（編集中の中身は運ばないので、移動先は保存済みの
   *   ファイルを開く。`moveProject` が先に確認を出している）
   * - その場かぎりの合図（`restore` / `focusRequested` / `reloadRequested`）を落とす
   */
  function exportProjectTabs(projectId: string): MovedTabs {
    const moved = tabsOfProject(projectId).map((tab): Tab => {
      if (tab.kind === 'terminal') return { ...tab, restore: undefined, focusRequested: undefined }
      if (tab.kind !== 'editor') return { ...tab }
      const copy = { ...tab, reloadRequested: undefined }
      if (!tab.path) return { ...copy, initialContent: untitledContent.get(tab.id) ?? tab.initialContent }
      return isUnsavedEditor(tab) ? { ...copy, title: tab.title.slice(0, -2) } : copy
    })
    // 今見せているプロジェクトなら、選択は `activeByPane` にある（`activeByProject` へ
    // 写るのは切り替えて離れるとき）。
    const selection =
      ownerProjectId.value === projectId ? { ...activeByPane.value } : (activeByProject.get(projectId) ?? null)
    return {
      tabs: moved,
      selection,
      split: split.value && moved.some((tab) => tab.pane === 'right'),
      lastTerminalId: lastTerminalByProject.get(projectId) ?? null,
    }
  }

  /**
   * あるプロジェクトのタブのうち `ids`（運んだもの）を、**プロセスを止めずに**このウィンドウから外す（#469）。
   * ターミナルの PTY は移動先が引き継いでいるので、`closeProjectTabs` と違って kill しない
   * （`TerminalTab` の unmount も、印を見て kill を飛ばす）。確認も出さない。
   */
  function detachProjectTabs(projectId: string, ids: Set<string>) {
    for (const tab of tabs.value) {
      if (!ids.has(tab.id)) continue
      untitledContent.delete(tab.id)
      if (tab.kind !== 'terminal') continue
      markTerminalHandedOff(tab.id)
      if (tab.ptyId) ptyRouter.unregister(tab.ptyId)
    }
    dropTabs((tab) => ids.has(tab.id), 'moved')
    activeByProject.delete(projectId)
    lastTerminalByProject.delete(projectId)
  }

  /**
   * 別のウィンドウから運ばれてきたタブを受け取る（#469）。**見せる相手は変えない**
   * （保持中のプロジェクトのタブとして入る。切り替えるのは呼び出し側）。
   *
   * ターミナルは、タブを足す前に画面を `stashIncomingTerminal` へ置く。`TerminalTab` は
   * mount したときにそれを見て、シェルを起こす代わりにタブの `ptyId` へつなぐ。
   */
  function adoptProjectTabs(moved: MovedProject) {
    const { id: projectId, screens } = moved
    // タブの id はウィンドウごとに振っているので、ぶつかったら振り直す。
    const renamed = new Map<string, string>()
    const taken = new Set(tabs.value.map((tab) => tab.id))
    for (const tab of moved.tabs) {
      const id = taken.has(tab.id) ? genId() : tab.id
      renamed.set(tab.id, id)
      taken.add(id)
      if (tab.kind === 'terminal' && tab.ptyId) stashIncomingTerminal(id, screens[tab.id] ?? null)
      if (tab.kind === 'editor' && !tab.path && tab.initialContent) untitledContent.set(id, tab.initialContent)
      tabs.value.push({ ...tab, id, projectId })
    }
    const mapped = (id: string | null) => (id ? (renamed.get(id) ?? null) : null)
    if (moved.selection) {
      activeByProject.set(projectId, { left: mapped(moved.selection.left), right: mapped(moved.selection.right) })
    }
    const terminal = mapped(moved.lastTerminalId)
    if (terminal) lastTerminalByProject.set(projectId, terminal)
    // 分割は立てることはあっても落とさない（`beginSessionRestore` と同じ）。
    if (moved.split) split.value = true
  }

  function cycleTab(direction: 'next' | 'prev') {
    // フォーカスのあるペインの中だけを回る（#308）。反対側へ渡るのは `focusOtherPane`。
    const list = focusedTabs.value
    if (list.length <= 1) return
    const idx = list.findIndex((t) => t.id === activeTabId.value)
    if (idx === -1) return

    const nextIdx = direction === 'next' ? (idx + 1) % list.length : (idx - 1 + list.length) % list.length
    activeTabId.value = list[nextIdx].id
  }

  /**
   * 右のペインを開く／閉じる（#308）。
   *
   * **閉じるときに `tab.pane` は書き換えない。** 分割していないあいだは右に置いたままの
   * タブも左に出る（`paneOf`）ので、どこにも出ないタブは生まれない。**`tabs` を舐めて
   * 書き換えないこと**: あそこにはパーク中の別プロジェクトのタブも入っている（#264）ので、
   * B で解除した操作が A の置き場まで消す。
   *
   * **開くときは、見ているタブだけを右へ送る**（VS Code と同じ）。以前は右に置いたままの
   * タブを拾い直していた（開き直せば元の側へ戻る）が、どのタブの置き場が残っているかは
   * 画面から見えない。固定したブラウザのタブが一度でも右に置かれていると、分割するたびに
   * 見ているタブではなくそちらが右に出た。だから開く前に、**今のプロジェクトのタブ
   * （`visibleTabs`）だけ**置き場を左へ戻す。パーク中のタブは上と同じ理由で触らない。
   *
   * 見ていたタブは選択ごと左へ引き継ぐので、閉じても画面の中身は変わらない。
   */
  function toggleSplit() {
    if (split.value) return closeSplit()

    openEmptyRight()
    // **開いたら中身まで決める。** 空のペインだけ出しても、そこから何を出すかを
    // もう一度選ばせることになる。入口を足す人が同じ後追いを書き写さずに済むよう、
    // 「送る」までをこの 1 本に入れてある。
    const send = activeByPane.value.left
    if (send) moveTabToPane(send, 'right')
    else focusedPane.value = 'right'
  }

  /** 空の右ペインを開く。何を出すかは呼び出し側が続けて決める（`toggleSplit` の doc）。 */
  function openEmptyRight() {
    for (const tab of visibleTabs.value) {
      if (tab.pane === 'right') tab.pane = 'left'
    }
    split.value = true
    activeByPane.value.right = null
  }

  /** 分割を閉じ、見ていたタブを左の選択に引き継ぐ（右が空で見ていなければ左の選択のまま）。 */
  function closeSplit() {
    const keep = activeTabId.value
    split.value = false
    focusedPane.value = 'left'
    activeByPane.value.right = null
    reselect('left', keep ?? activeByPane.value.left)
  }

  /** 右のペインに見えているタブがあるか。`collapseIfRightEmptied` へ渡す「前」の値を取る。 */
  function rightHasTabs(): boolean {
    return split.value && tabsIn('right').length > 0
  }

  /**
   * 右のペインが空に**なった**ら分割を畳む（#361）。`hadRight` はタブを消す・移す直前の
   * `rightHasTabs()`。タブを減らす経路（閉じる・左へ移す）だけが呼ぶ。
   *
   * **「右が空なら常に畳む」という状態の watcher にしないこと。** 空の右ペインは次の 2 つで
   * 正当に生まれるので、状態で見ると両方とも壊れる。遷移（空でない → 空）で見れば巻き込まない。
   * - 分割ボタンを押したときに送るタブが無い（開いた直後に畳まれて、ボタンが効かなくなる）
   * - 別のプロジェクトへ切り替えた先に右のタブが無い（分割はウィンドウの見た目なので
   *   切り替えでは落とさない。`beginSessionRestore` の doc）
   *
   * `tabsIn` は見えているタブしか数えないので、パーク中のタブが自動で閉じても畳まれない。
   * **`hadRight` は await の後、消す直前に取ること**（確認ダイアログを待つあいだに状態が変わる）。
   */
  function collapseIfRightEmptied(hadRight: boolean) {
    if (hadRight && !rightHasTabs()) closeSplit()
  }

  /**
   * タブを指定のペインへ移す（#308）。右を指定すると、閉じていれば分割を開く。
   * 移した先を選んでフォーカスも移す（押した人が見たいのは移したタブなので）。
   */
  function moveTabToPane(id: string, pane: PaneId) {
    const tab = tabs.value.find((t) => t.id === id)
    if (!tab) return
    if (pane === 'right') split.value = true
    const hadRight = rightHasTabs()
    const from = paneOf(tab)
    if (from !== pane) {
      tab.pane = pane
      // 元のペインは選び直す（移したタブはもう居ないので末尾に落ちる）。
      reselect(from)
    }
    focusedPane.value = pane
    activeByPane.value[pane] = id
    collapseIfRightEmptied(hadRight)
  }

  /**
   * 見ているタブ（または指定のタブ）を反対のペインへ送る（#308）。**行き先の反転を
   * 呼び出し側に書かせない**ため、`focusOtherPane` と対でここに置く。
   */
  function moveTabToOtherPane(id: string | null = activeTabId.value) {
    if (!id) return
    moveTabToPane(id, otherPane(paneOf(tabs.value.find((t) => t.id === id))))
  }

  /** 打鍵の行き先を反対のペインへ渡す（#308）。分割していなければ何もしない。 */
  function focusOtherPane() {
    if (!split.value) return
    focusedPane.value = otherPane(focusedPane.value)
  }

  function focusPane(pane: PaneId) {
    if (pane === 'right' && !split.value) return
    focusedPane.value = pane
  }

  function snapshotSession(): LastSession {
    // 見えているタブだけ（#264）。パーク中の別プロジェクトのタブを、今のプロジェクトの
    // セッションとして書き出さない。
    const sessionTabs: SessionTabDef[] = visibleTabs.value
      .filter(
        (t): t is Tab & (TerminalTab | EditorTab | BrowserTab) =>
          // `pike run`（#787）のタブは残さない。頼んだプログラムはもう待っていない。裏のセッションに
          // つないだタブ（#809）も残さない（別の環境やアカウントのことがあり、一覧から開き直せる）。
          (t.kind === 'terminal' && !t.pikeRun && !t.attachId) || t.kind === 'editor' || t.kind === 'browser',
      )
      .map((t): SessionTabDef => {
        const base = { id: t.id, kind: t.kind, title: t.title, pinned: t.pinned, pane: t.pane }
        if (t.kind === 'terminal') {
          return { ...base, autoStart: t.autoStart, agentSession: t.agentSession }
        }
        if (t.kind === 'editor') {
          if (!t.path) {
            return { ...base, path: '', content: untitledContent.get(t.id) ?? '' }
          }
          return { ...base, path: t.path }
        }
        // ブラウザのタブ（#368）。ページの中で移動した先（`BrowserTab` が書き換える `url`）を残す。
        return { ...base, url: t.url, mobile: t.mobile || undefined }
      })
    return {
      tabs: sessionTabs,
      activeTabId: activeTabId.value,
      // 分割していないあいだは書かない（#308）。古い Pike はこの節を知らないので、
      // 無ければ従来どおり `activeTabId` の 1 つだけを復元する。**節の有無が分割の有無**
      // なので、中に `split: true` のような常に真のフィールドは持たせない。
      panes: split.value ? { focused: focusedPane.value, active: { ...activeByPane.value } } : undefined,
    }
  }

  /**
   * セッションのぶんのタブを作る前に、分割だけ先に立てる（#308）。**タブの置き場は
   * `def.pane` を `add*Tab` にそのまま渡せばよい**ので、作る手順そのものは
   * `stores/project.ts` に残る（あちらが cwd もシェルも resume の解決も持っている）。
   *
   * **分割は立てることはあっても落とさない。** 分割はウィンドウの見た目で、別の
   * プロジェクトを開いたことを理由に畳むと、分割したまま戻ってきたときに、そちらの
   * タブが左へ寄って見える（`tab.pane` は残っているが、分割が落ちていれば左に出る）。
   */
  function beginSessionRestore(session: LastSession) {
    if (session.panes) split.value = true
  }

  /** 作り終わったところで選択とフォーカスを戻す（#308）。 */
  function applySessionPanes(session: LastSession) {
    const panes = session.panes
    // 選択は**実在するタブだけ**採る（セッションのタブは一部しか復元されない）。
    for (const pane of PANES) {
      reselect(pane, panes ? panes.active[pane] : pane === 'left' ? session.activeTabId : null)
    }
    focusedPane.value = split.value && panes?.focused === 'right' ? 'right' : 'left'
    // セッションに残るのは terminal / editor / browser だけなので、右に diff タブしか置いていない
    // 状態で終了すると「右が空・フォーカスは右」で戻ってくる。
    focusPaneWithTabs()
  }

  return {
    tabs,
    visibleTabs,
    focusedTabs,
    pinnedTabsIn,
    unpinnedTabsIn,
    tabsIn,
    split,
    focusedPane,
    // 読み手向けではなく、セッション保存の `$subscribe` に観測させるため（宣言の doc）。
    activeByPane,
    paneOf,
    isTabVisible,
    isTabFocused,
    activeInPane,
    toggleSplit,
    moveTabToPane,
    moveTabToOtherPane,
    focusOtherPane,
    focusPane,
    beginSessionRestore,
    applySessionPanes,
    projectIdsWithTabs,
    hasTabsFor,
    setOwnerProject,
    renameProjectOwner,
    closeProjectTabs,
    tabsOfProject,
    exportProjectTabs,
    detachProjectTabs,
    adoptProjectTabs,
    activeTabId,
    activeTab,
    lastTerminalId,
    terminalForProject,
    addTerminalTab,
    runCommandTab,
    runCommandBeside,
    reportExit,
    addEditorTab,
    editorTabToReuse,
    reopenEditorTab,
    addBlankEditorTab,
    setUntitledContent,
    untitledContent,
    addPreviewTab,
    addHistoryTab,
    addDockerLogsTab,
    addDbTab,
    focusDbTab,
    retargetDbTab,
    addSettingsTab,
    addAgentStatusTab,
    addAgentSessionsTab,
    addSyncConflictsTab,
    addSyncImportTab,
    addManualTab,
    addIssueTab,
    addCommitTab,
    addCommitTabFromLog,
    addChangesTab,
    addBrowserTab,
    addDiffTab,
    addPdfTab,
    closeTab,
    closeTabs,
    clearAllTabs,
    confirmBusyTerminals,
    closeOtherTabs,
    closeTabsToRight,
    closeSavedTabs,
    closeAllTabs,
    reorderTab,
    setActiveTab,
    focusTerminal,
    setPtyId,
    setTabTitle,
    togglePin,
    cycleTab,
    markTabActivity,
    terminalByPty,
    markTabAwaiting,
    setAgentRun,
    setProgramStatus,
    terminalById,
    setLaunchedCommand,
    setAgentLeft,
    respawnTerminal,
    setAgentSession,
    clearAllAwaiting,
    awaitingProjectIds,
    snapshotSession,
  }
})
