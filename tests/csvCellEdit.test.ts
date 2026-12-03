// セルの編集（#672）の純粋な部分: CSV の行の書き換えと、DB の未保存の変更の組み立て。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cellsOf, csvCellKey, parseCsv, replaceDelimitedCell } from '../src/lib/csvPreview'
import { canEditDbCell, dbResultToCsv, dbRowEdits, overlayDbEdits } from '../src/lib/dbViewer'
import { splitDelimited } from '../src/lib/text'
import type { DbEditInfo, DbResult } from '../src/types/db'

test('replaceDelimitedCell は書き換えたセルだけを変え、ほかの綴りを残す', () => {
  assert.equal(replaceDelimitedCell('"a",b,"c"', ',', 1, 'x'), '"a",x,"c"')
  // 1 列の表のセルを空にしても、行は消えない（空の行は読むときに飛ばす）。
  assert.equal(replaceDelimitedCell('a', ',', 0, ''), '""')
  assert.equal(parseCsv(['h', replaceDelimitedCell('a', ',', 0, '')], ',').rows.length, 1)
  // 区切り・引用符・改行を含む値だけを囲む。
  assert.equal(replaceDelimitedCell('a,b', ',', 0, 'x,y'), '"x,y",b')
  assert.equal(replaceDelimitedCell('a,b', ',', 1, 'say "hi"'), 'a,"say ""hi"""')
  // 引用符の中の区切りをセルの境目と読まない。
  assert.equal(replaceDelimitedCell('"a,b",c,d', ',', 1, 'z'), '"a,b",z,d')
  assert.equal(replaceDelimitedCell('"a "" b",c', ',', 0, 'q'), 'q,c')
  // セルが足りなければ空のセルを足して届かせる。
  assert.equal(replaceDelimitedCell('a', ',', 2, 'z'), 'a,,z')
  // TSV。
  assert.equal(replaceDelimitedCell('a\tb', '\t', 1, 'x\ty'), 'a\t"x\ty"')
  // 書いたものは読み戻せる。
  const line = replaceDelimitedCell('a,b,c', ',', 1, 'p,"q"')
  assert.deepEqual(splitDelimited(line, ','), ['a', 'p,"q"', 'c'])
})

test('parseCsv は行の本文の中の位置を持つ（空の行も数える）', () => {
  const data = parseCsv(['h1,h2', '', 'a,b', 'c,d'], ',')
  assert.deepEqual(
    data.rows.map((r) => ('at' in r ? r.at : null)),
    [3, 4],
  )
})

const result: DbResult = {
  columns: ['id', 'name', 'data'],
  rows: [
    ['1', 'a', 'x'],
    ['2', null, 'y'],
    ['3', 'c'.repeat(11), 'z'],
    [`${'9'.repeat(11)}`, 'd', 'w'],
  ],
  truncated: false,
}
const info: DbEditInfo = { key: ['id'], readonly: ['id', 'data'], notNull: ['id'], cellMaxChars: 10 }

test('canEditDbCell は書けない列・切った値・切ったキーの行を断る', () => {
  assert.equal(canEditDbCell(result, info, 0, 1), true)
  assert.equal(canEditDbCell(result, info, 1, 1), true)
  // 主キーとバイナリなどの列。
  assert.equal(canEditDbCell(result, info, 0, 0), false)
  assert.equal(canEditDbCell(result, info, 0, 2), false)
  // 表示で切った値。
  assert.equal(canEditDbCell(result, info, 2, 1), false)
  // 主キーの値が切れている行は 1 行を指せない。
  assert.equal(canEditDbCell(result, info, 3, 1), false)
})

test('dbRowEdits は行ごとにまとめ、主キーの元の値で行を指す', () => {
  const pending = new Map<string, string | null>([
    [csvCellKey(2, 1), 'b'],
    [csvCellKey(1, 1), null],
  ])
  assert.deepEqual(dbRowEdits(result, info, pending), [
    { key: [{ column: 'id', value: '1' }], set: [{ column: 'name', value: null }] },
    { key: [{ column: 'id', value: '2' }], set: [{ column: 'name', value: 'b' }] },
  ])
})

test('overlayDbEdits は変更を重ねて印を付け、元の表は変えない', () => {
  const base = dbResultToCsv(result)
  assert.equal(overlayDbEdits(base, new Map()), base)
  const shown = overlayDbEdits(base, new Map([[csvCellKey(1, 1), 'new']]))
  assert.deepEqual(cellsOf(shown.rows[0], '\t'), ['1', 'new', 'x'])
  assert.deepEqual(cellsOf(base.rows[0], '\t'), ['1', 'a', 'x'])
  assert.equal(shown.rows[1], base.rows[1])
  assert.deepEqual([...(shown.edited ?? [])], ['1:1'])
})
