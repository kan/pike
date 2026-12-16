// Git パネルの変更ファイルのツリー（#747）。`just test-ts` で走る。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildChangeTree, flattenChangeTree } from '../src/lib/changeTree.ts'

const f = (path: string) => ({ path })

function outline(paths: string[], collapsed: string[] = []) {
  return flattenChangeTree(buildChangeTree(paths.map(f)), new Set(collapsed)).map(
    (r) => `${'  '.repeat(r.depth)}${r.kind === 'dir' ? `${r.name}/` : r.name}`,
  )
}

test('ディレクトリが先、その中は名前順に並ぶ', () => {
  assert.deepEqual(outline(['b.txt', 'src/z.ts', 'a.txt', 'docs/x.md', 'src/a.ts']), [
    'docs/',
    '  x.md',
    'src/',
    '  a.ts',
    '  z.ts',
    'a.txt',
    'b.txt',
  ])
})

test('子がディレクトリ 1 つだけのディレクトリは 1 行に畳む', () => {
  assert.deepEqual(outline(['src/components/panels/GitPanel.vue', 'src/components/panels/FileTreePanel.vue']), [
    'src/components/panels/',
    '  FileTreePanel.vue',
    '  GitPanel.vue',
  ])
})

test('枝分かれしたところで畳むのを止める', () => {
  assert.deepEqual(outline(['src/lib/a.ts', 'src/components/panels/b.vue', 'src/c.ts']), [
    'src/',
    '  components/panels/',
    '    b.vue',
    '  lib/',
    '    a.ts',
    '  c.ts',
  ])
})

test('ファイルを持つディレクトリは、子のディレクトリが 1 つでも畳まない', () => {
  assert.deepEqual(outline(['src/a.ts', 'src/lib/b.ts']), ['src/', '  lib/', '    b.ts', '  a.ts'])
})

test('畳んだディレクトリの鍵は畳んだ先のパスで、配下のファイルを全部持つ', () => {
  const [dir] = buildChangeTree([f('a/b/c/x.ts'), f('a/b/c/d/y.ts'), f('a/b/c/e/z.ts')])
  assert.equal(dir.kind, 'dir')
  if (dir.kind !== 'dir') return
  assert.equal(dir.name, 'a/b/c')
  assert.equal(dir.path, 'a/b/c')
  assert.deepEqual(dir.files.map((x) => x.path).sort(), ['a/b/c/d/y.ts', 'a/b/c/e/z.ts', 'a/b/c/x.ts'])
})

test('閉じたディレクトリの子は出さない', () => {
  assert.deepEqual(outline(['src/lib/a.ts', 'src/b.ts', 'c.ts'], ['src/lib']), ['src/', '  lib/', '  b.ts', 'c.ts'])
  assert.deepEqual(outline(['src/lib/a.ts', 'src/b.ts', 'c.ts'], ['src']), ['src/', 'c.ts'])
})

test('リネームは新しい名前（path）の側に置く', () => {
  const rows = flattenChangeTree(buildChangeTree([{ path: 'new/a.ts', origPath: 'old/a.ts' }]), new Set())
  assert.deepEqual(
    rows.map((r) => r.name),
    ['new', 'a.ts'],
  )
})

test('区切りは / だけを見る（\\ はファイル名の一部）', () => {
  assert.deepEqual(outline(['dir/a\\b.txt']), ['dir/', '  a\\b.txt'])
})
