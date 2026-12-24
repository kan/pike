// 外部の CLI で取る一覧の入れ物（#795）。`just test-ts` で走る。
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { computed } from 'vue'
import {
  createListCache,
  emptyRemoteList,
  fetchInto,
  invalidateList,
  needsFetch,
  RETRY_AFTER_ERROR_MS,
  settleList,
  staleSince,
} from '../src/lib/listCache.ts'

describe('settleList', () => {
  test('失敗しても、前に取れた一覧と時刻を残す', () => {
    const list = emptyRemoteList<number>()
    settleList(list, [1, 2], null, 1000)
    assert.equal(staleSince(list), null)
    settleList(list, [], 'timed out', 2000)
    assert.deepEqual(list.items, [1, 2])
    assert.equal(list.error, 'timed out')
    assert.equal(staleSince(list), 1000)
    settleList(list, [3], null, 3000)
    assert.deepEqual(list.items, [3])
    assert.equal(staleSince(list), null)
  })

  test('1 度も取れていない失敗では、前の一覧があると言わない', () => {
    const list = emptyRemoteList<number>()
    settleList(list, [], 'no auth', 1000)
    assert.equal(staleSince(list), null)
  })
})

describe('needsFetch', () => {
  test('未取得・時間切れ・操作のあとは取り直し、取得中と新しいものは取り直さない', () => {
    assert.equal(needsFetch(null, 100, 1000), true)
    const list = emptyRemoteList<number>()
    assert.equal(needsFetch(list, 100, 1000), true)
    settleList(list, [], null, 1000)
    assert.equal(needsFetch(list, 100, 1099), false)
    assert.equal(needsFetch(list, 100, 1100), true)
    list.loading = true
    assert.equal(needsFetch(list, 100, 5000), false)
    list.loading = false
    settleList(list, [], null, 5000)
    invalidateList(list)
    assert.equal(needsFetch(list, 100, 5001), true)
  })

  test('失敗のあとは、少し待ってから取り直す。操作のあとは待たない', () => {
    const list = emptyRemoteList<number>()
    list.triedAt = 1000
    settleList(list, [], 'x', 1000)
    assert.equal(needsFetch(list, 100, 1000 + RETRY_AFTER_ERROR_MS - 1), false)
    assert.equal(needsFetch(list, 100, 1000 + RETRY_AFTER_ERROR_MS), true)
    invalidateList(list)
    assert.equal(needsFetch(list, 100, RETRY_AFTER_ERROR_MS), true)
  })
})

describe('fetchInto', () => {
  const ok = (items: number[]) => ({ items, error: null })

  test('結果を入れて loading を下ろす。投げられた失敗も帯に出す', async () => {
    const list = emptyRemoteList<number>()
    const running = fetchInto(list, async () => ok([1]))
    assert.equal(list.loading, true)
    assert.equal(await running, true)
    assert.equal(list.loading, false)
    assert.deepEqual(list.items, [1])
    const failed = await fetchInto(list, () => Promise.reject(new Error('boom')))
    assert.equal(failed, false)
    assert.match(list.error ?? '', /boom/)
    assert.deepEqual(list.items, [1])
  })

  test('null なら一覧に触らず、loading だけ下ろす', async () => {
    const list = emptyRemoteList<number>()
    settleList(list, [1], null, 1000)
    assert.equal(await fetchInto(list, async () => null), false)
    assert.equal(list.loading, false)
    assert.equal(list.fetchedAt, 1000)
  })

  test('古い取得は、応答も loading も書かない', async () => {
    const list = emptyRemoteList<number>()
    let finishOld = (_: { items: number[]; error: null }) => {}
    let finishNew = finishOld
    const old = fetchInto(list, () => new Promise((resolve) => (finishOld = resolve)))
    const next = fetchInto(list, () => new Promise((resolve) => (finishNew = resolve)))
    finishOld(ok([1]))
    assert.equal(await old, false)
    assert.equal(list.loading, true)
    assert.deepEqual(list.items, [])
    finishNew(ok([2]))
    assert.equal(await next, true)
    assert.deepEqual(list.items, [2])
  })

  test('操作で古くなった一覧には、飛んでいた応答を入れない', async () => {
    const list = emptyRemoteList<number>()
    let finish = (_: { items: number[]; error: null }) => {}
    let stillCurrent = () => true
    const running = fetchInto(list, (isCurrent) => {
      stillCurrent = isCurrent
      return new Promise((resolve) => (finish = resolve))
    })
    invalidateList(list)
    assert.equal(list.loading, false)
    assert.equal(stillCurrent(), false)
    finish(ok([1]))
    assert.equal(await running, false)
    assert.deepEqual(list.items, [])
    assert.equal(needsFetch(list, 100), true)
  })
})

describe('createListCache', () => {
  test('長く使っていないものから捨てる', () => {
    const cache = createListCache(() => emptyRemoteList<number>(), 2)
    cache.take('a')
    cache.take('b')
    cache.take('a')
    cache.take('c')
    assert.notEqual(cache.peek('a'), null)
    assert.equal(cache.peek('b'), null)
    assert.notEqual(cache.peek('c'), null)
  })

  test('computed は、あとから作った一覧と書き込みの両方に追従する', () => {
    const cache = createListCache(() => emptyRemoteList<number>())
    const items = computed(() => cache.peek('a')?.items ?? null)
    assert.equal(items.value, null)
    const list = cache.take('a')
    assert.deepEqual(items.value, [])
    settleList(list, [7], null)
    assert.deepEqual(items.value, [7])
  })

  test('前置で集める', () => {
    const cache = createListCache(() => emptyRemoteList<number>())
    cache.take('p\ngithub\nmain')
    cache.take('p\ngithub\ndev')
    cache.take('p\ncircleci\nmain')
    assert.equal(cache.matching('p\ngithub\n').length, 2)
  })
})
