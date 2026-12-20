// Lean 4 / Rattle / AnTT のハイライト（#771 / #772）。`just test-ts` で走る。
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { type StreamParser, StringStream } from '@codemirror/language'
import { fileTypeLabelOf } from '../src/lib/fileType.ts'
import { fenceLanguage } from '../src/lib/languages.ts'
import { antt, lean, rattle } from '../src/lib/proofModes.ts'
import { tokens } from './streamTokens.ts'

const DEF = 'variableName.function'

/** `needle` を持つトークンのトークン名を、出た順に全部。 */
function styles<S>(mode: StreamParser<S>, text: string, needle: string): (string | null)[] {
  return tokens(mode, text)
    .filter(([s]) => s === needle)
    .map(([, style]) => style)
}

test('種別とフェンスの別名', () => {
  assert.equal(fileTypeLabelOf('Main.lean'), 'Lean')
  assert.equal(fileTypeLabelOf('lib.rt'), 'Rattle')
  assert.equal(fileTypeLabelOf('Lib.antt'), 'AnTT')
  for (const info of ['lean', 'lean4', 'rattle', 'antt']) assert.ok(fenceLanguage(info), info)
})

describe('Lean', () => {
  test('コメントは入れ子になり、行をまたぐ', () => {
    const t = tokens(lean, '/- a /- b -/\nstill -/ def x := 1')
    assert.equal(t.find(([s]) => s.startsWith('still'))?.[1], 'comment')
    assert.deepEqual(styles(lean, '/- a /- b -/\nstill -/ def x := 1', 'def'), ['keyword'])
  })

  test('宣言の名前は、ドットを含めて 1 つ', () => {
    assert.deepEqual(styles(lean, "theorem Nat.foo' : True := trivial", "Nat.foo'"), [DEF])
    assert.deepEqual(styles(lean, 'class inductive Foo', 'Foo'), [DEF])
    // 名前の無い instance は、型を名前と取り違えない。
    assert.deepEqual(styles(lean, 'instance : Monad M := x', 'Monad'), ['type'])
  })

  test('普通の名前にも使う語は、タクティクの位置でだけキーワード', () => {
    assert.deepEqual(styles(lean, '  cases x <;> left', 'left'), ['keyword'])
    assert.deepEqual(styles(lean, '  | node (left right : Tree)', 'left'), ['variable'])
    assert.deepEqual(styles(lean, '  next : Option Nat', 'next'), ['variable'])
    assert.deepEqual(styles(lean, '  | zero => simp', 'simp'), ['keyword'])
  })

  test('ドットの後ろはキーワードにしない', () => {
    assert.deepEqual(styles(lean, '@Bool.rec x', 'rec'), ['property'])
    assert.deepEqual(styles(lean, 'h.1.2', '1'), ['number'])
  })

  test("名前の末尾の ' と文字リテラルを見分ける", () => {
    assert.deepEqual(styles(lean, "x' + 'a'", "x'"), ['variable'])
    assert.deepEqual(styles(lean, "x' + 'a'", "'a'"), ['string'])
  })

  test('raw string は閉じの # の数を合わせる', () => {
    assert.deepEqual(styles(lean, 'r#"a "b" \\"# def', 'def'), ['keyword'])
  })

  test('first の選択肢は、普通の名前にも使う語でもタクティク', () => {
    assert.deepEqual(styles(lean, '  first | left | right', 'right'), ['keyword'])
    assert.deepEqual(styles(lean, '  first\n  | done\n  | skip', 'skip'), ['keyword'])
    // 選択肢を抜けた後の match の腕は、パターンの名前のまま。
    assert.deepEqual(styles(lean, '  first | done\n  match x with\n  | left => 1', 'left'), ['variable'])
  })

  test('文字列に埋め込んだコードの引用符で、外の文字列が閉じない', () => {
    const src = 's!"a {f "}" {x := 1}} b{\'"\'}" def'
    assert.deepEqual(styles(lean, src, 'f'), ['variable'])
    assert.deepEqual(styles(lean, src, ' b'), ['string'])
    assert.deepEqual(styles(lean, src, 'def'), ['keyword'])
    // 接頭辞の無い文字列の { } はただの文字。
    assert.deepEqual(styles(lean, '"{ def" def', 'def'), ['keyword'])
  })

  test('属性の後ろの宣言', () => {
    assert.deepEqual(styles(lean, '@[simp, foo [1]] theorem bar : x', 'simp'), ['meta'])
    assert.deepEqual(styles(lean, '@[simp, foo [1]] theorem bar : x', 'bar'), [DEF])
  })
})

describe('AnTT', () => {
  test('名前は区切り以外の並び', () => {
    const src = '+_comm : (m n : ℕ) → m + n ≡ n + m'
    assert.deepEqual(styles(antt, src, '+_comm'), [DEF])
    assert.deepEqual(styles(antt, src, '≡'), ['operator'])
    assert.deepEqual(styles(antt, src, 'ℕ'), ['type'])
  })

  test('-- は名前の始まりにあるときだけコメント', () => {
    assert.equal(tokens(antt, 'x -- y').at(-1)?.[1], 'comment')
    assert.deepEqual(styles(antt, 'a--b', 'a--b'), ['variable'])
  })

  test('from は import の行でだけキーワード', () => {
    assert.deepEqual(styles(antt, 'from std.List use map', 'from'), ['keyword'])
    assert.deepEqual(styles(antt, 'f from = from', 'from'), ['variable', 'variable'])
    assert.deepEqual(styles(rattle, 'ghost { from std.List use map };', 'from'), ['keyword'])
  })

  test('波括弧の中の束縛は宣言ではない', () => {
    assert.deepEqual(styles(antt, 'id : {A : Type} → A', 'A'), ['type', 'type'])
    assert.deepEqual(styles(antt, 'f : {n : ℕ} → T', 'n'), ['variable'])
  })

  test('instance は行頭と let の後ろ', () => {
    assert.deepEqual(styles(antt, '  x = let instance m = y in z', 'instance'), ['keyword'])
    assert.deepEqual(styles(antt, 'let instance = y in z', 'instance'), ['variable'])
    assert.deepEqual(styles(antt, 'pub instances all = a', 'instances'), ['keyword'])
  })
})

describe('Rattle', () => {
  test('契約の中は AnTT、後ろの本体は Rattle', () => {
    const src = 'fn f(self) -> u8\n    ensures named { (λ x. self.now) ≡ record { a = 1 } }\n{\n    let x = self.a;\n}'
    assert.deepEqual(styles(rattle, src, 'f'), [DEF])
    assert.deepEqual(styles(rattle, src, 'named'), ['property'])
    assert.deepEqual(styles(rattle, src, 'λ'), ['keyword'])
    // `self` は Rattle の予約語だが、AnTT ではただの名前。
    assert.deepEqual(styles(rattle, src, 'self'), ['keyword', 'variable', 'keyword'])
    assert.deepEqual(styles(rattle, src, 'let'), ['keyword'])
  })

  test('ghost の 3 つの書き方', () => {
    for (const src of ['ghost v: { λ };', 'ghost v = { λ };', 'ghost { λ };', 'ghost v: { T } = { λ };']) {
      assert.deepEqual(styles(rattle, `${src}\nlet`, 'λ'), ['keyword'], src)
      assert.deepEqual(styles(rattle, `${src}\nlet`, 'let'), ['keyword'], src)
    }
  })

  test('予約語ではない節は、後ろに { があるときだけ', () => {
    assert.deepEqual(styles(rattle, '    total_if { λ }', 'λ'), ['keyword'])
    assert.deepEqual(styles(rattle, 'let spec = 1;', 'spec'), ['variable'])
  })

  test('範囲の上限はフィールドではない', () => {
    assert.deepEqual(styles(rattle, 'for i in 0..n {}', 'n'), ['variable'])
    assert.deepEqual(styles(rattle, 'a.n', 'n'), ['property'])
  })

  test('ライフタイムと文字リテラル', () => {
    assert.deepEqual(styles(rattle, "&'a str", "'a"), ['labelName'])
    assert.deepEqual(styles(rattle, "b'\\'' 'x'", "'x'"), ['string'])
  })

  test('状態の写しは、AnTT の側も切り離す', () => {
    const st = rattle.startState?.(2)
    assert.ok(st)
    const stream = new StringStream('ensures { {- open', 4, 2)
    while (!stream.eol()) {
      stream.start = stream.pos
      rattle.token(stream, st)
    }
    const copy = rattle.copyState?.(st)
    assert.equal(copy?.antt?.comment, 1)
    assert.notEqual(copy?.antt, st.antt)
  })
})
