/**
 * ターミナルのシェルから `pike.exe` が見つからないことを知らせる（#717）。
 *
 * 見つからないと、ターミナルで打つ `pike <file>` と `GIT_EDITOR` の `pike.exe --wait` が
 * 動かない。原因は利用者の rc か WSL の設定にあり、Pike からは直せないので、どのシェルで
 * 見つからないかと直し方を出すだけにする。調べ方は Rust の `pike_path.rs` の doc が正本。
 *
 * **契機は、そのシェルのターミナルを開いたとき**（`TerminalTab` が呼ぶ）。開いていないシェルや
 * distro を、調べるためだけに起こさない。**ウィンドウごとに 1 回**で、Rust もプロセスに 1 つ
 * 覚えているので、シェルが起きるのは Pike の起動につき 1 回になる。**見つからなかったシェルだけは、
 * 新しいターミナルを開くたびに調べ直す**（rc を直して開き直した人の印を消すため）。
 */

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { choiceDialog } from '../composables/useConfirmDialog'
import { t } from '../i18n'
import { isWindowsHost } from '../lib/host'
import { loadAskedKeys, rememberAskedKey } from '../lib/storage'
import { pikePathCheck } from '../lib/tauri'
import { type ShellType, shellId, shellProfileLabel } from '../types/tab'
import { useStatusMessageStore } from './statusMessage'

/**
 * 「今後知らせない」を選んだシェル（`shellId` の配列）。**マシンローカル**（同期の対象外）:
 * 直す先の rc も WSL の設定も、そのマシンのもの。
 */
const MUTED_KEY = 'pike:pike-path-muted'

/**
 * 調べ始めるまでの間。ターミナルの起動と同時に始めると、同じ rc をもう 1 本が評価して
 * プロンプトが出るのを遅らせる。
 */
const CHECK_DELAY = 5_000

/** 直し方の文。rc の置き場と、WSL にだけある設定が違う。 */
function adviceFor(shell: ShellType): string {
  if (shell.kind === 'wsl') return t('pikePath.adviceWsl')
  return shell.kind === 'git-bash' ? t('pikePath.adviceGitBash') : t('pikePath.advicePowershell')
}

function probe(shell: ShellType, force: boolean) {
  return pikePathCheck(shell, force).catch(() => 'unknown' as const)
}

export const usePikePathStore = defineStore('pikePath', () => {
  const asked = new Set<string>()
  const missing = ref<ShellType[]>([])
  /** 見つからなかったシェルの名前（ステータスバーのツールチップ）。空なら印を出さない。 */
  const missingLabels = computed(() => missing.value.map(shellProfileLabel).join(', '))

  function forget(shell: ShellType) {
    missing.value = missing.value.filter((s) => shellId(s) !== shellId(shell))
  }

  function isMissing(shell: ShellType): boolean {
    return missing.value.some((s) => shellId(s) === shellId(shell))
  }

  function isMuted(shell: ShellType): boolean {
    return loadAskedKeys(MUTED_KEY).includes(shellId(shell))
  }

  /**
   * べき等。タブが見えるたびに呼んでよい。「今後知らせない」を選んだシェルは起こさない。
   * `spawned` はシェルを今起こしたとき（タブを見せただけのときと分ける）。
   */
  function check(shell: ShellType | undefined, spawned: boolean): void {
    if (!isWindowsHost || !shell) return
    const key = shellId(shell)
    if (asked.has(key) && !(spawned && isMissing(shell))) return
    asked.add(key)
    if (isMuted(shell)) return
    setTimeout(async () => {
      const answer = await probe(shell, false)
      if (answer === 'found') forget(shell)
      // 待つあいだに「今後知らせない」を選ばれているか、別のタブのぶんが先に足していることがある。
      else if (answer === 'missing' && !isMissing(shell) && !isMuted(shell)) missing.value = [...missing.value, shell]
    }, CHECK_DELAY)
  }

  async function recheck(shell: ShellType): Promise<void> {
    const status = useStatusMessageStore()
    const name = shellProfileLabel(shell)
    status.show({ text: t('pikePath.checking', { shell: name }), variant: 'loading' })
    const answer = await probe(shell, true)
    if (answer === 'found') {
      forget(shell)
      status.show({ text: t('pikePath.found', { shell: name }), variant: 'success', durationMs: 5000 })
      return
    }
    const key = answer === 'missing' ? 'pikePath.stillMissing' : 'pikePath.unknown'
    status.show({ text: t(key, { shell: name }), variant: 'warn', durationMs: 5000 })
  }

  /** 原因と直し方を出す。シェルが複数あるときは、押すたびに次のシェルのぶんを出す。 */
  async function explain(): Promise<void> {
    const [shell, ...rest] = missing.value
    if (!shell) return
    missing.value = [...rest, shell]
    const choice = await choiceDialog(
      t('pikePath.message', { shell: shellProfileLabel(shell), advice: adviceFor(shell) }),
      [
        { value: 'mute', label: t('pikePath.mute') },
        { value: 'close', label: t('pikePath.close') },
        { value: 'recheck', label: t('pikePath.recheck'), primary: true },
      ],
    )
    if (choice === 'mute') {
      rememberAskedKey(MUTED_KEY, shellId(shell))
      forget(shell)
    } else if (choice === 'recheck') {
      await recheck(shell)
    }
  }

  return { missingLabels, check, explain }
})
