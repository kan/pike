// StreamParser のモードを行ごとに回すテスト用の部品（#409 / #771 / #772）。
import assert from 'node:assert/strict'
import { type StreamParser, StringStream } from '@codemirror/language'

/** 行ごとに回して、`[文字列, トークン名]` を返す。空白だけのトークンは落とす。 */
export function tokens<S>(mode: StreamParser<S>, text: string): [string, string | null][] {
  const state = mode.startState?.(2) as S
  const out: [string, string | null][] = []
  for (const line of text.split('\n')) {
    if (line === '') {
      mode.blankLine?.(state, 2)
      continue
    }
    const stream = new StringStream(line, 4, 2)
    while (!stream.eol()) {
      stream.start = stream.pos
      const style = mode.token(stream, state)
      assert.ok(stream.pos > stream.start, `進まないトークン: ${line}`)
      const s = stream.current()
      if (s.trim()) out.push([s, style])
    }
  }
  return out
}
