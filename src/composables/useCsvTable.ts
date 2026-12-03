/**
 * CSV / TSV の表（ページ送り・表示件数・並べ替え・列と行の選択）の状態と操作。
 *
 * **エディタの CSV プレビューと DB ビューワ（#632）が共有する。** 表の中身（`CsvData`）を
 * どこから読むかだけが違うので、読み方は呼び出し側が `data` で渡し、それより後ろ（並べ替え・
 * ページ・描画・ページ送りのボタン・選択とコピー）はここに 1 つだけ置く。判断の実体は
 * `lib/csvPreview.ts`（描画）と `useCsvSelection.ts`（選択）。見た目は `assets/csvTable.css`
 * （表の器に `csv-preview` の class を付ける）。
 */
import { computed, nextTick, onScopeDispose, type Ref, ref, watch } from 'vue'
import { t } from '../i18n'
import {
  type CsvData,
  type CsvPartialLoad,
  type CsvRow,
  type CsvSort,
  cellsOf,
  csvPageBounds,
  nextCsvSort,
  renderCsvPage,
  sortCsvRows,
} from '../lib/csvPreview'
import { matchChord } from '../lib/keys'
import { useOverlay } from '../lib/overlay'
import { useSettingsStore } from '../stores/settings'
import { useCsvSelection } from './useCsvSelection'
import '../assets/csvTable.css'

/**
 * **`data` と `partial` は、この composable を呼んだその場で評価される**（表の HTML を watch する
 * ため）。中で読む値は呼び出しより前に定義しておくこと。後ろの `const` を読むと TDZ の
 * `ReferenceError` で呼び出し側の setup ごと落ちる。
 */
export interface CsvTableOptions {
  /** 表を描く器（`v-html` の要素）。 */
  container: Ref<HTMLElement | undefined>
  /** 表の中身。null なら表を描かない。 */
  data: () => CsvData | null
  /** 表を出しているか（エディタは CSV 以外のファイルでもこの composable を持つ）。既定は常に true。 */
  active?: () => boolean
  /** 部分読み込みの案内（エディタだけ）。null なら出さない。 */
  partial?: () => CsvPartialLoad | null
  /** 部分読み込みの「続きを読む」（エディタだけ）。 */
  onLoadMore?: () => void
  /** セルの編集（#672）。null なら編集させない（読み取り専用・部分読み込み・スキーマなど）。 */
  edit?: () => CsvCellEdit | null
}

/**
 * セルの編集（#672）。セルをダブルクリックすると、その上に入力欄を重ねる。Enter・欄の外のクリック・
 * 表のスクロールで確定し、Esc でやめる。**書き戻し方は呼び出し側が決める**（CSV は本文の行を
 * 書き換え、DB は未保存の変更として持って、確かめてから `UPDATE` を流す）。
 */
export interface CsvCellEdit {
  /** そのセルを書き換えられるか。 */
  canEdit: (row: CsvRow, col: number) => boolean
  /** 書き換えを確定する。値が変わったときだけ呼ぶ。null は NULL（`allowNull` のセルだけ）。 */
  commit: (row: CsvRow, col: number, value: string | null) => void
  /** 「NULL にする」のボタンを出すか（DB の NULL を許す列）。 */
  allowNull?: (row: CsvRow, col: number) => boolean
  /**
   * 値に改行を入れられるか（Shift+Enter で改行）。**ファイルの CSV は入れられない**: 表は本文を
   * 1 行ずつ読むので（`parseCsv`）、引用符の中の改行を書くと次に読んだときに行が割れる。
   * 入れられないときは、貼り付けた改行を空白にする。
   */
  multiline: boolean
}

export function useCsvTable(opts: CsvTableOptions) {
  const settingsStore = useSettingsStore()
  const active = opts.active ?? (() => true)

  /** 表示中のページ（0 始まり）。範囲外は描くときに寄せる。 */
  const page = ref(0)
  /** 並べ替え。null なら元の順。表ごとに持ち、保存しない。 */
  const sort = ref<CsvSort | null>(null)

  /** 並べ替えを当てた行。選択のコピーもこの並びで組み立てる。 */
  const rows = computed(() => {
    const data = opts.data()
    if (!data) return []
    const s = sort.value
    return s && s.col < data.headers.length ? sortCsvRows(data, s) : data.rows
  })

  /** 表示するページ（範囲に収めたもの）。描画・ページ送り・行の選択のコピーが同じ値を読む。 */
  const bounds = computed(() => csvPageBounds(rows.value.length, page.value, settingsStore.csvPageSize))

  /** 列・行の選択（Excel 風）。 */
  const selection = useCsvSelection(opts.container, () => ({
    data: opts.data(),
    rows: rows.value,
    pageOffset: bounds.value.offset,
  }))

  // ページ・並べ方・件数が変わると、ページの中の位置で持っている選択は別の行を指す。
  watch([page, sort, () => settingsStore.csvPageSize], () => {
    if (!active()) return
    selection.clear()
    opts.container.value?.scrollTo({ top: 0 })
  })

  // 表示件数は全タブ共通の設定なので、どのタブで変えてもここに届く。**ページも先頭に戻す**:
  // 件数が変わると同じページ番号が別の行を指し、ほかのタブが黙って別の場所を出すことになる。
  watch(
    () => settingsStore.csvPageSize,
    () => {
      page.value = 0
    },
  )

  /** 並べ方を変えて先頭のページへ戻る（並べ替えたあとに途中のページを見ていても意味が無い）。 */
  function setSort(next: CsvSort | null) {
    sort.value = next
    page.value = 0
  }

  /** 表示中のページの HTML（`v-html` に渡す）。 */
  const html = computed(() => {
    const data = opts.data()
    return data ? renderCsvPage(data, rows.value, bounds.value, sort.value, opts.partial?.() ?? null) : ''
  })

  // 選択の印は描画に焼き込んでいないので、作り直された表に付け直す。編集中の入力欄は描き直す前の
  // セルの位置に重なっているので、確定して閉じる。
  watch(html, () => {
    editor?.close(true)
    if (active()) void nextTick(selection.paint)
  })

  // --- セルの編集（#672） ---

  /** 開いている入力欄。`close(true)` で確定、`close(false)` でやめる。 */
  let editor: { close: (commit: boolean) => void } | null = null
  /** 入力欄が開いているか（手前に浮くものとして数える、#396）。 */
  const editing = ref(false)
  useOverlay(() => editing.value)
  onScopeDispose(() => editor?.close(false))

  /** 表のダブルクリック。書き換えられるセルなら入力欄を開く。 */
  function handleDblClick(e: MouseEvent) {
    const edit = opts.edit?.()
    const data = opts.data()
    const td = (e.target as HTMLElement).closest<HTMLTableCellElement>('tbody td')
    if (!edit || !data || !td || td.classList.contains('csv-row-num')) return
    const at = selection.locate(td)
    if (at.row === null || at.col === null) return
    const row = rows.value[bounds.value.offset + at.row]
    if (!row || !edit.canEdit(row, at.col)) return
    e.preventDefault()
    // ダブルクリックが選んだ単語の選択を消す（入力欄を重ねたあとも青く残る）。
    window.getSelection()?.removeAllRanges()
    openEditor(td, row, at.col, cellsOf(row, data.delimiter)[at.col] ?? null, edit)
  }

  /**
   * セルの上に入力欄を重ねる。**`body` に置き、表の器（`v-html`）の中には入れない**: 器の中は描き直す
   * たびに `innerHTML` ごと差し替わるので、打っている途中の欄が消える。位置は開いたときのセルの
   * 矩形で決めるので、表がスクロールしたら確定して閉じる（欄だけがその場に残らないように）。
   */
  function openEditor(td: HTMLElement, row: CsvRow, col: number, original: string | null, edit: CsvCellEdit) {
    editor?.close(true)
    const box = opts.container.value
    const rect = td.getBoundingClientRect()
    const wrap = document.createElement('div')
    wrap.className = 'csv-cell-editor popup-surface'
    wrap.style.left = `${rect.left}px`
    wrap.style.top = `${rect.top}px`
    wrap.style.minWidth = `${Math.max(rect.width, 160)}px`
    const input = document.createElement('textarea')
    input.rows = 1
    input.spellcheck = false
    input.value = original ?? ''
    wrap.append(input)
    const initial = input.value
    // 打鍵したか。NULL のセルは欄が空で始まるので、打って消したあと（空文字にしたい）と触っていないときを、
    // 値だけでは見分けられない。
    let typed = false
    input.addEventListener('input', () => {
      typed = true
    })
    let done = false
    const close = (commit: boolean, value: string | null = input.value) => {
      if (done) return
      done = true
      editor = null
      editing.value = false
      wrap.remove()
      box?.removeEventListener('scroll', onScroll)
      if (commit) {
        const next = value === null || edit.multiline ? value : value.replace(/\r?\n|\r/g, ' ')
        // 触らずに閉じたら何もしない（NULL のセルを開いて閉じただけで空文字にしない）。NULL のセルに
        // 打鍵したなら、空のままでも空文字にする。
        const changed = next === null ? original !== null : next !== initial || (original === null && typed)
        if (changed) edit.commit(row, col, next)
      }
      if (document.activeElement === document.body) box?.focus({ preventScroll: true })
    }
    const onScroll = () => close(true)
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close(false)
      } else if (e.key === 'Enter' && !(edit.multiline && (e.shiftKey || e.altKey))) {
        e.preventDefault()
        close(true)
      }
    })
    input.addEventListener('blur', () => close(true))
    if (edit.allowNull?.(row, col)) {
      const nullBtn = document.createElement('button')
      nullBtn.type = 'button'
      nullBtn.textContent = 'NULL'
      nullBtn.title = t('csv.setNull')
      // 押したときに入力欄の blur で先に確定しないよう、フォーカスを動かさない。
      nullBtn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        close(true, null)
      })
      wrap.append(nullBtn)
    }
    box?.addEventListener('scroll', onScroll, { passive: true })
    document.body.append(wrap)
    input.focus()
    input.select()
    editor = { close }
    editing.value = true
  }

  /**
   * 表に描いた操作（並べ替えのボタンとページ送り）。受け持ったら true。
   * 見出しのクリックは列の選択なので、見出しの中の並べ替えボタンはそれより先に受ける。
   */
  function handleControls(e: MouseEvent): boolean {
    const el = e.target as HTMLElement
    const sortBtn = el.closest<HTMLElement>('[data-csv-sort]')
    if (sortBtn) {
      setSort(nextCsvSort(sort.value, Number(sortBtn.dataset.csvSort)))
      return true
    }
    if (el.closest('[data-csv-load-more]')) {
      opts.onLoadMore?.()
      return true
    }
    const pageBtn = el.closest<HTMLButtonElement>('[data-csv-page]')
    if (pageBtn) {
      // 範囲に収めるのは `csvPageBounds`（描くときに寄せる）。端のボタンは押せない。
      const { pageCount, page: current } = bounds.value
      const to = { first: 0, prev: current - 1, next: current + 1, last: pageCount - 1 }[pageBtn.dataset.csvPage ?? '']
      if (to !== undefined) page.value = to
      return true
    }
    // 表示件数の選択はクリックでは何もしない（`change` で受ける）。列の選択に回さない。
    return !!el.closest('.csv-pager')
  }

  /** 表のクリック。ページ送り・並べ替え・選択のどれかが受け持ったら true。 */
  function handleClick(e: MouseEvent): boolean {
    return handleControls(e) || selection.handleClick(e)
  }

  /** 表の上の表示件数の選択。設定に書くので、ほかの表と次に開く表にも効く。 */
  function handleChange(e: Event) {
    const select = (e.target as HTMLElement).closest<HTMLSelectElement>('select[data-csv-page-size]')
    if (!select) return
    settingsStore.csvPageSize = Number(select.value)
  }

  /**
   * 表にフォーカスがあるときのキー（列・行の選択）。器は `tabindex="-1"` でクリックすると
   * フォーカスを持つので、器の `@keydown` で受ければ「どこに向いたキーか」を推測しなくてよい。
   * **`Ctrl+A` の既定（ペインの中の文字をすべて選ぶ）は `useKeyboardShortcuts` が持つ**。ここで
   * `preventDefault` すると、あちらは表の選択を優先して何もしない。
   */
  function handleKeydown(e: KeyboardEvent, copy: (text: string) => void) {
    if (matchChord(e, 'Mod+A')) {
      e.preventDefault()
      selection.selectAll()
    } else if (matchChord(e, 'Mod+C')) {
      // 列・行を選んでいないときは、セルの中の文字選択を普通にコピーさせる。
      const text = selection.selectedText()
      if (text === null) return
      e.preventDefault()
      copy(text)
    } else if (e.key === 'Escape') {
      selection.clear()
    }
  }

  return { sort, selection, setSort, html, handleClick, handleChange, handleKeydown, handleDblClick }
}
