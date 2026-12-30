import { emit, listen } from '@tauri-apps/api/event'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'
import { confirmDialog } from '../composables/useConfirmDialog'
import { useFocusPolling } from '../composables/useFocusPolling'
import { t } from '../i18n'
import { type AgentId, agentById } from '../lib/agents'
import { parseForge } from '../lib/forge'
import {
  asKeyList,
  asLiveViewMode,
  deepestContaining,
  groupLiveByProject,
  groupLiveSessions,
  isStaleLiveSession,
  LIVE_COLLAPSED_KEY,
  LIVE_FOLDER_COLLAPSED_KEY,
  LIVE_HIDE_STALE_KEY,
  LIVE_VIEW_KEY,
  type LiveFolderGroup,
  type LiveListHeading,
  type LiveViewMode,
  liveListHeading,
  liveListKey,
  liveListTitle,
  livePlaceKey,
  liveRowKey,
  liveSessionLabel,
  liveSessionTabKey,
  nextLiveIndex,
  type PrAttention,
  panelLiveOrder,
  projectForCwd,
  sessionReview,
  stableLiveOrder,
  withCollapsedKey,
} from '../lib/liveSessions'
import { openablePathForShell, relativeTime } from '../lib/paths'
import { rootKey } from '../lib/projectPaths'
import { loadJson, saveJson } from '../lib/storage'
import { tabDisplayTitle } from '../lib/tabTitle'
import {
  agentLiveSessionResumeDir,
  agentLiveSessionStop,
  agentLiveSessions,
  focusProjectWindow,
  gitWorktreeList,
  issuesPrStatuses,
  projectWindowList,
  revealAttachedTerminal,
  windowRestore,
} from '../lib/tauri'
import type { GitWorktree } from '../types/git'
import type { PrStatus } from '../types/issues'
import type { LiveSession, LiveSessionList, LiveStatus } from '../types/liveSession'
import type { ProjectConfig } from '../types/project'
import { type ShellType, shellToPlatform, type TabOwner, type TerminalTab, withEnv } from '../types/tab'
import { useProjectStore } from './project'
import { useSettingsStore } from './settings'
import { useSidebarStore } from './sidebar'
import { useStatusMessageStore } from './statusMessage'
import { useTabStore } from './tabs'
import { useWorktreeStore } from './worktree'

/**
 * パネルかタブで一覧を見ているあいだの間隔。状態は秒単位で変わるので短くする。読むのは
 * 設定ディレクトリの小さな JSON と `/proc` で、ふつうはプロセスを起こさない（`live.rs` の doc。
 * WSL で `/proc` が UNC から見えない環境だけ `wsl.exe` を起こす）。どちらの間隔も、ウィンドウが
 * 前に出ているあいだだけ回る（`useFocusPolling`）。
 */
const VIEWING_POLL_MS = 5_000
/** 見ていないあいだの間隔。サイドバーのアイコンの「返答待ち」の件数を保つためだけに取る。 */
const IDLE_POLL_MS = 30_000

/**
 * セッションへ飛んだあと、そのプロジェクトを見せているウィンドウに「このセッションを前へ」と
 * 頼む知らせ。**全ウィンドウへ送り、受け手が自分で判断する**（そのプロジェクトを見せている
 * ウィンドウだけが動く）。飛んだ先がどのウィンドウかを送り側は知らない（`focusOrSwitch` は
 * 既にあるウィンドウを前に出すか、自分のウィンドウを切り替えるかを Rust が決める）。
 */
const REVEAL_EVENT = 'pike://live-session-reveal'
/**
 * 知らせが切り替えより先に着いたときに待つ長さ。プロジェクトを保持しているだけのウィンドウへ
 * 飛ぶと、Rust はそのウィンドウに切り替えを頼むだけで返る（`focus_project_window_anywhere`）ので、
 * 知らせのほうが先に着きうる。
 */
const REVEAL_WAIT_MS = 15_000

/** 一覧の 1 行。セッションに、どのアカウントのものかと、Pike の側で分かることを足したもの。 */
export interface LiveSessionRow extends LiveSession {
  agent: AgentId
  /** 記録を書いた環境のシェル（`LiveSessionList.shell`）。 */
  shell: ShellType
  configDir: string
  /** 再開するときにエージェントの `configEnv` へ渡す値（`LiveSessionList.configOverride`）。 */
  configOverride: string | null
  /** `cwd` を含む登録済みのプロジェクト。無ければ null（飛ぶとそのディレクトリを開く）。 */
  project: ProjectConfig | null
  /** このウィンドウのターミナルのタブで動いていれば、その id。 */
  tabId: string | null
  /**
   * タブのターミナルをチラ見してよいか（#631 / #633）。**同じ会話の行が 2 つ以上あるときは偽**: 同じ会話を
   * `--resume` で別のプロセスが開いていると、タブはどちらの行にも当たり、そのターミナルで動いているのが
   * どちらのプロセスかを Pike は知らない（タブは Claude の pid を持たない）。覗くと別のプロセスの画面を
   * 見せうるので、印は出すが覗かせない（タブへ移るのは同じ会話なので残す）。
   */
  peekable: boolean
  /** 今見ているプロジェクトのセッションか。 */
  here: boolean
}

/** 着いたウィンドウへ渡すもの（セッションの行から）。行のうち、再開に要る欄をそのまま運ぶ。 */
type SessionReveal = Pick<
  LiveSessionRow,
  'sessionId' | 'attachId' | 'cwd' | 'agent' | 'status' | 'shell' | 'configDir' | 'configOverride'
> & {
  projectId: string
  /** 確認の文面と、開くタブの名前に使う。 */
  name: string
  /** 着いたウィンドウですること。セッションを前に出す、そのディレクトリでシェルを開く、移るだけ。 */
  action: 'session' | 'terminal' | 'project'
}

/**
 * 着いたウィンドウへ渡すもの（プロジェクトの行の「+」から。#748）。そのプロジェクトで新しいエージェントを
 * 起動する（タブバーの ▾ の起動行と同じく、プロジェクトのシェルと今の worktree で開く）。
 */
interface LaunchReveal {
  projectId: string
  action: 'launch'
  command: string
  title: string
}

type RevealPayload = SessionReveal | LaunchReveal

/** アカウントの見出し 1 つと、その下の状態のグループ（#633）。 */
export interface LiveSessionSection {
  key: string
  title: string
  /** 見出しの部品（エージェントと環境はアイコン。`LiveAccountHeading.vue` が描く）。 */
  heading: LiveListHeading
  /** 今のプロジェクトのアカウントか（並びの先頭にする。`stableLiveOrder`）。 */
  current: boolean
  configDir: string
  groups: { status: LiveStatus; sessions: LiveSessionRow[] }[]
  /** プロジェクトごとの表示（#748。`groupLiveByProject`）。 */
  folderGroups: LiveFolderGroup<LiveSessionRow, ProjectConfig>[]
  /** 全セッション（状態の順）。畳んだ見出しに並べる印（`liveStatusMarks`）に使う。 */
  sessions: LiveSessionRow[]
  /** セッションの数（折り畳んだ見出しにも出す）。 */
  total: number
  /** そのうち返答待ちの数。 */
  waiting: number
}

/**
 * アカウントの中を描く順に並べた 1 項目（#748。`sectionEntries`）。パネルと詳細のタブが同じ並びを描く
 * （片方の画面だけに並べ方を足さない）。
 *
 * - `status`：状態の見出し（状態ごとの表示）
 * - `group`：プロジェクトのグループ（#203）の見出し（プロジェクトごとの表示）
 * - `folder`：プロジェクト（「その他」は `project` が null）。畳める
 * - `row`：セッション。`inFolder` はプロジェクトの下に子として並ぶもの（プロジェクトの名前を繰り返さない）
 */
export type LiveEntry =
  | { kind: 'status'; key: string; status: LiveStatus; count: number }
  | { kind: 'group'; key: string; name: string }
  | {
      kind: 'folder'
      key: string
      folder: LiveFolderGroup<LiveSessionRow, ProjectConfig>['folders'][number]
      collapsed: boolean
    }
  | { kind: 'row'; key: string; row: LiveSessionRow; inFolder: boolean; stale: boolean }

/**
 * セッションのアカウントで `line` を走らせる行。**別のアカウントには、エージェントの `configEnv`（Claude なら
 * `CLAUDE_CONFIG_DIR`）を付ける**（付けないと、開いたターミナルが見ているアカウントで探して見つからない）。
 * 既定の `~/.claude` のアカウントには付けない（`configOverride` が無い。付けると `.claude.json` の
 * 置き場が変わる）。
 */
function inAccount(row: Pick<LiveSessionRow, 'agent' | 'configOverride'>, shell: ShellType, line: string): string {
  const env = agentById(row.agent)?.configEnv
  return env && row.configOverride ? withEnv(shell, env, row.configOverride, line) : line
}

/** 裏で動いているセッション（#809）に画面をつなぐコマンド。つなげないものは `null`。 */
function attachLine(row: Pick<LiveSessionRow, 'agent' | 'attachId' | 'configOverride'>, shell: ShellType) {
  const line = row.attachId && agentById(row.agent)?.attach?.(row.attachId)
  return line ? inAccount(row, shell, line) : null
}

/** 再開のコマンド（`claude --resume <id>` など）。 */
function resumeLine(
  row: Pick<LiveSessionRow, 'agent' | 'sessionId' | 'configOverride'>,
  shell: ShellType,
): string | null {
  const line = agentById(row.agent)?.resume(row.sessionId)
  return line ? inAccount(row, shell, line) : null
}

/**
 * 今動いているエージェントのセッションの一覧（#625 / #633）。サイドバーのセッションのパネル
 * （`AgentSessionsPanel.vue`）と、詳細のタブ（`AgentSessionsTab.vue`）が読む。
 *
 * **一覧はアカウント（エージェント × 環境 × 設定ディレクトリ）ごとに分かれて届く**（どれを読むかは
 * Rust の `agent_live.rs` の doc が正本）。先頭は今のプロジェクトのアカウントで、ほかはセッションが
 * あるものだけ。**1 つしか無ければ見出しを出さない**（`showHeadings`。アカウントが 1 つで Codex を
 * 使っていなければ、#625 のころと同じ見た目）。
 *
 * **行は自分の環境のシェルを持つ**（`LiveSessionRow.shell`）。プロジェクトとの照合も、開く
 * ターミナルのシェルも、再開のディレクトリの問い合わせも、そのシェルで行う（Windows のプロジェクトを
 * 開いていても、WSL のセッションは WSL で再開する）。
 *
 * **このストアはサイドバーのアイコンの件数が作る**（`SideBar.vue`）。飛んだ先のウィンドウで
 * タブを前に出す知らせ（`REVEAL_EVENT`）の受け口もここにあるので、プロジェクトを見せる
 * ウィンドウでは必ず生きている。
 */
export const useLiveSessionsStore = defineStore('liveSessions', () => {
  const projectStore = useProjectStore()
  const tabStore = useTabStore()
  const sidebar = useSidebarStore()
  const settings = useSettingsStore()

  const lists = ref<LiveSessionList[]>([])
  /** 前回の答え（JSON）。同じなら `lists` を差し替えない（行の組み直しと描き直しを省く）。 */
  let lastJson = ''
  /** 今のプロジェクトのアカウント（見出しを出さないときに、パネルの上に名前を出す）。 */
  const currentList = computed(() => lists.value.find((l) => l.current) ?? null)
  const configDir = computed(() => currentList.value?.configDir ?? null)
  const account = computed(() => currentList.value?.account ?? null)
  const loading = ref(false)
  /** 一覧をどこで読んだか（`scope`）。切り替え直後に前のアカウントの一覧を出さない。 */
  const loadedFor = ref<string | null>(null)
  /**
   * 最後に取り直した時刻。**相対時刻の表示はこれに依存させる**（`since`）: 中身が同じなら
   * `lists` を差し替えないので、これが無いと「2 分前」が描き直されないまま残る。
   */
  const checkedAt = ref(0)
  let seq = 0

  /**
   * 並べ方（#748）と、畳んだアカウント（#633）・プロジェクト（#748）。**パネルと詳細のタブで 1 つを共有する**
   * ので、ここに置く（キーで前後へ移る順もこれで決まる）。localStorage に置き、マシンの中だけで覚える
   * （設定ディレクトリのパスやプロジェクトの id を含む鍵なので、同期しても他のマシンでは当たらない）。
   */
  const viewMode = ref<LiveViewMode>(asLiveViewMode(loadJson<unknown>(LIVE_VIEW_KEY, 'status')))
  const collapsedAccounts = ref<string[]>(asKeyList(loadJson<unknown>(LIVE_COLLAPSED_KEY, [])))
  const collapsedFolders = ref<string[]>(asKeyList(loadJson<unknown>(LIVE_FOLDER_COLLAPSED_KEY, [])))

  function setViewMode(mode: LiveViewMode) {
    viewMode.value = mode
    saveJson(LIVE_VIEW_KEY, mode)
  }

  /**
   * 長く動いていないアイドルのセッション（薄く出すもの）を一覧から隠すか（#748）。**隠すのはアイドルだけ**:
   * 返答待ちは長く放置していても、こちらの返事を待っているので隠さない。薄く出す設定（`liveSessionsDimStale`）を
   * 止めているあいだは効かない（何が隠れるかが見えないため）。
   */
  const hideStaleIdle = ref(loadJson<unknown>(LIVE_HIDE_STALE_KEY, false) === true)
  function setHideStaleIdle(hide: boolean) {
    hideStaleIdle.value = hide
    saveJson(LIVE_HIDE_STALE_KEY, hide)
  }

  /**
   * 畳む・開く。**書く直前に読み直し、なりたい状態を渡す**（`withCollapsedKey`）: 別のウィンドウのパネルが
   * 畳んだぶんを、このウィンドウの古い写しで消さない（`storage.ts` の `rememberAskedKey` と同じ理由）。
   */
  function setCollapsed(storageKey: string, target: typeof collapsedAccounts, key: string, collapse: boolean) {
    const next = withCollapsedKey(asKeyList(loadJson<unknown>(storageKey, [])), key, collapse)
    saveJson(storageKey, next)
    target.value = next
  }
  const isAccountCollapsed = (key: string) => collapsedAccounts.value.includes(key)
  const isFolderCollapsed = (key: string) => collapsedFolders.value.includes(key)
  const setAccountCollapsed = (key: string, collapse: boolean) =>
    setCollapsed(LIVE_COLLAPSED_KEY, collapsedAccounts, key, collapse)
  const setFolderCollapsed = (key: string, collapse: boolean) =>
    setCollapsed(LIVE_FOLDER_COLLAPSED_KEY, collapsedFolders, key, collapse)

  // 別のウィンドウで変えたぶんも写す（`storage` は書いたウィンドウ以外に届く）。写さないと、次にここで押したとき、
  // その変化が押していない見出しにまとめて現れる。
  function onStorage(e: StorageEvent) {
    if (e.key === LIVE_COLLAPSED_KEY) collapsedAccounts.value = asKeyList(loadJson<unknown>(LIVE_COLLAPSED_KEY, []))
    else if (e.key === LIVE_FOLDER_COLLAPSED_KEY)
      collapsedFolders.value = asKeyList(loadJson<unknown>(LIVE_FOLDER_COLLAPSED_KEY, []))
    else if (e.key === LIVE_VIEW_KEY) viewMode.value = asLiveViewMode(loadJson<unknown>(LIVE_VIEW_KEY, 'status'))
    else if (e.key === LIVE_HIDE_STALE_KEY) hideStaleIdle.value = loadJson<unknown>(LIVE_HIDE_STALE_KEY, false) === true
  }
  window.addEventListener('storage', onStorage)
  onScopeDispose(() => window.removeEventListener('storage', onStorage))

  /** パネルか詳細のタブ（シングルトン）が見えているか。 */
  const viewing = computed(() => {
    if (sidebar.isVisible('sessions')) return true
    const tab = tabStore.tabs.find((t) => t.kind === 'agent-sessions')
    return !!tab && tabStore.isTabVisible(tab.id)
  })

  /**
   * 一覧を読む場所の鍵（プロジェクトと、参照している worktree）。**アカウントは `activeRoot` で
   * 解決する**（使用量の表示と同じ。worktree ごとに `CLAUDE_CONFIG_DIR` を変える構成で、選んだ
   * worktree のアカウントになる）。これが変わったら一覧を捨てて読み直す。
   */
  const scope = computed(() => {
    const project = projectStore.currentProject
    return project ? `${project.id}\n${projectStore.activeRoot}` : null
  })

  /**
   * セッションが作った PR の状態（#814）。環境（`livePlaceKey`）→ URL の順に引く。読めないもの（`gh` が
   * 無いなど）は null で、番号のリンクだけを出す。
   */
  const prStatuses = ref(new Map<string, Map<string, PrStatus | null>>())
  const prStatus = (row: Pick<LiveSessionRow, 'shell'>, url: string): PrStatus | null =>
    prStatuses.value.get(livePlaceKey(row.shell))?.get(url) ?? null
  /** セッションに付ける review の印（`sessionReview`）。 */
  const reviewOf = (row: LiveSessionRow): PrAttention | null =>
    sessionReview(
      row,
      (row.job?.prs ?? []).map((url) => prStatus(row, url)),
    )

  /**
   * 状態を聞いてよい PR か。**GitHub と分かっているホスト（github.com と、設定で対応付けたもの）だけ**にする。
   * URL はセッションの記録から来るので、知らないホストへ `gh` を走らせると、押してもいないのに外へ通信し、
   * `GH_ENTERPRISE_TOKEN` があればそのホストへトークンを送る。
   */
  const canAskPr = (url: string) => parseForge(url)?.issues === 'github'
  /** PR の状態をまだ聞いていないセッション（review の印が付くかが決まっていない）。 */
  const isPrUnknown = (row: LiveSessionRow) => {
    const known = prStatuses.value.get(livePlaceKey(row.shell))
    return (row.job?.prs ?? []).some((url) => canAskPr(url) && !known?.has(url))
  }

  const prsLoading = new Set<string>()
  /**
   * PR の状態を取り直す。**一覧を見ているあいだだけ、一覧を取り直すたびに呼ぶ。** 間引くのは Rust の側で
   * （`issues_pr_statuses` が 60 秒覚える）、ウィンドウを何枚開いても `gh` は PR ごとに 1 回で済む。
   * 環境ごとに分けて待つ（冷えた WSL の答えに、Windows のぶんまで待たせない）。
   */
  function refreshPrs() {
    const byPlace = new Map<string, { shell: ShellType; urls: Set<string> }>()
    for (const { shell, sessions } of lists.value) {
      const place = livePlaceKey(shell)
      const hit = byPlace.get(place) ?? { shell, urls: new Set() }
      byPlace.set(place, hit)
      for (const url of sessions.flatMap((s) => s.job?.prs ?? []).filter(canAskPr)) hit.urls.add(url)
    }
    for (const [place, { shell, urls }] of byPlace) {
      if (urls.size > 0) void refreshPlacePrs(place, shell, [...urls])
    }
  }

  async function refreshPlacePrs(place: string, shell: ShellType, urls: string[]) {
    if (prsLoading.has(place)) return
    prsLoading.add(place)
    try {
      const statuses = await issuesPrStatuses(shell, urls)
      const found = new Map(urls.map((url, i) => [url, statuses[i] ?? null]))
      // ほぼ毎回同じ答えなので、変わったときだけ差し替える（一覧の並べ替えと描画をやり直させない）。
      const known = prStatuses.value.get(place) ?? []
      if (JSON.stringify([...found]) !== JSON.stringify([...known])) prStatuses.value.set(place, found)
    } catch {
      // Rust は読めない PR を null で返すので、ここへ来るのは IPC の失敗だけ。前の状態を残す。
    } finally {
      prsLoading.delete(place)
    }
  }

  async function refresh() {
    const project = projectStore.currentProject
    const key = scope.value
    if (!project || !key) return
    const mine = ++seq
    loading.value = true
    try {
      const found = await agentLiveSessions(project.shell, projectStore.activeRoot)
      if (mine !== seq || scope.value !== key) return
      const json = JSON.stringify(found)
      if (json !== lastJson || loadedFor.value !== key) {
        lastJson = json
        lists.value = found
      }
      loadedFor.value = key
      checkedAt.value = Date.now()
      if (viewing.value) refreshPrs()
    } catch {
      // Rust は失敗を空の一覧で返すので、ここへ来るのは IPC そのものの失敗だけ。前の一覧を残す。
    } finally {
      if (mine === seq) loading.value = false
    }
  }

  /**
   * ポーリングの 1 回。**前の取得が返っていなければ飛ばす**: `refresh` は呼ぶたびに `seq` を
   * 進めて前の答えを捨てるので、取得が間隔より長くかかる環境（`wsl.exe` に落ちる冷えた
   * distro）で重ねると、どの答えも採られないまま問い合わせだけが積み上がる。
   */
  function poll() {
    if (!loading.value) void refresh()
  }

  // 間隔ごとに 1 本ずつ持つ。**遅いほうはプロジェクトがあるあいだ常に回し**（見ているかの
  // 切り替えで張り直すと、30 秒より短い間隔で切り替えるたびに数え直しになって、アイコンの件数が
  // 古いまま残る）、速いほうは見ているあいだだけ足す。1 本のまま tick の中で空振りさせないのは、
  // `useFocusPolling` がウィンドウへ戻ったとき先頭の間隔だけを撃つため。
  const fastPolling = useFocusPolling([{ every: VIEWING_POLL_MS, tick: poll }])
  const slowPolling = useFocusPolling([{ every: IDLE_POLL_MS, tick: poll }])

  watch(
    scope,
    (key) => {
      seq++
      lists.value = []
      lastJson = ''
      loadedFor.value = null
      loading.value = false
      if (key === null) {
        slowPolling.stop()
        return
      }
      slowPolling.start()
      void refresh()
    },
    { immediate: true },
  )

  watch(
    [scope, viewing],
    ([id, v], old) => {
      if (id === null || !v) {
        fastPolling.stop()
        return
      }
      fastPolling.start()
      // 見始めたときは待たずに取る（最長 30 秒前の一覧のまま開かない）。プロジェクトが変わった
      // ときは上の watch が取っている。
      if (old && old[0] === id && !old[1]) poll()
    },
    { immediate: true },
  )

  /**
   * セッションの鍵（`liveSessionTabKey`。理由は `tabForSession` の doc）→ このウィンドウのターミナルの
   * タブ。保持中の他のプロジェクトのタブも含む。
   *
   * **出所は 2 つで、今動いている報告を優先する。** `agentRun` は同梱の mod が知らせる今の
   * セッションで、`agentSession` はそのタブで最後に動いていたセッション（保存に載り、復元で
   * `--resume` する相手）。後者だけを持つタブは、mod が動いていないか、復元の直後でまだ報告が
   * 来ていないもの。**今は別のセッションを動かしているタブの `agentSession` は使わない**
   * （古いセッションへ飛ぼうとして、別の会話のタブを選ぶことになる）。
   */
  const tabBySession = computed(() => {
    const map = new Map<string, string>()
    // タブの鍵。シェルを指定していないタブは、そのプロジェクトのシェルで開いている（保持中の別の
    // プロジェクトも、登録していないディレクトリも。`findProject`）。**プロジェクトを引けないタブは
    // 突き合わせない**（今のプロジェクトのシェルで代用すると、別の環境の鍵が付く）。
    const keyOf = (tab: TerminalTab & TabOwner, agent: AgentId, id: string): string | null => {
      const shell = tab.shell ?? (tab.projectId ? projectStore.findProject(tab.projectId)?.shell : undefined)
      return shell ? liveSessionTabKey(agent, shell, id) : null
    }
    // 裏のセッションにつないだタブ（`attachId`）は、下の `tabByAttach` だけで引く。
    for (const tab of tabStore.tabs) {
      if (tab.kind !== 'terminal' || tab.attachId || !tab.agentSession) continue
      const running = tab.agentRun?.sessionId
      if (running && running !== tab.agentSession.id) continue
      const key = keyOf(tab, tab.agentSession.agent, tab.agentSession.id)
      if (key && !map.has(key)) map.set(key, tab.id)
    }
    for (const tab of tabStore.tabs) {
      if (tab.kind !== 'terminal' || tab.attachId || !tab.agentRun?.sessionId) continue
      const key = keyOf(tab, tab.agentRun.agent, tab.agentRun.sessionId)
      if (key) map.set(key, tab.id)
    }
    return map
  })

  const attachKey = (shell: ShellType, attachId: string) => `${livePlaceKey(shell)}\n${attachId}`
  /** 裏のセッションの画面をつないでいるタブ（#809）。切り離して残ったもの（`exitCode`）は除く。 */
  const tabByAttach = computed(() => {
    const map = new Map<string, string>()
    for (const tab of tabStore.tabs) {
      if (tab.kind !== 'terminal' || !tab.attachId || !tab.shell || tab.exitCode != null) continue
      map.set(attachKey(tab.shell, tab.attachId), tab.id)
    }
    return map
  })

  /**
   * セッションを動かしているこのウィンドウのタブ。行の `tabId` と同じ答えを、その時点のタブから引く
   * （チラ見の取り直しが使う。#631。ホバーを始めたときに掴んだ行のオブジェクトは、一覧が組み直されても
   * 差し替わらないので、その `tabId` を読み続けると閉じたタブを指したままになる）。
   *
   * **突き合わせはエージェント・環境・セッション id の組で行う**（#633。理由は `liveSessionTabKey` の doc）。
   * **裏のセッションは、画面をつないだタブだけを引く**（#809）。前に同じ会話を動かしていたタブには、もう居ない。
   */
  function tabForSession(row: Pick<LiveSessionRow, 'agent' | 'shell' | 'sessionId' | 'attachId'>): string | null {
    if (row.attachId) return tabByAttach.value.get(attachKey(row.shell, row.attachId)) ?? null
    return tabBySession.value.get(liveSessionTabKey(row.agent, row.shell, row.sessionId)) ?? null
  }

  /**
   * セッションの居場所と突き合わせるプロジェクト。**今のプロジェクトは必ず入れる**: 登録せずに
   * 開いているディレクトリ（#230）は `projects` に居ない。一覧の行と、飛ぶときの main worktree
   * からの引き直しが同じものを読む。
   */
  const candidates = computed(() => {
    const project = projectStore.currentProject
    const list = [...projectStore.projects]
    if (project && !list.some((p) => p.id === project.id)) list.push(project)
    return list
  })

  /** 一覧ごとの行。**照合は一覧の環境のシェルで行う**（WSL のセッションを Windows のプロジェクトと取り違えない）。 */
  const listRows = computed(() => {
    const project = projectStore.currentProject
    if (!project || loadedFor.value !== scope.value) return []
    // 同じ鍵の行の数（同じ会話を `--resume` で 2 つ目のプロセスが開いたとき 2 以上になる）。
    const sameKey = new Map<string, number>()
    for (const list of lists.value) {
      for (const s of list.sessions) {
        const key = liveSessionTabKey(list.agent, list.shell, s.sessionId)
        sameKey.set(key, (sameKey.get(key) ?? 0) + 1)
      }
    }
    return lists.value.map((list) => ({
      list,
      rows: list.sessions.map((s: LiveSession): LiveSessionRow => {
        const owner = projectForCwd(s.cwd, list.shell, candidates.value)
        const tabId = tabForSession({ ...s, agent: list.agent, shell: list.shell })
        return {
          ...s,
          agent: list.agent,
          shell: list.shell,
          configDir: list.configDir,
          configOverride: list.configOverride,
          project: owner,
          tabId,
          // つないだタブは相手のプロセスが 1 つに決まるので、同じ会話の行が他にあっても覗ける。
          peekable:
            !!tabId && (!!s.attachId || sameKey.get(liveSessionTabKey(list.agent, list.shell, s.sessionId)) === 1),
          here: owner?.id === project.id,
        }
      }),
    }))
  })

  const rows = computed(() => listRows.value.flatMap((l) => l.rows))

  /**
   * アカウントの見出しごとのグループ。並びは固定の順（`stableLiveOrder`。Rust が返す順は動く）。
   * 見出しに環境を足すのは、一覧が 2 つ以上の環境にまたがるときだけ。distro の名前を文字で添えるのは、
   * WSL の distro が 2 つ以上あるときだけ（アイコンが同じなので）。
   */
  /**
   * 長く動いていないセッションか（#748。`isStaleLiveSession`）。設定で止められる。**取り直すたびに判定し直させる**
   * （`checkedAt` を読む。`since` と同じ理由）。review の印が付くもの（#814）は入れない（利用者を待っているので、
   * 薄くしたり隠したりしない）。PR の状態をまだ聞いていないものも、印が付くかもしれないので入れない。
   */
  const staleKeys = computed(() => {
    if (!settings.liveSessionsDimStale) return new Set<string>()
    const now = checkedAt.value || Date.now()
    const stale = rows.value.filter((r) => isStaleLiveSession(r, now) && !reviewOf(r) && !isPrUnknown(r))
    return new Set(stale.map(liveRowKey))
  })
  const isStale = (row: LiveSessionRow) => staleKeys.value.has(liveRowKey(row))
  const isHiddenStale = (row: LiveSessionRow) => hideStaleIdle.value && row.status === 'idle' && isStale(row)
  /** 隠しているセッションの数（切り替えのボタンに出す）。 */
  const hiddenStaleCount = computed(() => rows.value.filter(isHiddenStale).length)

  const sections = computed<LiveSessionSection[]>(() => {
    const places = new Set(listRows.value.map(({ list }) => livePlaceKey(list.shell)))
    const distros = new Set(
      listRows.value.flatMap(({ list }) => (list.shell.kind === 'wsl' ? [livePlaceKey(list.shell)] : [])),
    )
    const all = listRows.value.map(({ list, rows: listed }) => {
      const rows = listed.filter((r) => !isHiddenStale(r))
      const groups = groupLiveSessions(rows)
      return {
        key: liveListKey(list),
        title: liveListTitle(list, places.size > 1),
        heading: liveListHeading(list, places.size > 1, distros.size > 1),
        current: list.current,
        configDir: list.configDir,
        groups,
        folderGroups: groupLiveByProject<LiveSessionRow, ProjectConfig>(rows, projectStore.groups),
        sessions: groups.flatMap((g) => g.sessions),
        total: rows.length,
        waiting: rows.filter((r) => r.status === 'waiting').length,
      }
    })
    return stableLiveOrder(all)
  })

  /**
   * アカウントの中を、今の並べ方で描く順に並べる（#748。`LiveEntry`）。**描く順とキーで移る順の両方がこれを読む**
   * （順の決め方を 2 か所に持たない）。`includeCollapsed` でなければ、畳んだプロジェクトの子の行は入れない。
   * 鍵はアカウントの中で一意（同じプロジェクトが別のアカウントにも出るので、描く側はアカウントの鍵と組にする）。
   */
  function walkSection(section: LiveSessionSection, includeCollapsed: boolean): LiveEntry[] {
    const rowEntry = (row: LiveSessionRow, inFolder: boolean): LiveEntry => ({
      kind: 'row',
      key: `row:${liveRowKey(row)}`,
      row,
      inFolder,
      stale: staleKeys.value.has(liveRowKey(row)),
    })
    if (viewMode.value === 'status') {
      return section.groups.flatMap((g): LiveEntry[] => [
        { kind: 'status', key: `status:${g.status}`, status: g.status, count: g.sessions.length },
        ...g.sessions.map((row) => rowEntry(row, false)),
      ])
    }
    return section.folderGroups.flatMap((g): LiveEntry[] => [
      ...(g.name ? [{ kind: 'group' as const, key: `group:${g.name}`, name: g.name }] : []),
      ...g.folders.flatMap((folder): LiveEntry[] => {
        const collapsed = isFolderCollapsed(folder.key)
        return [
          { kind: 'folder', key: `folder:${folder.key}`, folder, collapsed },
          ...(collapsed && !includeCollapsed ? [] : folder.sessions.map((row) => rowEntry(row, true))),
        ]
      }),
    ])
  }

  /** アカウントの鍵 → 描く順（`walkSection`）。描くたびに組み直さないよう computed にしておく。 */
  const entries = computed(() => new Map(sections.value.map((s) => [s.key, walkSection(s, false)])))
  const sectionEntries = (section: LiveSessionSection): LiveEntry[] => entries.value.get(section.key) ?? []

  /**
   * 一覧の順（#748。キーで前後へ移るときの順）。**パネルに見えている順**で、アカウントはパネルの並び
   * （`panelLiveOrder`）。`includeCollapsed` でなければ畳んだアカウントとプロジェクトを飛ばす。
   */
  function listOrder(includeCollapsed: boolean): LiveSessionRow[] {
    const headings = showHeadings.value
    return panelLiveOrder(sections.value, isAccountCollapsed).flatMap((s) => {
      if (!includeCollapsed && headings && isAccountCollapsed(s.key)) return []
      const list = includeCollapsed ? walkSection(s, true) : sectionEntries(s)
      return list.flatMap((e) => (e.kind === 'row' ? [e.row] : []))
    })
  }

  /**
   * キーで一覧の前後のセッションへ移る（#748）。**今いる行は、作業中のタブで動いているセッション**（無ければ
   * 先頭か末尾から）。`waitingOnly` なら返答待ちだけを数え、畳んだものも含める（畳んでいても返答待ちへは
   * 行けるように）。移る先は行を押したときと同じ（`jump`）。
   */
  async function step(direction: 1 | -1, waitingOnly: boolean): Promise<void> {
    const order = listOrder(waitingOnly)
    const active = tabStore.activeTabId
    const current = active ? order.findIndex((r) => r.tabId === active) : -1
    const wanted = (r: LiveSessionRow) => !waitingOnly || r.status === 'waiting'
    // **今いるタブの行は飛ばす。** 同じ会話の行が 2 つあると（`peekable` が偽の場合）どちらも同じタブを持つので、
    // 飛ばさないと 2 つ目へ移ってまた同じタブを開き、そこから先へ進めなくなる。
    const at = nextLiveIndex(order, current, direction, (r) => wanted(r) && (!active || r.tabId !== active))
    if (at === null) {
      // 当たるのが今いるタブだけなら、移らずに済ませる。
      if (current !== -1 && order.some((r) => r.tabId === active && wanted(r))) return
      useStatusMessageStore().show({
        text: t(waitingOnly ? 'liveSessions.noWaiting' : 'liveSessions.noSessions'),
        variant: 'warn',
      })
      return
    }
    await jump(order[at])
  }
  /** 見出しを出すか。一覧が 1 つなら出さない（#625 のころと同じ見た目）。 */
  const showHeadings = computed(() => sections.value.length > 1)
  /** サイドバーのアイコンの件数。**全アカウントの合計**（Codex は返答待ちを持たない）。 */
  const waitingCount = computed(() => rows.value.filter((r) => r.status === 'waiting').length)
  /** 一覧が空のときに出す文言（i18n のキー）。最初の取得が返るまでは「読み込み中」。 */
  const emptyKey = computed(() => (loading.value && loadedFor.value === null ? 'common.loading' : 'liveSessions.empty'))

  /**
   * セッションの居る場所へ飛ぶ。行き先は 4 段に落ちる:
   *
   * 1. **このウィンドウのターミナルで動いているなら、そのタブ**（保持中の別プロジェクトなら
   *    そこへ切り替えてから）。
   * 2. **裏で動いているセッション（#809）なら、今のプロジェクトのまま、画面をつなぐタブを開く**
   *    （`openAttached`。利用者の判断）。どこにも画面が無く、プロジェクトを移らなくても返事ができるため。
   *    同じプロセスにつながるので確認も要らない。プロジェクトへは右クリックから移れる（`goToOwner`）。
   * 3. **`cwd` を含む登録済みのプロジェクト**。`cwd` を直に含むものが無ければ、git の main
   *    worktree から引き直す（利用者の判断。リポジトリの外に作った worktree で動いている
   *    セッションも、元のプロジェクトへ寄せる）。そのプロジェクトを見せているウィンドウで
   *    `reveal` が動く（このウィンドウなら直に呼び、別のウィンドウなら `REVEAL_EVENT` で頼む）。
   * 4. **どれでもなければ、そのディレクトリを開く**（`openDirectory`。登録するかは設定に従う）。
   */
  async function jump(row: LiveSessionRow) {
    if (!projectStore.currentProject) return
    // 行の `tabId` ではなく今のタブから引く（続けて押したとき、組み直す前の行で 2 枚目を開かない）。
    const tabId = tabForSession(row)
    if (tabId && (await focusSessionTab(tabId))) return
    if (row.attachId) {
      // 既にあるタブへ移れなかった（切り替えを断った）なら、そこで終える。2 枚目をつながず、
      // 断ったばかりなのに `cwd` のプロジェクトへ移すこともしない。
      if (tabId) return
      // 別のウィンドウでつないでいれば、そちらへ。2 枚つなぐと、知らせがどちらに届くか決まらない。
      if (await revealAttachedTerminal(row.attachId).catch(() => false)) return
      // 聞いているあいだに、続けて押したぶんが開いていることがある。
      const opened = tabForSession(row)
      if (opened) return void (await focusSessionTab(opened))
      if (openAttached(row)) return
    }
    await goTo(row, 'session')
  }

  /**
   * セッションの環境でターミナルを開くときのシェル。**今のプロジェクトがセッションと同じ環境なら
   * プロジェクトのもの**（利用者が選んだシェル）。
   */
  function shellFor(row: Pick<LiveSessionRow, 'shell'>): ShellType {
    const own = projectStore.currentProject?.shell
    return own && livePlaceKey(own) === livePlaceKey(row.shell) ? own : row.shell
  }

  /**
   * 裏のセッションに画面をつなぐタブを、今のプロジェクトに開く（#809）。つなげないものなら `false`。
   * 切り離す（Ctrl+Z）とコマンドが終わり、タブも閉じる。
   */
  function openAttached(row: LiveSessionRow): boolean {
    const shell = shellFor(row)
    const line = attachLine(row, shell)
    if (!line || !row.attachId) return false
    tabStore.addTerminalTab({
      cwd: row.cwd,
      shell,
      autoStart: line,
      title: row.name ?? liveSessionLabel(row),
      closeOnExit: true,
      keepOnError: true,
      attachId: row.attachId,
    })
    return true
  }

  /** セッションのプロジェクトへ移るだけ（右クリック。裏のセッションでは、行を押しても移らないため）。 */
  const goToOwner = (row: LiveSessionRow) => goTo(row, 'project')

  /**
   * このウィンドウのセッションのタブを選ぶ。**タブが保持中の別のプロジェクトのものなら、
   * そこへ切り替えてから**（`tabBySession` は保持中のぶんも含むので、そのまま選ぶと見えていない
   * プロジェクトのタブを選ぶことになる）。選べたら `true`。
   */
  async function focusSessionTab(tabId: string): Promise<boolean> {
    const tab = tabStore.tabs.find((t) => t.id === tabId)
    if (!tab) return false
    if (tab.projectId && tab.projectId !== projectStore.currentProject?.id) {
      await projectStore.openProject(tab.projectId, 'switch')
      // **切り替わったかを確かめてから選ぶ**（root が無いと確認を出して戻る。
      // `useAgentNotice.ts` の `handleActivated` と同じ理由）。
      if (projectStore.currentProject?.id !== tab.projectId) return false
    }
    tabStore.focusTerminal(tab.id)
    return true
  }

  /**
   * セッションのディレクトリでシェルだけを開く（右クリックの「そこでターミナルを開く」）。
   * 行き先の決め方は `jump` の 2 段目以降と同じで、着いたウィンドウでタブを足す。
   */
  async function openTerminalAt(row: LiveSessionRow) {
    await goTo(row, 'terminal')
  }

  /**
   * セッションのプロジェクトへ行き、そのプロジェクトを見せているウィンドウで `action` をさせる。
   * プロジェクトが無ければディレクトリを開く（登録するかは設定に従う）。
   */
  async function goTo(row: LiveSessionRow, action: SessionReveal['action']) {
    if (!projectStore.currentProject) return
    const owner = row.project ?? (await projectFromMainWorktree(row.cwd, row.shell))
    if (!owner) {
      // シェルを開くだけならプロジェクトは要らない。今のウィンドウでそのディレクトリに開く
      // （シェルはセッションの環境のもの）。
      if (action === 'terminal') tabStore.addTerminalTab({ cwd: row.cwd, shell: row.shell })
      else await projectStore.openDirectory(openablePathForShell(row.shell, row.cwd))
      return
    }
    await goToProject(owner, {
      projectId: owner.id,
      sessionId: row.sessionId,
      attachId: row.attachId,
      cwd: row.cwd,
      name: row.name ?? liveSessionLabel(row),
      action,
      agent: row.agent,
      status: row.status,
      shell: row.shell,
      configDir: row.configDir,
      configOverride: row.configOverride,
    })
  }

  /**
   * プロジェクトの行の「+」（#748）。そのプロジェクトへ行き、見せているウィンドウで新しいエージェントを起動する
   * （行き先の決め方はセッションへ飛ぶときと同じ。`goToProject`）。
   */
  async function launchIn(project: ProjectConfig, command: string, title: string) {
    await goToProject(project, { projectId: project.id, action: 'launch', command, title })
  }

  /** `owner` を見せているウィンドウ（無ければこのウィンドウを切り替えて）で `reveal` させる。 */
  async function goToProject(owner: ProjectConfig, payload: RevealPayload) {
    const project = projectStore.currentProject
    if (!project) return
    if (owner.id !== project.id) {
      // **このウィンドウが保持しているなら、ここで切り替えて待つ。** `focusOrSwitch` は保持している
      // ウィンドウ（自分を含む）に切り替えを頼むだけで返るので、待てない。
      // それ以外は、見せているか保持しているウィンドウを Rust に前へ出させる（`focusProjectWindow`
      // が真）。**その答えで送り先の有無を決める**: 着いたウィンドウが知らせを受けて動く。
      // どこにも無ければ、このウィンドウで開く（`switch`。root が無ければ clone を勧める）。
      const local = projectStore.parkedProjectIds.includes(owner.id)
      if (!local && (await focusProjectWindow(owner.id).catch(() => false))) {
        void emit(REVEAL_EVENT, payload)
        return
      }
      await projectStore.openProject(owner.id, 'switch')
    }
    // 切り替えが断られた（root が無く clone も断った、など）なら何もしない。
    if (projectStore.currentProject?.id === owner.id) await reveal(payload)
  }

  /**
   * セッションのプロジェクトを新しいウィンドウで開く（今のウィンドウは切り替えない）。既に
   * どこかのウィンドウが開いていれば、Rust がそちらを前に出す（`placeProject` の `window`）。
   */
  async function openInNewWindow(row: LiveSessionRow) {
    const project = projectStore.currentProject
    if (!project) return
    const owner = row.project ?? (await projectFromMainWorktree(row.cwd, row.shell))
    if (owner) await projectStore.openProject(owner.id, 'window')
    else await projectStore.openDirectory(openablePathForShell(row.shell, row.cwd), 'window')
  }

  /**
   * 閉じればこのセッションが終わる、と言い切れるタブ（#816）。**今そこで動いていると mod が報告している
   * タブだけ**: `agentSession` しか持たないタブは、同じ会話を別の場所で開き直したあとかもしれない。
   * 同じ会話の行が 2 つあるとき（`peekable` が偽）も、どちらのプロセスのタブか分からないので外す。
   * ピン留めしたタブは閉じない。
   */
  function closableTab(row: LiveSessionRow): string | null {
    const id = row.peekable ? tabForSession(row) : null
    const tab = id ? tabStore.tabs.find((t) => t.id === id) : undefined
    if (tab?.kind !== 'terminal' || tab.pinned) return null
    return tab.agentRun?.sessionId === row.sessionId ? tab.id : null
  }

  /**
   * 一覧から終了できるセッションか（#816）。裏で動いているものと、このウィンドウのタブで動いているもの
   * だけ。Pike の外のものは、プロセスを強制終了するほかに手段が無いので扱わない。
   */
  function canStop(row: LiveSessionRow): boolean {
    if (!row.attachId) return closableTab(row) !== null
    const tabId = tabForSession(row)
    return !tabStore.tabs.some((tab) => tab.id === tabId && tab.pinned)
  }

  /**
   * セッションを終了する（#816）。会話の記録は残る。裏のセッションは `claude stop`、タブで動いている
   * ものはタブを閉じる。
   *
   * **必ず確認する。** 行の `status` は前の取得の時点のもので、稼働中かで出し分けると、そのあいだに
   * 始まったターンを黙って止める。タブのほうは閉じるタブの名前も見せる: 強制終了された claude の
   * `agentRun` は残りうるので、別の作業をしているシェルを指していないかを利用者が確かめられるように。
   */
  async function stop(row: LiveSessionRow) {
    const name = liveSessionLabel(row)
    if (!row.attachId) {
      const tabId = closableTab(row)
      const tab = tabStore.tabs.find((x) => x.id === tabId)
      if (!tab) return
      if (!(await confirmDialog(t('liveSessions.confirmStopTab', { name, tab: tabDisplayTitle(tab) })))) return
      // 確認に答えるあいだに、別のセッションに替わったり別のタブへ移ったりしていれば何もしない。
      if (closableTab(row) === tab.id) await tabStore.closeTabs([tab.id], { confirmBusy: false })
      void refresh()
      return
    }
    if (!(await confirmDialog(t('liveSessions.confirmStop', { name })))) return
    const status = useStatusMessageStore()
    status.show({ text: t('liveSessions.stopping', { name }), variant: 'loading' })
    // つないだタブは止める前に控える。止まると先に attach が終わり、`tabByAttach` から外れることがある。
    const attached = tabForSession(row)
    try {
      await agentLiveSessionStop(row.shell, row.configDir, row.configOverride, row.attachId)
      status.show({ text: t('liveSessions.stopped', { name }), variant: 'success' })
      // つないでいた画面を残さない（相手がもう居ない）。
      if (attached) await tabStore.closeTabs([attached], { confirmBusy: false })
    } catch (e) {
      status.show({
        text: t('liveSessions.stopFailed', { name, error: String(e) }),
        variant: 'error',
        durationMs: 6000,
      })
    }
    void refresh()
  }

  /** クリップボードへ写し、ステータスバーで知らせる。 */
  async function copy(text: string) {
    const status = useStatusMessageStore()
    try {
      await navigator.clipboard.writeText(text)
      status.show({ text: t('common.copied'), durationMs: 2000 })
    } catch (e) {
      status.show({ text: String(e), variant: 'error', durationMs: 6000 })
    }
  }

  /** 右クリックのコピー 3 つ。何を写すかの正本（パネルとタブが同じものを呼ぶ）。 */
  const copySessionId = (row: LiveSessionRow) => copy(row.sessionId)
  const copyResumeCommand = (row: LiveSessionRow) => {
    // 裏のセッションを `--resume` すると同じ会話を 2 つのプロセスが持つので、つなぐ行を写す。
    const line = attachLine(row, row.shell) ?? resumeLine(row, row.shell)
    if (line) void copy(line)
  }
  const copyCwd = (row: LiveSessionRow) => copy(row.cwd)

  /** `cwd` の git の main worktree を root に持つ（または含む）登録済みのプロジェクト。 */
  async function projectFromMainWorktree(cwd: string, shell: ShellType): Promise<ProjectConfig | null> {
    let list: GitWorktree[]
    try {
      list = await gitWorktreeList(cwd, shell)
    } catch {
      return null
    }
    const main = list.find((w) => w.isMain)
    if (!main || rootKey(main.path) === rootKey(cwd)) return null
    return projectForCwd(main.path, shell, candidates.value)
  }

  /**
   * 今の状態になってからの時間（「2 分前」）。**取り直すたびに描き直させる**（`checkedAt` を
   * 読んで依存を張る）。中身が同じなら `sessions` を差し替えないので、`relativeTime` を素で
   * 呼ぶと最初に描いた値のまま残る。
   */
  function since(ms: number | null): string | null {
    void checkedAt.value
    return ms ? relativeTime(ms) : null
  }

  /** 切り替えを待っている知らせ（`REVEAL_WAIT_MS` まで）。 */
  let pending: { payload: RevealPayload; until: number } | null = null

  /**
   * セッションを前に出す（`jump` と `REVEAL_EVENT` の受け手）。**そのプロジェクトを見せている
   * ウィンドウだけが動く。** まだ切り替わっていなければ、切り替わるまで待つ。
   *
   * - **そのセッションのタブがあれば選ぶ**（`tabBySession`）
   * - **無ければ、セッションのディレクトリで再開のタブを開く**（利用者の判断。コマンドは表の
   *   `AgentDef.resume`。別のアカウントの Claude には `CLAUDE_CONFIG_DIR` を付ける＝`resumeLine`）。そのディレクトリを含む worktree へも切り替える（パネルが同じ場所を見るように）。
   *   **開く前に確認する**: 一覧に出ている時点でそのセッションはどこかで動いているので、
   *   再開すると同じ会話を 2 つのプロセスが持つことになる
   */
  async function reveal(payload: RevealPayload) {
    const project = projectStore.currentProject
    if (!project || project.id !== payload.projectId) {
      // このウィンドウが保持しているプロジェクトなら、Rust が切り替えを頼んでいる途中かもしれない。
      // **ほかのウィンドウが見せているなら待たない**（そちらが処理する。待つと、あとで利用者が
      // 自分で切り替えたときに、頼まれていない確認やタブが出る）。
      if (!projectStore.parkedProjectIds.includes(payload.projectId)) return
      const shownElsewhere = await projectWindowList()
        .then((list) => list.some((w) => w.shown === payload.projectId))
        .catch(() => false)
      if (shownElsewhere) return
      // **問い合わせのあいだに切り替わっていたら、待たずに今やる**（切り替えの watch はもう
      // 済んでいるので、待つと拾われない）。
      if (projectStore.currentProject?.id === payload.projectId) await reveal(payload)
      else pending = { payload, until: Date.now() + REVEAL_WAIT_MS }
      return
    }
    pending = null
    await windowRestore().catch(() => {})
    if (payload.action === 'launch') {
      // タブバーの ▾ の起動行と同じ置き場（プロジェクトのシェルと、選んでいる worktree）。
      tabStore.addTerminalTab({
        cwd: projectStore.activeRoot,
        shell: project.shell,
        autoStart: payload.command,
        title: payload.title,
      })
      return
    }
    if (payload.action === 'project') return
    // `projectForCwd` は同じ環境のプロジェクトしか返さないので、ふつうはプロジェクトのシェルになる。
    const shell = shellFor(payload)
    if (payload.action === 'terminal') {
      tabStore.addTerminalTab({ cwd: payload.cwd, shell })
      return
    }
    const tabId = tabForSession(payload)
    if (tabId) {
      await focusSessionTab(tabId)
      return
    }
    const autoStart = resumeLine(payload, shell)
    if (!autoStart) return
    // 「最近」（Codex の、動いているか分からないもの）は、動いている前提の文面で聞かない。
    const confirmKey = payload.status === 'recent' ? 'liveSessions.confirmResumeRecent' : 'liveSessions.confirmResume'
    const agentLabel = agentById(payload.agent)?.label ?? payload.agent
    if (!(await confirmDialog(t(confirmKey, { name: payload.name, agent: agentLabel })))) return
    // **待つたびに、まだそのプロジェクトに居るかを確かめる。** 別のプロジェクトへ移っていたら、
    // worktree の切り替えもタブも、そのプロジェクトのものに付いてしまう。
    const stillHere = () => projectStore.currentProject?.id === payload.projectId
    if (!stillHere()) return
    // **再開する場所は記録の書かれた場所**（途中で worktree へ移ったセッションは移動先でしか
    // `--resume` が通らない。`agent_live_session_resume_dir` の doc）。分からなければ起動した場所。
    // 移動先を探せるのは Claude だけで、Codex には Rust が null を返す（起動した場所で再開する）。
    const dir =
      (await agentLiveSessionResumeDir(payload.shell, payload.configDir, payload.cwd, payload.sessionId).catch(
        () => null,
      )) ?? payload.cwd
    const worktreeStore = useWorktreeStore()
    await worktreeStore.loadWorktrees()
    if (!stillHere()) return
    const platform = shellToPlatform(project.shell)
    const target = deepestContaining(
      worktreeStore.worktrees.filter((w) => !w.isBare),
      dir,
      (w) => w.path,
      () => platform,
    )
    if (target && !worktreeStore.isActive(target)) await worktreeStore.setActiveWorktree(target)
    if (!stillHere()) return
    // **確認のあいだにタブが見つかったら、そちらを選ぶ**（復元の直後は mod の報告が遅れて届く）。
    // 再開すると、確認が避けようとしている「同じ会話を 2 つのプロセスが持つ」になる。
    const appeared = tabForSession(payload)
    if (appeared) {
      await focusSessionTab(appeared)
      return
    }
    tabStore.addTerminalTab({ cwd: dir, shell, autoStart, title: payload.name })
  }

  watch(
    () => projectStore.currentProject?.id,
    (id) => {
      if (!pending) return
      if (Date.now() > pending.until) pending = null
      else if (id === pending.payload.projectId) void reveal(pending.payload)
    },
  )

  // 受け口はストアの寿命に合わせて外す（開発中のホットリロードで作り直されたときに、
  // 1 つの知らせで reveal が何度も走らないように）。
  const unlisten = listen<RevealPayload>(REVEAL_EVENT, (event) => void reveal(event.payload))
  onScopeDispose(() => void unlisten.then((f) => f()))

  return {
    configDir,
    account,
    loading,
    rows,
    tabForSession,
    sections,
    showHeadings,
    waitingCount,
    emptyKey,
    checkedAt,
    since,
    isStale,
    prStatus,
    reviewOf,
    sectionEntries,
    viewMode,
    setViewMode,
    hideStaleIdle,
    setHideStaleIdle,
    hiddenStaleCount,
    isAccountCollapsed,
    setAccountCollapsed,
    isFolderCollapsed,
    setFolderCollapsed,
    step,
    launchIn,
    refresh,
    jump,
    goToOwner,
    openTerminalAt,
    openInNewWindow,
    canStop,
    stop,
    copySessionId,
    copyResumeCommand,
    copyCwd,
  }
})
