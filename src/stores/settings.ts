import { emit, listen } from '@tauri-apps/api/event'
import { acceptHMRUpdate, defineStore } from 'pinia'
import { computed, nextTick, ref, watch } from 'vue'
import { locale, t } from '../i18n'
import { AGENTS, type AgentId, type AgentLauncher, type AgentProfile } from '../lib/agents'
import {
  type CopyOnSelectMode,
  copyOnSelectEnabled,
  LEGACY_COPY_ON_SELECT_ASKED_KEY,
  legacyCopyOnSelectMode,
  sanitizeCopyOnSelectMode,
} from '../lib/copyOnSelect'
import { CSV_PAGE_SIZE_DEFAULT, CSV_PAGE_SIZES } from '../lib/csvPreview'
import { type SqlDialect, setSqlDialect } from '../lib/fileType'
import { buildFontFamily, buildUiFontFamily, extractFontName } from '../lib/fontDetection'
import { type ForgeHost, sanitizeForgeHosts, setForgeHosts } from '../lib/forge'
import { hexToRgba, isWebUrl } from '../lib/format'
import { hostDefaultShell, isWindowsHost } from '../lib/host'
import { sanitizeLabelList } from '../lib/issueLabels'
import { portableBase } from '../lib/portable'
import {
  emptyProjectBase,
  isProjectPlatform,
  type ProjectBase,
  type ProjectPlatform,
  rootKey,
} from '../lib/projectPaths'
import { moveByKey } from '../lib/reorder'
import { SEARCH_RESULT_VIEWS, type SearchResultView } from '../lib/searchResults'
import { SHORTCUT_PRESETS, type ShortcutPreset, setShortcutPreset } from '../lib/shortcuts'
import {
  type StatusDateFormat,
  type StatusTimeFormat,
  sanitizeStatusDateFormat,
  sanitizeStatusTimeFormat,
} from '../lib/statusClock'
import { loadJson, saveJson } from '../lib/storage'
import { fontListAll, fontListMonospace, type SiteRulePayload } from '../lib/tauri'
import { setWebviewTheme, systemDark, windowFocused, windowLabel } from '../lib/window'
import type { DeletedProject } from '../types/project'
import {
  isSidebarPanel,
  isWindowsShell,
  type MenuShell,
  type ShellProfile,
  type ShellType,
  SIDEBAR_PANELS,
  type SidebarPanel,
  type SidebarSide,
  shellFromId,
  shellId,
  shellProfileLabel,
  shellToType,
  WINDOWS_SHELLS,
  type WindowsShellKind,
} from '../types/tab'

export interface TerminalColorScheme {
  name: string
  background: string
  foreground: string
  cursor: string
  selectionBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

export const COLOR_SCHEMES: TerminalColorScheme[] = [
  {
    name: 'Default Dark',
    background: '#1e1e1e',
    foreground: '#cccccc',
    cursor: '#cccccc',
    selectionBackground: '#264f78',
    black: '#000000',
    red: '#cd3131',
    green: '#0dbc79',
    yellow: '#e5e510',
    blue: '#2472c8',
    magenta: '#bc3fbc',
    cyan: '#11a8cd',
    white: '#e5e5e5',
    brightBlack: '#666666',
    brightRed: '#f14c4c',
    brightGreen: '#23d18b',
    brightYellow: '#f5f543',
    brightBlue: '#3b8eea',
    brightMagenta: '#d670d6',
    brightCyan: '#29b8db',
    brightWhite: '#e5e5e5',
  },
  {
    name: 'Solarized Dark',
    background: '#002b36',
    foreground: '#839496',
    cursor: '#839496',
    selectionBackground: '#073642',
    black: '#073642',
    red: '#dc322f',
    green: '#859900',
    yellow: '#b58900',
    blue: '#268bd2',
    magenta: '#d33682',
    cyan: '#2aa198',
    white: '#eee8d5',
    brightBlack: '#586e75',
    brightRed: '#cb4b16',
    brightGreen: '#586e75',
    brightYellow: '#657b83',
    brightBlue: '#839496',
    brightMagenta: '#6c71c4',
    brightCyan: '#93a1a1',
    brightWhite: '#fdf6e3',
  },
  {
    name: 'Solarized Light',
    background: '#fdf6e3',
    foreground: '#657b83',
    cursor: '#657b83',
    selectionBackground: '#eee8d5',
    black: '#073642',
    red: '#dc322f',
    green: '#859900',
    yellow: '#b58900',
    blue: '#268bd2',
    magenta: '#d33682',
    cyan: '#2aa198',
    white: '#eee8d5',
    brightBlack: '#586e75',
    brightRed: '#cb4b16',
    brightGreen: '#586e75',
    brightYellow: '#657b83',
    brightBlue: '#839496',
    brightMagenta: '#6c71c4',
    brightCyan: '#93a1a1',
    brightWhite: '#fdf6e3',
  },
  {
    name: 'Monokai',
    background: '#272822',
    foreground: '#f8f8f2',
    cursor: '#f8f8f2',
    selectionBackground: '#49483e',
    black: '#272822',
    red: '#f92672',
    green: '#a6e22e',
    yellow: '#f4bf75',
    blue: '#66d9ef',
    magenta: '#ae81ff',
    cyan: '#a1efe4',
    white: '#f8f8f2',
    brightBlack: '#75715e',
    brightRed: '#f92672',
    brightGreen: '#a6e22e',
    brightYellow: '#f4bf75',
    brightBlue: '#66d9ef',
    brightMagenta: '#ae81ff',
    brightCyan: '#a1efe4',
    brightWhite: '#f9f8f5',
  },
  {
    name: 'Dracula',
    background: '#282a36',
    foreground: '#f8f8f2',
    cursor: '#f8f8f2',
    selectionBackground: '#44475a',
    black: '#21222c',
    red: '#ff5555',
    green: '#50fa7b',
    yellow: '#f1fa8c',
    blue: '#bd93f9',
    magenta: '#ff79c6',
    cyan: '#8be9fd',
    white: '#f8f8f2',
    brightBlack: '#6272a4',
    brightRed: '#ff6e6e',
    brightGreen: '#69ff94',
    brightYellow: '#ffffa5',
    brightBlue: '#d6acff',
    brightMagenta: '#ff92df',
    brightCyan: '#a4ffff',
    brightWhite: '#ffffff',
  },
  {
    name: 'Nord',
    background: '#2e3440',
    foreground: '#d8dee9',
    cursor: '#d8dee9',
    selectionBackground: '#434c5e',
    black: '#3b4252',
    red: '#bf616a',
    green: '#a3be8c',
    yellow: '#ebcb8b',
    blue: '#81a1c1',
    magenta: '#b48ead',
    cyan: '#88c0d0',
    white: '#e5e9f0',
    brightBlack: '#4c566a',
    brightRed: '#bf616a',
    brightGreen: '#a3be8c',
    brightYellow: '#ebcb8b',
    brightBlue: '#81a1c1',
    brightMagenta: '#b48ead',
    brightCyan: '#8fbcbb',
    brightWhite: '#eceff4',
  },
]

/** エディタテーマ / ターミナルカラースキームで「app のダーク/ライトに追従」を表すセンチネル値。 */
export const AUTO_THEME = 'Auto'
// Auto 選択時の light/dark 既定マッピング（issue #149）。
const AUTO_EDITOR_DARK = 'One Dark'
const AUTO_EDITOR_LIGHT = 'Default Light'
const AUTO_SCHEME_DARK = 'Default Dark'
const AUTO_SCHEME_LIGHT = 'Solarized Light'

const STORAGE_KEY = 'pike:settings'
// The global-mode default shell references this machine's WSL distros, so it
// is machine-local: stored under its own key, excluded from the synced payload
// and the cross-window broadcast. (The sync destination is machine-local too,
// but its owner is `stores/sync.ts`.)
const GLOBAL_SHELL_KEY = 'pike:global-shell'
// Shell profile list (#129: dropdown order / visibility) also references this
// machine's WSL distros — same machine-local treatment as GLOBAL_SHELL_KEY.
const SHELL_PROFILES_KEY = 'pike:shell-profiles'
// Project base directories (#164) point at this machine's checkout layout, and
// the deleted list records what this machine deleted (passed on by the sync as
// deletions) — both machine-local, like the keys above. The key keeps its #164
// name ("hidden") so records written by older versions still load.
const PROJECT_BASE_KEY = 'pike:project-base'
const DELETED_PROJECTS_KEY = 'pike:project-hidden'
// Directories the user chose to open without registering (#230). Real paths on
// this machine, so machine-local like the keys above.
const TRANSIENT_ROOTS_KEY = 'pike:transient-roots'
// Cross-window settings sync: broadcast changes so every open Pike window stays
// in sync (new windows already read the shared localStorage at startup).
const SETTINGS_CHANGED_EVENT = 'pike://settings-changed'
// Shell profiles ride a separate broadcast: they live outside `pike:settings`
// (machine-local, never synced) but still have to agree between the windows of
// one machine, because any window can publish them to the OS menus (#240).
const SHELL_PROFILES_CHANGED_EVENT = 'pike://shell-profiles-changed'
// ステータスバーの右端の日付・時刻・電源（#467）。**マシンローカル**（同期ファイルにも
// `pike:settings` にも入れない）: 要るかはその端末の使い方（タスクバーを隠しているか、
// 画面の広さ、バッテリーで動く機械か）で決まり、表記も端末の地域の設定に合わせたい。
// シェル一覧と同じく、同じマシンのウィンドウ同士では揃えるので、知らせだけは別に流す。
// 鍵の名前が時計なのは、電源が後から加わったため。
const STATUS_CLOCK_KEY = 'pike:status-clock'
const STATUS_CLOCK_CHANGED_EVENT = 'pike://status-clock-changed'

interface StatusInfoSettings {
  date: StatusDateFormat
  time: StatusTimeFormat
  power: boolean
}

// worktree を作る場所（#478）。**マシンローカル**（同期ファイルにも `pike:settings` にも
// 入れない）: 固定の場所はそのマシンのディスクの並びで決まる。値の読み方（相対・絶対・`~`・
// `${repoName}`）は `lib/worktreeCreate.ts`。時計と同じく、同じマシンのウィンドウ同士は揃える。
const WORKTREE_LOCATION_KEY = 'pike:worktree-location'
const WORKTREE_LOCATION_CHANGED_EVENT = 'pike://worktree-location-changed'

/**
 * worktree の置き場所。**Windows と WSL で欄を分ける**（利用者の判断）: パスの書き方が違い、
 * WSL の worktree を `/mnt/c` 越しに Windows のディスクへ置くと遅い。`host` はホストのシェル
 * （Windows のシェル、macOS ではローカルのシェル）、`wsl` は WSL のプロジェクトが使う。
 * 空なら既定（`DEFAULT_WORKTREE_LOCATION`）。
 */
export interface WorktreeLocation {
  host: string
  wsl: string
}

function sanitizeWorktreeLocation(v: unknown): WorktreeLocation {
  const raw = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const str = (x: unknown) => (typeof x === 'string' ? x : '')
  return { host: str(raw.host), wsl: str(raw.wsl) }
}

/** 日付と時刻の値の意味と、`off` を値に持たせる理由は `lib/statusClock.ts`。既定はどれも出さない。 */
function sanitizeStatusInfo(v: unknown): StatusInfoSettings {
  const raw = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  return {
    date: sanitizeStatusDateFormat(raw.date),
    time: sanitizeStatusTimeFormat(raw.time),
    power: raw.power === true,
  }
}
const BROADCAST_DEBOUNCE_MS = 150
// Base UI font size that maps to 100% (zoom = 1). The whole UI chrome is scaled
// proportionally via CSS `zoom`, so changing the size never breaks the layout.
export const UI_FONT_BASE = 13
export const UI_FONT_SIZE_MIN = 9
export const UI_FONT_SIZE_MAX = 20

/**
 * xterm が右に確保する溝の幅（#383 / #396）。**スクロールバーの太さでもある**:
 * FitAddon は列数を決めるとき親の幅からこれを引き、xterm 6 のスクロールバー
 * （vscode の `ScrollableElement`）も同じ値で幅を決める。
 *
 * 既定は 14px で、アプリの他のスクロールバー（`theme.css` の `--scrollbar-size`）は
 * 6px なので、**ターミナルだけ倍以上太く見えていた**。ここを渡して 6px に揃える。
 *
 * **代償が 2 つある。** 検索中はこの帯に一致の印（`matchOverviewRuler`）が並ぶこと
 * （VSCode と同じ見え方）と、**幅を渡すと xterm が `OverviewRulerRenderer` を作る**こと。
 * 既定では幅が falsy なので作られず、渡すと描画のたびに rAF で細い canvas を塗り直す
 * 仕事が 1 つ増える。xterm に他の knob は無いので、避ける手は 14px のままにすることだけ。
 *
 * **`theme.css` の `--term-gutter` と同じ値にすること**（CSS からこの定数は読めない）。
 * あちらは `--scrollbar-size` を読み、左に同じだけ余白を置いて本文を左右で釣り合わせる。
 */
export const TERM_SCROLLBAR_WIDTH = 6

/**
 * Window background transparency mode (issue #162). `none` = fully opaque
 * (current look). `transparent` = plain translucency (no blur) so the desktop
 * shows through crisply at the chosen opacity. `acrylic` applies the Windows 11
 * frosted-glass (blur) effect via window-vibrancy. Windows-only; a no-op
 * elsewhere.
 */
export type WindowBackdrop = 'none' | 'transparent' | 'acrylic'

const WINDOW_BACKDROPS: WindowBackdrop[] = ['none', 'transparent', 'acrylic']

/**
 * Coerce a persisted/synced backdrop value to a valid mode (defaults to none).
 *
 * **Windows 以外では常に `none`。** macOS ではウィンドウを `transparent` で生成できず
 * （`macos-private-api` feature が要るのでビルダーにメソッドが生えない、`lib.rs`）、
 * 不透明なウィンドウのままになる。それでもこの値が生きていると、`App.vue` が
 * `--surface-alpha < 1` を書き、`window_set_backdrop` が背景色に alpha 0 を渡すので、
 * 全サーフェスが「透けない下地」の上に半透明で描かれて UI が黒く潰れる。
 *
 * ここで潰すのは、この設定が同期・クロスウィンドウ broadcast の対象で、**Windows 機で
 * アクリルにした値が macOS 側へ流れてくる**ため。UI 側（SettingsTab）も同じ条件で
 * 行ごと隠すが、そちらだけだと入ってきた値を防げない。
 */
function sanitizeBackdrop(v: unknown): WindowBackdrop {
  if (!isWindowsHost) return 'none'
  return WINDOW_BACKDROPS.includes(v as WindowBackdrop) ? (v as WindowBackdrop) : 'none'
}

/**
 * キーボードショートカットのプリセット（#261）。一覧と既定は `lib/shortcuts.ts` が持ち、
 * ここは保存と検証だけ。**同期の対象**（好みはマシンに依存しない）。
 */
function sanitizeShortcutPreset(v: unknown): ShortcutPreset {
  return SHORTCUT_PRESETS.includes(v as ShortcutPreset) ? (v as ShortcutPreset) : 'vscode'
}

/**
 * `.sql` を自動判定したときの SQL の方言（#358）。**既定は `standard`** で、従来の
 * `standardSQL` のまま。
 *
 * **手動選択（StatusBar のファイルタイプ）はこの設定に縛られない。** あちらは
 * `languageByKey` を直に引くので、`standard` のままでも MySQL / PostgreSQL / SQLite を
 * 選べる。この設定が決めるのは「`.sql` を開いたときに何になるか」だけ。
 *
 * **同期の対象**（どのマシンでも同じ判断でよい）。
 */
const SQL_DIALECTS: SqlDialect[] = ['standard', 'mysql', 'pgsql', 'sqlite']
function sanitizeSqlDialect(v: unknown): SqlDialect {
  return SQL_DIALECTS.includes(v as SqlDialect) ? (v as SqlDialect) : 'standard'
}

/** 数の選択肢のどれかならそのまま、違えば既定値（表示件数・ファイルの大きさの上限が共有する）。 */
function sanitizeChoice(choices: readonly number[], v: unknown, fallback: number): number {
  return typeof v === 'number' && choices.includes(v) ? v : fallback
}

/**
 * エディタで丸ごと開けるサイズの上限（MB、#362）。超えたファイルは開けない画面になり、そこから
 * 先頭だけを読み取り専用で開ける（部分読み込み）。**選択肢に絞るのは、Rust 側にも上限がある
 * ため**（`fs/mod.rs` の `MAX_SIZE_CEILING`）。50MB を超えると全文を文字列で IPC に渡すことに
 * なり、プレビューの変換も重くなる。
 *
 * **同期の対象**（マシンの性能に依らない好み）。
 */
export const EDITOR_MAX_FILE_SIZES_MB = [2, 5, 10, 20, 50] as const
const EDITOR_MAX_FILE_SIZE_DEFAULT = 10

/**
 * エディタの自動保存（#262）。**既定は `off`**: 保存の主体は `Ctrl+S` を押す人のままで、
 * これはその押し忘れを代行する設定という位置づけ（#276 で決めた原則）。
 *
 * - `onFocusChange` … エディタからフォーカスが外れたとき。ターミナルへ移った瞬間に
 *   書かれるので、エージェントに聞く直前には必ず最新がディスクにある
 * - `afterDelay` … 打鍵が止まって `autoSaveDelay` ミリ秒後
 *
 * 止める条件（無題タブ・読み取り専用・外部変更の警告中・コンフリクトのマーカーあり）は
 * `EditorTab.vue` の `maybeAutoSave` が持つ。**`save()` の中には書かない**（あちらは人が
 * 押したときの経路で、ここで挙げる理由のどれにも従わない）。
 */
export const AUTO_SAVES = ['off', 'onFocusChange', 'afterDelay'] as const
export type AutoSave = (typeof AUTO_SAVES)[number]

function sanitizeAutoSave(v: unknown): AutoSave {
  return AUTO_SAVES.includes(v as AutoSave) ? (v as AutoSave) : 'off'
}

/** `afterDelay` の待ち時間（ミリ秒）。VS Code の既定と同じ 1 秒。 */
export const AUTO_SAVE_DELAY_MIN = 200
export const AUTO_SAVE_DELAY_MAX = 30_000
export const AUTO_SAVE_DELAY_DEFAULT = 1000

/**
 * diff タブの折り返しの既定（#272）。`auto` は「収まらない量が大きいときだけ折り返して
 * 開く」。横スクロールは 6px のスクロールバーが下端に出るだけで気付きにくいので、既定を
 * これにしてある。どちらに倒すかはタブごとのボタンでいつでも変えられる。
 */
export const DIFF_WORD_WRAPS = ['auto', 'on', 'off'] as const
export type DiffWordWrap = (typeof DIFF_WORD_WRAPS)[number]

/**
 * Git パネルの履歴を開いたときの表示（#692）。`remember` は利用者が最後に切り替えた
 * 表示を引き継ぐ（**既定**。SourceTree と同じく、選んだ表示がそのまま残る）。
 * 最後の表示はマシンローカルに覚える（`GitPanel.vue` の `LAST_LOG_VIEW_KEY`）。
 */
export const GIT_LOG_VIEWS = ['list', 'graph', 'remember'] as const
export type GitLogView = (typeof GIT_LOG_VIEWS)[number]

function sanitizeGitLogView(v: unknown): GitLogView {
  return GIT_LOG_VIEWS.includes(v as GitLogView) ? (v as GitLogView) : 'remember'
}

/**
 * テーマのモード（#310）。`system` は OS の設定に追従する。
 *
 * **カラースキームとエディタテーマの「Auto」とは別のもの。** あちらは*このモードの解決結果*に
 * 追従するという意味なので、同じ語を使わず `system` にしてある。
 */
export const THEME_MODES = ['dark', 'light', 'system'] as const
export type ThemeMode = (typeof THEME_MODES)[number]

function sanitizeThemeMode(v: unknown): ThemeMode {
  return THEME_MODES.includes(v as ThemeMode) ? (v as ThemeMode) : 'system'
}

/**
 * `themeMode` を知らない版が書いたデータに、それを補う（#310 の後方互換）。
 *
 * **マージ前の生の値に対して呼ぶのが要点。** `{ ...defaults(), ...saved }` のあとでは
 * 「保存されていた」のか「既定が入った」のか区別が付かず、**既存ユーザー全員が新しい既定
 * （system）へ移ってしまう**。`snapshot()` は全フィールドを書くので、保存済みのデータには
 * 必ず `darkMode` がある＝その有無で新旧を見分けられる。
 *
 * 同期ファイルから来る値（古い版のマシンが書いたもの）も同じ経路を通す。
 */
function withThemeMode(raw: Partial<PersistedSettings>): Partial<PersistedSettings> {
  if (raw.themeMode !== undefined || raw.darkMode === undefined) return raw
  return { ...raw, themeMode: raw.darkMode ? 'dark' : 'light' }
}

/**
 * 真偽値の `terminalCopyOnSelect` しか知らない版が書いた手元のデータに、3 値の鍵を補う
 * （#408）。`withThemeMode` と同じく**マージ前の生の値に当てる**。手元のデータなので、
 * このマシンで聞いたかの記録で `true` を読み分けられる（`legacyCopyOnSelectMode`）。
 * 同期ファイルから来た値は `lib/syncFormat.ts` が先に補うので、ここには来ない。
 */
function withCopyOnSelectMode(raw: Partial<PersistedSettings>): Partial<PersistedSettings> {
  if (raw.terminalCopyOnSelectMode !== undefined || raw.terminalCopyOnSelect === undefined) return raw
  const asked = loadJson<boolean>(LEGACY_COPY_ON_SELECT_ASKED_KEY, false)
  return { ...raw, terminalCopyOnSelectMode: legacyCopyOnSelectMode(raw.terminalCopyOnSelect, asked) }
}

function sanitizeDiffWordWrap(v: unknown): DiffWordWrap {
  // 真偽値だったころの値が localStorage / 同期ファイルに残っていることがある。
  if (typeof v === 'boolean') return v ? 'on' : 'off'
  return DIFF_WORD_WRAPS.includes(v as DiffWordWrap) ? (v as DiffWordWrap) : 'auto'
}

/**
 * 未登録のディレクトリを開いたときの扱い（#286）。既定は `ask`（従来の挙動）。
 * **好みなので同期の対象**にする（パスの話ではないのでマシンに依存しない）。
 */
export const REGISTER_DIRECTORY_MODES = ['auto', 'ask', 'never'] as const
export type RegisterDirectoryMode = (typeof REGISTER_DIRECTORY_MODES)[number]

function sanitizeRegisterDirectory(v: unknown): RegisterDirectoryMode {
  return REGISTER_DIRECTORY_MODES.includes(v as RegisterDirectoryMode) ? (v as RegisterDirectoryMode) : 'ask'
}

/**
 * ファイルを開くときのエディタのタブ（#746）。`new` は新しいタブ（従来の挙動、既定）、
 * `reuse` は最後に選んだエディタのタブで開き直す（判定は `stores/tabs.ts` の
 * `reusableEditorTab`）。**好みなので同期の対象**。
 */
export const EDITOR_OPEN_IN_MODES = ['new', 'reuse'] as const
export type EditorOpenIn = (typeof EDITOR_OPEN_IN_MODES)[number]

function sanitizeEditorOpenIn(v: unknown): EditorOpenIn {
  return EDITOR_OPEN_IN_MODES.includes(v as EditorOpenIn) ? (v as EditorOpenIn) : 'new'
}

/**
 * タブバーの「+」を押したときに開くもの（#375 / #396）。**既定は `menu`**（何を開くかの
 * 一覧を出す）で、そのときは ▾ を出さない。残りの 4 つを選ぶとその種別を直接開き、
 * 一覧は ▾ に戻る。**好みなので同期の対象**。`agent` は起動行の先頭で、使えるエージェントが
 * 無ければターミナルに落ちる。`Ctrl+T`（新規ターミナル）はこの設定に従わない
 * （キーの名前が「ターミナル」なので）。
 *
 * **これは #375 の `tabAddAction` を置き換えた新しい鍵。** あちらに 5 つ目の値を足して
 * 既定を差し替える形だと、v0.55.0 で `terminal` が保存済みの人に新しい既定が届かず
 * （`snapshot()` は全フィールドを書く）、届かせるには「利用者が自分で選んだ `terminal`」を
 * 書き換える移行が要る。見分ける手段が無いので、鍵ごと変えて `undefined` から既定へ
 * 落ちるようにした。代償は、`editor` などへ変えていた人が 1 度選び直すこと。
 */
export const TAB_ADD_ACTIONS = ['menu', 'terminal', 'editor', 'browser', 'agent'] as const
export type TabAddAction = (typeof TAB_ADD_ACTIONS)[number]

function sanitizeTabAddAction(v: unknown): TabAddAction {
  return TAB_ADD_ACTIONS.includes(v as TabAddAction) ? (v as TabAddAction) : 'menu'
}

/**
 * ターミナルの出力のファイルパスをどう扱うか（#343）。既定は `confirm`（押したら一度聞く）。
 *
 * **真偽値 2 つ（リンクにするか / 確認するか）に割らない。** 意味のある状態は 3 つしか
 * 無いのに、割ると「リンクにしないが確認はする」という無意味な組み合わせが表現できてしまい、
 * 設定画面にも「いま効かない項目」を畳む条件が要る。`registerDirectory` と同じ形。
 */
export const TERMINAL_PATH_LINK_MODES = ['confirm', 'open', 'off'] as const
export type TerminalPathLinkMode = (typeof TERMINAL_PATH_LINK_MODES)[number]

function sanitizeTerminalPathLinks(v: unknown): TerminalPathLinkMode {
  return TERMINAL_PATH_LINK_MODES.includes(v as TerminalPathLinkMode) ? (v as TerminalPathLinkMode) : 'confirm'
}

/**
 * 検索パネルの結果の並べ方（#440）。値の意味は `lib/searchResults.ts` の
 * `SEARCH_RESULT_VIEWS`。**「結果をタブで開く」の書式もこれに従う**（`stores/search.ts` の
 * `extractToTab`）。
 *
 * 切り替えはパネルの件数の行のボタンで、設定画面には行を持たない（見ている一覧の形を
 * その場で変える操作なので）。好みはマシンに依らないので同期の対象。
 */
function sanitizeSearchResultView(v: unknown): SearchResultView {
  return SEARCH_RESULT_VIEWS.includes(v as SearchResultView) ? (v as SearchResultView) : 'grouped'
}

/**
 * エージェントの通知をどこまで出すか（#265）。既定は `waiting`（入力待ちのときだけ）。
 *
 * **`all` は「ターンの完了でも鳴らす」。** どちらの契機も mod からは同じように届くので、
 * 分けているのは鳴らすかどうかだけ（`off` でも mod は送る）。
 *
 * **同期の対象**（好みなのでマシンに依存しない）。
 */
export const AGENT_NOTIFY_MODES = ['off', 'waiting', 'all'] as const
export type AgentNotifyMode = (typeof AGENT_NOTIFY_MODES)[number]

function sanitizeAgentNotify(v: unknown): AgentNotifyMode {
  return AGENT_NOTIFY_MODES.includes(v as AgentNotifyMode) ? (v as AgentNotifyMode) : 'waiting'
}

// Window opacity slider bounds (surface alpha when a backdrop is active).
export const WINDOW_OPACITY_MIN = 0.1
export const WINDOW_OPACITY_MAX = 1

/**
 * 非アクティブでアクリルが外れたときに、不透明側へ寄せる割合（#277）。
 *
 * アクリルはデスクトップをぼかして薄めるので、素の透過に落ちると**同じ不透明度でも
 * ずっと透けて見える**（背後の絵がそのまま出るため）。残りの不透明度のこの割合だけ
 * 埋めて見え方を近づける。0.4 は目視調整値で、例えば 40% は 64% になる。
 */
const ACRYLIC_FALLBACK_LIFT = 0.4

/** A one-click command the terminal can inject (e.g. `claude --continue`). */
export interface AgentCommand {
  label: string
  command: string
}

/** A reusable instruction snippet injected (as text, not submitted) into the terminal. */
export interface AgentPrompt {
  label: string
  text: string
}

/**
 * 保存・同期する設定の形。`export` は型のため（`lib/syncFormat.ts` がキーの表をこの型で縛る。
 * 型だけの import なので、あちらがストアを読むことにはならない）。
 */
export interface PersistedSettings {
  fontFamily: string
  fontSize: number
  editorFontName: string
  editorFontSize: number
  uiFontFamily: string
  uiFontSize: number
  colorSchemeName: string
  /** 選ばれたモード（#310）。**解決結果は `darkMode`** で、保存も同期もこちらを配る。 */
  themeMode: ThemeMode
  /**
   * `themeMode` を解決した結果。**書き出しにだけ残してある後方互換のフィールド**で、
   * 読むのは `themeMode` を知らない版が書いたデータからの移行のときだけ（`withThemeMode`）。
   * 同期ファイルは古い版の Pike も読むので、当面は両方を書く。
   */
  darkMode: boolean
  editorThemeName: string
  editorMinimap: boolean
  editorWordWrap: boolean
  /** カーソル行の末尾に blame を出す（#510）。既定。タブごとに右クリックで上書きできる。 */
  editorInlineBlame: boolean
  /** diff タブの折り返しの既定値。エディタとは別に決められる（#272）。 */
  diffWordWrap: DiffWordWrap
  /** Git パネルの履歴を開いたときの表示（#692。宣言の隣が正本）。 */
  gitLogView: GitLogView
  /** キーボードショートカットのプリセット（#261）。 */
  shortcutPreset: ShortcutPreset
  /** `.sql` を自動判定したときの SQL の方言（#358）。 */
  sqlDialect: SqlDialect
  /** エディタで丸ごと開けるサイズの上限（MB、#362）。`EDITOR_MAX_FILE_SIZES_MB` のどれか。 */
  editorMaxFileSizeMb: number
  /** CSV プレビューの 1 ページの表示件数。`CSV_PAGE_SIZES` のどれか。 */
  csvPageSize: number
  /** 未登録のディレクトリを開いたときにプロジェクト登録するか（#286）。 */
  registerDirectory: RegisterDirectoryMode
  /** ファイルを開くときのエディタのタブ（#746。宣言の隣が正本）。 */
  editorOpenIn: EditorOpenIn
  /** タブバーの「+」を押したときに開くもの（#396。宣言の隣が正本）。 */
  tabAddOpens: TabAddAction
  /** エディタの自動保存の契機（#262）。 */
  autoSave: AutoSave
  /** `autoSave: 'afterDelay'` の待ち時間（ミリ秒）。 */
  autoSaveDelay: number
  editorTabSize: number
  previewSmoothScroll: boolean
  /** ターミナルで選択したときにクリップボードへコピーするか（#408。宣言の隣が正本）。 */
  terminalCopyOnSelectMode: CopyOnSelectMode
  /**
   * 真偽値だったころの鍵（#342）。**もう読み手は移行だけ**（`withCopyOnSelectMode`）で、
   * `snapshot()` は `terminalCopyOnSelectMode` から導いた値を書く。書き続けるのは同期ファイルを
   * 読む古い版のため（`darkMode` と同じ手）。同じ鍵を 3 値に変えると、古い版が `'off'` を
   * 真と読んでコピーする。
   */
  terminalCopyOnSelect: boolean
  terminalRightClickPaste: boolean
  /**
   * ターミナルに重ねて出す 3 つのボタンを出すか（#341）。
   *
   * **1 本のフラグに畳まない。** 3 つは「エージェントを起動する」「文を差し込む」
   * 「説明を読む」という別々の用があり、起動ボタンだけ邪魔（自分でコマンドを打つ）とか、
   * ヘルプだけもう要らない（読んだ）といった切り方が実際にある。
   *
   * ヘルプが上の 2 つに連動する理由は `TerminalTab.vue` の `showHelp` の隣が正本
   * （規則を持っているのはあの述語なので、写しをここに置かない）。
   */
  terminalAgentButton: boolean
  terminalPromptButton: boolean
  terminalHelpButton: boolean
  /**
   * ターミナルの出力のファイルパスの扱い（#343。値の意味は `TERMINAL_PATH_LINK_MODES`）。
   * 確認のチェックボックスと設定画面のどちらからでも切り替えられる。
   *
   * **URL と別の設定にしてある。** パスの側は「拡張子らしきものを持つ語」を拾うので、
   * ログの中の `foo.bar` のような無関係な語が下線を引かれることがあるが、URL の側
   * （`WebLinksAddon`）にその問題は無い。
   *
   * **確認の軸も対称ではない。** URL の確認（`openUrlWithConfirm`）は外部ブラウザへ渡す
   * ことへの同意で、承認はホスト単位。こちらが防ぐのは「押すつもりが無かったものが開く」
   * ことなので、鍵にする単位が無く全体の切り替えで足りる。
   */
  terminalPathLinks: TerminalPathLinkMode
  terminalUrlLinks: boolean
  /**
   * BEL（`\a`）で OS のシステム音を鳴らすか（#481）。
   *
   * **既定は true**（Windows Terminal など一般の端末と同じ。VS Code は既定で鳴らさない）。
   * エージェントが終わったときや入力待ちに BEL を出すと、そのたびに鳴る。切りたい人のための設定。
   * 裏のタブのアクティビティのドット（`markTabActivity`）はこの設定と関係なく付ける。
   */
  terminalBell: boolean
  /**
   * Pike のターミナルで動く Claude Code に、同梱の mod を読み込ませるか（#437）。
   *
   * **既定は true。** mod は `settings.json` を書き換えずにアカウントの申告・入力待ちの
   * 知らせ・レート制限を受け取る唯一の道（#718）。**切れるようにしてある**のは、
   * mod が利用者の権限で claude のプロセスの中で動くため（何をするかはマニュアルに書く）。
   *
   * **効くのは次に開くターミナルから。** 読み込ませる手段が PTY の環境変数なので、
   * 開いているターミナルの claude には届かない（`pty_spawn` の `agent_mod`）。
   */
  agentMod: boolean
  /** 検索結果の並べ方（#440）。`SEARCH_RESULT_VIEWS` の doc。 */
  searchResultView: SearchResultView
  /**
   * Markdown に URL を貼ったとき、そのページを取得してタイトル入りのリンクにするか（#241）。
   *
   * **既定は false。** これは Pike が作者の代わりに任意のホストへ通信する唯一の機能なので、
   * 黙って有効にはしない。最初に URL を貼ったときだけ有効化を提案し、答えを
   * `pike:link-title-asked`（マシンローカル）に覚えて二度と聞かない。
   */
  markdownFetchLinkTitle: boolean
  language: string
  closeToTray: boolean
  windowBackdrop: WindowBackdrop
  windowOpacity: number
  /** 起動行の並びと表示（#275）。**使える先頭が既定。** */
  agentLaunchers: AgentLauncher[]
  /** エージェントの入力待ち / 完了を知らせるか（#265。タスクバーの点滅と画面内の印）。 */
  agentNotify: AgentNotifyMode
  /**
   * 「待たせているだけ」の知らせも出すか（#338。Claude Code の `idle_prompt`＝60 秒
   * なにも入力していない）。
   *
   * **既定は false。** 長く走るサブエージェントの終わりを待っているあいだにも出るので、
   * 大半は鳴っても答えることが無い。**`agentNotify` の選択肢に混ぜないのは軸が違うから**:
   * あちらは「入力待ちまで／完了まで」という段階で、こちらはその入力待ちの中の種別。
   * 混ぜると 4 択が「待ち」「待ち＋アイドル」「完了」「完了＋アイドル」に割れる。
   *
   * **印（タブの緑のドット）はこの設定に関わらず立つ。** 印が言うのは「待っている」ことで、
   * 実際に待ってはいる。切りたいのは知らせのほう。
   */
  agentNotifyIdle: boolean
  /**
   * その知らせをデスクトップ通知でも出すか（#318、Windows のみ）。
   *
   * **`agentNotify` とは別の軸。** あちらが「何を知らせるか」、こちらが「どう知らせるか」。
   * 通知は好みが割れる（集中を切らす）ので切れる必要があるが、点滅と排他にはしない:
   * トーストを見逃してもタスクバーには残っていてほしい。
   */
  desktopNotify: boolean
  /**
   * セッションの一覧（#748）で、1 日のあいだ状態が変わっていないセッションを薄く出し、アイドルの印を雪の結晶に
   * 替えるか（`lib/liveSessions.ts` の `isStaleLiveSession`）。閉じ忘れたセッションを見つけやすくする。
   * **同期の対象**（好み）。既定はオン。
   */
  liveSessionsDimStale: boolean
  /**
   * Docker パネルの compose 操作（up / down）の前に確認するか（#419）。確認ダイアログの
   * 「今後は確認しない」がここを切る。**同期の対象**（好み）。既定はオン。
   */
  dockerComposeConfirm: boolean
  /**
   * issue パネルで隠すラベル（#531）。どれか 1 つでも付いた issue は、パネルの切り替えを
   * 「表示」にするまで一覧に出さない。空ならパネルに切り替えのボタンも出さない。
   * **同期の対象**（好み）。既定は `on-hold`。検証と判定は `lib/issueLabels.ts`。
   */
  issueHiddenLabels: string[]
  /**
   * 自前ホストの対応付け（#541）。remote のホスト → サービスの種類（と web の URL・表示名）。
   * **同期の対象**（どのホストが何のサービスかはマシンに依存しない）。検証は `lib/forge.ts` の
   * `sanitizeForgeHosts`、使うのは同じファイルの `parseForge`（`setForgeHosts` で流し込む）。
   */
  forgeHosts: ForgeHost[]
  /**
   * ブラウザのタブで Jira（`*.atlassian.net`）を開いたとき、jirapp から写した拡張機能（列の色分け・
   * キーのコピー・再読み込みなど）を入れるか（#380）。**同期の対象**（好み）。既定はオン。
   */
  browserJiraFeatures: boolean
  /**
   * Jira の列の色分け（#405）。ステータス名 → 色の名前（`jira/column_color.js` の `HUES`）。**同期の対象**（好み）。
   * 書くのはページ側（`jira/column_color.js` が色を変えたときに送ってくる）で、Pike は持って配るだけ。
   * **Jira のサイトを区別しない**（同じステータス名なら同じ色）。
   */
  browserJiraColumnColors: Record<string, string>
  /**
   * 昔の 2 本のリスト（#275 の当初の形）。**もう読み手は移行だけ**（`sanitizeAgentLaunchers`）
   * で、`snapshot()` は `agentLaunchers` から導いた値を書く。
   *
   * **書き続けるのは同期ファイルのため**（#310 の `darkMode` と同じ手）。`snapshot()` は
   * 全量置換なので、これを落とすと**更新していないマシンが publish した瞬間に
   * `agentLaunchers` ごと消える**。向こうが読める形も一緒に置いておけば、次に読み直す
   * ときに移行を通って並びが戻る。
   */
  agentProfiles: AgentProfile[]
  agentCommands: AgentCommand[]
  agentPrompts: AgentPrompt[]
  allowedImageHosts: string[]
  allowedUrlHosts: string[]
  /**
   * サイドバーのアイコン列の並びと表示（#364）。**同期の対象**（好みはマシンに依存しない）。
   * 1 本の配列で持つ（並び用と非表示用に割ると、片方にだけあるパネルの扱いが要る）。
   * 形の保証は `sanitizeSidebarIcons`（全パネルがちょうど 1 回ずつ出る）。
   * 左右のどちらに置くか（#749）も同じ配列の `side` で持つ（左右で配列を割ると、片方にしか
   * 無いパネルを「全パネルがちょうど 1 回ずつ」で保証できなくなる）。
   */
  sidebarIcons: SidebarIcon[]
  /**
   * ブラウザのタブのブックマーク（#368）。**同期の対象**（URL はマシンに依存しない）。
   * 閲覧履歴はこちらに持たない（マシンごとで同期しない。`stores/browser.ts`）。
   */
  browserBookmarks: BrowserBookmark[]
  /**
   * ドメインごとの JS と CSS の差し込み（#368 の段階 3）。**同期の対象**: サイトに対する
   * 好みでマシンに依存しない。同期ファイルに書かれた JS が他のマシンのページでも動くことに
   * なるが、同期ファイルは利用者自身のものなので、そう割り切った（#368 で決めた）。
   */
  browserSiteRules: SiteRule[]
}

export interface SiteRule {
  id: string
  name: string
  enabled: boolean
  /** 入力されたままの文字列（`*.atlassian.net, github.com`）。分けるのは `activeSiteRules`。 */
  domains: string
  js: string
  css: string
}

/**
 * 空のステータス名と文字列でない色を落とす。**色の名前の一覧は持たない**（正本は
 * `jira/column_color.js` の `HUES`）。知らない名前が来ても、ページにその色のスタイルが無く
 * 色が付かないだけ。
 */
function sanitizeJiraColumnColors(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
  const out: Record<string, string> = {}
  for (const [name, hue] of Object.entries(v)) {
    if (name && typeof hue === 'string' && hue) out[name] = hue
  }
  return out
}

function sanitizeSiteRules(v: unknown): SiteRule[] {
  if (!Array.isArray(v)) return []
  const str = (x: unknown) => (typeof x === 'string' ? x : '')
  const out: SiteRule[] = []
  const seen = new Set<string>()
  for (const e of v) {
    const r = (e ?? {}) as Record<string, unknown>
    const id = str(r.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      name: str(r.name),
      enabled: r.enabled !== false,
      domains: str(r.domains),
      js: str(r.js),
      css: str(r.css),
    })
  }
  return out
}

/**
 * 入力されたドメインを、ページの `location.hostname` と比べられる形にする。アドレス欄の URL を
 * そのまま貼られることがあるので、**スキーム・パス・ポートを落とす**（残すと一致しないまま
 * 黙って効かない）。`*.` の接頭辞は残す。
 */
function normalizeDomain(d: string): string {
  return d
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, '')
}

/**
 * ホスト名がドメインに一致するか。**Rust の `site_rules::HOST_MATCH_JS`（ページの中で走る判定）と
 * 同じ規則**：`*.example.com` はサブドメインだけ、それ以外は完全一致。
 */
function hostMatchesDomain(host: string, domain: string): boolean {
  const h = host.toLowerCase()
  return domain.startsWith('*.') ? h.length > domain.length - 1 && h.endsWith(domain.slice(1)) : h === domain
}

function splitDomains(domains: string): string[] {
  return domains
    .split(/[\s,]+/)
    .map(normalizeDomain)
    .filter(Boolean)
}

/**
 * ページへ差し込むルール（有効で、ドメインが 1 つ以上あり、**中身を持つ**もの）。
 * ドメインは空白とカンマで分けて `normalizeDomain` を通す。Rust の
 * `site_rules::SiteRule` と同じ形。
 *
 * **JS も CSS も空の行を含めないこと**（#368）。差し込むものが無いので Rust 側は元から
 * 何もしないが、一覧に並ぶと `rulesKeyOf` が変わる。歯車から開いたときに
 * `siteRuleForHost` が空の行を足すので、**ルールを見ただけで全ブラウザタブに
 * 「開き直して反映」の帯が出て、押しても何も変わらないのにページが作り直されていた**。
 */
export function activeSiteRules(rules: SiteRule[]): SiteRulePayload[] {
  return rules.flatMap((r) => {
    const domains = splitDomains(r.domains)
    const hasContent = r.js.trim() !== '' || r.css.trim() !== ''
    return r.enabled && domains.length && hasContent ? [{ id: r.id, name: r.name, domains, js: r.js, css: r.css }] : []
  })
}

export interface SidebarIcon {
  panel: SidebarPanel
  hidden: boolean
  /** 置き場（#749）。`side` を知らない古い版の値は左として読む。 */
  side: SidebarSide
}

export interface BrowserBookmark {
  url: string
  name: string
}

/**
 * ブックマークの形を保証する。http(s) の URL だけを残し、同じ URL は最初の 1 つにする
 * （ブラウザのタブが開けるのは http(s) だけなので、それ以外は押しても何も起きない）。
 * 名前が空なら URL を名前にする。
 */
function sanitizeBookmarks(v: unknown): BrowserBookmark[] {
  if (!Array.isArray(v)) return []
  const out: BrowserBookmark[] = []
  const seen = new Set<string>()
  for (const e of v) {
    const url = (e as { url?: unknown })?.url
    if (typeof url !== 'string' || !isWebUrl(url) || seen.has(url)) continue
    seen.add(url)
    const name = (e as { name?: unknown }).name
    out.push({ url, name: typeof name === 'string' && name.trim() ? name.trim() : url })
  }
  return out
}

/**
 * 全パネルがちょうど 1 回ずつ出る形に直す。**知らないパネルは落とし、無いパネルは末尾に
 * 表示で足す。** 後者は新しい版でパネルが増えたときの経路で、隠したつもりのないパネルが
 * 黙って見えないままになるのを防ぐ。
 */
function sanitizeSidebarIcons(v: unknown): SidebarIcon[] {
  const out: SidebarIcon[] = []
  const seen = new Set<SidebarPanel>()
  if (Array.isArray(v)) {
    for (const e of v) {
      const panel = (e as { panel?: unknown })?.panel
      if (typeof panel !== 'string' || !isSidebarPanel(panel) || seen.has(panel)) continue
      seen.add(panel)
      const side: SidebarSide = (e as { side?: unknown }).side === 'right' ? 'right' : 'left'
      out.push({ panel, hidden: (e as { hidden?: unknown }).hidden === true, side })
    }
  }
  for (const panel of SIDEBAR_PANELS) {
    if (!seen.has(panel)) out.push({ panel, hidden: false, side: 'left' })
  }
  return out
}

// Font-size slider bounds (terminal + editor); UI font size uses UI_FONT_SIZE_*.
export const FONT_SIZE_MIN = 8
export const FONT_SIZE_MAX = 32
/** 設定画面のスライダーと同じ既定値（`Mod+0` で戻す先、#260）。 */
export const FONT_SIZE_DEFAULT = 14

/** 数値の設定を範囲に丸める。数値でなければ既定値。設定画面の入力欄も通す。 */
export function clampSize(n: unknown, min: number, max: number, fallback: number): number {
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

function cleanName(v: unknown, fallback: string): string {
  return typeof v === 'string' && v.trim() ? v.trim() : fallback
}

/**
 * Guard against corrupt persisted/synced values (wrong types, out-of-range):
 * clamp font sizes into range — a bad `uiFontSize` like 0 would otherwise zoom
 * the whole UI to invisible and divide-by-zero in the sidebar resize — and fall
 * back empty/non-string font names.
 */
/**
 * 生の永続値（localStorage / 同期ファイル / 他ウィンドウの broadcast）を、検証済みの設定に
 * 起こす。**外から来た値が設定になる唯一の入口。**
 *
 * **既定とのマージとスキーマ移行をここに取り込んであるのが要点（#310）。** 呼び出し側で
 * `{ ...defaults(), ...raw }` を組み立てる形だと、移行（`withThemeMode`）をマージ**前**に
 * 当てるという制約が書き手への注意でしかなくなる。入口は 3 つあり、4 つ目を足す人が素直に
 * 書くと**既存ユーザー全員が新しい既定へ黙って移る**。しかも症状は「起動したらテーマが
 * 変わった」だけで、移行漏れだとは分からない。引数を `Partial` にしておけば、移行を通って
 * いない設定オブジェクトを作る書き方がそもそも無い。
 */
function sanitize(raw: Partial<PersistedSettings>): PersistedSettings {
  const d = defaults()
  const s: PersistedSettings = { ...d, ...withAgentLaunchers(withCopyOnSelectMode(withThemeMode(raw))) }
  const agentLaunchers = sanitizeAgentLaunchers(s.agentLaunchers)
  return {
    ...s,
    fontFamily: cleanName(s.fontFamily, d.fontFamily),
    fontSize: clampSize(s.fontSize, FONT_SIZE_MIN, FONT_SIZE_MAX, d.fontSize),
    editorFontName: cleanName(s.editorFontName, d.editorFontName),
    editorFontSize: clampSize(s.editorFontSize, FONT_SIZE_MIN, FONT_SIZE_MAX, d.editorFontSize),
    // uiFontFamily '' is valid (= System Default), so it is intentionally not coerced.
    uiFontSize: clampSize(s.uiFontSize, UI_FONT_SIZE_MIN, UI_FONT_SIZE_MAX, d.uiFontSize),
    themeMode: sanitizeThemeMode(s.themeMode),
    windowBackdrop: sanitizeBackdrop(s.windowBackdrop),
    diffWordWrap: sanitizeDiffWordWrap(s.diffWordWrap),
    gitLogView: sanitizeGitLogView(s.gitLogView),
    shortcutPreset: sanitizeShortcutPreset(s.shortcutPreset),
    sqlDialect: sanitizeSqlDialect(s.sqlDialect),
    editorMaxFileSizeMb: sanitizeChoice(EDITOR_MAX_FILE_SIZES_MB, s.editorMaxFileSizeMb, EDITOR_MAX_FILE_SIZE_DEFAULT),
    // CSV プレビューの表示件数。選択肢と既定値は `lib/csvPreview.ts`。**同期の対象**（好み）。
    csvPageSize: sanitizeChoice(CSV_PAGE_SIZES, s.csvPageSize, CSV_PAGE_SIZE_DEFAULT),
    registerDirectory: sanitizeRegisterDirectory(s.registerDirectory),
    editorOpenIn: sanitizeEditorOpenIn(s.editorOpenIn),
    tabAddOpens: sanitizeTabAddAction(s.tabAddOpens),
    terminalPathLinks: sanitizeTerminalPathLinks(s.terminalPathLinks),
    searchResultView: sanitizeSearchResultView(s.searchResultView),
    terminalCopyOnSelectMode: sanitizeCopyOnSelectMode(s.terminalCopyOnSelectMode),
    agentNotify: sanitizeAgentNotify(s.agentNotify),
    autoSave: sanitizeAutoSave(s.autoSave),
    autoSaveDelay: clampSize(s.autoSaveDelay, AUTO_SAVE_DELAY_MIN, AUTO_SAVE_DELAY_MAX, AUTO_SAVE_DELAY_DEFAULT),
    windowOpacity: clampSize(s.windowOpacity, WINDOW_OPACITY_MIN, WINDOW_OPACITY_MAX, d.windowOpacity),
    allowedImageHosts: sanitizeHostList(s.allowedImageHosts),
    allowedUrlHosts: sanitizeHostList(s.allowedUrlHosts),
    issueHiddenLabels: sanitizeLabelList(s.issueHiddenLabels),
    forgeHosts: sanitizeForgeHosts(s.forgeHosts),
    sidebarIcons: sanitizeSidebarIcons(s.sidebarIcons),
    browserBookmarks: sanitizeBookmarks(s.browserBookmarks),
    browserSiteRules: sanitizeSiteRules(s.browserSiteRules),
    browserJiraColumnColors: sanitizeJiraColumnColors(s.browserJiraColumnColors),
    agentLaunchers,
    // 後方互換の 2 本も同じ 1 本から導くので、3 つが食い違う余地が無い。
    ...legacyAgentFields(agentLaunchers),
  }
}

/**
 * 旧 2 本のリスト（`agentProfiles` / `agentCommands`）から起動行を起こす（#275 の宿題 1）。
 * **エージェントの並びが先で、カスタム行は後ろ**なので、移行しただけでは今までと同じ既定に
 * なる（そのうえで、カスタム行を先頭へ上げられるようになる）。
 *
 * **`withThemeMode` と同じくマージ前の生の値に当てる。** `defaults()` とマージしたあとでは
 * `agentLaunchers` が必ず入っているので「この版が書いた設定か」を判定できず、**移行が一度も
 * 走らないまま既存の並びとカスタム行が既定で上書きされる**（しかも `snapshot()` がその空の
 * 値を同期ファイルへ publish するので、更新していない他のマシンからも消える）。
 */
function withAgentLaunchers(raw: Partial<PersistedSettings>): Partial<PersistedSettings> {
  if (Array.isArray(raw.agentLaunchers)) return raw
  return {
    ...raw,
    agentLaunchers: [
      ...sanitizeAgentProfiles(raw.agentProfiles).map((p) => ({ kind: 'agent' as const, id: p.id, hidden: p.hidden })),
      ...dropLegacyAgentDefaults(raw.agentCommands).map((c) => ({
        kind: 'custom' as const,
        label: c.label,
        command: c.command,
      })),
    ],
  }
}

/** 起動行を、古い版の Pike が読む 2 本のリストへ落とす（理由は `PersistedSettings` の宣言の隣）。 */
function legacyAgentFields(list: AgentLauncher[]): Pick<PersistedSettings, 'agentProfiles' | 'agentCommands'> {
  return {
    agentProfiles: list.flatMap((l) => (l.kind === 'agent' ? [{ id: l.id, hidden: l.hidden }] : [])),
    agentCommands: list.flatMap((l) => (l.kind === 'custom' ? [{ label: l.label, command: l.command }] : [])),
  }
}

/**
 * 保存済みの起動行を検証する。**表のエージェントは必ず 4 行そろう**: 知らない id は捨て、
 * 並びに無いものを末尾に足す（エージェントを増やしたときの移行もこれで済む。
 * `sanitizeAgentProfiles` と同じ考え方）。**表の行は消せず、隠すだけ**という UI の規則が
 * ここで担保される。消せるのはカスタム行だけ。
 *
 * 配列でない値（同期ファイルの `null`、手で編集した文字列）は空から始める。旧 2 本からの
 * 移行は `withAgentLaunchers` が**マージ前に**済ませてあるので、ここには来ない。
 */
function sanitizeAgentLaunchers(v: unknown): AgentLauncher[] {
  const known = new Set(AGENTS.map((a) => a.id))
  const out: AgentLauncher[] = []
  const seen = new Set<AgentId>()
  for (const item of Array.isArray(v) ? v : []) {
    const o = item as Partial<AgentLauncher> & { id?: unknown; label?: unknown; command?: unknown }
    if (o?.kind === 'custom') {
      if (typeof o.label !== 'string' || typeof o.command !== 'string') continue
      out.push({ kind: 'custom', label: o.label, command: o.command, hidden: o.hidden === true })
      continue
    }
    // 昔の `AgentProfile`（`kind` を持たない）も id だけ拾って通す。同期ファイル越しに
    // 混ざりうるので、ここで弾くと並びが丸ごと移行へ落ちる。
    const id = o?.id
    if (typeof id !== 'string' || !known.has(id as AgentId) || seen.has(id as AgentId)) continue
    seen.add(id as AgentId)
    out.push({ kind: 'agent', id: id as AgentId, hidden: o.hidden === true })
  }
  for (const a of AGENTS) {
    if (!seen.has(a.id)) out.push({ kind: 'agent', id: a.id })
  }
  // 全部隠すと起動ボタンが出せなくなる（シェルの `ensureVisiblePerCategory` と同じ保険）。
  if (out.length > 0 && out.every((l) => l.hidden)) out[0].hidden = false
  return out
}

/**
 * 昔の既定（Claude の 2 行）を 1 回だけ落とす（#275）。
 *
 * エージェントの一覧は `lib/agents.ts` の表が持つようになり、この設定は「利用者が
 * 自分で足した行」になった。**外から来た値の唯一の入口はここ**（`sanitize` の doc）
 * なので、移行もここでやる。表示側で字面を突き合わせて畳む形にすると、レジストリの
 * 2 番目の消費者（使用量・通知）がその規則を知らないまま同じ行を二重に数える。
 *
 * **触っていない人だけが対象**。1 文字でも編集していれば（`claude -c` にした、
 * `--model` を足した）それは意図した行なので残す。**残った行はカスタムの起動行になる**
 * （`withAgentLaunchers`）ので、先頭へ上げればボタン本体がそれを走らせる。
 */
function dropLegacyAgentDefaults(list: unknown): AgentCommand[] {
  // 崩れた値（同期ファイルの `null`、手で編集した文字列）で設定の読み込みごと落とさない。
  // 他の sanitizer と同じ扱い。
  if (!Array.isArray(list)) return []
  const legacy = [
    { label: 'Claude', command: 'claude' },
    { label: 'Claude (continue)', command: 'claude --continue' },
  ]
  const untouched =
    list.length === legacy.length &&
    list.every((c, i) => c.label === legacy[i].label && c.command === legacy[i].command)
  return untouched ? [] : list
}

/**
 * Guard an approved-host list (images #239, links #311) against corrupt
 * persisted or synced values. Hosts are matched lowercased, so they are
 * normalized on the way in — a stray `IMG.SHIELDS.IO` would otherwise sit in
 * the list and never match.
 */
function sanitizeHostList(v: unknown): string[] {
  return [...new Set(sanitizeStringList(v).map((h) => h.trim().toLowerCase()))]
}

/**
 * 承認したホストを 1 つ足した一覧を返す（空と重複は落とす）。**正規化の規則を書き込み側にも
 * 写さないための関数**で、`sanitizeHostList` と対になっている。読み込み側だけ共有して書き込み
 * 側を複製すると、規則を変えたとき（末尾ドットを落とす、IDN を punycode にする等）に片方だけ
 * 直しうる。そのときの症状は「設定画面に出ているのに効かない」という無言のもの。
 */
function withHost(list: string[], host: string): string[] {
  const h = host.trim().toLowerCase()
  return !h || list.includes(h) ? list : [...list, h].sort()
}

function loadSettings(): PersistedSettings {
  return sanitize(loadJson<Partial<PersistedSettings>>(STORAGE_KEY, {}))
}

/**
 * Parse a persisted ShellType, or null when the value is corrupt.
 *
 * **「妥当なシェルとは何か」の定義は `shellFromId` 1 つに置く。** `shellId` と
 * `shellFromId` は往復するよう作ってあるので、素通しして戻ってくるかを見れば足りる
 * （`unix` の `program` が絶対パスであること、`wsl` の distro が空でないこと、
 * Windows 4 種のメンバシップが、全部あちらの規則で決まる）。ここに判定を書き写すと、
 * シェル種別を増やしたとき「id からは作れるのに永続化から復元できない」＝起動のたびに
 * 既定へ戻る、という形で片方だけ更新漏れが出る。
 */
function sanitizeShell(v: unknown): ShellType | null {
  if (!v || typeof v !== 'object' || typeof (v as { kind?: unknown }).kind !== 'string') return null
  return shellFromId(shellId(v as ShellType))
}

/** Guard the machine-local global shell against corrupt persisted values. */
function sanitizeGlobalShell(v: unknown): ShellType {
  return sanitizeShell(v) ?? hostDefaultShell()
}

/**
 * このホストに組み込みで並ぶシェル。Windows は 4 つの Windows シェル（WSL は
 * 検出後に `syncShellProfiles` が足す）、macOS / Linux はログインシェル 1 つ。
 */
function builtinShells(): ShellType[] {
  return isWindowsHost ? WINDOWS_SHELLS.map((s) => shellToType(s.kind)) : [{ kind: 'unix' }]
}

/** Guard the machine-local project base against corrupt persisted values. */
function sanitizeProjectBase(v: unknown): ProjectBase {
  const base = emptyProjectBase()
  if (!v || typeof v !== 'object') return base
  const raw = v as Record<string, unknown>
  for (const key of ['windows', 'wsl', 'wslDistro', 'unix'] as const) {
    if (typeof raw[key] === 'string') base[key] = raw[key] as string
  }
  return base
}

/** Guard a machine-local list of paths against corrupt persisted values. */
function sanitizeStringList(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.filter((x): x is string => typeof x === 'string' && !!x.trim())
}

/** Guard the machine-local hidden-project list against corrupt persisted values. */
/**
 * 削除の記録の重複を見分ける鍵。**id だけにしない**（#599）: id を使い回した別のプロジェクトを
 * 消すと、同じ id の記録が root・プラットフォーム違いで 2 つできる。
 */
function deletedProjectKey(p: DeletedProject): string {
  return `${p.id}\n${p.root ?? ''}\n${p.platform ?? ''}`
}

function sanitizeDeletedProjects(v: unknown): DeletedProject[] {
  if (!Array.isArray(v)) return []
  const out: DeletedProject[] = []
  const seen = new Set<string>()
  for (const item of v) {
    if (!item || typeof item !== 'object') continue
    // 古い記録の `shared`（#403 の段階 5 まで）は読み捨てる。削除は常に同期で伝える。
    const { id, name, root, remoteUrl, platform } = item as {
      id?: unknown
      name?: unknown
      root?: unknown
      remoteUrl?: unknown
      platform?: unknown
    }
    if (typeof id !== 'string' || !id) continue
    const entry: DeletedProject = {
      id,
      name: typeof name === 'string' ? name : id,
      root: typeof root === 'string' && root ? root : undefined,
      remoteUrl: typeof remoteUrl === 'string' && remoteUrl ? remoteUrl : undefined,
      platform: isProjectPlatform(platform) ? platform : undefined,
    }
    const key = deletedProjectKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

function defaultShellProfiles(): ShellProfile[] {
  // WSL distros are appended by syncShellProfiles once detection runs.
  return builtinShells().map((shell) => ({ id: shellId(shell), shell }))
}

/** Guard the machine-local shell profile list against corrupt persisted values. */
function sanitizeShellProfiles(v: unknown): ShellProfile[] {
  if (!Array.isArray(v)) return defaultShellProfiles()
  const out: ShellProfile[] = []
  const seen = new Set<string>()
  for (const item of v) {
    if (!item || typeof item !== 'object') continue
    const shell = sanitizeShell((item as { shell?: unknown }).shell)
    if (!shell) continue
    const id = shellId(shell)
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ id, shell, hidden: (item as { hidden?: unknown }).hidden === true })
  }
  // Recover this host's builtin shells lost to corruption so they stay manageable.
  for (const shell of builtinShells()) {
    const id = shellId(shell)
    if (!seen.has(id)) out.push({ id, shell })
  }
  return ensureVisiblePerCategory(out)
}

/**
 * 昔の「エージェントの並び」を検証する。**もう移行の入力にしか使わない**
 * （`withAgentLaunchers`）。id の集合は `lib/agents.ts` の表に固定なので、知らない id を
 * 捨て、表にあって並びに無いものを末尾に足せば必ず全部揃う。
 */
function sanitizeAgentProfiles(v: unknown): AgentProfile[] {
  const known = new Map(AGENTS.map((a) => [a.id, a]))
  const out: AgentProfile[] = []
  const seen = new Set<string>()
  if (Array.isArray(v)) {
    for (const item of v) {
      const id = (item as { id?: unknown })?.id
      if (typeof id !== 'string' || !known.has(id as AgentId) || seen.has(id)) continue
      seen.add(id)
      out.push({ id: id as AgentId, hidden: (item as { hidden?: unknown }).hidden === true })
    }
  }
  // 表に足したエージェントを末尾に補う。**ここで補うのは順序のため**（移行では
  // カスタム行がこのうしろに繋がるので、あとから足したエージェントもその前に入る）。
  // 「全部隠さない」の保険は持たない —— 移行後の 1 本のリストに対して
  // `sanitizeAgentLaunchers` が同じことをするので、ここに置くと同じ不変条件が 2 か所になる。
  for (const a of AGENTS) {
    if (!seen.has(a.id)) out.push({ id: a.id })
  }
  return out
}

/**
 * Safety net for the "cannot hide everything" rule the Settings UI enforces:
 * each present category (WSL / Windows) keeps at least one visible entry, so
 * the dropdown can never end up empty after corrupt/hand-edited storage.
 */
function ensureVisiblePerCategory(list: ShellProfile[]): ShellProfile[] {
  for (const windows of [true, false]) {
    const category = list.filter((p) => isWindowsShell(p.shell) === windows)
    if (category.length > 0 && category.every((p) => p.hidden)) {
      category[0].hidden = false
    }
  }
  return list
}

/** 設定の既定値。撮影用ビルドが撮影のたびに設定を戻すのにも使う（`main.ts` の `resetState`）。 */
export function defaults(): PersistedSettings {
  return {
    fontFamily: "'PlemolJP Console NF', 'Cascadia Code', 'Fira Code', monospace",
    fontSize: FONT_SIZE_DEFAULT,
    editorFontName: 'PlemolJP Console NF',
    editorFontSize: FONT_SIZE_DEFAULT,
    uiFontFamily: '',
    uiFontSize: UI_FONT_BASE,
    colorSchemeName: 'Default Dark',
    // 新規インストールは OS に合わせる（#310）。既存ユーザーは `withThemeMode` が
    // 保存済みの `darkMode` から導くので、ここが変わっても挙動は動かない。
    themeMode: 'system',
    // **書き出しにしか使わない後方互換フィールドなので、この値は観測されない。**
    // `snapshot()` は解決結果の computed から書き、読む側は `withThemeMode` が
    // *マージ前の生の値*から拾う。ここは型を満たすためだけに置いてある。
    darkMode: true,
    editorThemeName: 'One Dark',
    editorMinimap: true,
    editorWordWrap: false,
    editorInlineBlame: false,
    diffWordWrap: 'auto',
    gitLogView: 'remember',
    shortcutPreset: 'vscode',
    sqlDialect: 'standard',
    editorMaxFileSizeMb: EDITOR_MAX_FILE_SIZE_DEFAULT,
    csvPageSize: CSV_PAGE_SIZE_DEFAULT,
    registerDirectory: 'ask',
    editorOpenIn: 'new' as EditorOpenIn,
    // 「+」は既定でメニューを開く（#396）。
    tabAddOpens: 'menu' as TabAddAction,
    autoSave: 'off',
    autoSaveDelay: AUTO_SAVE_DELAY_DEFAULT,
    editorTabSize: 4,
    previewSmoothScroll: true,
    terminalCopyOnSelectMode: 'ask',
    terminalCopyOnSelect: true,
    terminalRightClickPaste: true,
    // 重ねて出すボタンは 3 つとも既定で出す（#341）。隠せるようにしただけで、
    // 既定の見た目は変えない。
    terminalAgentButton: true,
    terminalPromptButton: true,
    terminalHelpButton: true,
    // リンク化は 2 つとも既定で入れたまま（従来の挙動）。パスは押したときに一拍置く（#343）。
    terminalPathLinks: 'confirm' as TerminalPathLinkMode,
    terminalUrlLinks: true,
    terminalBell: true,
    agentMod: true,
    searchResultView: 'grouped' as SearchResultView,
    markdownFetchLinkTitle: false,
    language: 'en',
    // 既定は閉じたら終わる（トレイに残すのはオプトイン）。
    closeToTray: false,
    windowBackdrop: 'none' as WindowBackdrop,
    windowOpacity: 0.85,
    // 並びは表のまま（使える先頭が既定）。全部見える状態で始める。**カスタム行は
    // 既定で持たない**: Pike が知っているエージェントは `lib/agents.ts` の表が提供し、
    // PATH にあるものだけが起動メニューに出る。
    agentLaunchers: AGENTS.map((a) => ({ kind: 'agent' as const, id: a.id })),
    // 入力待ちだけ鳴らす（#265）。
    agentNotify: 'waiting' as AgentNotifyMode,
    // 待たせているだけの知らせは既定で出さない（#338）。
    agentNotifyIdle: false,
    // デスクトップ通知も既定で出す（#318）。
    desktopNotify: true,
    // 長く動いていないセッションは既定で薄く出す（#748）。
    liveSessionsDimStale: true,
    dockerComposeConfirm: true,
    issueHiddenLabels: ['on-hold'],
    forgeHosts: [],
    browserJiraFeatures: true,
    // 移行の入力と、同期ファイルへの後方互換の書き出しにしか使わない（`PersistedSettings`）。
    agentProfiles: AGENTS.map((a) => ({ id: a.id })),
    agentCommands: [],
    agentPrompts: [
      { label: '続けて', text: 'はい、続けてください' },
      { label: '説明', text: '上のコードが何をしているか説明して。' },
      { label: 'エラー修正', text: '上のエラーを修正して。' },
    ],
    allowedImageHosts: [],
    allowedUrlHosts: [],
    sidebarIcons: sanitizeSidebarIcons(null),
    browserBookmarks: [],
    browserSiteRules: [],
    browserJiraColumnColors: {},
  }
}

export const useSettingsStore = defineStore('settings', () => {
  const saved = loadSettings()

  const fontFamily = ref(saved.fontFamily)
  const fontSize = ref(saved.fontSize)
  const editorFontName = ref(saved.editorFontName)
  const editorFontSize = ref(saved.editorFontSize)
  const uiFontFamily = ref(saved.uiFontFamily)
  const uiFontSize = ref(saved.uiFontSize)
  const colorSchemeName = ref(saved.colorSchemeName)
  const themeMode = ref<ThemeMode>(saved.themeMode)
  /**
   * 実際に暗いか（#310）。**読み手はこちらを見る**（`data-theme` の適用、カラースキームと
   * エディタテーマの Auto、`window_set_backdrop` の再適用、`ManualTab` の初期値）。
   *
   * **解決結果はブロードキャストも同期もしない。** ウィンドウ間で配るのも同期ファイルに
   * 載せるのも `themeMode` だけで、追従のときは各ウィンドウが自分で OS に聞く。解決結果まで
   * 配ると、OS の設定が違うマシンで食い違う。
   */
  const darkMode = computed(() => (themeMode.value === 'system' ? systemDark.value : themeMode.value === 'dark'))
  /**
   * ステータスバーのボタン（#407）。**`THEME_MODES` の順に巡る**ので、モードを足せば
   * ここも自動で増える。2 状態（ダークとライトの往復）にしないのは、追従を選んでいる人が
   * 一度押すと設定画面まで行かないと戻せなくなるため。
   */
  function cycleThemeMode() {
    const i = THEME_MODES.indexOf(themeMode.value)
    themeMode.value = THEME_MODES[(i + 1) % THEME_MODES.length]
  }
  const editorThemeName = ref(saved.editorThemeName)
  const editorMinimap = ref(saved.editorMinimap)
  const editorWordWrap = ref(saved.editorWordWrap)
  const editorInlineBlame = ref(saved.editorInlineBlame)
  const diffWordWrap = ref(saved.diffWordWrap)
  const gitLogView = ref(saved.gitLogView)
  const shortcutPreset = ref(saved.shortcutPreset)
  const sqlDialect = ref(saved.sqlDialect)
  const editorMaxFileSizeMb = ref(saved.editorMaxFileSizeMb)
  const csvPageSize = ref(saved.csvPageSize)
  const registerDirectory = ref(saved.registerDirectory)
  const editorOpenIn = ref(saved.editorOpenIn)
  const tabAddOpens = ref(saved.tabAddOpens)
  const autoSave = ref(saved.autoSave)
  const autoSaveDelay = ref(saved.autoSaveDelay)
  const editorTabSize = ref(saved.editorTabSize)
  const previewSmoothScroll = ref(saved.previewSmoothScroll)
  const terminalCopyOnSelectMode = ref<CopyOnSelectMode>(saved.terminalCopyOnSelectMode)
  const terminalRightClickPaste = ref(saved.terminalRightClickPaste)
  const terminalAgentButton = ref(saved.terminalAgentButton)
  const terminalPromptButton = ref(saved.terminalPromptButton)
  const terminalHelpButton = ref(saved.terminalHelpButton)
  const terminalPathLinks = ref(saved.terminalPathLinks)
  const terminalUrlLinks = ref(saved.terminalUrlLinks)
  const terminalBell = ref(saved.terminalBell)
  const agentMod = ref(saved.agentMod)
  const searchResultView = ref<SearchResultView>(saved.searchResultView)
  const markdownFetchLinkTitle = ref(saved.markdownFetchLinkTitle)
  const language = ref(saved.language)
  const closeToTray = ref(saved.closeToTray)
  const windowBackdrop = ref<WindowBackdrop>(saved.windowBackdrop)
  const windowOpacity = ref(saved.windowOpacity)
  /**
   * サーフェスに実際に載せる alpha（#162 / #277）。**透過する側はここだけを読む**
   * こと: パネル（`--surface-alpha`）とターミナルの下地は別々に値を組み立てて
   * いたので、非アクティブ時の持ち上げを片方だけに書くと画面の中で濃さが割れる。
   */
  const surfaceAlpha = computed(() => {
    if (windowBackdrop.value === 'none') return 1
    // 非アクティブのアクリルは Windows がマテリアルを外す（#277）ので、素の透過に
    // 落ちたぶんだけ不透明側へ寄せる。
    if (windowBackdrop.value === 'acrylic' && !windowFocused.value) {
      return windowOpacity.value + (1 - windowOpacity.value) * ACRYLIC_FALLBACK_LIFT
    }
    return windowOpacity.value
  })
  const agentLaunchers = ref<AgentLauncher[]>(saved.agentLaunchers)
  const agentNotify = ref<AgentNotifyMode>(saved.agentNotify)
  const agentNotifyIdle = ref(saved.agentNotifyIdle)
  const desktopNotify = ref(saved.desktopNotify)
  const liveSessionsDimStale = ref(saved.liveSessionsDimStale)
  const dockerComposeConfirm = ref(saved.dockerComposeConfirm)
  const issueHiddenLabels = ref<string[]>(saved.issueHiddenLabels)
  // 自前ホストの対応付け（#541）。**配列ごと差し替える**（設定画面も `sanitizeForgeHosts` を通した
  // 新しい配列を書く）ので、浅い watch で足りる。
  const forgeHosts = ref<ForgeHost[]>(saved.forgeHosts)
  const browserJiraFeatures = ref(saved.browserJiraFeatures)
  const browserJiraColumnColors = ref<Record<string, string>>(saved.browserJiraColumnColors)
  const agentPrompts = ref<AgentPrompt[]>(saved.agentPrompts)

  // Hosts the Markdown preview may load images from (#239). Nothing here is
  // machine-specific — trusting a badge host is just as true on the next PC —
  // so the list rides along in the synced payload with the other settings.
  const allowedImageHosts = ref<string[]>(saved.allowedImageHosts)

  function allowImageHost(host: string) {
    allowedImageHosts.value = withHost(allowedImageHosts.value, host)
  }

  function forgetImageHost(host: string) {
    allowedImageHosts.value = allowedImageHosts.value.filter((h) => h !== host)
  }

  // Hosts whose links open without the confirmation dialog (#311). Kept apart
  // from the image list on purpose: approving a badge host means "fetch this and
  // inline it", approving a link host means "hand this to the browser" — someone
  // who trusts raw.githubusercontent.com for images has not said anything about
  // opening github.com. Machine-independent, so it rides along in the sync file.
  const allowedUrlHosts = ref<string[]>(saved.allowedUrlHosts)

  // サイドバーのアイコン列（#364）。書き換えは下の 3 つだけで、どれも配列ごと差し替える
  // （中身を書き換えないので、浅い watch で足りる）。**変わらないときは代入しない**:
  // 代入のたびに保存・同期ファイルの書き出し・全ウィンドウへの broadcast が走る。
  const sidebarIcons = ref<SidebarIcon[]>(saved.sidebarIcons)

  function setSidebarIconHidden(panel: SidebarPanel, hidden: boolean) {
    const list = sidebarIcons.value
    if (list.some((i) => i.panel === panel && i.hidden === hidden)) return
    sidebarIcons.value = list.map((i) => (i.panel === panel ? { ...i, hidden } : i))
  }

  /** パネルを左右の置き場へ移す（#749）。並びの中の位置は変えない。 */
  function setSidebarIconSide(panel: SidebarPanel, side: SidebarSide) {
    const list = sidebarIcons.value
    if (list.some((i) => i.panel === panel && i.side === side)) return
    sidebarIcons.value = list.map((i) => (i.panel === panel ? { ...i, side } : i))
  }

  /** パネルの置き場（#749）。一覧に無ければ左。 */
  function sidebarIconSide(panel: SidebarPanel): SidebarSide {
    return sidebarIcons.value.find((i) => i.panel === panel)?.side ?? 'left'
  }

  /**
   * `target` の上か下へ動かす。**置き場も `target` に合わせる**（#749）: 反対の列のアイコンへ
   * 落とすのが、左右をまたいで移す操作になる。
   */
  function moveSidebarIcon(moved: SidebarPanel, target: SidebarPanel, pos: 'top' | 'bottom') {
    const targetSide = sidebarIconSide(target)
    // 側が変わらないときは元の配列のまま渡す（動かない落とし方で書き込みを起こさない）。
    const sided =
      sidebarIconSide(moved) === targetSide
        ? sidebarIcons.value
        : sidebarIcons.value.map((i) => (i.panel === moved ? { ...i, side: targetSide } : i))
    const next = moveByKey(sided, (i) => i.panel, moved, target, pos)
    if (next !== sidebarIcons.value) sidebarIcons.value = next
  }

  /** 並びも表示も既定へ戻す。 */
  function resetSidebarIcons() {
    sidebarIcons.value = sanitizeSidebarIcons(null)
  }

  // ブラウザのタブのブックマーク（#368）。`sidebarIcons` と同じく配列ごと差し替える
  // （浅い watch で足り、変わらないときは代入しない）。
  const browserBookmarks = ref<BrowserBookmark[]>(saved.browserBookmarks)

  function isBookmarked(url: string): boolean {
    return browserBookmarks.value.some((b) => b.url === url)
  }

  /**
   * 末尾に足す。**入口は `sanitizeBookmarks` と同じ規則を通す**（同じ URL は最初の 1 つに
   * 畳まれるので、既にあれば件数が変わらず何もしない）。
   */
  function addBookmark(url: string, name: string) {
    const next = sanitizeBookmarks([...browserBookmarks.value, { url, name }])
    if (next.length !== browserBookmarks.value.length) browserBookmarks.value = next
  }

  function removeBookmark(url: string) {
    if (!isBookmarked(url)) return
    browserBookmarks.value = browserBookmarks.value.filter((b) => b.url !== url)
  }

  function renameBookmark(url: string, name: string) {
    const n = name.trim()
    if (!n || browserBookmarks.value.some((b) => b.url === url && b.name === n)) return
    browserBookmarks.value = browserBookmarks.value.map((b) => (b.url === url ? { url, name: n } : b))
  }

  // ドメインごとの差し込み（#368 の段階 3）。設定画面が行を v-model で直に書き換えるので、
  // 監視は deep（`agentPrompts` と同じ）。
  const browserSiteRules = ref<SiteRule[]>(saved.browserSiteRules)

  function addSiteRule() {
    browserSiteRules.value = [
      ...browserSiteRules.value,
      { id: crypto.randomUUID(), name: '', enabled: true, domains: '', js: '', css: '' },
    ]
  }

  /**
   * ページから届いた Jira の列の色の変更（変えた列だけ。消した列は `null`）を今の表に重ねる
   * （#405）。**中身が同じなら書かない**: 当てると開いている Jira のタブへ配り直すので、
   * 送ってきたページへの折り返しで余計に 1 周する。
   */
  function patchJiraColumnColors(patch: Record<string, string | null>) {
    const next = { ...browserJiraColumnColors.value }
    let changed = false
    for (const [name, hue] of Object.entries(patch)) {
      if (!name || next[name] === (hue || undefined)) continue
      if (typeof hue === 'string' && hue) next[name] = hue
      else delete next[name]
      changed = true
    }
    if (changed) browserJiraColumnColors.value = next
  }

  function removeSiteRule(id: string) {
    browserSiteRules.value = browserSiteRules.value.filter((r) => r.id !== id)
  }

  /**
   * そのホストのページに効くルールの id（ブラウザのタブの歯車、#368）。**無効にしてあるルールも
   * 探す**（開いて有効に戻したい、が歯車を押す理由になりうる）。無ければ、ドメインにホスト名を
   * 入れたルールを作って返す。
   *
   * **名前はホスト名そのままにしない**（#396）。一覧では名前とドメインの欄が縦に並ぶので、
   * 同じ文字列が 2 行続いて、名前の欄が何を書く場所なのか読めなかった。
   */
  function siteRuleForHost(host: string): string {
    const found = browserSiteRules.value.find((r) => splitDomains(r.domains).some((d) => hostMatchesDomain(host, d)))
    if (found) return found.id
    const id = crypto.randomUUID()
    const name = t('settings.siteRuleDefaultName', { host })
    browserSiteRules.value = [...browserSiteRules.value, { id, name, enabled: true, domains: host, js: '', css: '' }]
    return id
  }

  function moveBookmark(moved: string, target: string, side: 'top' | 'bottom') {
    const next = moveByKey(browserBookmarks.value, (b) => b.url, moved, target, side)
    if (next !== browserBookmarks.value) browserBookmarks.value = next
  }

  function allowUrlHost(host: string) {
    allowedUrlHosts.value = withHost(allowedUrlHosts.value, host)
  }

  function forgetUrlHost(host: string) {
    allowedUrlHosts.value = allowedUrlHosts.value.filter((h) => h !== host)
  }

  // Machine-local (references this PC's WSL distros — never synced/broadcast).
  const globalShell = ref<ShellType>(sanitizeGlobalShell(loadJson<unknown>(GLOBAL_SHELL_KEY, null)))
  watch(globalShell, (v) => saveJson(GLOBAL_SHELL_KEY, v), { deep: true })

  // ステータスバーの日付・時刻・電源（マシンローカル。理由は `STATUS_CLOCK_KEY` の隣）。
  const savedStatusInfo = sanitizeStatusInfo(loadJson<unknown>(STATUS_CLOCK_KEY, null))
  const statusBarDate = ref<StatusDateFormat>(savedStatusInfo.date)
  const statusBarTime = ref<StatusTimeFormat>(savedStatusInfo.time)
  const statusBarPower = ref(savedStatusInfo.power)
  // 他のウィンドウから来た値を当てているあいだは流し返さない（`applyingRemoteShells` と同じ）。
  let applyingRemoteStatusInfo = false
  watch([statusBarDate, statusBarTime, statusBarPower], ([date, time, power]) => {
    const payload: StatusInfoSettings = { date, time, power }
    saveJson(STATUS_CLOCK_KEY, payload)
    if (!applyingRemoteStatusInfo) void emit(STATUS_CLOCK_CHANGED_EVENT, { from: windowLabel, payload })
  })
  listen<{ from: string; payload: unknown }>(STATUS_CLOCK_CHANGED_EVENT, (event) => {
    if (event.payload.from === windowLabel) return
    const info = sanitizeStatusInfo(event.payload.payload)
    applyingRemoteStatusInfo = true
    statusBarDate.value = info.date
    statusBarTime.value = info.time
    statusBarPower.value = info.power
    void nextTick(() => {
      applyingRemoteStatusInfo = false
    })
  })

  // worktree の置き場所（マシンローカル。理由は `WORKTREE_LOCATION_KEY` の隣）。
  const worktreeLocation = ref<WorktreeLocation>(
    sanitizeWorktreeLocation(loadJson<unknown>(WORKTREE_LOCATION_KEY, null)),
  )
  let applyingRemoteWorktreeLocation = false
  watch(
    worktreeLocation,
    (v) => {
      saveJson(WORKTREE_LOCATION_KEY, v)
      if (!applyingRemoteWorktreeLocation) void emit(WORKTREE_LOCATION_CHANGED_EVENT, { from: windowLabel, payload: v })
    },
    { deep: true },
  )
  listen<{ from: string; payload: unknown }>(WORKTREE_LOCATION_CHANGED_EVENT, (event) => {
    if (event.payload.from === windowLabel) return
    applyingRemoteWorktreeLocation = true
    worktreeLocation.value = sanitizeWorktreeLocation(event.payload.payload)
    void nextTick(() => {
      applyingRemoteWorktreeLocation = false
    })
  })

  /** そのシェルのプロジェクトが使う置き場所の設定（空なら既定）。 */
  function worktreeLocationFor(shell: ShellType): string {
    return shell.kind === 'wsl' ? worktreeLocation.value.wsl : worktreeLocation.value.host
  }

  // Base directory per platform (#164): the anchor that turns a synced,
  // base-relative project path into a real root here. Machine-local for the
  // same reason as globalShell — every PC lays its checkouts out differently.
  //
  // **ポータブル版（#451）は実行ファイルのフォルダに固定**で、保存しない。Windows の base
  // だけを持つので、WSL のプロジェクトは `relativeToBase` が常に「base の外」と答える
  // （登録できない、という扱いがそこから出る。`stores/project.ts` の `canRegisterRoot`）。
  const fixedBase = portableBase()
  const projectBase = ref<ProjectBase>(
    fixedBase === null
      ? sanitizeProjectBase(loadJson<unknown>(PROJECT_BASE_KEY, null))
      : { ...emptyProjectBase(), windows: fixedBase },
  )
  if (fixedBase === null) watch(projectBase, (v) => saveJson(PROJECT_BASE_KEY, v), { deep: true })

  // Projects deleted on this machine (#164 / #403). The sync passes each record on
  // as a deletion to every machine (`DeletedProject`). Stored per machine: the
  // record is what this PC did, and the sync carries its effect.
  const deletedProjects = ref<DeletedProject[]>(sanitizeDeletedProjects(loadJson<unknown>(DELETED_PROJECTS_KEY, null)))
  watch(deletedProjects, (v) => saveJson(DELETED_PROJECTS_KEY, v), { deep: true })

  // localStorage is shared between windows but each window's ref is the copy it
  // loaded at startup, so mutating from the ref would drop records made in another
  // window. Both writers re-read first — losing a record resurrects a deleted
  // project on the next sync.
  function updateDeletedProjects(mutate: (list: DeletedProject[]) => DeletedProject[]) {
    deletedProjects.value = mutate(sanitizeDeletedProjects(loadJson<unknown>(DELETED_PROJECTS_KEY, null)))
  }

  // **同じ id の記録が既にあっても足す**（#599）。削除は `project.json` ごと消すので、同じ id の
  // 記録が残っているのは id を使い回した別のプロジェクトのもの。どちらの root・origin・
  // プラットフォームも `planSyncedCreate` の照合に要るので、片方で置き換えない。
  function recordDeletedProject(entry: DeletedProject) {
    const key = deletedProjectKey(entry)
    updateDeletedProjects((list) => (list.some((p) => deletedProjectKey(p) === key) ? list : [...list, entry]))
  }

  /**
   * 作り直すプロジェクトの記録を外す。**外すのは同じ id のうち、同じプラットフォームか同じ root の
   * ものだけ**（#599）。同じ id の別のプロジェクト（Windows 版と WSL 版など）の記録は、
   * `planSyncedCreate` の照合に要るので残す。
   */
  function forgetDeletedProject(id: string, platform: ProjectPlatform, root: string) {
    const key = rootKey(root)
    updateDeletedProjects((list) =>
      list.filter((p) => p.id !== id || (p.platform !== platform && !(p.root && rootKey(p.root) === key))),
    )
  }

  // **id で「消したか」を答える関数はここに置かない**（#599）。同じ id のプロジェクトが手元に
  // あるときの扱いは、一覧を持つ `stores/project.ts` の `isDeletedHere` が決める。

  // Directories opened without registering them (#230). Answering "no" to the
  // register prompt — or picking the switcher's "open a directory" entry — puts
  // the root here so the same directory never asks again. Re-read on every write
  // for the same reason as the hidden list: another window may have added one.
  const transientRoots = ref<string[]>(sanitizeStringList(loadJson<unknown>(TRANSIENT_ROOTS_KEY, null)))
  watch(transientRoots, (v) => saveJson(TRANSIENT_ROOTS_KEY, v), { deep: true })

  function updateTransientRoots(mutate: (list: string[]) => string[]) {
    transientRoots.value = mutate(sanitizeStringList(loadJson<unknown>(TRANSIENT_ROOTS_KEY, null)))
  }

  function rememberTransientRoot(root: string) {
    const key = rootKey(root)
    if (!key) return
    updateTransientRoots((list) => (list.some((r) => rootKey(r) === key) ? list : [...list, root]))
  }

  function forgetTransientRoot(root: string) {
    const key = rootKey(root)
    updateTransientRoots((list) => list.filter((r) => rootKey(r) !== key))
  }

  /** Whether opening this directory should skip the "register it?" prompt. */
  function skipsRegisterPrompt(root: string): boolean {
    const key = rootKey(root)
    return !!key && transientRoots.value.some((r) => rootKey(r) === key)
  }

  // Shell profiles (#129): dropdown order / visibility. Machine-local like
  // globalShell. WSL entries are reconciled against detection results by
  // syncShellProfiles (callers that run detect_wsl_distros invoke it).
  const shellProfiles = ref<ShellProfile[]>(sanitizeShellProfiles(loadJson<unknown>(SHELL_PROFILES_KEY, null)))
  // Machine-local, but not window-local: the jump list and the tray are one
  // per-process resource that any window may rebuild (#240), so a window still
  // holding its startup copy would publish a menu without the WSL distros
  // another window has since detected — or with a shell the user just hid.
  // Broadcast instead of re-reading localStorage at publish time: the read
  // would race with this store's own persist watcher on the same change.
  let applyingRemoteShells = false
  let shellBroadcastTimer: ReturnType<typeof setTimeout> | null = null
  watch(
    shellProfiles,
    (v) => {
      saveJson(SHELL_PROFILES_KEY, v)
      if (applyingRemoteShells) return
      // Debounced like the settings broadcast: the list is edited in bursts
      // (↑↓ reorder, eye toggles) and `syncShellProfiles` mutates it twice per
      // detection, and every receiving window rebuilds the OS menus.
      if (shellBroadcastTimer) clearTimeout(shellBroadcastTimer)
      shellBroadcastTimer = setTimeout(() => {
        shellBroadcastTimer = null
        void emit(SHELL_PROFILES_CHANGED_EVENT, { from: windowLabel, payload: shellProfiles.value })
      }, BROADCAST_DEBOUNCE_MS)
    },
    { deep: true },
  )

  listen<{ from: string; payload: unknown }>(SHELL_PROFILES_CHANGED_EVENT, (event) => {
    if (event.payload.from === windowLabel) return // ignore our own broadcast
    applyingRemoteShells = true
    shellProfiles.value = sanitizeShellProfiles(event.payload.payload)
    void nextTick(() => {
      applyingRemoteShells = false
    })
  })

  /**
   * Reconcile the profile list with the detected WSL distros: new distros are
   * prepended (WSL first — the primary environment in global mode), stale WSL
   * entries are dropped, missing builtin Windows shells are appended. Order and
   * hidden flags of surviving entries are preserved.
   */
  function syncShellProfiles(distros: string[]) {
    // An empty detection result is almost always a transient WSL-not-ready
    // state (WSL still booting, a distro mid-(un)register, `wsl --list` blip),
    // not "every distro was uninstalled". Treating it as authoritative would
    // drop every WSL profile and wipe the user's hidden/order customization —
    // which the deep watcher then persists. Skip reconciliation in that case.
    if (distros.length === 0) return
    // id の綴りは `shellId` だけが決める（手書きすると、表記を変えたとき WSL の
    // プロファイル id とシェル実体の対応だけがずれ、hidden 設定と既定シェルの一致
    // 判定が無言で外れる）。
    const wslShells = distros.map((d) => ({ kind: 'wsl', distro: d }) as const)
    const detected = new Set(wslShells.map(shellId))
    const kept = shellProfiles.value.filter((p) => p.shell.kind !== 'wsl' || detected.has(p.id))
    const have = new Set(kept.map((p) => p.id))
    const newWsl: ShellProfile[] = wslShells
      .map((shell) => ({ id: shellId(shell), shell }))
      .filter((p) => !have.has(p.id))
    const newWin: ShellProfile[] = builtinShells()
      .map((shell) => ({ id: shellId(shell), shell }))
      .filter((p) => !have.has(p.id))
    if (newWsl.length || newWin.length || kept.length !== shellProfiles.value.length) {
      shellProfiles.value = [...newWsl, ...kept, ...newWin]
    }
    // Dropping stale WSL entries can leave a category all-hidden — re-apply
    // the "at least one visible per category" rule.
    ensureVisiblePerCategory(shellProfiles.value)
  }

  /**
   * Windows-shell dropdown options (#129): profile order, hidden excluded.
   * `currentKind` stays listed so a form never loses its saved selection.
   */
  function windowsShellOptions(currentKind?: WindowsShellKind): { kind: WindowsShellKind; label: string }[] {
    return shellProfiles.value
      .filter(
        (p): p is ShellProfile & { shell: { kind: WindowsShellKind } } =>
          // `!== 'wsl'` だけでは足りない: macOS では `unix` が残り、`WindowsShellKind`
          // として扱われて `shellToType` が undefined を返す（そのまま保存すると
          // shell を持たないプロジェクトができる）。
          isWindowsShell(p.shell) && (!p.hidden || p.shell.kind === currentKind),
      )
      .map((p) => ({ kind: p.shell.kind, label: shellProfileLabel(p.shell) }))
  }

  /**
   * Default Windows shell for a fresh create/edit form (#129): prefer
   * PowerShell when visible, else the first visible Windows shell. Keeps every
   * form consistent instead of each picking `windowsShellOptions()[0]` (which
   * is `cmd` in default order) or a hardcoded literal.
   */
  function defaultWindowsShellKind(): WindowsShellKind {
    const opts = windowsShellOptions()
    if (opts.some((o) => o.kind === 'powershell')) return 'powershell'
    return opts[0]?.kind ?? 'powershell'
  }

  /**
   * Shell list for the OS menus (#240): one entry per visible shell, in profile
   * order with the same labels the ▾ dropdown uses. WSL entries only appear once
   * detection has run (`syncShellProfiles`, lazy on first dropdown open) — they
   * persist from then on, and the project store's watcher rebuilds the menus
   * whenever this list changes.
   */
  const menuShells = computed<MenuShell[]>(() =>
    shellProfiles.value.filter((p) => !p.hidden).map((p) => ({ id: p.id, label: shellProfileLabel(p.shell) })),
  )

  /**
   * Filter detected WSL distros by profile visibility (#129). Distros without
   * a profile entry (detection newer than the last sync) pass through, and
   * `currentDistro` stays listed so a form never loses its saved selection.
   */
  function visibleWslDistros(detected: readonly string[], currentDistro?: string): string[] {
    const hidden = new Set(shellProfiles.value.filter((p) => p.hidden).map((p) => p.id))
    return detected.filter((d) => d === currentDistro || !hidden.has(shellId({ kind: 'wsl', distro: d })))
  }

  // Sync language setting with i18n locale
  locale.value = saved.language
  watch(language, (v) => {
    locale.value = v
  })

  // Detected monospace fonts on this system (loaded on demand from Rust).
  // Shared by the terminal and the editor font pickers (both are code surfaces).
  const availableFonts = ref<string[]>([...new Set([extractFontName(saved.fontFamily), saved.editorFontName])])
  let fontsLoaded = false

  function loadAvailableFonts() {
    if (fontsLoaded) return
    fontsLoaded = true
    fontListMonospace()
      .then((fonts) => {
        // Keep any currently-selected font (terminal or editor) visible even if
        // the monospace heuristic didn't detect it.
        const extras: string[] = []
        for (const name of [extractFontName(fontFamily.value), editorFontName.value]) {
          if (name !== 'monospace' && !fonts.includes(name) && !extras.includes(name)) {
            extras.push(name)
          }
        }
        availableFonts.value = [...extras, ...fonts]
      })
      .catch(() => {
        /* fallback: keep current font */
      })
  }

  // All installed font families (for the UI/app font picker), loaded on demand.
  const availableUiFonts = ref<string[]>(saved.uiFontFamily ? [saved.uiFontFamily] : [])
  let uiFontsLoaded = false

  function loadAvailableUiFonts() {
    if (uiFontsLoaded) return
    uiFontsLoaded = true
    fontListAll()
      .then((fonts) => {
        availableUiFonts.value = fonts
        const current = uiFontFamily.value
        if (current && !fonts.includes(current)) {
          availableUiFonts.value = [current, ...fonts]
        }
      })
      .catch(() => {
        /* fallback: keep current font */
      })
  }

  /** CSS font-family value for the UI font ('' → system default stack). */
  const uiFontFamilyCss = computed(() => buildUiFontFamily(uiFontFamily.value))

  /** Chrome zoom factor (1 = 100%). Mirrors the `--ui-zoom` CSS variable. */
  const uiZoom = computed(() => uiFontSize.value / UI_FONT_BASE)

  /** Apply the UI font + size (as a chrome-wide zoom) to the document root. */
  function applyUiAppearance() {
    const root = document.documentElement
    root.style.setProperty('--app-font-family', uiFontFamilyCss.value)
    root.style.setProperty('--ui-zoom', String(uiZoom.value))
  }

  // Current font name extracted from fontFamily string
  const fontName = computed(() => extractFontName(fontFamily.value))

  function setFontByName(name: string) {
    fontFamily.value = buildFontFamily(name)
  }

  // Auto（モード追従）解決。editorThemeName / colorSchemeName が AUTO_THEME のとき、
  // darkMode に応じた light/dark 既定へ解決する。UI の Auto カードのプレビューにも使う。
  const autoEditorThemeName = computed(() => (darkMode.value ? AUTO_EDITOR_DARK : AUTO_EDITOR_LIGHT))
  const autoColorSchemeName = computed(() => (darkMode.value ? AUTO_SCHEME_DARK : AUTO_SCHEME_LIGHT))
  const effectiveEditorThemeName = computed(() =>
    editorThemeName.value === AUTO_THEME ? autoEditorThemeName.value : editorThemeName.value,
  )

  const colorScheme = computed(() => {
    const name = colorSchemeName.value === AUTO_THEME ? autoColorSchemeName.value : colorSchemeName.value
    return COLOR_SCHEMES.find((s) => s.name === name) ?? COLOR_SCHEMES[0]
  })

  const xtermTheme = computed(() => {
    const { name, ...theme } = colorScheme.value
    // Window transparency (issue #162): the translucent tint is painted by the
    // terminal wrapper (a single layer, see TerminalTab), so the xterm background
    // itself is fully transparent — otherwise the two would stack. TerminalTab's
    // scoped CSS also overrides xterm.css's hard-coded opaque viewport black.
    if (windowBackdrop.value !== 'none') {
      return { ...theme, background: 'rgba(0, 0, 0, 0)' }
    }
    return theme
  })

  /**
   * ターミナルの下地（#162）。`xtermTheme` が xterm 側を透明にするので、色を塗るのは
   * この 1 枚だけになる。**`xtermTheme` と対で置くこと**: 2 つで 1 つの規則なので、
   * 片方をストア・片方をコンポーネントに置くと「backdrop のときどう塗るか」が
   * 2 層に割れる。全ターミナルで同じ値なので、タブごとに組み立てる意味も無い。
   */
  const terminalSurfaceBg = computed(() => hexToRgba(colorScheme.value.background, surfaceAlpha.value))

  /** Snapshot the persistable (environment-independent) settings. */
  function snapshot(): PersistedSettings {
    return {
      fontFamily: fontFamily.value,
      fontSize: fontSize.value,
      editorFontName: editorFontName.value,
      editorFontSize: editorFontSize.value,
      uiFontFamily: uiFontFamily.value,
      uiFontSize: uiFontSize.value,
      colorSchemeName: colorSchemeName.value,
      themeMode: themeMode.value,
      // **解決結果も併記する（#310）。** 同期ファイルは `themeMode` を知らない版の Pike も
      // 読むので、こちらを落とすと更新していないマシンでモードが既定へ戻る。読む側は
      // `withThemeMode` がこれを使って移行する。
      darkMode: darkMode.value,
      editorThemeName: editorThemeName.value,
      editorMinimap: editorMinimap.value,
      editorWordWrap: editorWordWrap.value,
      editorInlineBlame: editorInlineBlame.value,
      diffWordWrap: diffWordWrap.value,
      gitLogView: gitLogView.value,
      shortcutPreset: shortcutPreset.value,
      sqlDialect: sqlDialect.value,
      editorMaxFileSizeMb: editorMaxFileSizeMb.value,
      csvPageSize: csvPageSize.value,
      registerDirectory: registerDirectory.value,
      editorOpenIn: editorOpenIn.value,
      tabAddOpens: tabAddOpens.value,
      autoSave: autoSave.value,
      autoSaveDelay: autoSaveDelay.value,
      editorTabSize: editorTabSize.value,
      previewSmoothScroll: previewSmoothScroll.value,
      terminalCopyOnSelectMode: terminalCopyOnSelectMode.value,
      // 古い版のため（宣言の隣）。
      terminalCopyOnSelect: copyOnSelectEnabled(terminalCopyOnSelectMode.value),
      terminalRightClickPaste: terminalRightClickPaste.value,
      terminalAgentButton: terminalAgentButton.value,
      terminalPromptButton: terminalPromptButton.value,
      terminalHelpButton: terminalHelpButton.value,
      terminalPathLinks: terminalPathLinks.value,
      terminalUrlLinks: terminalUrlLinks.value,
      terminalBell: terminalBell.value,
      agentMod: agentMod.value,
      searchResultView: searchResultView.value,
      markdownFetchLinkTitle: markdownFetchLinkTitle.value,
      language: language.value,
      closeToTray: closeToTray.value,
      windowBackdrop: windowBackdrop.value,
      windowOpacity: windowOpacity.value,
      agentLaunchers: agentLaunchers.value,
      agentNotify: agentNotify.value,
      agentNotifyIdle: agentNotifyIdle.value,
      desktopNotify: desktopNotify.value,
      liveSessionsDimStale: liveSessionsDimStale.value,
      dockerComposeConfirm: dockerComposeConfirm.value,
      issueHiddenLabels: issueHiddenLabels.value,
      forgeHosts: forgeHosts.value,
      browserJiraFeatures: browserJiraFeatures.value,
      // 古い版の Pike が読む形も併記する（理由は `PersistedSettings` の宣言の隣）。
      ...legacyAgentFields(agentLaunchers.value),
      agentPrompts: agentPrompts.value,
      allowedImageHosts: allowedImageHosts.value,
      allowedUrlHosts: allowedUrlHosts.value,
      sidebarIcons: sidebarIcons.value,
      browserBookmarks: browserBookmarks.value,
      browserSiteRules: browserSiteRules.value,
      browserJiraColumnColors: browserJiraColumnColors.value,
    }
  }

  function persist() {
    saveJson(STORAGE_KEY, snapshot())
  }

  /** Apply a settings payload (from the sync file) onto the live refs. */
  function applySettings(s: PersistedSettings) {
    fontFamily.value = s.fontFamily
    fontSize.value = s.fontSize
    editorFontName.value = s.editorFontName
    editorFontSize.value = s.editorFontSize
    uiFontFamily.value = s.uiFontFamily
    uiFontSize.value = s.uiFontSize
    colorSchemeName.value = s.colorSchemeName
    themeMode.value = s.themeMode
    editorThemeName.value = s.editorThemeName
    editorMinimap.value = s.editorMinimap
    editorWordWrap.value = s.editorWordWrap
    editorInlineBlame.value = s.editorInlineBlame
    diffWordWrap.value = s.diffWordWrap
    gitLogView.value = s.gitLogView
    shortcutPreset.value = s.shortcutPreset
    sqlDialect.value = s.sqlDialect
    editorMaxFileSizeMb.value = s.editorMaxFileSizeMb
    csvPageSize.value = s.csvPageSize
    registerDirectory.value = s.registerDirectory
    editorOpenIn.value = s.editorOpenIn
    tabAddOpens.value = s.tabAddOpens
    autoSave.value = s.autoSave
    autoSaveDelay.value = s.autoSaveDelay
    editorTabSize.value = s.editorTabSize
    previewSmoothScroll.value = s.previewSmoothScroll
    terminalCopyOnSelectMode.value = s.terminalCopyOnSelectMode
    terminalRightClickPaste.value = s.terminalRightClickPaste
    terminalAgentButton.value = s.terminalAgentButton
    terminalPromptButton.value = s.terminalPromptButton
    terminalHelpButton.value = s.terminalHelpButton
    terminalPathLinks.value = s.terminalPathLinks
    terminalUrlLinks.value = s.terminalUrlLinks
    terminalBell.value = s.terminalBell
    agentMod.value = s.agentMod
    searchResultView.value = s.searchResultView
    markdownFetchLinkTitle.value = s.markdownFetchLinkTitle
    language.value = s.language
    closeToTray.value = s.closeToTray
    windowBackdrop.value = s.windowBackdrop
    windowOpacity.value = s.windowOpacity
    // 旧 2 本は読まない（`sanitize` が `agentLaunchers` へ畳んである）。
    agentLaunchers.value = s.agentLaunchers
    agentNotify.value = s.agentNotify
    agentNotifyIdle.value = s.agentNotifyIdle
    desktopNotify.value = s.desktopNotify
    liveSessionsDimStale.value = s.liveSessionsDimStale
    dockerComposeConfirm.value = s.dockerComposeConfirm
    issueHiddenLabels.value = s.issueHiddenLabels
    forgeHosts.value = s.forgeHosts
    browserJiraFeatures.value = s.browserJiraFeatures
    agentPrompts.value = s.agentPrompts
    allowedImageHosts.value = s.allowedImageHosts
    allowedUrlHosts.value = s.allowedUrlHosts
    sidebarIcons.value = s.sidebarIcons
    browserBookmarks.value = s.browserBookmarks
    browserSiteRules.value = s.browserSiteRules
    browserJiraColumnColors.value = s.browserJiraColumnColors
  }

  // --- 同期（#403） ---------------------------------------------------------
  // いつ・どこへ同期するかは同期の調停役（`stores/sync.ts`）が持つ。ここに残るのは、
  // マージの結果を受け取る口（`applySyncedSettings`）だけ。
  // True while applying a snapshot received from another window — suppresses
  // re-broadcasting (avoids feedback loops).
  let applyingRemote = false
  let broadcastTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * 同期のマージの結果を反映する。`partial` に無いキー（同期しない種類）は今の値のまま。
   * **普通の変更と同じ経路を通す**（watcher が保存と他のウィンドウへの知らせを行う）。
   * 形の検査と古い形からの移行は `sanitize` が持つ。
   */
  function applySyncedSettings(partial: Record<string, unknown>) {
    applySettings(sanitize({ ...snapshot(), ...partial } as Partial<PersistedSettings>))
  }

  // Broadcast the current settings to every other open Pike window (debounced).
  function scheduleBroadcast() {
    if (applyingRemote) return
    if (broadcastTimer) clearTimeout(broadcastTimer)
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null
      void emit(SETTINGS_CHANGED_EVENT, { from: windowLabel, payload: snapshot() })
    }, BROADCAST_DEBOUNCE_MS)
  }

  // Apply a snapshot pushed from another window without echoing it back out.
  async function applyRemoteSettings(payload: PersistedSettings) {
    applyingRemote = true
    applySettings(sanitize(payload))
    await nextTick() // let change-watchers flush while the broadcast is suppressed
    applyingRemote = false
    persist() // mirror into this window's localStorage too
  }

  listen<{ from: string; payload: PersistedSettings }>(SETTINGS_CHANGED_EVENT, (event) => {
    if (event.payload.from === windowLabel) return // ignore our own broadcast
    void applyRemoteSettings(event.payload.payload)
  })

  function onSettingsChanged() {
    persist()
    scheduleBroadcast()
  }

  function applyDarkMode() {
    document.documentElement.setAttribute('data-theme', darkMode.value ? 'dark' : 'light')
  }

  /**
   * WebView のカラースキーム（`prefers-color-scheme`）とネイティブのタイトルバーを app の
   * テーマに追従させる。これでマニュアルプレビューの `<picture>` 等が OS ではなく Pike の
   * テーマに従い、タイトルバーの明暗も app と揃う。
   *
   * **追従モードでは null を渡すこと（#310）。** 明示的に 'dark' / 'light' を指定すると
   * 以後 OS 側の変更イベントが届かなくなる（`onThemeChanged` が発火しない）ので、監視を
   * Tauri 自身に委ねる。
   *
   * **キーは `themeMode` で、解決結果ではない。** 解決結果を見ると「OS がダークの状態で
   * ダーク → システムに切り替える」ような、値が動かないモード変更で pin を外し損ねる。
   * それが起きると、そのセッションのあいだ追従が死んだままになる。逆に OS 側の変更で
   * 呼び直す必要は無い（追従中は null のままでよい）ので、`darkMode` をキーに含めない。
   */
  function applyThemePin() {
    // `themeMode` は 'system' 以外なら 'dark' | 'light' に narrowing され、そのまま渡せる。
    // **解決結果を経由しないこと**: 同値ではあるが、この関数が `themeMode` だけの関数だと
    // いうことがコードから読めなくなる。追従へ戻すときの OS の読み直しは
    // `setWebviewTheme` の中（呼び出し側の手順にすると繋ぎ忘れが型で拾えない）。
    void setWebviewTheme(themeMode.value === 'system' ? null : themeMode.value)
  }

  watch(
    [
      fontFamily,
      fontSize,
      editorFontName,
      editorFontSize,
      uiFontFamily,
      uiFontSize,
      colorSchemeName,
      // 永続化・同期・ブロードキャストの対象は**選ばれたモード**（#310）。解決結果の
      // `darkMode` は computed なので、ここに置くと OS の切り替えで書き込みが走る。
      themeMode,
      editorThemeName,
      editorMinimap,
      editorWordWrap,
      editorInlineBlame,
      diffWordWrap,
      gitLogView,
      shortcutPreset,
      sqlDialect,
      editorMaxFileSizeMb,
      csvPageSize,
      registerDirectory,
      editorOpenIn,
      tabAddOpens,
      autoSave,
      autoSaveDelay,
      editorTabSize,
      previewSmoothScroll,
      terminalCopyOnSelectMode,
      terminalRightClickPaste,
      terminalAgentButton,
      terminalPromptButton,
      terminalHelpButton,
      terminalPathLinks,
      terminalUrlLinks,
      terminalBell,
      agentMod,
      searchResultView,
      markdownFetchLinkTitle,
      language,
      closeToTray,
      windowBackdrop,
      windowOpacity,
      agentNotify,
      agentNotifyIdle,
      desktopNotify,
      liveSessionsDimStale,
      dockerComposeConfirm,
      issueHiddenLabels,
      browserJiraFeatures,
    ],
    onSettingsChanged,
  )
  // agentLaunchers / agentPrompts are arrays — deep-watch so in-place edits persist too.
  // **deep が要る**（#275）: 並べ替えも目のトグルも入力欄の編集も配列の中身を書き換えるので、
  // 浅い watch では発火せず、既定の起動行の変更が保存も同期もされない。
  watch(agentLaunchers, onSettingsChanged, { deep: true })
  watch(agentPrompts, onSettingsChanged, { deep: true })
  watch(allowedImageHosts, onSettingsChanged)
  watch(allowedUrlHosts, onSettingsChanged)
  watch(forgeHosts, onSettingsChanged)
  watch(sidebarIcons, onSettingsChanged)
  watch(browserBookmarks, onSettingsChanged)
  watch(browserSiteRules, onSettingsChanged, { deep: true })
  // 表は丸ごと差し替える（`patchJiraColumnColors`）ので浅い watch でよい。
  watch(browserJiraColumnColors, onSettingsChanged)
  // キーの割り当ての正本は `lib/shortcuts.ts`（ストアを import できないので、値はこちらから
  // 流し込む）。**`immediate` が要る**: 起動直後に保存済みのプリセットへ揃わないと、
  // 最初の 1 回だけ既定のキーで動く。
  watch(shortcutPreset, (v) => setShortcutPreset(v), { immediate: true })
  // 同じ理由で `lib/fileType.ts` にも流し込む（#358）。**`immediate` が要る**: 起動直後に
  // 揃わないと、復元したタブが最初の 1 回だけ標準 SQL で開く。
  watch(sqlDialect, (v) => setSqlDialect(v), { immediate: true })
  // 自前ホストの対応付けも同じく流し込む（#541。`lib/forge.ts` はストアから import されるので、
  // あちらからは読めない）。`immediate` が要る: 起動直後のステータスバーと issue パネルが使う。
  watch(forgeHosts, (v) => setForgeHosts(v), { immediate: true })
  // `data-theme` は解決結果に、pin はモードに追従する（キーが違う理由は `applyThemePin`）。
  watch(darkMode, applyDarkMode, { immediate: true })
  watch(themeMode, applyThemePin, { immediate: true })
  watch([uiFontFamily, uiFontSize], applyUiAppearance, { immediate: true })

  return {
    fontFamily,
    fontName,
    fontSize,
    editorFontName,
    editorFontSize,
    uiFontFamily,
    uiFontSize,
    uiFontFamilyCss,
    uiZoom,
    availableUiFonts,
    loadAvailableUiFonts,
    colorSchemeName,
    colorScheme,
    autoColorSchemeName,
    themeMode,
    darkMode,
    editorThemeName,
    effectiveEditorThemeName,
    autoEditorThemeName,
    editorMinimap,
    editorWordWrap,
    editorInlineBlame,
    diffWordWrap,
    gitLogView,
    shortcutPreset,
    sqlDialect,
    editorMaxFileSizeMb,
    csvPageSize,
    registerDirectory,
    editorOpenIn,
    tabAddOpens,
    autoSave,
    autoSaveDelay,
    editorTabSize,
    previewSmoothScroll,
    xtermTheme,
    terminalCopyOnSelectMode,
    terminalRightClickPaste,
    terminalAgentButton,
    terminalPromptButton,
    terminalHelpButton,
    terminalPathLinks,
    terminalUrlLinks,
    terminalBell,
    agentMod,
    searchResultView,
    markdownFetchLinkTitle,
    language,
    closeToTray,
    windowBackdrop,
    windowOpacity,
    statusBarDate,
    statusBarTime,
    statusBarPower,
    worktreeLocation,
    worktreeLocationFor,
    surfaceAlpha,
    terminalSurfaceBg,
    agentLaunchers,
    agentNotify,
    agentNotifyIdle,
    desktopNotify,
    liveSessionsDimStale,
    dockerComposeConfirm,
    issueHiddenLabels,
    forgeHosts,
    browserJiraFeatures,
    agentPrompts,
    allowedImageHosts,
    allowImageHost,
    forgetImageHost,
    allowedUrlHosts,
    allowUrlHost,
    forgetUrlHost,
    sidebarIcons,
    setSidebarIconHidden,
    setSidebarIconSide,
    sidebarIconSide,
    moveSidebarIcon,
    resetSidebarIcons,
    browserBookmarks,
    isBookmarked,
    addBookmark,
    removeBookmark,
    renameBookmark,
    moveBookmark,
    browserSiteRules,
    browserJiraColumnColors,
    patchJiraColumnColors,
    addSiteRule,
    removeSiteRule,
    siteRuleForHost,
    globalShell,
    projectBase,
    deletedProjects,
    recordDeletedProject,
    forgetDeletedProject,
    rememberTransientRoot,
    forgetTransientRoot,
    skipsRegisterPrompt,
    shellProfiles,
    syncShellProfiles,
    windowsShellOptions,
    defaultWindowsShellKind,
    visibleWslDistros,
    menuShells,
    availableFonts,
    loadAvailableFonts,
    setFontByName,
    cycleThemeMode,
    snapshot,
    applySyncedSettings,
  }
})

// Make the store HMR-friendly: without this, editing this file during `vite dev`
// hot-swaps the module but Pinia keeps the *old* store instance, so newly-added
// state (e.g. editorFontName) reads as undefined and writes go nowhere until a
// full reload. acceptHMRUpdate swaps the running store in place instead.
if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useSettingsStore, import.meta.hot))
}
