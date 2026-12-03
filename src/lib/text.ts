/**
 * 文字列を HTML へ組み立てるときの共有部品。
 *
 * **`Html` は「エスケープ済み」を型で持つための印**（#284）。プレビューの HTML は文字列の
 * 連結で組むので、「この文字列はもうエスケープしてある」という前提が散文のコメントにしか
 * 現れない状態になりやすい。実際、rst の `anchor()` が生の URL を属性へ差し込んで、引用符で
 * 属性から抜けられる形になっていた。ブランド型にしておけば、生の文字列を属性へ渡す経路は
 * その場でコンパイルエラーになる。
 *
 * `Html` は `string` の部分型なので、テンプレートリテラルにも `innerHTML` にもそのまま置ける。
 * 逆向き（`string` → `Html`）だけが `escapeHtml` か `asHtml` を通る。
 */

declare const HTML_BRAND: unique symbol

export type Html = string & { readonly [HTML_BRAND]: true }

/**
 * 1 文字を数値文字参照にする。**どの文字を逃がすかは呼ぶ側が決める**（`escapeHtml` は HTML の
 * 特殊文字、rst のプレビューは伏せ字に使う私用領域の文字）。書式だけをここに 1 つ持つ。
 */
export function charEntity(c: string): string {
  return `&#${c.charCodeAt(0)};`
}

/**
 * `& < > " '` を数値文字参照にする。**引用符まで含める**のは、属性値へ差し込む用途があるため
 * （`&#34;` はブラウザが属性を読むときにデコードするので、値としては元のまま働く）。
 */
export function escapeHtml(s: string): Html {
  return s.replace(/[&<>"']/g, charEntity) as Html
}

/**
 * 「これは HTML として扱ってよい」と明示する。**自分で組み立てたタグか、既にエスケープ済みの
 * 文字列から切り出したものにだけ使う。** 生の入力に使うと `escapeHtml` を素通しするのと同じ
 * なので、呼ぶ場所には理由を書く。
 */
export function asHtml(s: string): Html {
  return s as Html
}

/** 正規表現に文字列をそのまま埋めるためのエスケープ。 */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 区切り文字で 1 行を欄に割る（RFC 4180 の引用符に対応）。`"` の中の区切りは区切りではなく、
 * `""` は 1 つの `"`。CSV プレビュー（`.csv` / `.tsv`）と rst の `csv-table` が共有する。
 */
/**
 * `query` の出現位置を [start, end) で返す（diff タブ・設定画面の絞り込み・プレビューの検索が
 * 共有する）。`limit` 件を超えたら 1 件多く見つけたところで止める（打ち切ったかを呼ぶ側が
 * 件数で判定できるように）。
 */
export function findRanges(text: string, query: string, caseSensitive: boolean, limit = Infinity): [number, number][] {
  if (!query) return []
  const hay = caseSensitive ? text : text.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()
  const ranges: [number, number][] = []
  for (let from = hay.indexOf(needle); from !== -1; from = hay.indexOf(needle, from + needle.length)) {
    ranges.push([from, from + needle.length])
    if (ranges.length > limit) break
  }
  return ranges
}

/**
 * 表をタブ区切りの文字列にする（CSV プレビューの選択のコピー）。Excel やスプレッドシートに
 * 貼ると、そのまま行と列に分かれる形。タブ・改行・引用符を含むセルは `splitDelimited` と同じ
 * 規則（引用符で囲み、中の引用符は 2 つ重ねる）で包む。
 */
export function joinTsv(rows: string[][]): string {
  return rows.map((r) => r.map((s) => quoteDelimitedCell(s, '\t')).join('\t')).join('\n')
}

/** 区切り・改行・引用符を含むセルだけを引用符で囲み、中の引用符を 2 つ重ねる（`splitDelimited` が読み戻せる形）。 */
export function quoteDelimitedCell(s: string, delimiter: string): string {
  return /[\r\n"]/.test(s) || s.includes(delimiter) ? `"${s.replaceAll('"', '""')}"` : s
}

/**
 * 区切りの 1 行をセルに分ける（RFC 4180 の引用符）。`ranges` を渡すと、各セルの元の綴りの範囲
 * （`[from, to)`）もそこへ積む（`replaceDelimitedCell` が境目を同じ規則で読むため）。
 */
export function splitDelimited(line: string, delimiter: string, ranges?: [number, number][]): string[] {
  const cells: string[] = []
  let cur = ''
  let quoted = false
  let start = 0
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i++
        } else quoted = false
      } else cur += c
      continue
    }
    if (c === '"') quoted = true
    else if (c === delimiter) {
      cells.push(cur)
      ranges?.push([start, i])
      start = i + 1
      cur = ''
    } else cur += c
  }
  cells.push(cur)
  ranges?.push([start, line.length])
  return cells
}
