import type { StreamParser, StringStream } from '@codemirror/language'

/**
 * 証明を書く言語のハイライト: Lean 4（#771）と、Rattle / AnTT（#772）。
 *
 * **Lean はパッケージ（`@exercism/codemirror-lang-lean`）があるが使わない。** 文法
 * （`leanLanguage`）だけを import しても補完と記号入力のコードが落ちず、JS が約 88KB 増え、
 * 補完の索引（約 5.2MB）までチャンクとして同梱される（1.1.1 を Vite の本番ビルドで実測）。
 *
 * Rattle（https://github.com/anthropics/rattle）は Rust に似た構文で、契約の `{ }` の中身が
 * AnTT の式。語彙は 2026-12 の公開時点のもので、Rattle は字句解析器
 * （`rattle/compiler/syntax/src/keyword.rt`）、AnTT は TextMate 文法
 * （`antt/editors/antt.tmLanguage.json`）から取った。研究プレビューなので、構文が変わったら
 * ここを手で直す。
 */

const words = (s: string) => new Set(s.split(/\s+/))

/** 宣言する名前。テーマは `definition` を地の文と同じ色で塗るので、関数の色に寄せる。 */
const DEF = 'variableName.function'

/** 行をまたぐ区間（入れ子のコメントと文字列）。3 つの言語の状態が共通に持つ。 */
interface SpanState {
  /** 入れ子のコメントの深さ。0 ならコメントの外。 */
  comment: number
  /** 開いている文字列の閉じ（`"` / `"#`）。 */
  quote: string | null
  /** 開いている文字列が `\` のエスケープを持たないか（raw string）。 */
  raw: boolean
}

const noSpan = (): SpanState => ({ comment: 0, quote: null, raw: false })

function openString(st: SpanState, hashes: string, raw: boolean): void {
  st.quote = `"${hashes}`
  st.raw = raw
}

/** 開いているコメントか文字列の続きを読む。どちらも開いていなければ `null`。 */
function readSpan(stream: StringStream, st: SpanState, open: string, close: string): string | null {
  if (st.comment > 0) {
    while (!stream.eol()) {
      if (stream.match(open)) st.comment++
      else if (stream.match(close)) {
        st.comment--
        if (st.comment === 0) break
      } else stream.next()
    }
    return 'comment'
  }
  if (st.quote) {
    while (!stream.eol()) {
      if (stream.match(st.quote)) {
        st.quote = null
        break
      }
      if (stream.next() === '\\' && !st.raw) stream.next()
    }
    return 'string'
  }
  return null
}

/** 一致した文字列。`StringStream.match` の戻り値の型（真偽値との union）をここで閉じる。 */
function take(stream: StringStream, re: RegExp): string | null {
  const m = stream.match(re) as RegExpMatchArray | null
  return m ? m[0] : null
}

// ---------------------------------------------------------------------------
// Lean 4
// ---------------------------------------------------------------------------

const LEAN_KEYWORDS = words(
  `abbrev at attribute axiom builtin_initialize by calc catch class continue break declare_syntax_cat def deriving do
   elab elab_rules else end example export extends finally for forall from fun generalizing have if import in include inductive
   infix infixl infixr initialize instance let lemma macro macro_rules match mut mutual namespace nomatch nofun
   noncomputable nonrec notation omit opaque open partial postfix prefix private protected public rec return run_cmd
   scoped section set_option show structure suffices syntax termination_by decreasing_by then theorem try unif_hint
   universe unless unsafe using variable where while with local meta module repeat sorry admit`,
)
/** 名前を取る宣言。`instance` は名前を省けるが、そのときは次が `:` か括弧なので何も起きない。 */
const LEAN_DECLS = words('abbrev axiom class def inductive instance lemma opaque structure theorem')
/** 綴りがタクティクにしか使われないもの。 */
const LEAN_TACTICS = words(
  `aesop all_goals any_goals apply apply_fun assumption bv_decide by_cases by_contra congr constructor contradiction
   conv convert decide dsimp erw exact exact_mod_cast exacts exfalso exists ext field_simp fin_cases funext gcongr
   generalize grind induction infer_instance injection interval_cases intro intros linarith native_decide nlinarith
   norm_cast norm_num nth_rw obtain omega positivity push_cast push_neg rcases refine refine' rename_i rfl ring
   ring_nf rintro rotate_left rw rwa rw_mod_cast set simp simp_all simp_arith simp_rw simpa solve_by_elim subst subst_vars
   symm tauto trans trivial unfold use`,
)
/** 普通の名前としてもよく使う綴り。文の頭と分かる場所でだけタクティクと見なす。 */
const LEAN_WORD_TACTICS = words(
  'case cases change clear delta done fail first focus iterate left next rename replace revert right skip specialize split stop swap',
)
/** 後ろにタクティクが続く語（`first | …` の `|` は `alts` で拾う）。 */
const LEAN_OPENERS = words('all_goals any_goals by focus iterate repeat try')
const LEAN_ATOMS = words('true false')
const LEAN_SORTS = words('Type Prop Sort')
/** 識別子の 1 節。`λ` `Π` `Σ` は文字だが識別子には使えない（Lean の `isLetterLike`）。 */
const LEAN_PART = String.raw`(?:«[^»]*»|(?![λΠΣ])[\p{L}_](?:(?![λΠΣ])[\p{L}\p{N}_'!?₀-₉])*)`
const LEAN_IDENT = new RegExp(`^${LEAN_PART}`, 'u')
/** ドットで繋いだ名前の全体（`Nat.foo'`）。 */
const LEAN_DECL_NAME = new RegExp(String.raw`^${LEAN_PART}(?:\.${LEAN_PART})*`, 'u')

interface LeanState extends SpanState {
  /** `@[ … ]` の中の角括弧の深さ。 */
  attr: number
  /** 直前が宣言のキーワードか。次の名前を宣言の色にする。 */
  decl: boolean
  /** 直前が `.` か。続く語はフィールドか名前空間の中の名前で、キーワードではない。 */
  member: boolean
  /** タクティクが始まりうる場所か。`weak` は項も始まる場所（`=>` や `(` の後ろ）。 */
  start: 'strong' | 'weak' | null
  /** `first | … | …` の選択肢を並べている途中か。ここの `|` の後ろは必ずタクティク。 */
  alts: boolean
  /** 次の `"`、または開いている文字列が、`{…}` にコードを埋め込めるか（`s!"…"`）。 */
  interp: boolean
  /** 埋め込みの `{…}` ごとの、中の波括弧の深さ。文字列の中のコードにまた文字列が入るので積む。 */
  holes: number[]
}

/** 埋め込みのある文字列の続き。`{` でいったん抜けて、中をコードとして読ませる。 */
function leanInterp(stream: StringStream, st: LeanState): string {
  if (stream.eat('{')) {
    st.quote = null
    st.interp = false
    st.holes.push(0)
    return 'meta'
  }
  while (!stream.eol() && stream.peek() !== '{') {
    const ch = stream.next()
    if (ch === '\\') stream.next()
    else if (ch === '"') {
      st.quote = null
      st.interp = false
      break
    }
  }
  return 'string'
}

/**
 * Lean 4。**タクティクは語の一覧だけでなく位置でも見る。** `left` / `next` / `cases` は
 * 普通の名前にも使われる（`(left right : Tree α)`）ので、行頭や `by` の後ろでだけ色を付ける。
 */
export const lean: StreamParser<LeanState> = {
  name: 'lean',
  languageData: { commentTokens: { line: '--', block: { open: '/-', close: '-/' } } },
  startState: () => ({
    ...noSpan(),
    attr: 0,
    decl: false,
    member: false,
    start: 'strong',
    alts: false,
    interp: false,
    holes: [],
  }),
  token(stream, st) {
    if (stream.sol()) {
      if (!st.member) st.start = 'strong'
      // 選択肢は次の行へ続けて書けるが、その行は `|` で始まる。
      if (st.alts && !stream.match(/^\s*\|/, false)) st.alts = false
    }
    if (st.quote && st.interp) return leanInterp(stream, st)
    const span = readSpan(stream, st, '/-', '-/')
    if (span) return span
    if (stream.eatSpace()) return null
    if (stream.match('--')) {
      stream.skipToEnd()
      return 'comment'
    }
    if (stream.match('/-')) {
      st.comment = 1
      return 'comment'
    }

    const { decl, member, start, interp } = st
    st.decl = false
    st.member = false
    st.start = null
    st.interp = false

    if (stream.match('"')) {
      openString(st, '', false)
      st.interp = interp
      return 'string'
    }
    const raw = take(stream, /^r#*"/)
    if (raw) {
      openString(st, raw.slice(1, -1), true)
      return 'string'
    }
    // `s!"…"` / `m!"…"` の接頭辞。
    if (stream.match(/^[a-z]+!(?=")/)) {
      st.interp = true
      return 'meta'
    }
    if (stream.match(/^'(?:\\(?:x[\da-fA-F]{2}|u\{?[\da-fA-F]+\}?|.)|[^\\'])'/u)) return 'string'
    if (stream.match(/^``?(?=[\p{L}_«])/u)) {
      stream.match(LEAN_DECL_NAME)
      return 'atom'
    }
    // `h.1.2` は小数ではなくフィールドの並び。
    if (
      stream.match(
        member ? /^\d+/ : /^(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d+)?(?:[eE][-+]?\d+)?)/,
      )
    )
      return 'number'
    if (stream.match('@[')) {
      st.attr = 1
      return 'meta'
    }
    if (stream.match(/^#[a-z]\w*/)) return 'meta'

    if (decl) {
      const name = take(stream, LEAN_DECL_NAME)
      // `class inductive Foo` のように、宣言のキーワードが続くことがある。
      if (name && LEAN_DECLS.has(name)) {
        st.decl = true
        return 'keyword'
      }
      if (name) return DEF
    }
    const word = take(stream, LEAN_IDENT)
    if (word) return leanWord(word, stream, st, member, start)

    if (st.attr > 0) {
      if (stream.eat('[')) st.attr++
      else if (stream.eat(']')) st.attr--
      else stream.next()
      return 'meta'
    }
    if (stream.match(/^\.(?=[\p{L}_«\d])/u)) {
      st.member = true
      return 'operator'
    }
    if (stream.match(/^(?:<;>|;|·)/)) {
      st.start = 'strong'
      return 'operator'
    }
    if (stream.match(/^(?:=>|\|(?!\|))/)) {
      if (stream.current() === '=>') st.alts = false
      st.start = st.alts ? 'strong' : 'weak'
      return 'operator'
    }
    if (stream.match(/^[()[\]{}⟨⟩⟦⟧⦃⦄]/)) {
      const ch = stream.current()
      if (ch === '(') st.start = 'weak'
      const hole = st.holes.length - 1
      if (hole >= 0 && ch === '{') st.holes[hole]++
      else if (hole >= 0 && ch === '}' && st.holes[hole]-- === 0) {
        st.holes.pop()
        openString(st, '', false)
        st.interp = true
        return 'meta'
      }
      return 'bracket'
    }
    if (stream.match(/^[λ∀∃]/)) return 'keyword'
    stream.next()
    return stream.current() === ',' ? null : 'operator'
  },
}

function leanWord(
  word: string,
  stream: StringStream,
  st: LeanState,
  member: boolean,
  start: LeanState['start'],
): string {
  if (st.attr > 0) return 'meta'
  if (!member) {
    // `left := …` / `next : …` / `first.foo` は名前。タクティクは後ろにこれらを取らない。
    const isName = stream.match(/^(?:\.[\p{L}_«\d]|\s*(?::|←|=(?!>)))/u, false)
    const tactic = !isName && ((start && LEAN_TACTICS.has(word)) || (start === 'strong' && LEAN_WORD_TACTICS.has(word)))
    if (tactic || LEAN_KEYWORDS.has(word)) {
      st.decl = LEAN_DECLS.has(word)
      if (LEAN_OPENERS.has(word)) st.start = 'strong'
      if (word === 'first') st.alts = true
      return 'keyword'
    }
    if (LEAN_ATOMS.has(word)) return 'atom'
    if (LEAN_SORTS.has(word)) return 'type'
  }
  if (/^\p{Lu}/u.test(word)) return 'type'
  return member ? 'property' : 'variable'
}

// ---------------------------------------------------------------------------
// AnTT
// ---------------------------------------------------------------------------

const ANTT_KEYWORDS = words(
  `data record where module mutual deriving use mod pub package unfoldable abbrev axiom unfold open unfolding ruleset
   let in do elim as infix infixl infixr coe fcoe tcoe hcom com λ`,
)
/** 宣言の前に付く語。後ろの名前を行頭の名前と同じに扱う。 */
const ANTT_MODIFIERS = words('pub abbrev axiom unfoldable instance pattern')
const ANTT_DECLS = words('data record module mod ruleset')
const ANTT_ATOMS = words('𝕀 𝔽')
/**
 * 名前は「区切り以外の並び」なので、`+_comm` も `[]` も 1 つの名前になる。空白を置かない
 * `x+y` も 1 つの名前で、演算子としては塗らない（AnTT の字句規則どおり）。
 */
const ANTT_NAME = /^[^\s"(),.;@{}«»⦃⦄]+/
/** `.` の後ろに名前が続くか（`«…»` も名前なので、区切りに数えない）。 */
const ANTT_DOT_NAME = /^\.(?=[^\s"(),.;@{}])/
const ANTT_BRACKETS = words('{ } ( ) ⦃ ⦄')

interface AnttState extends SpanState {
  /** 行の最初の語か（修飾子は飛ばす）。宣言の名前と、文脈で決まるキーワードを見分ける。 */
  first: boolean
  /** 直前が `{` か `let` か。`first` でなくてもキーワードになる語がある。 */
  after: '{' | 'let' | null
  decl: boolean
  member: boolean
}

const anttState = (): AnttState => ({ ...noSpan(), first: true, after: null, decl: false, member: false })

function anttToken(stream: StringStream, st: AnttState): string | null {
  if (stream.sol()) st.first = true
  const span = readSpan(stream, st, '{-', '-}')
  if (span) return span
  if (stream.eatSpace()) return null
  if (stream.match('{-')) {
    st.comment = 1
    return 'comment'
  }

  const { first, after, decl, member } = st
  st.first = false
  st.after = null
  st.decl = false
  st.member = false

  if (stream.match('"')) {
    openString(st, '', false)
    return 'string'
  }
  if (stream.match(/^b'(?:\\x[\da-fA-F]{2}|\\.|[^\\'])'/)) return 'string'
  if (stream.match(/^«[^»]*»/)) return decl ? DEF : 'variable'
  if (stream.match(ANTT_DOT_NAME)) {
    st.member = true
    return 'operator'
  }
  if (stream.match('..')) return 'operator'

  const word = take(stream, ANTT_NAME)
  if (!word) {
    const ch = stream.next() as string
    // `first` にはしない。`{A : Type}` の束縛が宣言に見える。
    if (ch === '{') st.after = '{'
    // 括弧は 1 文字ずつ返すこと。`rattleClauseToken` がこの `{` `}` を数えて区間を閉じる。
    return ANTT_BRACKETS.has(ch) ? 'bracket' : null
  }
  // コメントは名前の始まりにあるときだけ（`a--b` は 1 つの名前）。
  if (word.startsWith('--') && !member) {
    stream.skipToEnd()
    return 'comment'
  }
  if (/^(?:0x[\da-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*)$/.test(word)) return 'number'
  if (!member) {
    if (word.startsWith('?')) return 'invalid'
    // `open.x` のように後ろにパスが続けば名前。`package.` だけは起点として使う。
    const isPath = stream.match(ANTT_DOT_NAME, false)
    // 文脈で決まるキーワード。`from` は `ghost { from … }` のように `{` の直後にも来る。
    const contextual =
      (word === 'from' && (first || after === '{') && stream.match(/^\s.*\suse(?![^\s"(),.;@{}])/, false)) ||
      (word === 'instance' && (first || after === 'let') && stream.match(/^\s+[^\s:=]/, false)) ||
      (word === 'instances' && first && stream.match(/^\s+[^\s"(),.;@{}]+\s+=\s/, false)) ||
      (word === 'pattern' && first && stream.match(/^\s+(?:unfoldable\s+)?abbrev\s/, false))
    if (contextual || (ANTT_KEYWORDS.has(word) && (!isPath || word === 'package'))) {
      st.first = first && ANTT_MODIFIERS.has(word)
      if (word === 'let') st.after = 'let'
      st.decl = ANTT_DECLS.has(word)
      return 'keyword'
    }
    if (word === 'Type') return 'type'
    if (ANTT_ATOMS.has(word)) return 'atom'
    // 宣言は `名前 : 型` か `名前 {ℓ} : 型`。
    if (decl || (first && stream.match(/^\s*(?:\{[^{}]*\}\s*)?:(?=\s|$)/, false))) return DEF
  }
  if (/^[\p{Lu}ℕℤℚℝ]/u.test(word)) return 'type'
  if (!/[\p{L}\p{N}]/u.test(word)) return 'operator'
  return member ? 'property' : 'variable'
}

export const antt: StreamParser<AnttState> = {
  name: 'antt',
  languageData: { commentTokens: { line: '--', block: { open: '{-', close: '-}' } } },
  startState: anttState,
  token: anttToken,
}

// ---------------------------------------------------------------------------
// Rattle
// ---------------------------------------------------------------------------

const RATTLE_KEYWORDS = words(
  `as break continue else ensures fn if let loop mut pub requires return use while abstract async await become box
   const crate do dyn enum extern final for gen ghost impl in macro match mod move override priv ref self static struct
   super trait try type typeof unsafe unsized virtual where yield`,
)
/** 後ろの `{ }` が AnTT になる予約語。 */
const RATTLE_CLAUSES = words('requires ensures ghost')
/** 予約語ではない節の名前。後ろに `{` が続くときだけ節として読む。 */
const RATTLE_SOFT_CLAUSES = words('total_if panics_only_if')
/** 同じく予約語ではないが、普通の名前と紛れるので行頭にあるときだけ。 */
const RATTLE_LINE_CLAUSES = words('always canceled spec')
const RATTLE_TYPE_DECLS = words('struct enum trait type mod')
const RATTLE_PRIMITIVES = words('bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize')

interface RattleState extends SpanState {
  /** `#[ … ]` の中の角括弧の深さ。 */
  attr: number
  /** 節のキーワードの後ろで、`{` を待っているか。 */
  clause: boolean
  /** AnTT の区間の中の波括弧の深さ。0 なら外。 */
  depth: number
  antt: AnttState | null
  decl: 'fn' | 'type' | null
  member: boolean
}

/** 区間の中の 1 トークン。波括弧を数えて、節を閉じる `}` で Rattle に戻る。 */
function rattleClauseToken(stream: StringStream, st: RattleState, inner: AnttState): string | null {
  const style = anttToken(stream, inner)
  if (style !== 'bracket') return style
  const ch = stream.current()
  if (ch === '{') st.depth++
  else if (ch === '}' && --st.depth === 0) {
    st.antt = null
    // `ghost x: { T } = { … }` は 2 つ目の区間へ続く。
    st.clause = !!stream.match(/^\s*=\s*\{/, false)
  }
  return style
}

export const rattle: StreamParser<RattleState> = {
  name: 'rattle',
  languageData: { commentTokens: { line: '//', block: { open: '/*', close: '*/' } } },
  startState: () => ({ ...noSpan(), attr: 0, clause: false, depth: 0, antt: null, decl: null, member: false }),
  copyState: (st) => ({ ...st, antt: st.antt && { ...st.antt } }),
  token(stream, st) {
    if (st.antt) return rattleClauseToken(stream, st, st.antt)
    const span = readSpan(stream, st, '/*', '*/')
    if (span) return span
    if (stream.eatSpace()) return null
    if (stream.match('//')) {
      stream.skipToEnd()
      return 'comment'
    }
    if (stream.match('/*')) {
      st.comment = 1
      return 'comment'
    }

    const { clause, decl, member } = st
    st.clause = false
    st.decl = null
    st.member = false

    const open = take(stream, /^(?:[bc]?r#*"|[bc]?")/)
    if (open) {
      openString(st, open.replace(/[^#]/g, ''), open.includes('r'))
      return 'string'
    }
    if (stream.match(/^b?'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|.)|[^\\'])'/u)) return 'string'
    if (stream.match(/^'[A-Za-z_]\w*/)) return 'labelName'
    if (stream.match(member ? /^\d+/ : /^\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][-+]?\d[\d_]*)?\w*/)) return 'number'

    if (st.attr > 0) {
      if (stream.eat('[')) st.attr++
      else if (stream.eat(']')) st.attr--
      else if (!stream.match(/^[^\s"[\]]+/)) stream.next()
      return 'meta'
    }
    if (stream.match(/^#!?\[/)) {
      st.attr = 1
      return 'meta'
    }

    const word = take(stream, /^(?:r#)?[A-Za-z_]\w*/)
    if (word) return rattleWord(word, stream, st, { clause, decl, member })

    if (clause) {
      if (stream.eat('{')) {
        st.antt = anttState()
        st.depth = 1
        return 'bracket'
      }
      // `requires* {` / `ghost limit: {` / `ghost Value = {`
      if (stream.match(/^[*:=]/)) {
        st.clause = true
        return 'operator'
      }
    }
    // 範囲（`0..n`）を先に読む。2 つ目の `.` をフィールドの参照と取り違えないため。
    if (stream.match(/^\.\.[.=]?/)) return 'operator'
    if (stream.eat('.')) {
      st.member = true
      return 'operator'
    }
    if (stream.match(/^[()[\]{}]/)) return 'bracket'
    if (stream.match(/^[-+*/%&|^!=<>?:@.$#~]/)) return 'operator'
    stream.next()
    return null
  },
}

function rattleWord(
  word: string,
  stream: StringStream,
  st: RattleState,
  prev: Pick<RattleState, 'clause' | 'decl' | 'member'>,
): string {
  if (prev.clause) {
    // 節の名前（`ensures is_element { … }` / `ghost Value = { … }`）。
    st.clause = true
    return 'property'
  }
  if (RATTLE_KEYWORDS.has(word)) {
    st.clause = RATTLE_CLAUSES.has(word)
    if (word === 'fn') st.decl = 'fn'
    else if (RATTLE_TYPE_DECLS.has(word)) st.decl = 'type'
    return 'keyword'
  }
  const isSoft =
    RATTLE_SOFT_CLAUSES.has(word) ||
    (RATTLE_LINE_CLAUSES.has(word) && stream.string.slice(0, stream.start).trim() === '')
  if (!prev.member && isSoft && stream.match(/^\*?(?:\s+\w+)?\s*\{/, false)) {
    st.clause = true
    return 'keyword'
  }
  if (word === 'true' || word === 'false') return 'atom'
  if (prev.decl === 'fn') return DEF
  if (prev.decl === 'type') return 'type'
  // `MAX_FILE_BYTES` のような定数は型ではない。1 文字は型引数（`T`）なので型に残す。
  if (/^[A-Z][A-Z\d_]+$/.test(word)) return 'atom'
  if (RATTLE_PRIMITIVES.has(word) || /^[A-Z]/.test(word)) return 'type'
  if (stream.match(/^!(?!=)/, false)) return 'macroName'
  if (stream.match(/^(?:::<[^()]*>)?\(/, false)) return DEF
  return prev.member ? 'property' : 'variable'
}
