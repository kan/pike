// 固定タブを復元するときのコマンドの決め方（#437）。`just test-ts` で走る（`tsx --test`、node:test）。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { respawnCommandFor, restoreCommandFor } from '../src/lib/agents.ts'

describe('respawnCommandFor', () => {
  const agentSession = { agent: 'claude', id: '0b5c' } as const

  it('素のシェルでは何も走らせない', () => {
    assert.equal(respawnCommandFor({}), undefined)
  })

  it('手で起動したエージェントも、分かっているセッションで再開する', () => {
    assert.deepEqual(respawnCommandFor({ agentSession }), { command: 'claude --resume 0b5c', session: agentSession })
  })

  it('起動行があれば、固定タブの復元と同じ行にする', () => {
    assert.deepEqual(respawnCommandFor({ autoStart: 'claude' }), { command: 'claude --continue' })
    assert.deepEqual(respawnCommandFor({ autoStart: 'claude --model opus', agentSession }), {
      command: 'claude --model opus',
    })
  })

  it('報告の無いエージェントは、ボタンから走らせた行で再開する', () => {
    assert.deepEqual(respawnCommandFor({ launchedCommand: 'codex' }), { command: 'codex resume --last' })
    assert.deepEqual(respawnCommandFor({ autoStart: 'claude', launchedCommand: 'codex' }), {
      command: 'codex resume --last',
    })
  })

  it('自分で抜けたエージェントは起こさない', () => {
    assert.equal(respawnCommandFor({ autoStart: 'claude', agentLeft: true }), undefined)
  })
})

describe('restoreCommandFor', () => {
  const session = { agent: 'claude', id: '0b5c' } as const

  it('セッションが分からなければ「続きから」に読み替える', () => {
    assert.deepEqual(restoreCommandFor('claude'), { command: 'claude --continue' })
    assert.deepEqual(restoreCommandFor('codex'), { command: 'codex resume --last' })
  })

  it('表に無い行はそのまま走らせる', () => {
    assert.deepEqual(restoreCommandFor('npm run dev'), { command: 'npm run dev' })
  })

  it('そのタブのセッションが分かっていれば id を指定して再開する', () => {
    assert.deepEqual(restoreCommandFor('claude', session), { command: 'claude --resume 0b5c', session })
    // 古い版が「続きから」に読み替えて保存した行も、同じエージェントの起動行として扱う。
    assert.deepEqual(restoreCommandFor('claude --continue', session), { command: 'claude --resume 0b5c', session })
  })

  it('再開する場所は一緒に返し、改行を含むものは場所だけ捨てる', () => {
    const at = (dir: string) => restoreCommandFor('claude', { ...session, dir }).session?.dir
    assert.equal(at('/home/kan/pike/.claude/worktrees/x'), '/home/kan/pike/.claude/worktrees/x')
    assert.equal(at('C:\\src\\my repo'), 'C:\\src\\my repo')
    assert.equal(at('C:\\src\r\ncalc.exe'), undefined)
  })

  it('利用者が書いた行と、別のエージェントの行には id を足さない', () => {
    assert.deepEqual(restoreCommandFor('claude --model opus', session), { command: 'claude --model opus' })
    assert.deepEqual(restoreCommandFor('claude --resume abc --model opus', session), {
      command: 'claude --resume abc --model opus',
    })
    assert.deepEqual(restoreCommandFor('codex', session), { command: 'codex resume --last' })
  })

  it('id の形をしていない値はシェルの行に入れない', () => {
    for (const id of ['0b5c; rm -rf ~', '$(whoami)', 'a b', '']) {
      assert.deepEqual(restoreCommandFor('claude', { agent: 'claude', id }), { command: 'claude --continue' })
    }
  })
})
