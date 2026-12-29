<script setup lang="ts">
import { FitAddon } from '@xterm/addon-fit'
import { type ISearchOptions, SearchAddon } from '@xterm/addon-search'
import { Terminal } from '@xterm/xterm'
import { Bot, ChevronDown, ChevronLeft, MessageSquareText } from 'lucide-vue-next'
import { computed, nextTick, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import { useAgentMenu } from '../../composables/useAgentMenu'
import { confirmDialog, confirmWithOption } from '../../composables/useConfirmDialog'
import { copyOnSelect } from '../../composables/useCopyOnSelect'
import {
  MAX_UPLOAD_SIZE,
  readClipboard,
  saveUploadFile,
  toMb,
  UploadTooLargeError,
} from '../../composables/useImagePaste'
import { useProgramStatus } from '../../composables/useProgramStatus'
import { ptyRouter } from '../../composables/usePtyRouter'
import { markTerminalOutput, registerTerminalPeek, unregisterTerminalPeek } from '../../composables/useTerminalPeek'
import { attachUrlLinks } from '../../composables/useTerminalUrlLinks'
import { awaitsWslRestart, isWslShell, reportSilentTerminal } from '../../composables/useWslRecovery'
import { useI18n } from '../../i18n'
import { autoStartLine } from '../../lib/autoStartLine'
import { ringBell } from '../../lib/bell'
import { isMacHost, isWindowsHost } from '../../lib/host'
// 一時的な調査用ログ（TODO「謎のバックスペース」）。原因が判明したら削除する。
import { parkFocusForIme } from '../../lib/imeFocusPark'
import { matchChord, normalizedKey } from '../../lib/keys'
import { openPathInTab, projectPath } from '../../lib/openFile'
import { useOverlay } from '../../lib/overlay'
import { isAbsolutePath } from '../../lib/paths'
import { readableTextOn } from '../../lib/projectColors'
import { rootKey } from '../../lib/projectPaths'
import { pikeTakesTerminalKey } from '../../lib/shortcuts'
import {
  logFrontend,
  ptyGetCwd,
  ptyKill,
  ptyPasteText,
  ptyResize,
  ptyResume,
  ptySpawn,
  ptyWrite,
  systemBeep,
} from '../../lib/tauri'
import {
  registerTerminalExport,
  type TerminalScreen,
  takeIncomingTerminal,
  takeTerminalHandedOff,
  unregisterTerminalExport,
} from '../../lib/terminalHandoff'
import {
  asPathHeader,
  findPathLinks,
  isRgBodyLine,
  type PathLinkTarget,
  parseRgMatchLine,
} from '../../lib/terminalLinks'
import { elevated } from '../../lib/window'
import { useAgentStore } from '../../stores/agents'
import { usePikePathStore } from '../../stores/pikePath'
import { useProjectStore } from '../../stores/project'
import { TERM_SCROLLBAR_WIDTH, useSettingsStore } from '../../stores/settings'
import { useStatusMessageStore } from '../../stores/statusMessage'
import { useTabStore } from '../../stores/tabs'
import { isBashKind, isPowershellFamily, runInDir, type ShellType } from '../../types/tab'
import AgentSessionsMenu from '../AgentSessionsMenu.vue'
import FindBar from '../editor/FindBar.vue'
import HelpButton from '../HelpButton.vue'
import '@xterm/xterm/css/xterm.css'

const { t } = useI18n()

const props = defineProps<{
  tabId: string
}>()

const SPAWN_GRACE_PERIOD_MS = 2000

/**
 * ターミナルが真っ黒のまま残ったときに、ログから理由を分けるための見張り（#459）。
 *
 * - `pty_spawn` が戻らない … `no response after` の行が出て、画面に「待っています」を重ねる
 * - 戻ったが画面に 1 文字も出ない … `no output` の行が出る。**#459 の原因はこれだった**
 *   （起動を待つあいだに届いた最初の出力を捨てていた。今は起動を頼む前に受け口を登録する）。
 *   直したあとにこの行が出たら、WSL が応答していないか、取りこぼしが別の経路で残っている
 * - どちらの行も無いのに黒い … 出力は届いていて、描画が止まっている
 *
 * **出力が届いたかではなく、シェルが応答したかで見る**（`markResponded`、#810）。ConPTY は、中の
 * プログラムが何も出さなくても、起動から 0.1 秒ほどでモードの設定とタイトルの制御列を自分で
 * 出す（実測）。それを出力に数えると、WSL が固まっていても見張りが止まる。
 *
 * 5 秒は `lib/tauri.ts` の `inOrder` の見張り（#415）と同じ。冷えた WSL の起動は数秒
 * かかるので、出力の側は長めに取る。WSL のターミナルは、`SPAWN_STALL_MS` のあいだ空白なら
 * WSL を待っていることを画面に重ねる。
 */
const SPAWN_STALL_MS = 5_000
const NO_OUTPUT_MS = 15_000
/** 隠れたまま起こすターミナルで、ペインの大きさも測れないとき（#810）。 */
const FALLBACK_SIZE = { cols: 80, rows: 24 }

/** xterm が Backspace として送るバイト。IME 確定直後の誤送出の判定にも使う。 */
const DEL = '\x7f'
/** 確定文字を控えておく時間。xterm 側の誤送出は確定の 10ms 前後で来る。 */
const COMMIT_DEL_WINDOW_MS = 100

/** `split('')` で 1 文字ずつ配列に起こさずに済ませる（ペーストもここを通る）。 */
function hasNonAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) return true
  }
  return false
}

// Shown once per (elevated) process: elevation is a Windows-host attribute and
// does not make WSL terminals root, so an admin window opening a WSL shell is
// almost pointless (#138). Module-scoped so it fires only the first time.
let wslElevationNoticed = false

const tabStore = useTabStore()
const settingsStore = useSettingsStore()
const projectStore = useProjectStore()
const statusMessage = useStatusMessageStore()

/**
 * ワンクリックでエージェントを起動する行（#275 / #267）。**一覧は設定の
 * `agentLaunchers` 1 本**で、表のエージェント（PATH にあるものだけ）と利用者が書いた行が
 * 同じ順序に並ぶ。押しても `command not found` になる項目を並べないため、表のほうは
 * 検出を通してから出す。
 */
const agentStore = useAgentStore()
const pikePathStore = usePikePathStore()
/**
 * メニューの構成と再開一覧の取得は `useAgentMenu`（#375 でタブバーの ▾ と共有）。
 * ここが渡すのは「どのシェルの起動行か」「どこの履歴を引くか」「選んだら何をするか」の 3 つ。
 */
const agentMenu = useAgentMenu({
  launchers: () => agentStore.launchers,
  where: sessionsWhere,
  resume: (command, _label, resumeDir) => runAgentCommand(command, resumeDir),
})
const { defaultLines, defaultAgent, otherRows, sessionsMenuBind } = agentMenu
const agentSubOpen = agentMenu.subOpen
/** ボタン本体で走る行。 */
const primaryCommand = computed(() => defaultLines.value[0] ?? null)
const agentMenuOpen = ref(false)
// Reusable instruction snippets injected (as text, not submitted) into the
// running agent in the current terminal. Configurable in Settings.
const agentPrompts = computed(() => settingsStore.agentPrompts)
const promptMenuOpen = ref(false)
// 手前に浮くものは数える（#396。ブラウザのタブの子 webview を隠すため）。入れ子の
// サブメニュー（`agentSubOpen`）は、親を開いた時点で数えられているので登録しない。
useOverlay(() => agentMenuOpen.value || promptMenuOpen.value)
// Hidden while a full-screen TUI owns the alternate screen buffer (vim, less,
// lazygit, …) so the launcher can't inject text into a running program.
const inAltScreen = ref(false)
// True while the foreground app has mouse reporting enabled. Claude Code's
// fullscreen render mode (and other interactive agents) enable it; plain
// vim/less don't. We use this to keep the prompt-inject button available even
// in the alternate screen — that's exactly when you want to feed a running
// agent a snippet — while still hiding it for pure editors/pagers.
const mouseActive = ref(false)

// The launcher only makes sense when nothing is running fullscreen.
const showAgentLaunch = computed(
  () => settingsStore.terminalAgentButton && !inAltScreen.value && primaryCommand.value !== null,
)
// The prompt-inject button also shows in the alt-screen when an interactive,
// mouse-reporting app (an agent) owns it.
const showPromptInject = computed(
  () =>
    settingsStore.terminalPromptButton && (!inAltScreen.value || mouseActive.value) && agentPrompts.value.length > 0,
)
/**
 * 「?」を出すか（#341）。**上の 2 つが両方隠れているときは一緒に消える**: あのボタンが
 * 開くマニュアルはその 2 つの説明なので、ボタンの無いターミナルに残しても行き先が無い。
 *
 * **その連動をここで述語にする。** ツールバー自体の `v-if` が同じ条件なので今は二重だが、
 * それは「`HelpButton` がその `div` の中にある」という入れ子の副作用でしかない。設定画面は
 * この連動を UI で表している（2 つが両方オフの間はヘルプの切り替えを OFF に固定して押せなく
 * する）ので、入れ子に預けると、あとで「?」を外へ出した日にその表示が黙って嘘になる。
 */
const showHelp = computed(() => settingsStore.terminalHelpButton && (showAgentLaunch.value || showPromptInject.value))

/** Run a launcher entry in the shell as-is. No `clear` in front: today's agents
 *  render in place and keep the scrollback readable above themselves.
 *
 *  `dir` は、記録が別の場所（worktree）にある過去セッションの再開だけが持つ（#432）。
 *  走っているシェルへ流すので、そこへ移って走らせ、**抜けたら元の場所へ戻る**
 *  （`runInDir`。戻す理由はあちらの doc）。 */
function runAgentCommand(command: string, dir?: string | null) {
  agentMenuOpen.value = false
  if (!ptyId) return
  const shell = terminalTab()?.shell ?? projectStore.currentProject?.shell
  const line = dir && shell ? runInDir(shell, dir, command) : command
  ptyWrite(ptyId, `${line}\r`).catch(() => {})
  tabStore.setLaunchedCommand(props.tabId, command)
  terminal?.focus()
}

/** This tab's terminal record — the store owns its shell and cwd. */
function terminalTab() {
  const tab = tabStore.tabs.find((t) => t.id === props.tabId)
  return tab?.kind === 'terminal' ? tab : undefined
}

/**
 * 一覧を引く先（シェルと基準ディレクトリ）。**メニューを開いているあいだは 1 回だけ聞く**
 * （`useAgentMenu` が世代を渡す）。4 つのサブメニューをホバーすれば `pty_get_cwd` の IPC が
 * そのぶん飛ぶが、開いているあいだにシェルも現在地も変わらない。
 *
 * **参照するディレクトリは `pty_get_cwd`**（OSC 7 の現在地）→ タブの cwd → プロジェクトの
 * root の順。タブ生成時の cwd で決め打ちしないのは、記録が起動した cwd ごとに分かれるので、
 * `cd` したあとは別のバケットになるため。
 */
let sessionsWhereCache: { epoch: number; shell: ShellType; root: string } | null = null

async function sessionsWhere(epoch: number): Promise<{ shell: ShellType; root: string } | null> {
  if (sessionsWhereCache?.epoch === epoch) return sessionsWhereCache
  const tabData = terminalTab()
  const shell = tabData?.shell ?? projectStore.currentProject?.shell
  const root = (ptyId ? await ptyGetCwd(ptyId) : null) ?? tabData?.cwd ?? projectStore.activeRoot
  if (!shell || !root) return null
  sessionsWhereCache = { epoch, shell, root }
  return sessionsWhereCache
}

/**
 * このシェルで使えるエージェントを調べる（#275）。**PTY を起こしたあとに撃ち、待たない**:
 * 答えが返るまでボタンが出ないだけで、起動は止めない。
 *
 * 「検出のためだけに起動時へ `wsl.exe` を足さない」（`project.md`）の例外で、issue
 * パネルの `gh` と同じ理由。**ボタンを出すかどうかが答えに依存する**ので、メニューを
 * 開くまで遅らせられない。実際に聞くかはストアが決める（同じシェルなら何もしない）ので、
 * 2 枚目以降のタブは IPC も飛ばない。
 *
 * `pike.exe` が見つかるか（#717）も同じ契機で、同じく待たずに調べる。**こちらはプロジェクトの
 * シェルに読み替えない**: シェルの指定が無いタブは `pty_spawn` が既定の distro を起こすので、
 * 読み替えると画面に出ているのと違うシェルの答えになる。どの distro か分からないので調べない。
 */
function probeShell(spawned = false) {
  const tabData = terminalTab()
  const shell = tabData?.shell ?? projectStore.currentProject?.shell
  void agentStore.detect(shell, tabData?.cwd ?? projectStore.activeRoot)
  pikePathStore.check(tabData?.shell, spawned)
}

// Resolve a `path:line` link from terminal output to a tab. Relative paths
// resolve against `activeRoot` (same base as search / diagnostics).
//
// Goes through `openPathInTab` rather than `addEditorTab` so the extension
// routing applies: a terminal link to a PNG or a PDF used to land in CodeMirror
// and trip its binary guard. A path that is a directory reaches the editor tab
// too, which offers to open it as a project instead of reporting a read error.
//
// **開く前に一拍置く（#343）。** 出力の中の語がリンクになる以上、押すつもりの無かった
// ものを踏むことがある。確認するかは `terminalPathConfirm` で、チェックボックスと設定画面の
// どちらからでも切り替えられる。**見せるのは解決済みの絶対パス**: リンクの字面は本人が
// 見て押しているので、確認の値打ちは「どこに解決されたか」のほうにある。
async function openPathLink(target: PathLinkTarget) {
  const project = projectStore.currentProject
  const full = await projectPath(target.path)
  if (!project || !full) return
  if (settingsStore.terminalPathLinks === 'confirm') {
    const { ok, checked } = await confirmWithOption(
      t('confirm.openPath', { path: full }),
      t('confirm.openPathRemember'),
    )
    if (!ok) return
    if (checked) settingsStore.terminalPathLinks = 'open'
  }
  openPathInTab({ path: full, line: target.line, shell: project.shell }).catch(() => {})
}

// Walk up from a rg/grep match line to its filename header (matches are grouped
// under a bare path when rg writes to a TTY). Stops at the first non-body line.
function findHeaderPathAbove(term: Terminal, y: number): string | null {
  for (let yy = y - 1; yy >= 1 && yy >= y - 500; yy--) {
    const line = term.buffer.active.getLine(yy - 1)
    if (!line) return null
    const s = line.translateToString(true).trim()
    if (s === '') return null // blank line = group boundary, no header reached
    if (isRgBodyLine(s)) continue // another match / context line — keep climbing
    return asPathHeader(s) // header path, or null if it's an unrelated line
  }
  return null
}

// Register a link provider that makes `path:line(:col)` references clickable, plus
// rg/grep grouped output (line number → header path). Builds a char→cell-column
// map per row so ranges stay correct across wide chars.
function registerPathLinks(term: Terminal) {
  term.registerLinkProvider({
    provideLinks(y, callback) {
      // **設定はここで見る（#343）。** URL 側（`attachUrlLinks`）はアドオンごと外すが、
      // こちらは自前のプロバイダなので、何も返さなければリンクにならない。付け外しより
      // 安く、切り替えた瞬間から効く。
      if (settingsStore.terminalPathLinks === 'off') {
        callback(undefined)
        return
      }
      const bufLine = term.buffer.active.getLine(y - 1)
      if (!bufLine) {
        callback(undefined)
        return
      }
      let text = ''
      const colAt: number[] = []
      for (let x = 0; x < bufLine.length; x++) {
        const cell = bufLine.getCell(x)
        if (!cell) continue
        if (cell.getWidth() === 0) continue // trailing cell of a wide char
        const chars = cell.getChars() || ' '
        for (let k = 0; k < chars.length; k++) colAt.push(x + 1)
        text += chars
      }
      const links: ReturnType<typeof makeLink>[] = []
      const makeLink = (start: number, end: number, target: PathLinkTarget) => ({
        text: text.slice(start, end + 1),
        range: { start: { x: colAt[start] ?? 1, y }, end: { x: colAt[end] ?? term.cols, y } },
        activate: () => void openPathLink(target),
      })

      const matches = findPathLinks(text)
      for (const mt of matches) {
        links.push(makeLink(mt.index, mt.index + mt.length - 1, mt))
      }

      // rg/grep grouped match line: link the leading line number to its header.
      //
      // **`matches.length === 0` を条件にしないこと。** `findPathLinks` は行番号の無い
      // パスも拾うようになった（#252）ので、`12:const x = require('./foo.js')` のような
      // マッチ行では他のリンクが立ち、先頭の行番号がリンクにならなくなる。重なりだけを
      // 見て、先頭の数字を誰も使っていなければ張る。
      const rg = parseRgMatchLine(text)
      if (rg && !matches.some((mt) => mt.index < rg.numLen)) {
        const header = findHeaderPathAbove(term, y)
        if (header) links.push(makeLink(0, rg.numLen - 1, { path: header, line: rg.line }))
      }
      // 拡張子を持たない裸のパス行（rg のヘッダ、`ls` の 1 件）。`findPathLinks` は
      // 拡張子を必須にしているので、ここだけが拾える。
      if (matches.length === 0) {
        const header = asPathHeader(text)
        if (header) {
          const start = text.indexOf(header)
          links.push(makeLink(start, start + header.length - 1, { path: header, line: 1 }))
        }
      }

      callback(links.length > 0 ? links : undefined)
    },
  })
}

function toggleAgentMenu() {
  closePromptMenu()
  agentMenuOpen.value = !agentMenuOpen.value
  if (agentMenuOpen.value) {
    // **一覧はここで取らない**（#267）。エージェントごとにサブメニューを開いたときだけ読む。
    nextTick(() => window.addEventListener('mousedown', closeAgentMenu, { once: true }))
  }
}

function closeAgentMenu() {
  window.removeEventListener('mousedown', closeAgentMenu)
  agentMenuOpen.value = false
  // サブメニューと取った一覧の後始末は `useAgentMenu` が持つ（理由はあちらの doc）。
  agentMenu.close()
}

// Inject a prompt's text into the current PTY. Bracketed paste keeps a multi-line
// prompt as one input (no early submit); no trailing CR — the user reviews and
// presses Enter themselves.
function injectPrompt(text: string) {
  promptMenuOpen.value = false
  if (!ptyId) return
  ptyPasteText(ptyId, text).catch(() => {})
  terminal?.focus()
}

function togglePromptMenu() {
  closeAgentMenu()
  promptMenuOpen.value = !promptMenuOpen.value
  if (promptMenuOpen.value) {
    nextTick(() => window.addEventListener('mousedown', closePromptMenu, { once: true }))
  }
}

function closePromptMenu() {
  window.removeEventListener('mousedown', closePromptMenu)
  promptMenuOpen.value = false
}

const termRef = ref<HTMLDivElement>()

let terminal: Terminal | null = null
let fitAddon: FitAddon | null = null
let searchAddon: SearchAddon | null = null
let ptyId: string | null = null
/**
 * `pty_spawn` の戻りを待っているあいだの pty の id（#459）。**`ptyId` と分けてある**: あちらは
 * 「シェルが起動済み」の印で、リサイズや流し込みがそれを見て送る。起動を待つあいだに送るのは
 * xterm の返事（`onData`）だけ。
 */
let spawningId: string | null = null
/** `SPAWN_STALL_MS` / `NO_OUTPUT_MS` の見張り（#459）。用が済んだら null。 */
let spawnWatchdog: ReturnType<typeof setTimeout> | null = null
let wslWatchdog: ReturnType<typeof setTimeout> | null = null
let outputWatchdog: ReturnType<typeof setTimeout> | null = null
/**
 * 空白のまま待っている理由（#810）。**xterm には書かず、上に重ねる**: 書くと、あとから届く
 * シェルの出力と混ざり、`pike run --output` が返す内容にも入る。
 */
const waitingNotice = ref<string | null>(null)

/** 画面にまだ 1 文字も出ていないか。 */
function screenBlank(): boolean {
  const buf = terminal?.buffer.active
  if (!buf) return false
  for (let y = 0; y < buf.length; y++) {
    if (buf.getLine(y)?.translateToString(true).trim()) return false
  }
  return true
}

/**
 * シェルが応答したか。**一度立てたら下ろさない**: 起動行は `clear` から始まるので、黙って動く
 * コマンドのあいだは画面が空に戻る。今の画面だけで決めると、WSL が健康でも「待っています」が出る。
 */
let responded = false

function markResponded() {
  if (responded) return
  responded = true
  waitingNotice.value = null
  if (wslWatchdog) clearTimeout(wslWatchdog)
  if (outputWatchdog) clearTimeout(outputWatchdog)
  wslWatchdog = outputWatchdog = null
}

/** 書き込みが画面に反映されたあとに呼ぶ（xterm の解釈は非同期）。 */
function checkResponded() {
  if (!screenBlank()) markResponded()
}
/**
 * OSC 7501 のレコード（#711）。**ターミナル（pty）に属する**ので、このコンポーネントと寿命を
 * 共にする。別のウィンドウへ移したタブ（#469）では移動先で空から始まる（次の報告で戻る）。
 * 確認への返事は起動を待つあいだも送る（`onData` と同じ宛先）。
 */
const programStatus = useProgramStatus(props.tabId, (data) => {
  const target = ptyId ?? spawningId
  if (target) ptyWrite(target, data).catch(() => {})
})

// --- 検索 ---------------------------------------------------------------------
//
// 一致を探すのと装飾は `@xterm/addon-search` の担当（折り返した行をつないで探す、
// スクロールバックまで含める、を自前で持たない）。ここに残るのは検索バーとの受け渡しだけ。
const findOpen = ref(false)
const findQuery = ref('')
const findCaseSensitive = ref(false)
const findIndex = ref(0)
const findCount = ref(0)
/**
 * アドオンは `highlightLimit` 件で数えるのをやめ、件数はその値で止まる。現在位置がその外に
 * あると -1 で届く（`FindBar` は位置を出さない）。
 */
const FIND_LIMIT = 1000
const findTruncated = computed(() => findCount.value >= FIND_LIMIT)

/**
 * 装飾の色。**アドオンは `#RRGGBB` しか受けない**ので、`theme.css` の `--find-*` 変数
 * （半透明の rgba）を渡せない。明暗はアプリのテーマではなく**ターミナルの配色の下地**で選ぶ
 * （ダークモードで Solarized Light を選ぶ人がいる）。
 */
const FIND_DECORATIONS = {
  dark: { matchBackground: '#6b5500', activeMatchBackground: '#c77800' },
  light: { matchBackground: '#ffe58f', activeMatchBackground: '#ffa629' },
}

function findOptions(incremental = false): ISearchOptions {
  const onLight = readableTextOn(settingsStore.colorScheme.background) === '#000000'
  return {
    caseSensitive: findCaseSensitive.value,
    incremental,
    decorations: {
      ...FIND_DECORATIONS[onLight ? 'light' : 'dark'],
      matchOverviewRuler: '#ffc800',
      activeMatchColorOverviewRuler: '#ff9f00',
    },
  }
}

const findBar = useTemplateRef<{ focus: () => void }>('findBar')

/**
 * **アドオンは開いたときに読み込み、閉じたら捨てる。** 読み込んだままだと、検索を使わない
 * タブでも出力のたびに再検索の確認が走る（タブは v-show で生き続け、エージェントは出力を
 * 流し続ける）。捨てれば装飾も検索語も一緒に消える。
 */
function openFind() {
  // 開いた直後のフォーカスは `FindBar` 自身が取る。ここで呼ぶのは開いたまま押し直したときのため。
  if (findOpen.value) return findBar.value?.focus()
  if (!terminal) return
  findOpen.value = true
  searchAddon = new SearchAddon({ highlightLimit: FIND_LIMIT })
  terminal.loadAddon(searchAddon)
  searchAddon.onDidChangeResults(({ resultIndex, resultCount }) => {
    findIndex.value = resultIndex
    findCount.value = resultCount
  })
  // 前回の検索語が残っていれば探し直す（件数だけ古いまま出さない）。
  searchFromQuery()
}

/** 検索語か大小の区別が変わったとき。打ち足したぶんは今の一致から伸ばす（打つたびに次へ飛ばない）。 */
function searchFromQuery() {
  if (!searchAddon) return
  if (findQuery.value) searchAddon.findNext(findQuery.value, findOptions(true))
  else searchAddon.clearDecorations()
}

function stepFind(delta: number) {
  if (!searchAddon || !findQuery.value) return
  if (delta > 0) searchAddon.findNext(findQuery.value, findOptions())
  else searchAddon.findPrevious(findQuery.value, findOptions())
}

function closeFind() {
  findOpen.value = false
  searchAddon?.dispose()
  searchAddon = null
  terminal?.focus()
}

watch([findQuery, findCaseSensitive], searchFromQuery)

/**
 * 検索を開く（`Mod+F`）。**xterm のキーハンドラではなく window で受ける**（diff タブ・プレビューと
 * 同じ）。Windows / Linux の `Ctrl+F` は表の行（`terminalFirst` / `altScreenShell`）がシェルへ
 * 渡すかを決め、渡さなければここまで伝わる。mac の `⌘F` は xterm が PTY へ送らないので素通しで届く。
 */
function onFindKeydown(e: KeyboardEvent) {
  if (!matchChord(e, 'Mod+F') || !tabStore.isTabFocused(props.tabId)) return
  e.preventDefault()
  openFind()
}
let resizeObserver: ResizeObserver | null = null
let resizeTimer: ReturnType<typeof setTimeout> | null = null
let windowFocusHandler: (() => void) | null = null
let windowBlurHandler: (() => void) | null = null
let lastCols = 0
let lastRows = 0

/**
 * いま画面に出ている最後の `n` 行（#319。`TerminalPeek.snapshot`）。
 *
 * **末尾はバッファの種類で変わる。**
 *
 * - 通常バッファはカーソル行が最後の出力なので、そこから遡る
 * - **代替画面は画面全体が「今」**なので、下端（`viewportY + rows - 1`）から遡る。
 *   カーソル基準にすると、カーソルが上のほうにある TUI（`vim` で 1 行目、`htop`）で
 *   1 行しか取れない。claude で正しく見えるのは、あれのプロンプトがたまたま下に
 *   あるからで、種類を見ないと他の TUI で崩れる
 *
 * **末尾の空行は落とす。** カーソルの下（や画面の下半分）が余白で埋まっているのが
 * 普通で、そのまま遡ると「何も出ていない」ように見える。
 *
 * 種類は `inAltScreen`（ref）ではなく `buf.type` を見る。**呼ばれるのは覗かれた瞬間**
 * なので、そのときのバッファに直接聞くほうが、イベント越しに更新される ref を信じるより
 * ずれようがない。
 *
 * `unwrap` は、幅で折り返した行を 1 行につなぐ（`n` は画面の行数のまま数える）。
 */
function peekLines(n: number, unwrap = false): string[] {
  const term = terminal
  if (!term) return []
  const buf = term.buffer.active
  const text = (y: number) => buf.getLine(y)?.translateToString(true) ?? ''
  let end = buf.type === 'alternate' ? buf.viewportY + term.rows - 1 : buf.baseY + buf.cursorY
  while (end > 0 && text(end).trim() === '') end--
  const out: string[] = []
  for (let y = Math.max(0, end - n + 1); y <= end; y++) {
    // 次の行へ続く行は右端の空白も中身なので、落とさずにつなぐ。
    const line = unwrap && buf.getLine(y + 1)?.isWrapped ? (buf.getLine(y)?.translateToString() ?? '') : text(y)
    if (unwrap && out.length > 0 && buf.getLine(y)?.isWrapped) out[out.length - 1] += line
    else out.push(line)
  }
  return out
}

const SHELL_EXECUTABLES = new Set([
  'wsl.exe',
  'wsl',
  'cmd.exe',
  'cmd',
  'powershell.exe',
  'powershell',
  'pwsh.exe',
  'pwsh',
  'bash.exe',
  'bash',
  'sh',
  'zsh',
  'fish',
])

const SHELL_WINDOW_TITLES = new Set(['windows powershell', 'command prompt', 'administrator: windows powershell'])

function parseTerminalTitle(raw: string): string | null {
  const t = raw.trim()
  if (!t) return null
  // Full Windows paths like "C:\Windows\System32\wsl.exe"
  if (/^[a-zA-Z]:\\/.test(t)) {
    const base = t.split('\\').pop()!
    if (SHELL_EXECUTABLES.has(base.toLowerCase())) return null
    return base.replace(/\.exe$/i, '')
  }
  // Known shell window titles
  if (SHELL_WINDOW_TITLES.has(t.toLowerCase())) return null
  // Bare shell executable names
  if (SHELL_EXECUTABLES.has(t.toLowerCase())) return null
  // "user@host: ~/path" → path part
  let cleaned = t
  const colonSpace = cleaned.lastIndexOf(': ')
  if (colonSpace !== -1) cleaned = cleaned.slice(colonSpace + 2)
  // "MINGW64:/c/Users/..." → path part
  const prefixColon = cleaned.indexOf(':')
  if (prefixColon !== -1 && prefixColon < cleaned.length - 1 && cleaned[prefixColon + 1] === '/') {
    cleaned = cleaned.slice(prefixColon + 1)
  }
  cleaned = cleaned.trim()
  // Path → last component
  if (cleaned.includes('/') || cleaned.includes('\\')) {
    const last = cleaned.split(/[/\\]/).filter(Boolean).pop()
    if (last) cleaned = last
  }
  return cleaned || null
}

// 描かれているタブだけ測る（隠れているタブは `v-show` で 0×0）。**分割すると見えている
// タブは 2 枚になる**ので、フォーカスの有無ではなく `isTabVisible` を見る（#308）。
function doFit() {
  if (!fitAddon || !terminal || !ptyId) return
  if (!tabStore.isTabVisible(props.tabId)) return
  fitAddon.fit()
  if (terminal.cols > 0 && terminal.rows > 0 && (terminal.cols !== lastCols || terminal.rows !== lastRows)) {
    lastCols = terminal.cols
    lastRows = terminal.rows
    ptyResize(ptyId, lastCols, lastRows)
  }
}

/**
 * シェルを起こす前の大きさ決め。**隠れたタブは `v-show` で寸法を持たず、そのまま測ると
 * 12 桁 × 6 行になる**（#810）。入れ物（`TabPane` の `.tab-host`）を測るあいだだけ、見えない
 * まま置いて、ペインの大きさで測る。同じ処理の中で戻すので、画面には出ない。
 */
function fitBeforeSpawn(term: Terminal, fit: FitAddon) {
  const host = termRef.value?.closest<HTMLElement>('.tab-host')
  if (!host || tabStore.isTabVisible(props.tabId)) {
    fit.fit()
    return
  }
  const { display, visibility } = host.style
  host.style.visibility = 'hidden'
  host.style.display = ''
  const measurable = host.clientWidth > 0 && host.clientHeight > 0
  if (measurable) fit.fit()
  host.style.display = display
  host.style.visibility = visibility
  if (!measurable) term.resize(FALLBACK_SIZE.cols, FALLBACK_SIZE.rows)
}

/**
 * 画面を、別のウィンドウの xterm に書けば同じになる形で書き出す（#469。
 * `lib/terminalHandoff.ts`）。スクロールバックと代替画面、マウスなどのモードまで入る。
 *
 * **アドオンは使うときだけ読み込む**（検索のアドオンと同じ理由に加えて、移動は稀な操作
 * なので、ターミナルを開くたびに束へ含めない）。
 *
 * **先に書き込みを流し切る。** `terminal.write` は溜めてから解釈するので、届いた出力が
 * まだ画面に反映されていないことがある。空の書き込みのコールバックは、それより前の
 * ぶんが全部解釈されたあとに呼ばれる。
 */
async function exportScreen(): Promise<TerminalScreen | null> {
  const term = terminal
  if (!term) return null
  const { SerializeAddon } = await import('@xterm/addon-serialize')
  await new Promise<void>((resolve) => term.write('', resolve))
  const addon = new SerializeAddon()
  term.loadAddon(addon)
  try {
    return { cols: term.cols, rows: term.rows, data: addon.serialize() }
  } finally {
    addon.dispose()
  }
}

// Shrink by 1 col then restore to trigger SIGWINCH, making TUI apps redraw
function nudgePtyResize(delayMs: number) {
  if (!ptyId || !terminal || terminal.cols <= 1) return
  const { cols, rows } = terminal
  ptyResize(ptyId, cols - 1, rows)
  setTimeout(() => {
    if (ptyId) ptyResize(ptyId, cols, rows)
  }, delayMs)
}

// Grace period: suppress hasActivity for bells arriving shortly after tab activation
// (some TUIs ring the bell on focus/redraw).
// mount の時刻から始める: 最初から見えているタブ（セッションの復元、別のウィンドウから
// 移ってきたシェル #469）は下の watcher が発火しないので、0 だと最初の描画のベルで音が鳴る（#481）。
let lastActivatedAt = Date.now()

// Run `cb` after two animation frames. Used both to let a v-show transition
// fully resolve before measuring, and for the IME readOnly bounce where each
// state must land on its own frame so the renderer sends it as a separate
// update instead of deduping the round trip.
function afterTwoFrames(cb: () => void) {
  requestAnimationFrame(() => requestAnimationFrame(cb))
}

/**
 * 描かれるようになったら測り直す。**「見えたか」と「打鍵の行き先になったか」を分ける**
 * （#308）: 分割すると 2 枚が同時に見えているので、測り直しを片方だけに絞ると、
 * 反対のペインの xterm が 0×0 のまま残る。
 */
watch(
  () => tabStore.isTabVisible(props.tabId),
  (visible) => {
    if (!visible) return
    lastActivatedAt = Date.now()
    // **使えるエージェントも聞き直す（#275）。** プロジェクトを切り替えるとストアが
    // 捨てられる（シェルが変わりうるので）が、#264 でタブは生き続けるため PTY は
    // 起こし直されない。spawn の 1 回だけに任せると、切り替えて戻ったときに
    // 起動ボタンが消えたままになる。ストア側がべき等なので、毎回呼んでよい。
    probeShell()
    // Double rAF ensures v-show transition is fully resolved before measuring
    nextTick(() => {
      afterTwoFrames(() => {
        doFit()
        if (terminal) {
          terminal.refresh(0, terminal.rows - 1)
          nudgePtyResize(50)
        }
      })
    })
  },
)

/**
 * xterm へフォーカスを渡す。`v-show` で出したばかりのタブでも当たるよう、上の
 * 測り直しと同じだけ待ってから撃つ（display が解けるまで focus は効かない）。
 */
function focusSoon() {
  nextTick(() => {
    afterTwoFrames(() => terminal?.focus())
  })
}

/** DOM のフォーカスは打鍵の行き先にだけ渡す（見えているだけのタブは奪わない）。 */
watch(
  () => tabStore.isTabFocused(props.tabId),
  (focused) => {
    if (focused) focusSoon()
  },
)

/**
 * 外から流し込まれたあとにフォーカスを引き取る（#355）。上の watcher は行き先が
 * **変わった**ときにしか発火しないので、既に選ばれているターミナルへ注入したときは
 * 何も起きない（issue パネルや Problems の 🤖 を押した普通の場合がそれ）。
 */
watch(
  () => terminalTab()?.focusRequested,
  (at) => {
    if (at) focusSoon()
  },
)

// Apply settings changes to live terminal.
// Inactive tabs get a resize nudge when they become active (tab activation watcher above).
watch(
  () => settingsStore.xtermTheme,
  (theme) => {
    if (!terminal) return
    terminal.options.theme = theme
    terminal.refresh(0, terminal.rows - 1)
    if (tabStore.isTabVisible(props.tabId)) nudgePtyResize(200)
  },
)
// Window transparency (issue #162): toggle xterm's transparent render path when
// the backdrop mode changes. The theme (translucent background) is updated by
// the xtermTheme watcher above; this only flips allowTransparency + repaints.
watch(
  () => settingsStore.windowBackdrop,
  (kind) => {
    if (!terminal) return
    terminal.options.allowTransparency = kind !== 'none'
    terminal.refresh(0, terminal.rows - 1)
    if (tabStore.isTabVisible(props.tabId)) nudgePtyResize(200)
  },
)
watch(
  () => settingsStore.fontFamily,
  (v) => {
    if (!terminal) return
    terminal.options.fontFamily = v
    doFit()
  },
)
watch(
  () => settingsStore.fontSize,
  (v) => {
    if (!terminal) return
    terminal.options.fontSize = v
    doFit()
  },
)

onMounted(async () => {
  window.addEventListener('keydown', onFindKeydown)
  if (!termRef.value) return

  terminal = new Terminal({
    fontFamily: settingsStore.fontFamily,
    fontSize: settingsStore.fontSize,
    theme: settingsStore.xtermTheme,
    scrollback: 5000,
    cursorBlink: true,
    allowProposedApi: true,
    // スクロールバーと右の溝の幅（#396。既定の 14px はアプリの他の面より太い）。
    overviewRuler: { width: TERM_SCROLLBAR_WIDTH },
    // Window transparency (issue #162): let the translucent theme background
    // composite over the desktop. Only enabled when a backdrop is active — the
    // opaque default keeps xterm's cheaper non-transparent render path.
    allowTransparency: settingsStore.windowBackdrop !== 'none',
  })

  fitAddon = new FitAddon()
  terminal.loadAddon(fitAddon)
  attachUrlLinks(terminal)
  registerPathLinks(terminal)

  terminal.open(termRef.value)
  fitBeforeSpawn(terminal, fitAddon)

  // 覗く口を出す（#319）。**spawn より前に登録する**: `pty_spawn` が失敗した枝は
  // エラーを書いてから早期 return するので、あとに置くと**そのタブだけ永久に
  // 「まだ出力がありません」**になる。他のプロジェクトから覗きたいのは、まさに
  // そういうタブ。
  registerTerminalPeek(props.tabId, peekLines)
  // 別のウィンドウへ移すときに画面を書き出す口（#469）。
  registerTerminalExport(props.tabId, exportScreen)

  // IME robustness (xterm.js #6012 / the recurring "IME breaks until you switch
  // tabs" bug). xterm only clears the hidden textarea's committed IME text on
  // blur, so composing repeatedly in the same tab lets that text accumulate and
  // eventually corrupts xterm's start-offset bookkeeping (duplicated /
  // mispositioned input). Switching tabs "fixed" it only because leaving blurs
  // the textarea, which clears it.
  //
  // We must NOT simply empty the textarea on every compositionstart: IMEs such as
  // SKK confirm the current conversion by *starting the next input* (no Enter),
  // firing compositionend immediately followed by compositionstart. xterm reads
  // the just-committed text from the textarea in a deferred (setTimeout 0)
  // callback (CompositionHelper._finalizeComposition), so clearing on that
  // compositionstart wipes the committed text before xterm reads it → the whole
  // conversion disappears.
  //
  // Instead, clear the textarea only once a composition has fully finished and no
  // new one has taken over — i.e. after xterm's deferred read has run. Guard with
  // an in-flight flag so compositionstart never clears mid-send. The
  // compositionend listener is on the container in BUBBLE phase, so its
  // setTimeout is queued after xterm's own read (registered on the textarea
  // target) and therefore runs later; the compositionstart listener stays in
  // CAPTURE phase so, when it does clear, it precedes xterm recording the offset.
  let imeSending = false
  let imeComposing = false
  // 「謎のバックスペース」対策（xterm 6.0.0）。IME 有効時の打鍵を監視する
  // CompositionHelper が、数 ms で終わる変換（SKK の wo→を 等）のあとに走ると、
  // 上の textarea クリアを「文字が消えた」と誤認して確定文字の代わりに DEL を
  // 送る（実測で 144 変換に 2 回）。確定直後に単独で来た DEL は確定文字に
  // 差し替える。本来は xterm 側で直すべきもの。
  let pendingCommit: { data: string; at: number } | null = null
  termRef.value.addEventListener(
    'compositionstart',
    () => {
      imeComposing = true
      // Regular repeated conversions arrive here with no send pending, so it is
      // safe to reset the offset to 0. During an SKK confirm-by-continue streak a
      // send is still in flight, so leave the textarea intact for xterm to read.
      if (!imeSending && terminal?.textarea) terminal.textarea.value = ''
    },
    true,
  )
  termRef.value.addEventListener('compositionend', (e) => {
    imeComposing = false
    imeSending = true
    const committed = (e as CompositionEvent).data ?? ''
    if (committed) pendingCommit = { data: committed, at: Date.now() }
    setTimeout(() => {
      imeSending = false
      // If a new composition has already taken over (SKK streak), leave the
      // textarea so xterm's offset bookkeeping for it stays valid; it gets
      // cleared once the streak finally ends with no follow-up composition.
      if (!imeComposing && terminal?.textarea) terminal.textarea.value = ''
    }, 0)
  })
  // 本人が押した BS / Delete は差し替えの対象外（確定直後でもそのまま通す）。
  termRef.value.addEventListener(
    'keydown',
    (e) => {
      const ke = e as KeyboardEvent
      if (ke.key === 'Backspace' || ke.key === 'Delete') pendingCommit = null
    },
    true,
  )

  // Newly created tabs mount after activeTabId has already changed, so the
  // tab-activation watcher never fires for the initial activation. Without
  // this the "+" button keeps DOM focus and typing goes nowhere (#126).
  if (tabStore.isTabFocused(props.tabId)) terminal.focus()

  terminal.buffer.onBufferChange((buf) => {
    inAltScreen.value = buf.type === 'alternate'
    if (inAltScreen.value) {
      closeAgentMenu()
      closePromptMenu()
    }
  })

  // OSC 52 clipboard write: fullscreen TUIs that enable mouse reporting
  // (Claude Code's fullscreen render mode, vim, etc.) capture mouse drags
  // themselves, so xterm never forms a local selection and our copy-on-select
  // never fires. Such apps instead emit `OSC 52 ; c ; <base64>` to put the
  // selected text on the clipboard. xterm has no built-in handler for this, so
  // we register one. Write-only — clipboard *read* requests ('?') are ignored
  // to avoid leaking clipboard contents to the running program.
  terminal.parser.registerOscHandler(52, (data) => {
    const sep = data.indexOf(';')
    if (sep === -1) return false
    const payload = data.slice(sep + 1)
    if (payload === '?' || payload === '') return true // read request — ignore but consume
    let text: string
    try {
      const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0))
      text = new TextDecoder('utf-8').decode(bytes)
    } catch {
      return false
    }
    if (text) navigator.clipboard.writeText(text).catch(() => {})
    return true
  })

  // OSC 7501（Program Status Protocol、#711）。プログラムが報告した状態をタブの印と知らせに使う。
  // 判断は `useProgramStatus` と `lib/programStatus.ts` の doc が正本。
  terminal.parser.registerOscHandler(7501, programStatus.handleOsc)
  // 新しいプロンプト（OSC 133 `A`）で working / blocked を落とす（仕様の MUST）。bash には
  // 下の `__pike_prompt` が出させる。**飲み込まない**（他の誰かが読むかもしれない）。
  terminal.parser.registerOscHandler(133, (data) => {
    if (data === 'A' || data.startsWith('A;')) {
      markResponded()
      programStatus.dropTransient()
    }
    return false
  })
  // 文字と `clear` が 1 回の書き込みで届くと、解釈が済んだ時点の画面は空になっている。改行は
  // ConPTY が自分では出さないので、これもシェルが応答した印に数える（上の OSC 133 は bash だけ）。
  terminal.onLineFeed(markResponded)
  // 全体のリセット（RIS = `ESC c`）でレコードを全部消す（仕様の規定）。xterm 自身のリセットも走らせる。
  terminal.parser.registerEscHandler({ final: 'c' }, () => {
    programStatus.reset()
    return false
  })

  // Track mouse-reporting state to decide whether the alt-screen app is an
  // interactive agent (keep prompt-inject available) or a plain editor (hide).
  // DECSET/DECRST private modes use `CSI ? Pm h|l`; re-read the canonical
  // `terminal.modes` after xterm applies the sequence (we return false so the
  // default handler still runs, then sync on a microtask).
  const syncMouseMode = () => {
    queueMicrotask(() => {
      if (terminal) mouseActive.value = terminal.modes.mouseTrackingMode !== 'none'
    })
  }
  terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, () => {
    syncMouseMode()
    return false
  })
  terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, () => {
    syncMouseMode()
    return false
  })

  const tabData = terminalTab()
  // **別のウィンドウから運ばれてきたタブ（#469）は、シェルを起こさず既にある PTY へつなぐ。**
  // 印は `takeIncomingTerminal` が返す値が undefined でないこと（画面は書き出せなければ null）。
  // 以下、`adoptId` があるあいだは「起こす」ための段取り（見張り・初期化行）を全部飛ばす。
  const incoming = takeIncomingTerminal(props.tabId)
  const adoptId = incoming !== undefined ? (tabData?.ptyId ?? null) : null
  // 画面は**書き出したときと同じ大きさ**の xterm に書く（折り返しの位置がそれで決まる）。
  // PTY も今その大きさなので、見えるようになったときの測り直しまでこのままでよい。
  if (adoptId && incoming) terminal.resize(incoming.cols, incoming.rows)

  const cols = terminal.cols
  const rows = terminal.rows

  // mod を読み込ませるかは spawn のたびに渡す（#437。効くのは次に開くターミナルから）。
  const spawnOpts = {
    cwd: tabData?.cwd,
    shell: tabData?.shell,
    agentMod: settingsStore.agentMod,
    attach: tabData?.attachId,
  }

  let spawnedAt = 0
  // 戻らないまま黙って黒い画面で残さない（#459。`SPAWN_STALL_MS` の doc）。
  const spawnAsked = performance.now()
  const spawnLabel = `${spawnOpts.shell?.kind ?? 'default'} tab=${props.tabId}`
  let spawnStalled = false

  // **pty の id はここで決め、`pty_spawn` を頼む前に出力と入力の受け口を登録する**（#459）。
  // Rust の読み取りスレッドは `pty_spawn` が戻る前から出力を送るので、id を戻り値で受け取って
  // から登録する形だと、最初の出力を取りこぼす。Windows ではそれが conhost のカーソル位置の
  // 問い合わせ（`ESC[6n`）で、xterm の返事が PTY へ戻らないとシェルが永久に起動しない。
  const id = adoptId ?? crypto.randomUUID()
  spawningId = id
  const termRef_ = terminal
  ptyRouter.register(
    id,
    (data) => {
      termRef_.write(data, responded ? undefined : checkResponded)
      // 「今ちゃんと動いているか」の目安（#319）。**出力のたびに来る**ので、ここでは
      // 時刻を 1 つ置くだけ（`markTerminalOutput` の doc）。
      markTerminalOutput(props.tabId)
    },
    (code) => {
      markResponded()
      termRef_.write(`\r\n${t('terminal.exited', { code: String(code) })}\r\n`)
      // プロセスの終了で working / blocked を落とす（OSC 7501、#711）。done / error は残る。
      programStatus.dropTransient()
      tabStore.reportExit(props.tabId, code)
      const tab = terminalTab()
      if (tab) {
        // A PTY that dies within the grace period is almost always a failed
        // autoStart or bad shell config — keep the tab so the user can read
        // the error instead of having it vanish. `keepOnError` extends that to
        // a command that ran but failed (a clone that could not authenticate).
        const aliveFor = Date.now() - spawnedAt
        const keep = tab.keepOnError && code !== 0
        const settled = aliveFor >= SPAWN_GRACE_PERIOD_MS || tab.pikeRun
        // WSL の再起動（#769）で止まったターミナルは、終わったあとに開き直すので閉じない。
        if (!tab.pinned && !keep && settled && !awaitsWslRestart(props.tabId)) {
          setTimeout(() => {
            // 待っているあいだに再起動が始まった、または開き直しが済んだ（このコンポーネントは破棄済み）。
            if (terminal && !awaitsWslRestart(props.tabId)) tabStore.closeTab(props.tabId)
          }, 1000)
        }
      }
    },
  )

  // IME dedup: some IMEs (e.g. CorvusSKK) can fire both compositionend and
  // input(insertText) for the same committed text, causing onData to trigger
  // twice. Guard by rejecting identical non-ASCII data within 30ms.
  let lastIMEData = ''
  let lastIMETime = 0
  terminal.onData((raw) => {
    // 起動を待っているあいだも送る（上の問い合わせへの返事は `pty_spawn` が戻る前に出る）。
    const target = ptyId ?? spawningId
    if (!target) return
    // 確定直後の 1 回だけ有効。差し替えた分の二重送出は下の dedup が吸収する。
    const commit = pendingCommit
    pendingCommit = null
    const data = commit && raw === DEL && Date.now() - commit.at < COMMIT_DEL_WINDOW_MS ? commit.data : raw
    if (hasNonAscii(data)) {
      const now = Date.now()
      if (data === lastIMEData && now - lastIMETime < 30) return
      lastIMEData = data
      lastIMETime = now
    }
    ptyWrite(target, data.replace(/\r\n/g, '\r')).catch(() => {})
  })

  if (adoptId) {
    // 運ばれてきた画面を書いてから、Rust が預かっていた出力を流させる（#469）。受け口は
    // 上で登録済みで、xterm は書き込みを順に処理するので、画面 → 預かっていたぶん →
    // 以後の出力、の順で入る。
    if (incoming) terminal.write(incoming.data)
    await ptyResume(id).catch(() => {})
  } else {
    // **起こすときだけの段取りはこの枝に置く**（運ばれてきたシェルには当てはまらない）。
    // `spawnedAt` は 0 のままなら終了時の猶予の判定を必ず抜けるので、運ばれてきたシェルが
    // すぐ終わっても「起動の失敗」と読まれない。
    spawnedAt = Date.now()
    spawnWatchdog = setTimeout(() => {
      spawnStalled = true
      logFrontend('warn', `[pty] spawn ${spawnLabel}: no response after ${SPAWN_STALL_MS}ms`)
      if (!responded) waitingNotice.value = t('terminal.spawnWaiting')
      reportSilentTerminal(spawnOpts.shell)
    }, SPAWN_STALL_MS)
    try {
      await ptySpawn(id, cols, rows, spawnOpts)
    } catch (e) {
      ptyRouter.unregister(id)
      spawningId = null
      // 待っているあいだに閉じられたか、開き直された（#769）。開き直したタブは同じ id なので、
      // ここで失敗を記録すると新しいシェルのほうに付く。
      if (!terminal) return
      waitingNotice.value = null
      terminal.write(`\r\n${t('terminal.failedSpawn', { error: String(e) })}\r\n`)
      // -1 indicates spawn failure so the badge distinguishes it from a real exit code
      tabStore.reportExit(props.tabId, 'spawn')
      return
    } finally {
      if (spawnWatchdog) clearTimeout(spawnWatchdog)
      spawnWatchdog = null
    }
  }
  spawningId = null
  // 待っているあいだにタブが閉じられた（`onUnmounted` が受け口を外している）。起動した
  // シェルを持ち主の無いまま残さない。
  if (!terminal) {
    ptyKill(id).catch(() => {})
    return
  }
  ptyId = id
  if (spawnStalled) {
    const ms = Math.round(performance.now() - spawnAsked)
    logFrontend('warn', `[pty] spawn ${spawnLabel}: returned after ${ms}ms (pty=${ptyId})`)
  }
  tabStore.setPtyId(props.tabId, ptyId)
  // 起動ボタンに何を出すか（#275）と、`pike.exe` が見つかるか（#717）。待たない。
  probeShell(!adoptId)
  // Admin window opening a WSL shell: elevation does not carry into WSL.
  if (elevated.value && spawnOpts?.shell?.kind === 'wsl' && !wslElevationNoticed) {
    wslElevationNoticed = true
    statusMessage.show({ text: t('terminal.wslElevationNotice'), variant: 'warn', durationMs: 7000 })
  }

  // シェルは起動すれば必ず何か出す（プロンプトか、下で流す初期化行のエコー）。
  // 運ばれてきたシェル（#469）は起動済みで、黙っているのが普通。
  const spawnedPtyId = ptyId
  // 起動を待っていた知らせは役目を終えた。まだ応答が無ければ、下の見張りが理由を出し直す。
  waitingNotice.value = null
  if (!adoptId && !responded) {
    if (isWslShell(spawnOpts.shell)) {
      wslWatchdog = setTimeout(() => {
        wslWatchdog = null
        waitingNotice.value = t('terminal.wslWaiting')
      }, SPAWN_STALL_MS)
    }
    outputWatchdog = setTimeout(() => {
      outputWatchdog = null
      logFrontend('warn', `[pty] ${spawnLabel}: no output ${NO_OUTPUT_MS}ms after spawn (pty=${spawnedPtyId})`)
      reportSilentTerminal(spawnOpts.shell)
    }, NO_OUTPUT_MS)
  }

  // Bell-driven activity: TUIs (Claude Code, shells with `\a` in PS1, etc.)
  // ring BEL when they want attention. Marking activity on every byte of
  // output was too noisy for agents that stream tokens continuously.
  //
  // 音（#481、`lib/bell.ts`）も同じ猶予を通す: タブを出した直後の描き直しで TUI が
  // 鳴らすベルは、利用者が求めたものではない。
  terminal.onBell(() => {
    if (Date.now() - lastActivatedAt <= 500) return
    tabStore.markTabActivity(props.tabId)
    if (settingsStore.terminalBell) ringBell(systemBeep)
  })

  // 運ばれてきたシェル（#469）には流さない。初期化は移動元で済んでいて、`autoStart` を
  // もう一度走らせると、動いているエージェントの入力欄に起動行が打ち込まれる。
  if (tabData?.kind === 'terminal' && !adoptId) {
    // 以下で流す OSC 7 のフックは bash 固有（`PROMPT_COMMAND` と `$BASH_COMMAND`）。
    // **シェル未指定を無条件に bash 扱いしないこと**: 未指定の既定はホストで変わり、
    // macOS では zsh になる。zsh は DEBUG トラップを実行するが `$BASH_COMMAND` を
    // 持たないので、コマンドのたびにタイトルが空文字で上書きされる。
    // （macOS で OSC 7 が動かないこと自体は `.claude/rules/platform.md` の既知の制約）
    const isBash = tabData.shell ? isBashKind(tabData.shell.kind) : isWindowsHost
    const currentPtyId = ptyId
    const initLines: string[] = []

    if (isBash) {
      // Set up bash title reporting: show running command, revert to dir on prompt.
      // Also overrides stale ConPTY titles (Tauri plugin names leak into Git Bash).
      // The hook must not clobber `$?`/PIPESTATUS for prompt tools (starship's
      // error color reads them at the start of its own precmd, #128): append
      // after the existing PROMPT_COMMAND so those run first on pristine state,
      // and save/restore `$?` as insurance for hooks appended after ours.
      const titleSetup =
        // `ESC ] 133 ; A` はプロンプトの始まりの印（OSC 7501 のレコードの寿命に使う、#711）。
        '__pike_prompt() { local __pike_st=$?; printf \'\\e]133;A\\a\\e]0;%s\\a\\e]7;file://localhost%s\\a\' "${PWD##*/}" "$PWD"; return $__pike_st; }; ' +
        'PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND;}__pike_prompt"; ' +
        'trap \'[[ "$BASH_COMMAND" == _* ]] || printf "\\e]0;%s\\a" "${BASH_COMMAND%% *}"\' DEBUG'
      initLines.push(titleSetup)
    }

    const shellKind = tabData.shell?.kind
    const clearCmd = shellKind === 'cmd' || isPowershellFamily(shellKind) ? 'cls' : 'clear'

    // 復元したタブは、今回だけ読み替えた行を走らせる（#437。`TerminalTab.restore` の doc）。
    const startLine = tabData.restore?.command ?? tabData.autoStart
    if (startLine) {
      // 再開できる場所がこのタブの場所と違う（セッションの途中で worktree へ移っていた）なら、
      // そこへ移って走らせる。抜けたら元の場所へ戻る（`runInDir`。メニューからの再開と同じ）。
      const dir = tabData.restore?.session?.dir
      const { shell, cwd } = tabData
      const line = dir && shell && rootKey(dir) !== rootKey(cwd ?? '') ? runInDir(shell, dir, startLine) : startLine
      const { closeOnExit, pikeRun: mustExit } = tabData
      initLines.push(autoStartLine(line, shellKind, { closeOnExit, mustExit }))
    } else if (initLines.length > 0) {
      initLines.push(clearCmd)
    }

    if (initLines.length > 0) {
      setTimeout(() => {
        termRef_.clear()
        // 画面を消したあとでこれが届かないと、何も出ていないターミナルが残る（#459）。
        ptyWrite(currentPtyId, `${initLines.join('\r')}\r`).catch((e) => {
          logFrontend('warn', `[pty] ${spawnLabel}: init lines not written (pty=${currentPtyId}): ${String(e)}`)
        })
      }, 100)
    }
  }

  lastCols = terminal.cols
  lastRows = terminal.rows

  // 運ばれてきたタブ（#469）が最初から見えているなら、ここで測り直して TUI に描き直させる
  // （見えるようになったときの watcher は、最初から見えているタブでは発火しない）。運んだ
  // 画面は移動元のウィンドウの大きさなので、大きさが違えば合わせ、同じでも nudge で
  // 取りこぼしを直させる。隠れているタブは、見せたときの watcher が同じことをする。
  if (adoptId && tabStore.isTabVisible(props.tabId)) {
    afterTwoFrames(() => {
      doFit()
      nudgePtyResize(50)
    })
  }

  terminal.onTitleChange((raw) => {
    if (!raw) return
    const title = parseTerminalTitle(raw)
    if (title) {
      tabStore.setTabTitle(props.tabId, title)
    }
  })

  // **検索バーが開いているあいだはコピーしない。** 検索アドオンは一致を選択範囲で示すので、
  // 打鍵・前後移動・出力のたびの再検索がそのままクリップボードを書き換え、初回の確認ダイアログが
  // 1 文字目で検索欄のフォーカスを奪う。代償として、その間に手で選択してもコピーされない。
  terminal.onSelectionChange(() => {
    if (!findOpen.value) copyOnSelect(() => terminal?.getSelection() ?? '')
  })

  // Delegate to terminal.paste() for bracket paste mode support and to avoid
  // ConPTY truncation (Rust pty_write chunks at 4KB).
  async function pasteText(text: string) {
    if (!ptyId || !terminal) return
    // 末尾の改行を落とす。terminal.paste() は改行を CR(Enter) に正規化するため、末尾改行が
    // あるとブラケットペースト対応アプリ（Claude Code 等）で即送信され、シェルでも貼り付けた
    // コマンドが即実行されてしまう。確定/実行はユーザーが自分で Enter を押す。内部の改行は残す。
    text = text.replace(/[\r\n]+$/, '')
    if (text.includes('\n') || text.includes('\r')) {
      if (!(await confirmDialog(t('confirm.pasteNewlines')))) {
        terminal.focus()
        return
      }
    }
    terminal.paste(text)
    terminal.focus()
  }

  // A pasted/dropped file: upload it and write the relative path (a bare path,
  // not a mention).
  async function writeFileToPty(file: File) {
    if (!ptyId) return
    const name = file.name || 'file'
    try {
      // 置き場はこのタブを開いた cwd。シェルの現在地（OSC 7）ではない: `cd` するたびに
      // その先へ `.pike/` を作ることになり、置き場がリポジトリ内に散らばる。
      const rel = await saveUploadFile(file, terminalTab()?.cwd ?? projectStore.activeRoot)
      // Trailing space delimits consecutive paths when several files are dropped.
      ptyWrite(ptyId, `${rel} `).catch((err) => console.error('[terminal] ptyWrite failed:', err))
    } catch (err) {
      if (err instanceof UploadTooLargeError) {
        statusMessage.show({
          text: t('upload.tooLarge', { name, size: String(toMb(err.fileSize)), max: String(toMb(MAX_UPLOAD_SIZE)) }),
          variant: 'error',
          durationMs: 8000,
        })
      } else {
        console.error('[terminal] file paste failed:', err)
        statusMessage.show({
          text: t('upload.failed', { name, error: String(err) }),
          variant: 'error',
          durationMs: 8000,
        })
      }
    }
  }

  // 画像優先 → なければテキストの順で paste。右クリックと Ctrl+V の両方から呼ぶ。
  // (xterm 経由の Ctrl+V は async Clipboard API の制約で画像とテキストのみ取得可能)
  // **読むのは 1 回だけ**（`readClipboard`）。2 回に分けると macOS で貼り付けが無反応になる
  // 理由は、あの関数の doc が正本。
  async function pasteFromClipboard() {
    if (!ptyId) return
    const { images, text } = await readClipboard()
    if (images.length > 0) {
      for (const file of images) await writeFileToPty(file)
      terminal?.focus()
      return
    }
    if (text) await pasteText(text)
  }

  // 右クリック貼り付けが有効なときは、右ボタンの mousedown を xterm に渡さない。
  // マウスレポート中（Claude Code のフルスクリーン等）は xterm が右ボタンをアプリへ転送するが、
  // 近年の Claude Code は右クリック貼り付けをやめた（#147）ため転送先で何も起きず、逆に過去は
  // アプリ側の貼り付けと二重になった（#106）。転送を止めて Pike が必ず単一で貼り付ける。
  // capture フェーズで stopPropagation して xterm のリスナ到達前に止める（preventDefault は
  // しない。contextmenu イベントは発火させ、そちらで貼り付ける）。
  termRef.value?.addEventListener(
    'mousedown',
    (e) => {
      if (e.button === 2 && settingsStore.terminalRightClickPaste) e.stopPropagation()
    },
    true,
  )

  termRef.value?.addEventListener('contextmenu', async (e) => {
    e.preventDefault()
    if (!settingsStore.terminalRightClickPaste || !ptyId) return
    await pasteFromClipboard()
  })

  terminal.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true
    if (e.metaKey) return true
    // **Alt も見る**（#261）。IDEA 互換のプリセットはタブ移動を `Alt+←→`、新規ターミナルを
    // `Alt+F12` に割り当てるので、Alt を無条件にシェルへ渡すとそれらが一度も発火しない。
    if (!e.ctrlKey && !e.altKey) return true

    // macOS の Ctrl と Option はほぼ丸ごとシェルのもの（#254。残るのはタブ切替の 3 つだけ）。
    // **この判定は Ctrl+V の横取りより前に置くこと**: 後ろに置くと mac で `Ctrl+V` が
    // 貼り付けになり、vim の矩形選択と readline の quoted-insert が打てなくなる。mac の
    // 貼り付けは `⌘V` で、あちらは OS の編集メニューが処理する（この関数には届かない）。
    if (isMacHost) return !pikeTakesTerminalKey(e, inAltScreen.value)

    // xterm.js は Windows で Ctrl+V を SYN(\x16) として PTY に流すので、
    // 通常の `paste` イベントが発火しない → keydown レベルで横取りする。
    // Ctrl+Shift+V も同じ扱いに（Windows Terminal 互換）。
    if (e.ctrlKey && !e.altKey && normalizedKey(e) === 'v') {
      e.preventDefault()
      pasteFromClipboard()
      return false
    }

    // Pike 優先のキー（#224）。`false` を返すと xterm はこのキーに一切触れないので、
    // PTY へも流れず、window の keydown まで伝わって Pike のショートカットが動く。
    // ここで拾わないキーがシェルへ行くのは、xterm が PTY へ送る際に preventDefault
    // だけでなく stopPropagation も呼ぶため（`cancel(ev, true)`）。既定でシェル優先。
    // 全画面 TUI が動いているあいだは Ctrl+W だけ譲る（vim のウィンドウ操作の prefix）。
    return !pikeTakesTerminalKey(e, inAltScreen.value)
  })

  termRef.value?.addEventListener('dragover', (e: DragEvent) => {
    if (e.dataTransfer?.types.includes('text/plain') || e.dataTransfer?.types.includes('Files')) {
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
  })
  termRef.value?.addEventListener('drop', (e: DragEvent) => {
    e.preventDefault()
    if (!ptyId) return
    const path = e.dataTransfer?.getData('text/plain')
    if (path && isAbsolutePath(path)) {
      const quoted = path.includes(' ') ? `"${path}"` : path
      ptyWrite(ptyId, quoted).catch(() => {})
      terminal?.focus()
      return
    }
    if (e.dataTransfer?.files.length) {
      // Sequential so multiple dropped paths are written in order, not interleaved.
      const files = Array.from(e.dataTransfer.files)
      void (async () => {
        for (const file of files) await writeFileToPty(file)
        terminal?.focus()
      })()
    }
  })

  // IME reset across app switches (xterm.js #6012 + WebView2/TSF staleness).
  //
  // Chromium keeps DOM focus on the textarea while the app is deactivated, so
  // xterm's blur cleanup never runs on an app switch, and the OS-side IME
  // context (TSF caret tracking) can come back stale — detached candidate
  // window, reordered/duplicated input. An earlier fix ran a blur→refresh→focus
  // cycle on window 'focus', but blur()+focus() inside one task gets coalesced
  // by the renderer's TextInputState dedup: the JS-side handlers fire, yet the
  // browser process / TSF never sees a real NONE→TEXT transition, so the OS
  // context is never rebuilt. A tab switch *did* fix it because v-show's
  // display:none moves focus to <body> for real, frames apart from the refocus.
  //
  // So split the cycle across the deactivation boundary instead: blur when the
  // window loses focus (a genuine blur — xterm's handler clears the committed
  // IME text), and on window focus just refocus, which re-establishes a fresh
  // TSF context. This also removes the old race where the deferred cycle could
  // clobber a composition the user started right after returning.
  windowBlurHandler = () => {
    if (!terminal || !tabStore.isTabFocused(props.tabId)) return
    // Don't let DOM focus fall to <body> across the deactivation: <body> is
    // TEXT_INPUT_TYPE_NONE, and a NONE state parked there gets applied to TSF
    // on reactivation, associating a keyboard-disabled input context with the
    // window. Recovering then depends on the refocus below winning its race
    // against the WebView2 native-focus handoff (see windowFocusHandler) —
    // the residual "IME OFF and toggle key dead" failure that survived the
    // two-frame delay. Park focus on a hidden text input instead: the parked
    // state stays TEXT, so reactivation never disables the IME regardless of
    // how that race resolves, and moving focus there still genuinely blurs
    // the textarea, so xterm's #6012 cleanup runs. Also park from <body>
    // (focus left there by a prior tab switch etc.); leave any other focused
    // element alone rather than steal its focus.
    const active = document.activeElement
    if (active === terminal.textarea || active === document.body || active === null) {
      parkFocusForIme()
    }
    // The park above already blurred a focused textarea; clear the retained
    // text (#6012) directly for the remaining cases.
    if (terminal.textarea) terminal.textarea.value = ''
  }
  window.addEventListener('blur', windowBlurHandler)

  windowFocusHandler = () => {
    if (!terminal || !tabStore.isTabFocused(props.tabId)) return
    // Defer to the next frame: when the window is activated by clicking into
    // it, the click's own element focus (e.g. xterm's mousedown handler) lands
    // first and this focus() becomes a harmless no-op instead of fighting it.
    //
    // Two frames, not one: the input-state transition this focus() produces is
    // silently dropped by Chromium (InputMethodWinTSF's IsWindowFocused guard)
    // unless the widget already holds *native* focus, and in WebView2 the
    // host→controller→widget focus handoff can still be in flight one frame
    // after the JS 'focus' event. A dropped transition is never resent. With
    // focus parked on a hidden TEXT input during deactivation (see
    // windowBlurHandler) losing this race no longer disables the IME — the
    // parked state applied on reactivation is already TEXT — but it would
    // leave TSF caret tracking on the park input (candidate window at the
    // wrong position), so the extra frame still earns its keep.
    afterTwoFrames(() => {
      // Re-check liveness AND active tab: the terminal may have been disposed
      // (tab closed) or the user may have switched tabs since the focus event.
      if (!terminal || !tabStore.isTabFocused(props.tabId)) return
      // Focus already bounced away again (rapid app switch): refocusing now
      // would park TEXT state on an inactive window; the next 'focus' event
      // handles it instead.
      if (!document.hasFocus()) return
      terminal.focus()
      // Parking on a TEXT input keeps the IME enabled across reactivation,
      // but it also removes the NONE→TEXT_AREA transition the blur-split fix
      // relied on to make TSF rebuild its stale context — with the parked
      // type already TEXT, reactivation reuses the old caret tracking and
      // edit buffer (candidate window detached, committed text duplicated /
      // reordered). Recreate that transition deliberately, now that the
      // window verifiably holds focus and the update won't be dropped:
      // bounce the textarea's input type through NONE via readOnly (a
      // readonly text control reports TEXT_INPUT_TYPE_NONE), one state per
      // frame pair so the renderer sends each as its own update instead of
      // deduping the round trip.
      const ta = terminal.textarea
      if (!ta) return
      afterTwoFrames(() => {
        // Skip if focus moved elsewhere meanwhile, the window deactivated
        // again, or a composition already started (xterm keeps composition
        // text in textarea.value; flipping readOnly would abort it).
        if (document.activeElement !== ta || !document.hasFocus() || ta.value !== '') return
        ta.readOnly = true
        // Unconditional: readOnly must never stay latched, even if the tab
        // switched or the window blurred mid-cycle.
        afterTwoFrames(() => {
          ta.readOnly = false
        })
      })
    })
  }
  window.addEventListener('focus', windowFocusHandler)

  resizeObserver = new ResizeObserver(() => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => doFit(), 100)
  })
  if (termRef.value) resizeObserver.observe(termRef.value)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onFindKeydown)
  if (windowFocusHandler) window.removeEventListener('focus', windowFocusHandler)
  if (windowBlurHandler) window.removeEventListener('blur', windowBlurHandler)
  window.removeEventListener('mousedown', closeAgentMenu)
  window.removeEventListener('mousedown', closePromptMenu)
  if (resizeTimer) clearTimeout(resizeTimer)
  if (spawnWatchdog) clearTimeout(spawnWatchdog)
  if (wslWatchdog) clearTimeout(wslWatchdog)
  if (outputWatchdog) clearTimeout(outputWatchdog)
  resizeObserver?.disconnect()
  unregisterTerminalPeek(props.tabId)
  unregisterTerminalExport(props.tabId)
  // 別のウィンドウへ渡したタブ（#469）は、シェルを止めない（渡した先が使っている）。
  // **印は必ず読んで消す**（`ptyId` の有無で分岐する前に）。残すと表に溜まる。
  const handedOff = takeTerminalHandedOff(props.tabId)
  // 起動を待っているあいだに閉じられた。シェルを止めるのは、戻りを受けた側（まだ id が
  // Rust に無いかもしれないので、ここからは止められない）。
  if (spawningId) ptyRouter.unregister(spawningId)
  if (ptyId) {
    ptyRouter.unregister(ptyId)
    if (!handedOff) ptyKill(ptyId).catch(() => {})
  }
  terminal?.dispose()
  // Null out so the deferred window-focus rAF (and any other late callback)
  // sees a disposed terminal and bails instead of calling into freed xterm state.
  terminal = null
})
</script>

<template>
  <div
    class="terminal-wrapper xterm-surface"
    :class="{ opaque: settingsStore.windowBackdrop === 'none' }"
    data-testid="terminal"
  >
    <!-- 検索バーと同じ角に出るので、開いているあいだは隠す（diff タブの折り返しボタンと同じ）。 -->
    <FindBar
      v-if="findOpen"
      ref="findBar"
      v-model:query="findQuery"
      v-model:case-sensitive="findCaseSensitive"
      :current="findIndex"
      :total="findCount"
      :truncated="findTruncated"
      @step="stepFind"
      @close="closeFind"
    />
    <div v-else-if="showAgentLaunch || showPromptInject" class="hover-toolbar term-toolbar">
      <div v-if="showPromptInject" class="agent-launch" :class="{ open: promptMenuOpen }">
        <button class="agent-btn solo" :title="t('terminal.promptInject')" @click="togglePromptMenu">
          <MessageSquareText :size="14" :stroke-width="2" />
          <ChevronDown :size="12" :stroke-width="2" />
        </button>
        <div v-if="promptMenuOpen" class="agent-menu popup-surface" @mousedown.stop>
          <button
            v-for="(p, i) in agentPrompts"
            :key="i"
            class="agent-menu-item"
            :title="p.text"
            @click="injectPrompt(p.text)"
          >
            <span class="agent-menu-label">{{ p.label }}</span>
            <span class="agent-menu-cmd">{{ p.text.split('\n')[0] }}</span>
          </button>
        </div>
      </div>
      <div v-if="showAgentLaunch" class="agent-launch" :class="{ open: agentMenuOpen }">
        <button
          v-if="primaryCommand"
          class="agent-btn primary"
          :title="primaryCommand.command"
          @click="runAgentCommand(primaryCommand.command)"
        >
          <Bot :size="14" :stroke-width="2" />
        </button>
        <button class="agent-btn caret" :title="t('terminal.agentLaunch')" @click="toggleAgentMenu">
          <ChevronDown :size="12" :stroke-width="2" />
        </button>
        <div v-if="agentMenuOpen" class="agent-menu popup-surface" data-testid="agent-menu" @mousedown.stop>
          <!--
            高さの上限はここ（#275）。**メニュー本体には持たせられない**（サブメニューが
            クリップされる）ので、長くなりうる節をまとめてスクロールさせ、「他のエージェント」
            だけをその外に出す。
          -->
          <div class="agent-menu-scroll">
          <!-- 第 1 階層は既定の起動行だけ（#275）。 -->
          <button
            v-for="l in defaultLines"
            :key="l.command"
            class="agent-menu-item"
            @click="runAgentCommand(l.command)"
          >
            <span class="agent-menu-label">{{ l.label }}</span>
            <span class="agent-menu-cmd">{{ l.command }}</span>
          </button>
          </div>
          <!--
            既定の行の再開一覧（#267）。**スクロール領域の外**に置く（中に入れると
            サブメニューがクリップされる）。
          -->
          <AgentSessionsMenu
            v-if="defaultAgent"
            v-bind="sessionsMenuBind(defaultAgent, 'default')"
          />
          <!--
            既定以外の起動行（#275 / #267）。**スクロール領域の外に置く**（中に入れると
            サブメニューがクリップされる）。**サブメニューは親の行の内側**なので、
            そちらへマウスを移しても `mouseleave` が発火しない（閉じるのを遅らせる
            タイマーが要らない）。左に出すのは、この親メニュー自体が画面の右上に出るため。
          -->
          <div
            v-if="otherRows.length > 0"
            class="agent-menu-item agent-menu-sub"
            @mouseenter="agentSubOpen = true"
            @mouseleave="agentSubOpen = false"
          >
            <ChevronLeft :size="12" :stroke-width="2" class="agent-menu-caret" />
            <span class="agent-menu-label">{{ t('terminal.otherAgents') }}</span>
            <div v-if="agentSubOpen" class="agent-menu agent-submenu popup-surface">
              <!-- 行のかたまりごとに区切る（#267）。どこまでが同じエージェントかを目で追える。 -->
              <div v-for="(o, i) in otherRows" :key="i" class="agent-menu-group">
                <button
                  v-for="l in o.lines"
                  :key="l.command"
                  class="agent-menu-item"
                  @click="runAgentCommand(l.command)"
                >
                  <span class="agent-menu-label">{{ l.label }}</span>
                  <span class="agent-menu-cmd">{{ l.command }}</span>
                </button>
                <!-- そのエージェントの再開一覧（サブのサブ）。 -->
                <AgentSessionsMenu v-if="o.agent" v-bind="sessionsMenuBind(o.agent, `other:${i}`)" />
              </div>
            </div>
          </div>
        </div>
      </div>
      <HelpButton
        v-if="showHelp"
        page="terminal-and-agents.md#エージェント起動ボタン--プロンプト挿入"
        :size="14"
        class="term-help"
      />
    </div>
    <div v-if="waitingNotice" class="term-waiting" data-testid="terminal-waiting">{{ waitingNotice }}</div>
    <div ref="termRef" class="terminal-inner"></div>
  </div>
</template>

<style scoped>
/* Window transparency (issue #162): the wrapper sits *behind* xterm. In backdrop
   mode the xterm layers are forced transparent (the store's xtermTheme plus the
   shared `.xterm-surface` rule in theme.css), so this is the single translucent
   tint layer — and the color it paints pairs with xtermTheme, so the store owns
   both halves. */
.terminal-wrapper {
  position: absolute;
  inset: 0;
  /* 余白は共有の `.xterm-surface` が持つ（#383。理由は `--term-gutter` の宣言の隣）。
     **`align-items: center` で端数を散らしてはいけない**: `.xterm` が本文ちょうどの幅に
     縮み、スクロールバーが最終列に重なる。 */
  background: v-bind('settingsStore.terminalSurfaceBg');
}

/* xterm の高さは `rows × セル高` で決まり、FitAddon は行数を floor するので、
   コンテナ高の端数（最大でセル 1 行ぶん）が必ず余る。何もしないとそれが全部下に
   溜まり、上下左右 10px のはずの余白が下だけ 1 行ぶん広く見える（#268）。上下へ
   振り分けて 4 辺の見た目を揃える。 */
.terminal-inner {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: center;
}

/* 空白のまま待っている理由（#810）。1 行目のカーソルに重ねないよう、少し下げて置く。
   色はアプリのテーマではなくターミナルの配色に合わせる（明暗が食い違うことがある）。 */
.term-waiting {
  position: absolute;
  top: 40px;
  left: 16px;
  right: 16px;
  z-index: 4;
  color: v-bind('settingsStore.colorScheme.foreground');
  opacity: 0.7;
  font-size: 13px;
  pointer-events: none;
}

/* 位置と reveal は theme.css の `.hover-toolbar`。ここはメニューを開いているあいだ
   濃いままにする分だけを足す（ポインタが外へ出てもメニューは開いたままなので）。 */
.term-toolbar:has(.agent-launch.open) {
  opacity: 1;
}

.agent-launch {
  position: relative;
  display: flex;
}

.agent-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 22px;
  padding: 0 5px;
  border: 1px solid var(--border);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  cursor: pointer;
}

.agent-btn.primary {
  border-radius: 4px 0 0 4px;
  border-right: none;
}

.agent-btn.caret {
  border-radius: 0 4px 4px 0;
  padding: 0 2px;
}

.agent-btn.solo {
  border-radius: 4px;
  gap: 1px;
}

.agent-btn:hover {
  color: var(--text-active);
  background: var(--tab-hover-bg);
}

/* メニューの見た目（`.agent-menu*`）は `theme.css` にある。**切り出した
   `AgentSessionsMenu.vue` と共有するため**で、scoped のままだと子のルート要素より内側に
   届かない（`frontend.md`）。ここに残すのはボタン本体だけ。 */
</style>
