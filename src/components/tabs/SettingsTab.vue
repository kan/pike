<script setup lang="ts">
import { Bot, ChevronDown, ChevronUp, Loader, Plus, Search, SquareTerminal, Trash2, X } from 'lucide-vue-next'
import { type Component, computed, nextTick, ref, useTemplateRef, watch } from 'vue'
import { confirmDialog } from '../../composables/useConfirmDialog'
import { provideSettingsSearch } from '../../composables/useSettingsSearch'
import { useUpdater } from '../../composables/useUpdater'
import { locale, useI18n } from '../../i18n'
import { AGENTS, type AgentLauncher, isLauncherVisible, launcherLabel } from '../../lib/agents'
import { COPY_ON_SELECT_OPTIONS } from '../../lib/copyOnSelect'
import { CSV_PAGE_SIZES } from '../../lib/csvPreview'
import { EDITOR_THEMES } from '../../lib/editorThemes'
import type { SqlDialect } from '../../lib/fileType'
import { buildFontFamily, SYSTEM_UI_FONT } from '../../lib/fontDetection'
import { isWindowsHost } from '../../lib/host'
import { sanitizeLabelList } from '../../lib/issueLabels'
import { absoluteDate } from '../../lib/paths'
import { isPortable, portableBase } from '../../lib/portable'
import { SHELL_KIND_ICONS } from '../../lib/shellIcons'
import type { ShortcutPreset } from '../../lib/shortcuts'
import { formatStatusDate, STATUS_DATE_FORMATS, type StatusTimeFormat } from '../../lib/statusClock'
import { powerStatusSupported } from '../../lib/statusPower'
import { SYNC_CATEGORIES, type SyncCategory } from '../../lib/syncFormat'
import {
  type AgentHookStatus,
  type AgentHookTarget,
  agentHookForget,
  agentHookInstall,
  agentHookStatus,
  agentHookUninstall,
  autostartGet,
  autostartSet,
  detectWslDistros,
  type GistInfo,
  logOpenDir,
  pickFolder,
  pickSaveFile,
  syncGistList,
} from '../../lib/tauri'
import { THEME_MODE_VIEW } from '../../lib/themeModes'
import { windowFocused } from '../../lib/window'
import { DEFAULT_WORKTREE_LOCATION } from '../../lib/worktreeCreate'
import { useProjectStore } from '../../stores/project'
import {
  type AgentNotifyMode,
  AUTO_SAVE_DELAY_DEFAULT,
  AUTO_SAVE_DELAY_MAX,
  AUTO_SAVE_DELAY_MIN,
  AUTO_THEME,
  type AutoSave,
  COLOR_SCHEMES,
  clampSize,
  type DiffWordWrap,
  EDITOR_MAX_FILE_SIZES_MB,
  type GitLogView,
  type RegisterDirectoryMode,
  type TabAddAction,
  type TerminalPathLinkMode,
  THEME_MODES,
  type ThemeMode,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  useSettingsStore,
  WINDOW_OPACITY_MAX,
  WINDOW_OPACITY_MIN,
  type WindowBackdrop,
} from '../../stores/settings'
import {
  describeError as describeSyncError,
  SYNC_FILE_NAME,
  SYNC_TARGET_KINDS,
  type SyncTargetKind,
  useSyncStore,
} from '../../stores/sync'
import { useTabStore } from '../../stores/tabs'
import {
  isWindowsShell,
  type SettingsTab as SettingsTabDef,
  type ShellProfile,
  shellFromId,
  shellId,
  shellProfileLabel,
} from '../../types/tab'
import AllowedHostList from '../panels/AllowedHostList.vue'
import ProfileRow from '../panels/ProfileRow.vue'
import SiteRuleList from '../panels/SiteRuleList.vue'
import UpdateControls from '../panels/UpdateControls.vue'
import ForgeHostList from '../settings/ForgeHostList.vue'
import SettingGroup from '../settings/SettingGroup.vue'
import SettingItem from '../settings/SettingItem.vue'
import SettingSection from '../settings/SettingSection.vue'
import SettingTagList from '../settings/SettingTagList.vue'
import SettingToggle from '../settings/SettingToggle.vue'
import WatcherNotice from '../WatcherNotice.vue'

// 他のタブと同じく `tab-id` を受ける（`TabPane` が全タブに渡している）。hook の一覧を
// 取り直す契機を「見えているとき」に絞るのに要る。
const props = defineProps<{ tabId: string }>()

const { t } = useI18n()
const settings = useSettingsStore()
const tabStore = useTabStore()

/** ヘルプの「?」が説明する 2 つのボタンが両方オフで、「?」を出す余地が無い（#341）。 */
const helpButtonLocked = computed(() => !settings.terminalAgentButton && !settings.terminalPromptButton)

/** 待ち時間の入力を範囲に丸める。空欄や数字でない入力は既定値に戻す。 */
function clampAutoSaveDelay(raw: string): number {
  // 丸めは `clampSize`（`sanitize` が保存済みの値に使うもの）と同じものを通す。
  // `Number('')` は 0 なので、空欄は先に「数値でない」側へ寄せる。
  const n = raw.trim() === '' ? Number.NaN : Math.round(Number(raw))
  return clampSize(n, AUTO_SAVE_DELAY_MIN, AUTO_SAVE_DELAY_MAX, AUTO_SAVE_DELAY_DEFAULT)
}
const projectStore = useProjectStore()
settings.loadAvailableFonts()
settings.loadAvailableUiFonts()

/**
 * 選択肢の並び（`SettingToggle` に渡す）。**型を書いておくと、値の綴りを間違えた時点で
 * コンパイルエラーになる**（設定側の union と突き合わされる）。ラベルのキーは
 * `SettingToggle` が検索語としても登録するので、ここが唯一の出典。
 */
const ON_OFF: { value: boolean; labelKey: string }[] = [
  { value: true, labelKey: 'common.on' },
  { value: false, labelKey: 'common.off' },
]
const SHORTCUT_PRESET_OPTIONS: { value: ShortcutPreset; labelKey: string }[] = [
  { value: 'vscode', labelKey: 'settings.shortcutPresetVscode' },
  { value: 'idea', labelKey: 'settings.shortcutPresetIdea' },
]
const TAB_ADD_ACTION_OPTIONS: { value: TabAddAction; labelKey: string }[] = [
  // 既定は「メニューを出す」（#396）。残りは押したらその種別を直接開く。
  { value: 'menu', labelKey: 'settings.tabAddMenu' },
  { value: 'terminal', labelKey: 'settings.tabAddTerminal' },
  { value: 'editor', labelKey: 'settings.tabAddEditor' },
  { value: 'browser', labelKey: 'settings.tabAddBrowser' },
  { value: 'agent', labelKey: 'settings.tabAddAgent' },
]

const REGISTER_DIRECTORY_OPTIONS: { value: RegisterDirectoryMode; labelKey: string }[] = [
  { value: 'auto', labelKey: 'settings.registerDirectoryAuto' },
  { value: 'ask', labelKey: 'settings.registerDirectoryAsk' },
  { value: 'never', labelKey: 'settings.registerDirectoryNever' },
]
const TERMINAL_PATH_LINK_OPTIONS: { value: TerminalPathLinkMode; labelKey: string }[] = [
  { value: 'confirm', labelKey: 'settings.terminalPathLinksConfirm' },
  { value: 'open', labelKey: 'settings.terminalPathLinksOpen' },
  { value: 'off', labelKey: 'settings.terminalPathLinksOff' },
]
// 並びは `THEME_MODES`、アイコンと文言は `lib/themeModes.ts`（ステータスバーと共有）。
const THEME_MODE_OPTIONS: { value: ThemeMode; labelKey: string; icon: Component }[] = THEME_MODES.map((value) => ({
  value,
  ...THEME_MODE_VIEW[value],
}))
// 背景透過（issue #162）: none / transparent / acrylic のセグメントトグル。
const BACKDROP_OPTIONS: { value: WindowBackdrop; labelKey: string }[] = [
  { value: 'none', labelKey: 'settings.backdropNone' },
  { value: 'transparent', labelKey: 'settings.backdropTransparent' },
  { value: 'acrylic', labelKey: 'settings.backdropAcrylic' },
]
const AGENT_NOTIFY_OPTIONS: { value: AgentNotifyMode; labelKey: string }[] = [
  { value: 'off', labelKey: 'common.off' },
  { value: 'waiting', labelKey: 'settings.agentNotifyWaiting' },
  { value: 'all', labelKey: 'settings.agentNotifyAll' },
]
const AUTO_SAVE_OPTIONS: { value: AutoSave; labelKey: string }[] = [
  { value: 'off', labelKey: 'common.off' },
  { value: 'onFocusChange', labelKey: 'settings.autoSaveOnFocusChange' },
  { value: 'afterDelay', labelKey: 'settings.autoSaveAfterDelay' },
]
const SQL_DIALECT_OPTIONS: { value: SqlDialect; labelKey: string }[] = [
  { value: 'standard', labelKey: 'settings.sqlDialectStandard' },
  { value: 'mysql', labelKey: 'settings.sqlDialectMysql' },
  { value: 'pgsql', labelKey: 'settings.sqlDialectPgsql' },
  { value: 'sqlite', labelKey: 'settings.sqlDialectSqlite' },
]
const STATUS_TIME_OPTIONS: { value: StatusTimeFormat; labelKey: string }[] = [
  { value: 'off', labelKey: 'common.off' },
  { value: 'h24', labelKey: 'settings.statusBarTime24' },
  { value: 'h12', labelKey: 'settings.statusBarTime12' },
]
/**
 * 日付の表記の選択肢。**名前を付けず、今日の日付をその表記で書いたものを見出しにする**
 * （`2026/10/11 (日)` と書いてあれば説明が要らない）。曜日は UI の言語で出るので、
 * 言語を切り替えたら組み直す。設定画面を開いたまま日付をまたいだときの古さは気にしない。
 */
const statusDateOptions = computed(() => {
  const today = new Date()
  return STATUS_DATE_FORMATS.map((value) => ({
    value,
    label: value === 'off' ? t('common.off') : formatStatusDate(value, today, locale.value),
  }))
})
const GIT_LOG_VIEW_OPTIONS: { value: GitLogView; labelKey: string }[] = [
  { value: 'list', labelKey: 'git.listView' },
  { value: 'graph', labelKey: 'git.graphView' },
  { value: 'remember', labelKey: 'settings.gitLogViewRemember' },
]
const DIFF_WORD_WRAP_OPTIONS: { value: DiffWordWrap; labelKey: string }[] = [
  { value: 'auto', labelKey: 'common.auto' },
  { value: 'on', labelKey: 'common.on' },
  { value: 'off', labelKey: 'common.off' },
]

// Auto（モード追従）カードのプレビューは、いま darkMode で解決される既定テーマを映す。
const autoScheme = computed(
  () => COLOR_SCHEMES.find((s) => s.name === settings.autoColorSchemeName) ?? COLOR_SCHEMES[0],
)
const autoEditorTheme = computed(
  () => EDITOR_THEMES.find((t) => t.name === settings.autoEditorThemeName) ?? EDITOR_THEMES[0],
)

// --- Global-mode default shell ------------------------------------------
// Reconcile the shell profile list (#129) with fresh WSL detection results;
// the default-shell options below are driven by the profile list.
// Also drives the WSL distro select for the project base (#164).
const distros = ref<string[]>([])
detectWslDistros()
  .then((d) => {
    distros.value = d
    settings.syncShellProfiles(d)
  })
  .catch(() => {})

// --- Shell profiles (#129) -----------------------------------------------
const defaultShellId = computed(() => shellId(settings.globalShell))

/** 一覧の 1 つを上下に動かす。この画面に 4 つある「↑↓」が共有する。 */
function moveInList<T>(list: T[], index: number, dir: -1 | 1) {
  const to = index + dir
  if (to < 0 || to >= list.length) return
  const moved = list[index]
  list[index] = list[to]
  list[to] = moved
}

/**
 * The last visible shell of a category (WSL / Windows) cannot be hidden, so
 * each side always keeps at least one dropdown entry.
 */
function canHideShellProfile(p: ShellProfile): boolean {
  const windows = isWindowsShell(p.shell)
  return settings.shellProfiles.filter((q) => !q.hidden && isWindowsShell(q.shell) === windows).length > 1
}

function toggleShellProfileHidden(index: number) {
  const p = settings.shellProfiles[index]
  if (!p.hidden && !canHideShellProfile(p)) return
  p.hidden = !p.hidden
}

/** 設定画面が「入っている」とみなすエージェント（理由は `defaultLauncherIndex` の doc）。 */
const ALL_AGENT_BINS = new Set(AGENTS.map((a) => a.bin))

/**
 * 「デフォルト」バッジを付ける起動行（#275）。**隠していない先頭**。
 * **`i === 0` にしないこと**: 先頭を隠している設定では、実際に起動するものと
 * バッジが食い違う。
 *
 * **「表のエージェントは全部入っている」前提で決める。** 実際の検出（`stores/agents.ts` の
 * `launchers`）はシェルごとの答えで、設定画面はどのターミナルのものでもないので、混ぜると
 * 開いていたタブ次第でバッジが動く。入っていなければ実際の既定は次の行に落ちる —— その旨は
 * 説明文に書いてある。
 *
 * **述語そのものは起動メニューと共有する**（`isLauncherVisible`）。シェルに依らない条件
 * （コマンドが空のカスタム行）まで自前で書き直すと、「行を追加」した直後の空行を先頭に
 * 上げたときに、起動ボタンが走らせない行へバッジが付く。
 */
const defaultLauncherIndex = computed(() =>
  settings.agentLaunchers.findIndex((l) => isLauncherVisible(l, ALL_AGENT_BINS)),
)

/**
 * 最後の 1 つは隠せない（起動ボタンが出せなくなる）。
 *
 * **数えるのは `isLauncherVisible`**（`!hidden` ではない）。空のカスタム行はメニューに
 * 出ないので、`!hidden` で数えると「行を追加してから表の 4 行を全部隠す」で起動ボタンが
 * 消える。バッジ（`defaultLauncherIndex`）と同じ述語を見る。
 */
function canHideLauncher(index: number): boolean {
  return settings.agentLaunchers.filter((l, i) => isLauncherVisible(l, ALL_AGENT_BINS) || i === index).length > 1
}

function toggleLauncherHidden(index: number) {
  const l = settings.agentLaunchers[index]
  if (!l.hidden && !canHideLauncher(index)) return
  l.hidden = !l.hidden
}

/**
 * 1 行ぶんの束縛（#305 の `tabBind` と同じ形）。行の形が 2 つ（表のエージェント /
 * 利用者が書いたコマンド）あってスロットの中身だけが違うので、**束縛を書き写さない**。
 */
function launcherRowBind(l: AgentLauncher, i: number) {
  return {
    label: launcherLabel(l),
    isDefault: i === defaultLauncherIndex.value,
    hidden: l.hidden,
    canHide: canHideLauncher(i),
    first: i === 0,
    last: i === settings.agentLaunchers.length - 1,
    onMove: (dir: -1 | 1) => moveInList(settings.agentLaunchers, i, dir),
    onToggle: () => toggleLauncherHidden(i),
  }
}

// Options follow the profile list (order included) and exclude hidden shells.
// The current selection stays listed even when hidden or no longer detected,
// so the select never shows a value it doesn't contain.
const globalShellOptions = computed<{ value: string; label: string }[]>(() => {
  const currentId = defaultShellId.value
  const opts = settings.shellProfiles
    .filter((p) => !p.hidden || p.id === currentId)
    .map((p) => ({ value: p.id, label: shellProfileLabel(p.shell) }))
  if (!opts.some((o) => o.value === currentId)) {
    opts.unshift({ value: currentId, label: shellProfileLabel(settings.globalShell) })
  }
  return opts
})

const globalShellValue = computed(() => shellId(settings.globalShell))

function onGlobalShellChange(e: Event) {
  // 復元は shellFromId の 1 箇所に寄せる（`shellToType` は Windows シェルしか知らず、
  // macOS の `unix` を渡すと undefined になる）。読めない値は現状維持。
  const shell = shellFromId((e.target as HTMLSelectElement).value)
  if (shell) settings.globalShell = shell
}

// CSS font-family for the editor preview swatch (built from the editor font name).
const editorFontFamily = computed(() => buildFontFamily(settings.editorFontName))

const updater = useUpdater()

const sync = useSyncStore()

/**
 * 同期から外しているプロジェクト（#463。理由は `lib/syncFormat.ts` の `foreignProjectIds`）と、
 * 同期に戻すときに寄せる先。候補が複数あるときだけ選ばせ、選んでいなければ先頭にする。
 */
const rejoinChoice = ref<Record<string, string>>({})
const foreignProjects = computed(() =>
  sync.foreignProjects.map((f) => {
    const chosen = f.candidates.find((c) => c.id === rejoinChoice.value[f.id]) ?? f.candidates[0] ?? null
    return { ...f, name: projectStore.findProject(f.id)?.name ?? f.id, target: chosen }
  }),
)

/**
 * 外したプロジェクトを同期に戻す。**確認を挟む**: 寄せる先があれば名前やカラーが共有の
 * エントリの値に変わり、id の付け替えは元に戻す操作を持たない。実行は main（`sync.rejoin`）で、
 * 結果は同期の状態の欄に出る。
 */
async function rejoinForeign(f: (typeof foreignProjects.value)[number]) {
  const message = f.target
    ? t('sync.rejoinConfirm', { name: f.name, target: f.target.name })
    : t('sync.rejoinNewConfirm', { name: f.name })
  if (!(await confirmDialog(message))) return
  sync.rejoin(f.id, f.target?.id ?? null)
}

// --- 同期先（#403。マシンごと。持ち主は sync ストアで、main が同期する） ---

const syncTargetOptions = SYNC_TARGET_KINDS.map((value) => ({ value, labelKey: `sync.target.${value}` }))

async function browseSyncFile() {
  const path = await pickSaveFile(SYNC_FILE_NAME)
  if (path) sync.setTarget({ filePath: path })
}

/** `gh` の場所の選択肢（ホストと、検出できた WSL の distro）。値は `select` に載せる文字列。 */
const ghPlaceValue = computed(() => (sync.target.ghPlace.kind === 'wsl' ? `wsl:${sync.target.ghPlace.distro}` : 'host'))

function onGhPlaceChange(value: string) {
  sync.setTarget({ ghPlace: value.startsWith('wsl:') ? { kind: 'wsl', distro: value.slice(4) } : { kind: 'host' } })
}

/** 既存の Gist から選ぶ（同期ファイルを持つものの一覧）。 */
const gistChoices = ref<GistInfo[] | null>(null)
/** 実行中の Gist の操作（押したボタンにだけローディングを出す）。 */
const gistBusy = ref<'create' | 'list' | null>(null)
const gistError = ref('')
/** Gist の操作と同期は互いを待たせる（同期の最中に同期先を変えない）。 */
const gistLocked = computed(() => gistBusy.value !== null || sync.syncing)

// ログのフォルダ（#415）。開けなかった理由はボタンの横に出す（黙って何も起きないと、
// ログが無いのか開けないのか区別できない）。
const logDirError = ref('')
async function openLogDir() {
  logDirError.value = ''
  try {
    await logOpenDir()
  } catch (e) {
    logDirError.value = String(e)
  }
}

/**
 * ポータブル版（#451）か。**ホストに登録を残す項目と、止めてある機能の項目を出さない**
 * （ログイン時の起動・hook の登録・デスクトップ通知・同期先・更新の確認）。`v-if` で
 * 消してよい「存在しない項目」の側（`settings-ui.md`）。起動中に変わらないので定数。
 * 同期先より下の項目は、ストアが同期先を「なし」と読むことで畳まれる（`stores/sync.ts`）。
 */
const portable = isPortable()

// ログイン時の起動（#419、Windows のみ）。正本はレジストリ（`autostart.rs`）で、設定のストアには
// 持たない（マシンに結び付くうえ、Windows の設定画面からも切り替えられる）。開いたときと、
// ウィンドウが前に出たとき（Windows の設定画面で切り替えて戻ってきた）に読み直す。
const autostart = ref(false)
const autostartError = ref('')
function loadAutostart() {
  autostartGet()
    .then((on) => (autostart.value = on))
    .catch(() => {})
}
if (isWindowsHost && !portable) {
  loadAutostart()
  watch(windowFocused, (focused) => {
    if (focused) loadAutostart()
  })
}
const autostartModel = computed({
  get: () => autostart.value,
  set: (on: boolean) => {
    autostartError.value = ''
    autostartSet(on)
      .then(() => (autostart.value = on))
      .catch((e) => (autostartError.value = t('settings.autostartFailed', { error: String(e) })))
  },
})

async function withGist(kind: 'create' | 'list', run: () => Promise<void>) {
  gistBusy.value = kind
  gistError.value = ''
  try {
    await run()
  } catch (e) {
    gistError.value = describeSyncError(e)
  } finally {
    gistBusy.value = null
  }
}

function listGists() {
  void withGist('list', async () => {
    gistChoices.value = await syncGistList(sync.target.ghPlace)
  })
}

/** 同期先が変わると main が同期を始める（ここで呼ぶと 2 回走る）。 */
function chooseGist(id: string) {
  gistChoices.value = null
  sync.setTarget({ gistId: id })
}

function createGist() {
  void withGist('create', () => sync.createGist(sync.target.ghPlace))
}

// --- エクスポート / インポート（#403 の段階 5。毎回ファイルを選ぶ） ---

const backupBusy = ref<'export' | 'import' | null>(null)
/** 直前の結果（文言と、失敗かどうかは対で持つ）。 */
const backupResult = ref<{ text: string; error: boolean } | null>(null)

async function runBackup(kind: 'export' | 'import') {
  backupBusy.value = kind
  backupResult.value = null
  try {
    if (kind === 'export') {
      const path = await sync.chooseExportFile()
      if (path) backupResult.value = { text: t('sync.exported', { path }), error: false }
    } else if (await sync.chooseImportFile()) {
      // 取り込む項目はタブで選ぶ（読んだだけでは何も変えない）。
      tabStore.addSyncImportTab()
    }
  } catch (e) {
    backupResult.value = { text: describeSyncError(e), error: true }
  } finally {
    backupBusy.value = null
  }
}

/** 同期する種類（#403。マシンごと）の切り替え。 */
function setSyncCategory(c: SyncCategory, on: boolean) {
  const list = sync.categories.filter((x) => x !== c)
  sync.setCategories(on ? [...list, c] : list)
}

/**
 * ホスト側のプロジェクト base（#164）のキーとラベル。Windows ホストなら `windows`、
 * macOS / Linux なら `unix`。**この 1 つで欄・プレースホルダ・ピッカーの書き込み先が
 * 決まる**ので、同じ markup を `v-if` / `v-else` で 2 回書かずに済む。
 */
const hostBase = isWindowsHost
  ? { key: 'windows' as const, label: 'Windows', placeholder: 'C:\\Users\\me\\src' }
  : { key: 'unix' as const, label: t('settings.projectBaseLocal'), placeholder: '/Users/me/src' }

/** WSL の base だけは手入力: フォルダ選択が返すのは Windows のパスで、
 *  WSL の base は distro の native パスである必要がある。 */
async function browseProjectBase() {
  const folder = await pickFolder()
  if (folder) settings.projectBase[hostBase.key] = folder
}

function onFontSizeInput(e: Event) {
  const val = parseInt((e.target as HTMLInputElement).value, 10)
  if (val >= 8 && val <= 32) {
    settings.fontSize = val
  }
}

function onEditorFontSizeInput(e: Event) {
  const val = parseInt((e.target as HTMLInputElement).value, 10)
  if (val >= 8 && val <= 32) {
    settings.editorFontSize = val
  }
}

// The UI font size zooms the whole chrome, which shifts this settings pane as it
// changes. To keep dragging smooth, track a draft for the live label and only
// commit (re-zoom) when the user releases the slider.
const uiFontSizeDraft = ref(settings.uiFontSize)
watch(
  () => settings.uiFontSize,
  (v) => {
    uiFontSizeDraft.value = v
  },
)

function onUiFontSizeInput(e: Event) {
  const val = parseInt((e.target as HTMLInputElement).value, 10)
  if (val >= UI_FONT_SIZE_MIN && val <= UI_FONT_SIZE_MAX) {
    uiFontSizeDraft.value = val
  }
}

function onUiFontSizeCommit() {
  settings.uiFontSize = uiFontSizeDraft.value
}

/** 利用者が書く起動行を足す。**表のエージェントは足せない / 消せない**（隠すだけ）。 */
function addCustomLauncher() {
  settings.agentLaunchers.push({ kind: 'custom', label: '', command: '' })
}

function removeCustomLauncher(index: number) {
  settings.agentLaunchers.splice(index, 1)
}

function addAgentPrompt() {
  settings.agentPrompts.push({ label: '', text: '' })
}

function removeAgentPrompt(index: number) {
  settings.agentPrompts.splice(index, 1)
}

function moveAgentPrompt(index: number, dir: -1 | 1) {
  moveInList(settings.agentPrompts, index, dir)
}

// Claude Code の hook（#299）。**プロジェクトのシェルと root で解決する**ので、
// プロジェクトを持たないウィンドウでは何も出さない（どの設定ディレクトリの
// settings.json に書くかが決まらない）。
const hookStatus = ref<AgentHookStatus | null>(null)
const hookBusy = ref(false)
const hookError = ref<string | null>(null)

/** hook の 4 つの操作が共有する包み（走っているあいだボタンを止め、失敗を出す）。 */
async function runHook(call: () => Promise<AgentHookStatus>) {
  if (hookBusy.value) return
  hookBusy.value = true
  hookError.value = null
  try {
    hookStatus.value = await call()
  } catch (e) {
    hookError.value = String(e)
  } finally {
    hookBusy.value = false
  }
}

function loadHookStatus() {
  if (!projectStore.activeRoot) {
    hookStatus.value = null
    return
  }
  runHook(() => agentHookStatus(projectStore.shellForIO, projectStore.activeRoot, distros.value))
}

// **見えているあいだのプロジェクト切替で取り直す。** 設定タブは `projectId: null` の
// シングルトンで（#264）切り替えても生き続けるので、開いたまま切り替えると一覧も
// `active` も `declared` も前のプロジェクトのものになる。その状態で登録を押すと、Rust
// 側は新しいシェルと root で候補を作り直すので `unknown config dir` で落ちる。
//
// **可視性をキーに含めるのが要点**: 含めないと、一度開いたら以後セッション中ずっと、
// 見てもいない設定タブのために切替のたびに WSL ホームの UNC 走査が走る（`activeRoot` は
// worktree の切替でも動く）。
watch(
  () =>
    [
      tabStore.isTabVisible(props.tabId),
      projectStore.activeRoot,
      shellId(projectStore.shellForIO),
      // distro の検出は非同期なので、届いたら WSL のぶんを足して取り直す。
      distros.value.join(','),
    ].join('|'),
  () => {
    // ポータブル版は hook の項目を出さない（#451）ので、状態も聞かない。
    if (!portable && tabStore.isTabVisible(props.tabId)) loadHookStatus()
  },
  { immediate: true },
)

/**
 * hook を足す / 外す。**どちらも利用者の設定ファイルを書き換える**ので、対象の
 * ファイルとコマンド行を見せてから確認する。
 */
async function editHook(target: AgentHookTarget, remove: boolean) {
  if (hookBusy.value) return
  const key = remove ? 'settings.agentHookConfirmRemove' : 'settings.agentHookConfirm'
  const ok = await confirmDialog(t(key, { path: target.settingsPath, command: target.command }))
  if (!ok) return
  const write = remove ? agentHookUninstall : agentHookInstall
  runHook(() => write(projectStore.shellForIO, projectStore.activeRoot, distros.value, target))
}

/**
 * 受け取った申告を捨てる。**逃げ道として要る**: 申告は `.envrc` とシェルの環境変数より
 * 優先されるので、hook を入れていないアカウントへ起動ラッパーを切り替えると、古い申告が
 * そのプロジェクトを恒久的に古いアカウントへ縛る。
 */
function forgetHook() {
  runHook(() => agentHookForget(projectStore.shellForIO, projectStore.activeRoot, distros.value))
}

// --- 節の一覧と絞り込み（#314）-------------------------------------------
/**
 * 節の一覧。**左のナビと各節の props の両方がここを読む**（`SECTIONS.general` を
 * `v-bind` する）ので、見出しとマニュアルの飛び先を 2 箇所に書かずに済む。名前で引くので、
 * テンプレート側の綴り間違いは `vue-tsc` が拾う。並びは「よく触るものを上へ」。
 */
const SECTIONS = {
  general: { id: 'general', titleKey: 'settings.general', help: 'settings.md#全般' },
  appearance: { id: 'appearance', titleKey: 'settings.appearance', help: 'settings.md#外観' },
  terminal: { id: 'terminal', titleKey: 'settings.terminal', help: 'settings.md#ターミナル' },
  agent: { id: 'agent', titleKey: 'settings.agent', help: 'settings.md#エージェント' },
  editor: { id: 'editor', titleKey: 'settings.editor', help: 'settings.md#エディタ' },
  browser: { id: 'browser', titleKey: 'settings.browser', help: 'browser.md#ドメインごとの-js-と-css' },
  external: { id: 'external', titleKey: 'settings.external', help: 'settings.md#外部との通信' },
  sync: { id: 'sync', titleKey: 'settings.sync', help: 'settings.md#設定の同期' },
  about: { id: 'about', titleKey: 'settings.about', help: 'settings.md#バージョン情報' },
}
const sections = Object.values(SECTIONS)

const search = provideSettingsSearch()
const query = search.query
const hasResults = search.hasResults
const sectionVisible = search.sectionVisible

const activeSection = ref(sections[0].id)
const scroller = useTemplateRef<HTMLElement>('scroller')

// 絞り込むと下のほうの節が消えるので、そのままだと空白を見ることになる。
watch(query, () => {
  if (scroller.value) scroller.value.scrollTop = 0
})

/**
 * 設定画面のスクロール領域だけを動かして `el` を見せる。**`scrollIntoView` を使わないこと**（#400）:
 * あれは `overflow: hidden` の祖先まで動かすので、ブラウザのタブの歯車から開いたときに
 * タブの中身ごと上へずれ、スクロールバーの上端がタブバーの下に隠れた。
 */
function revealInScroller(el: HTMLElement, block: 'start' | 'center') {
  const box = scroller.value
  if (!box) return
  const boxRect = box.getBoundingClientRect()
  const rect = el.getBoundingClientRect()
  let delta = rect.top - boxRect.top
  if (block === 'center') delta -= (boxRect.height - rect.height) / 2
  box.scrollTo({ top: box.scrollTop + delta, behavior: 'smooth' })
}

function scrollToSection(id: string) {
  activeSection.value = id
  const el = document.getElementById(`settings-${id}`)
  if (el) revealInScroller(el, 'start')
}

/**
 * ブラウザのタブの歯車から、そのドメインのルールを開く（#368）。**絞り込みは空にする**:
 * 入力が残っていると、目当てのルールが `v-show` で隠れていて見せられない。ルールを作った直後は
 * まだ描かれていないので、次の描画を待ってから探す。入力欄にフォーカスを置き、一瞬だけ枠を光らせる
 * （見た目は `SiteRuleList.vue` の `.flash`）。
 */
watch(
  () => tabStore.tabs.find((t): t is SettingsTabDef => t.id === props.tabId && t.kind === 'settings')?.focusRequest,
  async (req) => {
    if (!req) return
    query.value = ''
    await nextTick()
    // 設定タブを開いた直後は、中身がまだ描かれていないことがある。数フレームだけ探し直す。
    const selector = `[data-site-rule="${CSS.escape(req.siteRuleId)}"]`
    let el = document.querySelector<HTMLElement>(selector)
    for (let i = 0; !el && i < 30; i++) {
      await new Promise((r) => requestAnimationFrame(r))
      el = document.querySelector<HTMLElement>(selector)
    }
    if (!el) return
    activeSection.value = SECTIONS.browser.id
    revealInScroller(el, 'center')
    el.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true })
    el.classList.remove('flash')
    void el.offsetWidth // 続けて頼まれても光り直すよう、アニメーションを最初からにする
    el.classList.add('flash')
  },
  { immediate: true },
)

function onSettingsScroll(e: Event) {
  // Use viewport rects (not offsetTop) so the active-section detection stays
  // correct when the content is scaled via the UI-font zoom.
  const container = e.target as HTMLElement
  const threshold = container.getBoundingClientRect().top + 40
  const shown = sections.filter((s) => sectionVisible(s.id))
  for (let i = shown.length - 1; i >= 0; i--) {
    // 絞り込みで消えた節は `v-show` で残るが、矩形が 0 になるので必ず先頭に見える。
    const el = document.getElementById(`settings-${shown[i].id}`)
    if (el && el.getBoundingClientRect().top <= threshold) {
      activeSection.value = shown[i].id
      return
    }
  }
  activeSection.value = shown[0]?.id ?? sections[0].id
}

const PREVIEW_LINES = [
  { prompt: '$ ', cmd: 'git status', promptColor: 'green' },
  { text: 'On branch main', color: 'foreground' },
  { text: 'Changes not staged for commit:', color: 'yellow' },
  { text: '  modified:   src/App.vue', color: 'red' },
  { text: '  modified:   src/main.ts', color: 'red' },
  { text: 'Untracked files:', color: 'yellow' },
  { text: '  src/new-file.ts', color: 'magenta' },
  { prompt: '$ ', cmd: 'echo "Hello, World!"', promptColor: 'green' },
  { text: 'Hello, World!', color: 'cyan' },
  { prompt: '$ ', cmd: '', promptColor: 'green', cursor: true },
]
</script>

<template>
  <div class="settings-tab" data-testid="settings-screen">
    <nav class="settings-nav ui-zoom">
      <button
        v-for="sec in sections"
        v-show="sectionVisible(sec.id)"
        :key="sec.id"
        class="nav-item"
        :class="{ active: activeSection === sec.id }"
        @click="scrollToSection(sec.id)"
      >{{ t(sec.titleKey) }}</button>
    </nav>
    <div ref="scroller" class="settings-scroll" @scroll="onSettingsScroll">
      <div class="settings-zoom ui-zoom">
      <div class="settings-head">
        <h2 class="settings-title">{{ t('settings.title') }}</h2>
        <div class="filter-row search-box">
          <Search :size="12" :stroke-width="2" class="filter-icon" />
          <input
            v-model="query"
            class="filter-input"
            type="search"
            spellcheck="false"
            :placeholder="t('settings.searchPlaceholder')"
            @keydown.escape.prevent="query = ''"
          />
          <button v-if="query" class="icon-btn" :title="t('common.clear')" @click="query = ''">
            <X :size="12" :stroke-width="2" />
          </button>
        </div>
      </div>

      <!-- 監視についての知らせ（#385）。出すかどうかも中身も部品側が決める。 -->
      <WatcherNotice boxed />

      <p v-if="!hasResults" class="setting-hint no-results">{{ t('settings.searchNoResults') }}</p>

      <!-- General -->
      <SettingSection v-bind="SECTIONS.general">
        <SettingItem label-key="settings.language">
          <select class="setting-select" :value="settings.language" @change="settings.language = ($event.target as HTMLSelectElement).value">
            <option value="en">English</option>
            <option value="ja">日本語</option>
          </select>
        </SettingItem>

        <!-- キーの割り当ては 4 つの層に分かれているので、任意の再割り当てではなく
             こちらで書き切れる組を選ばせる（#261）。 -->
        <SettingItem label-key="settings.shortcutPreset" hint-key="settings.shortcutPresetHint">
          <SettingToggle v-model="settings.shortcutPreset" :options="SHORTCUT_PRESET_OPTIONS" />
        </SettingItem>

        <!-- 未登録のディレクトリを開いたときの扱い（#286）。確認ダイアログの
             「今後は確認しない」もここを書き換える。 -->
        <SettingItem label-key="settings.registerDirectory" hint-key="settings.registerDirectoryHint">
          <SettingToggle v-model="settings.registerDirectory" :options="REGISTER_DIRECTORY_OPTIONS" />
        </SettingItem>

        <!-- タブバーの「+」（#375 / #396）。既定はメニューで、そのときは ▾ を出さない。 -->
        <SettingItem label-key="settings.tabAddAction" hint-key="settings.tabAddActionHint">
          <SettingToggle v-model="settings.tabAddOpens" :options="TAB_ADD_ACTION_OPTIONS" />
        </SettingItem>

        <SettingItem label-key="settings.closeToTray" hint-key="settings.closeToTrayHint">
          <SettingToggle v-model="settings.closeToTray" :options="ON_OFF" />
        </SettingItem>

        <SettingItem v-if="isWindowsHost && !portable" label-key="settings.autostart" hint-key="settings.autostartHint">
          <SettingToggle v-model="autostartModel" :options="ON_OFF" />
          <span v-if="autostartError" class="setting-result setting-result-err">{{ autostartError }}</span>
        </SettingItem>

        <!-- Docker パネルの compose 操作（#419）。確認ダイアログの「今後は確認しない」もここを書き換える。 -->
        <SettingItem label-key="settings.dockerComposeConfirm" hint-key="settings.dockerComposeConfirmHint">
          <SettingToggle v-model="settings.dockerComposeConfirm" :options="ON_OFF" />
        </SettingItem>

        <!-- issue パネルで隠すラベル（#531）。1 つずつタグとして足す（ラベル名は空白もカンマも
             含みうるので、区切り文字で分けない）。空にするとパネルのボタンも消える。 -->
        <SettingItem label-key="settings.issueHiddenLabels" hint-key="settings.issueHiddenLabelsHint" wide>
          <SettingTagList
            v-model="settings.issueHiddenLabels"
            :normalize="sanitizeLabelList"
            placeholder-key="settings.issueHiddenLabelsPlaceholder"
            testid="settings-issue-hidden-labels"
          />
        </SettingItem>

        <!-- 自前ホストの対応付け（#541）。GitHub Enterprise・社内の GitLab・Bitbucket Data Center と、
             SSH の Host 別名を、どのサービスとして扱うかを書く。同期の対象。 -->
        <SettingItem label-key="settings.forgeHosts" hint-key="settings.forgeHostsHint" wide>
          <ForgeHostList v-model="settings.forgeHosts" />
        </SettingItem>

        <!-- worktree の作成先（#478）。マシンローカルで、Windows と WSL で欄を分ける（理由は
             `stores/settings.ts` の `WorktreeLocation`）。打鍵ごとに他のウィンドウへ流さないよう、
             確定（`change`）で書く。 -->
        <SettingItem label-key="settings.worktreeLocation" hint-key="settings.worktreeLocationHint" wide>
          <div class="sync-path-row">
            <span class="base-label">{{ hostBase.label }}</span>
            <input
              :value="settings.worktreeLocation.host"
              class="agent-cmd-input sync-path-input"
              type="text"
              spellcheck="false"
              :placeholder="DEFAULT_WORKTREE_LOCATION"
              @change="settings.worktreeLocation.host = ($event.target as HTMLInputElement).value.trim()"
            />
          </div>
          <div v-if="isWindowsHost" class="sync-path-row">
            <span class="base-label">WSL</span>
            <input
              :value="settings.worktreeLocation.wsl"
              class="agent-cmd-input sync-path-input"
              type="text"
              spellcheck="false"
              :placeholder="DEFAULT_WORKTREE_LOCATION"
              @change="settings.worktreeLocation.wsl = ($event.target as HTMLInputElement).value.trim()"
            />
          </div>
        </SettingItem>
      </SettingSection>

      <!-- Appearance -->
      <SettingSection v-bind="SECTIONS.appearance">
        <SettingItem label-key="settings.mode">
          <SettingToggle v-model="settings.themeMode" :options="THEME_MODE_OPTIONS" />
        </SettingItem>

        <!-- Window background transparency (issue #162).
             Windows 限定: macOS はウィンドウを透過で生成できないので（lib.rs）、
             選ばせても下地が透けず UI が黒く潰れるだけになる。値の側も
             sanitizeBackdrop が 'none' に潰している。 -->
        <SettingItem v-if="isWindowsHost" label-key="settings.backdrop" hint-key="settings.backdropHint">
          <SettingToggle v-model="settings.windowBackdrop" :options="BACKDROP_OPTIONS" />
        </SettingItem>
        <SettingItem
          v-if="isWindowsHost && settings.windowBackdrop !== 'none'"
          label-key="settings.windowOpacity"
        >
          <div class="font-size-control">
            <input
              type="range"
              :min="WINDOW_OPACITY_MIN"
              :max="WINDOW_OPACITY_MAX"
              step="0.05"
              v-model.number="settings.windowOpacity"
              class="setting-range"
            />
            <span class="font-size-value">{{ Math.round(settings.windowOpacity * 100) }}%</span>
          </div>
        </SettingItem>

        <SettingItem label-key="settings.uiFont">
          <select class="setting-select" v-model="settings.uiFontFamily">
            <option value="">{{ t('settings.uiFontDefault') }}</option>
            <option v-for="font in settings.availableUiFonts" :key="font" :value="font">{{ font }}</option>
          </select>
        </SettingItem>
        <SettingItem label-key="settings.uiFontSize" hint-key="settings.uiFontHint">
          <div class="font-size-control">
            <input
              type="range"
              :min="UI_FONT_SIZE_MIN"
              :max="UI_FONT_SIZE_MAX"
              :value="uiFontSizeDraft"
              @input="onUiFontSizeInput"
              @change="onUiFontSizeCommit"
              class="setting-range"
            />
            <span class="font-size-value" :style="{ fontSize: uiFontSizeDraft + 'px' }">{{ uiFontSizeDraft }}px</span>
          </div>
        </SettingItem>

        <!-- タスクバーを隠して使うときの時計の代わり。日付と時刻は別々に出せて、
             どちらも「オフ」を選択肢に持つ（`lib/statusClock.ts`）。 -->
        <SettingItem label-key="settings.statusBarDate" hint-key="settings.statusBarDateHint">
          <select class="setting-select" v-model="settings.statusBarDate">
            <option v-for="opt in statusDateOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </SettingItem>
        <SettingItem label-key="settings.statusBarTime" hint-key="settings.statusBarTimeHint">
          <SettingToggle v-model="settings.statusBarTime" :options="STATUS_TIME_OPTIONS" />
        </SettingItem>
        <!-- 取れない webview（macOS の WKWebView）では項目ごと出さない。 -->
        <SettingItem
          v-if="powerStatusSupported"
          label-key="settings.statusBarPower"
          hint-key="settings.statusBarPowerHint"
        >
          <SettingToggle v-model="settings.statusBarPower" :options="ON_OFF" />
        </SettingItem>
      </SettingSection>

      <!-- Terminal -->
      <SettingSection v-bind="SECTIONS.terminal">
        <SettingGroup title-key="settings.groupDisplay">
          <SettingItem label-key="settings.font">
            <select
              class="setting-select"
              :value="settings.fontName"
              @change="settings.setFontByName(($event.target as HTMLSelectElement).value)"
            >
              <option
                v-for="font in settings.availableFonts"
                :key="font"
                :value="font"
              >{{ font }}</option>
            </select>
          </SettingItem>

          <SettingItem label-key="settings.fontSize">
            <div class="font-size-control">
              <input
                type="range"
                min="8"
                max="32"
                :value="settings.fontSize"
                @input="onFontSizeInput"
                class="setting-range"
              />
              <span class="font-size-value">{{ settings.fontSize }}px</span>
            </div>
          </SettingItem>

          <SettingItem label-key="settings.colorScheme" :term-keys="['settings.themeAuto']" wide>
            <div class="scheme-grid">
              <button
                class="scheme-card"
                :class="{ active: settings.colorSchemeName === AUTO_THEME }"
                @click="settings.colorSchemeName = AUTO_THEME"
              >
                <div class="scheme-preview" :style="{ background: autoScheme.background, fontFamily: settings.fontFamily }">
                  <span :style="{ color: autoScheme.foreground }">abc</span>
                  <span :style="{ color: autoScheme.red }">err</span>
                  <span :style="{ color: autoScheme.green }">ok</span>
                  <span :style="{ color: autoScheme.yellow }">wrn</span>
                  <span :style="{ color: autoScheme.blue }">inf</span>
                  <span :style="{ color: autoScheme.magenta }">dbg</span>
                  <span :style="{ color: autoScheme.cyan }">url</span>
                </div>
                <span class="scheme-name">{{ t('settings.themeAuto') }}</span>
              </button>
              <button
                v-for="scheme in COLOR_SCHEMES"
                :key="scheme.name"
                class="scheme-card"
                :class="{ active: settings.colorSchemeName === scheme.name }"
                @click="settings.colorSchemeName = scheme.name"
              >
                <div class="scheme-preview" :style="{ background: scheme.background, fontFamily: settings.fontFamily }">
                  <span :style="{ color: scheme.foreground }">abc</span>
                  <span :style="{ color: scheme.red }">err</span>
                  <span :style="{ color: scheme.green }">ok</span>
                  <span :style="{ color: scheme.yellow }">wrn</span>
                  <span :style="{ color: scheme.blue }">inf</span>
                  <span :style="{ color: scheme.magenta }">dbg</span>
                  <span :style="{ color: scheme.cyan }">url</span>
                </div>
                <span class="scheme-name">{{ scheme.name }}</span>
              </button>
            </div>
          </SettingItem>

          <SettingItem label-key="settings.preview" wide>
            <div
              class="terminal-preview"
              :style="{
                background: settings.colorScheme.background,
                fontFamily: settings.fontFamily,
                fontSize: settings.fontSize + 'px',
              }"
            >
              <div v-for="(line, i) in PREVIEW_LINES" :key="i" class="preview-line">
                <template v-if="line.prompt">
                  <span :style="{ color: settings.colorScheme[line.promptColor as keyof typeof settings.colorScheme] }">{{ line.prompt }}</span>
                  <span :style="{ color: settings.colorScheme.foreground }">{{ line.cmd }}</span>
                  <span v-if="line.cursor" class="preview-cursor" :style="{ background: settings.colorScheme.cursor }" />
                </template>
                <template v-else>
                  <span :style="{ color: settings.colorScheme[line.color as keyof typeof settings.colorScheme] }">{{ line.text }}</span>
                </template>
              </div>
            </div>
          </SettingItem>
        </SettingGroup>

        <!-- ターミナルに重ねて出すボタン（#341）。ここへまとめた理由は
             `.claude/rules/terminal.md`。 -->
        <SettingGroup title-key="settings.groupOverlay">
          <SettingItem label-key="settings.terminalAgentButton" hint-key="settings.terminalAgentButtonHint">
            <SettingToggle v-model="settings.terminalAgentButton" :options="ON_OFF" />
          </SettingItem>

          <SettingItem label-key="settings.terminalPromptButton">
            <SettingToggle v-model="settings.terminalPromptButton" :options="ON_OFF" />
          </SettingItem>

          <!-- 上の 2 つが両方オフなら OFF に固定して押せなくする（#341）。保存値は書き換えない
               （どちらかを戻したときに元の選択へ戻る）。連動の判断は `TerminalTab.vue` の
               `showHelp` の隣が正本。 -->
          <SettingItem label-key="settings.terminalHelpButton">
            <SettingToggle
              :model-value="helpButtonLocked ? false : settings.terminalHelpButton"
              :options="ON_OFF"
              :disabled="helpButtonLocked"
              @update:model-value="settings.terminalHelpButton = $event"
            />
          </SettingItem>
        </SettingGroup>

        <!-- 出力をリンクにするか（#343）。押したときの確認も同じ軸なのでここへ。 -->
        <SettingGroup title-key="settings.groupLinks">
          <SettingItem label-key="settings.terminalPathLinks" hint-key="settings.terminalPathLinksHint">
            <SettingToggle v-model="settings.terminalPathLinks" :options="TERMINAL_PATH_LINK_OPTIONS" />
          </SettingItem>

          <SettingItem label-key="settings.terminalUrlLinks" hint-key="settings.terminalUrlLinksHint">
            <SettingToggle v-model="settings.terminalUrlLinks" :options="ON_OFF" />
          </SettingItem>
        </SettingGroup>

        <SettingGroup title-key="settings.groupBehavior">
          <SettingItem label-key="settings.copyOnSelect">
            <SettingToggle v-model="settings.terminalCopyOnSelectMode" :options="COPY_ON_SELECT_OPTIONS" />
          </SettingItem>

          <SettingItem label-key="settings.rightClickPaste">
            <SettingToggle v-model="settings.terminalRightClickPaste" :options="ON_OFF" />
          </SettingItem>

          <SettingItem label-key="settings.terminalBell" hint-key="settings.terminalBellHint">
            <SettingToggle v-model="settings.terminalBell" :options="ON_OFF" />
          </SettingItem>
        </SettingGroup>

        <SettingGroup title-key="settings.groupShell">
          <SettingItem label-key="settings.globalShell" hint-key="settings.globalShellHint">
            <select class="setting-select" :value="globalShellValue" @change="onGlobalShellChange">
              <option v-for="opt in globalShellOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
            </select>
          </SettingItem>

          <SettingItem
            label-key="settings.shellProfiles"
            hint-key="settings.shellProfilesHint"
            data-testid="settings-shells"
            wide
          >
            <div class="setting-list">
              <ProfileRow
                v-for="(p, i) in settings.shellProfiles"
                :key="p.id"
                :label="shellProfileLabel(p.shell)"
                :is-default="p.id === defaultShellId"
                :hidden="p.hidden"
                :can-hide="canHideShellProfile(p)"
                :first="i === 0"
                :last="i === settings.shellProfiles.length - 1"
                @move="(dir) => moveInList(settings.shellProfiles, i, dir)"
                @toggle="toggleShellProfileHidden(i)"
              >
                <template #icon>
                  <component :is="SHELL_KIND_ICONS[p.shell.kind]" :size="14" :stroke-width="1.5" class="profile-icon" />
                </template>
              </ProfileRow>
            </div>
          </SettingItem>
        </SettingGroup>
      </SettingSection>

      <!-- Agents (#275)。ターミナルで動かすものなので Terminal の直後に置く。 -->
      <SettingSection v-bind="SECTIONS.agent">
        <SettingGroup title-key="settings.groupLaunch">
          <!--
            起動行の 1 本のリスト（#275）。表のエージェントと利用者が書いた行が同じ順序に
            並び、**使える先頭が既定**。行の形は 2 つあるが、違うのはスロットの中身だけなので
            `ProfileRow` は 1 つに保ち、束縛も `launcherRowBind` の 1 つを `v-bind` する
            （#305 の `tabBind` と同じ理由）。
          -->
          <SettingItem
            label-key="settings.agentLaunchers"
            hint-key="settings.agentLaunchersHint"
            data-testid="settings-agents"
            wide
          >
            <div class="setting-list">
              <ProfileRow
                v-for="(l, i) in settings.agentLaunchers"
                :key="i"
                v-bind="launcherRowBind(l, i)"
              >
                <template #icon>
                  <component
                    :is="l.kind === 'custom' ? SquareTerminal : Bot"
                    :size="14"
                    :stroke-width="1.5"
                    class="profile-icon"
                  />
                </template>
                <!--
                  `#default` を付けて**条件付きのスロット**にする（#400）。素の `<template v-if>` は
                  既定のスロットの中身として扱われ、偽でもスロット自体は残るので、`ProfileRow` が
                  組み込みの行まで「入力欄の行」とみなして伸ばし、目のアイコンが右端へ飛んだ。
                -->
                <template v-if="l.kind === 'custom'" #default>
                  <input v-model="l.label" class="agent-cmd-input label" :placeholder="t('settings.agentCommandLabel')" />
                  <input v-model="l.command" class="agent-cmd-input cmd" :placeholder="t('settings.agentCommandCommand')" />
                </template>
                <template v-if="l.kind === 'custom'" #actions>
                  <button class="icon-btn danger" :title="t('common.delete')" @click="removeCustomLauncher(i)">
                    <Trash2 :size="14" :stroke-width="2" />
                  </button>
                </template>
              </ProfileRow>
            </div>
            <button class="add-cmd-btn" @click="addCustomLauncher">
              <Plus :size="14" :stroke-width="2" /> {{ t('settings.addAgentLauncher') }}
            </button>
          </SettingItem>

          <SettingItem label-key="settings.agentPrompts" hint-key="settings.agentPromptsHint" wide>
            <div class="setting-list">
              <div v-for="(p, i) in settings.agentPrompts" :key="i" class="setting-list-row prompt-row">
                <div class="agent-cmd-reorder">
                  <button class="icon-btn" :disabled="i === 0" :title="'↑'" @click="moveAgentPrompt(i, -1)">
                    <ChevronUp :size="14" :stroke-width="2" />
                  </button>
                  <button class="icon-btn" :disabled="i === settings.agentPrompts.length - 1" :title="'↓'" @click="moveAgentPrompt(i, 1)">
                    <ChevronDown :size="14" :stroke-width="2" />
                  </button>
                </div>
                <input v-model="p.label" class="agent-cmd-input label" :placeholder="t('settings.agentPromptLabel')" />
                <textarea v-model="p.text" class="agent-cmd-input prompt-text" rows="2" :placeholder="t('settings.agentPromptText')" />
                <button class="icon-btn danger" :title="t('common.delete')" @click="removeAgentPrompt(i)">
                  <Trash2 :size="14" :stroke-width="2" />
                </button>
              </div>
            </div>
            <button class="add-cmd-btn" @click="addAgentPrompt">
              <Plus :size="14" :stroke-width="2" /> {{ t('settings.addAgentPrompt') }}
            </button>
          </SettingItem>
        </SettingGroup>

        <SettingGroup title-key="settings.groupIntegration">
          <!--
            同梱の Claude Code の mod（#437）。**hook の登録より上に置く**: こちらが効いて
            いれば下の登録は要らない（古い Claude Code と、mod を止めている環境のために残す）。
          -->
          <SettingItem label-key="settings.agentMod" hint-key="settings.agentModHint">
            <SettingToggle v-model="settings.agentMod" :options="ON_OFF" />
          </SettingItem>

          <!--
            Claude Code の hook（#299）。**「登録済み」と「申告が届いた」は別に出す**:
            settings.json に書いてあることは、そのマシンで実際に claude が Pike を
            呼べていることを意味しない（PATH に pike.exe が無い、等）。効いているかを
            言うのは申告のほうなので、両方を並べる。
          -->
          <SettingItem v-if="!portable" label-key="settings.agentHook" hint-key="settings.agentHookHint" wide>
            <p v-if="!projectStore.activeRoot" class="setting-hint">{{ t('settings.agentHookNoProject') }}</p>
            <template v-else-if="hookStatus">
              <div class="setting-list">
                <div
                  v-for="target in hookStatus.targets"
                  :key="`${target.installKey}:${target.configDir}`"
                  class="setting-list-row"
                >
                  <code class="setting-list-name hook-dir selectable">{{ target.configDir }}</code>
                  <span v-if="target.active" class="hook-badge">{{ t('settings.agentHookActive') }}</span>
                  <span v-if="target.registered" class="setting-hint hook-done" :title="target.command">{{ t('settings.agentHookRegistered') }}</span>
                  <button v-else class="add-cmd-btn" :disabled="hookBusy" :title="target.command" @click="editHook(target, false)">
                    <Plus :size="14" :stroke-width="2" /> {{ t('settings.agentHookInstall') }}
                  </button>
                  <!--
                    削除は `hasAny`（1 本でもあるか）で出す。`registered`（全部揃っているか）
                    だと、#299 の版が書いた 1 本だけのファイルは「未登録」なので、**一度
                    登録し直さないと消せない**（理由は Rust 側の `HookTarget::has_any`）。
                  -->
                  <button v-if="target.hasAny" class="icon-btn danger" :disabled="hookBusy" :title="t('settings.agentHookRemove')" @click="editHook(target, true)">
                    <Trash2 :size="14" :stroke-width="2" />
                  </button>
                </div>
              </div>
              <p v-if="hookStatus.targets.length === 0" class="setting-hint">{{ t('settings.agentHookNoTarget') }}</p>
              <p class="setting-hint hook-declared">
                <span>
                  {{ t('settings.agentHookDeclared') }}:
                  <code v-if="hookStatus.declared" class="selectable">{{ hookStatus.declared }}</code>
                  <template v-else>{{ t('settings.agentHookPending') }}</template>
                </span>
                <button
                  v-if="hookStatus.declared"
                  class="icon-btn"
                  :disabled="hookBusy"
                  :title="t('settings.agentHookForget')"
                  @click="forgetHook"
                >
                  <Trash2 :size="14" :stroke-width="2" />
                </button>
              </p>
            </template>
            <p v-if="hookError" class="setting-hint hook-error">{{ hookError }}</p>
          </SettingItem>

          <!--
            入力待ちの通知（#265）。**hook の下に置く**: 届くのは hook を登録した
            アカウントのぶんだけなので、上の項目がこの設定の前提になっている。
          -->
          <SettingItem label-key="settings.agentNotify" hint-key="settings.agentNotifyHint">
            <SettingToggle v-model="settings.agentNotify" :options="AGENT_NOTIFY_OPTIONS" />
          </SettingItem>

          <!--
            待たせているだけの知らせ（#338）。**上の 3 択に混ぜず独立させた**理由は
            `stores/settings.ts` の宣言の隣が正本。知らせを出さない設定のときは意味を
            持たないので、そのあいだは項目ごと畳む（自動保存の待ち時間と同じ扱い）。
          -->
          <SettingItem
            v-if="settings.agentNotify !== 'off'"
            label-key="settings.agentNotifyIdle"
            hint-key="settings.agentNotifyIdleHint"
          >
            <SettingToggle v-model="settings.agentNotifyIdle" :options="ON_OFF" />
          </SettingItem>

          <!--
            デスクトップ通知（#318）。**上の知らせの「出し方」なので隣に置く**（何を
            知らせるかは上、どう知らせるかがここ）。Windows でしか届かないので、他の
            ホストでは項目ごと出さない（`useSettingsSearch` の doc が許す「存在しない
            項目」の側）。
          -->
          <SettingItem
            v-if="isWindowsHost && !portable"
            label-key="settings.desktopNotify"
            hint-key="settings.desktopNotifyHint"
          >
            <SettingToggle v-model="settings.desktopNotify" :options="ON_OFF" />
          </SettingItem>
        </SettingGroup>
      </SettingSection>

      <!-- Editor -->
      <SettingSection v-bind="SECTIONS.editor">
        <SettingGroup title-key="settings.groupDisplay">
          <SettingItem label-key="settings.editorFont">
            <select class="setting-select" v-model="settings.editorFontName">
              <option v-for="font in settings.availableFonts" :key="font" :value="font">{{ font }}</option>
            </select>
          </SettingItem>

          <SettingItem label-key="settings.editorFontSize">
            <div class="font-size-control">
              <input
                type="range"
                min="8"
                max="32"
                :value="settings.editorFontSize"
                @input="onEditorFontSizeInput"
                class="setting-range"
              />
              <span class="font-size-value">{{ settings.editorFontSize }}px</span>
            </div>
          </SettingItem>

          <SettingItem label-key="settings.editorTheme" :term-keys="['settings.themeAuto']" wide>
            <div class="scheme-grid">
              <button
                class="scheme-card"
                :class="{ active: settings.editorThemeName === AUTO_THEME }"
                @click="settings.editorThemeName = AUTO_THEME"
              >
                <div class="scheme-preview" :style="{ background: autoEditorTheme.background, color: autoEditorTheme.foreground, fontFamily: editorFontFamily }">
                  <span>fn</span>
                  <span :style="{ color: autoEditorTheme.accent }">main</span>
                  <span>()</span>
                </div>
                <span class="scheme-name">{{ t('settings.themeAuto') }}</span>
              </button>
              <button
                v-for="theme in EDITOR_THEMES"
                :key="theme.name"
                class="scheme-card"
                :class="{ active: settings.editorThemeName === theme.name }"
                @click="settings.editorThemeName = theme.name"
              >
                <div class="scheme-preview" :style="{ background: theme.background, color: theme.foreground, fontFamily: editorFontFamily }">
                  <span>fn</span>
                  <span :style="{ color: theme.accent }">main</span>
                  <span>()</span>
                </div>
                <span class="scheme-name">{{ theme.name }}</span>
              </button>
            </div>
          </SettingItem>

          <SettingItem label-key="settings.minimap">
            <SettingToggle v-model="settings.editorMinimap" :options="ON_OFF" />
          </SettingItem>

          <SettingItem label-key="settings.wordWrap" hint-key="settings.wordWrapHint">
            <SettingToggle v-model="settings.editorWordWrap" :options="ON_OFF" />
          </SettingItem>

          <SettingItem label-key="settings.inlineBlame" hint-key="settings.inlineBlameHint">
            <SettingToggle v-model="settings.editorInlineBlame" :options="ON_OFF" />
          </SettingItem>

          <SettingItem label-key="settings.tabSize">
            <select
              class="setting-select setting-select-narrow"
              :value="settings.editorTabSize"
              @change="settings.editorTabSize = parseInt(($event.target as HTMLSelectElement).value)"
            >
              <option :value="2">2</option>
              <option :value="4">4</option>
              <option :value="8">8</option>
            </select>
          </SettingItem>

          <SettingItem label-key="settings.csvPageSize" hint-key="settings.csvPageSizeHint">
            <select
              class="setting-select setting-select-narrow"
              :value="settings.csvPageSize"
              @change="settings.csvPageSize = parseInt(($event.target as HTMLSelectElement).value)"
            >
              <option v-for="n in CSV_PAGE_SIZES" :key="n" :value="n">{{ n.toLocaleString() }}</option>
            </select>
          </SettingItem>

          <!-- 超えたファイルは開けない画面になり、そこから先頭だけを読み取り専用で開ける（#362）。 -->
          <SettingItem label-key="settings.editorMaxFileSize" hint-key="settings.editorMaxFileSizeHint">
            <select
              class="setting-select setting-select-narrow"
              :value="settings.editorMaxFileSizeMb"
              @change="settings.editorMaxFileSizeMb = parseInt(($event.target as HTMLSelectElement).value)"
            >
              <option v-for="mb in EDITOR_MAX_FILE_SIZES_MB" :key="mb" :value="mb">{{ mb }} MB</option>
            </select>
          </SettingItem>

          <!-- 決めるのは「`.sql` を開いたときに何になるか」だけ（#358）。StatusBar の手動選択は
               この設定に縛られず、`standard` のままでも 3 つの方言を選べる。 -->
          <SettingItem label-key="settings.sqlDialect" hint-key="settings.sqlDialectHint">
            <SettingToggle v-model="settings.sqlDialect" :options="SQL_DIALECT_OPTIONS" />
          </SettingItem>
        </SettingGroup>

        <SettingGroup title-key="settings.groupSave">
          <!-- 保存の主体は人のまま。これは Ctrl+S の押し忘れを代行する設定（#262 / #276）。 -->
          <SettingItem label-key="settings.autoSave" hint-key="settings.autoSaveHint">
            <SettingToggle v-model="settings.autoSave" :options="AUTO_SAVE_OPTIONS" />
          </SettingItem>

          <SettingItem v-if="settings.autoSave === 'afterDelay'" label-key="settings.autoSaveDelay">
            <!-- `v-model.number` にしないこと。あれは打鍵のたびに書き込むので、値を消して
                 打ち直すあいだ 0ms（＝1 文字ごとにファイル書き込み）になる。`:min` / `:max`
                 はブラウザの検証にしか効かないので、確定時に自分で丸める。 -->
            <input
              :value="settings.autoSaveDelay"
              type="number"
              :min="AUTO_SAVE_DELAY_MIN"
              :max="AUTO_SAVE_DELAY_MAX"
              step="100"
              class="number-input"
              @change="settings.autoSaveDelay = clampAutoSaveDelay(($event.target as HTMLInputElement).value)"
            />
          </SettingItem>
        </SettingGroup>

        <SettingGroup title-key="settings.groupDiffPreview">
          <SettingItem label-key="settings.diffWordWrap" hint-key="settings.diffWordWrapHint">
            <SettingToggle v-model="settings.diffWordWrap" :options="DIFF_WORD_WRAP_OPTIONS" />
          </SettingItem>

          <SettingItem label-key="settings.gitLogView" hint-key="settings.gitLogViewHint">
            <SettingToggle v-model="settings.gitLogView" :options="GIT_LOG_VIEW_OPTIONS" />
          </SettingItem>

          <SettingItem label-key="settings.previewSmoothScroll">
            <SettingToggle v-model="settings.previewSmoothScroll" :options="ON_OFF" />
          </SettingItem>
        </SettingGroup>
      </SettingSection>

      <!-- ブラウザのタブ（#368）。ドメインごとの JS と CSS の差し込み。 -->
      <SettingSection v-bind="SECTIONS.browser">
        <!-- jirapp から写した Jira の拡張機能（#380）。機能ごとではなく全体で 1 つの切り替え。 -->
        <SettingItem label-key="settings.jiraFeatures" hint-key="settings.jiraFeaturesHint">
          <SettingToggle v-model="settings.browserJiraFeatures" :options="ON_OFF" />
        </SettingItem>

        <SettingItem label-key="settings.siteRules" hint-key="settings.siteRulesHint" wide>
          <SiteRuleList />
        </SettingItem>
      </SettingSection>

      <!-- 外部との通信（#314）。**エディタから切り出してある**: 3 つとも「Pike が外の
           ホストへ出て行く / 出て行かない」の設定で、どこで使う機能かより、そちらの軸で
           探されるため。 -->
      <SettingSection v-bind="SECTIONS.external">
        <!-- 外部通信を伴う唯一の編集機能なので、何が起きるかを hint に書いておく（#241）。 -->
        <SettingItem label-key="settings.fetchLinkTitle" hint-key="settings.fetchLinkTitleHint">
          <SettingToggle v-model="settings.markdownFetchLinkTitle" :options="ON_OFF" />
        </SettingItem>

        <SettingItem label-key="settings.imageHosts" hint-key="settings.imageHostsHint" wide>
          <AllowedHostList :hosts="settings.allowedImageHosts" @forget="settings.forgetImageHost" />
        </SettingItem>

        <SettingItem label-key="settings.urlHosts" hint-key="settings.urlHostsHint" wide>
          <AllowedHostList :hosts="settings.allowedUrlHosts" @forget="settings.forgetUrlHost" />
        </SettingItem>
      </SettingSection>

      <!-- Settings Sync -->
      <SettingSection v-bind="SECTIONS.sync">
        <SettingItem v-if="!portable" label-key="sync.target.label" hint-key="settings.syncHint">
          <SettingToggle
            data-testid="sync-target"
            :model-value="sync.target.kind"
            :options="syncTargetOptions"
            @update:model-value="(kind: SyncTargetKind) => sync.setTarget({ kind })"
          />
        </SettingItem>

        <!-- GitHub Gist（段階 4）。`gh` の場所と、どの Gist を使うか。 -->
        <template v-if="sync.target.kind === 'gist'">
          <SettingItem label-key="sync.ghPlace" hint-key="sync.ghPlaceHint">
            <select class="base-distro" :value="ghPlaceValue" @change="onGhPlaceChange(($event.target as HTMLSelectElement).value)">
              <option value="host">{{ t('sync.ghPlaceHost') }}</option>
              <option v-for="d in distros" :key="d" :value="`wsl:${d}`">WSL: {{ d }}</option>
            </select>
          </SettingItem>
          <SettingItem label-key="sync.gist" hint-key="sync.gistHint" wide>
            <div class="sync-path-row">
              <input
                :value="sync.target.gistId"
                class="agent-cmd-input sync-path-input"
                type="text"
                spellcheck="false"
                :placeholder="t('sync.gistPlaceholder')"
                @change="sync.setTarget({ gistId: ($event.target as HTMLInputElement).value.trim() })"
              />
              <button type="button" class="detect-btn busy-btn" :disabled="gistLocked" @click="createGist">
                <Loader v-if="gistBusy === 'create'" :size="12" :stroke-width="2" class="spin" />
                {{ t('sync.gistCreate') }}
              </button>
              <button
                type="button"
                class="detect-btn busy-btn"
                data-testid="sync-gist-choose"
                :disabled="gistLocked"
                @click="listGists"
              >
                <Loader v-if="gistBusy === 'list'" :size="12" :stroke-width="2" class="spin" />
                {{ t('sync.gistChoose') }}
              </button>
            </div>
            <div v-if="gistChoices" class="setting-list" data-testid="sync-gist-list">
              <p v-if="gistChoices.length === 0" class="setting-hint">{{ t('sync.gistNone') }}</p>
              <div v-for="g in gistChoices" :key="g.id" class="setting-list-row">
                <span class="setting-list-name">{{ g.description || g.id }}（{{ absoluteDate(g.updatedAt) }}）</span>
                <button class="setting-btn" :disabled="gistLocked" @click="chooseGist(g.id)">{{ t('sync.gistUse') }}</button>
              </div>
            </div>
            <p v-if="gistError" class="setting-hint setting-result-err">{{ gistError }}</p>
          </SettingItem>
        </template>

        <SettingItem v-if="sync.target.kind === 'file'" label-key="settings.syncFilePath" wide>
          <div class="sync-path-row">
            <input
              data-testid="sync-file-path"
              :value="sync.target.filePath"
              class="agent-cmd-input sync-path-input"
              type="text"
              spellcheck="false"
              :placeholder="t('settings.syncFilePathPlaceholder')"
              @change="sync.setTarget({ filePath: ($event.target as HTMLInputElement).value.trim() })"
            />
            <button type="button" class="detect-btn" @click="browseSyncFile">
              {{ t('project.browse') }}
            </button>
          </div>
        </SettingItem>

        <SettingItem v-if="sync.target.kind !== 'none'" label-key="sync.status" wide>
          <div class="sync-actions">
            <button
              class="setting-btn"
              :disabled="!sync.hasTarget || gistLocked"
              data-testid="sync-now"
              @click="sync.syncNow()"
            >
              <Loader v-if="sync.syncing" :size="14" :stroke-width="2" class="spin" />
              {{ sync.syncing ? t('sync.syncing') : t('sync.syncNow') }}
            </button>
            <!-- 同期中は結果を出さない（前回の結果が今のものに見える）。表示はボタンが持つ。 -->
            <template v-if="sync.syncing"></template>
            <template v-else-if="sync.status === 'conflicts'">
              <span class="setting-result setting-result-err">{{ t('sync.conflictsCount', { count: sync.conflicts.length }) }}</span>
              <button class="setting-btn" data-testid="sync-open-conflicts" @click="tabStore.addSyncConflictsTab()">
                {{ t('sync.openConflicts') }}
              </button>
            </template>
            <span v-else-if="sync.status === 'error'" class="setting-result setting-result-err">
              {{ t('sync.error', { message: sync.message }) }}
            </span>
            <span v-else-if="sync.lastSyncedAt" class="setting-result setting-result-ok">
              {{ t('sync.lastSynced', { at: absoluteDate(sync.lastSyncedAt) }) }}
              {{ sync.message }}
            </span>
          </div>
        </SettingItem>

        <SettingGroup v-if="sync.target.kind !== 'none'" title-key="sync.categories" hint-key="sync.categoriesHint">
          <SettingItem v-for="c in SYNC_CATEGORIES" :key="c" :label-key="`sync.category.${c}`">
            <SettingToggle
              :model-value="sync.categories.includes(c)"
              :options="ON_OFF"
              @update:model-value="(on: boolean) => setSyncCategory(c, on)"
            />
          </SettingItem>
        </SettingGroup>

        <!-- ポータブル版の base は実行ファイルのフォルダに固定（#451）。変えられないので見せるだけ。 -->
        <SettingItem v-if="portable" label-key="settings.portableBase" hint-key="settings.portableBaseHint" wide>
          <span class="version-value selectable">{{ portableBase() }}</span>
        </SettingItem>
        <SettingItem v-else label-key="settings.projectBase" hint-key="settings.projectBaseHint" wide>
          <!-- base はプラットフォームごとに要る。macOS / Linux のプロジェクトは
               platform='unix' なので、この欄が無いと 1 件も同期対象にならない。
               ホスト側の欄は `hostBase` が 1 つに畳んでいる（Windows か Unix か）。 -->
          <div class="sync-path-row">
            <span class="base-label">{{ hostBase.label }}</span>
            <input
              v-model="settings.projectBase[hostBase.key]"
              class="agent-cmd-input sync-path-input"
              type="text"
              spellcheck="false"
              :placeholder="hostBase.placeholder"
            />
            <button type="button" class="detect-btn" @click="browseProjectBase">
              {{ t('project.browse') }}
            </button>
          </div>
          <!-- WSL の base は Windows ホストにしか無い。 -->
          <div v-if="isWindowsHost" class="sync-path-row">
            <span class="base-label">WSL</span>
            <input
              v-model="settings.projectBase.wsl"
              class="agent-cmd-input sync-path-input"
              type="text"
              spellcheck="false"
              placeholder="/home/me/src"
            />
            <select v-model="settings.projectBase.wslDistro" class="base-distro">
              <option value="">{{ t('settings.projectBaseNoDistro') }}</option>
              <option v-for="d in distros" :key="d" :value="d">{{ d }}</option>
            </select>
          </div>
          <p v-if="sync.hasTarget && projectStore.unsyncableProjects.length > 0" class="setting-hint">
            {{ t('settings.projectBaseOutside', { count: projectStore.unsyncableProjects.length }) }}
          </p>
          <!-- 同じ id の共有エントリが別のプラットフォームのプロジェクトを指している（#463）。 -->
          <template v-if="foreignProjects.length > 0">
            <p class="setting-hint">{{ t('sync.foreignProjects') }}</p>
            <div class="setting-list" data-testid="sync-foreign-list">
              <div v-for="f in foreignProjects" :key="f.id" class="setting-list-row">
                <span class="setting-list-name">{{ f.name }}</span>
                <!-- 寄せる先が複数ある（同じリポジトリのエントリが重複している）ときだけ選ばせる。 -->
                <!-- `v-model` にしない: 選ぶ前は値が無く、欄が空のまま先頭の候補が使われる。 -->
                <select
                  v-if="f.candidates.length > 1"
                  class="setting-select"
                  :value="f.target?.id"
                  @change="rejoinChoice[f.id] = ($event.target as HTMLSelectElement).value"
                >
                  <option v-for="c in f.candidates" :key="c.id" :value="c.id">{{ c.name }}（{{ c.id }}）</option>
                </select>
                <button class="setting-btn" :disabled="sync.syncing" @click="rejoinForeign(f)">
                  {{ t(f.target ? 'sync.rejoin' : 'sync.rejoinNew') }}
                </button>
              </div>
            </div>
          </template>
        </SettingItem>

        <!-- 同期先に依らず使える（同期しないマシンでもバックアップは取れる）。 -->
        <SettingGroup title-key="sync.backup">
          <SettingItem label-key="sync.backupFile" hint-key="sync.backupHint" wide>
            <div class="sync-actions">
              <button class="setting-btn" :disabled="backupBusy !== null" @click="runBackup('export')">
                <Loader v-if="backupBusy === 'export'" :size="14" :stroke-width="2" class="spin" />
                {{ t('sync.export') }}
              </button>
              <button class="setting-btn" :disabled="backupBusy !== null" @click="runBackup('import')">
                <Loader v-if="backupBusy === 'import'" :size="14" :stroke-width="2" class="spin" />
                {{ t('sync.import') }}
              </button>
              <span v-if="backupResult" class="setting-result" :class="backupResult.error ? 'setting-result-err' : 'setting-result-ok'">
                {{ backupResult.text }}
              </span>
            </div>
          </SettingItem>
        </SettingGroup>
      </SettingSection>

      <!-- About / Update -->
      <SettingSection v-bind="SECTIONS.about">
        <SettingItem label-key="settings.version">
          <span class="version-value">{{ updater.appVersion.value }}</span>
          <span v-if="portable" class="setting-hint">{{ t('settings.portableTag') }}</span>
        </SettingItem>
        <!-- ポータブル版は自分を更新しない（#451。更新はインストーラが前提）。 -->
        <SettingItem v-if="updater.supported" label-key="settings.checkUpdate">
          <UpdateControls />
        </SettingItem>
        <SettingItem label-key="settings.logFolder" hint-key="settings.logFolderHint">
          <div class="setting-actions">
            <button class="setting-btn" data-testid="settings-open-log-folder" @click="openLogDir">
              {{ t('settings.openLogFolder') }}
            </button>
            <span v-if="logDirError" class="setting-result setting-result-err">{{ logDirError }}</span>
          </div>
        </SettingItem>
      </SettingSection>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-tab {
  position: absolute;
  inset: 0;
  display: flex;
  overflow: hidden;
  background: var(--bg-primary);
  color: var(--text-primary);
  /* Always show the settings screen itself in the system font, so it stays a
     stable, legible reference no matter which UI font the user picks. */
  font-family: v-bind(SYSTEM_UI_FONT);
}

.settings-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 24px 0 24px 16px;
  width: 120px;
  flex-shrink: 0;
  border-right: 1px solid var(--border);
}

.nav-item {
  display: block;
  padding: 6px 12px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-align: left;
  cursor: pointer;
  transition: color 0.15s, background 0.15s;
}

.nav-item:hover {
  color: var(--text-primary);
  background: var(--bg-tertiary);
}

.nav-item.active {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.settings-scroll {
  flex: 1;
  height: 100%;
  overflow-y: auto;
  padding: 24px 32px;
}

/* 見出しと絞り込みの入力欄（#314）。**sticky にしていない**: 透過・アクリル（#162）の
   ときは下地も透けるので、スクロールする本文が見出しの裏に重なって読めなくなる。 */
.settings-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 24px;
}

.settings-title {
  font-size: 21px;
  font-weight: 600;
  color: var(--text-active);
  margin: 0;
}

/* 見た目は `theme.css` の `.filter-row` / `.filter-icon` / `.filter-input`（プロジェクト
   パネルの絞り込みと共有）。ここで足すのは幅の取り方だけ。 */
.search-box {
  flex: 1;
  max-width: 320px;
}

/* WebView が付ける検索欄の ✕ は自前のボタンと二重になる。 */
.search-box input::-webkit-search-cancel-button {
  display: none;
}

.no-results {
  margin-bottom: 16px;
}

/* 1 項目ぶんの器（`.setting-block`）は `settings/SettingItem.vue` が持つ。
   `.setting-label` / `.setting-hint` は `theme.css`（切り出した部品と共有）。 */

.setting-select {
  padding: 4px 8px;
  background: var(--bg-tertiary);
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-radius: 4px;
  font-size: 13px;
  font-family: inherit;
  min-width: 200px;
}

.setting-select:focus {
  outline: none;
  border-color: var(--accent);
}

.setting-select-narrow {
  min-width: 70px;
}

.number-input {
  padding: 4px 8px;
  background: var(--bg-tertiary);
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-radius: 4px;
  font-size: 13px;
  font-family: inherit;
  width: 120px;
}

.number-input:focus {
  outline: none;
  border-color: var(--accent);
}

.font-size-control {
  display: flex;
  align-items: center;
  gap: 8px;
}

.setting-range {
  width: 140px;
  accent-color: var(--accent);
}

.font-size-value {
  font-size: 13px;
  color: var(--text-secondary);
  min-width: 36px;
  text-align: right;
}

/* 選択肢の並び（`.mode-toggle` / `.mode-btn`）は `settings/SettingToggle.vue` が描く。 */

/* Terminal Preview */
.terminal-preview {
  width: 100%;
  padding: 12px 14px;
  border-radius: 6px;
  border: 1px solid var(--border);
  line-height: 1.4;
  overflow: hidden;
  box-sizing: border-box;
}

.preview-line {
  white-space: pre;
  min-height: 1.4em;
}

.preview-cursor {
  display: inline-block;
  width: 0.6em;
  height: 1.1em;
  vertical-align: text-bottom;
  animation: blink 1s step-end infinite;
}

@keyframes blink {
  50% { opacity: 0; }
}

/* Color Scheme Grid */
.scheme-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 8px;
  width: 100%;
}

.scheme-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  border: 2px solid var(--border);
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
  transition: border-color 0.15s;
}

.scheme-card:hover {
  border-color: var(--text-secondary);
}

.scheme-card.active {
  border-color: var(--accent);
}

.scheme-preview {
  display: flex;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 4px;
  font-family: 'Cascadia Code', 'Fira Code', monospace;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
}

.scheme-name {
  font-size: 12px;
  color: var(--text-secondary);
  text-align: center;
  padding: 2px 0;
}

.scheme-card.active .scheme-name {
  color: var(--accent);
  font-weight: 600;
}

/* About / Update */
.version-value {
  font-size: 14px;
  color: var(--text-secondary);
  font-family: 'Cascadia Code', 'Fira Code', monospace;
}

/* 設定画面の「縦に並ぶ行の一覧」の共通の形（`.setting-list` / `-row` / `-name`）は
   `theme.css` にある。シェル一覧・エージェント一覧・起動コマンド・定型プロンプト・
   非表示のプロジェクトと、切り出した `panels/AllowedHostList.vue` が共有する。
   **`agent-cmd-*` という名前だった**が、5 つのうち 4 つはエージェントのコマンドでは
   ないうえ、#275 でシェル一覧を `panels/ProfileRow.vue` へ出したときに、同じ形を別名
   （`shell-row` / `shell-name`）で使っていた非表示プロジェクトの一覧だけが定義を失って
   崩れた。 */

/* 並べ替えと目のトグルを持つ行（シェル一覧・エージェント一覧）の見た目は
   `panels/ProfileRow.vue` が持つ。 */

.agent-cmd-reorder {
  display: flex;
  flex-direction: column;
}

.agent-cmd-reorder .icon-btn {
  height: 14px;
}

.agent-cmd-input {
  padding: 5px 8px;
  border: 1px solid var(--border);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: 13px;
  border-radius: 3px;
  outline: none;
}

.agent-cmd-input:focus {
  border-color: var(--accent);
}

.agent-cmd-input.label {
  flex: 0 0 130px;
  min-width: 0;
}

.sync-path-row {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}

.sync-path-input {
  flex: 1;
  min-width: 0;
  font-family: 'Cascadia Code', 'Fira Code', monospace;
}

/* Platform label in front of each project-base input (#164). */
.base-label {
  width: 56px;
  flex-shrink: 0;
  align-self: center;
  font-size: 12px;
  color: var(--text-secondary);
}

.base-distro {
  flex-shrink: 0;
  padding: 4px 6px;
  border: 1px solid var(--border);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: 13px;
  border-radius: 3px;
}

.detect-btn {
  padding: 4px 10px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  cursor: pointer;
  border-radius: 3px;
  white-space: nowrap;
  flex-shrink: 0;
}

.busy-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.detect-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.detect-btn:hover:not(:disabled) {
  background: var(--tab-hover-bg);
  color: var(--text-primary);
}

.sync-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 10px;
}

.agent-cmd-input.cmd {
  flex: 1;
  min-width: 0;
  font-family: 'Cascadia Code', 'Fira Code', monospace;
}

/* Prompt rows hold a multi-line textarea — align controls to the top. */
.prompt-row {
  align-items: flex-start;
}

.agent-cmd-input.prompt-text {
  flex: 1;
  min-width: 0;
  resize: vertical;
  font-family: inherit;
  line-height: 1.4;
}

.icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 3px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  border-radius: 3px;
  flex-shrink: 0;
}

.icon-btn:hover:not(:disabled) {
  color: var(--text-active);
  background: var(--tab-hover-bg);
}

.icon-btn:disabled {
  opacity: 0.3;
  cursor: default;
}

.icon-btn.danger:hover:not(:disabled) {
  color: var(--danger);
}

.add-cmd-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  align-self: flex-start;
  padding: 5px 10px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-primary);
  font-size: 13px;
  border-radius: 3px;
  cursor: pointer;
}

.add-cmd-btn:hover {
  background: var(--tab-hover-bg);
  border-color: var(--accent);
}

.add-cmd-btn:disabled {
  opacity: 0.5;
  cursor: default;
  border-color: var(--border);
  background: transparent;
}

/* hook の登録先（#299）。パスは長いので折り返す。 */
.hook-dir {
  word-break: break-all;
  font-family: var(--font-mono, monospace);
}

.hook-badge {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 3px;
  background: var(--accent);
  color: var(--bg-primary);
  font-size: 12px;
}

/* 色と寸法は共有の `.setting-hint`（theme.css）。ここは縮ませない指定だけ。 */
.hook-done {
  flex: 0 0 auto;
}

.hook-declared {
  display: flex;
  align-items: center;
  gap: 6px;
}

.hook-error {
  color: var(--danger);
}
</style>
