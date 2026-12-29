import type { AgentId, AgentSessionRef } from '../lib/agents'
import type { ProgramAlert, ProgramRecord } from '../lib/programStatus'
import type { ProjectPlatform } from '../lib/projectPaths'
import type { DbTarget } from './db'

export type ShellType =
  | { kind: 'wsl'; distro: string }
  | { kind: 'cmd' }
  | { kind: 'powershell' }
  | { kind: 'pwsh' }
  | { kind: 'git-bash' }
  /**
   * macOS / Linux ホストのローカルシェル。`program` はシェルの絶対パスで、
   * 省略すると Rust 側が `$SHELL`（無ければ `/bin/zsh`）で解決する。**既定では
   * 空にしておく**: 焼き込むと、ユーザーがログインシェルを変えたあとも保存済みの
   * タブが古いシェルを起動し続ける。
   */
  | { kind: 'unix'; program?: string }

export type WindowsShellKind = 'cmd' | 'powershell' | 'pwsh' | 'git-bash'

export const WINDOWS_SHELLS: { kind: WindowsShellKind; label: string }[] = [
  { kind: 'cmd', label: 'Command Prompt' },
  { kind: 'powershell', label: 'PowerShell' },
  { kind: 'pwsh', label: 'PowerShell 7' },
  { kind: 'git-bash', label: 'Git Bash' },
]

/**
 * POSIX 規約（`/` 区切り・大小を区別）のシェルか。Rust の `ShellConfig::is_posix()` と対。
 *
 * `git-bash` は**含めない**: 引用こそ bash だが扱うパスは Windows のもので、Rust 側も
 * 一貫して Windows として分岐している。
 *
 * **`ShellType` の述語なので型と同居させる。** `lib/paths.ts` に置いていたころは
 * `types/tab.ts` がここを値で import する形になり、「`types/tab.ts` は値 import を
 * 持たない」（`.claude/rules/frontend.md`）と食い違っていた。区切り文字そのものが要る
 * ときは `lib/paths.ts` の `pathSep` を使う。
 */
export function isPosixShell(shell?: ShellType): boolean {
  return shell?.kind === 'wsl' || shell?.kind === 'unix'
}

/**
 * Windows 側の作法（`\` 区切り・cmd の引用・管理者昇格・Codex の externalSandbox）が
 * 当てはまるシェルか。WSL と同じく、ローカルの Unix シェルは**含まない**。
 */
export function isWindowsShell(shell: ShellType): boolean {
  return !isPosixShell(shell)
}

/** Stable identity for a shell config: profile key and default-shell matching. */
export function shellId(shell: ShellType): string {
  if (shell.kind === 'wsl') return `wsl:${shell.distro}`
  // `unix:<絶対パス>` は明示指定したときだけ。既定は素の `unix`（Rust の
  // `shell_from_id` と同じ表記）。
  if (shell.kind === 'unix') return shell.program ? `unix:${shell.program}` : 'unix'
  return shell.kind
}

/**
 * 同じホームと同じツールを見るシェルをまとめた単位。**Rust の `types::install_key` と同じ綴り。**
 *
 * `shellId` より粗い: Windows の 4 つ（cmd / PowerShell / pwsh / Git Bash）は同じホームと
 * 同じ `pike.exe` を見るので、区別する意味が無い。**`shellId` で代用しないこと**: 「1 度だけ
 * 聞く」記録の鍵に使うので、シェルを切り替えるたびに同じことを聞かれる。
 */
export function installKey(shell: ShellType): string {
  if (shell.kind === 'wsl') return `wsl:${shell.distro}`
  return shell.kind === 'unix' ? 'host' : 'windows'
}

/**
 * Terminal-add dropdown entry managed in Settings (#129): visibility and order
 * are user-configurable. Machine-local (the WSL distro set differs per PC) —
 * persisted outside the synced settings, like the globalShell key.
 */
export interface ShellProfile {
  /** shellId(shell) — stable across sessions */
  id: string
  shell: ShellType
  hidden?: boolean
}

/**
 * One shell as the OS menus show it (#240). `menusRefresh` hands these to Rust,
 * which sends `id` back through `--shell=<id>` / `tray:new-terminal:<id>`.
 */
export interface MenuShell {
  id: string
  label: string
}

/**
 * macOS のメニューバーに載せる 1 項目（#254、Rust の `types::MenuAction`）。
 * `MenuShell` と同じ `menusRefresh` の引数で、同じ理由（ラベルは i18n、キーは
 * `lib/shortcuts.ts` の表にあって Rust から読めない）でフロントが渡す。
 * `id` はフロントの `AppActionId` で、押されるとそのまま `pike://menu` の payload で返る。
 */
export interface MenuAction {
  id: string
  label: string
  accelerator: string | null
}

/** Dropdown label: matches WINDOWS_SHELLS naming (not the short shellLabel form). */
export function shellProfileLabel(shell: ShellType): string {
  if (shell.kind === 'wsl') return `WSL (${shell.distro})`
  if (shell.kind === 'unix') return unixShellLabel(shell.program)
  return WINDOWS_SHELLS.find((s) => s.kind === shell.kind)?.label ?? shell.kind
}

/**
 * ローカル Unix シェルの表示名。実体（`/bin/zsh` → `zsh`）が分かるほうが役に立つが、
 * 既定は実体を持たない（`$SHELL` を実行時に見る）ので一般名に落とす。UI 言語に依存
 * しない固有名なので i18n には出さない。
 */
function unixShellLabel(program?: string): string {
  // `program` は絶対 POSIX パスに限られる（`shellFromId`）ので、`lib/paths.ts` の
  // `basename` を値で import せずにここで切れる。
  return program ? program.slice(program.lastIndexOf('/') + 1) || program : 'Shell'
}

/** powershell.exe / pwsh.exe: same syntax for clear (`cls`) and chaining (`;`) */
export function isPowershellFamily(kind: string | undefined): boolean {
  return kind === 'powershell' || kind === 'pwsh'
}

/** 中身が bash のシェルか。`unix`（macOS のログインシェル）は zsh のことが多いので含まない。 */
export function isBashKind(kind: string | undefined): boolean {
  return kind === 'wsl' || kind === 'git-bash'
}

/**
 * ターミナルのコマンドの終わり方。数はシェルの終了コードで、終わらずに手を離れたときは理由:
 * `spawn` はシェルを起こせなかった、`closed` は先にタブが閉じられた、`moved` は別のウィンドウへ
 * 渡した（#469。コマンドは続いている）。
 */
export type TerminalExit = number | 'spawn' | 'closed' | 'moved'

/**
 * Run `next` only if `first` succeeded, in the given shell's syntax.
 *
 * `&&` covers cmd, the bash family and PowerShell 7, but **Windows PowerShell 5
 * has no pipeline chain operator at all** — it is a parse error there, so that
 * one shell gets an explicit exit-code test. `;` would not do: it runs `next`
 * regardless, which for a retry-then-continue pair is exactly wrong.
 *
 * **`first` にコマンドレットを渡さないこと。** PowerShell 5 の腕が見る `$LASTEXITCODE` は
 * 最後に走った**外部コマンド**の終了コードで、`Set-Location` などでは変わらない。
 */
export function chainOnSuccess(first: string, next: string, shell?: ShellType): string {
  if (shell?.kind === 'powershell') return `${first}; if ($LASTEXITCODE -eq 0) { ${next} }`
  return `${first} && ${next}`
}

/**
 * `dir` で `command` を走らせて、**終わったら元の場所へ戻る** 1 行（#432）。移れなかったら
 * 走らせない。
 *
 * **戻るのは、走っているシェルへ流す行だから。** `cd` したままにすると、エージェントを
 * 抜けたあとのシェルが知らないうちに別のディレクトリ（worktree）に居る。セッションの中で
 * その worktree を片付けていれば、消えたディレクトリに取り残される。
 *
 * - bash 系はサブシェル。親のシェルは動かないので、戻す操作そのものが要らない
 * - cmd は `pushd`（`cd` と違ってドライブもまたぐ）。`&` で繋ぐので、`command` が失敗しても戻る
 * - PowerShell は `-LiteralPath`（素のパスは `[` `]` をワイルドカードとして読む）。成否は
 *   `$?` で見る（`Push-Location` はコマンドレットなので `$LASTEXITCODE` は変わらない。
 *   `chainOnSuccess` に渡せないのはこのため）。5 と 7 で同じ行が通る
 *
 * 3 つとも実機で確認済み（移れないときは走らず、元の場所に居る）。
 */
export function runInDir(shell: ShellType, dir: string, command: string): string {
  const quoted = quoteArg(shell, dir)
  if (shell.kind === 'cmd') return `pushd ${quoted} && (${command} & popd)`
  if (isPowershellFamily(shell.kind))
    return `Push-Location -LiteralPath ${quoted}; if ($?) { ${command}; Pop-Location }`
  return `(cd ${quoted} && ${command})`
}

/**
 * 環境変数を 1 つ付けて `command` を走らせる 1 行（#633。別のアカウントの Claude のセッションを
 * `CLAUDE_CONFIG_DIR` を付けて再開する）。
 *
 * - bash 系は `NAME=value command`（その 1 コマンドにだけ効く）
 * - cmd は `set "NAME=value" && command`（`types.rs` の `run_shell_line_env` と同じ形）
 * - PowerShell は `$env:NAME=value; command`
 *
 * **cmd と PowerShell では、そのシェルにも残る**（1 コマンドだけに付ける書き方が無い）。
 * 再開のために開く新しいタブで使うので、そのシェルが同じアカウントを見続けても困らない。
 * `name` は呼び出し側の定数だけを渡す（引用しない）。
 */
export function withEnv(shell: ShellType, name: string, value: string, command: string): string {
  if (shell.kind === 'cmd') return `set "${name}=${value.replace(/"/g, '')}" && ${command}`
  if (isPowershellFamily(shell.kind)) return `$env:${name}=${quoteArg(shell, value)}; ${command}`
  return `${name}=${quoteArg(shell, value)} ${command}`
}

/**
 * Quote one argument of a command line for the given shell, so paths and URLs
 * with spaces (or `$`, backticks, …) reach the program unmangled. Single quotes
 * are literal in both bash and PowerShell — cmd.exe only understands double
 * quotes, and has no escape for an embedded one.
 */
export function quoteArg(shell: ShellType, arg: string): string {
  if (shell.kind === 'cmd') return `"${arg.replace(/"/g, '')}"`
  const escaped = isPowershellFamily(shell.kind) ? arg.replace(/'/g, "''") : arg.replace(/'/g, `'\\''`)
  return `'${escaped}'`
}

/**
 * `shellId` の逆。Rust の `types::shell_from_id` と同じ語彙を読む。
 *
 * 解釈できない id では null を返す。**`shellToType(id as WindowsShellKind)` で代用しない**:
 * あちらは網羅 switch なので `unix` や `wsl:...` を渡すと黙って `undefined` を返し、
 * そのまま保存するとシェルを持たないプロジェクトができる。
 */
export function shellFromId(id: string): ShellType | null {
  if (id.startsWith('wsl:')) {
    const distro = id.slice('wsl:'.length)
    return distro ? { kind: 'wsl', distro } : null
  }
  if (id === 'unix') return { kind: 'unix' }
  if (id.startsWith('unix:')) {
    const program = id.slice('unix:'.length)
    return program.startsWith('/') ? { kind: 'unix', program } : null
  }
  return WINDOWS_SHELLS.some((s) => s.kind === id) ? shellToType(id as WindowsShellKind) : null
}

export function shellToType(kind: WindowsShellKind): ShellType {
  switch (kind) {
    case 'cmd':
      return { kind: 'cmd' }
    case 'powershell':
      return { kind: 'powershell' }
    case 'pwsh':
      return { kind: 'pwsh' }
    case 'git-bash':
      return { kind: 'git-bash' }
  }
}

export function shellLabel(shell: ShellType): string {
  switch (shell.kind) {
    case 'wsl':
      return `WSL (${shell.distro})`
    case 'cmd':
      return 'CMD'
    case 'powershell':
      return 'PowerShell'
    case 'pwsh':
      return 'PowerShell 7'
    case 'git-bash':
      return 'Git Bash'
    case 'unix':
      return unixShellLabel(shell.program)
  }
}

export function shellToPlatform(shell: ShellType): ProjectPlatform {
  if (shell.kind === 'wsl') return 'wsl'
  if (shell.kind === 'unix') return 'unix'
  return 'windows'
}

export function shellToWinKind(shell: ShellType): WindowsShellKind {
  return shell.kind === 'wsl' || shell.kind === 'unix' ? 'powershell' : shell.kind
}

export function shellToDistro(shell: ShellType, fallback = 'Ubuntu'): string {
  return shell.kind === 'wsl' ? shell.distro : fallback
}

export function buildShell(platform: ProjectPlatform, distro: string, winShell: WindowsShellKind): ShellType {
  if (platform === 'wsl') return { kind: 'wsl', distro }
  if (platform === 'unix') return { kind: 'unix' }
  return shellToType(winShell)
}

export function rootPlaceholder(platform: ProjectPlatform): string {
  if (platform === 'wsl') return 'WSL path (e.g. /home/user/project)'
  if (platform === 'unix') return 'Path (e.g. /Users/user/project)'
  return 'Path (e.g. C:\\Users\\user\\project)'
}

/**
 * ターミナルで動いているエージェントのセッション（#437）。同梱の mod が知らせた値で、
 * **セッションの保存には載せない**（`snapshotSession` は欄を選んで写す）。
 */
export interface AgentRun {
  agent: AgentId
  sessionId?: string
  /**
   * いまの状態。`waiting` は許可の確認が出ていて、答えるまで進まないこと。
   *
   * **`TerminalTab.awaitingInput` とは別物**: あちらは「まだ見ていない」印で、タブを見れば
   * 下りる。こちらは答えるまで続く。質問など、許可の確認以外の待ちはこちらに現れない
   * （答えが出たことを知る契機が無い）ので、表示は 2 つを合わせて読む（`isAgentWaiting`）。
   */
  phase: 'running' | 'waiting' | 'idle'
  /** コンテキストの埋まり具合。最初の応答より前と、圧縮の直後には無い。 */
  context?: { tokens: number; window: number }
  /** セッションのプロジェクトルート（`AgentSessionRef.dir` の出所）。最初のターンが終わるまで無い。 */
  root?: string
}

/**
 * そのターミナルのエージェントが答えを待っているか。タブの印と状態タブが同じ判定を読む。
 * 型は構造で受ける（`TerminalTab` はこの下で宣言する）。
 */
export function isAgentWaiting(tab: { awaitingInput?: boolean; agentRun?: AgentRun }): boolean {
  return tab.awaitingInput === true || tab.agentRun?.phase === 'waiting'
}

type ProgramStatusFields = { agentRun?: AgentRun; programStatus?: ProgramRecord; programAlert?: ProgramAlert }

/**
 * 表示と知らせに使う OSC 7501 の状態（#711）。**同梱の mod の報告（`agentRun`）があるあいだは
 * 使わない**（mod のほうが細かい）。この優先はここ 1 か所で決める（タブの印と
 * `useProgramStatus` の知らせが同じものを読む）。
 */
export function programStatusOf(tab: ProgramStatusFields): ProgramRecord | undefined {
  return tab.agentRun ? undefined : tab.programStatus
}

/** done / error の「まだ見ていない」印（#711）。`programStatusOf` と同じく `agentRun` があれば出さない。 */
export function programAlertOf(tab: ProgramStatusFields): ProgramAlert | undefined {
  return tab.agentRun ? undefined : tab.programAlert
}

/** タブに「待っている」印を出すか。エージェントの判定に、プログラムの blocked を足す。 */
export function isTabWaiting(tab: ProgramStatusFields & { awaitingInput?: boolean }): boolean {
  return isAgentWaiting(tab) || programStatusOf(tab)?.state === 'blocked'
}

export type TerminalTab = {
  id: string
  kind: 'terminal'
  title: string
  pinned: boolean
  ptyId: string | null
  autoStart?: string
  /** When true (with autoStart), wrap the command so the shell exits on completion. */
  closeOnExit?: boolean
  /** Keep the tab after a non-zero exit instead of auto-closing it, so the
   *  error output stays readable. A successful run still closes. */
  keepOnError?: boolean
  /**
   * `pike run`（#787）のタブ。成功したら、すぐ終わったコマンドでも閉じる（結果は呼び出し元へ
   * 返してある）。Ctrl+C でもシェルを終わらせ、セッションには残さない。
   */
  pikeRun?: boolean
  /**
   * 裏で動いているエージェントのセッションに画面をつないでいるタブ（#809。`AgentDef.attach` に
   * 渡した id）。閉じてもセッションは止まらないので閉じるときに確認せず、セッションにも残さない。
   */
  attachId?: string
  /** 右のペインで、このタブの前に選ばれていたタブ。閉じたらそこへ戻す（保存しない）。 */
  returnTo?: string
  cwd?: string
  shell?: ShellType
  hasActivity?: boolean
  /**
   * エージェントが入力を待っているか（#265）。**`hasActivity` とは別に持つ。**
   * あちらはベル由来の「何か出力があった」で、こちらは同梱の mod が知らせた「止まっていて、
   * 人が答えるまで進まない」。意味が違うので見た目も分ける（緑のドット）。
   *
   * プロジェクト単位の印（`ProjectSelect` の緑のドット）は**この集約として導く**ので、
   * 消す処理を別に持たない。
   */
  awaitingInput?: boolean
  /**
   * このターミナルで動いているエージェントの状態（#437）。セッションが無ければ持たない。
   * 立てるのも下ろすのも `composables/useAgentRun.ts`。
   */
  agentRun?: AgentRun
  /**
   * このターミナルのプログラムが OSC 7501 で報告した状態のうち、タブに出す 1 件（#711。
   * `ProgramRecords.summary`）。**セッションの保存には載せない**。立てるのも下ろすのも
   * `composables/useProgramStatus.ts`。
   *
   * **`agentRun` があるあいだは表示にも知らせにも使わない**（同梱の mod の報告を優先する）。
   */
  programStatus?: ProgramRecord
  /**
   * OSC 7501 の done / error を受けた「まだ見ていない」印（#711）。`programStatus` は置き換わるか
   * 消されるまで残るので、見たかどうかはこちらで持つ。`hasActivity` と同じくタブを見れば下りる。
   * 同じ id が次の報告を出しても下りる（新しい実行が始まった）。
   */
  programAlert?: ProgramAlert
  /**
   * このタブで最後に動いていたエージェントのセッション（#437）。**セッションの保存に載り**、
   * 復元のとき `autoStart` の「続きから」をこの id の再開に置き換える（`lib/agents.ts` の
   * `restoreCommandFor`）。同じプロジェクトにエージェントのタブが複数あっても、それぞれが
   * 自分のセッションへ戻る。
   *
   * **`agentRun` と寿命が違う。** あちらはシェルが終われば下りるが、こちらは Pike を閉じて
   * PTY が kill されても残す（次の起動で再開する相手なので）。覚える契機と忘れる契機は
   * `useAgentRun` の `rememberSession` が正本。
   */
  agentSession?: AgentSessionRef
  /**
   * セッションの復元で、今回だけ `autoStart` の代わりに走らせる行と、それが再開する
   * セッション（#437）。**保存には載せない。**
   *
   * **`autoStart` を書き換えない**ために分けてある。あちらは保存される行で、再開行
   * （`claude --resume <id>`）に置き換えると、次の復元がそれを起動行として読めなくなる
   * （自分で抜けたあとも古い id で再開し続ける）。
   */
  restore?: { command: string; session?: AgentSessionRef }
  /**
   * ターミナルのエージェントのボタンから走らせた起動行（#673）。**保存には載せない。**
   * `autoStart` は開くときの行で、開いたあとにボタンで起動したエージェントはそこに残らない。
   * 状態の報告が届かない環境で「エージェントが動いているか」を推し量るのに使う
   * （`useTerminalInject` の `looksLikeAgent`）。
   */
  launchedCommand?: string
  /**
   * 利用者がエージェントを自分で抜けて、シェルに戻っているか（#769）。WSL の再起動のあとで、
   * 閉じた会話を開き直さないために見る。報告の届く環境でしか立たない。**保存には載せない。**
   */
  agentLeft?: boolean
  /**
   * 注入のあと、このターミナルへ DOM のフォーカスを渡してほしいという合図（#355）。
   * `EditorTab.reloadRequested` と同じ形の時刻で、**値そのものに意味は無い**
   * （押し直しても必ず変わることだけが要る）。立てるのは `tabStore.focusTerminal`。
   */
  focusRequested?: number
  exitCode?: number | null
  /**
   * シェルを開き直した回数（#769）。`TabPane` の `key` に入っていて、増えるとコンポーネントごと
   * 作り直される。増やすのは `tabStore.respawnTerminal`。保存には載せない。
   */
  respawns?: number
}

export type EditorTab = {
  id: string
  kind: 'editor'
  title: string
  pinned: boolean
  path: string
  readOnly?: boolean
  initialContent?: string
  initialLine?: number
  /** View mode to open the tab in (e.g. 'preview' when opened from a Markdown link). */
  initialViewMode?: 'edit' | 'split' | 'preview'
  reloadRequested?: number
  /** `check` は「変わったかもしれない」（#789）。タブがディスクと比べて、変わっていれば残り 2 つと同じに扱う。 */
  externalChange?: 'modified' | 'deleted' | 'check'
  /** File does not exist on disk yet (opened as a blank new file); cleared on first save. */
  isNewFile?: boolean
}

export type PreviewTab = {
  id: string
  kind: 'preview'
  title: string
  pinned: boolean
  path: string
  dataUrl: string
  /** Short commit hash when showing a file at a revision (Git panel → open
   *  file). Keeps the tab distinct from the working-tree preview of the same
   *  path, the way a read-only editor tab does. */
  revision?: string
}

export type DockerLogsTab = {
  id: string
  kind: 'docker-logs'
  title: string
  pinned: boolean
  containerId: string
  containerName: string
}

/**
 * 簡易 DB ビューワ（#632）。接続できた接続先を 1 つ持ち、テーブルと表示（中身 / 列の定義）を
 * タブの中で選ぶ。接続先を選ぶのは DB パネルと接続のダイアログ（`stores/db.ts`）。
 *
 * **セッションには残さない**（`target` にパスワードが入りうるうえ、接続はコンテナの寿命に
 * 縛られる）。`key` は `lib/dbViewer.ts` の `connectionKey` で、同じ接続先のタブがあれば
 * それを前に出す。
 */
export type DbTab = {
  id: string
  kind: 'db'
  title: string
  pinned: boolean
  target: DbTarget
  key: string
}

export type DiffTab = {
  id: string
  kind: 'diff'
  title: string
  pinned: boolean
  filePath: string
  diff: string
  /**
   * 開いたときの root（#321）。`filePath` はこれからの相対パス。
   *
   * **読むときに `activeRoot` を引き直さないこと。** diff タブは worktree の切り替えで
   * 閉じないので、追従の照合も取り直しも「今の root」を見ると、worktree で開いたタブが
   * main の同名ファイルの差分に**黙って化ける**（タイトルもファイル名も同じなので、
   * 見ている差分が変わったことに気付けない）。`staged` / `untracked` / `origPath` と
   * 同じ「このタブを開き直す手順」の一部で、開き直したときだけ更新する。
   */
  root: string
  commitHash?: string
  /**
   * 範囲の差分の変更前の側（#758。未 push のコミットの区画から開いたもの）。**`commitHash` と
   * 対で使う**: 変更後の側が `commitHash`、変更前の側がこれで、無ければ `commitHash` の親。
   */
  baseRev?: string
  staged?: boolean
  /**
   * 取り直すときに `git diff` へ渡すもの（#321）。**作業ツリーの diff は開いたあとも変わる**
   * ので、ファイルが書き換わったらタブが取り直す。`commitHash` を持つタブは対象外
   * （コミットの差分は変わらない）。
   */
  untracked?: boolean
  origPath?: string
  /**
   * 空白の違いを無視して見ているか（#453。git の `-w`）。**タブが持つ**のは、差分を取り直す
   * 経路（ファイルの変更への追従）が同じ見方で取り直すため。開き直すと戻る（呼び出し側が
   * 渡す差分は空白を無視していない）。
   */
  ignoreSpace?: boolean
  /**
   * 同じタブを開き直した回数（#453）。`addDiffTab` が、差分と取り直しの材料を外から差し替える
   * たびに進める。**飛んでいる取得は、これが変わっていたら結果を捨てる**（`DiffTab.vue` の
   * `refetch`）: 開き直す前の材料で取った差分を、差し替わったあとのタブへ書かないため。
   */
  opens?: number
  /**
   * ディスク上のファイルが変わった時刻（#321）。`App.vue` の fs watcher が立て、タブはこれを
   * 見て取り直す。**エディタの `externalChange` と同じ形**にしてあるのは、照合（ルート相対 →
   * 絶対、区切りの正規化、別プロジェクトのタブの除外）をあの 1 箇所へ閉じるため。
   */
  staleAt?: number
}

export type HistoryTab = {
  id: string
  kind: 'history'
  title: string
  pinned: boolean
  /** **ルート相対**（`root` からの）。絶対パスで渡されても `addHistoryTab` が揃える。 */
  filePath: string
  /**
   * 開いたときの root（#321）。**`DiffTab.root` と同じ理由**で、履歴タブも worktree の
   * 切り替えで閉じないので、`activeRoot` を読むとコミットを選んだときに別の worktree の
   * 差分が出る。読む側（`HistoryTab.vue` の 3 つの取得と `useActiveFile`）はこれを見る。
   */
  root: string
  /** When set, show commits that modified the given inclusive line range only (`git log -L`). */
  lineRange?: { start: number; end: number }
}

export type SettingsTab = {
  id: string
  kind: 'settings'
  title: string
  pinned: boolean
  /**
   * 開いたら見せてほしいもの（#368）。ブラウザのタブの歯車から、そのページのドメインの
   * ルールを開くのに使う。`at` は `EditorTab.reloadRequested` と同じく合図のための時刻で、
   * 同じルールを続けて頼んでも必ず変わる。
   */
  focusRequest?: { siteRuleId: string; at: number }
}

/**
 * エージェントのシングルトンのタブ。`agent-status` は `/status` 相当（#226）、`agent-sessions` は
 * 今動いている Claude Code のセッションの詳細（#625。簡易表示はサイドバーのパネル）。
 * どちらも欄を持たないので型は 1 つ（`SyncConflictsTab` と同じ形）。
 */
export type AgentStatusTab = {
  id: string
  kind: 'agent-status' | 'agent-sessions'
  title: string
  pinned: boolean
}

/**
 * 設定の同期の衝突を解消するタブと、インポートで取り込む項目を選ぶタブ（#403）。中身は同期の
 * 調停役（`stores/sync.ts`）が持ち、描くのは同じ `SyncConflictsTab.vue`（どちらも「手元と
 * もう一方の値を並べて、項目ごとに選ぶ」画面）。
 */
export type SyncConflictsTab = {
  id: string
  kind: 'sync-conflicts' | 'sync-import'
  title: string
  pinned: boolean
}

export type PdfTab = {
  id: string
  kind: 'pdf'
  title: string
  pinned: boolean
  path: string
  /** Same role as `PreviewTab.revision`. */
  revision?: string
  /** Content for a revision, since the bytes are not on disk. Absent for a
   *  working-tree PDF, which the tab reads from `path` itself. */
  dataUrl?: string
}

export type ManualTab = {
  id: string
  kind: 'manual'
  title: string
  pinned: boolean
  /** Repo-relative path of the current manual page, e.g. docs/manual/README.md */
  page: string
}

/**
 * 1 件の issue を読むタブ（#278）。マニュアルタブと同じ位置づけの**読み取り専用**で、
 * 書き込み（コメント・クローズ）は持たずブラウザへ逃がす。
 *
 * **シングルトンではない**（番号ごとに 1 枚）ので `title` は自前の名前を持つ。
 * セッションには残さない: 中身は `gh` を叩き直さないと得られず、復元のたびに外部
 * プロセスが起動することになる（`snapshotSession` が terminal / editor / browser だけを拾う）。
 */
export type IssueTab = {
  id: string
  kind: 'issue'
  title: string
  pinned: boolean
  number: number
}

/**
 * コミット 1 つの中身（メッセージ全文と、全ファイルの差分）を見るタブ（#374）。Git パネルの
 * グラフ表示で行を押すと開く。**読み取り専用で、セッションには残さない**（差分は git を
 * 叩き直せば得られ、復元のたびに外部プロセスを起こす理由が無い）。
 *
 * メッセージ・作者・日時・参照は**開いたときにパネルの `git log` の値を焼き込む**（もう
 * 持っているものを取り直さない）。差分だけをタブが取る。
 */
export type CommitTab = {
  id: string
  kind: 'commit'
  title: string
  pinned: boolean
  hash: string
  /** 開いたときの root。`DiffTab.root` と同じ理由（worktree を切り替えてもタブは閉じない）。 */
  root: string
  /** 比べる相手（第 1 親）。最初のコミットは `null`。 */
  parent: string | null
  author: string
  date: string
  refs: string
  message: string
}

/**
 * まだコミットしていない変更を、コミットタブと同じ配置で見るタブ（#526）。Git パネルの
 * グラフの先頭行と、変更の一覧の見出しから開く。**プロジェクトごとに 1 枚**で、セッションには
 * 残さない（コミットタブと同じ）。
 *
 * **root を焼き込まない**（`CommitTab.root` / `DiffTab.root` と逆）。中身は Git パネルの
 * `gitStore.status` と同じものを大きく見せる場所で、ステージやコミットも同じストアの操作
 * （`activeRoot` に効く）を呼ぶ。root を固定すると、worktree を切り替えたときに一覧は古い
 * worktree・操作は新しい worktree、という食い違いが起きる。
 */
export type ChangesTab = {
  id: string
  kind: 'changes'
  title: string
  pinned: boolean
}

/**
 * 外部のページを開くタブ（#368）。中身は Rust が作る子 webview で、タブの領域に重ねて
 * 描く（`BrowserTab.vue`・`src-tauri/src/browser.rs`）。
 *
 * `url` は開いたときの URL で、ページの中で移動したら `BrowserTab` が書き換える。
 * `title` もページの `<title>` に追従する。**セッションに残す**（`url` と `title`）が、
 * 復元してもページは読み込まない。子 webview を作るのはタブが初めて見えたとき。
 */
export type BrowserTab = {
  id: string
  kind: 'browser'
  title: string
  pinned: boolean
  url: string
  /** スマートフォンの画面の大きさに絞って表示する（#368 の段階 4）。UA は変えない。 */
  mobile?: boolean
}

/**
 * `title` is the tab's own name where it has one. The singleton kinds
 * (`settings` / `agent-status` / `manual`) hold an English fallback there and
 * get their real name from `lib/tabTitle.ts` — render tab names through
 * `tabDisplayTitle`, never from this field directly.
 */
/**
 * どのプロジェクトのタブか（#264）。プロジェクトを切り替えてもタブは捨てず、この値で
 * 出し分ける（＝切り替え中もターミナルのプロセスとエージェントのセッションが生きている）。
 *
 * `null` は**ウィンドウ単位**で、切り替えても出したまま。設定・エージェント状態・
 * マニュアルはウィンドウに 1 つしか持たないシングルトンなので、プロジェクトに属させると
 * 「プロジェクトごとに 1 つ」になってしまう。
 *
 * 値を付けるのは `stores/tabs.ts` の `pushTab` の 1 箇所。**タブを作る側に書かせないこと**
 * （12 箇所あり、新しい種別で付け忘れると、切り替えても消えないタブが混ざる）。
 */
export type TabOwner = {
  projectId?: string | null
}

/**
 * 作業領域を左右に分けたとき、どちら側に置くタブか（#308）。
 *
 * **省略は `left`。** 分割していないあいだは値が残っていても左として扱う（ストアの
 * `paneOf` が唯一の解釈者）ので、分割を解除するたびに全タブを書き換えなくてよい。
 * 分割を開き直すときは、今のプロジェクトのぶんを左へ戻してから見ているタブだけを右へ
 * 送る（`toggleSplit`）。残った値で別のタブが右に戻ってくることはない。
 */
export type PaneId = 'left' | 'right'

export const PANES = ['left', 'right'] as const

export type TabPlacement = {
  pane?: PaneId
}

/**
 * ウィンドウに 1 つしか持たないタブ。**プロジェクトに属さない**（#264。属させると
 * 「プロジェクトごとに 1 つ」になり、シングルトンの意味が壊れる）。
 *
 * 一覧はここが正本。`stores/tabs.ts` の `pushTab`（所有者を付けない側）と
 * `lib/tabTitle.ts`（名前を i18n から引く側）が同じ集合を別々に持っていたので、
 * 4 つ目を足したときに片方だけ直すと無言でずれる。
 */
export const SINGLETON_KINDS = [
  'settings',
  'agent-status',
  'agent-sessions',
  'manual',
  'sync-conflicts',
  'sync-import',
] as const

export function isSingletonTab(kind: Tab['kind']): boolean {
  return (SINGLETON_KINDS as readonly string[]).includes(kind)
}

/**
 * 同じ接続先を開いている DB ビューワのタブ（#632。`key` は `connectionKey`）。**今のプロジェクトの
 * タブだけを見る**: `tabs` には保持中の別プロジェクトのタブも入っているので、それを前に出すと
 * タブバーに無いタブが選ばれ、選択と表示が食い違う（`addHistoryTab` などと同じ）。
 */
export function findDbTab(tabs: Tab[], key: string, projectId: string): (DbTab & TabOwner) | undefined {
  return tabs.find((t): t is Tab & DbTab => t.kind === 'db' && t.key === key && t.projectId === projectId)
}

export type Tab = (
  | TerminalTab
  | EditorTab
  | DockerLogsTab
  | DbTab
  | DiffTab
  | PreviewTab
  | HistoryTab
  | SettingsTab
  | AgentStatusTab
  | SyncConflictsTab
  | PdfTab
  | ManualTab
  | IssueTab
  | CommitTab
  | ChangesTab
  | BrowserTab
) &
  TabOwner &
  TabPlacement

/**
 * 未保存のエディタか。印はタイトル末尾の ` *`（`EditorTab.vue` が付ける）で、**判定は
 * ここだけに置く**（閉じる確認・「保存済みを閉じる」・置換 #401 が読む）。
 */
/**
 * シェルが生きていて、動いているかを問い合わせられるターミナル（#178 / #741）。シェルが
 * 終わったもの（`exitCode` がある）と、起動の途中で pty の id がまだ無いものは外れる。
 * **裏のセッションに画面をつないだだけのもの（`attachId`、#809）も外す**（閉じてもセッションは
 * 止まらず、失うものが無い。Rust の `busy_count` も同じ扱い）。
 * タブを閉じるときの確認（`busyTerminals`）と一括解除（`lib/idleRelease.ts`）が同じ述語を読む。
 */
export function isProbeableTerminal(tab: Tab): tab is TerminalTab & { ptyId: string } {
  return tab.kind === 'terminal' && !!tab.ptyId && tab.exitCode == null && !tab.attachId
}

export function isUnsavedEditor(tab: Tab): tab is EditorTab {
  return tab.kind === 'editor' && tab.title.endsWith(' *')
}

/**
 * ドラッグで並べ替えられる組か（#305）。**固定タブと普通のタブは別の列**なので、またぐ
 * 移動は `tabs` の順を変えても画面上は何も起きない。
 *
 * ドロップの印を出す側（`TabPane`）と、実際に動かす側（`tabStore.reorderTab`）が同じ述語を
 * 読む。片方だけが知っていると、印は出るのに動かない（またはその逆）になる。
 */
export function canReorderTabs(a: Tab, b: Tab): boolean {
  return !a.pinned === !b.pinned
}

/**
 * サイドバーのパネルの一覧。**ここが正本**で、型も実行時検証（`isSidebarPanel`）もここから
 * 導く（`lib/projectPaths.ts` の `PROJECT_PLATFORMS` と同じ形）。
 *
 * union と `stores/sidebar.ts` の検証用配列を手で並べていたころは、パネルを 1 つ増減する
 * たびに 2 ファイルを直す必要があり、片方を忘れても型は通った（症状は「足したパネルが
 * 再起動すると開かない」で、起動時にしか出ない）。
 *
 * **並びはアイコン列の既定の順**（#364）。並べ替えを触っていない人の列と「元に戻す」の
 * 行き先がこれになり、パネルを足したときもこの位置に入る。
 */
export const SIDEBAR_PANELS = [
  'files',
  'outline',
  'git',
  'search',
  'diagnostics',
  'docker',
  'db',
  'projects',
  'tasks',
  'issues',
  'ci',
  'sessions',
  'browser',
] as const

export type SidebarPanel = (typeof SIDEBAR_PANELS)[number]

export function isSidebarPanel(value: string): value is SidebarPanel {
  return (SIDEBAR_PANELS as readonly string[]).includes(value)
}

/** サイドバーの置き場（#749）。パネルはどちらか一方にだけ置く。既定は左。 */
export type SidebarSide = 'left' | 'right'
