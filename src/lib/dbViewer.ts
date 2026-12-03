/**
 * DB ビューワ（#632）の純粋な部分: コンテナのイメージから DB の種類を当てる、結果を CSV プレビューの
 * 表（`CsvData`）にする、CSV / TSV の文字列にする、`.env` から接続の候補を拾う。
 *
 * 接続とクエリは Rust（`src-tauri/src/db/`）が持つ。判断の記録は `.claude/rules/db.md`。
 */

import { t } from '../i18n'
import type {
  DbDumpFormat,
  DbEditInfo,
  DbEngine,
  DbProbe,
  DbResult,
  DbRowEdit,
  DbTable,
  DbTarget,
  DbVia,
  SqlEngine,
} from '../types/db'
import { type ShellType, shellFromId, shellId, shellProfileLabel } from '../types/tab'
import { type CsvData, parseCsvCellKey } from './csvPreview'

/**
 * イメージ名から DB の種類を当てる。見るのはリポジトリ名の最後の部分（`library/mysql:8` なら
 * `mysql`、`postgis/postgis` なら `postgis`）。公式イメージと、それを土台にした定番のものだけ。
 */
export function dbEngineOfImage(image: string): DbEngine | null {
  const repo = image.toLowerCase().split('@')[0]
  const last = repo.slice(repo.lastIndexOf('/') + 1).split(':')[0]
  if (/mysql|mariadb|percona/.test(last)) return 'mysql'
  if (/postgres|postgis|timescaledb|pgvector/.test(last)) return 'postgres'
  // Redis と、`redis-cli` の通じる互換のもの（Valkey は `valkey-cli` も持つ）。**名前の全体で当てる**:
  // 部分一致だと `redisinsight` / `redis-commander` / `redis_exporter` のような道具も拾い、押すと
  // `redis-cli` が無いと出る。
  if (/^(redis|valkey|keydb)(-(stack|stack-server|cluster))?$/.test(last)) return 'redis'
  return null
}

/** 既定のポート（入力欄のプレースホルダ）。 */
export function defaultPort(engine: DbEngine): number {
  return { mysql: 3306, postgres: 5432, redis: 6379 }[engine]
}

/** 結果を CSV プレビューの表にする。セルは Rust が分けたまま渡す（NULL は `null` のまま）。 */
export function dbResultToCsv(result: DbResult): CsvData {
  return {
    headers: result.columns,
    rows: result.rows.map((cells, i) => ({ num: i + 1, cells })),
    delimiter: '\t',
  }
}

/** 未保存のセルの変更（#672）。鍵は `csvCellKey(行番号, 列)`、値は新しい値（`null` は NULL）。 */
export type DbPendingEdits = ReadonlyMap<string, string | null>

/** 表示で切った値か（Rust の `clip_cell` は `cellMaxChars` 文字に `…` を足す）。 */
function clipped(value: string | null, info: DbEditInfo): boolean {
  return value !== null && [...value].length > info.cellMaxChars
}

/**
 * そのセルを書き換えられるか（#672）。書き換えられない列（主キー・バイナリなど）と、表示で切った値は
 * 書かせない（切った値を元に戻せないので、書くと値が変わる）。**行を指す主キーの値も切れておらず、
 * NULL でないこと**（主キーで 1 行を指せない）。`rowIndex` は結果の行の位置（`CsvRow.num` - 1）。
 */
export function canEditDbCell(result: DbResult, info: DbEditInfo, rowIndex: number, col: number): boolean {
  const column = result.columns[col]
  const row = result.rows[rowIndex]
  if (column === undefined || !row || info.readonly.includes(column) || clipped(row[col] ?? null, info)) return false
  return info.key.every((k) => {
    const v = row[result.columns.indexOf(k)]
    return v !== undefined && v !== null && !clipped(v, info)
  })
}

/**
 * 未保存の変更を行ごとの `UPDATE` の材料にまとめる（`db_update` に渡す）。並びは表の行の順で、
 * 1 つの行の中は列の順。
 */
export function dbRowEdits(result: DbResult, info: DbEditInfo, pending: DbPendingEdits): DbRowEdit[] {
  return [...pendingByRow(pending).entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([num, cells]) => {
      const row = result.rows[num - 1]
      if (!row) return []
      return [
        {
          key: info.key.map((k) => ({ column: k, value: row[result.columns.indexOf(k)] ?? null })),
          set: cells.sort((a, b) => a.col - b.col).map((c) => ({ column: result.columns[c.col], value: c.value })),
        },
      ]
    })
}

/** 結果に未保存の変更を重ねた表（変えたセルに印を付ける）。変更が無ければ元の表をそのまま返す。 */
export function overlayDbEdits(base: CsvData, pending: DbPendingEdits): CsvData {
  if (pending.size === 0) return base
  // `dbResultToCsv` の行は `num` が位置 + 1 なので、変えた行だけを写して差し替える。
  const rows = base.rows.slice()
  for (const [num, edits] of pendingByRow(pending)) {
    const row = rows[num - 1]
    if (!row || !('cells' in row)) continue
    const cells = [...row.cells]
    for (const { col, value } of edits) cells[col] = value
    rows[num - 1] = { num, cells }
  }
  return { ...base, rows, edited: new Set(pending.keys()) }
}

/** 変更を行ごとにまとめる（`dbRowEdits` / `overlayDbEdits`）。 */
function pendingByRow(pending: DbPendingEdits): Map<number, { col: number; value: string | null }[]> {
  const byRow = new Map<number, { col: number; value: string | null }[]>()
  for (const [key, value] of pending) {
    const { num, col } = parseCsvCellKey(key)
    const list = byRow.get(num) ?? []
    list.push({ col, value })
    byRow.set(num, list)
  }
  return byRow
}

/**
 * テーブルの一覧の右に出す文字（#646）。VIEW は件数の代わりに `VIEW` と出す（件数の推定を持たない
 * ので空になり、テーブルと見分けがつかないため）。`kind` は information_schema の `table_type` で、
 * MySQL のシステムのビューは `SYSTEM VIEW` になる。
 */
export function tableBadge(table: DbTable): string | null {
  if (/\bVIEW$/i.test(table.kind)) return 'VIEW'
  return table.approxRows === null ? null : table.approxRows.toLocaleString()
}

/** 接続の画面の入力。空の欄は「指定なし」。 */
export interface DbConnForm {
  engine: DbEngine
  host: string
  port: string
  user: string
  password: string
  database: string
}

/**
 * 入力から接続先を組む。空の欄は `undefined` にする（Rust 側で既定に落ちる）。ホストとポートは
 * シェルの経路だけ（コンテナはソケットでつなぐ）。範囲外のポートは指定なしと同じ。
 */
export function buildDbTarget(form: DbConnForm, via: DbVia): DbTarget {
  const target: DbTarget = {
    engine: form.engine,
    via,
    user: form.user || undefined,
    password: form.password || undefined,
    database: form.database || undefined,
  }
  if (via.kind === 'shell') {
    target.host = form.host || undefined
    target.port = parsePort(form.port) ?? undefined
  }
  return target
}

/** 1〜65535 の整数として読めればその値、読めなければ null。 */
export function parsePort(s: string | undefined): number | null {
  const n = Number(s)
  return s && Number.isInteger(n) && n > 0 && n < 65536 ? n : null
}

/**
 * 結果を CSV / TSV の文字列にする（見出しを含む）。規則は書き出し（Rust の `sql::format_record`）と
 * 同じで、**NULL は空の欄、CSV では空文字を `""` にして区別する**。
 */
export function formatDbResult(result: DbResult, format: DbDumpFormat): string {
  const delim = format === 'csv' ? ',' : '\t'
  const cell = (v: string | null) => {
    if (v === null) return ''
    const quote = v.includes(delim) || /["\r\n]/.test(v) || (format === 'csv' && v === '')
    return quote ? `"${v.replaceAll('"', '""')}"` : v
  }
  return [result.columns, ...result.rows].map((r) => r.map(cell).join(delim)).join('\n')
}

/** `.env` などから拾った接続の候補。パスワードはファイルに書いてあれば入れる（保存はしない）。 */
export interface DbConnCandidate {
  /** どこから拾ったか（`DATABASE_URL` など）。 */
  source: string
  engine: DbEngine
  host: string
  port: number | null
  user: string
  password: string
  database: string
}

/** SQL の DB のスキームと、Laravel の `DB_CONNECTION` のドライバ名。 */
const SQL_DRIVERS: Record<string, SqlEngine> = {
  mysql: 'mysql',
  mysql2: 'mysql',
  mariadb: 'mysql',
  postgres: 'postgres',
  postgresql: 'postgres',
  pgsql: 'postgres',
}

const URL_ENGINES: Record<string, DbEngine> = {
  ...SQL_DRIVERS,
  // TLS の `rediss://` は読まない（`redis-cli` に `--tls` を渡す経路を持たない）。
  redis: 'redis',
}

/**
 * `mysql://user:pass@host:3306/db` の形を読む。スキームの `+` 以降（`postgresql+psycopg2`）は
 * ドライバの指定なので無視する。読めなければ null。
 */
export function parseDatabaseUrl(url: string, source = 'DATABASE_URL'): DbConnCandidate | null {
  // ホストは角括弧の IPv6（`[::1]`）か、`:` `/` `?` `#` を含まない名前。IPv6 の角括弧は URL の
  // 書き方なので、クライアントへ渡す値からは外す（`--host=::1`）。
  const m =
    /^([a-z0-9]+)(?:\+[a-z0-9]+)?:\/\/(?:([^:@/]*)(?::([^@/]*))?@)?(?:\[([^\]/?#]*)\]|([^:/?#]*))(?::(\d+))?(?:\/([^?#]*))?/i.exec(
      url.trim(),
    )
  if (!m) return null
  const engine = URL_ENGINES[m[1].toLowerCase()]
  if (!engine) return null
  const dec = (s: string | undefined) => {
    try {
      return decodeURIComponent(s ?? '')
    } catch {
      return s ?? ''
    }
  }
  return {
    source,
    engine,
    user: dec(m[2]),
    password: dec(m[3]),
    host: m[4] ?? dec(m[5]),
    port: m[6] ? Number(m[6]) : null,
    database: dec(m[7]),
  }
}

/** `.env` の `KEY=VALUE` を読む（`export ` と引用符を外す。`#` で始まる行は飛ばす）。 */
export function parseDotEnv(text: string): Map<string, string> {
  const vars = new Map<string, string>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    let value = m[2].trim()
    const q = value[0]
    const close = q === '"' || q === "'" ? value.indexOf(q, 1) : -1
    // 引用符で囲んだ値は閉じの引用符まで（後ろのコメントは捨てる）。囲んでいなければ ` #` 以降を捨てる。
    if (close > 0) value = value.slice(1, close)
    else value = value.replace(/\s+#.*$/, '')
    vars.set(m[1], value)
  }
  return vars
}

/**
 * `.env` から接続の候補を拾う。`DATABASE_URL`（名前が `DATABASE_URL` で終わるものと `DB_URL`）と、
 * Laravel の `DB_CONNECTION` / `DB_HOST` / `DB_PORT` / `DB_DATABASE` / `DB_USERNAME` / `DB_PASSWORD`。
 * Redis（#647）は名前が `REDIS_URL` で終わるものと、Laravel の `REDIS_HOST` / `REDIS_PORT` /
 * `REDIS_USERNAME` / `REDIS_PASSWORD` / `REDIS_DB`。
 */
export function dbCandidatesFromEnv(text: string): DbConnCandidate[] {
  const vars = parseDotEnv(text)
  const out: DbConnCandidate[] = []
  for (const [key, value] of vars) {
    if (!(key.endsWith('DATABASE_URL') || key === 'DB_URL' || key.endsWith('REDIS_URL'))) continue
    const c = parseDatabaseUrl(value, key)
    if (c) out.push(c)
  }
  const conn = vars.get('DB_CONNECTION')?.toLowerCase()
  const engine = conn ? SQL_DRIVERS[conn] : undefined
  if (engine) {
    out.push({
      source: 'DB_CONNECTION',
      engine,
      host: vars.get('DB_HOST') ?? '',
      port: parsePort(vars.get('DB_PORT')),
      user: vars.get('DB_USERNAME') ?? '',
      password: vars.get('DB_PASSWORD') ?? '',
      database: vars.get('DB_DATABASE') ?? '',
    })
  }
  const redisHost = vars.get('REDIS_HOST')
  if (redisHost) {
    // Laravel の `env()` は文字の `null` / `(null)` を null に読む（既定の `.env` はパスワードの無いことを
    // `REDIS_PASSWORD=null` と書く）。どの欄も同じく空にする。
    const get = (name: string) => {
      const v = vars.get(name) ?? ''
      return ['null', '(null)'].includes(v.toLowerCase()) ? '' : v
    }
    out.push({
      source: 'REDIS_HOST',
      engine: 'redis',
      host: redisHost,
      port: parsePort(get('REDIS_PORT')),
      user: get('REDIS_USERNAME'),
      password: get('REDIS_PASSWORD'),
      database: get('REDIS_DB'),
    })
  }
  return out
}

// --- 接続の候補（DB パネルと接続のダイアログが共有する） ---

/**
 * 保存する接続（#632）。**パスワードは持たない**。保存するのはローカル / WSL の経路だけ
 * （コンテナは動いているものを毎回一覧から出し、ユーザー名などはコンテナの環境変数から読む）。
 */
export interface DbSavedConnection {
  engine: DbEngine
  shell: ShellType
  host: string
  port: number | null
  user: string
  database: string
}

/** パネルに並べる接続先 1 つ。`target` は押したときにそのまま試す接続先。 */
export interface DbCandidate {
  /** 同じ接続先かの判定に使う（`connectionKey`）。 */
  key: string
  /** どこから来たか。`saved` だけが消せる。 */
  kind: 'container' | 'saved' | 'env'
  label: string
  /** 補足（コンテナならイメージ、`.env` なら変数名）。 */
  detail: string
  target: DbTarget
}

/** 保存しておく接続の数の上限（古いものから落とす）。 */
const DB_SAVED_MAX = 20

/**
 * 接続先の同一性。コンテナはコンテナの id、ローカル / WSL はシェル・種類・ホスト・ポート・
 * ユーザー・DB 名で決める（パスワードは含めない）。空の欄と未指定は同じに扱う。
 */
export function connectionKey(target: DbTarget): string {
  if (target.via.kind === 'container') return `container:${target.via.containerId}`
  const parts = [
    target.engine,
    shellId(target.via.shell),
    target.host ?? '',
    target.port ?? '',
    target.user ?? '',
    // Redis（#647）の DB 番号は、空と 0 が同じ DB（`db::redis::database_index`）。
    target.engine === 'redis' ? (target.database ?? '').trim() || '0' : (target.database ?? ''),
  ]
  return `shell:${JSON.stringify(parts)}`
}

/** 保存した接続から接続先を組む（パスワードは無い）。 */
export function savedToTarget(s: DbSavedConnection): DbTarget {
  return {
    engine: s.engine,
    via: { kind: 'shell', shell: s.shell },
    host: s.host || undefined,
    port: s.port ?? undefined,
    user: s.user || undefined,
    database: s.database || undefined,
  }
}

/** 接続先から保存する形にする。コンテナの接続は保存しないので null。 */
export function targetToSaved(target: DbTarget): DbSavedConnection | null {
  if (target.via.kind !== 'shell') return null
  return {
    engine: target.engine,
    shell: target.via.shell,
    host: target.host ?? '',
    port: target.port ?? null,
    user: target.user ?? '',
    database: target.database ?? '',
  }
}

/** ローカル / WSL の接続先の表示名（`app@127.0.0.1:3306/app`）。空の欄は既定の値で補う。 */
export function describeShellTarget(target: DbTarget): string {
  const host = target.host || 'localhost'
  const port = target.port ?? defaultPort(target.engine)
  const user = target.user ? `${target.user}@` : ''
  const db = target.database ? `/${target.database}` : ''
  return `${user}${host}:${port}${db}`
}

/** 種類の表示名（ダイアログの選択肢、タブとパネルの添え書き）。 */
export const ENGINE_LABELS: Record<DbEngine, string> = {
  mysql: 'MySQL / MariaDB',
  postgres: 'PostgreSQL',
  redis: 'Redis',
}

/** `.env` の候補から接続先を組む（`savedToTarget` と対。パスワードは `.env` に書いてあれば入る）。 */
function envToTarget(e: DbConnCandidate, shell: ShellType): DbTarget {
  return {
    engine: e.engine,
    via: { kind: 'shell', shell },
    host: e.host || undefined,
    port: e.port ?? undefined,
    user: e.user || undefined,
    password: e.password || undefined,
    database: e.database || undefined,
  }
}

/**
 * パネルに並べる接続先。並びは「動いているコンテナ → 保存した接続 → `.env` の候補」。
 * `.env` の候補が保存した接続と同じなら、保存した側の行に `.env` のパスワードを持たせて 1 行にする
 * （押したときにそのまま接続できるように。パスワードは保存しない）。
 */
export function buildDbCandidates(input: {
  containers: { id: string; name: string; image: string; engine: DbEngine }[]
  saved: DbSavedConnection[]
  env: DbConnCandidate[]
  shell: ShellType
}): DbCandidate[] {
  const out: DbCandidate[] = input.containers.map((c) => {
    const target: DbTarget = { engine: c.engine, via: { kind: 'container', containerId: c.id } }
    return { key: connectionKey(target), kind: 'container', label: c.name, detail: c.image, target }
  })
  const envByKey = new Map<string, { source: string; target: DbTarget }>()
  for (const e of input.env) {
    const target = envToTarget(e, input.shell)
    const key = connectionKey(target)
    if (!envByKey.has(key)) envByKey.set(key, { source: e.source, target })
  }
  for (const s of input.saved) {
    const target = savedToTarget(s)
    const key = connectionKey(target)
    const env = envByKey.get(key)
    if (env) {
      target.password = env.target.password
      envByKey.delete(key)
    }
    out.push({ key, kind: 'saved', label: describeShellTarget(target), detail: ENGINE_LABELS[s.engine], target })
  }
  for (const [key, { source, target }] of envByKey) {
    out.push({ key, kind: 'env', label: describeShellTarget(target), detail: `.env ${source}`, target })
  }
  return out
}

const savedKey = (s: DbSavedConnection) => connectionKey(savedToTarget(s))

/** 保存した接続を先頭へ足す（同じ接続は 1 つにまとめ、`DB_SAVED_MAX` を超えたら古いものを落とす）。 */
export function upsertSaved(list: DbSavedConnection[], s: DbSavedConnection): DbSavedConnection[] {
  const key = savedKey(s)
  return [s, ...list.filter((x) => savedKey(x) !== key)].slice(0, DB_SAVED_MAX)
}

/** 保存した接続を消す。 */
export function removeSaved(list: DbSavedConnection[], key: string): DbSavedConnection[] {
  return list.filter((x) => savedKey(x) !== key)
}

/**
 * つないでみた結果（`DbProbe`）をどう扱うか。
 *
 * - `ok`：DB が決まっている。タブを開く（テーブルが無くても開く。DB を選んだうえで空なのは
 *   正しい状態で、タブの中で DB を切り替えられる）
 * - `pick`：DB を選ばずにつないだが、見られる DB がちょうど 1 つ。それを選んでつなぎ直す
 *   （選び方が 1 通りしか無いので、聞かずに進める）
 * - `ask`：DB を選ばずにつないで、選びようが決まらない。接続のダイアログで DB 名を聞く
 *   （`reason` で文言を変え、`choices` を選択肢に出す）
 *
 * **DB の一覧が取れないこと（`databases` が null）と、DB が無いこと（空の一覧）を分ける。**
 * 前者は権限などで一覧を見せてもらえないだけなので、DB 名を入れればつながりうる。
 */
export type DbProbeVerdict =
  | { kind: 'ok' }
  | { kind: 'pick'; database: string }
  | { kind: 'ask'; reason: 'noDatabase' | 'noUserDatabases' | 'noDatabaseList'; choices: string[] }

export function judgeProbe(probe: DbProbe): DbProbeVerdict {
  if (probe.current) return { kind: 'ok' }
  const dbs = probe.databases
  if (dbs === null) return { kind: 'ask', reason: 'noDatabaseList', choices: [] }
  if (dbs.length === 0) return { kind: 'ask', reason: 'noUserDatabases', choices: [] }
  if (dbs.length === 1) return { kind: 'pick', database: dbs[0] }
  return { kind: 'ask', reason: 'noDatabase', choices: dbs }
}

/** `ask` のときにダイアログへ出す文言。 */
export function probeAskText(reason: Extract<DbProbeVerdict, { kind: 'ask' }>['reason']): string {
  return t(
    reason === 'noDatabase'
      ? 'db.askDatabase'
      : reason === 'noUserDatabases'
        ? 'db.askNoUserDatabases'
        : 'db.askDatabaseName',
  )
}

/** 入力した SQL にクライアントのコマンドがあったときのエラーの接頭辞（`db::CLIENT_COMMAND`）。 */
const CLIENT_COMMAND = 'db-client-command:'

/** SQL が長すぎて渡せないときのエラーの接頭辞（`db::SQL_TOO_LONG`。後ろに上限のバイト数）。 */
const SQL_TOO_LONG = 'db-sql-too-long:'

/** コンテナに `sh` が無く、入力した SQL を渡せなかったときのエラー（`db::CONTAINER_SH_NOT_FOUND`）。 */
const CONTAINER_SH_NOT_FOUND = 'db-container-sh-not-found'

/** psql が古く `\restrict` が無いので、入力した SQL を実行しなかったときのエラー（`db::PSQL_NO_RESTRICT`）。 */
const PSQL_NO_RESTRICT = 'db-psql-no-restrict'

/** 入力した SQL が空白・コメント・`;` だけだったときのエラー（`db::SQL_EMPTY`）。 */
const SQL_EMPTY = 'db-sql-empty'

/** `redis-cli` が `--json` を知らない（7.0 より古い）ときのエラー（`db::redis::REDIS_CLI_NO_JSON`）。 */
const REDIS_CLI_NO_JSON = 'db-redis-cli-no-json'

/** Redis の DB 番号が数でないとき（`db::redis::REDIS_BAD_DATABASE`。後ろに入れた値が付く）。 */
const REDIS_BAD_DATABASE = 'db-redis-bad-database:'

/** セルの書き換え（#672）で、主キーが無い・合わない（`db::EDIT_NO_KEY`）。 */
const EDIT_NO_KEY = 'db-edit-no-key'

/** セルの書き換えで、変更が空（`db::EDIT_EMPTY`）。 */
const EDIT_EMPTY = 'db-edit-empty'

/** セルの書き換えで、書けない列を書こうとした（`db::EDIT_BAD_COLUMN`。後ろに列名）。 */
const EDIT_BAD_COLUMN = 'db-edit-bad-column:'

/** セルの書き換えで、当たる行がちょうど 1 つではなかった（`db::EDIT_ROW_MISMATCH`。全部を取り消した）。 */
const EDIT_ROW_MISMATCH = 'db-edit-row-mismatch'

/** セルの書き換えが待ちの上限を超えた（`db::EDIT_TIMEOUT`。書けたかは分からない）。 */
const EDIT_TIMEOUT = 'db-edit-timeout'

/** セルの書き換えで、MySQL のテーブルがトランザクションを持たない（`db::EDIT_NONTRANSACTIONAL`）。 */
const EDIT_NONTRANSACTIONAL = 'db-edit-nontransactional'

/**
 * 入力した SQL を、1 文も実行しないまま終えたか（クライアントのコマンド・長すぎる SQL・空の SQL・
 * 古い psql・コンテナに `sh` が無い）。それならテーブルの一覧は変わっていないので、読み直さなくてよい。
 */
export function rejectedBeforeRun(error: unknown): boolean {
  const s = String(error)
  return (
    s.startsWith(CLIENT_COMMAND) ||
    s.startsWith(SQL_TOO_LONG) ||
    [SQL_EMPTY, PSQL_NO_RESTRICT, CONTAINER_SH_NOT_FOUND].includes(s)
  )
}

/**
 * エラーの文言。クライアントが無いときは、どこに何が無いかを言う。入力した SQL を断ったとき
 * （クライアントのコマンド、長すぎる SQL）は、その理由を言う。
 */
export function dbErrorText(error: unknown, target: DbTarget): string {
  const s = String(error)
  if (s.startsWith(CLIENT_COMMAND)) return t('db.clientCommand', { command: s.slice(CLIENT_COMMAND.length) })
  if (s.startsWith(SQL_TOO_LONG)) {
    const kib = Math.floor(Number(s.slice(SQL_TOO_LONG.length)) / 1024)
    return t('db.sqlTooLong', { limit: kib.toLocaleString() })
  }
  if (s === CONTAINER_SH_NOT_FOUND) return t('db.containerShNotFound')
  if (s === PSQL_NO_RESTRICT) return t('db.psqlNoRestrict')
  if (s === SQL_EMPTY) return t('db.sqlEmpty')
  if (s === REDIS_CLI_NO_JSON) return t('db.redisCliNoJson')
  if (s.startsWith(REDIS_BAD_DATABASE)) return t('db.redisBadDatabase', { value: s.slice(REDIS_BAD_DATABASE.length) })
  if (s === EDIT_NO_KEY) return t('db.editNoKey')
  if (s === EDIT_EMPTY) return t('db.editEmpty')
  if (s.startsWith(EDIT_BAD_COLUMN)) return t('db.editBadColumn', { column: s.slice(EDIT_BAD_COLUMN.length) })
  if (s === EDIT_ROW_MISMATCH) return t('db.editRowMismatch')
  if (s === EDIT_TIMEOUT) return t('db.editTimeout')
  if (s === EDIT_NONTRANSACTIONAL) return t('db.editNontransactional')
  const missing = missingClients(error)
  if (!missing) return s
  const via = target.via
  const where =
    via.kind === 'container' ? t('db.whereContainer') : t('db.whereShell', { shell: shellProfileLabel(via.shell) })
  return t('db.clientNotFound', { clients: missing.join(' / '), where })
}

/** localStorage から読んだ値を検める。形の合わないものは落とす（手で書き換えられうる）。 */
export function parseSavedConnections(raw: unknown): DbSavedConnection[] {
  if (!Array.isArray(raw)) return []
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  return raw.flatMap((x): DbSavedConnection[] => {
    if (typeof x !== 'object' || x === null) return []
    const o = x as Record<string, unknown>
    const engine =
      typeof o.engine === 'string' && Object.keys(ENGINE_LABELS).includes(o.engine) ? (o.engine as DbEngine) : null
    // シェルの妥当性は `shellId` と `shellFromId` の往復で見る（`stores/settings.ts` の `sanitizeShell`
    // と同じ。判定を写すと、シェルの種類を増やしたときに片方だけ取り残される）。
    // ただし `shellId` は distro の無い WSL を `wsl:undefined` にして往復を通すので、distro だけは先に見る。
    const raw = o.shell as ShellType | undefined
    const wslOk = raw?.kind !== 'wsl' || typeof raw.distro === 'string'
    const shell = typeof raw?.kind === 'string' && wslOk ? shellFromId(shellId(raw)) : null
    if (!engine || !shell) return []
    const port = typeof o.port === 'number' && Number.isInteger(o.port) ? o.port : null
    return [{ engine, shell, host: str(o.host), port, user: str(o.user), database: str(o.database) }]
  })
}

/** Rust がクライアントを見つけられなかったときのエラーの接頭辞（`db::CLIENT_NOT_FOUND`）。 */
const CLIENT_NOT_FOUND = 'db-client-not-found:'

/** エラーがクライアントの不在なら、試した名前（`mysql` / `mariadb`）を返す。 */
export function missingClients(error: unknown): string[] | null {
  const s = String(error)
  return s.startsWith(CLIENT_NOT_FOUND) ? s.slice(CLIENT_NOT_FOUND.length).split(',') : null
}
