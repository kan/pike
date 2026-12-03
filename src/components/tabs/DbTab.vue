<script setup lang="ts">
/**
 * 簡易 DB ビューワ（#632）のタブ。つなげた接続先（`tab.target`）について、テーブルを選び、
 * レコード / スキーマを切り替えて見る。「SQL」では入力した SQL をそのまま実行する（#646）。
 *
 * **接続のフォームはここに持たない。** 接続先を選ぶのは DB パネル、入力するのは接続のダイアログ
 * （`components/DbConnectDialog.vue`）で、タブはつなげたことを確かめた接続先しか受け取らない
 * （`stores/db.ts` の `open`）。「接続先を変える」もダイアログを開くだけ。
 *
 * **表は CSV プレビューの部品をそのまま使う**（`useCsvTable`）。ページ送り・表示件数・並べ替え・
 * 列と行の選択とコピーは新しいコードを持たない。接続とクエリは Rust（`src-tauri/src/db/`）で、
 * レコードとスキーマで渡すのは接続先とテーブル名だけ。入力した SQL は `dbExecute` だけが渡す。
 * 判断の記録は `.claude/rules/db.md`。
 */
import { Copy, Play, RefreshCw, Save } from 'lucide-vue-next'
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { confirmDialog } from '../../composables/useConfirmDialog'
import { type CsvCellEdit, useCsvTable } from '../../composables/useCsvTable'
import { useI18n } from '../../i18n'
import { csvCellKey } from '../../lib/csvPreview'
import {
  canEditDbCell,
  type DbPendingEdits,
  dbErrorText,
  dbResultToCsv,
  dbRowEdits,
  ENGINE_LABELS,
  formatDbResult,
  overlayDbEdits,
  rejectedBeforeRun,
  tableBadge,
} from '../../lib/dbViewer'
import { hostDefaultShell } from '../../lib/host'
import { chordLabel, matchChord } from '../../lib/keys'
import { dbDump, dbExecute, dbProbe, dbRows, dbSchema, dbUpdate, fsWriteFile, pickSaveFile } from '../../lib/tauri'
import { useDbStore } from '../../stores/db'
import { useStatusMessageStore } from '../../stores/statusMessage'
import { useTabStore } from '../../stores/tabs'
import type { DbDumpFormat, DbEditInfo, DbExec, DbResult, DbTable, DbTarget } from '../../types/db'
import type { DbTab } from '../../types/tab'

const { t } = useI18n()

const props = defineProps<{ tabId: string }>()
const tabStore = useTabStore()
const db = useDbStore()
const statusMessageStore = useStatusMessageStore()

const tab = computed(() => tabStore.tabs.find((x): x is DbTab => x.id === props.tabId && x.kind === 'db'))
const target = computed(() => tab.value?.target)

const databases = ref<string[]>([])
/** 今つながっている DB（接続先に DB 名が無いときは、サーバーが選んだもの）。 */
const currentDatabase = ref<string | null>(null)
const tables = ref<DbTable[]>([])
const tableFilter = ref('')
const selectedTable = ref<string | null>(null)
const view = ref<'rows' | 'schema' | 'sql'>('rows')
/** 結果は丸ごと差し替えるだけなので、行を深いリアクティブにしない（最大 2,000 行 × 列）。 */
const result = shallowRef<DbResult | null>(null)
const loading = ref(false)
/** 書き出しの最中か（テーブル全体を書くので時間がかかりうる。重ねて押させない）。 */
const saving = ref(false)
const error = ref<string | null>(null)
const format = ref<DbDumpFormat>('csv')

const filterInput = useTemplateRef<HTMLInputElement>('filterInput')

/** 応答の取り違えを防ぐ番号（テーブルを続けて選んだとき、遅れて届いた古い結果を捨てる）。 */
let seq = 0

/**
 * 接続先の DB とテーブルの一覧を読む。開いた直後はストアがつないだときに読んだ一覧を使う
 * （同じ問い合わせを 2 回流さない）。
 */
async function loadTables(to: DbTarget) {
  const my = ++seq
  loading.value = true
  error.value = null
  selectedTable.value = null
  result.value = null
  resetEdits()
  try {
    // 読み直しも `db_probe` の 1 回（ストアの `open` と同じ問い合わせ）。DB の一覧が取れない
    // （`databases` が null）ときは、切り替えの欄に今の DB だけを出す。テーブルの一覧は読めて
    // いるので、タブは止めない。
    const pre = db.takePrefetched(props.tabId) ?? (await dbProbe(to))
    const [dbs, list] = [pre.databases ?? [], pre.tables]
    if (my !== seq) return
    // DB 名を指定せずにつないだときも、サーバーが選んだ DB（`MYSQL_DATABASE` や PostgreSQL の既定）を
    // 切り替えの欄に出す。
    const current = to.database || pre.current
    currentDatabase.value = current ?? null
    databases.value = current && !dbs.includes(current) ? [current, ...dbs] : dbs
    tables.value = list
    void nextTick(() => filterInput.value?.focus())
  } catch (e) {
    if (my === seq) error.value = dbErrorText(e, to)
  } finally {
    if (my === seq) loading.value = false
  }
}

/**
 * DB を切り替える。パネルから開くのと同じく、つないで確かめてからこのタブの接続先を差し替える
 * （`db.open`）。つなげなければ接続のダイアログが出て、選択欄は今の DB のまま（一覧と中身は
 * つながっている DB のものなので、食い違わせない）。
 */
async function switchDatabase(select: HTMLSelectElement) {
  const tb = tab.value
  if (!tb) return
  if (!(await confirmDiscard(false))) {
    select.value = currentDatabase.value ?? ''
    return
  }
  // DB を切り替えただけでは保存しない（DB ごとに保存した接続の行が増えて、上限で本当に保存した
  // 接続を押し出すため）。
  const ok = await db.open({ ...tb.target, database: select.value }, { tabId: tb.id, save: false })
  // 接続先が変わらなければ Vue は選択欄を描き直さないので、選んだ値を自分で戻す。
  if (!ok) select.value = currentDatabase.value ?? ''
}

/** 一覧に出す行。右の文字（件数か `VIEW`）もここで作る（SQL の入力のたびに描き直す行ごとに作り直さない）。 */
const filteredTables = computed(() => {
  const q = tableFilter.value.trim().toLowerCase()
  const list = q ? tables.value.filter((x) => x.name.toLowerCase().includes(q)) : tables.value
  return list.map((x) => ({ ...x, badge: tableBadge(x) }))
})

/** テーブルを選ぶ。SQL の表示から選んだときはレコードの表示へ移る（一覧の行はテーブルを見る入口なので）。 */
async function selectTable(name: string) {
  if (name !== selectedTable.value && !(await confirmDiscard())) return
  selectedTable.value = name
  if (view.value === 'sql') view.value = 'rows'
}

/** 表示（レコード / スキーマ / SQL）を切り替える。レコードの未保存の変更は、捨ててよいかを聞いてから。 */
async function setView(next: 'rows' | 'schema' | 'sql') {
  if (next !== view.value && (await confirmDiscard())) view.value = next
}

async function loadResult() {
  const to = target.value
  const table = selectedTable.value
  if (!to || !table || view.value === 'sql') return
  const my = ++seq
  loading.value = true
  error.value = null
  try {
    const rows = view.value === 'rows' ? await dbRows(to, table) : null
    const r = rows ?? (await dbSchema(to, table))
    if (my !== seq) return
    result.value = r
    resultTable = table
    resetEdits(rows?.edit ?? null)
  } catch (e) {
    if (my !== seq) return
    result.value = null
    resetEdits()
    error.value = dbErrorText(e, to)
  } finally {
    if (my === seq) loading.value = false
  }
}

// --- セルの編集（#672） ---

/** 今の結果を書き換えられるか（レコードの表示で、主キーのあるテーブルだけ）。 */
const editInfo = shallowRef<DbEditInfo | null>(null)
/** 今の結果がどのテーブルのものか（保存の宛先。選択を変えた直後は `selectedTable` と食い違う）。 */
let resultTable: string | null = null
/**
 * 未保存の変更（鍵は `csvCellKey(行番号, 列)`）。**保存するまで DB には何も送らない**。丸ごと差し替えて
 * 持つ（`Map` の中身の変化は追わない）。
 */
const pending = shallowRef<DbPendingEdits>(new Map())
const applying = ref(false)

/** 結果を差し替えたときに、書き換えの可否を置き換えて未保存の変更を捨てる。 */
function resetEdits(info: DbEditInfo | null = null) {
  editInfo.value = info
  pending.value = new Map()
}

const cellEdit = computed<CsvCellEdit | null>(() => {
  const r = result.value
  const info = editInfo.value
  // 読み込み中は前の結果が見えたままだが、届いたら `resetEdits` が変更を捨てるので書かせない。
  if (view.value !== 'rows' || !r || !info || applying.value || loading.value) return null
  return {
    multiline: true,
    canEdit: (row, col) => canEditDbCell(r, info, row.num - 1, col),
    allowNull: (_, col) => !info.notNull.includes(r.columns[col] ?? ''),
    commit: (row, col, value) => {
      // 入力欄を開いたあとで結果が差し替わっていたら（読み直し・接続先の切り替え）、行番号は別の行を指す。
      if (result.value !== r) return
      const key = csvCellKey(row.num, col)
      const next = new Map(pending.value)
      // 元の値に戻したら、変更から外す（印も消える）。
      if (r.rows[row.num - 1]?.[col] === value) next.delete(key)
      else next.set(key, value)
      pending.value = next
    },
  }
})

/**
 * 未保存の変更を捨ててよいか（テーブル・表示・接続先を変える前、読み直す前）。変更が無ければ聞かない。
 *
 * `clear` が偽なら聞くだけで捨てない（接続先・DB の切り替え）。切り替えは接続のダイアログや接続の
 * 失敗で取りやめになりうるので、捨てるのは切り替わったとき（`loadTables` の `resetEdits`）に任せる。
 */
async function confirmDiscard(clear = true): Promise<boolean> {
  if (pending.value.size === 0) return true
  if (!(await confirmDialog(t('db.discardEdits', { count: pending.value.size })))) return false
  if (clear) pending.value = new Map()
  return true
}

/**
 * 「変更を保存」。発行する `UPDATE` を Rust に組ませて見せ、OK なら 1 つのトランザクションで流す。
 * 成功したら読み直す（DB が値を丸めたり、トリガーが書き換えたりしたものを見せる）。
 */
async function saveEdits() {
  const to = target.value
  const r = result.value
  const info = editInfo.value
  const table = resultTable
  if (!to || !r || !info || !table || pending.value.size === 0 || applying.value) return
  const edits = dbRowEdits(r, info, pending.value)
  applying.value = true
  try {
    const sql = await dbUpdate(to, table, edits, false)
    if (!(await confirmDialog(t('db.confirmUpdate', { count: edits.length }), sql))) return
    await dbUpdate(to, table, edits, true)
    statusMessageStore.show({ text: t('db.updated', { count: edits.length }), variant: 'success' })
    pending.value = new Map()
    if (selectedTable.value === table && view.value === 'rows') void loadResult()
  } catch (e) {
    statusMessageStore.show({ text: dbErrorText(e, to), variant: 'error' })
  } finally {
    applying.value = false
  }
}

/** 「更新」。未保存の変更があれば捨ててよいかを聞いてから読み直す。 */
async function reload() {
  if (await confirmDiscard()) void loadResult()
}

// --- 入力した SQL（#646） ---

const sqlText = ref('')
const sqlInput = useTemplateRef<HTMLTextAreaElement>('sqlInput')
/** 最後に実行した SQL の結果。テーブルの表示（`result`）とは別に持ち、表示を行き来しても残す。 */
const sqlOutput = shallowRef<DbExec | null>(null)
const sqlError = ref<string | null>(null)
const executing = ref(false)
let execSeq = 0

/**
 * 入力した SQL を実行する。**選んだ部分があれば、そこだけを実行する**（並べて書いた文の 1 つだけを
 * 流せるように）。DDL や書き込みのあとはテーブルの一覧が変わりうるので、一覧だけを読み直す。
 */
async function execute() {
  const to = target.value
  const el = sqlInput.value
  if (!to || !el || executing.value) return
  // 選択の有無は範囲で決める。空白だけを選んだときに全体へ戻すと、選んでいない文まで実行するので、
  // そのときは何もしない。
  const sql = el.selectionStart !== el.selectionEnd ? el.value.slice(el.selectionStart, el.selectionEnd) : el.value
  if (!sql.trim()) return
  const my = ++execSeq
  executing.value = true
  sqlError.value = null
  try {
    const out = await dbExecute(to, sql)
    if (my !== execSeq) return
    sqlOutput.value = out
    csvTable.selection.clear()
    csvTable.setSort(null)
    // 一覧は Rust が同じ接続で読み直して添えてくる（表を返す文では一覧は変わらない）。
    if (out.kind === 'log' && out.tables) setTables(out.tables)
  } catch (e) {
    if (my !== execSeq) return
    sqlOutput.value = null
    sqlError.value = dbErrorText(e, to)
    // 複数の文は、失敗した文の前までが実行されている。エラーには一覧が添わないので読み直す
    // （実行する前に断ったときは何も変わっていないので読み直さない）。
    if (!rejectedBeforeRun(e)) void refreshTables(to, my)
  } finally {
    if (my === execSeq) executing.value = false
  }
}

/**
 * テーブルの一覧だけを読み直す（選んでいるテーブルと表示はそのまま）。取れなくても実行の結果は見せる。
 * 読み直しを待つあいだに次の実行が始まったら（`execSeq` が進んだら）、届いた一覧は捨てる（次の実行が
 * 添えてくる新しい一覧を、古い一覧で上書きしないように）。
 */
async function refreshTables(to: DbTarget, my: number) {
  try {
    const pre = await dbProbe(to)
    if (target.value === to && my === execSeq) setTables(pre.tables)
  } catch {
    // 一覧の失敗は、次に開き直したときか「接続先を変える」で出る。
  }
}

/**
 * 実行のあとのテーブルの一覧に差し替える。選んでいたテーブルが消えていたら（`DROP TABLE`）選択を外す
 * （残すと、レコードの表示に戻ったときに無いテーブルを読みに行ってエラーになる）。
 */
function setTables(list: DbTable[]) {
  tables.value = list
  if (selectedTable.value && !list.some((x) => x.name === selectedTable.value)) {
    selectedTable.value = null
    result.value = null
    // テーブルごと消えたので、未保存の変更も宛先が無い。
    resetEdits()
  }
}

function onSqlKeydown(e: KeyboardEvent) {
  if (matchChord(e, 'Mod+Enter') && !e.isComposing) {
    e.preventDefault()
    void execute()
  }
}

// 開いたときと、接続先を差し替えたとき（「接続先を変える」・DB の切り替え）に読み直す。
// SQL の結果は前の接続先のものなので捨てる（入力した SQL は残す）。SQL の状態より後ろに置く
// （`immediate` なので、宣言より前に置くと初期化前の変数に触る）。
watch(
  target,
  (to) => {
    execSeq++
    executing.value = false
    sqlOutput.value = null
    sqlError.value = null
    if (to) void loadTables(to)
  },
  { immediate: true },
)

// --- 表（CSV プレビューの部品） ---

/** SQL の実行が返した表（ログのときは null）。 */
const sqlResult = computed(() => {
  const out = sqlOutput.value
  return out?.kind === 'rows' ? out.result : null
})
/** 表に出す結果。SQL の表示では、表を返した実行の結果。 */
const shownResult = computed<DbResult | null>(() => (view.value === 'sql' ? sqlResult.value : result.value))
const shownError = computed(() => (view.value === 'sql' ? sqlError.value : error.value))
const busy = computed(() => (view.value === 'sql' ? executing.value : loading.value))
/** 表の上の帯。上限で切ったとき（スキーマは切らない）。 */
const truncatedText = computed(() => {
  const r = shownResult.value
  if (!r?.truncated) return null
  const limit = r.rows.length.toLocaleString()
  return view.value === 'sql' ? t('db.queryTruncated', { limit }) : t('db.truncated', { limit })
})

const tableRef = ref<HTMLElement>()
// 変換は結果ごとに覚える（表示を行き来するたびに最大 2,000 行を変換し直さない）。
const rowsCsv = computed(() => (result.value ? dbResultToCsv(result.value) : null))
// 未保存の変更は変換済みの表に重ねる（変更のたびに 2,000 行を変換し直さない）。
const editedCsv = computed(() => (rowsCsv.value ? overlayDbEdits(rowsCsv.value, pending.value) : null))
const sqlCsv = computed(() => (sqlResult.value ? dbResultToCsv(sqlResult.value) : null))
const csvData = computed(() => (view.value === 'sql' ? sqlCsv.value : editedCsv.value))
const csvTable = useCsvTable({ container: tableRef, data: () => csvData.value, edit: () => cellEdit.value })
const tableHtml = csvTable.html

// 別のテーブル・別の表示に移ったら読み直し、並べ替えとページを初めに戻す（別の表の列番号で
// 並べない）。「更新」での読み直しでは並べ替えを残す（並べ替えたまま最新を見たい）。
watch([selectedTable, view], () => {
  // 並べ替えもページも元から初めのままだと `useCsvTable` の側で選択が捨てられないので、ここで捨てる
  // （残すと前の表で選んだ列が、新しい表の同じ位置の列として選ばれたままになる）。
  csvTable.selection.clear()
  csvTable.setSort(null)
  void loadResult()
})

function copyText(text: string, message: string) {
  navigator.clipboard.writeText(text).then(
    () => statusMessageStore.show({ text: message, variant: 'success' }),
    (e) => statusMessageStore.show({ text: String(e), variant: 'error' }),
  )
}

function onTableKeydown(e: KeyboardEvent) {
  csvTable.handleKeydown(e, (text) => copyText(text, t('csv.copied')))
}

/** 表示中の結果（読み込んだ全行。ページで区切らない）を CSV / TSV でコピーする。 */
function copyResult() {
  const r = shownResult.value
  if (!r) return
  copyText(formatDbResult(r, format.value), t('db.copied', { count: r.rows.length.toLocaleString() }))
}

/**
 * ファイルに保存する。**レコードはテーブル全体を書き出す**（表示の上限で切らない。Rust がクライアントの
 * 出力を読みながら書くので、フロントを経由しない）。スキーマと SQL の結果は表示している表をそのまま書く。
 */
async function saveResult() {
  const to = target.value
  const table = selectedTable.value
  const r = shownResult.value
  if (!to || !r || (view.value !== 'sql' && !table)) return
  const name = view.value === 'sql' ? 'query' : view.value === 'schema' ? `${table}-schema` : table
  const path = await pickSaveFile(`${name}.${format.value}`).catch(() => null)
  if (!path) return
  saving.value = true
  try {
    let count = r.rows.length
    if (view.value === 'rows' && table) count = await dbDump(to, table, format.value, path)
    else await fsWriteFile(hostDefaultShell(), path, `${formatDbResult(r, format.value)}\n`)
    statusMessageStore.show({
      text: t('db.saved', { count: count.toLocaleString(), path }),
      variant: 'success',
    })
  } catch (e) {
    statusMessageStore.show({ text: dbErrorText(e, to), variant: 'error' })
  } finally {
    saving.value = false
  }
}

const connectedLabel = computed(() => {
  const tb = tab.value
  return tb ? `${ENGINE_LABELS[tb.target.engine]} · ${tb.title}` : ''
})

/** 「接続先を変える」。今の接続先で埋めたダイアログを出し、つなげたらこのタブを差し替える。 */
async function changeConnection() {
  const tb = tab.value
  if (tb && (await confirmDiscard(false))) db.openDialog(tb.target, { tabId: tb.id })
}
</script>

<template>
  <div class="db-tab">
    <div class="db-body">
      <aside class="db-side">
        <div class="db-side-head">
          <span class="db-conn" :title="connectedLabel">{{ connectedLabel }}</span>
          <button type="button" class="db-link" @click="changeConnection">{{ t('db.changeConnection') }}</button>
        </div>
        <select
          v-if="databases.length"
          class="db-db"
          :value="currentDatabase ?? ''"
          :title="t('db.database')"
          @change="switchDatabase($event.target as HTMLSelectElement)"
        >
          <option v-if="!currentDatabase" value="" disabled>{{ t('db.pickDatabase') }}</option>
          <option v-for="d in databases" :key="d" :value="d">{{ d }}</option>
        </select>
        <input
          ref="filterInput"
          v-model="tableFilter"
          class="db-filter"
          type="text"
          spellcheck="false"
          :placeholder="t('db.filterTables')"
        />
        <div class="db-table-list">
          <button
            v-for="x in filteredTables"
            :key="x.name"
            type="button"
            class="db-table-item"
            :class="{ selected: x.name === selectedTable }"
            :title="x.kind"
            @click="selectTable(x.name)"
          >
            <span class="db-table-name">{{ x.name }}</span>
            <span v-if="x.badge !== null" class="db-table-rows">{{ x.badge }}</span>
          </button>
          <div v-if="!tables.length && !loading" class="db-hint">
            {{ target?.database ? t('db.noTables') : t('db.pickDatabase') }}
          </div>
        </div>
      </aside>

      <section class="db-main">
        <div class="db-toolbar">
          <div class="db-views">
            <button type="button" :class="{ active: view === 'rows' }" @click="setView('rows')">{{ t('db.rows') }}</button>
            <button type="button" :class="{ active: view === 'schema' }" @click="setView('schema')">
              {{ t('db.schema') }}
            </button>
            <button type="button" :class="{ active: view === 'sql' }" @click="setView('sql')">{{ t('db.sql') }}</button>
          </div>
          <span class="db-current">{{ view === 'sql' ? '' : (selectedTable ?? '') }}</span>
          <button
            v-if="view !== 'sql'"
            type="button"
            :title="t('common.refresh')"
            :disabled="!selectedTable || loading || applying"
            @click="reload"
          >
            <RefreshCw :size="13" :stroke-width="2" />
          </button>
          <select v-model="format" :title="t('db.format')">
            <option value="csv">CSV</option>
            <option value="tsv">TSV</option>
          </select>
          <!-- 読み込み中は前の表の結果が残っているので、保存と同じく押させない。 -->
          <button type="button" :title="t('db.copyHint')" :disabled="!shownResult || busy" @click="copyResult">
            <Copy :size="13" :stroke-width="2" /><span>{{ t('db.copy') }}</span>
          </button>
          <button
            type="button"
            :title="
              view === 'rows' ? t('db.saveRowsHint') : view === 'schema' ? t('db.saveSchemaHint') : t('db.saveQueryHint')
            "
            :disabled="!shownResult || busy || saving"
            @click="saveResult"
          >
            <Save :size="13" :stroke-width="2" /><span>{{ saving ? t('db.saving') : t('db.save') }}</span>
          </button>
        </div>
        <div v-if="view === 'sql'" class="db-sql">
            <textarea
              ref="sqlInput"
              v-model="sqlText"
              class="db-sql-input"
              spellcheck="false"
              :placeholder="t('db.sqlPlaceholder')"
              @keydown="onSqlKeydown"
            ></textarea>
            <div class="db-sql-actions">
              <button type="button" :disabled="!sqlText.trim() || executing" @click="execute">
                <Play :size="13" :stroke-width="2" /><span>{{ executing ? t('db.executing') : t('db.execute') }}</span>
              </button>
              <span class="db-hint">{{ t('db.sqlHint', { key: chordLabel('Mod+Enter') }) }}</span>
            </div>
        </div>
        <div v-if="truncatedText" class="db-banner">{{ truncatedText }}</div>
        <div v-if="view === 'rows' && result && !error && !loading" class="db-banner">
          {{ editInfo ? t('db.editHint') : t('db.editNoKeyHint') }}
        </div>
        <div v-if="view === 'sql' && sqlOutput?.kind === 'log' && sqlOutput.truncated" class="db-banner">
          {{ t('db.logTruncated') }}
        </div>
        <div v-if="shownError" class="db-error selectable">{{ shownError }}</div>
        <template v-else-if="view === 'sql'">
          <template v-if="sqlOutput?.kind === 'log'">
            <pre v-if="sqlOutput.text" class="db-log selectable" :class="{ dim: executing }">{{ sqlOutput.text }}</pre>
            <div v-else class="db-hint db-pad">{{ t('db.executed') }}</div>
          </template>
          <div v-else-if="sqlResult && !sqlResult.columns.length" class="db-hint db-pad">{{ t('db.noRows') }}</div>
        </template>
        <div v-else-if="loading && !result" class="db-hint db-pad">{{ t('common.loading') }}</div>
        <div v-else-if="!selectedTable" class="db-hint db-pad">{{ t('db.pickTable') }}</div>
        <div
          v-if="shownResult && shownResult.columns.length && !shownError"
          ref="tableRef"
          class="db-table csv-preview selectable"
          :class="{ dim: busy }"
          tabindex="-1"
          @click="csvTable.handleClick"
          @dblclick="csvTable.handleDblClick"
          @change="csvTable.handleChange"
          @keydown="onTableKeydown"
          v-html="tableHtml"
        ></div>
        <div v-if="view === 'rows' && pending.size" class="db-edits">
          <span>{{ t('db.pendingEdits', { count: pending.size }) }}</span>
          <button type="button" class="db-primary" :disabled="applying" @click="saveEdits">
            {{ applying ? t('db.applying') : t('db.saveEdits') }}
          </button>
          <button type="button" :disabled="applying" @click="confirmDiscard()">{{ t('db.discardEditsButton') }}</button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.db-tab {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: 13px;
}

.db-tab input,
.db-tab select {
  background: var(--bg-secondary);
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-radius: 3px;
  padding: 3px 6px;
  font-size: 12px;
  min-width: 0;
}

.db-tab button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: 12px;
  cursor: pointer;
}

.db-tab button:disabled {
  opacity: 0.5;
  cursor: default;
}

.db-hint {
  color: var(--text-secondary);
  font-size: 12px;
  margin: 0;
}

.db-pad {
  padding: 12px 16px;
}

.db-error {
  padding: 8px 12px;
  border-left: 3px solid var(--danger);
  background: var(--bg-secondary);
  white-space: pre-wrap;
  font-size: 12px;
}

.db-body {
  flex: 1;
  display: flex;
  min-height: 0;
}

.db-side {
  width: 220px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-right: 1px solid var(--border);
  min-height: 0;
}

.db-side-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.db-conn {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.db-tab .db-link {
  align-self: flex-start;
  padding: 0;
  border: none;
  background: none;
  color: var(--accent);
  font-size: 11px;
}

.db-table-list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.db-tab .db-table-item {
  display: flex;
  justify-content: space-between;
  gap: 6px;
  padding: 3px 6px;
  border: none;
  border-radius: 3px;
  background: none;
  text-align: left;
}

.db-tab .db-table-item:hover {
  background: var(--tab-hover-bg);
}

.db-tab .db-table-item.selected {
  background: var(--accent);
  color: var(--on-accent);
}

.db-table-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.db-table-rows {
  font-size: 11px;
  opacity: 0.7;
  font-variant-numeric: tabular-nums;
}

.db-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.db-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
}

.db-views {
  display: flex;
}

.db-views button {
  border-radius: 0;
}

.db-views button:first-child {
  border-radius: 3px 0 0 3px;
}

.db-views button + button {
  border-left: none;
}

.db-views button:last-child {
  border-radius: 0 3px 3px 0;
}

.db-sql {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-bottom: 1px solid var(--border);
}

/* 高さは利用者が引き伸ばせる（長い SQL を書くとき）。結果の表が残りを使う。 */
.db-tab .db-sql-input {
  height: 8em;
  min-height: 3em;
  max-height: 60vh;
  resize: vertical;
  font-family: var(--font-mono, monospace);
  font-size: 12px;
  line-height: 1.5;
}

.db-sql-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.db-log {
  flex: 1;
  overflow: auto;
  margin: 0;
  padding: 8px 12px;
  font-family: var(--font-mono, monospace);
  font-size: 12px;
  white-space: pre;
}

.db-tab .db-views button.active {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}

.db-current {
  flex: 1;
  min-width: 0;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.db-banner {
  padding: 4px 12px;
  font-size: 12px;
  color: var(--text-secondary);
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border);
}

/* 表の見た目は `assets/csvTable.css`（`csv-preview`）。ここは置き場の寸法だけ。 */
.db-table {
  flex: 1;
  overflow: auto;
  padding: 0 8px 8px;
  outline: none;
}

.db-table.dim,
.db-log.dim {
  opacity: 0.6;
}

/* 未保存の変更の帯（#672）。表の下に置く（表が残りの高さを使うので、帯は常に見える）。 */
.db-edits {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-top: 1px solid var(--border);
  background: var(--bg-secondary);
  font-size: 12px;
}

.db-edits span {
  flex: 1;
}

.db-tab .db-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}
</style>
