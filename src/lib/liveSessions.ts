/**
 * 今動いている Claude Code のセッションの一覧（#625）の、ストアを読まない計算。並べ方と、
 * セッションの居る場所からプロジェクトや worktree を引く規則をここに置く
 * （`tests/liveSessions.test.ts`）。
 */

import type { PrStatus } from '../types/issues'
import type { LiveSession, LiveSessionList, LiveStatus } from '../types/liveSession'
import { installKey, type ShellType, shellToPlatform } from '../types/tab'
import { type AgentId, agentById } from './agents'
import { basename, stripTrailingSep } from './paths'
import { isSameOrUnder, type ProjectPlatform, rootKey } from './projectPaths'
import { byManualOrder } from './reorder'

/**
 * グループの並び。**返答待ちが先頭**: 利用者が手を出さないと進まないものから見せる。次が
 * 稼働中（見守るもの）、アイドル（今は何もしていないもの）、最後が最近（Codex の、動いているか
 * 分からないもの）。
 */
const LIVE_STATUS_ORDER: readonly LiveStatus[] = ['waiting', 'busy', 'idle', 'recent']

/** 状態の表示名（i18n のキー）。パネルとタブが共有する。 */
export function liveStatusKey(status: LiveStatus): string {
  return `liveSessions.${status}`
}

/**
 * 状態ごとに分ける。空のグループは返さない。グループの中は**状態が変わった時刻の新しい順**
 * （返答待ちになったばかりのものが上に来る）。**並びの正本はここ**（Rust は並べない）。
 */
export function groupLiveSessions<T extends LiveSession>(
  sessions: readonly T[],
): { status: LiveStatus; sessions: T[] }[] {
  return LIVE_STATUS_ORDER.flatMap((status) => {
    const list = sessions.filter((s) => s.status === status).sort((a, b) => (b.statusSince ?? 0) - (a.statusSince ?? 0))
    return list.length > 0 ? [{ status, sessions: list }] : []
  })
}

/**
 * `path` を含む（同じか、その下にある）もののうち、**root がいちばん深いもの**。`repo` と
 * その下の `repo/packages/web` の両方が当たるなら後者。プロジェクトを引くのにも、worktree を
 * 引くのにも使う（`repo` の中に作った worktree は `repo` の下にもある）。
 */
export function deepestContaining<T>(
  items: readonly T[],
  path: string,
  rootOf: (item: T) => string,
  platformOf: (item: T) => ProjectPlatform,
): T | null {
  let best: T | null = null
  for (const item of items) {
    if (!isSameOrUnder(rootOf(item), path, platformOf(item))) continue
    if (!best || rootKey(rootOf(item)).length > rootKey(rootOf(best)).length) best = item
  }
  return best
}

/**
 * セッションの環境を見分ける鍵（#633）。`installKey` と同じ区分で、**WSL の distro の名前だけ大小を
 * 区別しない**（`wsl -d ubuntu` も `Ubuntu` に当たる。Rust の `environments` も大小を無視して畳むので、
 * 一覧・タブ・プロジェクトで綴りが違いうる）。パスの比較は変えない（Linux のパスは大小を区別する）。
 * 一覧の環境を比べるところは全部これを通す（`projectForCwd`・`liveSessionTabKey`・`liveListKey`・
 * 見出しの環境の数）。
 */
export function livePlaceKey(shell: ShellType): string {
  return shell.kind === 'wsl' ? `wsl:${shell.distro.toLowerCase()}` : installKey(shell)
}

/**
 * セッションの居るディレクトリ（`cwd`）を含む登録済みのプロジェクト（いちばん深いもの）。
 *
 * **同じ環境（`livePlaceKey`）のプロジェクトだけを見る**: `shell` は一覧を読んだアカウントの
 * シェルで、WSL のセッションの `/home/...` を Windows のプロジェクトと、別の distro の同じ
 * パスと取り違えない。
 */
export function projectForCwd<P extends { root: string; shell: ShellType }>(
  cwd: string,
  shell: ShellType,
  projects: readonly P[],
): P | null {
  const place = livePlaceKey(shell)
  return deepestContaining(
    projects.filter((p) => livePlaceKey(p.shell) === place),
    cwd,
    (p) => p.root,
    (p) => shellToPlatform(p.shell),
  )
}

/** 一覧に出す名前。題が無ければ Claude Code の付けた名前、それも無ければディレクトリ名。 */
export function liveSessionLabel(s: Pick<LiveSession, 'title' | 'name' | 'cwd'>): string {
  return s.title || s.name || basename(stripTrailingSep(s.cwd)) || s.cwd
}

/**
 * 行に出す途中経過（#814）。待っているときは待っている内容で、`waiting` が真（色を変える）。
 */
export function liveProgress(s: Pick<LiveSession, 'waitingFor' | 'job'>): { text: string; waiting: boolean } | null {
  if (s.waitingFor) return { text: s.waitingFor, waiting: true }
  return s.job?.detail ? { text: s.job.detail, waiting: false } : null
}

/** PR が利用者を待っている理由（#814）。CI の失敗、変更要求、レビュー待ち。 */
export type PrAttention = 'failing' | 'changes' | 'review'

/**
 * PR が利用者を待っているか（#814）。**`claude agents` の「Ready for review」に合わせる**: レビューが要るか、
 * チェックが落ちている open な PR。承認済みは入れない（レビューは済んでいる）。ドラフトも入れない。
 */
export function prAttention(pr: PrStatus | null): PrAttention | null {
  if (!pr || pr.state !== 'open' || pr.draft) return null
  if (pr.checks === 'failure') return 'failing'
  if (pr.review === 'changesRequested') return 'changes'
  return pr.review === 'approved' ? null : 'review'
}

/** PR の番号の色（#814）。意味は `claude agents` と同じ。状態が読めないものは `muted`。 */
export type PrTone = 'attention' | 'ok' | 'merged' | 'muted'
export function prTone(pr: PrStatus | null): PrTone {
  if (pr?.state === 'merged') return 'merged'
  if (!pr || pr.state === 'closed' || pr.draft) return 'muted'
  return prAttention(pr) || pr.checks === 'pending' ? 'attention' : 'ok'
}

/**
 * セッションに付ける review の印（#814）。PR のうち、いちばん手当てが要るものの理由。**返答待ちと稼働中には
 * 付けない**（質問への答えが先で、作業中のセッションは PR をまだ直している途中かもしれない）。
 */
export function sessionReview(s: Pick<LiveSession, 'status'>, prs: readonly (PrStatus | null)[]): PrAttention | null {
  if (s.status !== 'idle') return null
  const found = prs.map(prAttention)
  return (['failing', 'changes', 'review'] as const).find((a) => found.includes(a)) ?? null
}

/** PR の番号（URL の末尾。Rust が形を確かめている）。 */
export function prNumber(url: string): string {
  return url.slice(url.lastIndexOf('/') + 1)
}

/**
 * アカウントの見出し（#633）。「Claude Code · alice@example.com」のように、エージェントの名前と
 * アカウント（メールアドレス、無ければ設定ディレクトリの名前）を並べる。`withPlace` のときは
 * 環境（`WSL: Ubuntu` / `Windows`）も足す（一覧が 2 つ以上の環境にまたがるときだけ要る）。
 */
export function liveListTitle(
  list: Pick<LiveSessionList, 'agent' | 'shell' | 'account' | 'configDir'>,
  withPlace: boolean,
): string {
  const who = list.account ?? basename(stripTrailingSep(list.configDir))
  const place = withPlace ? livePlaceLabel(list.shell) : null
  return [agentById(list.agent)?.label ?? list.agent, who, place].filter(Boolean).join(' · ')
}

/** 環境の短い名前。固有名詞なので i18n に出さない（`shellProfileLabel` と同じ扱い）。 */
export function livePlaceLabel(shell: ShellType): string {
  if (shell.kind === 'wsl') return `WSL: ${shell.distro}`
  return shell.kind === 'unix' ? 'Local' : 'Windows'
}

/**
 * 見出しの環境。WSL のときだけ distro を持つ（ロゴを選ぶのと、`showDistro` のとき文字で添えるのに使う）。
 */
export type LivePlace =
  | { kind: 'wsl'; label: string; distro: string; logo: WslLogo; showDistro: boolean }
  | { kind: 'windows' | 'local'; label: string }

/** ロゴを写してある distro（`lib/brandIcons.ts`）。ほかは `linux`（Tux）。 */
export type WslLogo = 'ubuntu' | 'arch' | 'opensuse' | 'alpine' | 'kali' | 'linux'

/**
 * WSL の distro の名前 → ロゴの種類。名前の先頭（大小を問わない）で当てる（`Ubuntu-22.04` も `ubuntu`）。
 * **知らない distro は `linux`（Tux）**（Debian・Fedora・Rocky など、写していないものも含む）。種類から
 * コンポーネントへの写像は `lib/brandIcons.ts` の `WSL_LOGOS`（ここは Vue を読まない）。
 */
export function wslLogoOf(distro: string): WslLogo {
  const name = distro.toLowerCase()
  const known: WslLogo[] = ['ubuntu', 'arch', 'opensuse', 'alpine', 'kali']
  return known.find((prefix) => name.startsWith(prefix)) ?? 'linux'
}

/**
 * アカウントの見出しの部品（#633）。パネルの見出し・詳細のタブの見出し・切り替えのボタンが共有する
 * （描くのは `components/LiveAccountHeading.vue`）。**エージェントと環境はアイコンで出し、文字は `label`
 * （`title` と読み上げ）に持たせる**。アカウントを見分ける部分（`who`）は文字のまま。
 *
 * - `withPlace`：一覧が 2 つ以上の環境にまたがるときだけ環境を出す
 * - `withDistro`：WSL の distro が 2 つ以上あるときだけ distro の名前を文字で添える（アイコンが同じなので、
 *   名前が無いと見分けられない）
 */
export interface LiveListHeading {
  agent: AgentId
  /** エージェントの表示名（`AgentDef.label`）。 */
  agentLabel: string
  /** 環境（`withPlace` のときだけ）。 */
  place: LivePlace | null
  /** アカウントを見分ける部分。メールアドレス、無ければ設定ディレクトリの名前。 */
  who: string
  /** 全部を文字にしたもの（`liveListTitle` と同じ）。 */
  label: string
}

export function liveListHeading(
  list: Pick<LiveSessionList, 'agent' | 'shell' | 'account' | 'configDir'>,
  withPlace: boolean,
  withDistro: boolean,
): LiveListHeading {
  const shell = list.shell
  const label = livePlaceLabel(shell)
  const place: LivePlace =
    shell.kind === 'wsl'
      ? { kind: 'wsl', label, distro: shell.distro, logo: wslLogoOf(shell.distro), showDistro: withDistro }
      : { kind: shell.kind === 'unix' ? 'local' : 'windows', label }
  return {
    agent: list.agent,
    agentLabel: agentById(list.agent)?.label ?? list.agent,
    place: withPlace ? place : null,
    who: list.account ?? basename(stripTrailingSep(list.configDir)),
    label: liveListTitle(list, withPlace),
  }
}

/**
 * アカウントの並び（#633）。**セッションの状態や、Rust が返す順では動かない固定の順**: 今のプロジェクトの
 * アカウントを先頭に、残りは `liveListKey` の順（エージェント → 環境 → 設定ディレクトリ）。
 *
 * Rust が返す順は申告の新しい順（`declared_config_dirs`。`SessionStart` のたびに書き直される）を含み、
 * 今のプロジェクト以外のアカウントはセッションがあるときだけ現れるので、別のアカウントでセッションを
 * 始めるたびに並びが入れ替わる。並びはフロントで決め直す。
 */
export function stableLiveOrder<T extends { key: string; current: boolean }>(sections: readonly T[]): T[] {
  return [...sections].sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  })
}

/**
 * パネルの並び（#633）。開いているアカウントを `stableLiveOrder` で並べ、その下に折り畳んだアカウントを
 * 同じ順でまとめる。今のプロジェクトのアカウントも、畳まれていれば畳んだほうに入る。
 */
export function panelLiveOrder<T extends { key: string; current: boolean }>(
  sections: readonly T[],
  isCollapsed: (key: string) => boolean,
): T[] {
  const ordered = stableLiveOrder(sections)
  return [...ordered.filter((s) => !isCollapsed(s.key)), ...ordered.filter((s) => isCollapsed(s.key))]
}

/**
 * 行の描画の鍵。**セッション id だけでは重なる**: `claude --resume` で同じ会話を 2 つ目のプロセスが
 * 開くと、同じ id の記録が 2 つ並ぶ。pid は Codex に無いので、id と組にする。
 */
export function liveRowKey(row: Pick<LiveSession, 'pid' | 'sessionId'>): string {
  return `${row.pid ?? ''}:${row.sessionId}`
}

/**
 * セッションとターミナルのタブを突き合わせる鍵（#633）。**エージェント・環境・セッション id の組**:
 * 一覧はアカウントと環境をまたぐので、id だけだと、同じ会話を写した別の環境の行がそのタブを指す。
 * **Claude の設定ディレクトリは入れない**（タブはそれを知らない。mod の報告にも保存にも無い）。
 * 同じ環境の同じエージェントで id が重なるのは、記録のディレクトリごと写したときだけ。
 */
export function liveSessionTabKey(agent: AgentId, shell: ShellType, sessionId: string): string {
  return `${agent}\n${livePlaceKey(shell)}\n${sessionId}`
}

/** 一覧を見分ける鍵（エージェント・環境・設定ディレクトリ）。描画の `key` と行の持ち主に使う。 */
export function liveListKey(list: Pick<LiveSessionList, 'agent' | 'shell' | 'configDir'>): string {
  return `${list.agent}\n${livePlaceKey(list.shell)}\n${list.configDir}`
}

/** パネルで折り畳んだアカウント（`liveListKey` の並び）の置き場（#633。マシンの中だけで同期しない）。 */
export const LIVE_COLLAPSED_KEY = 'pike:live-sessions-collapsed'
/** 詳細のタブで選んでいるアカウント（`liveListKey`。`null` は「すべて」）の置き場（#633）。 */
export const LIVE_TAB_ACCOUNT_KEY = 'pike:live-sessions-account'
/** 覚えておく折り畳みの数。使わなくなったアカウントの鍵が溜まり続けないよう、古いものから捨てる。 */
const MAX_COLLAPSED = 50

/** 保存した値を鍵の並びとして読む（手で編集された値や版の違う Pike が書いた値は捨てる）。 */
export function asKeyList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/**
 * 折り畳みの並びで `key` を畳んだ（`collapse`）／開いた新しい並び。**切り替えではなく、なりたい状態を
 * 渡す**: 呼ぶ側は保存先を読み直してから渡すので、別のウィンドウが先に畳んでいると、切り替えでは
 * 押した本人の見ている向きと逆になる。畳んだものは末尾に足し、`MAX_COLLAPSED` を超えたら先頭
 * （いちばん前に畳んだもの）から捨てる。
 */
export function withCollapsedKey(keys: readonly string[], key: string, collapse: boolean): string[] {
  const rest = keys.filter((k) => k !== key)
  return collapse ? [...rest, key].slice(-MAX_COLLAPSED) : rest
}

/**
 * 詳細のタブに出すアカウント。`selected` が今の一覧に無ければ（そのアカウントのセッションが終わった）
 * 「すべて」として扱う。**保存した値は消さない**（またセッションが動き出せば、そのアカウントに戻る）。
 */
export function selectedSections<T extends { key: string }>(sections: readonly T[], selected: string | null): T[] {
  const one = selected ? sections.find((s) => s.key === selected) : undefined
  return one ? [one] : [...sections]
}

/**
 * 一覧の並べ方（#748）。`status` は状態ごと（返答待ち・稼働中・アイドル・最近）、`project` はプロジェクトごと
 * （プロジェクトのグループ → プロジェクト → セッション）。パネルと詳細のタブで 1 つの値を共有する。
 */
export type LiveViewMode = 'status' | 'project'
/** 並べ方の置き場（マシンの中だけ。見る人の好みだが、折り畳みと同じ置き場にそろえる）。 */
export const LIVE_VIEW_KEY = 'pike:live-sessions-view'
/** 長く動いていないアイドルのセッションを隠すか（#748）。並べ方と同じく、パネルと詳細のタブで共有する。 */
export const LIVE_HIDE_STALE_KEY = 'pike:live-sessions-hide-stale'
/** プロジェクトごとの表示で畳んだプロジェクト（`LiveFolder.key`）の置き場（#748）。 */
export const LIVE_FOLDER_COLLAPSED_KEY = 'pike:live-sessions-folder-collapsed'

export function asLiveViewMode(value: unknown): LiveViewMode {
  return value === 'project' ? 'project' : 'status'
}

/** 「その他」（登録済みのプロジェクトに当たらないセッション）のまとまりの鍵。プロジェクトの id と重ならない。 */
export const LIVE_OTHER_FOLDER = '\u0000other'

/** プロジェクトごとの表示の 1 つのまとまり（#748）。`project` が null なら「その他」。 */
export interface LiveFolder<T, P> {
  /** プロジェクトの id（「その他」は `LIVE_OTHER_FOLDER`）。折り畳みの鍵にも使う。 */
  key: string
  project: P | null
  /** 状態の順（返答待ちが先）、同じ状態の中は状態が変わった時刻の新しい順（`groupLiveSessions` と同じ）。 */
  sessions: T[]
}

/** プロジェクトのグループ（#203）1 つぶん。`name` が null のものは見出しを出さない（グループの無いプロジェクトと「その他」）。 */
export interface LiveFolderGroup<T, P> {
  name: string | null
  folders: LiveFolder<T, P>[]
}

/**
 * プロジェクトごとにまとめる（#748）。**並びはプロジェクトパネルのグループ表示と同じ**: グループの無い
 * プロジェクトが先頭、次に `groups`（#203 の並び）の順で各グループ、グループの中は手で並べた順
 * （`order`）→ 名前の順。**登録済みのプロジェクトに当たらないセッションは末尾の「その他」**にまとめる。
 * セッションの無いプロジェクトとグループは出さない。
 *
 * まとまりの規則を新しく持たない（Herdr のようにフォルダを手で作ったりパスの規則で集めたりしない）。
 * プロジェクトのグループに無い名前のグループ（別のウィンドウが足した直後など）は、知っているグループの後ろに名前の順で置く。
 */
export function groupLiveByProject<
  T extends LiveSession & { project: P | null },
  P extends { id: string; name: string; group?: string; order?: number },
>(rows: readonly T[], groups: readonly string[]): LiveFolderGroup<T, P>[] {
  const byProject = new Map<string, { project: P; sessions: T[] }>()
  const other: T[] = []
  for (const row of rows) {
    if (!row.project) {
      other.push(row)
      continue
    }
    const hit = byProject.get(row.project.id)
    if (hit) hit.sessions.push(row)
    else byProject.set(row.project.id, { project: row.project, sessions: [row] })
  }
  const groupOf = (p: P) => p.group?.trim() || null
  const known = new Set(groups)
  const extra = [...new Set([...byProject.values()].map((f) => groupOf(f.project)))]
    .filter((g): g is string => !!g && !known.has(g))
    .sort((a, b) => a.localeCompare(b))
  const sortSessions = (list: readonly T[]) => groupLiveSessions(list).flatMap((g) => g.sessions)
  const folderList = [...byProject.values()]
  const out: LiveFolderGroup<T, P>[] = []
  for (const name of [null, ...groups, ...extra]) {
    const folders = folderList
      .filter((f) => groupOf(f.project) === name)
      .sort((a, b) => byManualOrder(a.project, b.project))
      .map((f) => ({ key: f.project.id, project: f.project, sessions: sortSessions(f.sessions) }))
    if (folders.length > 0) out.push({ name, folders })
  }
  if (other.length > 0) {
    out.push({ name: null, folders: [{ key: LIVE_OTHER_FOLDER, project: null, sessions: sortSessions(other) }] })
  }
  return out
}

/** 畳んだまとまりに並べる印の数（#748。Herdr と同じ 8 個。超えたぶんは `+N`）。 */
export const MAX_STATUS_MARKS = 8

/**
 * 畳んだまとまり（アカウント・プロジェクト）に並べる状態の印（#748）。**状態の順に並べる**（返答待ちが先頭に来て、
 * 畳んでもどこに返答待ちがあるかが分かる）。`MAX_STATUS_MARKS` を超えたぶんは `more` に数える。
 */
export function liveStatusMarks<T extends Pick<LiveSession, 'status' | 'statusSince'>>(
  sessions: readonly T[],
  max = MAX_STATUS_MARKS,
): { marks: T[]; more: number } {
  const sorted = [...sessions].sort((a, b) => LIVE_STATUS_ORDER.indexOf(a.status) - LIVE_STATUS_ORDER.indexOf(b.status))
  return { marks: sorted.slice(0, max), more: Math.max(0, sorted.length - max) }
}

/**
 * 長く動いていないとみなす長さ（#748）。閉じ忘れたセッションを薄く出すのに使う。**Herdr の 1 日ではなく 2 時間**
 * （利用者の判断）。1 日だと、その日のうちに放置したセッションが薄くならず、見つける役に立たない。
 */
export const LIVE_STALE_MS = 2 * 60 * 60 * 1000

/**
 * 長く動いていないセッションか（#748）。**状態が `LIVE_STALE_MS` のあいだ変わっていないもの**で、稼働中は
 * 含めない（長いターンは動いている）。状態が変わった時刻を持たないものも含めない。
 */
export function isStaleLiveSession(s: Pick<LiveSession, 'status' | 'statusSince'>, now: number): boolean {
  return s.status !== 'busy' && s.statusSince !== null && now - s.statusSince >= LIVE_STALE_MS
}

/**
 * キーで前後へ移るときの行き先（#748）。`order` は一覧の順、`current` は今いる行の位置（無ければ -1）。
 * 端では反対の端へ回る。`pick` に当たる行だけを数える（「次の返答待ち」）。当たる行が今いる行だけならその位置、
 * 1 つも無ければ null。
 */
export function nextLiveIndex<T>(
  order: readonly T[],
  current: number,
  step: 1 | -1,
  pick: (row: T) => boolean = () => true,
): number | null {
  const n = order.length
  if (n === 0) return null
  // 今いる行が無いときは、進むなら先頭から、戻るなら末尾から探す。
  const start = current < 0 ? (step === 1 ? -1 : n) : current
  for (let i = 1; i <= n; i++) {
    const at = (((start + step * i) % n) + n) % n
    // 最後（i === n）は今いる行に戻る。当たるのがそれだけなら、そこを選び直す。
    if (pick(order[at])) return at
  }
  return null
}

/**
 * 押したときにどこへ移るかの説明（i18n のキー）。行き先の決め方は `stores/liveSessions.ts` の
 * `jump` が正本で、ここはその段をそのまま言う。
 */
export function liveSessionJumpKey(row: { tabId: string | null; attachId: string | null; project: unknown }): string {
  if (row.tabId) return 'liveSessions.jumpTab'
  if (row.attachId) return 'liveSessions.jumpAttach'
  return row.project ? 'liveSessions.jumpProject' : 'liveSessions.jumpDir'
}
