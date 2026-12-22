/**
 * `pike run`（#787）の依頼を受けて、呼び出し元のターミナルの横でコマンドを走らせ、結果を返す。
 *
 * 経路と終了コードの約束は `src-tauri/src/run.rs` の doc が正本。置き場は
 * `tabStore.runCommandBeside`、コマンド行の組み立ては `lib/pikeRun.ts`。
 *
 * **依頼を受けたら必ず 1 回 `runFinish` を呼ぶ。** 呼ばないと、呼び出し元がウィンドウを
 * 閉じるまで待ち続ける。
 */

import { getCurrentWindow } from '@tauri-apps/api/window'
import { watch } from 'vue'
import { t } from '../i18n'
import { hostDefaultShell } from '../lib/host'
import { pickedPathForShell, wslUncToNative } from '../lib/paths'
import { commandLine, commandOutput, OUTPUT_LINES } from '../lib/pikeRun'
import { type RunResult, runFinish } from '../lib/tauri'
import { windowFocused } from '../lib/window'
import { useSettingsStore } from '../stores/settings'
import { useTabStore } from '../stores/tabs'
import type { ShellType } from '../types/tab'
import { alertTerminal } from './useAgentNotice'
import { peekTerminal } from './useTerminalPeek'

/** Rust の `RunEvent`（`run.rs`）。 */
interface RunRequest {
  runId: string
  /** 呼び出し元のターミナル。 */
  ptyId: string
  /** Windows から見た現在地（WSL の中から呼ばれたら UNC）。 */
  cwd: string
  args: string[]
  output: boolean
}

/**
 * 終わってから画面を読むまでの待ち。xterm の書き込みは非同期で、ConPTY は最後の出力が終了より
 * 遅れて届くことがある。**タブが自動で閉じるまで（1 秒）より短くすること**。
 */
const OUTPUT_SETTLE_MS = 300

let initialized = false

export async function initPikeRun() {
  if (initialized) return
  initialized = true
  // このウィンドウ宛てだけ受ける（`useAgentNotice` と同じ規約）。
  await getCurrentWindow().listen<RunRequest>('pike_run', (event) => {
    start(event.payload)
  })
}

function start(request: RunRequest) {
  const tabStore = useTabStore()
  const finish = (result: RunResult) =>
    void runFinish(request.runId, result).catch((e: unknown) => console.error('[pike-run] reply failed:', e))

  const caller = tabStore.terminalByPty(request.ptyId)
  if (!caller) return finish({ failure: 'noTerminal' })
  const shell = caller.shell ?? shellForCwd(request.cwd)
  const cwd = cwdForShell(request.cwd, shell)
  // 開けない場所のまま起こすと、シェルはホームなどで黙って走らせる。
  if (cwd === null) return finish({ failure: 'cwd' })

  const command = commandLine(shell, request.args)
  const tabId = tabStore.runCommandBeside(caller, command, cwd, shell, (exit) => {
    if (typeof exit !== 'number') return finish({ failure: exit })
    if (!request.output) return finish({ code: exit })
    setTimeout(() => {
      const exited = t('terminal.exited', { code: String(exit) })
      finish({ code: exit, output: commandOutput(shell, peekTerminal(tabId, OUTPUT_LINES, true), exited) })
    }, OUTPUT_SETTLE_MS)
  })
  notify(tabId, command)
}

/** シェルを指定せずに開いたターミナル用。WSL の中から呼ばれたなら、現在地から distro が分かる。 */
function shellForCwd(cwd: string): ShellType {
  const unc = wslUncToNative(cwd)
  return unc ? { kind: 'wsl', distro: unc.distro } : hostDefaultShell()
}

function cwdForShell(cwd: string, shell: ShellType): string | null {
  // cmd は UNC を現在地にできない。
  if (shell.kind === 'cmd' && cwd.startsWith('\\\\')) return null
  return pickedPathForShell(cwd, shell)
}

/** 目の前に出ていなければ知らせる。答えないと進まないコマンドなので、入力待ちと同じ扱い。 */
function notify(tabId: string, command: string) {
  const tabStore = useTabStore()
  const visible = tabStore.isTabVisible(tabId)
  if ((visible && windowFocused.value) || useSettingsStore().agentNotify === 'off') return
  if (!visible) tabStore.markTabAwaiting(tabId, true)
  // 通知を押したときの行き先は pty で引くので、シェルが起きるまで待つ。
  const stop = watch(
    () => tabStore.terminalById(tabId)?.ptyId,
    (ptyId) => {
      if (ptyId === null) return
      const tab = tabStore.terminalById(tabId)
      if (tab && ptyId) void alertTerminal(tab, ptyId, t('pikeRun.started', { command }), 'run')
      stop()
    },
  )
}
