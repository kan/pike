import { invoke as tauriInvoke } from '@tauri-apps/api/core'
import type { AgentSession } from '../types/agentSession'
import type { AgentUsage } from '../types/agentUsage'
import type { CiAction, CiConfigs, CiJob, CiListResult, CiProvider } from '../types/ci'
import type {
  DbContainerDefaults,
  DbDumpFormat,
  DbEngine,
  DbExec,
  DbProbe,
  DbResult,
  DbRowEdit,
  DbRows,
  DbTarget,
  RedisKey,
  RedisKeyList,
  RedisProbe,
  RedisValue,
} from '../types/db'
import type { DiagnosticsResult } from '../types/diagnostics'
import type { ComposeProject, ContainerListResult, TunnelInfo } from '../types/docker'
import type {
  FetchOption,
  FileLinkInfo,
  GitBlame,
  GitBranches,
  GitFileChange,
  GitLogEntry,
  GitNetworkResult,
  GitStatusResult,
  GitWorktree,
  GitWorktreeAdded,
  GitWorktreeRemoved,
  PullOption,
  PushOption,
  UnpushedFiles,
} from '../types/git'
import type {
  IssueAction,
  IssueDetail,
  IssueForge,
  IssueKind,
  IssueListResult,
  MergeMethod,
  PrStatus,
} from '../types/issues'
import type { LiveSessionList } from '../types/liveSession'
import type { ProjectConfig } from '../types/project'
import type { ReplaceFileEdit, ReplaceOutcome, SearchBackendInfo, SearchOptions, SearchResult } from '../types/search'
import type { MenuAction, MenuShell, ShellType } from '../types/tab'
import type { LogLevel } from './errorLog'
import type { BusyState } from './idleRelease'
import type { VueChoice, VueInputs, VueVariant } from './vuePreview'

// invoke の唯一のチョークポイント。E2E 撮影ビルド (#142) では、パネルへ決定的な
// ダミーデータを与えるため window.__wdio_mocks__（@wdio/tauri-service が
// browser.tauri.mock で設定）にモックがあればそれを返す。Tauri v2 は
// __TAURI_INTERNALS__.invoke を凍結していて monkey-patch できないため、ここで
// 明示的に分岐する。通常ビルドでは __PIKE_E2E__ が false 定数となり、この分岐ごと
// Rollup が除去する（本番は素の tauriInvoke のまま）。
const invoke: typeof tauriInvoke = __PIKE_E2E__
  ? (((cmd: string, args?: Record<string, unknown>) => {
      const fn = (window as unknown as { __wdio_mocks__?: Record<string, unknown> }).__wdio_mocks__?.[cmd]
      if (typeof fn === 'function') {
        return Promise.resolve((fn as (a?: unknown) => unknown)(args))
      }
      return tauriInvoke(cmd, args)
    }) as typeof tauriInvoke)
  : tauriInvoke

// PTY

export interface PtySpawnResult {
  id: string
}

/**
 * シェルを起動する。**`id` は呼ぶ側が決め（`crypto.randomUUID()`）、呼ぶ前に
 * `ptyRouter.register(id, …)` を済ませておく**（#459）。出力はこの呼び出しが戻る前から届く。
 */
export async function ptySpawn(
  id: string,
  cols: number,
  rows: number,
  opts?: { cwd?: string; shell?: ShellType; agentMod?: boolean; attach?: string },
): Promise<void> {
  await invoke<PtySpawnResult>('pty_spawn', {
    id,
    cols,
    rows,
    cwd: opts?.cwd ?? null,
    shell: opts?.shell ?? null,
    // 同梱の Claude Code の mod を読み込ませるか（#437）。設定を持つのはフロント。
    agentMod: opts?.agentMod ?? false,
    // 裏のセッションに画面をつなぐタブなら、その id（`TerminalTab.attachId`）。
    attach: opts?.attach ?? null,
  })
}

export async function ptySpawnTmux(sessionName: string, cols: number, rows: number): Promise<PtySpawnResult> {
  return invoke<PtySpawnResult>('pty_spawn_tmux', { sessionName, cols, rows })
}

export async function ptyWrite(id: string, data: string): Promise<void> {
  return invoke('pty_write', { id, data })
}

/**
 * Inject text into a PTY via bracketed paste (no trailing CR), so multi-line
 * content arrives as one input that the foreground program (a shell, or an agent
 * like `claude`) does not submit until the user presses Enter.
 */
export async function ptyPasteText(id: string, text: string): Promise<void> {
  return ptyWrite(id, `\x1b[200~${text}\x1b[201~`)
}

export async function ptyResize(id: string, cols: number, rows: number): Promise<void> {
  return invoke('pty_resize', { id, cols, rows })
}

export async function ptyKill(id: string): Promise<void> {
  return invoke('pty_kill', { id })
}

/**
 * 出力を送るのをやめて預からせる（#469。プロジェクトを別のウィンドウへ移す前）。
 * **直に呼ばず `ptyRouter.hold` を通すこと**: あちらが、預かり始めた印（`pty_held`）まで待つ。
 */
export async function ptyHold(ids: string[]): Promise<void> {
  return invoke('pty_hold', { ids })
}

/** 預からせていた出力を流して再開する（#469）。預かっていなければ何もしない。 */
export async function ptyResume(id: string): Promise<void> {
  return invoke('pty_resume', { id })
}

/**
 * Whether a process other than the shell itself is running in this terminal.
 * Backs the confirmation shown before closing a tab that would kill it (#178).
 */
export async function ptyIsBusy(id: string): Promise<boolean> {
  return invoke<boolean>('pty_is_busy', { id })
}

/**
 * 渡したターミナルのそれぞれの状態（#741）。`ptyIsBusy` と違い、判定できなかったものを
 * `unknown` で分けて返す（保持しているプロジェクトの一括解除が使う）。並びは `ids` と同じ。
 */
export async function ptyBusyStates(ids: string[]): Promise<BusyState[]> {
  return invoke<BusyState[]>('pty_busy_states', { ids })
}

/**
 * How many terminals are busy across all windows. The exit path needs this
 * because quitting kills every window's PTYs, not just the caller's (#178).
 */
export async function ptyBusyCount(): Promise<number> {
  return invoke<number>('pty_busy_count')
}

/** Quit Pike. Called after the exit confirmation (#178). */
export async function appExit(): Promise<void> {
  return invoke('app_exit')
}

/**
 * Whether closing this window would quit Pike (nothing else is left to keep it
 * running). True makes the close confirmation count every window's terminals
 * instead of just this window's tabs (#202).
 */
export async function windowCloseQuitsApp(): Promise<boolean> {
  return invoke<boolean>('window_close_quits_app')
}

/**
 * このウィンドウを前に出す（トレイのヒント通知）。
 *
 * **`getCurrentWindow().show()` を直に呼ばないこと。** 理由は Rust 側の `window_restore` の
 * doc が正本（要点は、論理的に閉じた main のフラグを落とすのがあちらだけなので、素の show
 * だと次のウィンドウ close でアプリごと終了しうる。加えて `show` は
 * `core:window:default` に無いので、permission エラーで無言に失敗する）。
 */
export async function windowRestore(): Promise<void> {
  return invoke<void>('window_restore')
}

/**
 * タスクバーのボタンを点滅させて、このウィンドウに用があることを知らせる（#265）。
 *
 * 止めるのは OS の仕事で、ウィンドウがアクティブになれば消える。**デスクトップ通知
 * （`toastNotify`）と並べて使う**: あちらを見逃してもタスクバーに残る。
 */
export async function windowFlash(): Promise<void> {
  return invoke<void>('window_flash')
}

/**
 * デスクトップ通知を 1 件出す（#318、Windows のみ）。**押すとその知らせの出どころへ
 * 連れて行く**（#334）。
 *
 * **宛先はウィンドウではなく `pty` と `project`。** 押されるのは通知センターから数時間後
 * でもよく、そのころ Pike が走っていないことすらある（Windows が `pike://` で起こし直す）。
 * 判断の正本は Rust 側の `toast/activation.rs` の doc。
 *
 * **`lib/notify.ts` の経路とは別物。** あちらは押せない知らせ（トレイのヒント）用。
 */
export async function toastNotify(pty: string, project: string | null, title: string, body: string): Promise<void> {
  return invoke<void>('toast_notify', { pty, project, title, body })
}

export async function ptyGetCwd(id: string): Promise<string | null> {
  return invoke<string | null>('pty_get_cwd', { id })
}

// Environment detection

export async function detectWslDistros(): Promise<string[]> {
  return invoke<string[]>('detect_wsl_distros')
}

/** WSL が応答するかを確かめさせる（#769）。応答が無ければ `wsl_unresponsive` が届く。 */
export async function wslCheck(distro: string | null): Promise<void> {
  return invoke('wsl_check', { distro })
}

/** `wsl --shutdown` で再起動する（#769）。すぐ戻り、経過は `wsl_restart` で全ウィンドウに届く。 */
export async function wslRestart(distro: string | null): Promise<void> {
  return invoke('wsl_restart', { distro })
}

// Project — last project persistence

/** 前回開いていたウィンドウ 1 つぶん（#264）。`held` は保持していたプロジェクト。 */
export interface WindowSession {
  shown: string
  held: string[]
}

export async function projectGetLast(): Promise<WindowSession[]> {
  return invoke<WindowSession[]>('project_get_last')
}

export async function projectAddOpen(id: string): Promise<void> {
  return invoke('project_add_open', { id })
}

/**
 * このウィンドウがタブを保持しているプロジェクトを backend に伝える（#264）。
 * ジャンプリストや `pike <dir>` からの解決が、保持しているウィンドウを見つけられるように。
 */
export async function projectSetParked(ids: string[]): Promise<void> {
  return invoke('project_set_parked', { ids })
}

/**
 * このウィンドウが見せているプロジェクトと、保持しているもの（#264）。main / グローバル
 * ウィンドウでは null。不透明なラベルを解釈する代わりにこれを引く。
 */
export async function projectForWindow(): Promise<WindowSession | null> {
  return invoke<WindowSession | null>('project_for_window')
}

/** プロジェクトを見せている他のウィンドウ 1 つ（#469 の移動先の候補）。 */
export interface ProjectWindow extends WindowSession {
  label: string
}

/** このウィンドウ以外の、プロジェクトを見せているウィンドウ（#469）。 */
export async function projectWindowList(): Promise<ProjectWindow[]> {
  return invoke<ProjectWindow[]>('project_window_list')
}

/** `ids` のうち、このウィンドウ以外が持っている（見せているか保持している）もの（#752）。 */
export async function projectHeldElsewhere(ids: string[]): Promise<string[]> {
  return invoke<string[]>('project_held_elsewhere', { ids })
}

/**
 * プロジェクトを別のウィンドウへ移す（#469）。`target` はウィンドウのラベルで、null なら
 * 新しいウィンドウ。`payload` は移動先のフロントが `projectTakeMoved` で受け取る。
 * **呼ぶのは `stores/project.ts` の `moveProject` だけ**（前後の段取りがあちらにある）。
 */
export async function projectMoveToWindow(
  projectId: string,
  target: string | null,
  ptyIds: string[],
  payload: unknown,
): Promise<void> {
  return invoke('project_move_to_window', { projectId, target, ptyIds, payload })
}

/** このウィンドウへ移ってきたプロジェクトの荷物を受け取る（#469）。届いた順。 */
export async function projectTakeMoved<T>(): Promise<T[]> {
  return invoke<T[]>('project_take_moved')
}

/** Focus the window already showing this project, if any; returns whether one
 *  was found. When false, the caller switches its own window in place. */
export async function focusProjectWindow(projectId: string): Promise<boolean> {
  return invoke('focus_project_window', { projectId })
}

/**
 * 裏のセッションに画面をつないだターミナルがどれかのウィンドウにあれば、そのウィンドウを前に出して
 * タブを選ばせる（#809）。無ければ `false`。
 */
export async function revealAttachedTerminal(attachId: string): Promise<boolean> {
  return invoke('reveal_attached_terminal', { attachId })
}

// Project — CRUD

export async function projectList(): Promise<ProjectConfig[]> {
  return invoke<ProjectConfig[]>('project_list')
}

export async function projectGet(id: string): Promise<ProjectConfig> {
  return invoke<ProjectConfig>('project_get', { id })
}

export async function projectCreate(config: ProjectConfig): Promise<ProjectConfig> {
  return invoke<ProjectConfig>('project_create', { config })
}

export async function projectUpdate(config: ProjectConfig): Promise<void> {
  return invoke('project_update', { config })
}

/**
 * プロジェクトの id を付け替える（#463）。`config` は付け替えたあとの中身。どれかの
 * ウィンドウが持っているあいだは付け替えず、false を返す。
 */
export async function projectRename(oldId: string, config: ProjectConfig): Promise<boolean> {
  return invoke('project_rename', { oldId, config })
}

export async function projectDelete(id: string): Promise<void> {
  return invoke('project_delete', { id })
}

// Project — transient (#230): a directory opened without registering it. The
// config lives in backend memory only and dies with the window showing it.

/** Register a transient project for `path` and return it. Binding it to a
 *  window is a separate step (`projectTransientBind` here, `openProjectWindow`
 *  for a new one). */
export async function projectTransientCreate(path: string, distro?: string | null): Promise<ProjectConfig> {
  return invoke<ProjectConfig>('project_transient_create', { path, distro: distro ?? null })
}

/** The transient project for `id`, or null when the id names a registered one. */
export async function projectTransientGet(id: string): Promise<ProjectConfig | null> {
  return invoke<ProjectConfig | null>('project_transient_get', { id })
}

/** Point this window at a transient project — `projectAddOpen` minus the open
 *  list write, which a transient project must never enter. */
export async function projectTransientBind(id: string): Promise<void> {
  return invoke('project_transient_bind', { id })
}

/** Forget the transient entry, after its config has been written to disk. */
export async function projectTransientDrop(id: string): Promise<void> {
  return invoke('project_transient_drop', { id })
}

/**
 * Rebuild the shell-integration menus — the taskbar jump list (#160) and the
 * system-tray menu (#161). `lang` is the current UI locale so labels follow it.
 * Reads the project list once on the Rust side and feeds both. `shells` is the
 * visible shell list — both menus offer one terminal entry per shell (#240).
 * `actions` is the macOS menu bar spec (#254): labels come from the frontend i18n
 * and accelerators from `keyBindings`, so Rust keeps no copy of either.
 * Best-effort — never blocks project operations if a menu can't be built.
 */
export async function menusRefresh(lang: string, shells: MenuShell[], actions: MenuAction[]): Promise<void> {
  return invoke('menus_refresh', { lang, shells, actions })
}

/**
 * Update the tray tooltip (issue #161) with a formatted usage summary. Rust puts
 * the app name in front of it, so pass only the usage half (empty for none).
 */
export async function traySetTooltip(detail: string): Promise<void> {
  return invoke('tray_set_tooltip', { detail })
}

/**
 * Sync the close-to-tray setting (issue #161). When disabled, closing the main
 * window exits Pike instead of minimizing it to the tray.
 */
export async function traySetCloseToTray(enabled: boolean): Promise<void> {
  return invoke('tray_set_close_to_tray', { enabled })
}

/**
 * Apply the window backdrop for background transparency (issue #162), to the
 * calling window. `kind` is 'none' | 'transparent' | 'acrylic'. `baseRgb` is the
 * theme's opaque surface color as CSS components (`"30 30 30"`), used as the
 * webview's default background in the opaque mode so there is no flash of the
 * wrong color while loading or resizing.
 */
export async function windowSetBackdrop(kind: string, baseRgb: string): Promise<void> {
  return invoke('window_set_backdrop', { kind, baseRgb })
}

export async function projectGroupsList(): Promise<string[]> {
  return invoke<string[]>('project_groups_list')
}

export async function projectGroupsSave(groups: string[]): Promise<void> {
  return invoke('project_groups_save', { groups })
}

// Filesystem

export interface FsEntry {
  name: string
  isDir: boolean
  /** IGNORED_DIRS のディレクトリ（node_modules 等）: 淡色・歯車アイコン。展開はできるが監視・検索の対象外 */
  ignored: boolean
  /** .gitignore にマッチ（ファイル/ディレクトリ両方）。色分け用。 */
  gitignored: boolean
}

/** checkGitignore: git リポジトリのときのみ true を渡す（非 git での無駄な git 実行を避ける）。 */
export async function fsListDir(shell: ShellType, path: string, checkGitignore = false): Promise<FsEntry[]> {
  return invoke<FsEntry[]>('fs_list_dir', { shell, path, checkGitignore })
}

export interface FileReadResult {
  content: string
  encoding: string
  /** True when the file does not exist yet: opened as a blank new file
   *  (vim-like); the first save creates it. */
  isNew: boolean
  /** `maxBytes` を超えていたときのバイト数（#362）。このとき `content` は空。 */
  tooLarge?: number
}

/**
 * パスを OS に開かせる。**ディレクトリならエクスプローラー / Finder、ファイルなら関連付けられた
 * アプリ**で開く（#362 の「関連付けられたアプリで開く」もこれ）。
 */
export async function fsOpenInExplorer(shell: ShellType, path: string): Promise<void> {
  return invoke('fs_open_in_explorer', { shell, path })
}

/** ファイルを選んだ状態でエクスプローラー / Finder を開く（#362）。 */
export async function fsRevealInExplorer(shell: ShellType, path: string): Promise<void> {
  return invoke('fs_reveal_in_explorer', { shell, path })
}

/**
 * `maxBytes` を渡すと、上限を超えたファイルはエラーではなく `tooLarge`（バイト数）付きの結果で
 * 返る（#362。`allowMissing` と `isNew` と同じ形）。渡さなければ従来どおり 2MB でエラーになる。
 */
export async function fsReadFile(
  shell: ShellType,
  path: string,
  encoding?: string,
  options?: { allowMissing?: boolean; maxBytes?: number },
): Promise<FileReadResult> {
  return invoke<FileReadResult>('fs_read_file', {
    shell,
    path,
    encoding: encoding ?? null,
    allowMissing: options?.allowMissing ?? null,
    maxBytes: options?.maxBytes ?? null,
  })
}

/** 部分読み込みの 1 回ぶん（#362）。`nextOffset >= totalSize` なら末尾まで読んだ。 */
export interface FileChunk {
  content: string
  encoding: string
  nextOffset: number
  totalSize: number
}

export async function fsReadFileChunk(
  shell: ShellType,
  path: string,
  offset: number,
  len: number,
  encoding?: string,
): Promise<FileChunk> {
  return invoke<FileChunk>('fs_read_file_chunk', { shell, path, offset, len, encoding: encoding ?? null })
}

// ── 大きなファイルビューア（#630、Rust の `fs/large.rs`） ──

export interface LargeFileInfo {
  id: string
  size: number
  /** StatusBar で指定できる文字コード（Rust の `VIEWER_ENCODINGS`）。今の文字コードは `LargeFileStatus`。 */
  encodings: string[]
}

export interface LargeFileStatus {
  /** 文書の行数（編集していなければ、索引を作り終えた範囲の行数）。 */
  lines: number
  size: number
  scanned: number
  done: boolean
  error: string | null
  /** 保存したときから変わっているか。 */
  dirty: boolean
  canUndo: boolean
  canRedo: boolean
  saving: boolean
  saveWritten: number
  saveTotal: number
  /** 今の文字コード（指定して開き直す・変えて保存するで替わる）。 */
  encoding: string
  lineEnding: 'LF' | 'CRLF'
}

export interface LargeLines {
  lines: string[]
  /** 長すぎて切った行（`lines` の中の位置）。 */
  cut: number[]
}

export interface LargeMatch {
  line: number
  /** 行頭からの位置（UTF-16 の単位）。 */
  col: number
  len: number
  byte: number
  byteEnd: number
}

export interface LargeCount {
  count: number
  truncated: boolean
}

export type LargeRefreshKind = 'unchanged' | 'appended' | 'reset'

export async function largeFileOpen(shell: ShellType, path: string): Promise<LargeFileInfo> {
  return invoke<LargeFileInfo>('large_file_open', { shell, path })
}

export async function largeFileStatus(id: string): Promise<LargeFileStatus> {
  return invoke<LargeFileStatus>('large_file_status', { id })
}

export async function largeFileLines(id: string, start: number, count: number): Promise<LargeLines> {
  return invoke<LargeLines>('large_file_lines', { id, start, count })
}

/**
 * 次（`backward` なら前）の一致。起点は文書の行 `fromLine` の中の `fromByte`（前回の一致の
 * `byte` / `byteEnd`。無ければ行頭）。
 */
export async function largeFileFind(
  id: string,
  query: string,
  caseSensitive: boolean,
  fromLine: number,
  fromByte: number | null,
  backward: boolean,
): Promise<LargeMatch | null> {
  return invoke<LargeMatch | null>('large_file_find', { id, query, caseSensitive, fromLine, fromByte, backward })
}

/** 一致の数。後から始めた検索に止められたら `null`。 */
export async function largeFileCount(id: string, query: string, caseSensitive: boolean): Promise<LargeCount | null> {
  return invoke<LargeCount | null>('large_file_count', { id, query, caseSensitive })
}

export async function largeFileRefresh(id: string): Promise<LargeRefreshKind> {
  return invoke<LargeRefreshKind>('large_file_refresh', { id })
}

export async function largeFileClose(id: string): Promise<void> {
  return invoke('large_file_close', { id })
}

/** 検索結果の一覧の 1 件。位置は `LargeMatch` と同じで、文脈は一致の前・一致・後ろ。 */
export interface LargeHit extends LargeMatch {
  before: string
  text: string
  after: string
}

export interface LargeHits {
  /** 前の問い合わせから後に見つけた一致（1 回に最大 2,000 件。Rust の `HITS_PER_POLL`）。 */
  hits: LargeHit[]
  /** これまでに見つけた数。 */
  total: number
  done: boolean
  /** 上限（Rust の `MAX_HITS`）で打ち切った。 */
  truncated: boolean
  error: string | null
}

/** 検索結果の一覧を裏で作り始め、世代を返す。前の検索は止まる。 */
export async function largeFileSearchStart(id: string, query: string, caseSensitive: boolean): Promise<number> {
  return invoke<number>('large_file_search_start', { id, query, caseSensitive })
}

/**
 * 一覧のうち、まだ受け取っていない分（受け取った分は Rust が手放す）。世代が違えば（新しい検索に
 * 置き換わった）空で `done`。
 */
export async function largeFileSearchPoll(id: string, generation: number): Promise<LargeHits> {
  return invoke<LargeHits>('large_file_search_poll', { id, generation })
}

/** 世代 `generation` の一覧がまだ今の一覧なら止める（後から始まった一覧は巻き込まない）。 */
export async function largeFileSearchStop(id: string, generation: number): Promise<void> {
  return invoke('large_file_search_stop', { id, generation })
}

/** 文書の行 `start` から `delete` 行を `insert` の行で置き換える。 */
export async function largeFileEdit(
  id: string,
  start: number,
  deleteCount: number,
  insert: string[],
): Promise<LargeFileStatus> {
  return invoke<LargeFileStatus>('large_file_edit', { id, start, delete: deleteCount, insert })
}

export async function largeFileUndo(id: string): Promise<LargeFileStatus> {
  return invoke<LargeFileStatus>('large_file_undo', { id })
}

export async function largeFileRedo(id: string): Promise<LargeFileStatus> {
  return invoke<LargeFileStatus>('large_file_redo', { id })
}

/**
 * 保存する（一時ファイルへ書いて置き換える）。終わるまで戻らない。進み具合は `largeFileStatus`。
 * `encoding` を渡すと、その文字コードに変換して書く。
 */
export async function largeFileSave(id: string, encoding?: string): Promise<void> {
  return invoke('large_file_save', { id, encoding: encoding ?? null })
}

export interface LargeCopy {
  /** 行を `\n` でつないだ中身。上限（Rust の `MAX_COPY_BYTES`）を超えたら `null`。 */
  text: string | null
  /** 選んだ範囲の大きさ（バイト）。 */
  bytes: number
  limit: number
  /** 行数を数えている途中だったので組み立てなかった（`text` は `null`）。 */
  indexing: boolean
}

/** 文書の行 `start` から `count` 行の中身（コピー）。編集を反映した今の文書から Rust が作る。 */
export async function largeFileCopy(id: string, start: number, count: number): Promise<LargeCopy> {
  return invoke<LargeCopy>('large_file_copy', { id, start, count })
}

/** 指定した文字コードで読み直す（索引と未保存の編集は残る）。扱えない文字コードは断られる。 */
export async function largeFileSetEncoding(id: string, encoding: string): Promise<LargeFileStatus> {
  return invoke<LargeFileStatus>('large_file_set_encoding', { id, encoding })
}

export async function fsWriteFile(shell: ShellType, path: string, content: string, encoding?: string): Promise<void> {
  return invoke('fs_write_file', { shell, path, content, encoding: encoding ?? null })
}

export async function fsReadFileBase64(shell: ShellType, path: string): Promise<string> {
  return invoke<string>('fs_read_file_base64', { shell, path })
}

export async function fsRename(shell: ShellType, oldPath: string, newPath: string): Promise<void> {
  return invoke('fs_rename', { shell, oldPath, newPath })
}

export async function fsDelete(shell: ShellType, path: string): Promise<void> {
  return invoke('fs_delete', { shell, path })
}

export async function fsCopy(shell: ShellType, source: string, dest: string): Promise<void> {
  return invoke('fs_copy', { shell, source, dest })
}

/**
 * Copy one file's contents into `dest`, without its NTFS alternate data
 * streams — see `fs_import_file`. Use this to bring an outside file in;
 * `fsCopy` is for moving files around inside one tree.
 */
export async function fsImportFile(shell: ShellType, source: string, dest: string): Promise<void> {
  return invoke('fs_import_file', { shell, source, dest })
}

export async function fsCreateFile(shell: ShellType, path: string): Promise<void> {
  return invoke('fs_create_file', { shell, path })
}

export async function fsCreateDir(shell: ShellType, path: string): Promise<void> {
  return invoke('fs_create_dir', { shell, path })
}

export async function fsWriteFileBase64(shell: ShellType, path: string, data: string): Promise<void> {
  return invoke('fs_write_file_base64', { shell, path, data })
}

/** ログイン時に Pike を起動するか（#419、Windows のみ）。正本はレジストリ（`autostart.rs`）。 */
export async function autostartGet(): Promise<boolean> {
  return invoke<boolean>('autostart_get')
}

export async function autostartSet(enabled: boolean): Promise<void> {
  return invoke('autostart_set', { enabled })
}

/** そのシェルから見たホームディレクトリ（#419）。WSL は distro の中のパス。分からなければ null。 */
export async function fsHomeDir(shell: ShellType): Promise<string | null> {
  return invoke<string | null>('fs_home_dir', { shell })
}

export async function fsResolveFirstExisting(shell: ShellType, candidates: string[]): Promise<string | null> {
  return invoke<string | null>('fs_resolve_first_existing', { shell, candidates })
}

/** Every candidate that exists as a regular file, in the given order (one round-trip). */
export async function fsExistingPaths(shell: ShellType, candidates: string[]): Promise<string[]> {
  return invoke<string[]>('fs_existing_paths', { shell, candidates })
}

/** Per-path "is this a directory?" for one shell, in a single round-trip. */
export async function fsDirsExist(shell: ShellType, paths: string[]): Promise<boolean[]> {
  return invoke<boolean[]>('fs_dirs_exist', { shell, paths })
}

// Settings sync (external JSON file at a user-chosen host path)

/** Contents of the sync file, or null when there is no file yet. Rejects when a
 *  file exists but cannot be read — the caller must not treat that as empty. */
export async function settingsSyncRead(path: string): Promise<string | null> {
  return invoke<string | null>('settings_sync_read', { path })
}

export async function settingsSyncWrite(path: string, content: string): Promise<void> {
  return invoke('settings_sync_write', { path, content })
}

// 設定の同期の同期先としての GitHub Gist（#403、`src-tauri/src/settings_gist.rs`）。
// 認証は `gh` に任せる。失敗のうち `gh-missing` / `gh-auth` は決まった文字列で来る。

/** どこの `gh` を使うか（ホストか、WSL の distro か）。 */
export type GhPlace = { kind: 'host' } | { kind: 'wsl'; distro: string }

export interface GistInfo {
  id: string
  description: string
  updatedAt: string
}

export interface GistContent {
  /** Gist に同期ファイルがまだ無ければ null。 */
  content: string | null
  /** Gist の版。書く前にこれが変わっていないかを確かめる。 */
  revision: string
  /** 最新の版を作った時刻（ISO 8601）。このマシンが最後に書いた時刻より前なら、古い読み込み。 */
  revisedAt: string
}

export async function syncGistList(place: GhPlace): Promise<GistInfo[]> {
  return invoke<GistInfo[]>('sync_gist_list', { place })
}

export async function syncGistCreate(place: GhPlace, content: string): Promise<string> {
  return invoke<string>('sync_gist_create', { place, content })
}

export async function syncGistRead(place: GhPlace, id: string): Promise<GistContent> {
  return invoke<GistContent>('sync_gist_read', { place, id })
}

/** 最新の版だけを聞く（書く前の確かめ。本文を運ばない）。 */
export async function syncGistRevision(place: GhPlace, id: string): Promise<string> {
  return invoke<string>('sync_gist_revision', { place, id })
}

/** `sync_gist_*` の失敗（`settings_gist.rs` の `GistError`）。 */
export type GistError = { kind: 'ghMissing' } | { kind: 'ghAuth' } | { kind: 'other'; message: string }

/** 書いた版の時刻（`revisedAt`）を返す。 */
export async function syncGistWrite(place: GhPlace, id: string, content: string): Promise<string> {
  return invoke<string>('sync_gist_write', { place, id, content })
}

// Watcher

export async function fsWatchStart(shell: ShellType, root: string): Promise<string> {
  return invoke<string>('fs_watch_start', { shell, root })
}

export async function fsWatchStop(watcherId: string): Promise<void> {
  return invoke('fs_watch_stop', { watcherId })
}

// Git

export async function gitStatus(root: string, shell: ShellType): Promise<GitStatusResult> {
  return invoke<GitStatusResult>('git_status', { root, shell })
}

export async function gitIsRepo(root: string, shell: ShellType): Promise<boolean> {
  return invoke<boolean>('git_is_repo', { root, shell })
}

export async function gitInit(root: string, shell: ShellType): Promise<void> {
  return invoke('git_init', { root, shell })
}

export async function gitLog(root: string, shell: ShellType, count?: number, all?: boolean): Promise<GitLogEntry[]> {
  return invoke<GitLogEntry[]>('git_log', { root, shell, count: count ?? null, all: all ?? null })
}

export async function gitDiff(
  root: string,
  shell: ShellType,
  path: string,
  staged: boolean,
  untracked = false,
  /** `GitFileChange.origPath`（#306）。 */
  origPath: string | null = null,
  /** 空白の違いを無視する（#453。diff タブの切り替え）。 */
  ignoreSpace = false,
): Promise<string> {
  return invoke<string>('git_diff', { root, shell, path, staged, untracked, origPath, ignoreSpace })
}

export async function gitStage(root: string, shell: ShellType, paths: string[]): Promise<void> {
  return invoke('git_stage', { root, shell, paths })
}

export async function gitUnstage(root: string, shell: ShellType, paths: string[]): Promise<void> {
  return invoke('git_unstage', { root, shell, paths })
}

export async function gitDiscardChanges(root: string, shell: ShellType, paths: string[]): Promise<void> {
  return invoke('git_discard_changes', { root, shell, paths })
}

export async function gitCommit(root: string, shell: ShellType, message: string): Promise<void> {
  return invoke('git_commit', { root, shell, message })
}

export async function gitBranchList(root: string, shell: ShellType): Promise<GitBranches> {
  return invoke<GitBranches>('git_branch_list', { root, shell })
}

export async function gitWorktreeList(root: string, shell: ShellType): Promise<GitWorktree[]> {
  return invoke<GitWorktree[]>('git_worktree_list', { root, shell })
}

/**
 * worktree を新しいブランチで作る（#478）。`root` は main の worktree、`include` は持っていく
 * gitignore 済みのファイルのパターン。ブランチや置き場所が既にあるときは `'branch-exists'` /
 * `'path-exists'` で reject する。
 */
export async function gitWorktreeAdd(
  root: string,
  shell: ShellType,
  path: string,
  branch: string,
  base: string,
  include: string[],
): Promise<GitWorktreeAdded> {
  return invoke<GitWorktreeAdded>('git_worktree_add', { root, shell, path, branch, base, include })
}

/**
 * worktree を消す（#478）。`force` は未コミットの変更があっても消す、`locked` は lock を越えて
 * 消す。`branch` を渡すと `git branch -d` も行う（消せなければ `branchKept` に理由が入る）。
 */
export async function gitWorktreeRemove(
  root: string,
  shell: ShellType,
  path: string,
  force: boolean,
  locked: boolean,
  branch: string | null,
): Promise<GitWorktreeRemoved> {
  return invoke<GitWorktreeRemoved>('git_worktree_remove', { root, shell, path, force, locked, branch })
}

export async function gitCheckout(root: string, shell: ShellType, branch: string): Promise<void> {
  return invoke('git_checkout', { root, shell, branch })
}

/** Check out a remote-tracking branch (`origin/foo`) as a local tracking branch. */
export async function gitCheckoutTrack(root: string, shell: ShellType, remoteBranch: string): Promise<void> {
  return invoke('git_checkout_track', { root, shell, remoteBranch })
}

export async function gitCreateBranch(root: string, shell: ShellType, name: string, startPoint: string): Promise<void> {
  return invoke('git_create_branch', { root, shell, name, startPoint })
}

export async function gitRemoteUrl(root: string, shell: ShellType): Promise<string | null> {
  return invoke<string | null>('git_remote_url', { root, shell })
}

/** `gitRemoteUrl` for many roots of one shell, in order (null = no origin). */
export async function gitRemoteUrls(shell: ShellType, roots: string[]): Promise<(string | null)[]> {
  return invoke<(string | null)[]>('git_remote_urls', { shell, roots })
}

/** origin の URL を差し替える（#403）。差し替えてよいかは呼び出し側が決める。 */
export async function gitSetOrigin(root: string, shell: ShellType, url: string): Promise<void> {
  return invoke<void>('git_set_origin', { root, shell, url })
}

export async function gitFetch(root: string, shell: ShellType, options?: FetchOption[]): Promise<GitNetworkResult> {
  return invoke<GitNetworkResult>('git_fetch', { root, shell, options })
}

export async function gitPush(root: string, shell: ShellType, options?: PushOption[]): Promise<GitNetworkResult> {
  return invoke<GitNetworkResult>('git_push', { root, shell, options })
}

export async function gitPull(root: string, shell: ShellType, options?: PullOption[]): Promise<GitNetworkResult> {
  return invoke<GitNetworkResult>('git_pull', { root, shell, options })
}

/**
 * 鍵のパスフレーズを ssh-agent へ預ける（#386）。
 *
 * **これが秘密を運ぶ唯一の IPC。** Rust 側は受け取った値を `ssh-add` の標準入力へ一度
 * 流すだけで、どこにも書かない（`ssh_agent::add_key`）。**呼び出し側も覚えないこと**:
 * 保持するのは agent で、Pike ではない。
 */
export async function gitSshAdd(root: string, shell: ShellType, passphrase: string): Promise<void> {
  return invoke<void>('git_ssh_add', { root, shell, passphrase })
}

/**
 * Raw bytes of a file at a commit, base64-encoded. Needed to open a binary
 * revision (an image) in its viewer — `gitShowFile` returns decoded text.
 */
export async function gitShowFileBase64(root: string, shell: ShellType, hash: string, path: string): Promise<string> {
  return invoke<string>('git_show_file_base64', { root, shell, hash, path })
}

export async function gitShowFiles(root: string, shell: ShellType, hash: string): Promise<GitFileChange[]> {
  return invoke<GitFileChange[]>('git_show_files', { root, shell, hash })
}

export async function gitDiffCommit(
  root: string,
  shell: ShellType,
  hash: string,
  path: string,
  /** 空白の違いを無視する（#453。diff タブの切り替え）。 */
  ignoreSpace = false,
): Promise<string> {
  return invoke<string>('git_diff_commit', { root, shell, hash, path, ignoreSpace })
}

/** 未 push のコミットで変わったファイル（#758）。比べる先が無ければ `null`。 */
export async function gitUnpushedFiles(root: string, shell: ShellType): Promise<UnpushedFiles | null> {
  return invoke<UnpushedFiles | null>('git_unpushed_files', { root, shell })
}

/** 2 つのコミットのあいだの 1 ファイルの差分（#758）。`origPath` はリネームの元の名前。 */
export async function gitDiffRange(
  root: string,
  shell: ShellType,
  base: string,
  head: string,
  path: string,
  origPath: string | null,
  /** 空白の違いを無視する（#453。diff タブの切り替え）。 */
  ignoreSpace = false,
): Promise<string> {
  return invoke<string>('git_diff_range', { root, shell, base, head, path, origPath, ignoreSpace })
}

/** コミット全体の差分（#374）。`parent` は第 1 親（最初のコミットなら `null`）。 */
export async function gitCommitPatch(
  root: string,
  shell: ShellType,
  hash: string,
  parent: string | null,
  /** 空白の違いを無視する（#453）。空白だけが違うファイルは結果から消える。 */
  ignoreSpace = false,
): Promise<{ patch: string; truncated: boolean }> {
  return invoke<{ patch: string; truncated: boolean }>('git_commit_patch', { root, shell, hash, parent, ignoreSpace })
}

/** 作業中の変更の差分（#526）。未追跡のファイルは入らない（`gitDiff` の `untracked` で取る）。 */
export async function gitWorkingPatch(
  root: string,
  shell: ShellType,
  ignoreSpace = false,
): Promise<{ staged: string; unstaged: string; truncated: boolean }> {
  return invoke<{ staged: string; unstaged: string; truncated: boolean }>('git_working_patch', {
    root,
    shell,
    ignoreSpace,
  })
}

export async function gitShowFile(root: string, shell: ShellType, hash: string, path: string): Promise<string> {
  return invoke<string>('git_show_file', { root, shell, hash, path })
}

/** 保存済みのファイルを blame する（#510）。追跡外・repo の外では `null`。 */
export async function gitBlame(root: string, shell: ShellType, path: string): Promise<GitBlame | null> {
  return invoke<GitBlame | null>('git_blame', { root, shell, path })
}

/**
 * ファイルをホスティングサービスで開くための git の情報（#540）。`path` はそのシェルの作法の
 * 絶対パスで、git はファイルのディレクトリで走る（プロジェクトのルートを渡さない）。
 */
export async function gitFileLinkInfo(shell: ShellType, path: string): Promise<FileLinkInfo> {
  return invoke<FileLinkInfo>('git_file_link_info', { shell, path })
}

/** コミット 1 つを `gitLog` と同じ形で引く（#510。blame からコミットタブを開くため）。 */
export async function gitShowCommit(root: string, shell: ShellType, hash: string): Promise<GitLogEntry> {
  return invoke<GitLogEntry>('git_show_commit', { root, shell, hash })
}

export async function gitLogFile(root: string, shell: ShellType, path: string, count?: number): Promise<GitLogEntry[]> {
  return invoke<GitLogEntry[]>('git_log_file', { root, shell, path, count: count ?? null })
}

export async function gitLogFileLines(
  root: string,
  shell: ShellType,
  path: string,
  startLine: number,
  endLine: number,
  count?: number,
): Promise<GitLogEntry[]> {
  return invoke<GitLogEntry[]>('git_log_file_lines', {
    root,
    shell,
    path,
    startLine,
    endLine,
    count: count ?? null,
  })
}

/**
 * ガターのホバーで見せる「消えた行」1 かたまり（#322）。Rust の `RemovedBlock`。
 *
 * `lines` は上限（40 行 / 1 行 200 文字）で切ってあり、`total` が本当の行数。
 */
export interface RemovedBlock {
  /** 新しい側でこのかたまりが現れる行（`modified` の開始、または `deleted` の位置）。 */
  line: number
  lines: string[]
  total: number
}

export interface GitDiffLines {
  added: [number, number][]
  modified: [number, number][]
  deleted: number[]
  removed: RemovedBlock[]
}

export async function gitDiffLines(root: string, shell: ShellType, path: string): Promise<GitDiffLines> {
  return invoke<GitDiffLines>('git_diff_lines', { root, shell, path })
}

export async function gitDiffWorking(root: string, shell: ShellType): Promise<string> {
  return invoke<string>('git_diff_working', { root, shell })
}

// Search

/** `refresh` は覚えた答えを捨てて聞き直す（ripgrep を入れ直したあと）。 */
export async function searchDetectBackend(shell: ShellType, refresh = false): Promise<SearchBackendInfo> {
  return invoke<SearchBackendInfo>('search_detect_backend', { shell, refresh })
}

export async function searchExecute(shell: ShellType, root: string, options: SearchOptions): Promise<SearchResult> {
  return invoke<SearchResult>('search_execute', { shell, root, options })
}

export async function searchReplaceApply(shell: ShellType, edits: ReplaceFileEdit[]): Promise<ReplaceOutcome> {
  return invoke<ReplaceOutcome>('search_replace_apply', { shell, edits })
}

export async function listProjectFiles(shell: ShellType, root: string): Promise<string[]> {
  return invoke<string[]>('list_project_files', { shell, root })
}

// Agents (#275)

/**
 * PATH にあるエージェントの `bin` 名を返す（1 回のシェル起動で全部聞く）。
 * どの名前を聞くかは `lib/agents.ts` の表が決める。
 */
export async function agentDetect(shell: ShellType, root: string, bins: string[]): Promise<string[]> {
  return invoke<string[]>('agent_detect', { shell, root, bins })
}

// pike CLI (#717)

/** シェルにコマンドがあるか（Rust の `types::CommandProbe`）。`unknown` は時間切れなど。 */
export type CommandProbe = 'found' | 'missing' | 'unknown'

/**
 * そのシェルのターミナルから `pike.exe` が見つかるか。答えは Rust がプロセスに 1 つ覚え、
 * `force` で調べ直す。
 */
export async function pikePathCheck(shell: ShellType, force: boolean): Promise<CommandProbe> {
  return invoke<CommandProbe>('pike_path_check', { shell, force })
}

// Issues (#278)

/** そのサービスの CLI（`gh`）が使えるか（#541）。答えは Rust が CLI とシェルの組で覚える。 */
export async function issuesCliAvailable(
  forge: IssueForge,
  shell: ShellType,
  root: string,
  force: boolean,
): Promise<boolean> {
  return invoke<boolean>('issues_cli_available', { forge, shell, root, force })
}

// `forge` はどのサービスの CLI で扱うか（#541。サービスの表の `issues`）。

export async function issuesList(
  forge: IssueForge,
  shell: ShellType,
  root: string,
  limit: number,
  kind: IssueKind,
): Promise<IssueListResult> {
  return invoke<IssueListResult>('issues_list', { forge, shell, root, limit, kind })
}

/** URL で指した PR の状態（#814）。並びは `urls` と同じで、読めないものは null。Rust が 60 秒覚える。 */
export async function issuesPrStatuses(shell: ShellType, urls: string[]): Promise<(PrStatus | null)[]> {
  return invoke<(PrStatus | null)[]>('issues_pr_statuses', { shell, urls })
}

export async function issuesView(
  forge: IssueForge,
  shell: ShellType,
  root: string,
  number: number,
): Promise<IssueDetail> {
  return invoke<IssueDetail>('issues_view', { forge, shell, root, number })
}

export async function issuesMergeMethods(
  forge: IssueForge,
  shell: ShellType,
  root: string,
  url: string,
): Promise<MergeMethod[]> {
  return invoke<MergeMethod[]>('issues_merge_methods', { forge, shell, root, url })
}

export async function issuesAct(
  forge: IssueForge,
  shell: ShellType,
  root: string,
  url: string,
  action: IssueAction,
): Promise<void> {
  return invoke<void>('issues_act', { forge, shell, root, url, action })
}

// CI (#457)

export async function ciConfigs(shell: ShellType, root: string): Promise<CiConfigs> {
  return invoke<CiConfigs>('ci_configs', { shell, root })
}

export async function ciCircleciAvailable(shell: ShellType, root: string, force: boolean): Promise<boolean> {
  return invoke<boolean>('ci_circleci_available', { shell, root, force })
}

export async function ciList(
  shell: ShellType,
  root: string,
  provider: CiProvider,
  limit: number,
  branch: string | null,
): Promise<CiListResult> {
  return invoke<CiListResult>('ci_list', { shell, root, provider, limit, branch })
}

export async function ciJobs(shell: ShellType, root: string, provider: CiProvider, id: string): Promise<CiJob[]> {
  return invoke<CiJob[]>('ci_jobs', { shell, root, provider, id })
}

/**
 * `ids` は、再実行なら一覧が返した `rerunIds` / `rerunFailedIds`、承認なら `approveIds`、
 * 中止なら run の id。
 */
export async function ciAct(
  shell: ShellType,
  root: string,
  provider: CiProvider,
  action: CiAction,
  ids: string[],
): Promise<void> {
  return invoke<void>('ci_act', { shell, root, provider, action, ids })
}

// ブラウザのタブ（#368）。座標はウィンドウの client 領域の CSS ピクセル（論理ピクセル）。

export interface BrowserBounds {
  x: number
  y: number
  width: number
  height: number
}

/** ページへ差し込む 1 ルール（Rust の `site_rules::SiteRule`。作るのは `activeSiteRules`）。 */
export interface SiteRulePayload {
  id: string
  name: string
  domains: string[]
  js: string
  css: string
}

/**
 * 子 webview を作る・動かす・閉じる指示を、**ウィンドウの中で送った順に 1 本ずつ**流す（#402）。
 *
 * Rust のコマンドは別々のタスクで走るので、続けて送ると届く順が入れ替わりうる。タブ 1 枚の中は
 * `BrowserTab.vue` の `sync` が直列にしているが、子 webview を別のタブへ譲る（`lib/browserHandoff.ts`）
 * と、譲った側が送った「隠す」が受け取った側の「見せる」より後に届き、見えるはずのページが
 * 消えたまま残りうる。ここで並べれば、どのタブから送ったものでも順が保たれる。
 */
let browserChain: Promise<unknown> = Promise.resolve()
function inOrder<T = void>(command: string, args: { label: string } & Record<string, unknown>): Promise<T> {
  const send = () => {
    const slot: InFlight = { command, label: args.label, started: performance.now(), stalled: false }
    inFlight = slot
    stallWatchdog ??= setInterval(checkStall, STALL_CHECK_MS)
    const sent = invoke<T>(command, args)
    const settle = () => {
      if (slot.stalled) {
        const ms = Math.round(performance.now() - slot.started)
        logFrontend('warn', `[inOrder] ${command} ${slot.label}: returned after ${ms}ms`)
      }
      if (inFlight === slot) inFlight = null
    }
    sent.then(settle, settle)
    return sent
  }
  const run = browserChain.then(send, send)
  browserChain = run.catch(() => {})
  return run
}

/**
 * `inOrder` の 1 件が戻らないとき、コマンド名とラベルをログに書く（#415）。
 *
 * #411（全部のブラウザのタブが止まる）の「鎖の 1 件が戻らず、後ろが全部詰まる」説を確かめる
 * ためのもの。**戻ったときにももう 1 行書く**: 遅いだけなのか、永久に戻らないのかを分けたい。
 * 測るのは鎖の順番が来て送った時点からで、前が詰まって待たされていた時間は含めない
 * （詰まらせた 1 件だけが名前を残す）。
 *
 * **1 件ごとにタイマーを張らない。** 鎖は直列なので送信中は常に高々 1 件で、それを `inFlight`
 * に持てば見張りは 1 本で足りる。`browser_place` はリサイズ中に毎フレーム流れるので、
 * 1 件ごとに張ると、まず起きないことを見るためにフレームごとにタイマーを張って消すことになる。
 * 見張りは鎖が空になった次の見回りで止まる。
 */
interface InFlight {
  command: string
  label: string
  started: number
  stalled: boolean
}
let inFlight: InFlight | null = null
let stallWatchdog: ReturnType<typeof setInterval> | null = null

/** 戻らないとみなすまでの時間と、見回りの間隔。書かれるのは 5〜6 秒のどこか。 */
const STALL_LOG_MS = 5_000
const STALL_CHECK_MS = 1_000

function checkStall() {
  const slot = inFlight
  if (!slot) {
    if (stallWatchdog !== null) clearInterval(stallWatchdog)
    stallWatchdog = null
    return
  }
  const ms = Math.round(performance.now() - slot.started)
  if (!slot.stalled && ms >= STALL_LOG_MS) {
    slot.stalled = true
    logFrontend('warn', `[inOrder] ${slot.command} ${slot.label}: no response after ${ms}ms`)
  }
}

/**
 * ログファイルへ 1 件書く（#415。Rust の `app_log::log_frontend`）。**失敗は捨てる**:
 * ログを書けないことをまたログに書こうとすると、エラーの受け口（`lib/errorLog.ts`）と
 * 回り続ける。戻り値を待つ呼び出し元も無い。
 */
export function logFrontend(level: LogLevel, message: string): void {
  invoke('log_frontend', { level, message }).catch(() => {})
}

/** ログのフォルダを OS のファイラで開く（設定画面のボタン）。 */
export async function logOpenDir(): Promise<void> {
  return invoke('log_open_dir')
}

export async function browserOpen(
  label: string,
  url: string,
  bounds: BrowserBounds,
  rules: SiteRulePayload[],
  /** Jira の拡張機能を入れるか（#380。入れるのは `*.atlassian.net` のページだけ）。 */
  jira: boolean,
): Promise<void> {
  return inOrder('browser_open', { label, url, bounds, rules, jira })
}

/** ルールを変えたとき、開いているページの CSS を当て直す。 */
export async function browserApplyCss(label: string, rules: SiteRulePayload[]): Promise<void> {
  return invoke('browser_apply_css', { label, rules })
}

/** Jira の列の色の表（ステータス名→色の名前）を開いているページへ渡す（#405）。 */
export async function browserJiraColors(label: string, colors: Record<string, string>): Promise<void> {
  return invoke('browser_jira_colors', { label, colors })
}

/**
 * 位置と表示をまとめて 1 回で送る。`bounds` を省くと表示だけを変える（隠すときは
 * 位置を送る意味が無い）。リサイズ中は毎フレーム呼ばれるので、2 往復に分けない。
 */
export async function browserPlace(label: string, visible: boolean, bounds?: BrowserBounds): Promise<void> {
  return inOrder('browser_place', { label, visible, bounds: bounds ?? null })
}

export async function browserNavigate(label: string, url: string): Promise<void> {
  return invoke('browser_navigate', { label, url })
}

/** 今いるページの URL。ページの中の移動を拾うために定期的に引く（#368）。 */
export async function browserUrl(label: string): Promise<string> {
  return invoke('browser_url', { label })
}

export type BrowserHistoryAction = 'back' | 'forward' | 'reload'

export async function browserHistory(label: string, action: BrowserHistoryAction): Promise<void> {
  return invoke('browser_history', { label, action })
}

export async function browserClose(label: string): Promise<void> {
  return inOrder('browser_close', { label })
}

/**
 * HTML のプレビュー（#399）に置くフロント製のファイル（#397 の前提）。`path` は `__pike/` で
 * 始まるルートからの相対パスで、ディスクより先に同じ origin で返る。
 */
export interface PreviewVirtualFile {
  path: string
  content: string
  mime?: string
}

/**
 * HTML のプレビューの子 webview を作る（`src-tauri/src/html_preview.rs`）。`root` の下だけを
 * `pike-preview` のスキームで配信し、`entry`（ルートからの相対パス）を開く。位置合わせ・
 * 再読み込み・閉じるはブラウザのタブのコマンド（`browserPlace` / `browserHistory` /
 * `browserClose`）をそのまま使う。
 */
export async function previewOpen(
  label: string,
  root: string,
  shell: ShellType,
  entry: string,
  bounds: BrowserBounds,
  files?: PreviewVirtualFile[],
): Promise<void> {
  return inOrder('preview_open', { label, root, shell, entry, bounds, files })
}

/** 仮想ファイルを置き直す（置き直したら `browserHistory(label, 'reload')` で描き直す）。 */
export async function previewSetFiles(label: string, files: PreviewVirtualFile[]): Promise<void> {
  return invoke('preview_set_files', { label, files })
}

/**
 * `vue-preview` がそのシェルで使えるか（#397、`src-tauri/src/types.rs` の `CommandProbe`）。
 * `missing` はシェルが「コマンドが見つからない」と答えたときだけで、時間切れなどは `unknown`。
 */
export type VuePreviewAvailability = CommandProbe

export async function vuePreviewAvailable(
  shell: ShellType,
  root: string,
  force: boolean,
): Promise<VuePreviewAvailability> {
  return invoke<VuePreviewAvailability>('vue_preview_available', { shell, root, force })
}

/** 描いた結果のうち、フロントが要る欄。`deps` はルートからの相対パス（区切りは `/`）。 */
export interface VueRender {
  deps: string[]
  warnings: string[]
  /** fixture で与えられるもの（入力フォームの欄）。古い vue-preview では null。 */
  inputs: VueInputs | null
  /** art ファイルの variant（vue-preview 0.7 以降で、art ファイルがあるときだけ）。 */
  variants: VueVariant[] | null
}

/**
 * `path`（ルートからの相対パス）の SFC を、`root` を cwd にして描き、子 webview `label` の
 * 仮想ファイル `entry` に置く（HTML は IPC を通らない）。`fixture`（絶対パス）があれば
 * `--fixture` で、`choice` の variant と値の組があれば `--variant` / `--preset` で渡す。
 * 再読み込みは呼び出し側。失敗は理由の文字列で投げる。
 */
export async function vuePreviewRender(
  shell: ShellType,
  root: string,
  path: string,
  label: string,
  entry: string,
  fixture: string | null,
  choice: VueChoice,
): Promise<VueRender> {
  return invoke<VueRender>('vue_preview_render', {
    shell,
    root,
    path,
    label,
    entry,
    fixture,
    variant: choice.variant,
    preset: choice.preset,
  })
}

// Docker

export async function dockerPing(): Promise<boolean> {
  return invoke<boolean>('docker_ping')
}

/** Every compose file in the project (root + two levels), shallowest first. */
export async function dockerComposeDiscover(root: string, shell: ShellType): Promise<ComposeProject[]> {
  return invoke<ComposeProject[]>('docker_compose_discover', { root, shell })
}

export async function dockerListContainers(): Promise<ContainerListResult> {
  return invoke<ContainerListResult>('docker_list_containers')
}

export async function dockerStart(containerId: string): Promise<void> {
  return invoke('docker_start', { containerId })
}

export async function dockerStop(containerId: string): Promise<void> {
  return invoke('docker_stop', { containerId })
}

export async function dockerRestart(containerId: string): Promise<void> {
  return invoke('docker_restart', { containerId })
}

/**
 * コンテナのログを流し始める。**`streamId` は呼ぶ側が決め（`crypto.randomUUID()`）、呼ぶ前に
 * `dockerLogRouter.register(streamId, …)` を済ませておく**（`ptySpawn` と同じ理由、#459）。
 * 出力はこの呼び出しが戻る前から届く。
 */
export async function dockerLogsStart(streamId: string, containerId: string): Promise<void> {
  await invoke('docker_logs_start', { streamId, containerId })
}

export async function dockerLogsStop(streamId: string): Promise<void> {
  return invoke('docker_logs_stop', { streamId })
}

export async function dockerDetectShell(containerId: string): Promise<string> {
  return invoke<string>('docker_detect_shell', { containerId })
}

export async function dockerTunnelCreate(containerId: string, port: number): Promise<TunnelInfo> {
  return invoke<TunnelInfo>('docker_tunnel_create', { containerId, port })
}

export async function dockerTunnelStop(tunnelId: string): Promise<void> {
  return invoke('docker_tunnel_stop', { tunnelId })
}

export async function dockerContainerPorts(containerId: string): Promise<number[]> {
  return invoke<number[]>('docker_container_ports', { containerId })
}

// DB ビューワ（#632）。一覧・スキーマ・レコードの SQL は Rust が組む固定のもので、渡せるのは
// テーブル名だけ。入力した SQL は `dbExecute`（#646）だけが渡す。

/** コンテナの環境変数から読んだ接続の既定。Redis は別のコマンド（パスワードの有無だけ）を通る。 */
export async function dbContainerDefaults(containerId: string, engine: DbEngine): Promise<DbContainerDefaults> {
  if (engine === 'redis') return invoke<DbContainerDefaults>('redis_container_defaults', { containerId })
  return invoke<DbContainerDefaults>('db_container_defaults', { containerId, engine })
}

// Redis ビューワ（#647）。送るのは読むだけの固定のコマンドで、渡せるのはパターンとキーの名前だけ。

/** 接続を確かめ、DB の一覧と今の DB のキーの一覧を返す。 */
export async function redisProbe(target: DbTarget): Promise<RedisProbe> {
  return invoke<RedisProbe>('redis_probe', { target })
}

/** パターン（`SCAN` の `MATCH`）に合うキーの一覧。 */
export async function redisKeys(target: DbTarget, pattern: string): Promise<RedisKeyList> {
  return invoke<RedisKeyList>('redis_keys', { target, pattern })
}

/** 1 つのキーの値（型に合わせて先頭だけ）。キーは一覧のもの（バイナリの名前は `raw` のバイト列で引く）。 */
export async function redisValue(target: DbTarget, key: RedisKey): Promise<RedisValue> {
  return invoke<RedisValue>('redis_value', { target, key: key.name, raw: key.raw })
}

/**
 * 接続を確かめ、今の DB・DB の一覧・テーブルの一覧をまとめて返す（`stores/db.ts` の `open` と
 * DB タブの読み直し）。テーブルの一覧が取れなければ失敗で返す。
 */
export async function dbProbe(target: DbTarget): Promise<DbProbe> {
  return invoke<DbProbe>('db_probe', { target })
}

export async function dbSchema(target: DbTarget, table: string): Promise<DbResult> {
  return invoke<DbResult>('db_schema', { target, table })
}

/**
 * テーブルの先頭の行（上限は Rust の `ROW_LIMIT`。切ったら `truncated`）と、書き換えられるか
 * （#672。主キーの無いテーブルは `edit` が null）。
 */
export async function dbRows(target: DbTarget, table: string): Promise<DbRows> {
  return invoke<DbRows>('db_rows', { target, table })
}

/**
 * セルの変更を流す（#672）。`apply` が偽なら流さずに `UPDATE` 文を返す（確かめの画面に出す）。
 * 真なら 1 つのトランザクションで流す。当たる行がちょうど 1 つでなければ全部を取り消して失敗で返る。
 */
export async function dbUpdate(target: DbTarget, table: string, edits: DbRowEdit[], apply: boolean): Promise<string> {
  return invoke<string>('db_update', { target, table, edits, apply })
}

/** テーブル全体を `path`（ホストのパス）へ書き出し、書いた行数を返す。 */
export async function dbDump(target: DbTarget, table: string, format: DbDumpFormat, path: string): Promise<number> {
  return invoke<number>('db_dump', { target, table, format, path })
}

/**
 * 入力した SQL をそのまま実行する（#646。DDL と書き込みも受ける）。表を返す 1 つの文は表で、
 * それ以外はクライアントのログで返る。
 */
export async function dbExecute(target: DbTarget, sql: string): Promise<DbExec> {
  return invoke<DbExec>('db_execute', { target, sql })
}

// Window

export async function openProjectWindow(projectId: string, held?: string[]): Promise<void> {
  return invoke('open_project_window', { projectId, held: held ?? null })
}

/** Open a new global-mode window with a terminal on the configured global shell. */
export async function openGlobalWindow(): Promise<void> {
  return invoke('open_global_window')
}

/** ポータブル版（#451）ならその base。違えば null。読む側は `lib/portable.ts`。 */
export async function portableInfo(): Promise<{ base: string } | null> {
  return invoke<{ base: string } | null>('portable_info')
}

/** Play the OS's default alert sound for a terminal bell (#481). The gate is `lib/bell.ts`. */
export async function systemBeep(): Promise<void> {
  return invoke('system_beep')
}

/** Whether the current Pike process runs elevated (Windows administrator). */
export async function isElevated(): Promise<boolean> {
  return invoke<boolean>('is_elevated')
}

/** Relaunch Pike elevated (UAC) to open a terminal on the given Windows shell
 *  kind ('cmd' | 'powershell' | 'pwsh' | 'git-bash'). With `projectId` the admin
 *  window reopens that project in normal mode; otherwise it opens as a global
 *  terminal window (#138). */
export async function openElevatedTerminal(shell: string, opts?: { projectId?: string }): Promise<void> {
  return invoke('open_elevated_terminal', {
    shell,
    projectId: opts?.projectId ?? null,
  })
}

export async function saveAllWindowState(): Promise<void> {
  return invoke('save_all_window_state')
}

// Tasks

interface TaskDiscoverResult {
  runner: string
  label: string
  sourceFile: string
  cwd: string
  tasks: { name: string; command: string; description: string | null; runner: string }[]
}

export async function taskDiscover(shell: ShellType, root: string): Promise<TaskDiscoverResult[]> {
  return invoke<TaskDiscoverResult[]>('task_discover', { shell, root })
}

// Diagnostics

export async function diagnosticsRun(
  shell: ShellType,
  root: string,
  golangci: boolean,
  golangciCommand?: string,
): Promise<DiagnosticsResult> {
  return invoke<DiagnosticsResult>('diagnostics_run', {
    shell,
    root,
    golangci,
    golangciCommand: golangciCommand ?? null,
  })
}

export async function openUrl(url: string): Promise<void> {
  return invoke('open_url', { url })
}

export interface RemoteImage {
  mime: string
  base64: string
}

/** Fetch an https image for the Markdown preview to inline as a data URL (#239). */
export async function remoteImageFetch(url: string): Promise<RemoteImage> {
  return invoke<RemoteImage>('remote_image_fetch', { url })
}

/** ブラウザのタブに出すサイトのアイコン（#400）。取れなければ null。 */
export async function browserFavicon(url: string): Promise<RemoteImage | null> {
  return invoke<RemoteImage | null>('browser_favicon', { url })
}

/**
 * A web page's `<title>`, for turning a pasted URL into `[title](url)` (#241).
 *
 * Null covers every "no title to use" case（HTML でない、取れなかった、`<title>` が無い）。
 * 呼び出し側から見れば区別する意味が無い: URL は既に文書に入っているので、
 * 失敗はそのままにするだけで済む。
 */
export async function pageTitleFetch(url: string): Promise<string | null> {
  return invoke<string | null>('page_title_fetch', { url })
}

/**
 * フォルダ選択。`initial` はダイアログの初期位置（#271）。WSL のディレクトリを選ぶには
 * `wslNativeToUnc` で作った UNC を渡す（Windows のダイアログは UNC を辿れる）。
 */
export async function pickFolder(initial?: string): Promise<string | null> {
  return invoke<string | null>('pick_folder', { initial: initial ?? null })
}

export async function pickSaveFile(defaultName?: string): Promise<string | null> {
  return invoke<string | null>('pick_save_file', { defaultName: defaultName ?? null })
}

/**
 * Open-file dialog limited to `extensions` (bare, no dot); an empty list means any file (#410).
 * `initial` is the directory it starts in. Windows path or null.
 */
export async function pickOpenFile(extensions: string[], initial?: string): Promise<string | null> {
  return invoke<string | null>('pick_open_file', { extensions, initial: initial ?? null })
}

// CLI

export interface CliFileTarget {
  path: string
  line: number | null
  /** WSL distro hint when the path was originally a WSL UNC path
   *  (\\wsl.localhost\<distro>\...). Lets project-less (global) windows
   *  rebuild a Windows-readable UNC path for file I/O. */
  distro?: string | null
}

export interface CliOpenFiles {
  action: 'openFiles'
  files: CliFileTarget[]
}

export interface CliOpenDirectory {
  action: 'openDirectory'
  path: string
  /** WSL distro hint captured by the CLI parser when the path was originally
   *  a WSL UNC path (\\wsl.localhost\<distro>\...). Used by ad-hoc project
   *  creation in Rust, and by the fallback terminal when that failed (#734). */
  distro?: string | null
}

export interface CliOpenTerminal {
  action: 'openTerminal'
  cwd?: string | null
  /** cwd 由来で確定する場合のみ設定（WSL UNC → その distro）。
   *  未設定なら globalShell 設定で開く (#125) */
  shell?: ShellType | null
}

/** Reopen a project in normal mode plus a terminal on the given shell.
 *  Produced by the elevated relaunch from a project window (#138). */
export interface CliOpenProject {
  action: 'openProject'
  id: string
  shell?: ShellType | null
}

/** 通知からのコールドスタートで行きたいプロジェクト（#334）。**開くのはフロント**で、
 *  前回のセッションを復元してからそこへ行く（理由は Rust の `CliAction` の doc）。 */
export interface CliFocusProject {
  action: 'focusProject'
  id: string
}

/** `pike <dir>` を Pike のターミナルから叩いたときに、そのウィンドウへ届く（#352）。
 *  受け口は `adoptProject`（理由は Rust の `CliAction` の doc）。 */
export interface CliAdoptProject {
  action: 'adoptProject'
  id: string
}

export interface CliNone {
  action: 'none'
}

export type CliAction =
  CliOpenFiles | CliOpenDirectory | CliOpenTerminal | CliOpenProject | CliFocusProject | CliAdoptProject | CliNone

export async function cliGetInitialAction(): Promise<CliAction> {
  return invoke<CliAction>('cli_get_initial_action')
}

export async function cliSetPendingAction(windowLabel: string, action: CliAction): Promise<void> {
  return invoke('cli_set_pending_action', { windowLabel, action })
}

// Wait (--wait / GIT_EDITOR support)

export async function waitSignalByPath(path: string): Promise<boolean> {
  return invoke<boolean>('wait_signal_by_path', { path })
}

/** 渡したパスのうち `--wait` で待たれているもの（#741。解放はしない）。渡した綴りのまま返る。 */
export async function waitPathsWaiting(paths: string[]): Promise<string[]> {
  return invoke<string[]>('wait_paths_waiting', { paths })
}

// `pike run`（#787、`run.rs`）

/** 走らせられなかった、または結果が分からない理由（Rust の `RunFailure`）。 */
export type RunFailure = 'noTerminal' | 'cwd' | 'spawn' | 'closed' | 'moved'

/** 待っている CLI へ返す結果。`failure` があれば `code` は読まれない。 */
export type RunResult = { code: number; output?: string } | { failure: RunFailure }

export async function runFinish(runId: string, result: RunResult): Promise<void> {
  return invoke('run_finish', { runId, result })
}

// Font

export async function fontListMonospace(): Promise<string[]> {
  return invoke<string[]>('font_list_monospace')
}

export async function fontListAll(): Promise<string[]> {
  return invoke<string[]>('font_list_all')
}

// Agent usage (#263)

/**
 * そのエージェントの使用量。**種別ごとの口を持たない**（`id` で振り分けるのは Rust 側）。
 * `force` は Rust 側にキャッシュがある問い（Claude のレート）のための素通し。
 */
export async function agentUsageGet(
  id: string,
  shell: ShellType,
  projectRoot: string,
  force = false,
): Promise<AgentUsage> {
  return invoke<AgentUsage>('agent_usage', { id, shell, projectRoot, force })
}

/**
 * そのエージェントの、このプロジェクトでの過去セッション（新しい順、#220 / #267）。
 * 起動メニューの再開一覧が使う。**メニューを開いたときだけ呼ぶ**（ディスクを読み、
 * opencode ではプロセスを起こす）。
 */
export async function agentSessionsList(id: string, shell: ShellType, projectRoot: string): Promise<AgentSession[]> {
  return invoke<AgentSession[]>('agent_sessions', { id, shell, projectRoot })
}

/**
 * 今動いているエージェントのセッションを、アカウント（エージェント × 環境 × 設定ディレクトリ）
 * ごとに返す（#625 / #633）。先頭は今のプロジェクトのアカウント。セッションのパネルと詳細の
 * タブがポーリングする。失敗は空の一覧で返る。
 */
export async function agentLiveSessions(shell: ShellType, projectRoot: string): Promise<LiveSessionList[]> {
  return invoke<LiveSessionList[]>('agent_live_sessions', { shell, projectRoot })
}

/**
 * 動いている Claude のセッションを `claude --resume` できるディレクトリ（#625）。起動した場所
 * （`cwd`）のままでよければ null。途中で worktree へ移ったセッションは移動先を返す。git を
 * 起こすので、押したときにだけ呼ぶ。`shell` と `configDir` は一覧（`LiveSessionList`）の値。
 */
export async function agentLiveSessionResumeDir(
  shell: ShellType,
  configDir: string,
  cwd: string,
  sessionId: string,
): Promise<string | null> {
  return invoke<string | null>('agent_live_session_resume_dir', { shell, configDir, cwd, sessionId })
}

/**
 * 裏で動いている Claude のセッションを止める（#816。`claude stop`）。会話の記録は残る。
 * 引数は一覧（`LiveSessionList`）とその行の値。
 */
export async function agentLiveSessionStop(
  shell: ShellType,
  configDir: string,
  configOverride: string | null,
  attachId: string,
): Promise<void> {
  return invoke('agent_live_session_stop', { shell, configDir, configOverride, attachId })
}

// Claude Code からのアカウントの申告（#299）。正本は Rust の `src-tauri/src/agent_hook.rs`。

/** このプロジェクトについて最後に申告された設定ディレクトリ（無ければ null）。 */
export async function agentHookDeclared(shell: ShellType, projectRoot: string): Promise<string | null> {
  return invoke<string | null>('agent_hook_declared', { shell, projectRoot })
}

/**
 * 受け取った申告を捨てて、解決を推測（`.envrc` → シェルの環境変数 → 既定）へ戻す。
 * 返るのは捨てたあとの申告（普通は null。書き込めなかったときだけ残る）。
 */
export async function agentHookForget(shell: ShellType, projectRoot: string): Promise<string | null> {
  return invoke<string | null>('agent_hook_forget', { shell, projectRoot })
}
