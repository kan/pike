/** 開いたシェルに打ち込んで `autoStart` を走らせる行の組み立て（純粋な関数）。 */

import { isPowershellFamily, type ShellType } from '../types/tab'

/** `$LASTEXITCODE` は外部コマンドでしか変わらない。見つからないコマンドとコマンドレットの失敗は `$?` で拾う。 */
const PS_CODE = '$pikeCode = if (-not $? -and $LASTEXITCODE -eq 0) { 1 } else { $LASTEXITCODE }'

/**
 * `closeOnExit` なら、コマンドの終了コードでシェルも終わる行にする（→ PTY が閉じ、固定して
 * いないタブは自動で閉じる）。`mustExit` は、それをどんなコマンドでも守る（`mustExitLine`）。
 */
export function autoStartLine(
  command: string,
  shellKind: ShellType['kind'] | undefined,
  opts: { closeOnExit?: boolean; mustExit?: boolean } = {},
): string {
  const powershell = isPowershellFamily(shellKind)
  if (!opts.closeOnExit) {
    if (powershell) return `cls; ${command}`
    return `${shellKind === 'cmd' ? 'cls' : 'clear'} && ${command}`
  }
  if (opts.mustExit) return mustExitLine(command, shellKind)
  // 引数の無い `exit` が直前の終了コードを引き継ぐ。**`%ERRORLEVEL%` を書かないこと**: cmd は
  // 行を読んだ時点で展開するので、コマンドを走らせる前の値（0）になる。
  if (shellKind === 'cmd') return `cls & ${command} & exit`
  if (powershell) return `cls; $global:LASTEXITCODE = 0; ${command}; ${PS_CODE}; exit $pikeCode`
  // `$?` を省かない。ble.sh の `exit` は、引数が無いと直前の終了コードを引き継がず 0 になる。
  return `clear; ${command}; exit $?`
}

/**
 * コマンドの書き方と Ctrl+C に依らず、必ずシェルが終わる行（`pike run`、#787。終わらないと
 * 呼び出し元が待ち続ける）。
 *
 * - **コマンドは文字列にして渡し、シェルに評価させる。** そのまま並べると、末尾の `# コメント`・
 *   `&`・閉じていない引用符や、cmd の `if` が、後ろの `exit` まで自分の一部にする
 * - 対話中の bash と PowerShell は、Ctrl+C で行の残り（`; exit`）を捨てる。bash は trap、
 *   PowerShell は `finally` で終わらせる。cmd は自分で終わる（どれも疑似端末で実測）
 */
function mustExitLine(command: string, shellKind: ShellType['kind'] | undefined): string {
  if (shellKind === 'cmd') {
    // 引用符も `^` で打ち消すので、外側の cmd は中身を 1 つも解釈しない。`%名前^%` は変数として
    // 展開されず、`^` が取れて内側に届く。
    return `cls & cmd /d /s /c ^"${command.replace(/[\^"&|<>()%!]/g, '^$&')}^" & exit`
  }
  if (isPowershellFamily(shellKind)) {
    // PowerShell は曲がった引用符（‘ ’ ‚ ‛）も `'` として読む。改行を挟むのは、末尾のコメントで
    // 終了コードの式が消えないようにするため。
    const quoted = `'${command.replace(/['\u2018-\u201b]/g, '$&$&')}'`
    // 中断で走るのは `finally` だけで、そこでの `exit` は効かないので、プロセスごと終わらせる。
    // **コマンドの中の `exit 5` も中断と見分けられず 130 になる**（mod のスキルに書いてある）。
    // `Out-Default` が無いと、表で出るオブジェクトは描かれる前にプロセスが終わる（外部コマンドの
    // 標準入出力は、付けても端末のまま。実測）。
    return (
      `cls; $global:LASTEXITCODE = 0; $pikeCode = 130; try { . ([scriptblock]::Create(${quoted} + "\`n" + '${PS_CODE}')) | Out-Default } ` +
      'catch { $_ | Out-Default; $pikeCode = 1 } finally { [Environment]::Exit($pikeCode) }'
    )
  }
  // 引用の中では履歴の展開（`!`）も起きない。trap した信号は、子では既定に戻る。
  return `clear; trap 'exit 130' INT; eval '${command.replace(/'/g, "'\\''")}'; exit $?`
}
