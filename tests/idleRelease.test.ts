// 保持しているプロジェクトの一括解除で外してよいものの判定（#741）。`just test-ts` で走る。
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  type BusyState,
  editorPathsToCheck,
  type IdleReleaseInput,
  ptyIdsToProbe,
  releasableProjectIds,
} from '../src/lib/idleRelease.ts'
import type { Tab } from '../src/types/tab.ts'

const term = (ptyId: string | null, exitCode?: number): Tab => ({
  id: `t-${ptyId}`,
  kind: 'terminal',
  title: 'bash',
  pinned: false,
  ptyId,
  exitCode,
})

const editor = (path: string, dirty = false): Tab => ({
  id: `e-${path}`,
  kind: 'editor',
  title: dirty ? `${path} *` : path,
  pinned: false,
  path,
})

function input(
  projects: Record<string, Tab[]>,
  states: Record<string, BusyState> = {},
  waiting: string[] | null = [],
): IdleReleaseInput {
  return {
    projects: Object.entries(projects).map(([id, tabs]) => ({ id, tabs })),
    waitingPaths: waiting === null ? null : new Set(waiting),
    ptyStates: new Map(Object.entries(states)),
  }
}

describe('releasableProjectIds', () => {
  test('タブを持たない（復元待ちの）プロジェクトは外してよい', () => {
    assert.deepEqual(releasableProjectIds(input({ a: [] })), ['a'])
  })

  test('シェルだけのターミナルは外してよく、動いているものは外さない', () => {
    const got = releasableProjectIds(input({ a: [term('p1')], b: [term('p2')] }, { p1: 'idle', p2: 'busy' }))
    assert.deepEqual(got, ['a'])
  })

  test('判定できなかったターミナルと、答えの無いターミナルは外さない', () => {
    const got = releasableProjectIds(input({ a: [term('p1')], b: [term('p2')] }, { p1: 'unknown' }))
    assert.deepEqual(got, [])
  })

  test('起動の途中（pty の id がまだ無い）は外さない', () => {
    assert.deepEqual(releasableProjectIds(input({ a: [term(null)] })), [])
  })

  test('シェルが終わったターミナルは問わない', () => {
    assert.deepEqual(releasableProjectIds(input({ a: [term('p1', 0)] })), ['a'])
  })

  test('裏のセッションにつないだターミナルは問わず、外してよい', () => {
    const attached = { ...term('p1'), attachId: 'e93b781e' } as Tab
    assert.deepEqual(releasableProjectIds(input({ a: [attached] }, { p1: 'busy' })), ['a'])
    assert.deepEqual(ptyIdsToProbe([attached]), [])
  })

  test('未保存のエディタがあれば外さない', () => {
    assert.deepEqual(releasableProjectIds(input({ a: [editor('/x', true)], b: [editor('/y')] })), ['b'])
  })

  test('--wait で待たれているエディタがあれば外さない', () => {
    assert.deepEqual(releasableProjectIds(input({ a: [editor('/x')], b: [editor('/y')] }, {}, ['/x'])), ['b'])
  })

  test('待ちを読めなかったら、エディタを持つものは外さない', () => {
    assert.deepEqual(releasableProjectIds(input({ a: [editor('/x')], b: [] }, {}, null)), ['b'])
  })
})

describe('問い合わせる対象', () => {
  test('終わっていないターミナルの pty だけを問う', () => {
    assert.deepEqual(ptyIdsToProbe([term('p1'), term('p2', 1), term(null), editor('/x')]), ['p1'])
  })

  test('パスのあるエディタだけを問う', () => {
    assert.deepEqual(editorPathsToCheck([editor('/x'), editor(''), term('p1')]), ['/x'])
  })
})
