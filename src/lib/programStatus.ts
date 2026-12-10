/**
 * OSC 7501（Program Status Protocol、#711）の解析とレコードの管理。
 *
 * 仕様は https://www.superlogical.com/rex/docs/build/program-status （0.4）。ターミナルで
 * 動くプログラムが自分の状態（idle / working / done / blocked / error）を pty に書く。
 * Pike はそれをタブの印とデスクトップ通知に使う（受け口は `composables/useProgramStatus.ts`）。
 *
 * **ここは純粋な関数だけを置く**（ストアも tauri も読まない）。Node のテスト
 * （`tests/programStatus.test.ts`）から読むため。
 *
 * 仕様が決めていない点は、ここで次のように決めた。
 *
 * - 本体が空の報告は `state` が無いので捨てる
 * - base64 を解いた結果が UTF-8 として不正なら、制御文字と同じく報告ごと捨てる
 * - レコードの寿命で親を落としても、子は残す（`clear` だけが子まで消す）
 * - 存在しない id への `clear` は何もしない
 */

export type ProgramState = 'idle' | 'working' | 'done' | 'blocked' | 'error'
export type BlockedKind = 'permission' | 'question' | 'auth'

/** 1 件のレコード。**報告ごとに丸ごと置き換わる**（無いキーは消える。仕様の規定）。 */
export interface ProgramRecord {
  state: ProgramState
  /** `blocked` のときだけ持つ。 */
  kind?: BlockedKind
  /** 0〜100。`working` と `blocked` のときだけ持つ。無ければ割合の分からない「動いている」。 */
  progress?: number
  /** プログラムの識別子。無ければ一番近い祖先のものを継ぐ（`ProgramRecords.get`）。 */
  app?: string
  /** 短い名前。base64 を解いて、制御文字が無いことを確かめた文字列。 */
  title?: string
  /** 1 行の説明。同上。 */
  msg?: string
}

export type Osc7501 =
  | { type: 'probe' }
  | { type: 'clear'; id: string }
  | { type: 'report'; id: string; record: ProgramRecord }

/**
 * 対応の確認（`OSC 7501 ; ? ST`）への返事。**報告から来たものを何も含まない**（仕様の
 * セキュリティの節。返すのはこれだけ）。`states` と `kinds` は省いても同じ意味だが、
 * 明示しておく。
 */
export const PROBE_REPLY = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\'

/** 1 つのターミナルが持つレコードの上限。仕様は 64 以上を求め、256 を超えさせない。 */
export const RECORD_CAP = 64

const STATES = new Set<string>(['idle', 'working', 'done', 'blocked', 'error', 'clear'])
const KINDS = new Set<string>(['permission', 'question', 'auth'])

/** シーケンス全体（`ESC ] 7501 ;` から ST まで）の上限。 */
const MAX_SEQUENCE_BYTES = 4096
/** `ESC ] 7501 ;` と、短いほうの終端（BEL）のぶん。xterm はこれを除いた本体を渡す。 */
const FRAMING_BYTES = 8
const MAX_BODY_BYTES = MAX_SEQUENCE_BYTES - FRAMING_BYTES
const MAX_KEY_BYTES = 16
/** 解いたあとの上限（仕様の値）。解く前の上限はそこから求める（base64 は 3 バイトを 4 文字にする）。 */
const DECODED_LIMITS = { title: 192, msg: 2048 } as const
const encodedLimit = (decoded: number) => Math.ceil(decoded / 3) * 4
const MAX_ID_BYTES = 128
const MAX_ID_DEPTH = 8

const KEY = /^[a-z]+$/
const VALUE = /^[A-Za-z0-9_.,+/=-]*$/
const SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/
const PROGRESS = /^\d{1,3}$/
/** C0・DEL・C1。改行とタブも含む（`msg` は 1 行）。 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を見つけるための式
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
/**
 * 文字の並びを入れ替える見えない書式文字（双方向の上書き・埋め込み・分離と、LRM / RLM）。
 * 通知に出すので外す（仕様の SHOULD）。
 */
const BIDI = /[‎‏‪-‮⁦-⁩]/g

/**
 * xterm の `registerOscHandler(7501, …)` が渡す本体（`7501;` より後ろ）を読む。
 * **不正な報告は `null`**（何も当てない）。仕様の「レコードに触る前に全部のペアを確かめる」は、
 * これが `null` を返すかどうかで守られる。
 */
export function parseOsc7501(data: string): Osc7501 | null {
  if (!fitsBody(data)) return null
  if (data.trim() === '?') return { type: 'probe' }

  const pairs = new Map<string, string>()
  for (const raw of data.split(':')) {
    const eq = raw.indexOf('=')
    // 形の崩れたペアはそのペアだけ飛ばす（報告の残りは読む）。
    if (eq <= 0) continue
    const key = raw.slice(0, eq).trim()
    const value = raw.slice(eq + 1).trim()
    if (!KEY.test(key) || key.length > MAX_KEY_BYTES || !VALUE.test(value)) continue
    // 同じキーは後のものが勝つ。
    pairs.set(key, value)
  }

  // 知らない state は報告ごと捨てる（新しい状態を古いターミナルが idle と読まないため）。
  const state = pairs.get('state')
  if (!state || !STATES.has(state)) return null

  let id = ''
  const rawId = pairs.get('id')
  if (rawId !== undefined) {
    // id の誤りは報告ごと捨てる（ルートへ落とすと、壊れた id がルートを上書きする）。
    if (!isValidId(rawId)) return null
    id = rawId
  }
  if (state === 'clear') return { type: 'clear', id }

  const record: ProgramRecord = { state: state as ProgramState }
  const kind = pairs.get('kind')
  if (state === 'blocked' && kind && KINDS.has(kind)) record.kind = kind as BlockedKind
  const progress = pairs.get('progress')
  if ((state === 'working' || state === 'blocked') && progress && PROGRESS.test(progress)) {
    const n = Number(progress)
    if (n <= 100) record.progress = n
  }
  const app = pairs.get('app')
  if (app && SEGMENT.test(app)) record.app = app
  for (const key of ['title', 'msg'] as const) {
    const encoded = pairs.get(key)
    if (encoded === undefined) continue
    const text = decodeText(encoded, DECODED_LIMITS[key])
    if (text === null) return null
    if (text) record[key] = text
  }
  return { type: 'report', id, record }
}

function isValidId(id: string): boolean {
  if (id.length > MAX_ID_BYTES) return false
  const segments = id.split('/')
  return segments.length <= MAX_ID_DEPTH && segments.every((s) => SEGMENT.test(s))
}

/** base64 の UTF-8 を読む。上限を超える・解けない・制御文字を含むなら `null`（報告ごと捨てる）。 */
function decodeText(encoded: string, decodedLimit: number): string | null {
  // 解く前に長さを見る（仕様の規定。巨大な値を解かずに済ませる）。
  if (encoded.length > encodedLimit(decodedLimit)) return null
  let binary: string
  try {
    binary = atob(encoded)
  } catch {
    return null
  }
  if (binary.length > decodedLimit) return null
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  let text: string
  try {
    text = utf8.decode(bytes)
  } catch {
    return null
  }
  if (CONTROL.test(text)) return null
  return text.replace(BIDI, '')
}

/** `stream` を使わないので使い回せる。不正な UTF-8 で投げる。 */
const utf8 = new TextDecoder('utf-8', { fatal: true })
const encoder = new TextEncoder()

/** 本体がシーケンスの上限に収まるか。UTF-8 は 1 文字（UTF-16 の 1 単位）が最大 3 バイト。 */
function fitsBody(data: string): boolean {
  if (data.length * 3 <= MAX_BODY_BYTES) return true
  if (data.length > MAX_BODY_BYTES) return false
  return encoder.encode(data).length <= MAX_BODY_BYTES
}

/**
 * done / error を受けた「まだ見ていない」印（#711。`TerminalTab.programAlert`）。印を立てた
 * レコードそのものを持つ（ツールチップはこれを出す。要約はあとで別のレコードへ移りうる）。
 */
export type ProgramAlert = { id: string; record: ProgramRecord & { state: 'done' | 'error' } }

/** 2 つのレコードが同じ中身か（タブへ写し直すかの判定）。 */
export function sameRecord(a: ProgramRecord | undefined, b: ProgramRecord | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.state === b.state &&
    a.kind === b.kind &&
    a.progress === b.progress &&
    a.app === b.app &&
    a.title === b.title &&
    a.msg === b.msg
  )
}

/**
 * 1 つのターミナルのレコード。キーは id（ルートは空文字）。
 *
 * **ターミナル（pty）に属し、画面には属さない**（仕様の規定）。代替画面に切り替わっても
 * 何もしない。全体のリセット（RIS）で全部消える（`reset`）。
 */
export class ProgramRecords {
  private readonly records = new Map<string, { record: ProgramRecord; touched: number }>()
  private clock = 0

  constructor(private readonly cap = RECORD_CAP) {}

  /**
   * 解析した報告を当てる。プローブは呼び出し側が返事をする（ここは状態を持つだけ）。
   * 報告なら、その id の前の状態を返す（状態が変わったかを呼び出し側が見る）。
   */
  apply(report: Exclude<Osc7501, { type: 'probe' }>): ProgramState | undefined {
    if (report.type === 'clear') {
      // id が無ければ全部、あればそれと配下を消す。
      if (!report.id) this.records.clear()
      else for (const id of [...this.records.keys()]) if (isWithin(id, report.id)) this.records.delete(id)
      return undefined
    }
    const before = this.records.get(report.id)?.record.state
    if (before === undefined && this.records.size >= this.cap) this.evictOldest()
    this.records.set(report.id, { record: report.record, touched: ++this.clock })
    return before
  }

  /**
   * プロセスが終わったときと、新しいプロンプトが始まったとき（OSC 133 `A`）。`working` と
   * `blocked` は落とさなければならず（MUST）、`idle` は落としてよい（MAY。落とす）。
   * `done` と `error` は残す。プロンプトのたびに呼ばれるので、何か消したかを返す。
   */
  dropTransient(): boolean {
    const before = this.records.size
    for (const [id, { record }] of this.records) {
      if (record.state !== 'done' && record.state !== 'error') this.records.delete(id)
    }
    return this.records.size !== before
  }

  reset(): void {
    this.records.clear()
  }

  /** `app` を祖先から継いだレコード。 */
  get(id: string): ProgramRecord | undefined {
    const entry = this.records.get(id)
    if (!entry) return undefined
    if (entry.record.app) return entry.record
    for (let parent = parentOf(id); parent !== null; parent = parentOf(parent)) {
      const app = this.records.get(parent)?.record.app
      if (app) return { ...entry.record, app }
    }
    return entry.record
  }

  /**
   * タブに出す 1 件。**親は子をまとめない**（仕様。ルートが working で子が blocked なら、
   * どちらも正しい）ので、どれを出すかはターミナルが決める。人の手が要るものを先に出す:
   * blocked → error → working → done → idle。同じ状態なら新しく更新されたもの。
   */
  summary(): ProgramRecord | undefined {
    let best: { id: string; rank: number; touched: number } | undefined
    for (const [id, { record, touched }] of this.records) {
      const rank = SUMMARY_RANK[record.state]
      if (!best || rank < best.rank || (rank === best.rank && touched > best.touched)) best = { id, rank, touched }
    }
    return best && this.get(best.id)
  }

  get size(): number {
    return this.records.size
  }

  private evictOldest(): void {
    let oldest: { id: string; touched: number } | undefined
    for (const [id, { touched }] of this.records) {
      if (!oldest || touched < oldest.touched) oldest = { id, touched }
    }
    if (oldest) this.records.delete(oldest.id)
  }
}

const SUMMARY_RANK: Record<ProgramState, number> = { blocked: 0, error: 1, working: 2, done: 3, idle: 4 }

function isWithin(id: string, ancestor: string): boolean {
  return id === ancestor || id.startsWith(`${ancestor}/`)
}

function parentOf(id: string): string | null {
  if (!id) return null
  const slash = id.lastIndexOf('/')
  return slash === -1 ? '' : id.slice(0, slash)
}
