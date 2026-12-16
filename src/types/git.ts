export interface GitFileChange {
  path: string
  status: string
  /**
   * リネーム / コピーの元の名前（#306）。それ以外では省かれる。
   * diff とアンステージで要る理由は `.claude/rules/git.md`。
   */
  origPath?: string
}

/** まだ push していないコミットで変わったファイル（#758。Rust の `git::UnpushedFiles`）。 */
export interface UnpushedFiles {
  /** 比べた先（`origin/main` など）。上流が無ければ `origin/HEAD` の指す先。 */
  base: string
  /** 比べた先と HEAD の分岐点（diff タブの変更前の側）。 */
  mergeBase: string
  /** 取った時点の HEAD（diff タブの変更後の側）。 */
  head: string
  files: GitFileChange[]
}

export interface GitStatusResult {
  branch: string
  /** Current HEAD commit oid, or "(initial)" before the first commit. */
  head: string
  isDirty: boolean
  staged: GitFileChange[]
  unstaged: GitFileChange[]
  /** Unmerged paths (merge/rebase conflicts). `status` is the XY code (e.g. "UU"). */
  conflicted: GitFileChange[]
  ahead: number
  behind: number
  /**
   * Whether the branch has an upstream (#692). Without one `ahead` stays 0, so
   * the push button reads `needsPush` in the store rather than `ahead`.
   */
  hasUpstream: boolean
  /** A rebase/merge/… git stopped in the middle of (#222); null when idle. */
  operation: GitOperation | null
}

/** A half-finished git operation, read from the state files in the gitdir. */
export interface GitOperation {
  /** Also the git subcommand `--continue` / `--abort` are appended to. */
  kind: 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'am' | 'bisect'
  /** Branch being rebased — `status.branch` reports `(detached)` meanwhile. */
  branch: string | null
  /** Both set, or both null: a half-read `0/0` is worse than no progress. */
  step: number | null
  total: number | null
  stop: 'conflict' | 'commit-failed' | 'stopped'
  /** The commit a `commit-failed` rebase could not write (`git commit -C`). */
  stoppedSha: string | null
  stoppedSubject: string | null
  /** Whether `--continue` / `--abort` apply — false for `am` and `bisect`. */
  canContinue: boolean
}

export interface GitLogEntry {
  hash: string
  parents: string[]
  refs: string
  author: string
  date: string
  message: string
}

/** blame に出てくるコミット 1 つ（#510。Rust の `git::blame::BlameCommit`）。 */
export interface BlameCommit {
  hash: string
  author: string
  /** committer date の UNIX 時刻（秒）。 */
  time: number
  /** コミットメッセージの 1 行目。 */
  summary: string
  /** まだコミットしていない行（作業ツリーにしか無い変更）。 */
  uncommitted: boolean
}

/**
 * エディタの行をホスティングサービスで開くための材料（#540。Rust の
 * `git::file_link::FileLinkInfo`）。`path` が `null` なら HEAD のコミットに無いファイルで
 * （未追跡・ステージしただけ・リポジトリの外）、他の欄は空。
 */
export interface FileLinkInfo {
  /** リポジトリのトップからのパス（`/` 区切り）。 */
  path: string | null
  /** HEAD の完全な SHA。まだコミットが無ければ `null`。 */
  head: string | null
  /** HEAD のブランチ名。detached なら `null`。 */
  branch: string | null
  /** そのファイルが属するリポジトリの origin（サブモジュールなら親とは別）。 */
  remoteUrl: string | null
  /** HEAD がどこかのリモート追跡ブランチから辿れるか。 */
  headPushed: boolean
  /** `origin/<branch>` の SHA。無ければ `null`。 */
  branchCommit: string | null
  /** そのファイルが `origin/<branch>` にあるか。HEAD が push 済みなら見ない（`false`）。 */
  branchHasFile: boolean
  /** そのファイルに未コミットの変更があるか。 */
  dirty: boolean
}

/** ファイル 1 つの blame（#510）。`lines[i]` は i+1 行目のコミットの `commits` での添字。 */
export interface GitBlame {
  commits: BlameCommit[]
  lines: number[]
}

/** Options offered by the pull/push button context menus (#179). Mirrors the
 *  Rust `PullOption` / `PushOption` enums, which map them to git flags. */
export type FetchOption = 'all' | 'tags'
export type PullOption = 'rebase' | 'autostash' | 'ff-only'
/**
 * `set-upstream` は宛先を `origin` に固定する（メニューの `-u origin HEAD`）。
 * `auto-upstream` は宛先を git の push 先の設定から決める（#692。`gitStore.push` だけが足す）。
 */
export type PushOption = 'force-with-lease' | 'tags' | 'set-upstream' | 'auto-upstream'

/**
 * リモートに触る git（fetch / pull / push）の結果（#384）。
 *
 * **失敗が例外ではなく値で返る**のは、「パスフレーズなどの入力が要るのか、それ以外で
 * 失敗したのか」をフロントが出し分けるため。エラー文字列の綴りを Rust と TS で
 * 取り決める形は採らない（判定は Rust の `AUTH_MARKERS`）。
 */
export interface GitNetworkResult {
  error: string | null
  /** 資格情報が要るせいで失敗したときに、ターミナルで走らせ直す 1 行。 */
  command: string | null
  /**
   * 鍵のパスフレーズを聞けば直る失敗か（#386）。**`command` の言い換えではない**:
   * あちらは「資格情報が要るか」、こちらは「どの資格情報か」。ホスト鍵の確認や https の
   * 利用者名では、パスフレーズを聞いても何も進まない。
   */
  canAddKey: boolean
}

export interface GitBranches {
  local: string[]
  /** `<remote>/<branch>` form, e.g. `origin/main`. */
  remote: string[]
}

export interface GitWorktree {
  path: string
  branch: string | null
  head: string | null
  isBare: boolean
  isDetached: boolean
  isMain: boolean
  /**
   * 別の環境（WSL / Windows）で作られていて、このシェルの git からは開けない（#454）。
   * `path` はこのシェルから見た形に直してある。選んでも切り替えず、修復を案内する。
   */
  needsRepair: boolean
  /** `git worktree lock` されていれば、その理由（理由が無ければ空文字）。削除の確認で知らせる。 */
  locked: string | null
}

/** `git_worktree_remove` の結果（#478。Rust の `WorktreeRemoved`）。 */
export interface GitWorktreeRemoved {
  /** ブランチも消すよう頼んだのに消えなかったときの git の理由（マージされていない等）。 */
  branchKept: string | null
}

/** `git_worktree_add` の結果（#478。Rust の `WorktreeAdded`）。 */
export interface GitWorktreeAdded {
  /** 作った worktree のパス（`~` は展開済み）。 */
  path: string
  /** コピーした単位の数（丸ごとコピーしたディレクトリは 1 つ）。 */
  copied: number
  /** コピーできなかったもの（root からの相対パス）。 */
  failed: string[]
  /** 補助の処理（`.git/info/exclude` への追記・コピーするものの列挙）の失敗。 */
  warnings: string[]
}
