// `pike run`（#787）のコマンド行と出力の組み立て。
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { autoStartLine } from '../src/lib/autoStartLine.ts'
import { commandLine, commandOutput } from '../src/lib/pikeRun.ts'

const WSL = { kind: 'wsl', distro: 'Ubuntu' } as const
const PWSH = { kind: 'pwsh' } as const
const CMD = { kind: 'cmd' } as const

describe('commandLine', () => {
  test('1 つだけの引数はコマンド行としてそのまま使う', () => {
    assert.equal(commandLine(WSL, ['sudo apt update && echo "ok"']), 'sudo apt update && echo "ok"')
    assert.equal(commandLine(PWSH, ['gh auth login']), 'gh auth login')
  })

  test('複数の引数は、要るものだけ引用する', () => {
    assert.equal(commandLine(WSL, ['git', 'commit', '-m', "it's $x"]), "git commit -m 'it'\\''s $x'")
    assert.equal(commandLine(WSL, ['a', '']), "a ''")
    assert.equal(commandLine(CMD, ['echo', 'a b']), 'echo "a b"')
  })

  test('PowerShell は引用した先頭に & を付ける', () => {
    assert.equal(commandLine(PWSH, ['npm', 'i', '@x/y']), "npm i '@x/y'")
    assert.equal(commandLine(PWSH, ['C:/a b/x.exe', '-v']), "& 'C:/a b/x.exe' -v")
  })
})

describe('autoStartLine', () => {
  test('closeOnExit はコマンドの終了コードでシェルを終わらせる', () => {
    const close = { closeOnExit: true }
    assert.equal(autoStartLine('x', 'wsl', close), 'clear; x; exit $?')
    assert.equal(autoStartLine('x', 'cmd', close), 'cls & x & exit')
    assert.match(autoStartLine('x', 'pwsh', close), /LASTEXITCODE = 0; x; .*; exit \$pikeCode$/)
    assert.equal(autoStartLine('x', 'unix'), 'clear && x')
    assert.equal(autoStartLine('x', 'powershell'), 'cls; x')
  })

  test('mustExit は、コマンドを文字列で渡して後ろの exit を巻き込ませない', () => {
    const run = { closeOnExit: true, mustExit: true }
    assert.equal(
      autoStartLine("a 'b' #", 'git-bash', run),
      "clear; trap 'exit 130' INT; eval 'a '\\''b'\\'' #'; exit $?",
    )
    assert.match(
      autoStartLine("a 'b’ #", 'pwsh', run),
      /Create\('a ''b’’ #' \+ "`n" \+ .* finally \{ \[Environment\]::Exit/,
    )
    assert.equal(autoStartLine('a "%b%" & c', 'cmd', run), 'cls & cmd /d /s /c ^"a ^"^%b^%^" ^& c^" & exit')
  })
})

describe('commandOutput', () => {
  test('前後の空行と、シェルと Pike が書いた行を落とす', () => {
    assert.equal(commandOutput(WSL, ['', 'a', '', 'b', 'exit', '', '[done]'], '[done]'), 'a\n\nb')
    assert.equal(commandOutput(WSL, ['a', '[ble: exit 3]', '[ble: exit]', '[done]'], '[done]'), 'a')
    assert.equal(commandOutput(CMD, ['a', 'exit', '[done]'], '[done]'), 'a\nexit')
  })

  test('長ければ末尾を残す', () => {
    const out = commandOutput(CMD, ['x'.repeat(20_000), 'end'], '[done]')
    assert.equal(out.length, 16_000)
    assert.ok(out.endsWith('end'))
    // 絵文字の途中で切れても、半端な文字を残さない。
    assert.ok(commandOutput(CMD, [`${'😀'.repeat(10_000)}x`], '[done]').startsWith('😀'))
  })
})
