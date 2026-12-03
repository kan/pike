/**
 * Pike のほかの場所（issue・CI・Problems・Git のエラー・エディタの選択範囲）から、
 * ターミナルで動いているコーディングエージェントへ依頼を流し込む（#673）。
 *
 * **送り先はエージェントが動いているターミナル**（`resolveAgentTerminal`）。以前は
 * 「最後に使ったターミナル」へ決め打ちで送っていたので、エージェントの隣で開いた
 * シェルに依頼が入ることがあった。見つからなければ、確認したうえで既定の起動行で
 * エージェントを起動し、起動の報告を待ってから流し込む（`injectToAgent`）。
 *
 * 流し込みは bracketed paste（末尾の CR なし）で、複数行が 1 つの入力として届き、
 * 送信はされない。利用者が読んでから Enter を押す。
 */

import { watch } from 'vue'
import { t } from '../i18n'
import { AGENTS, commandMentionsAgent, launcherAgent, launcherLines } from '../lib/agents'
import { issueAgentPrompt } from '../lib/issuePrompt'
import { ptyIsBusy, ptyPasteText } from '../lib/tauri'
import { useAgentStore } from '../stores/agents'
import { useStatusMessageStore } from '../stores/statusMessage'
import { useTabStore } from '../stores/tabs'
import type { IssueKind } from '../types/issues'
import type { Tab, TerminalTab } from '../types/tab'
import { modCarriesHooks } from './useAgentHookPrompt'
import { REPORT_GRACE_MS } from './useAgentRun'
import { terminalPlace } from './useAppActions'
import { confirmDialog } from './useConfirmDialog'

export type LiveTerminal = TerminalTab & { ptyId: string }

export function isLiveTerminal(tab: Tab | null | undefined): tab is LiveTerminal {
  return !!tab && tab.kind === 'terminal' && !!tab.ptyId
}

/**
 * 「どのターミナルか」を聞く側の既定の順: 最後に使ったターミナル、アクティブなタブ、
 * ピン留め、残り。**見えているタブだけから選ぶ**（#264）。全体から拾うと、パーク中の
 * 別プロジェクトのターミナルに貼り付けたうえ、そのタブをアクティブにしてしまう。
 */
function candidateTerminals(): LiveTerminal[] {
  const tabStore = useTabStore()
  const live = tabStore.visibleTabs.filter(isLiveTerminal)
  const rank = (tab: LiveTerminal) => {
    if (tab.id === tabStore.lastTerminalId) return 0
    if (tab.id === tabStore.activeTabId) return 1
    if (tab.pinned) return 2
    return 3
  }
  // `sort` は安定なので、同じ順位のあいだはタブの並び順が残る。
  return [...live].sort((a, b) => rank(a) - rank(b))
}

/**
 * 「ターミナルの cwd をプロジェクトとして登録」（#373）が相手にするターミナル。
 * エージェントの有無は問わない（そちらは `resolveAgentTerminal`）。
 */
export function resolveTargetTerminal(): LiveTerminal | null {
  return candidateTerminals()[0] ?? null
}

/**
 * そのターミナルの起動行が動かすエージェント。起動行で開いたタブでなければ null。
 */
function launchedAgent(tab: TerminalTab) {
  const command = tab.autoStart
  if (!command) return null
  return AGENTS.find((a) => commandMentionsAgent(command, a)) ?? null
}

/**
 * エージェントが動いているか。状態の報告（`agentRun`）があれば動いている。無ければ、
 * エージェントの起動行で開いたタブで、まだ何かが動いているかで推し量る（`/exit` で抜けて
 * シェルだけが残っていれば動いていない）。
 *
 * **報告が届くはずの環境（`modCarriesHooks`）でも、報告が無いことだけで「動いていない」と
 * 決めない。** 設定が ON でも、古い Claude Code や `disableAllHooks` では mod が読まれず、
 * 報告は届かない。そこで報告だけを見ると、動いている Claude を見落として送るたびに起動を
 * 勧める。
 *
 * **手で打った `claude` は、報告が届かない環境では拾えない**（起動行を持たないので）。
 * そのときは起動の確認が出る。
 */
async function looksLikeAgent(tab: LiveTerminal): Promise<boolean> {
  if (tab.agentRun) return true
  if (tab.exitCode != null) return false
  if (!launchedAgent(tab)) return false
  return ptyIsBusy(tab.ptyId).catch(() => false)
}

/** エージェントが動いているターミナル。順は `candidateTerminals` と同じ。 */
export async function resolveAgentTerminal(): Promise<LiveTerminal | null> {
  for (const tab of candidateTerminals()) {
    if (await looksLikeAgent(tab)) return tab
  }
  return null
}

function pasteAndFocus(tab: LiveTerminal, text: string) {
  ptyPasteText(tab.ptyId, text).catch(() => {})
  // **フォーカスまで渡すのは `tabStore.focusTerminal` の仕事**（#355）。流し込んだ直後に
  // 打てないと、貼り付いた文をそのまま送るのにマウスでターミナルを 1 回押すことになる。
  useTabStore().focusTerminal(tab.id)
}

/**
 * 起動の報告が届いてから流し込むまでの間。報告はセッションの開始（`SessionStart`）と同時に
 * 来るので、入力欄が描かれるより少し前でありうる。
 */
const SETTLE_MS = 500

/** 起動したタブを待った結果。流し込める相手か、タブが閉じた・終わったか、時間切れか。 */
type Waited = LiveTerminal | 'gone' | 'timeout'

/**
 * 起動したタブにエージェントの報告が届くのを待つ。届けば流し込める相手を返す。
 * タブが閉じた・シェルが終わったなら `gone`、`REPORT_GRACE_MS` を過ぎたら `timeout`。
 */
function waitForAgent(tabId: string): Promise<Waited> {
  const tabStore = useTabStore()
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (result: Waited) => {
      stop()
      clearTimeout(timer)
      if (typeof result === 'string') resolve(result)
      else setTimeout(() => resolve(result), SETTLE_MS)
    }
    const stop = watch(
      () => tabStore.tabs.find((t) => t.id === tabId),
      (tab) => {
        if (tab?.kind !== 'terminal' || tab.exitCode != null) finish('gone')
        else if (tab.agentRun && isLiveTerminal(tab)) finish(tab)
      },
      { deep: true },
    )
    timer = setTimeout(() => finish('timeout'), REPORT_GRACE_MS)
  })
}

/**
 * 起動して報告を待っているエージェント。**待っているあいだの次の送信は、これを待つ**。
 * 起動したばかりのエージェントはまだ報告も何も無いので、探しても見つからず、
 * もう 1 つ起動を勧めてしまう。
 */
let launching: Promise<Waited> | null = null

/**
 * 既定の起動行（タブバーの「+」の先頭のエージェント）を確かめて、起動するかを聞く。
 * 起動したらそのタブの id と、報告が届くかを返す。
 */
async function launchAgentWithConsent(): Promise<{ tabId: string; reports: boolean } | null> {
  const place = terminalPlace()
  const agents = useAgentStore()
  const launcher = await agents
    .prefetch(place.shell, place.cwd ?? '')
    .then(() => agents.launchersFor(place.shell)[0])
    .catch(() => undefined)
  const line = launcher ? launcherLines(launcher)[0] : undefined
  if (!launcher || !line) {
    useStatusMessageStore().show({ text: t('terminal.injectNoAgent'), variant: 'warn' })
    return null
  }
  if (!(await confirmDialog(t('terminal.injectLaunchConfirm', { agent: line.label })))) return null
  const tabId = useTabStore().addTerminalTab({ ...place, autoStart: line.command, title: line.label })
  const reports = launcherAgent(launcher)?.id === 'claude' && modCarriesHooks()
  return { tabId, reports }
}

/** 流し込めなかった依頼をクリップボードへ写して知らせる。写せなかったらそれを言う。 */
async function copyForLater(body: string, key: 'terminal.injectCopiedForLaunch' | 'terminal.injectAgentGone') {
  const copied = await navigator.clipboard.writeText(body).then(
    () => true,
    () => false,
  )
  useStatusMessageStore().show(
    copied ? { text: t(key), variant: 'info' } : { text: t('terminal.injectCopyFailed'), variant: 'warn' },
  )
}

/**
 * 依頼をエージェントへ送る。`text` は文字列か、それを作る関数（Git のエラーは送る前に
 * fetch するので、起動の確認を済ませてから作る）。
 *
 * - エージェントが動いているターミナルがあれば、そこへ流し込んでフォーカスを渡す
 * - 無ければ起動するかを聞き、起動したら報告を待って流し込む
 * - **報告が来ない環境と、待ちきれなかったときは流し込まない。** 起動が終わったかが
 *   分からないまま流すと、エージェントの前のシェルに入る（貼り付いた依頼がそのまま
 *   コマンドとして残る）。代わりにクリップボードへ写して、貼り付けを頼む
 *
 * 送れなかった（断られた・起動できない）ときは false。
 */
export async function injectToAgent(text: string | (() => Promise<string>)): Promise<boolean> {
  const build = typeof text === 'string' ? async () => text : text
  let target = await resolveAgentTerminal()
  if (target && typeof text !== 'string') {
    // 依頼文を作るあいだ（Git のエラーは fetch を待つ）にタブが閉じたり、エージェントを
    // 抜けたりしうるので、作り終えてから探し直す。
    const body = await build()
    target = await resolveAgentTerminal()
    if (target) {
      pasteAndFocus(target, body)
      return true
    }
    return launchAndInject(async () => body)
  }
  if (target) {
    pasteAndFocus(target, await build())
    return true
  }
  // 起動を待っているエージェントがあれば、もう 1 つ起動せずにそちらを待つ。
  const pending = launching
  if (pending) {
    const [body, waited] = await Promise.all([build(), pending])
    if (typeof waited !== 'string') {
      pasteAndFocus(waited, body)
      return true
    }
    return launchAndInject(async () => body)
  }
  return launchAndInject(build)
}

async function launchAndInject(build: () => Promise<string>): Promise<boolean> {
  const launched = await launchAgentWithConsent()
  if (!launched) return false
  let wait: Promise<Waited> | null = null
  if (launched.reports) {
    wait = waitForAgent(launched.tabId)
    launching = wait
    void wait.finally(() => {
      if (launching === wait) launching = null
    })
  }
  // 起動を待つあいだに依頼文を作る（fetch など）。
  const [body, waited] = await Promise.all([build(), wait ?? Promise.resolve<Waited>('timeout')])
  if (typeof waited !== 'string') {
    pasteAndFocus(waited, body)
    return true
  }
  if (waited === 'gone') {
    await copyForLater(body, 'terminal.injectAgentGone')
    return true
  }
  // 起動を確かめられなかった。起動したタブを前に出しておく（貼り付ける先）。
  useTabStore().focusTerminal(launched.tabId)
  await copyForLater(body, 'terminal.injectCopiedForLaunch')
  return true
}

/**
 * issue なら「この issue に着手して」（#336）、PR なら「マージしたいのでレビューして」（#413）を
 * エージェントへ送る。issue パネルの 🤖 と右クリックメニュー、issue タブのボタンが共有する。
 * **文面は `lib/issuePrompt.ts` の `issueAgentPrompt` が正本**（同じ文面をクリップボードへ
 * 出す経路があるので、注入の側に置くと片方だけ古くなる）。
 */
export function injectIssuePrompt(kind: IssueKind, number: number, title: string): Promise<boolean> {
  return injectToAgent(issueAgentPrompt(kind, number, title))
}
