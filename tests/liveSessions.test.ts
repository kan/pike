import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  asKeyList,
  groupLiveByProject,
  groupLiveSessions,
  isStaleLiveSession,
  LIVE_OTHER_FOLDER,
  LIVE_STALE_MS,
  liveListHeading,
  liveListKey,
  liveListTitle,
  liveProgress,
  liveSessionJumpKey,
  liveSessionLabel,
  liveSessionTabKey,
  liveStatusMarks,
  nextLiveIndex,
  panelLiveOrder,
  prNumber,
  projectForCwd,
  prTone,
  selectedSections,
  sessionReview,
  stableLiveOrder,
  withCollapsedKey,
  wslLogoOf,
} from '../src/lib/liveSessions'
import type { PrStatus } from '../src/types/issues'
import type { LiveSession } from '../src/types/liveSession'
import type { ShellType } from '../src/types/tab'

function session(id: string, status: LiveSession['status'], statusSince: number | null): LiveSession {
  return {
    pid: 1,
    sessionId: id,
    cwd: '/home/me/x',
    name: null,
    status,
    waitingFor: null,
    startedAt: null,
    statusSince,
    version: null,
    title: null,
    gitBranch: null,
    attachId: null,
    job: null,
  }
}

test('途中経過は、待っているときは待っているもの、ふだんは detail を出す', () => {
  const job = { detail: 'CI を待っている', prs: [] }
  const base = session('a', 'idle', 1)
  assert.equal(liveProgress(base), null)
  assert.deepEqual(liveProgress({ ...base, job }), { text: 'CI を待っている', waiting: false })
  assert.deepEqual(liveProgress({ ...base, job, waitingFor: 'Which color?' }), { text: 'Which color?', waiting: true })
})

test('review の印は、手当ての要る PR を持つアイドルのセッションにだけ付ける', () => {
  const pr = (over: Partial<PrStatus> = {}): PrStatus => ({
    state: 'open',
    draft: false,
    checks: 'success',
    review: null,
    ...over,
  })
  const idle = session('a', 'idle', 1)
  assert.equal(sessionReview(idle, [pr()]), 'review')
  assert.equal(sessionReview(idle, [pr(), pr({ review: 'changesRequested' })]), 'changes')
  assert.equal(sessionReview(idle, [pr({ review: 'approved', checks: 'failure' }), pr()]), 'failing')
  assert.equal(sessionReview(idle, [pr({ review: 'approved' }), pr({ state: 'merged', checks: 'failure' })]), null)
  assert.equal(sessionReview(idle, [pr({ draft: true }), null]), null)
  assert.equal(sessionReview(session('b', 'busy', 1), [pr()]), null)
  assert.equal(sessionReview(session('c', 'waiting', 1), [pr()]), null)

  assert.equal(prTone(null), 'muted')
  assert.equal(prTone(pr()), 'attention')
  assert.equal(prTone(pr({ review: 'approved' })), 'ok')
  assert.equal(prTone(pr({ review: 'approved', checks: 'pending' })), 'attention')
  assert.equal(prTone(pr({ state: 'merged' })), 'merged')
  assert.equal(prTone(pr({ state: 'closed' })), 'muted')
  assert.equal(prNumber('https://github.com/kan/pike/pull/817'), '817')
})

test('返答待ち・稼働中・アイドルの順に分け、空のグループは出さない', () => {
  const groups = groupLiveSessions([session('a', 'idle', 1), session('b', 'waiting', 2), session('c', 'idle', 3)])
  assert.deepEqual(
    groups.map((g) => [g.status, g.sessions.map((s) => s.sessionId)]),
    [
      ['waiting', ['b']],
      // グループの中は状態が変わった時刻の新しい順。時刻の無いものは末尾。
      ['idle', ['c', 'a']],
    ],
  )
  assert.deepEqual(groupLiveSessions([]), [])
})

const wsl: ShellType = { kind: 'wsl', distro: 'Ubuntu' }
const otherWsl: ShellType = { kind: 'wsl', distro: 'Debian' }
const pwsh: ShellType = { kind: 'powershell' }

test('cwd を含むプロジェクトのうち、root のいちばん深いものを選ぶ', () => {
  const projects = [
    { id: 'repo', root: '/home/me/repo', shell: wsl },
    { id: 'web', root: '/home/me/repo/packages/web', shell: wsl },
    { id: 'repo-old', root: '/home/me/repo-old', shell: wsl },
  ]
  assert.equal(projectForCwd('/home/me/repo/packages/web/src', wsl, projects)?.id, 'web')
  assert.equal(projectForCwd('/home/me/repo/.claude/worktrees/x', wsl, projects)?.id, 'repo')
  // 名前の前置が同じだけの隣のディレクトリを取り違えない。
  assert.equal(projectForCwd('/home/me/repo-old', wsl, projects)?.id, 'repo-old')
  assert.equal(projectForCwd('/home/me/other', wsl, projects), null)
})

test('別の場所（distro・Windows）のプロジェクトとは照合しない', () => {
  const projects = [
    { id: 'debian', root: '/home/me/repo', shell: otherWsl },
    { id: 'win', root: 'C:\\Users\\me\\repo', shell: pwsh },
  ]
  assert.equal(projectForCwd('/home/me/repo', wsl, projects), null)
  // Windows は大小と区切りを区別しない。
  assert.equal(projectForCwd('c:\\users\\me\\repo\\src', pwsh, projects)?.id, 'win')
})

test('名前は題 → Claude Code の名前 → ディレクトリ名の順', () => {
  assert.equal(liveSessionLabel({ title: '題', name: 'x-1', cwd: '/a/b' }), '題')
  assert.equal(liveSessionLabel({ title: null, name: 'x-1', cwd: '/a/b' }), 'x-1')
  assert.equal(liveSessionLabel({ title: null, name: null, cwd: 'C:\\a\\b\\' }), 'b')
})

test('最近（Codex）はアイドルの後ろに並ぶ', () => {
  const groups = groupLiveSessions([session('a', 'recent', 5), session('b', 'busy', 1), session('c', 'idle', 2)])
  assert.deepEqual(
    groups.map((g) => g.status),
    ['busy', 'idle', 'recent'],
  )
})

test('アカウントの見出しはエージェント・アカウント（無ければ設定ディレクトリの名前）・環境', () => {
  const list = {
    agent: 'claude' as const,
    shell: wsl,
    account: 'a@example.com',
    configDir: '\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude',
  }
  assert.equal(liveListTitle(list, false), 'Claude Code · a@example.com')
  assert.equal(liveListTitle(list, true), 'Claude Code · a@example.com · WSL: Ubuntu')
  const codex = { agent: 'codex' as const, shell: pwsh, account: null, configDir: 'C:\\Users\\me\\.codex\\' }
  assert.equal(liveListTitle(codex, true), 'Codex · .codex · Windows')
})

test('一覧の鍵は環境と設定ディレクトリで分かれる', () => {
  const a = liveListKey({ agent: 'claude', shell: wsl, configDir: '/x' })
  assert.notEqual(a, liveListKey({ agent: 'claude', shell: otherWsl, configDir: '/x' }))
  assert.notEqual(a, liveListKey({ agent: 'codex', shell: wsl, configDir: '/x' }))
  // シェルの種類が違っても、同じ環境（Windows）なら同じ鍵。
  assert.equal(
    liveListKey({ agent: 'claude', shell: pwsh, configDir: 'C:\\c' }),
    liveListKey({ agent: 'claude', shell: { kind: 'cmd' }, configDir: 'C:\\c' }),
  )
})

test('折り畳みはなりたい状態を渡し、古いものから捨てる', () => {
  assert.deepEqual(withCollapsedKey(['a'], 'b', true), ['a', 'b'])
  // 既に畳んでいるものを畳んでも、2 つにならない（別のウィンドウが先に畳んでいた）。
  assert.deepEqual(withCollapsedKey(['a', 'b'], 'a', true), ['b', 'a'])
  assert.deepEqual(withCollapsedKey(['a', 'b'], 'a', false), ['b'])
  assert.deepEqual(withCollapsedKey([], 'a', false), [])
  const many = Array.from({ length: 50 }, (_, i) => `k${i}`)
  const next = withCollapsedKey(many, 'new', true)
  assert.equal(next.length, 50)
  assert.equal(next[0], 'k1')
  assert.equal(next[49], 'new')
  // 手で編集された値は捨てる。
  assert.deepEqual(asKeyList(['a', 1, null, 'b']), ['a', 'b'])
  assert.deepEqual(asKeyList('a'), [])
})

test('アカウントは今のプロジェクトのものを先頭に、残りは鍵の順で並ぶ（届いた順に依らない）', () => {
  const a = { key: 'claude\nwsl:ubuntu\n/b', current: false }
  const b = { key: 'claude\nwsl:ubuntu\n/a', current: false }
  const cur = { key: 'codex\nwindows\nC:', current: true }
  assert.deepEqual(
    stableLiveOrder([a, cur, b]).map((s) => s.key),
    [cur.key, b.key, a.key],
  )
  assert.deepEqual(
    stableLiveOrder([b, a, cur]).map((s) => s.key),
    [cur.key, b.key, a.key],
  )
})

test('パネルでは畳んだアカウントを下にまとめ、今のプロジェクトのものも畳めば下へ回る', () => {
  const sections = [
    { key: 'claude\nwindows\nb', current: false },
    { key: 'claude\nwindows\na', current: true },
    { key: 'claude\nwindows\nc', current: false },
  ]
  const collapsed = new Set(['claude\nwindows\na', 'claude\nwindows\nc'])
  assert.deepEqual(
    panelLiveOrder(sections, (k) => collapsed.has(k)).map((s) => s.key.slice(-1)),
    ['b', 'a', 'c'],
  )
  assert.deepEqual(
    panelLiveOrder(sections, () => false).map((s) => s.key.slice(-1)),
    ['a', 'b', 'c'],
  )
})

test('見出しの部品はエージェントと環境を分け、distro の名前は必要なときだけ持つ', () => {
  const list = { agent: 'claude' as const, shell: wsl, account: null, configDir: '/home/me/.claude-ai/' }
  const h = liveListHeading(list, true, false)
  assert.equal(h.agentLabel, 'Claude Code')
  assert.deepEqual(h.place, { kind: 'wsl', label: 'WSL: Ubuntu', distro: 'Ubuntu', logo: 'ubuntu', showDistro: false })
  assert.equal(h.who, '.claude-ai')
  assert.equal(h.label, 'Claude Code · .claude-ai · WSL: Ubuntu')
  const both = liveListHeading(list, true, true).place
  assert.equal(both?.kind === 'wsl' && both.showDistro, true)
  assert.equal(liveListHeading(list, false, true).place, null)
  assert.deepEqual(liveListHeading({ ...list, shell: pwsh }, true, true).place, { kind: 'windows', label: 'Windows' })
})

test('WSL の distro は名前の先頭でロゴを選び、知らないものは Tux にする', () => {
  assert.equal(wslLogoOf('Ubuntu-22.04'), 'ubuntu')
  assert.equal(wslLogoOf('ubuntu'), 'ubuntu')
  assert.equal(wslLogoOf('kali-linux'), 'kali')
  assert.equal(wslLogoOf('Debian'), 'linux')
  assert.equal(wslLogoOf(''), 'linux')
})

test('選んだアカウントが一覧に無ければ全部を出す', () => {
  const sections = [{ key: 'a' }, { key: 'b' }]
  assert.deepEqual(
    selectedSections(sections, 'b').map((s) => s.key),
    ['b'],
  )
  assert.deepEqual(
    selectedSections(sections, null).map((s) => s.key),
    ['a', 'b'],
  )
  assert.deepEqual(
    selectedSections(sections, 'gone').map((s) => s.key),
    ['a', 'b'],
  )
})

test('distro の名前の大小だけ違うプロジェクトとも照合する（パスの大小は区別したまま）', () => {
  const projects = [{ id: 'repo', root: '/home/me/repo', shell: wsl }]
  const lower: ShellType = { kind: 'wsl', distro: 'ubuntu' }
  assert.equal(projectForCwd('/home/me/repo/src', lower, projects)?.id, 'repo')
  assert.equal(projectForCwd('/home/me/Repo/src', lower, projects), null)
})

test('タブとの突き合わせはエージェントと環境も見る（同じ id の別の環境の行にタブを付けない）', () => {
  const key = liveSessionTabKey('claude', wsl, 'abc')
  assert.notEqual(key, liveSessionTabKey('claude', otherWsl, 'abc'))
  assert.notEqual(key, liveSessionTabKey('claude', pwsh, 'abc'))
  assert.notEqual(key, liveSessionTabKey('codex', wsl, 'abc'))
  // distro の名前の大小は問わない（タブは `ubuntu`、一覧は `Ubuntu` でありうる）。
  assert.equal(key, liveSessionTabKey('claude', { kind: 'wsl', distro: 'ubuntu' }, 'abc'))
  // 同じ環境ならシェルの種類は問わない（タブは cmd、一覧はホストの既定の PowerShell）。
  assert.equal(liveSessionTabKey('claude', pwsh, 'abc'), liveSessionTabKey('claude', { kind: 'cmd' }, 'abc'))
})

type P = { id: string; name: string; group?: string; order?: number }
function row(id: string, status: LiveSession['status'], since: number, project: P | null) {
  return { ...session(id, status, since), project }
}

test('プロジェクトごとの表示は、グループの無いもの → グループの順 → その他で並ぶ', () => {
  const a: P = { id: 'a', name: 'alpha' }
  const b: P = { id: 'b', name: 'beta', group: 'work', order: 1 }
  const c: P = { id: 'c', name: 'charlie', group: 'work', order: 0 }
  const d: P = { id: 'd', name: 'delta', group: 'hobby' }
  const rows = [
    row('1', 'idle', 1, b),
    row('2', 'waiting', 2, b),
    row('3', 'busy', 3, null),
    row('4', 'idle', 4, a),
    row('5', 'idle', 5, c),
    row('6', 'idle', 6, d),
  ]
  const out = groupLiveByProject<(typeof rows)[number], P>(rows, ['work', 'hobby'])
  assert.deepEqual(
    out.map((g) => [g.name, g.folders.map((f) => f.key)]),
    [
      [null, ['a']],
      // グループの中は手で並べた順（`order`）。
      ['work', ['c', 'b']],
      ['hobby', ['d']],
      [null, [LIVE_OTHER_FOLDER]],
    ],
  )
  // プロジェクトの中は返答待ちが先。
  assert.deepEqual(
    out[1].folders[1].sessions.map((s) => s.sessionId),
    ['2', '1'],
  )
})

test('知らないグループは知っているグループの後ろに名前の順で並び、空のグループは出さない', () => {
  const x: P = { id: 'x', name: 'x', group: 'zeta' }
  const y: P = { id: 'y', name: 'y', group: 'eta' }
  const rows = [row('1', 'idle', 1, x), row('2', 'idle', 1, y)]
  const out = groupLiveByProject<(typeof rows)[number], P>(rows, ['unused'])
  assert.deepEqual(
    out.map((g) => g.name),
    ['eta', 'zeta'],
  )
})

test('畳んだまとまりの印は返答待ちを先にして、上限を超えたぶんを数える', () => {
  const list = [session('a', 'idle', 1), session('b', 'busy', 1), session('c', 'waiting', 1), session('d', 'idle', 1)]
  const { marks, more } = liveStatusMarks(list, 3)
  assert.deepEqual(
    marks.map((m) => m.sessionId),
    ['c', 'b', 'a'],
  )
  assert.equal(more, 1)
  assert.equal(liveStatusMarks(list).more, 0)
})

test('2 時間状態が変わっていないセッションを動いていないとみなす（稼働中は除く）', () => {
  const now = 10 * LIVE_STALE_MS
  assert.equal(isStaleLiveSession({ status: 'idle', statusSince: now - LIVE_STALE_MS }, now), true)
  assert.equal(isStaleLiveSession({ status: 'waiting', statusSince: now - LIVE_STALE_MS - 1 }, now), true)
  assert.equal(isStaleLiveSession({ status: 'idle', statusSince: now - LIVE_STALE_MS + 1 }, now), false)
  assert.equal(isStaleLiveSession({ status: 'busy', statusSince: 0 }, now), false)
  assert.equal(isStaleLiveSession({ status: 'idle', statusSince: null }, now), false)
})

test('キーで移る先は端で反対側へ回り、条件に当たる行だけを数える', () => {
  const order = ['a', 'b', 'c', 'd']
  assert.equal(nextLiveIndex(order, 1, 1), 2)
  assert.equal(nextLiveIndex(order, 3, 1), 0)
  assert.equal(nextLiveIndex(order, 0, -1), 3)
  // 今いる行が無ければ、進むなら先頭、戻るなら末尾から。
  assert.equal(nextLiveIndex(order, -1, 1), 0)
  assert.equal(nextLiveIndex(order, -1, -1), 3)
  // 条件に当たる行だけ。今いる行しか当たらなければそこ、1 つも無ければ null。
  assert.equal(
    nextLiveIndex(order, 3, 1, (x) => x === 'b' || x === 'c'),
    1,
  )
  assert.equal(
    nextLiveIndex(order, 1, 1, (x) => x === 'b'),
    1,
  )
  assert.equal(
    nextLiveIndex(order, 1, 1, () => false),
    null,
  )
  assert.equal(nextLiveIndex([], -1, 1), null)
})

test('移り先の説明はタブ → 裏のセッションにつなぐ → プロジェクト → ディレクトリの順', () => {
  const key = (tabId: string | null, attachId: string | null, project: unknown) =>
    liveSessionJumpKey({ tabId, attachId, project })
  assert.equal(key('t1', 'e93b781e', {}), 'liveSessions.jumpTab')
  assert.equal(key(null, 'e93b781e', {}), 'liveSessions.jumpAttach')
  assert.equal(key(null, null, {}), 'liveSessions.jumpProject')
  assert.equal(key(null, null, null), 'liveSessions.jumpDir')
})
