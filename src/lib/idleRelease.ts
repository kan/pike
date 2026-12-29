/**
 * 保持しているプロジェクトの一括解除（#741）で、どのプロジェクトを外してよいかを決める。
 * 判定の材料（タブ・`--wait` の待ち・ターミナルの状態）は呼び出し側（`stores/project.ts` の
 * `releaseIdleProjects`）が集めて渡す。ここはストアも Tauri も読まない（Node のテストで
 * 確かめるため）。
 *
 * **迷ったら外さない。** 一括解除は 1 件ずつ確かめない操作なので、外す条件を満たすと言い切れる
 * ものだけを返す。外さないのは次のプロジェクト:
 * - 未保存のエディタがある
 * - `pike --wait` の呼び出し元が閉じるのを待っているタブがある（待ちを読めなかったときは、
 *   エディタを持つプロジェクトをすべて外さない）
 * - シェル以外のプロセスが動いているターミナルがある。動いているかを判定できなかったものも
 *   同じ扱い（`pty_busy_states` の `unknown`。起動の途中で pty の id がまだ無いものも）
 *
 * 入力待ちのエージェントはプロセスが残っているので、動いている側に入る。タブを持たない
 * （復元待ちの）プロジェクトは外してよい。今見ているプロジェクトとピン留めしたものは呼び出し側が
 * 渡さない（`idleReleaseCandidateIds`）。
 */

import { isProbeableTerminal, isUnsavedEditor, type Tab } from '../types/tab'

/** `pty_busy_states` の答え（Rust の `BusyState`）。 */
export type BusyState = 'busy' | 'idle' | 'unknown'

export interface IdleReleaseInput {
  /** 外す候補のプロジェクトと、そのタブ（見せていないものも含む全部）。 */
  projects: { id: string; tabs: Tab[] }[]
  /** `--wait` で待たれているエディタのパス。読めなかったときは `null`。 */
  waitingPaths: ReadonlySet<string> | null
  /** pty の id → 状態。引けない id は判定できなかったものとして扱う。 */
  ptyStates: ReadonlyMap<string, BusyState>
}

/** 状態を問い合わせる必要があるターミナルの pty の id（シェルが終わったものは問わない）。 */
export function ptyIdsToProbe(tabs: Tab[]): string[] {
  return tabs.filter(isProbeableTerminal).map((t) => t.ptyId)
}

/** 待たれているかを問い合わせる必要があるエディタのパス。 */
export function editorPathsToCheck(tabs: Tab[]): string[] {
  return tabs.flatMap((t) => (t.kind === 'editor' && t.path ? [t.path] : []))
}

function canRelease(tabs: Tab[], input: IdleReleaseInput): boolean {
  for (const tab of tabs) {
    // 待ちを先に見る（`isUnsavedEditor` は型ガードなので、偽の側ではエディタの型が外れる）。
    if (tab.kind === 'editor' && tab.path && (input.waitingPaths === null || input.waitingPaths.has(tab.path))) {
      return false
    }
    if (isUnsavedEditor(tab)) return false
    // 裏のセッションにつないだタブ（`attachId`）は、閉じても失うものが無い（`isProbeableTerminal` の doc）。
    if (tab.kind === 'terminal' && tab.exitCode == null && !tab.attachId) {
      // pty の id がまだ無い＝起動の途中。何が動き出すか分からないので外さない。
      if (!tab.ptyId) return false
      if (input.ptyStates.get(tab.ptyId) !== 'idle') return false
    }
  }
  return true
}

/** 外してよいプロジェクトの id。並びは `projects` のまま。 */
export function releasableProjectIds(input: IdleReleaseInput): string[] {
  return input.projects.filter((p) => canRelease(p.tabs, input)).map((p) => p.id)
}
