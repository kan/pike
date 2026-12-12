/**
 * 以前の Pike が `settings.json` に登録した hook を消すか、シェルごとに 1 度だけ聞く（#718）。
 *
 * 同じことを今は同梱の mod がするので、行が残っていても知らせが二重になることは無い
 * （Rust の `agent_hook.rs` の `MOD_ENV`）。それでも聞くのは、残った行が hook の契機の
 * たびに何もしない `pike` を起こし、Pike を消したあとは毎回エラーになるため。設定画面まで
 * 来ない人は気付きようがない。
 *
 * ## 聞く条件
 *
 * - **mod を読み込ませる設定のとき**（`agentMod`）。オフの人には、残っている行が知らせと
 *   申告を受け取る唯一の手段になる
 * - **main ウィンドウだけ**。マシン全体の話なので、復元で開く各ウィンドウが聞くことではない
 * - **プロジェクトを開いていて、そのシェル（`installKey`）についてまだ聞いていないとき**。
 *   `settings.json` の置き場はシェルで変わるので、記録も判断もシェル単位にする。契機は
 *   プロジェクトの切り替え（`App.vue` の watcher）
 * - **ポータブル版では聞かない**（#451。行を書いたのはインストール版）
 *
 * 断られたら聞き直さない。設定画面の削除ボタンが残っている。
 */

import { t } from '../i18n'
import { isPortable } from '../lib/portable'
import { loadAskedKeys } from '../lib/storage'
import { agentHookStatus, agentHookUninstall } from '../lib/tauri'
import { isMainWindow } from '../lib/window'
import { useProjectStore } from '../stores/project'
import { useSettingsStore } from '../stores/settings'
import { useStatusMessageStore } from '../stores/statusMessage'
import { installKey } from '../types/tab'
import { askOnce } from './useConfirmDialog'

/** 聞いた記録の置き場（`installKey` の配列）。**マシンローカル**（マシン上のファイルの話なので）。 */
const ASKED_KEY = 'pike:agent-hook-cleanup-asked'

/** この起動で、行が残っていないと分かったシェル（`installKey`）。切り替えのたびに読み直さない。 */
const checked = new Set<string>()

/**
 * 条件がそろっていれば聞いて、承諾されたら残っている行をまとめて消す。
 *
 * **候補は今のプロジェクトのシェルとホストのぶんだけ**（distro の一覧を渡さない）。全 distro を
 * 並べるには `wsl.exe` を起こす必要がある。網羅は設定画面の役目。
 */
export async function offerAgentHookCleanup(): Promise<void> {
  if (isPortable() || !isMainWindow() || !useSettingsStore().agentMod) return
  const projectStore = useProjectStore()
  const root = projectStore.activeRoot
  if (!root) return
  const shell = projectStore.shellForIO

  const key = installKey(shell)
  // **記録があれば IPC を投げない。** `agentHookStatus` は解決（WSL では対話ログイン
  // シェル）と候補ぶんの `settings.json` 読みを伴うので、切り替えるたびに走らせるには重い。
  if (checked.has(key) || loadAskedKeys(ASKED_KEY).includes(key)) return

  const { targets } = await agentHookStatus(shell, root, [])
  // **見つからなかったことは保存しない。** 読めなかったとき（distro の起動中など）も空で
  // 返るので、保存すると二度と聞かなくなる。次に Pike を起動したときに見直す。
  if (targets.length === 0) {
    checked.add(key)
    return
  }

  const files = targets.map((target) => `- ${target.settingsPath}`).join('\n')
  if (!(await askOnce(ASKED_KEY, key, t('settings.agentHookCleanup', { files })))) return

  // **消せなかったファイルがあることを黙って飲まない。** 聞くのは一度きりなので、承諾したのに
  // 残っていることに気付く先が設定画面しか無くなる。全部失敗したときだけ reject する
  // （Rust の `agent_hook_uninstall`）ので、そのときは消す前の一覧を出す。
  const left = await agentHookUninstall(shell, root, [], targets).then(
    (status) => status.targets,
    () => targets,
  )
  if (left.length > 0) {
    useStatusMessageStore().show({
      text: t('settings.agentHookPartial', { files: left.map((target) => target.settingsPath).join(', ') }),
      variant: 'warn',
      durationMs: 8000,
    })
  }
}
