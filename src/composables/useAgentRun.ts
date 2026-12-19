/**
 * ターミナルで動くエージェントの状態を受け取る（#437）。
 *
 * 出所は Pike が同梱する Claude Code の mod で、経路は入力待ちの知らせ（`useAgentNotice`）と
 * 同じ（`pike agent-hook --state=…` → WM_COPYDATA → Rust の `agent_hook::try_handle_notice`
 * → このウィンドウへの `agent_state`）。**判断の正本は `src-tauri/src/agent_hook.rs` の
 * `StateKind`**（何を状態として持ち、何を持たないか）。
 *
 * ここが持つのは**タブへ写す**ことだけ（`TerminalTab.agentRun`）。タブバーの印と、エージェント
 * 状態タブの一覧がそれを読む。**報告は起きた順に届く**（mod が 1 本ずつ送る。`register.ts` の
 * `enqueue`）ので、ここでは順序を疑わない。
 */

import { getCurrentWindow } from '@tauri-apps/api/window'
import type { AgentId } from '../lib/agents'
import { useTabStore } from '../stores/tabs'
import type { AgentRun, TerminalTab } from '../types/tab'

/** Rust の `AgentState`（`agent_hook.rs`）。 */
interface AgentStateReport {
  ptyId: string
  agent: AgentId
  /** 綴りの正本は Rust の `StateKind`。 */
  state: 'session' | 'running' | 'waiting' | 'idle' | 'ended'
  sessionId: string | null
  context: NonNullable<AgentRun['context']> | null
  /** `idle` のときに添えられる、セッションを再開できる場所。 */
  root: string | null
  /** `ended` のとき、利用者が自分で抜けたか。 */
  left: boolean
}

let initialized = false

export async function initAgentRun() {
  if (initialized) return
  initialized = true
  // **このウィンドウ宛てだけ受ける**（`useAgentNotice` と同じ規約。Rust が pty id から
  // ウィンドウを引いて `emit_to` する）。
  await getCurrentWindow().listen<AgentStateReport>('agent_state', (event) => {
    applyState(event.payload)
  })
}

function applyState(report: AgentStateReport) {
  const tabStore = useTabStore()
  const tab = tabStore.terminalByPty(report.ptyId)
  if (!tab) return
  // **許可の確認に答えが出たら、「まだ見ていない」印も下ろす。** 待ちの表示は印と状態を
  // 合わせて読む（`isAgentWaiting`）ので、印だけ残ると、進み出したあとも待っていると出る
  // （分割して見えているタブで答えた場合など、タブを選び直さない経路がある）。
  if (tab.agentRun?.phase === 'waiting' && report.state !== 'waiting') tabStore.markTabAwaiting(tab.id, false)
  const run = nextRun(tab.agentRun, report)
  tabStore.setAgentRun(tab.id, run)
  tabStore.setAgentLeft(tab.id, report.state === 'ended' && report.left)
  rememberSession(tab, run, report)
}

/**
 * 復元で再開する相手（`TerminalTab.agentSession`）を覚える / 忘れる。
 *
 * **覚えるのは、記録があると分かっているセッションだけ。** 記録の無い id を指定して
 * 再開すると「見つからない」で終わる。
 *
 * - ターンが走ったら覚える。1 度も送っていないセッションは記録を持たない
 * - 復元で再開した直後のセッションは、始まった時点で覚える（`restore.session`。再開できた
 *   以上、記録はある）。**復元のときに先に覚えさせない**のは、再開に失敗した id
 *   （記録が掃除された、worktree へ移っていた）を次の起動でも使い続けないため。失敗すれば
 *   どの報告も来ないので、何も覚えないまま保存され、次は「続きから」に落ちる
 * - 別のセッションが始まったら忘れる（`/clear`、`/resume`）。覚え直すのは次のターン
 * - 利用者が自分で抜けたら忘れる（`left`）。**Pike を閉じて PTY が kill されたときの
 *   終わりでは忘れない**（次の起動で再開する相手を自分で消すことになる）
 */
function rememberSession(tab: TerminalTab, run: AgentRun | undefined, report: AgentStateReport) {
  const tabStore = useTabStore()
  // **再開できる場所は、届いていないあいだ前の値を引き継ぐ。** `run.root` はターンの終わりに
  // しか届かず、セッションの開始（復元の直後、自動の圧縮）で一度空になる。そのまま書くと、
  // 覚えていた worktree の場所を消してしまい、次の復元がタブの場所で再開して失敗する。
  const resumed = tab.restore?.session
  const kept = tab.agentSession?.id === run?.sessionId ? tab.agentSession?.dir : resumed?.dir
  const current = run?.sessionId ? { agent: run.agent, id: run.sessionId, dir: run.root ?? kept } : undefined
  switch (report.state) {
    case 'ended':
      if (report.left) tabStore.setAgentSession(tab.id, undefined)
      break
    case 'running':
      if (current) tabStore.setAgentSession(tab.id, current)
      break
    case 'idle':
      // 再開できる場所はターンの終わりに届く。覚えている相手のものなら書き足す
      // （worktree へ移ったターンのあとは、ここで移動先に替わる）。
      if (current && tab.agentSession?.id === current.id && tab.agentSession.dir !== current.dir) {
        tabStore.setAgentSession(tab.id, current)
      }
      break
    case 'session':
      if (resumed?.agent === report.agent) tabStore.setAgentSession(tab.id, current)
      else if (tab.agentSession && tab.agentSession.id !== current?.id) tabStore.setAgentSession(tab.id, undefined)
      break
  }
}

function nextRun(prev: AgentRun | undefined, report: AgentStateReport): AgentRun | undefined {
  switch (report.state) {
    case 'ended':
      return undefined
    case 'session':
      // **いまの状態は引き継ぐ。** `SessionStart` はターンの途中にも来る（自動の圧縮）。
      // コンテキストは捨てる: 新しいセッションでも圧縮のあとでも、前の値はもう違う。
      // 再開できる場所も捨てる（別のセッションのものかもしれない。次のターンの終わりに届く）。
      return { agent: report.agent, sessionId: report.sessionId ?? undefined, phase: prev?.phase ?? 'idle' }
    case 'running':
    case 'waiting':
      return { ...prev, agent: report.agent, phase: report.state }
    case 'idle':
      return {
        ...prev,
        agent: report.agent,
        phase: 'idle',
        context: report.context ?? prev?.context,
        root: report.root ?? prev?.root,
      }
  }
}
