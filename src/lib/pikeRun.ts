/** `pike run`（#787）の、コマンド行と返す出力の組み立て。純粋な関数だけを置く。 */

import { isBashKind, isPowershellFamily, quoteArg, type ShellType } from '../types/tab'

/** `--output` で返す量の上限。画面の行数と文字数。 */
export const OUTPUT_LINES = 200
const OUTPUT_CHARS = 16_000

/** 引用しなくても、そのシェルが 1 語として読む文字だけでできているか。 */
function isBareWord(shell: ShellType, arg: string): boolean {
  // PowerShell は `@` `,` `.` `:` `~` などを演算子や変数として読むことがあるので、狭く取る。
  return isPowershellFamily(shell.kind) ? /^[\w-]+$/.test(arg) : /^[\w./:=@+-]+$/.test(arg)
}

/**
 * 引数の並びをコマンド行にする。1 つだけなら、そのままシェルのコマンド行として扱う
 * （`pike run "a | b"`。ssh や `docker exec sh -c` の作法と違い、引用しない）。
 */
export function commandLine(shell: ShellType, args: string[]): string {
  if (args.length === 1) return args[0]
  const words = args.map((arg) => (isBareWord(shell, arg) ? arg : quoteArg(shell, arg)))
  const line = words.join(' ')
  // PowerShell では、引用した先頭は文字列の式になる。`&` を付けて初めて実行される。
  return isPowershellFamily(shell.kind) && words[0] !== args[0] ? `& ${line}` : line
}

/**
 * 画面の行から、コマンドの出力だけを取り出す。`exitedLine` は Pike が書いた「終了しました」の行。
 * 対話中の bash は `exit` のときに `exit` か `logout`（ble.sh なら `[ble: exit]`）を書くので、
 * それも落とす。
 */
export function commandOutput(shell: ShellType, lines: string[], exitedLine: string): string {
  const out = [...lines]
  const dropBlankTail = () => {
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
  }
  dropBlankTail()
  if (out[out.length - 1] === exitedLine) out.pop()
  dropBlankTail()
  while (isBashKind(shell.kind) && /^(exit|logout|\[ble: exit.*\])$/.test(out[out.length - 1] ?? '')) out.pop()
  dropBlankTail()
  while (out.length > 0 && out[0].trim() === '') out.shift()
  // 絵文字の途中で切れた半端な文字が残ると、Rust が JSON として読めず、返事が届かない。
  return out
    .join('\n')
    .slice(-OUTPUT_CHARS)
    .replace(/\p{Cs}/gu, '')
}
