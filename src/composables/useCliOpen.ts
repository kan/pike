import { getCurrentWindow } from '@tauri-apps/api/window'
import { openPathInTab } from '../lib/openFile'
import { wslNativeToUnc } from '../lib/paths'
import { type CliAction, type CliFileTarget, cliGetInitialAction } from '../lib/tauri'
import { globalMode } from '../lib/window'
import { useProjectStore } from '../stores/project'
import { useSettingsStore } from '../stores/settings'
import { useTabStore } from '../stores/tabs'
import { isPosixShell } from '../types/tab'

let initialized = false

/**
 * Path the tab should use for a CLI file target. In a project-less (global)
 * window file I/O runs on the Windows side, so WSL-native paths are rebuilt
 * as UNC (\\wsl.localhost\<distro>\...). Project windows keep the native
 * form — their shell config handles it.
 *
 * Must stay in sync with `wait_tab_path` in src-tauri/src/lib.rs, which
 * registers --wait files under the same form for close-signal matching.
 */
function tabPathFor(file: CliFileTarget): string {
  if (file.distro && !useProjectStore().currentProject) {
    return wslNativeToUnc(file.distro, file.path)
  }
  return file.path
}

/**
 * Open one file target in the tab kind matching its extension.
 * Exported for reuse by other path-based open flows (tab-bar file drop).
 *
 * **エディタのタブで開き直さない**（#746 の設定 `editorOpenIn` に従わない）。`pike a b c` と
 * 複数のファイルをまとめて渡す・ドロップする経路なので、開き直すと順に置き換わって最後の
 * 1 つしか残らない。`--wait` のファイルも新しいタブで待たせる。
 */
export async function openFileTarget(file: CliFileTarget) {
  await openPathInTab({ path: tabPathFor(file), line: file.line ?? undefined, reuse: false })
}

/**
 * Open a terminal on the user's configured default shell (`globalShell`),
 * dropping a cwd that shell cannot take. The same rule for an explicitly pinned
 * shell lives in `cli::terminal_cwd_for` (Rust doesn't know globalShell, so both
 * sides carry a copy) — **keep the two predicates the same shape**.
 *
 * POSIX シェル（WSL / ローカル Unix）が受け取れるのは `/` 始まりの cwd だけ。
 * Windows の cwd を渡すと WSL は /mnt/c/... へ落ち、macOS は存在しないパスを
 * 開こうとする。渡せないときは捨てて、ターミナルにホームで開かせる
 * （`pty_spawn` が WSL には `--cd ~`、Unix には `$HOME` を渡す）。
 * 逆に Windows 系のシェルは `/` 始まりを受け取れない。
 */
function openDefaultTerminal(cwd: string | undefined) {
  const shell = useSettingsStore().globalShell
  const usable = cwd !== undefined && cwd.startsWith('/') === isPosixShell(shell)
  useTabStore().addTerminalTab({ cwd: usable ? cwd : undefined, shell })
}

/**
 * Handle a CLI action in the current window.
 * Routing (which window to target) is handled on the Rust side;
 * the frontend simply opens the requested tabs.
 */
async function handleActionLocal(action: CliAction) {
  if (action.action === 'none') return

  const tabStore = useTabStore()

  if (action.action === 'openFiles') {
    // Sequential await keeps the tab order matching the argument order
    for (const file of action.files) {
      await openFileTarget(file)
    }
  } else if (action.action === 'openDirectory') {
    // 届くのは、Rust がこのディレクトリのプロジェクトを用意できなかったときだけ（#734）。
    // **シェルを省かない**: 省くと Windows では既定の distro の WSL が起きる。
    if (action.distro) {
      tabStore.addTerminalTab({ cwd: action.path, shell: { kind: 'wsl', distro: action.distro } })
    } else {
      openDefaultTerminal(action.path)
    }
  } else if (action.action === 'adoptProject') {
    // `pike <dir>` を Pike のターミナルから叩いた（#352）。**このウィンドウで開く。**
    // 一時プロジェクトの解決も、一覧が古いときの読み直しも、登録の提案（#230）も
    // `adoptProject` が持っているので、ここは行き先を決めるだけ。
    //
    // **グローバルモードなら新しいウィンドウへ逃がす。** あのモードはサイドバーも
    // QuickOpen も出さず、タブが尽きるとウィンドウごと閉じる（App.vue）ので、
    // プロジェクトを抱えると半端な状態になる。**Rust 側のラベルの判定では足りない**:
    // `main` はコールドスタートの引数次第で実行時にグローバルモードへ入る
    // （`pike --terminal` / ファイル引数）ので、ラベルからは見分けられない。
    const projectStore = useProjectStore()
    if (globalMode.value) {
      await projectStore.placeProject(action.id, 'window')
      return
    }
    await projectStore.adoptProject(action.id)
  } else if (action.action === 'openProject') {
    // Elevated admin relaunch from a project window (#138): reopen the project
    // in normal mode (session restore skipped) and add the pinned-shell terminal.
    // A project-labelled window has already switched to it (windowProjectId path),
    // so only switch when this window isn't on that project yet.
    // 一覧が古いときの読み直しは `adoptProject` の持ち物（#352）。
    const projectStore = useProjectStore()
    if (projectStore.currentProject?.id !== action.id) {
      await projectStore.adoptProject(action.id, { restoreSession: false })
    }
    const project = projectStore.currentProject
    if (project && action.shell) {
      tabStore.addTerminalTab({ cwd: projectStore.activeRoot, shell: action.shell })
    }
  } else if (action.action === 'openTerminal') {
    if (action.shell) {
      // cwd-derived shell (invoked inside WSL): keep the invocation cwd
      tabStore.addTerminalTab({ cwd: action.cwd ?? undefined, shell: action.shell })
    } else {
      // No cwd-derived shell → the user's configured default for global windows
      openDefaultTerminal(action.cwd ?? undefined)
    }
  }
}

let cachedInitial: CliAction | null = null

/**
 * Fetch and cache the pending CLI action for this window.
 * The action is consumed from the Rust side on first call; the cached
 * value is reused by initCliOpen to avoid a redundant IPC roundtrip.
 * App.vue uses the result to decide between project restore and global mode.
 */
export async function peekInitialCliAction(): Promise<CliAction> {
  cachedInitial ??= await cliGetInitialAction()
  return cachedInitial
}

export async function initCliOpen() {
  if (initialized) return
  initialized = true

  // Scope to THIS window: the Rust side targets a specific window via
  // `emit_to(label)`. The global `listen` (target `Any`) would fire in every
  // window, so opening an external file from one terminal made all other
  // windows try (and fail) to open it too.
  await getCurrentWindow().listen<CliAction>('cli_open', (event) => {
    handleActionLocal(event.payload)
  })

  const initial = cachedInitial ?? (await cliGetInitialAction())
  cachedInitial = null
  if (initial.action !== 'none') {
    await handleActionLocal(initial)
  }
}
