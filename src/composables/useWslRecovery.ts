/**
 * WSL が固まったときに再起動するかを聞き、再起動のあとで画面を取り直す（#769）。
 *
 * 固まったかの判定と `wsl --shutdown` の実行は Rust（`wsl_health.rs` の doc）。ここが持つのは
 * 「誰が、いつ聞くか」と「再起動のあとに何を作り直すか」の 2 つ。
 *
 * - **聞くのは前に出ているウィンドウだけ。** 知らせは全ウィンドウに届くので、全部で聞くと
 *   同じ確認が重なる。裏のウィンドウは、前に出たときに確かめ直してから聞く。ほかの確認が
 *   開いているときも同じで、閉じてから確かめ直す（`held`）
 * - **断ったら `DECLINED_QUIET_MS` のあいだ聞かない**（全ウィンドウで共有）。固まっている
 *   あいだは時間切れが続くので、覚えないと断るたびに聞き直す。手で再起動する入口は
 *   コマンドパレットと、WSL のターミナルのタブの右クリック（`restartWslManually`。後者は、
 *   パレットの無いグローバルモードのウィンドウのため）
 * - **経過は全ウィンドウで受ける。** 止まるのは WSL 全体なので、頼んだのがどのウィンドウでも、
 *   WSL のターミナルを持つウィンドウはそれぞれ自分のぶんを作り直す
 */

import { listen } from '@tauri-apps/api/event'
import { watch } from 'vue'
import { t } from '../i18n'
import { isWindowsHost } from '../lib/host'
import { loadJson, saveJson } from '../lib/storage'
import { wslCheck, wslRestart } from '../lib/tauri'
import { windowFocused } from '../lib/window'
import { useGitStore } from '../stores/git'
import { useProjectStore } from '../stores/project'
import { useStatusMessageStore } from '../stores/statusMessage'
import { useTabStore } from '../stores/tabs'
import { useWorktreeStore } from '../stores/worktree'
import type { ShellType } from '../types/tab'
import { confirmWithOption, dialogOpen, infoDialog } from './useConfirmDialog'
import { fsWatcher } from './useFsWatcher'

/** Rust の `RestartPayload` と同じ形。 */
type WslRestartPayload =
  | { phase: 'started' }
  | { phase: 'done'; error: string | null }
  | { phase: 'failed'; error: string }

const DECLINED_KEY = 'pike:wsl-restart-declined'
const DECLINED_QUIET_MS = 10 * 60_000
const PROBLEM_STATUS_MS = 15_000

/** 再起動の途中か。 */
let restarting = false
/** 始まった再起動の回数。確認を開いているあいだに別のウィンドウが再起動したことを見分ける。 */
let restarts = 0
/**
 * 再起動が始まる前から終わっていた WSL のターミナル。利用者が読むために残しているものなので、
 * 開き直さない。**開き直すほうを覚えないこと**: 再起動の途中で開いたターミナル（プロジェクトを
 * 切り替えたときの復元も）も一緒に止まるのに、一覧から漏れる。
 */
let endedBefore = new Set<string>()
/** 前の再起動が失敗して、開き直せていないターミナル。次に再起動できたときに開き直す。 */
let unrecovered = new Set<string>()
/** 聞けないあいだ（ウィンドウが裏にいる・ほかの確認が開いている）に固まった知らせが来た distro。 */
const held = new Set<string | null>()

/** シェルの指定が無いターミナルは、Windows では既定の distro で開く（`pty_spawn`）。 */
export function isWslShell(shell: ShellType | undefined): boolean {
  return shell ? shell.kind === 'wsl' : isWindowsHost
}

/**
 * 再起動のあとで開き直すターミナルか。`TerminalTab` はこれが真のあいだ、シェルが終わっても
 * タブを閉じない（閉じると開き直す相手が無くなる）。
 */
export function awaitsWslRestart(tabId: string): boolean {
  return restarting && interrupted().includes(tabId)
}

/** 再起動で止まった（止まる）ターミナル。 */
function interrupted(): string[] {
  return wslTerminals()
    .map((tab) => tab.id)
    .filter((id) => !endedBefore.has(id))
}

/** ターミナルが何も出さない（`TerminalTab` の見張り）。WSL なら固まっていないか確かめる。 */
export function reportSilentTerminal(shell: ShellType | undefined) {
  if (isWslShell(shell)) void wslCheck(distroOf(shell)).catch(() => {})
}

function distroOf(shell: ShellType | undefined): string | null {
  return shell?.kind === 'wsl' ? shell.distro : null
}

/**
 * WSL で動くターミナル。**保持中のほかのプロジェクトのもの（#264）も含める**ので、
 * `visibleTabs` ではなく `tabs` を読む。WSL を止めると、見えていないシェルも終わる。
 */
function wslTerminals() {
  return useTabStore().tabs.flatMap((tab) => (tab.kind === 'terminal' && isWslShell(tab.shell) ? [tab] : []))
}

/** このウィンドウが使っている distro（プロジェクト → 開いているターミナルの順。無ければ既定）。 */
function windowDistro(): string | null {
  return distroOf(useProjectStore().currentProject?.shell) ?? distroOf(wslTerminals()[0]?.shell)
}

function projectUsesWsl(): boolean {
  return useProjectStore().currentProject?.shell.kind === 'wsl'
}

function recentlyDeclined(): boolean {
  return Date.now() - Number(loadJson<unknown>(DECLINED_KEY, 0)) < DECLINED_QUIET_MS
}

async function onUnresponsive(distro: string | null) {
  if (restarting || recentlyDeclined()) return
  if (!projectUsesWsl() && wslTerminals().length === 0) return
  if (!canAsk()) {
    held.add(distro)
    return
  }
  const answer = await askToRestart(t('wsl.unresponsive'), distro)
  if (answer === 'declined') saveJson(DECLINED_KEY, Date.now())
  // 答える前に別のダイアログへ置き換わった。それが閉じたら確かめ直す。
  if (answer === 'displaced') held.add(distro)
}

/** いま確認を出してよいか。ほかの確認には割り込まない。 */
function canAsk(): boolean {
  return windowFocused.value && !dialogOpen()
}

async function askToRestart(message: string, distro: string | null): Promise<'ok' | 'declined' | 'displaced'> {
  const before = restarts
  const { ok, displaced } = await confirmWithOption(`${message}\n\n${t('wsl.restartWarning')}`, '')
  if (displaced) return 'displaced'
  if (!ok) return 'declined'
  // 答えるまでのあいだに別のウィンドウが再起動していたら、もう一度止める理由は無い。
  if (restarts === before) {
    await wslRestart(distro).catch((e) => reportProblem(t('wsl.restartFailed', { error: String(e) })))
  }
  return 'ok'
}

/**
 * コマンドパレットとタブの右クリックの「WSL を再起動」。固まっているかに関わらず、確認してから
 * 再起動する。**ここで取りやめても、固まったときの確認は止めない**（`DECLINED_KEY` を書かない）。
 */
export function restartWslManually() {
  if (restarting) return
  void askToRestart(t('wsl.restartConfirm'), windowDistro())
}

/** うまくいかなかったことを知らせる。ほかのダイアログが開いていたら、閉じさせずに StatusBar に出す。 */
function reportProblem(text: string) {
  if (dialogOpen()) useStatusMessageStore().show({ text, variant: 'error', durationMs: PROBLEM_STATUS_MS })
  else void infoDialog(text)
}

function onRestart(payload: WslRestartPayload) {
  const status = useStatusMessageStore()
  if (payload.phase === 'started') {
    restarting = true
    restarts++
    held.clear()
    // -1 は起動に失敗したもの（固まっていたせいかもしれない）なので、終わっていた側に数えない。
    endedBefore = new Set(
      wslTerminals()
        .filter((tab) => tab.exitCode != null && tab.exitCode !== -1 && !unrecovered.has(tab.id))
        .map((tab) => tab.id),
    )
    status.show({ text: t('wsl.restarting'), variant: 'loading' })
    return
  }
  restarting = false
  const ids = interrupted()
  const concerned = projectUsesWsl() || ids.length > 0
  if (payload.phase === 'failed') {
    unrecovered = new Set(ids)
    status.hide()
    if (concerned) reportProblem(t('wsl.restartFailed', { error: payload.error }))
    return
  }
  unrecovered = new Set()
  localStorage.removeItem(DECLINED_KEY)
  for (const id of ids) useTabStore().respawnTerminal(id)
  if (projectUsesWsl()) refreshProject()
  if (payload.error === null) {
    status.show({ text: t('wsl.restarted'), variant: 'success' })
    return
  }
  status.hide()
  if (concerned) reportProblem(t('wsl.bootFailed', { error: payload.error }))
}

/**
 * プロジェクトの画面を取り直す。監視を張り直すと、ファイルツリー・エディタ・プレビューが
 * `fsWatcher.onRestart` の道で読み直す。編集中のタブは警告バーが出るだけで、中身は残る。
 */
function refreshProject() {
  void useGitStore()
    .refreshAll()
    .catch(() => {})
  void useWorktreeStore().loadWorktrees()
  void fsWatcher.recover()
}

let initialized = false

export async function initWslRecovery() {
  if (initialized || !isWindowsHost) return
  initialized = true
  watch(canAsk, (can) => {
    if (!can) return
    // 待っているあいだに直ったかもしれないので、すぐ聞かずに確かめ直す。
    for (const distro of held) void wslCheck(distro).catch(() => {})
    held.clear()
  })
  await listen<{ distro: string | null }>('wsl_unresponsive', (e) => void onUnresponsive(e.payload.distro))
  await listen<WslRestartPayload>('wsl_restart', (e) => onRestart(e.payload))
}
