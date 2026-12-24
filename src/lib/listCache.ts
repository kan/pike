/**
 * 外部の CLI で取る一覧を、鍵（プロジェクトや種類）ごとに残しておく入れ物（#795）。
 * issue パネルと CI パネルのストアが共有する。
 *
 * **プロジェクトを切り替えても捨てない。** 戻ったときに前の一覧をすぐ出し、古ければ裏で
 * 取り直す（`needsFetch`）。取得に失敗しても、取れていた一覧は残す（`settleList`）。
 */

import { reactive } from 'vue'

/**
 * 失敗したあと、自動で取り直すまでの最短の時間。認証切れやオフラインのように続く失敗で、
 * パネルを開き直すたびに CLI を起こさないため（更新ボタンは待たない）。
 */
export const RETRY_AFTER_ERROR_MS = 30_000

/** 1 つの一覧と、その取得の状態。`loading` と `seq` を動かすのは `fetchInto` と `invalidateList` だけ。 */
export interface RemoteList<T> {
  items: T[]
  /** 直近の取得の失敗。`items` は最後に取れたものが残っている。 */
  error: string | null
  loading: boolean
  /** 最後に取れた時刻（epoch ms）。0 は 1 度も取れていない。 */
  fetchedAt: number
  /** 最後に取りに行った時刻（epoch ms。失敗も含む）。 */
  triedAt: number
  /** 中身が古いと分かっている（操作のあと）。次に見せるときに、時間を待たずに取り直す。 */
  stale: boolean
  seq: number
}

export function emptyRemoteList<T>(): RemoteList<T> {
  return { items: [], error: null, loading: false, fetchedAt: 0, triedAt: 0, stale: false, seq: 0 }
}

/** 取得の結果を入れる。失敗なら理由だけを書き、前の一覧とその時刻は残す。 */
export function settleList<T>(list: RemoteList<T>, items: T[], error: string | null, now = Date.now()): void {
  list.error = error
  if (error !== null) return
  list.items = items
  list.fetchedAt = now
  list.stale = false
}

/**
 * 取得を 1 回走らせて `list` へ入れる。**あとから別の取得が始まったか、`invalidateList` されて
 * いたら、応答を捨てて `loading` にも触らない**（下ろすと、次の取得の最中にスピナーが消える）。
 *
 * @param fetch null を返すと、取得しなかったものとして一覧に触らない。`isCurrent` は、途中に
 *   別の待ちを挟む取得が、もう捨てられたかを見る。
 * @returns 一覧が新しくなったか。
 */
export async function fetchInto<T>(
  list: RemoteList<T>,
  fetch: (isCurrent: () => boolean) => Promise<{ items: T[]; error: string | null } | null>,
): Promise<boolean> {
  const mySeq = ++list.seq
  const isCurrent = () => mySeq === list.seq
  list.loading = true
  list.triedAt = Date.now()
  let result: { items: T[]; error: string | null } | null
  try {
    result = await fetch(isCurrent)
  } catch (e) {
    result = { items: [], error: String(e) }
  }
  if (!isCurrent()) return false
  list.loading = false
  if (!result) return false
  settleList(list, result.items, result.error)
  return result.error === null
}

/** 見せるときに取り直すか。 */
export function needsFetch(list: RemoteList<unknown> | null, maxAge: number, now = Date.now()): boolean {
  if (!list) return true
  if (list.loading) return false
  if (list.error !== null) return now - list.triedAt >= RETRY_AFTER_ERROR_MS
  return list.stale || now - list.fetchedAt >= maxAge
}

/**
 * 状態を変える操作のあとに呼ぶ。次に見せるときに、時間を待たずに取り直させる。**飛んでいる
 * 取得の応答も捨てる**（操作の前の一覧かもしれない）。その取得は `loading` を下ろさないので、ここで下ろす。
 */
export function invalidateList(list: RemoteList<unknown>): void {
  list.seq++
  list.loading = false
  list.stale = true
  list.triedAt = 0
}

/** 失敗したまま前の一覧を見せているとき、その一覧を取った時刻。それ以外は null。 */
export function staleSince(list: RemoteList<unknown> | null): number | null {
  return list?.error && list.fetchedAt > 0 ? list.fetchedAt : null
}

/**
 * 一覧を残す鍵。**root は worktree ではなくプロジェクトのもの**（`activeRoot` にしない）。
 * worktree は同じリポジトリなので、分けると切り替えるたびに同じ一覧を取り直す。
 */
export function projectListKey(project: { id: string; root: string }, ...parts: string[]): string {
  return [project.id, project.root, ...parts].join('\n')
}

export interface ListCache<L> {
  /** 見るだけ（computed から読む）。無ければ null。 */
  peek(key: string): L | null
  /** 取得の書き込み先。無ければ作り、最近使ったものとして数える。 */
  take(key: string): L
  /** 鍵がこの前置で始まるもの全部。 */
  matching(prefix: string): L[]
}

/** @param max 残す数。超えたら、いちばん長く使っていないものから捨てる。 */
export function createListCache<L extends object>(create: () => L, max = 30): ListCache<L> {
  const lists = reactive(new Map()) as Map<string, L>
  // 使った順（末尾が最新）。Map の並びで表すと、触るたびに読んでいる computed まで動く。
  let order: string[] = []
  return {
    peek: (key) => lists.get(key) ?? null,
    take(key) {
      order = [...order.filter((k) => k !== key), key]
      if (!lists.has(key)) lists.set(key, create())
      while (order.length > max) lists.delete(order.shift() as string)
      // **入れたものではなく Map から引き直す。** 返すのは reactive の側でないと、書いても描き直されない。
      return lists.get(key) as L
    },
    matching: (prefix) => [...lists.keys()].filter((k) => k.startsWith(prefix)).map((k) => lists.get(k) as L),
  }
}
