import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type Osc7501, ProgramRecords, parseOsc7501 } from '../src/lib/programStatus'

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')

function report(data: string): Exclude<Osc7501, { type: 'probe' }> {
  const parsed = parseOsc7501(data)
  assert.ok(parsed && parsed.type !== 'probe', `not a report: ${data}`)
  return parsed
}

test('the probe is recognized with surrounding spaces', () => {
  assert.deepEqual(parseOsc7501('?'), { type: 'probe' })
  assert.deepEqual(parseOsc7501(' ? '), { type: 'probe' })
})

test('a report is parsed with spaces around pairs and the last duplicate key wins', () => {
  const parsed = parseOsc7501(` state=working : progress=10 : app=terraform:progress=42 :title=${b64('Plan')}`)
  assert.deepEqual(parsed, {
    type: 'report',
    id: '',
    record: { state: 'working', progress: 42, app: 'terraform', title: 'Plan' },
  })
})

test('a report without a known state is dropped', () => {
  assert.equal(parseOsc7501(''), null)
  assert.equal(parseOsc7501('app=x'), null)
  assert.equal(parseOsc7501('state=sleeping'), null)
})

test('malformed pairs are skipped but the rest is read', () => {
  assert.deepEqual(parseOsc7501('noequals:=x:state=idle:app=a b'), {
    type: 'report',
    id: '',
    record: { state: 'idle' },
  })
})

test('keys outside their states and invalid values are treated as absent', () => {
  assert.deepEqual(report('state=done:kind=question:progress=5'), {
    type: 'report',
    id: '',
    record: { state: 'done' },
  })
  assert.deepEqual(report('state=blocked:kind=coffee:progress=101'), {
    type: 'report',
    id: '',
    record: { state: 'blocked' },
  })
  assert.deepEqual(report('state=blocked:kind=auth:progress=0'), {
    type: 'report',
    id: '',
    record: { state: 'blocked', kind: 'auth', progress: 0 },
  })
})

test('an invalid id drops the whole report', () => {
  assert.equal(parseOsc7501('state=idle:id='), null)
  assert.equal(parseOsc7501('state=idle:id=a//b'), null)
  assert.equal(parseOsc7501(`state=idle:id=${'a/'.repeat(8)}a`), null)
  assert.equal(parseOsc7501(`state=idle:id=${'x'.repeat(33)}`), null)
  assert.deepEqual(parseOsc7501('state=idle:id=build/test'), {
    type: 'report',
    id: 'build/test',
    record: { state: 'idle' },
  })
})

test('text with control characters, broken base64 or broken UTF-8 drops the report', () => {
  assert.equal(parseOsc7501(`state=done:msg=${b64('line1\nline2')}`), null)
  assert.equal(parseOsc7501(`state=done:title=${b64('\u009b31m')}`), null)
  // 値の文字集合には入るが、base64 として解けない（長さが 4 で割って 1 余る）。
  assert.equal(parseOsc7501('state=done:msg=AAAAA'), null)
  assert.equal(parseOsc7501(`state=done:msg=${Buffer.from([0xff, 0xfe]).toString('base64')}`), null)
})

test('padding is optional and bidi overrides are removed', () => {
  const unpadded = b64('ab').replace(/=+$/, '')
  assert.deepEqual(report(`state=done:title=${unpadded}`), {
    type: 'report',
    id: '',
    record: { state: 'done', title: 'ab' },
  })
  assert.deepEqual(report(`state=done:msg=${b64('a‮b')}`), {
    type: 'report',
    id: '',
    record: { state: 'done', msg: 'ab' },
  })
})

test('limits on encoded and decoded text and on the whole sequence are enforced', () => {
  assert.equal(parseOsc7501(`state=done:title=${b64('x'.repeat(193))}`), null)
  assert.ok(parseOsc7501(`state=done:title=${b64('x'.repeat(192))}`))
  assert.equal(parseOsc7501(`state=done:msg=${'A'.repeat(2736)}`), null)
  assert.equal(parseOsc7501(`state=done:${'zz=1:'.repeat(1000)}`), null)
})

test('clear removes the record and its descendants, or everything without an id', () => {
  const records = new ProgramRecords()
  for (const id of ['', 'build', 'build/test', 'buildx']) records.apply(report(`state=working${id ? `:id=${id}` : ''}`))
  records.apply(report('state=clear:id=build'))
  assert.equal(records.size, 2)
  assert.ok(records.get('buildx'))
  records.apply(report('state=clear'))
  assert.equal(records.size, 0)
})

test('a child inherits app from its nearest ancestor that has one', () => {
  const records = new ProgramRecords()
  records.apply(report('state=working:app=terraform'))
  records.apply(report('state=working:id=a:app=sub'))
  records.apply(report('state=blocked:id=a/b/c'))
  records.apply(report('state=blocked:id=z'))
  assert.equal(records.get('a/b/c')?.app, 'sub')
  assert.equal(records.get('z')?.app, 'terraform')
})

test('a new prompt drops working, blocked and idle but keeps done and error', () => {
  const records = new ProgramRecords()
  for (const [id, state] of [
    ['a', 'working'],
    ['b', 'blocked'],
    ['c', 'idle'],
    ['d', 'done'],
    ['e', 'error'],
  ]) {
    records.apply(report(`state=${state}:id=${id}`))
  }
  assert.equal(records.dropTransient(), true)
  assert.deepEqual([records.get('d')?.state, records.get('e')?.state, records.size], ['done', 'error', 2])
  // 何も消さなかったことを返す（プロンプトのたびに呼ばれるので、写し直さずに済む）。
  assert.equal(records.dropTransient(), false)
})

test('applying a report returns the previous state of that id', () => {
  const records = new ProgramRecords()
  assert.equal(records.apply(report('state=working:id=a')), undefined)
  assert.equal(records.apply(report('state=done:id=a')), 'working')
  assert.equal(records.apply(report('state=clear:id=a')), undefined)
})

test('the summary puts blocked first, then error, working, done and idle', () => {
  const records = new ProgramRecords()
  records.apply(report('state=done:id=a'))
  records.apply(report('state=working'))
  assert.equal(records.summary()?.state, 'working')
  records.apply(report('state=error:id=b'))
  assert.equal(records.summary()?.state, 'error')
  records.apply(report('state=blocked:id=c:kind=permission'))
  assert.deepEqual(records.summary(), { state: 'blocked', kind: 'permission' })
})

test('past the cap the least recently updated record is evicted', () => {
  const records = new ProgramRecords(2)
  records.apply(report('state=working:id=a'))
  records.apply(report('state=working:id=b'))
  records.apply(report('state=done:id=a'))
  records.apply(report('state=working:id=c'))
  assert.deepEqual([records.get('a')?.state, records.get('b'), records.get('c')?.state], ['done', undefined, 'working'])
})
