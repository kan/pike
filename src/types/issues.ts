/** GitHub issue の一覧（#278）。`src-tauri/src/issues/mod.rs` の serde 出力に対応する。 */

export interface IssueLabel {
  name: string
  /** GitHub のラベル色（`a2eeef` のような 6 桁 hex、`#` なし）。 */
  color: string
}

export interface IssueSummary {
  number: number
  title: string
  url: string
  author: string
  updatedAt: string
  labels: IssueLabel[]
  /** 親 issue の番号（sub-issue のとき）。一覧に居ない親は木を組むとき無視する。 */
  parent: number | null
  /** ドラフトの PR か（#413）。issue では常に false。 */
  draft: boolean
  /** PR の CI をまとめた状態（#413）。issue と、チェックが無い PR は null。 */
  checks: CheckState | null
  /** PR のレビューをまとめた状態（#605）。issue と、承認も変更要求も無い PR は null。 */
  review: ReviewState | null
}

/** Rust の `CheckState`。落ちたものが 1 つでもあれば failure、次に走っているものがあれば pending。 */
export type CheckState = 'success' | 'failure' | 'pending'

/**
 * Rust の `ReviewState`（#605）。保護規則のあるリポジトリでは GitHub の判定、無ければ
 * レビューした人の最新の状態から決める（変更要求が承認より勝つ）。
 */
export type ReviewState = 'approved' | 'changesRequested'

/** URL で指した PR の状態（#814。Rust の `PrStatus`）。`checks` / `review` は一覧と同じ判定。 */
export interface PrStatus {
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  checks: CheckState | null
  review: ReviewState | null
}

/** 一覧の種類（#413）。PR も同じ `IssueSummary` で運ぶ（Rust の `ListKind`）。 */
export type IssueKind = 'issue' | 'pr'

/**
 * issue / PR のパネルを持つサービス（#541。Rust の `issues::Forge` と同じ綴り）。認証を CLI に
 * 任せられるサービスだけで、ほかはリンクだけ。どのサービスかはサービスの表（`lib/forge.ts`）の
 * `issues` が決める。
 */
export type IssueForge = 'github'

/** PR のマージの方式（#450）。Rust の `MergeMethod`。 */
export type MergeMethod = 'merge' | 'squash' | 'rebase'

/** 一覧の行に対して実行する、状態を変える操作（#450）。Rust の `IssueAction`。 */
export type IssueAction =
  | { type: 'merge'; method: MergeMethod; deleteBranch: boolean }
  | { type: 'closePr' }
  | { type: 'closeIssue'; reason: CloseReason }

/** issue をクローズする理由（#450）。Rust の `CloseReason`。 */
export type CloseReason = 'completed' | 'notPlanned'

/** 1 件の issue（タブで読む用、#278）。書き込みは持たないので編集に要る情報は取らない。 */
export interface IssueDetail {
  title: string
  url: string
  /** `OPEN` / `CLOSED`。一覧と違い open 以外も開ける。 */
  state: string
  author: string
  createdAt: string
  body: string
  labels: IssueLabel[]
  comments: IssueComment[]
}

export interface IssueComment {
  author: string
  createdAt: string
  body: string
  url: string
}

export interface IssueListResult {
  issues: IssueSummary[]
  /** 未インストール・未認証・権限なしの理由。0 件と区別するために出す（実行した行込み）。 */
  error: string | null
}
