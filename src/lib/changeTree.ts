/**
 * Git パネルの変更ファイルの一覧をディレクトリのツリーにする（#747）。純粋な計算だけで、
 * 開閉の状態と描画は `GitPanel.vue` が持つ。
 *
 * - **区切りは `/` だけを見る。** git は Windows のシェルでも `/` で返す（`core.quotePath=false`
 *   を付けた porcelain v2）。`\` で割ると、名前に `\` を含む WSL のファイルが分かれる
 * - **リネームの行は新しい名前の側に置く。** `GitFileChange.path` が新しい名前（`origPath` が
 *   元の名前）なので、`path` だけを見ればそうなる
 * - **子が 1 つのディレクトリしかないディレクトリは 1 行に畳む**（`src/components/panels`）。
 *   変更は深いところに散ることが多く、畳まないと、ファイル 1 つのために見出しの行が何段も並ぶ
 */

export interface ChangeTreeDir<T> {
  kind: 'dir'
  /** 畳んだ先のディレクトリのパス（`src/components/panels`）。開閉の状態の鍵 */
  path: string
  /** 表示する名前。畳んだときは `components/panels` のように `/` でつないだもの */
  name: string
  children: ChangeTreeNode<T>[]
  /** 配下のすべてのファイル（ディレクトリの行のステージ / アンステージに渡す） */
  files: T[]
}

export interface ChangeTreeFile<T> {
  kind: 'file'
  name: string
  item: T
}

export type ChangeTreeNode<T> = ChangeTreeDir<T> | ChangeTreeFile<T>

/** 描画用に平らにした 1 行。`depth` は字下げの段数 */
export type ChangeTreeRow<T> = (ChangeTreeDir<T> | ChangeTreeFile<T>) & { depth: number }

interface MutableDir<T> {
  path: string
  dirs: Map<string, MutableDir<T>>
  files: ChangeTreeFile<T>[]
}

function compareName(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })
}

/** パスの一覧からツリーを組む。並びはディレクトリが先、その中は名前順（ファイルツリーと同じ） */
export function buildChangeTree<T extends { path: string }>(items: readonly T[]): ChangeTreeNode<T>[] {
  const root: MutableDir<T> = { path: '', dirs: new Map(), files: [] }
  for (const item of items) {
    const parts = item.path.split('/').filter((p) => p !== '')
    const name = parts.pop()
    if (name === undefined) continue
    let dir = root
    for (const part of parts) {
      let next = dir.dirs.get(part)
      if (!next) {
        next = { path: dir.path ? `${dir.path}/${part}` : part, dirs: new Map(), files: [] }
        dir.dirs.set(part, next)
      }
      dir = next
    }
    dir.files.push({ kind: 'file', name, item })
  }
  return finish(root)
}

function finish<T>(dir: MutableDir<T>): ChangeTreeNode<T>[] {
  const dirs = [...dir.dirs.entries()].sort(([a], [b]) => compareName(a, b)).map(([name, child]) => toDir(name, child))
  const files = [...dir.files].sort((a, b) => compareName(a.name, b.name))
  return [...dirs, ...files]
}

function toDir<T>(name: string, dir: MutableDir<T>): ChangeTreeDir<T> {
  // 子がディレクトリ 1 つだけなら、その子と 1 行にまとめる
  let label = name
  let cur = dir
  while (cur.files.length === 0 && cur.dirs.size === 1) {
    const [childName, child] = [...cur.dirs.entries()][0]
    label = `${label}/${childName}`
    cur = child
  }
  const children = finish(cur)
  return { kind: 'dir', path: cur.path, name: label, children, files: collectFiles(children) }
}

function collectFiles<T>(nodes: ChangeTreeNode<T>[]): T[] {
  return nodes.flatMap((n) => (n.kind === 'dir' ? n.files : [n.item]))
}

/** 描画する行に平らにする。`collapsed` に入っているディレクトリの子は出さない */
export function flattenChangeTree<T>(
  nodes: readonly ChangeTreeNode<T>[],
  collapsed: ReadonlySet<string>,
): ChangeTreeRow<T>[] {
  const rows: ChangeTreeRow<T>[] = []
  const walk = (list: readonly ChangeTreeNode<T>[], depth: number) => {
    for (const node of list) {
      rows.push({ ...node, depth })
      if (node.kind === 'dir' && !collapsed.has(node.path)) walk(node.children, depth + 1)
    }
  }
  walk(nodes, 0)
  return rows
}
