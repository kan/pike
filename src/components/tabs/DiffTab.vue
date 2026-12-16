<script setup lang="ts">
import { ChevronDown, ChevronsDownUp, ChevronUp, Eye } from 'lucide-vue-next'
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import { useDragResize } from '../../composables/useDragResize'
import { useI18n } from '../../i18n'
import { type Expanded, expandDiff, type Gap, matchesDiff } from '../../lib/diffExpand'
import { isBinaryDiff, parseDiff, parseRename } from '../../lib/diffParser'
import { collectMatches, renderTokens } from '../../lib/diffSearch'
import { newSideSource, readDiffSource } from '../../lib/diffSource'
import { displayWidth } from '../../lib/displayWidth'
import { horizontalReveal } from '../../lib/domFind'
import { previewKindOf } from '../../lib/fileType'
import { matchChord } from '../../lib/keys'
import { openPathInTab } from '../../lib/openFile'
import { repoPath } from '../../lib/paths'
import { gitDiff, gitDiffCommit, gitDiffRange } from '../../lib/tauri'
import { useProjectStore } from '../../stores/project'
import { useSettingsStore } from '../../stores/settings'
import { useStatusMessageStore } from '../../stores/statusMessage'
import { useTabStore } from '../../stores/tabs'
import type { DiffTab } from '../../types/tab'
import FindBar from '../editor/FindBar.vue'
import WrapToggle from '../editor/WrapToggle.vue'
import IgnoreSpaceToggle from '../IgnoreSpaceToggle.vue'
import RenameNote from '../RenameNote.vue'

const { t } = useI18n()

const props = defineProps<{ tabId: string }>()
const tabStore = useTabStore()
const projectStore = useProjectStore()
const settingsStore = useSettingsStore()

const tab = computed(() => tabStore.tabs.find((t): t is DiffTab => t.id === props.tabId && t.kind === 'diff'))

const rawLines = computed(() => (tab.value ? parseDiff(tab.value.diff, { charLevel: true }) : []))

const binary = computed(() => (tab.value ? isBinaryDiff(tab.value.diff) : false))

const renamed = computed(() => (tab.value ? parseRename(tab.value.diff) : null))

/**
 * 行が 1 つも無いときに何を出すか（#306）。**順序を値の決定に閉じ込める**ためのもの。
 *
 * とくに**バイナリを先に見る**のが要点で、リネームと内容変更が同時に起きたバイナリは
 * `rename from/to` と `Binary files … differ` の両方を持ち hunk が出ない。リネームの側を
 * 先に見ると「内容は同じです」と嘘をつくうえ、開くボタンも消える。
 */
const emptyState = computed<'binary' | 'space' | 'rename' | 'raw' | 'none' | null>(() => {
  if (!tab.value || parsedLines.value.length) return null
  if (binary.value) return 'binary'
  // **空白を無視しているあいだは、リネームより先に見る**（#453）。空白だけが違うリネームは
  // `-w` で hunk が消えてヘッダだけになるので、リネームの側を先に見ると「内容は同じです」と
  // 嘘をつく。モードの変更と重なったとき（下の `raw`）も同じで、出すべきは「空白以外は同じ」。
  if (tab.value.ignoreSpace) return 'space'
  if (renamed.value) return 'rename'
  return tab.value.diff ? 'raw' : 'none'
})

// --- プレビューで比較する（#524）---------------------------------------------
// 中身の取り寄せと描画は `DiffPreview.vue`。ここが持つのは「どちらを出すか」だけ。

/**
 * **プレビューを出すまで読み込まない。** 描き方の束（marked・DOMPurify・図・コードの色付け）を
 * 連れてくるので、静的に import すると、テキストの差分しか見ない diff タブまでそれを払うことになる。
 */
const DiffPreview = defineAsyncComponent(() => import('../DiffPreview.vue'))

/** このファイルをプレビューで比べられるなら、その種別。 */
const previewKind = computed(() => (tab.value ? previewKindOf(tab.value.filePath) : null))

/**
 * 利用者が選んだ表示。null は既定（画像だけプレビュー）。**タブ単位でセッションには残さない**
 * （折り返しの `wordWrapOverride` と同じ寿命）。同じタブは同じファイルを開き直すときにしか
 * 使い回されない（`addDiffTab`）ので、開き直しても選んだ表示を保つ。
 */
const previewOverride = ref<boolean | null>(null)

/**
 * プレビューを出しているなら、その種別（出していなければ null）。**既定は画像だけ**: 画像の差分は
 * バイナリでテキストに何も出ないが、Markdown などは行の差分のほうがどこを直したかを追いやすい。
 */
const previewShown = computed(() => {
  const kind = previewKind.value
  return kind && (previewOverride.value ?? kind === 'image') ? kind : null
})
const previewOn = computed(() => previewShown.value !== null)

// --- 省略された行の展開（#285）---------------------------------------------
// 計算そのものは `lib/diffExpand.ts`（純粋）。ここが持つのは取得（IPC）と操作だけ。

/** 1 回の操作で広げる行数。GitHub と同じ。 */
const EXPAND_STEP = 20

/**
 * 「まとめて表示」1 回で足す行数の上限。**表を仮想化していないので、押した瞬間に
 * この行数 × 4 セルを一度に描く。** 2 万行のファイルの 1 行を直した差分では、上限が無いと
 * 1 クリックでウィンドウが固まる。超える領域は何度か押して広げる。
 */
const EXPAND_ALL_MAX = 2000

/** 新しい側の全行。押されるまで取りに行かない（開いただけの diff で IPC を増やさない）。 */
const newSideLines = ref<string[] | null>(null)
/** 自分から取りに行ったか。失敗しても自動では繰り返さない。 */
let autoLoadTried = false

/** 省略領域（キーは `Gap.key`）ごとに、上端／下端から何行めくったか。 */
const expanded = ref<Map<number, Expanded>>(new Map())

/**
 * 押した欄だけを選ばせる（0 = 左 / 1 = 右、#321）。**`<table>` のテキスト選択は行をまたいで
 * 広がる**ので、何もしないと左の欄をドラッグしただけで右の欄まで選択に入り、コピーすると
 * 両側が混ざる。押した側と反対の欄を選択の対象から外す。
 *
 * **Vue を通さず `classList` を直に触る**（#297 の `--scroll-x` / `--split` と同じ理由）。
 * `:class` に載せると、側を押し替えるたびに表全体の render が走り、仮想化していない
 * `<tr>` と 4 つの `<td>` が行数ぶん作り直される。**掴んだ瞬間に固まる**ので、この機能が
 * 楽にしようとしている操作そのものを重くしてしまう。
 *
 * **付ける先は `.diff-scroll`（`<table>` ではない）。** あちらは `:class` で `wrap` を
 * 受けており、Vue の class の当て直しは `className` を丸ごと書き換えるので、折り返しを
 * 切り替えた瞬間にこの印が落ちる（片側選択が無言で解除される）。**`:class` を持たない
 * 要素に付けること**: ここへバインディングを足す日が来たら、印の置き場も動かす。
 *
 * 覚えておく必要は無い（次の `mousedown` で決まる）ので ref も持たない。
 *
 * 行番号は元から選択できない（`.line-num` の `user-select: none`）ので、ここでは扱わない。
 */
function markSelectSide(e: MouseEvent, side: number) {
  const scroll = (e.currentTarget as HTMLElement).closest('.diff-scroll')
  scroll?.classList.toggle('sel-l', side === 0)
  scroll?.classList.toggle('sel-r', side === 1)
}

// 差分そのものが入れ替わったら、この差分に紐づく状態を捨てる。**足すときはここに足すこと**
// （散らすと、次に状態を増やす人がどれかを落とす）。
watch(
  () => tab.value?.diff,
  () => {
    newSideLines.value = null
    autoLoadTried = false
    expanded.value = new Map()
    autoWrapped.value = false
    // 横位置は Vue の状態に持っていないので、明示的に戻す（#297）。
    if (hscrollEl.value) hscrollEl.value.scrollLeft = 0
    paintScrollX(0)
  },
)

const expansion = computed(() => expandDiff(rawLines.value, newSideLines.value, expanded.value))
const parsedLines = computed(() => expansion.value.lines)

/**
 * 新しい側の全文を取り寄せる。**diff の出どころで取得先が変わる**:
 * コミットならそのコミット、ステージ済みなら index（`git show :<path>`）、それ以外は作業ツリー。
 * 未追跡ファイルは全行が追加なので省略が無く、ここへは来ない。
 *
 * `silent` は自分から取りに行った場合（下の watcher）。頼まれていない失敗を知らせない。
 */
async function loadNewSide(silent = false): Promise<void> {
  const t0 = tab.value
  // **このタブの root**（#321）。`activeRoot` を読むと、worktree を切り替えたあとに
  // 別の worktree のファイルを取り寄せる（`matchesDiff` が弾くので中身は混ざらないが、
  // 「広げられない」という形で出る）。
  const root = t0?.root
  const shell = projectStore.shellForIO
  if (!t0 || !root) return
  const fail = (key: string) => {
    // 失敗しても帯はそのまま残す（押し直せば取り直す）。理由は StatusBar に 1 回出す。
    if (!silent) useStatusMessageStore().show({ text: t(key), variant: 'error' })
  }
  let text: string
  try {
    // 出どころごとの取得先（コミット / index / 作業ツリー）は `lib/diffSource.ts`。
    text = await readDiffSource(root, shell, newSideSource(t0), 'text')
  } catch {
    fail('diff.expandFailed')
    return
  }
  const lines = text.split('\n')
  if (!matchesDiff(rawLines.value, lines)) {
    fail('diff.expandStale')
    return
  }
  newSideLines.value = lines
}

/**
 * **帯が 1 つも出ない差分でも、隠れた行があるかは確かめる。** 末尾の省略は行数が分からないと
 * 帯を出せず、その行数はファイルを取り寄せて初めて分かる。hunk が 1 つで 1 行目から始まる差分
 * （＝先頭の省略も無い）は、これが無いと押す場所が生まれず、残り全部を一生広げられない。
 *
 * 帯が 1 つでも出ていれば取りに行かない（押した人にだけ払わせる）。
 */
watch(
  [() => expansion.value.gaps.length, newSideLines],
  ([gapCount, file]) => {
    if (gapCount > 0 || file || autoLoadTried) return
    if (!rawLines.value.some((l) => l.hunk)) return
    autoLoadTried = true
    void loadNewSide(true)
  },
  { immediate: true },
)

/**
 * 帯のボタン。`down` は領域の上端から下へ（直前の hunk の続きが出る）、`up` は下端から上へ
 * （直後の hunk の手前が出る）広げる。`all` は残り全部で、上端に寄せれば片方の値だけで足りる。
 */
async function expandGap(gap: Gap, dir: 'up' | 'down' | 'all') {
  if (!newSideLines.value) {
    await loadNewSide()
    if (!newSideLines.value) return
  }
  const step = Math.min(dir === 'all' ? EXPAND_ALL_MAX : EXPAND_STEP, gap.count)
  const cur = expanded.value.get(gap.key) ?? { top: 0, bottom: 0 }
  const next = new Map(expanded.value)
  next.set(gap.key, dir === 'up' ? { ...cur, bottom: cur.bottom + step } : { ...cur, top: cur.top + step })
  expanded.value = next
}

/** 広げた行をまとめて畳み直す。帯は広げ切ったあとも残るので、いつでもここへ戻れる。 */
function collapseGap(gap: Gap) {
  const next = new Map(expanded.value)
  next.delete(gap.key)
  expanded.value = next
}

// --- 折り返しと横幅（#272）-------------------------------------------------
// 折り返さないときは、いちばん長い行が収まる幅を table に持たせる。`table-layout: fixed`
// のまま `width: 100%` だと長い行はセル内で切られ、スクロールすべき領域そのものが
// 生まれない（＝横スクロールが効かない）。`auto` に替えれば幅は自動で決まるが、数千行の
// diff で全セルの測定が走るので、幅を計算して渡す側を採る。
const wordWrapOverride = ref<boolean | null>(null)

/**
 * 「自動」が折り返すと決めた（この diff のあいだ保持する）。**live な computed に
 * しないこと**: 折り返すと横のはみ出しが消えるので、はみ出し量から直に導くと ON と OFF を
 * 往復する。
 */
const autoWrapped = ref(false)
/** 折り返さない状態で横にスクロールできるか。折り返しボタンを目立たせる条件。 */
const canScrollX = ref(false)

/** これを超えてはみ出すなら「自動」は折り返して開く（画面幅の何倍か）。 */
const AUTO_WRAP_RATIO = 2

const wordWrapOn = computed(() => {
  if (wordWrapOverride.value !== null) return wordWrapOverride.value
  const mode = settingsStore.diffWordWrap
  return mode === 'on' || (mode === 'auto' && autoWrapped.value)
})

// --- 左右のペイン（#297）---------------------------------------------------
// **表の幅はウィンドウ幅に固定し、横スクロールはセルの中で起こす。** 表を最長行に合わせて
// 広げると（#272 の作り）、右のペインの開始位置が画面の外へ出て新しい側が読めなくなる。
// 代わりに `.line-content` は `overflow: hidden` のまま中身（`.cell-inner`）を `transform` で
// ずらし、下端に置いた 1 本の帯（`.hscroll`）がその量を決める。**左右は連動させる**（同じ行の
// 左右を見比べる用途なので、同じ桁が両側に出ているほうがよい）。
//
// **表をやめて左右を別々のスクロール領域にしないこと**: いまの `<table>` が「同じ行の左右が
// 必ず同じ高さに揃う」を保証していて、折り返し ON では左右で行の高さが変わりうる。

/** 左ペインの取り分（行番号列を除いた幅に対する比）。タブ単位で、セッションには残さない。 */
const split = ref(0.5)
/** 分割線の x 位置（`.diff-body` の左端から px）。**実測**なので縦スクロールバーの幅も込み。 */
const splitX = ref(0)
/**
 * 行番号列を除いた左右の欄の合計幅と、左の欄が始まる x。どちらも実測。
 *
 * **欄の幅は比ではなく px で CSS へ渡す**（`--pane-l` / `--pane-r`）。`<col>` の側で
 * `calc((100% - 行番号列) * 比)` と組み立てると、その `%` は表の幅（縦スクロールバーを除く）に
 * 対して解決されるのに、同じ式を使う下端の帯では帯の幅（＝タブの幅）に対して解決されるので、
 * 2 つの基準がずれる。px なら両方が同じ数字を見る。
 */
const paneAreaPx = ref(0)
let contentLeftPx = 0
/** 狭いほうの欄の幅。帯のはみ出しはこれを基準に出てくる。 */
let paneMinPx = 0
const rootEl = ref<HTMLElement>()
const hscrollEl = ref<HTMLElement>()
const splitEl = ref<HTMLElement>()

/**
 * **スクロールとドラッグの最中は Vue を通さず DOM へ直接書く。** `--scroll-x` を `:style` に
 * 載せると、動かすたびにコンポーネントの render が丸ごと走り、仮想化していない表の vnode が
 * 行数ぶん作り直される。書きたいのはカスタムプロパティ 1 つなので、そこだけ素の DOM 操作に
 * 逃がす（`editorMarkdown` の `frontmatterOpen` を ref にしないのと同じ判断）。
 *
 * `--scroll-x` の置き場は `.diff-scroll`（読むのは `.cell-inner` だけ）。ツールバーや検索
 * パネルまで含む `.diff-tab` に置くと、無関係な部分までスタイル再計算の検討対象になる。
 */
function paintScrollX(px: number) {
  scrollEl.value?.style.setProperty('--scroll-x', `${px}px`)
}

// `scroll` はフレームより細かく飛ぶので、1 フレームに 1 回だけ書く。
let scrollFrame = 0

function onHScroll() {
  if (scrollFrame) return
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0
    paintScrollX(hscrollEl.value?.scrollLeft ?? 0)
  })
}

/**
 * 横方向のホイールを帯へ回す。`.diff-scroll` は `overflow-x: hidden` なので、
 * Shift+ホイールもタッチパッドの横スワイプも、そのままでは行き先が無い。
 *
 * **縦成分があるときは既定のスクロールを止めない。** タッチパッドの斜めのジェスチャは
 * `deltaX` と `deltaY` を同時に持つので、横を受けたからと `preventDefault` すると
 * 縦に動かなくなる。
 */
function onWheel(e: WheelEvent) {
  const el = hscrollEl.value
  if (!el || wordWrapOn.value) return
  if (e.deltaX !== 0) {
    el.scrollLeft += e.deltaX
    if (e.deltaY === 0) e.preventDefault()
    return
  }
  if (e.shiftKey && e.deltaY !== 0) {
    el.scrollLeft += e.deltaY
    e.preventDefault()
  }
}

/** 分割線を細くしすぎない（どちらかの欄が読めなくなる）。 */
const SPLIT_MIN = 0.15
let dragSplit = 0.5
let dragFrame = 0

/**
 * ドラッグ中の描画。**測らずに比から出す**（`measureLayout` は強制リフローを伴うので、
 * mousemove ごとに呼ぶとフレームあたり何度も走る）。確定値は離したときに `split` へ入れ、
 * そこで 1 回だけ測り直す。
 */
function paintSplit(v: number) {
  const area = paneAreaPx.value
  rootEl.value?.style.setProperty('--pane-l', `${area * v}px`)
  rootEl.value?.style.setProperty('--pane-r', `${area * (1 - v)}px`)
  if (splitEl.value) splitEl.value.style.left = `${contentLeftPx + area * v}px`
}

const { start: onSplitStart } = useDragResize({
  onStart: () => {
    dragSplit = split.value
  },
  onMove: (dx) => {
    if (paneAreaPx.value <= 0) return
    dragSplit = Math.min(1 - SPLIT_MIN, Math.max(SPLIT_MIN, split.value + dx / paneAreaPx.value))
    if (dragFrame) return
    dragFrame = requestAnimationFrame(() => {
      dragFrame = 0
      paintSplit(dragSplit)
    })
  },
  onEnd: () => {
    if (dragFrame) cancelAnimationFrame(dragFrame)
    dragFrame = 0
    split.value = dragSplit
  },
})

/**
 * 分割線の位置と、はみ出し量を測る。**はみ出しはブラウザに測らせる**（帯の
 * `scrollWidth / clientWidth`）: こちらで計算した `--content-ch` はセル数の見積もりで、
 * フォントの実寸もペインの幅も知らない。
 *
 * 折り返している間ははみ出しを見ない: そのときの幅は「折り返した結果」で、元の長さを表さない。
 */
function measureLayout() {
  const el = scrollEl.value
  if (!el) return
  // 帯を出すかどうかで `.diff-scroll` の高さが変わるので、行は毎回引き直す。
  const cells = el.querySelector('.diff-row')?.querySelectorAll<HTMLElement>('.line-content')
  // **寸法は `getBoundingClientRect` で取る**。`clientWidth` は表のセルのように
  // スクロール領域を作らない要素で当てにならない（`overflow: clip` にしてからは特に）。
  if (cells?.length === 2) {
    const l = cells[0].getBoundingClientRect()
    const r = cells[1].getBoundingClientRect()
    // 左右の合計は分割の比によらない（＝表の幅 − 行番号列 × 2）ので、これを基準にしてよい。
    paneAreaPx.value = l.width + r.width
    paneMinPx = Math.min(l.width, r.width)
    const origin = el.getBoundingClientRect().left
    contentLeftPx = l.left - origin
    splitX.value = l.right - origin
  }
  if (wordWrapOn.value) {
    canScrollX.value = false
    return
  }
  const hs = hscrollEl.value
  const over = hs ? hs.scrollWidth - hs.clientWidth : 0
  canScrollX.value = over > 1
  // **「自動」の判断は分割の比に依らせない。** 帯のはみ出しは狭いほうの欄が基準なので、
  // そのまま使うと分割線を寄せただけで折り返しに latch し、戻しても折り返したままになる。
  // 半々にしたときの欄の幅で見る。
  const balanced = paneAreaPx.value / 2
  if (balanced > 0 && settingsStore.diffWordWrap === 'auto' && (over + paneMinPx) / balanced > AUTO_WRAP_RATIO) {
    autoWrapped.value = true
  }
}

// 行が増減したら測り直す（省略を展開すると長い行が出てくることがある）。**「自動」の判断
// そのものはやり直さない**（差分が入れ替わったときだけ。上の watcher が `autoWrapped` を
// 落とす）: 折り返しがいったん外れてから測り直して戻るので、広げるたびに画面が揺れる。
// **手動の上書きは差分が変わっても残す**（そのタブに対する明示的な選択なので覆さない）。
watch(parsedLines, () => void nextTick(measureLayout))

// 折り返しと分割位置を変えたときも測り直す。**`.diff-scroll` は `inset: 0` で自分の箱が
// 変わらないので ResizeObserver は鳴らない。** これが無いと、自動で折り返して開いた
// diff を手で折り返し OFF にしたときに `canScrollX` が false のままになり、横スクロール
// できるのにボタンが薄いまま（`prominent` が防ごうとしている状態そのもの）になる。
watch([wordWrapOn, split], () => void nextTick(measureLayout))

const maxDisplayWidth = computed(() => {
  let max = 0
  for (const line of parsedLines.value) {
    for (const side of [line.left, line.right]) {
      let w = 0
      for (const seg of side.segments) w += displayWidth(seg.text)
      if (w > max) max = w
    }
  }
  return max
})

// 欄の幅は px で渡す（理由は `paneAreaPx` の doc）。最長行のセル数だけは CSS 側で `1ch` に
// 掛けたいので数のまま渡し、行番号列や padding のぶんはそれらを宣言している場所で足す。
// 折り返し中は横に出ないので、`--content-ch` を渡さず `maxDisplayWidth` の走査も走らせない。
const rootStyle = computed(() => ({
  // **測る前は渡さない**（`0px` を渡すと左の欄が潰れる）。CSS 側は変数が無ければ宣言ごと
  // 無効になり、`auto`＝左右半々に落ちる。
  ...(paneAreaPx.value > 0
    ? {
        '--pane-l': `${paneAreaPx.value * split.value}px`,
        '--pane-r': `${paneAreaPx.value * (1 - split.value)}px`,
      }
    : {}),
  ...(wordWrapOn.value ? {} : { '--content-ch': String(maxDisplayWidth.value) }),
}))

/**
 * Open the working-tree copy of the file this diff is about, in whatever tab
 * kind fits it. A binary diff has nothing to show, but the file itself is often
 * viewable (an image, a PDF). Always the current file, including on a commit's
 * diff — the commit's own revision is reachable from the Git panel.
 */
async function openWorkingCopy() {
  if (!tab.value) return
  // 基準はこのタブの root（#321）。worktree で開いた差分からは、その worktree の
  // ファイルが開く。
  const path = repoPath(tab.value.root, tab.value.filePath, projectStore.currentProject?.shell)
  if (path) await openPathInTab({ path })
}

// --- Search (#176) -------------------------------------------------------
const showSearch = ref(false)
const query = ref('')
const caseSensitive = ref(false)
const currentIndex = ref(0)
const findBar = useTemplateRef<{ focus: () => void }>('findBar')
const scrollEl = ref<HTMLElement>()

const matches = computed(() => collectMatches(parsedLines.value, query.value, caseSensitive.value))

// Cell-local match ranges keyed by `${row}:${side}`, carrying each match's
// global index so the renderer and navigation agree on which match is current.
const cellRanges = computed(() => {
  const map = new Map<string, { start: number; end: number; index: number }[]>()
  matches.value.forEach((m, index) => {
    const key = `${m.row}:${m.side}`
    const list = map.get(key)
    const range = { start: m.start, end: m.end, index }
    if (list) list.push(range)
    else map.set(key, [range])
  })
  return map
})

// One entry per row, each a [left, right] pair of cells. Tokens don't depend on
// currentIndex — the active match is styled from the token's matchIndex in the
// template, so navigation doesn't re-tokenize.
const rows = computed(() =>
  parsedLines.value.map((line, row) =>
    (['left', 'right'] as const).map((side) => ({
      type: line[side].type,
      num: line[side].num,
      tokens: renderTokens(line[side].segments, cellRanges.value.get(`${row}:${side}`) ?? []),
    })),
  ),
)

/**
 * 表に流すもの。省略の帯（#285）は行と行のあいだに挟まり、ファイル末尾のぶんは最後に来る。
 * 帯と行を 1 本の列にしておくと、末尾のぶんだけ同じマークアップを書き写さずに済む。
 */
type DiffBlock = { gap: Gap; cells?: undefined } | { gap?: undefined; cells: (typeof rows.value)[number] }

const blocks = computed<DiffBlock[]>(() => {
  // `gaps` は `at` の昇順で出てくるので、前から 1 本のポインタで合流できる（Map を作らない）。
  const gaps = expansion.value.gaps
  const out: DiffBlock[] = []
  let g = 0
  rows.value.forEach((cells, i) => {
    if (g < gaps.length && gaps[g].at === i) out.push({ gap: gaps[g++] })
    out.push({ cells })
  })
  if (g < gaps.length) out.push({ gap: gaps[g] })
  return out
})

function scrollToCurrent() {
  nextTick(() => {
    const target = scrollEl.value?.querySelector(`[data-match="${currentIndex.value}"]`)
    if (!target) return
    target.scrollIntoView({ block: 'center' })
    // **横も寄せる**（#297）。欄は `overflow: hidden` なので、桁の外にある一致は
    // `scrollIntoView` では出てこない（あちらはスクロールできる祖先しか動かさない）。
    const cell = target.closest('.line-content')
    const bar = hscrollEl.value
    if (!cell || !bar) return
    bar.scrollLeft += horizontalReveal(target.getBoundingClientRect(), cell.getBoundingClientRect())
  })
}

function step(delta: number) {
  const n = matches.value.length
  if (n === 0) return
  currentIndex.value = (currentIndex.value + delta + n) % n
  scrollToCurrent()
}

function openSearch() {
  // 開いた直後のフォーカスは `FindBar` 自身が取る。ここで呼ぶのは開いたまま押し直したときのため。
  if (showSearch.value) findBar.value?.focus()
  showSearch.value = true
}

function closeSearch() {
  showSearch.value = false
}

// 検索バーは表の側にあるので、プレビューに切り替えたら閉じる（開いたままだと、同じ角に出る
// 切り替えのボタンが隠れたままになり、表へ戻れない）。
watch(previewOn, (on) => {
  if (on) closeSearch()
})

// Reset to the first match whenever the query or case mode changes.
watch([query, caseSensitive], () => {
  currentIndex.value = 0
  if (matches.value.length > 0) scrollToCurrent()
})

// A rebuilt diff can shrink the match list under the cursor.
watch(matches, (m) => {
  if (currentIndex.value >= m.length) currentIndex.value = 0
})

// Tabs stay mounted (v-show), so only react to Ctrl+F when this diff tab is the
// active one — otherwise every mounted DiffTab would grab the shortcut.
function onKeydown(e: KeyboardEvent) {
  // `matchChord` は書いていない修飾キーを弾くので、`Ctrl+Shift+F`（検索パネル、#259）とは
  // 取り合わない（どちらも window のリスナー）。
  if (matchChord(e, 'Mod+F')) {
    // 打鍵の行き先のタブだけが受ける（#308。分割していると 2 枚が見えているので、
    // `isTabVisible` だと両方が同じキーを取り合う）。
    if (!tabStore.isTabFocused(props.tabId)) return
    // **既定の動作は、プレビューのあいだも止める**（素通しにすると WebView の検索が開きうる）。
    e.preventDefault()
    // プレビューで比べているあいだは、探す相手の表が無い（検索バーも出さない）。
    if (!previewOn.value) openSearch()
  }
}

// ペインが狭くなれば「自動」の条件を満たすことがある（タブは v-show で生き続けるので、
// 表示されていない間のサイズ 0 は `clientWidth > 0` のガードで弾く）。
//
// **要素が入れ替わるたびに張り直す。** `addDiffTab` はタブを使い回すので、最初に空の
// 差分（変更なし / バイナリ）で開いたタブには `scrollEl` がまだ無い。mount のときだけ
// 張ると、そのタブは以後ずっと監視されないままになる。
let resizeObserver: ResizeObserver | null = null

watch(
  scrollEl,
  (el) => {
    resizeObserver?.disconnect()
    resizeObserver = null
    if (!el) return
    resizeObserver = new ResizeObserver(measureLayout)
    resizeObserver.observe(el)
    void nextTick(measureLayout)
  },
  { immediate: true },
)

// --- ファイルが書き換わったら取り直す（#321）--------------------------------
//
// 契機は `tab.staleAt`（`App.vue` の fs watcher が立てる）。**照合をここでやり直さない**のは、
// エディタの `externalChange` と同じ形に揃えるため: ルート相対から絶対への組み立て、区切りの
// 正規化、別プロジェクトのタブの除外は、あの 1 か所が済ませている。
//
// **未追跡（`untracked`）のタブも追いかけるが、見方は開いたときのまま。** `--no-index` は
// 追跡状態に依らずファイルの中身を全行の追加として出すので、途中で `git add` されても
// 「このファイルの中身」を見せ続ける（`staged` を焼き込むのと同じで、タブは開いたときの
// 文脈を保つ）。中身そのものは最新になる。

/** 飛んでいる取得のうち、最後のものだけを採る。 */
let refreshSeq = 0

async function refreshFromDisk() {
  const t = tab.value
  if (!t) return
  try {
    await refetch(t.ignoreSpace ?? false)
  } catch {
    // 失敗しても、読めていた差分はそのまま残す（次の変更で取り直す）。
  }
}

/**
 * このタブの差分を取り直して差し替える。**出どころ（コミット / index / 作業ツリー）は
 * タブが持つ材料から決まる**（`loadNewSide` と同じ分け方）。後から飛んだ取得に追い越されたら
 * 何も書かない。失敗は投げる（扱いは呼び出し側で違う）。
 *
 * **見方（`ignoreSpace`）も、差分と同じところで書く。** 取り直せてから変えるのは、先に印だけ
 * 変えると、失敗したときに「無視している」と出ているのに中身は無視していない差分が残るため。
 * 同じ tick に書くのは描き直しを 1 回で済ませるため（仮想化していない表なので、分けると
 * 全行の差分取りが余分に走る）。
 *
 * **待っているあいだにタブが開き直されていたら捨てる**（`DiffTab.opens`）。Git パネルから
 * 開き直すと、差分・見方・取り直しの材料（root など）が外から差し替わる（`addDiffTab`）。
 * そこへ前の材料で取った差分を書くと、ボタンと中身が食い違い、別の worktree で開き直した
 * ときは古い root の差分が入る。
 */
async function refetch(ignoreSpace: boolean): Promise<void> {
  const t = tab.value
  const project = projectStore.currentProject
  if (!t || !project) return
  const opens = t.opens
  const seq = ++refreshSeq
  // **基準はこのタブの root**（#321）。`activeRoot` を読むと、worktree で開いたタブが
  // main の差分に黙って差し替わる（`App.vue` の照合と対で、両方が同じ root を見る）。
  const diff = t.commitHash
    ? t.baseRev
      ? await gitDiffRange(t.root, project.shell, t.baseRev, t.commitHash, t.filePath, t.origPath ?? null, ignoreSpace)
      : await gitDiffCommit(t.root, project.shell, t.commitHash, t.filePath, ignoreSpace)
    : await gitDiff(
        t.root,
        project.shell,
        t.filePath,
        t.staged ?? false,
        t.untracked ?? false,
        t.origPath ?? null,
        ignoreSpace,
      )
  // 追い越された取得は捨てる。**変わったときだけ書く**のは、タブへの代入がセッションの
  // 書き出し（`$subscribe`）を起こすため。
  if (seq !== refreshSeq || !tab.value || tab.value.opens !== opens) return
  if (tab.value.diff !== diff) tab.value.diff = diff
  if ((tab.value.ignoreSpace ?? false) !== ignoreSpace) tab.value.ignoreSpace = ignoreSpace
}

// --- 空白の違いを無視する（#453）---------------------------------------------

/**
 * 切り替えの取得が飛んでいるあいだ。二度押しで逆向きの取得を重ねない。**ref にしない**:
 * 画面に出すものではなく、立て下ろしのたびに表ごと描き直すことになる。
 */
let togglingSpace = false

/**
 * 切り替えを出すか。**無視しても何も変わらない差分では出さない**: 未追跡のファイルは全行が
 * 追加で、バイナリは行を持たない。**無視しているあいだは必ず出す**（戻す入口なので）。
 *
 * **バイナリかは `emptyState` で見る**（`isBinaryDiff` を直に読まない）。あちらは行がある
 * 差分に使うと、本文にその語があるだけでボタンが消える（あの関数の doc）。
 */
const canIgnoreSpace = computed(() => {
  const current = tab.value
  if (!current) return false
  return current.ignoreSpace === true || !(current.untracked || emptyState.value === 'binary')
})

/**
 * 空白の違いを無視するかを切り替える。見方を変えるのは `refetch`（取り直せたときだけ）。
 *
 * コミットの差分もここで取り直す。ファイルの変更への追従（`refreshFromDisk`）は作業ツリーの
 * ぶんしか来ないが、こちらは利用者が頼んだ取り直しなので出どころを選ばない。
 */
async function toggleIgnoreSpace() {
  const current = tab.value
  if (!current || togglingSpace) return
  togglingSpace = true
  try {
    await refetch(!current.ignoreSpace)
  } catch {
    useStatusMessageStore().show({ text: t('diff.ignoreSpaceFailed'), variant: 'error' })
  } finally {
    togglingSpace = false
  }
}

/** 見えていないあいだに来た変更。描かれるようになった時点で取り直す。 */
let staleFromDisk = false

/**
 * **描かれていないタブでは取り直さない。** `tab.diff` への代入は全行の再パース（文字単位の
 * ハイライトつき）と、仮想化していない表の再描画を起こす。エージェントが何ファイルも書き換える
 * あいだ、背景のタブがその全部を払うことになるので、見えるまで持ち越す。
 *
 * **2 つの watcher に分ける。** 1 本にまとめると「表示が切り替わっただけ」と「ファイルが
 * 変わった」を区別できず、タブを行き来するたびに取り直すことになる。
 */
watch(
  () => tab.value?.staleAt,
  (at) => {
    if (!at) return
    if (tabStore.isTabVisible(props.tabId)) void refreshFromDisk()
    else staleFromDisk = true
  },
)

watch(
  () => tabStore.isTabVisible(props.tabId),
  (visible) => {
    if (!visible || !staleFromDisk) return
    staleFromDisk = false
    void refreshFromDisk()
  },
)

onMounted(() => window.addEventListener('keydown', onKeydown))

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  resizeObserver?.disconnect()
  if (scrollFrame) cancelAnimationFrame(scrollFrame)
  if (dragFrame) cancelAnimationFrame(dragFrame)
})
</script>

<template>
  <div ref="rootEl" class="diff-tab" :style="rootStyle">
    <div v-if="!tab" class="empty">{{ t('diff.notFound') }}</div>
    <template v-else>
      <RenameNote v-if="renamed" :from="renamed.from" :to="renamed.to" />
      <DiffPreview v-if="previewShown" :tab="tab" :kind="previewShown" />
      <div v-else-if="emptyState" class="empty">
        <template v-if="emptyState === 'binary'">
          <span>{{ t('diff.binary') }}</span>
          <button class="open-file-btn" @click="openWorkingCopy">{{ t('diff.openCurrentFile') }}</button>
        </template>
        <span v-else-if="emptyState === 'rename'">{{ t('diff.renameOnly') }}</span>
        <span v-else-if="emptyState === 'raw'" class="selectable">{{ tab.diff.slice(0, 200) }}</span>
        <span v-else-if="emptyState === 'space'">{{ t('diff.noChangesBesidesSpace') }}</span>
        <span v-else>{{ t('diff.noChanges') }}</span>
      </div>
      <template v-else>
      <div class="diff-body selectable">
        <div ref="scrollEl" class="diff-scroll" @wheel="onWheel">
        <table class="diff-table" :class="{ wrap: wordWrapOn }">
          <!-- **列幅はここで決める。** `table-layout: fixed` は既定で最初の行から幅を取るので、
               省略の帯（#285）が先頭に来ると colspan の 1 セルしか無く、4 列が等分されて
               行番号の欄が本文と同じ幅になる（差分が 3 分割されたように見える）。 -->
          <colgroup>
            <col class="col-num" />
            <col class="col-content-l" />
            <col class="col-num" />
            <col />
          </colgroup>
          <tbody>
            <template v-for="(block, i) in blocks" :key="i">
              <!-- 省略された行の帯（#285）。押した箇所だけ上下に広がる。 -->
              <template v-if="block.gap">
                <tr class="diff-gap">
                  <td class="gap-cell" colspan="4">
                    <div class="gap-bar">
                      <template v-if="block.gap.count">
                        <button
                          v-if="!block.gap.head"
                          class="gap-btn"
                          :title="t('diff.expandDown', { count: EXPAND_STEP })"
                          @click="expandGap(block.gap, 'down')"
                        ><ChevronDown :size="13" :stroke-width="2" /></button>
                        <button
                          v-if="!block.gap.tail"
                          class="gap-btn"
                          :title="t('diff.expandUp', { count: EXPAND_STEP })"
                          @click="expandGap(block.gap, 'up')"
                        ><ChevronUp :size="13" :stroke-width="2" /></button>
                        <button class="gap-all" @click="expandGap(block.gap, 'all')">{{
                          block.gap.count > EXPAND_ALL_MAX
                            ? t('diff.expandChunk', { count: block.gap.count, step: EXPAND_ALL_MAX })
                            : t('diff.expandAll', { count: block.gap.count })
                        }}</button>
                      </template>
                      <button
                        v-if="block.gap.shown"
                        class="gap-btn"
                        :title="t('diff.collapse', { count: block.gap.shown })"
                        @click="collapseGap(block.gap)"
                      ><ChevronsDownUp :size="13" :stroke-width="2" /></button>
                    </div>
                  </td>
                </tr>
              </template>
              <tr v-else class="diff-row">
                <!-- どちらの欄を押したかで、選択の対象を片側に絞る（#321）。行番号からドラッグを
                     始めることもあるので、2 つのセルの両方で受ける。 -->
                <template v-for="(cell, s) in block.cells" :key="s">
                  <td class="line-num" :class="cell.type" @mousedown="markSelectSide($event, s)">{{ cell.num ?? "" }}</td>
                  <!-- 横スクロールはこの `.cell-inner` をずらして表現する（#297）。表を広げると
                       右のペインが画面の外へ出るので、表はウィンドウ幅のまま中身を動かす。 -->
                  <td class="line-content" :class="cell.type" @mousedown="markSelectSide($event, s)"><span class="cell-inner"><template
                    v-for="(tok, j) in cell.tokens" :key="j"
                  ><span :class="{ 'hl': tok.diffHl, 'search-hl': tok.matchIndex >= 0, 'search-current': tok.matchIndex === currentIndex }" :data-match="tok.matchIndex >= 0 ? tok.matchIndex : undefined">{{ tok.text }}</span></template></span></td>
                </template>
              </tr>
            </template>
          </tbody>
        </table>
        </div>
        <!-- 左右の分割線（#297）。表の列を跨ぐので、位置は実測して重ねる。 -->
        <div
          ref="splitEl"
          class="split-handle drag-x-handle"
          :style="{ left: `${splitX}px` }"
          :title="t('diff.splitHandle')"
          @mousedown="onSplitStart"
          @dblclick="split = 0.5"
        ></div>
      </div>
      <!-- 横スクロールの実体（#297）。左右で連動させるので 1 本で足りる。中身を持たない
           帯で、動かすのはセルの中の `transform`。 -->
      <div ref="hscrollEl" class="hscroll" :class="{ on: canScrollX }" @scroll="onHScroll">
        <div class="hscroll-inner"></div>
      </div>
      <FindBar
        v-if="showSearch"
        ref="findBar"
        v-model:query="query"
        v-model:case-sensitive="caseSensitive"
        :current="currentIndex"
        :total="matches.length"
        @step="step"
        @close="closeSearch"
      />
      </template>
      <!-- 検索パネルと同じ角に出るので、開いているあいだは隠す。
           **行が 1 つも無いときにも出す**（#453）: 空白だけの変更は、無視した時点で差分が
           空になる。ここが消えると、戻すボタンごと無くなる。 -->
      <div
        v-if="!showSearch"
        class="hover-toolbar"
        :class="{ prominent: canScrollX || tab.ignoreSpace || previewOn }"
      >
        <!-- 空白と折り返しはテキストの差分の見方なので、プレビューのあいだは出さない。 -->
        <template v-if="!previewOn">
          <IgnoreSpaceToggle v-if="canIgnoreSpace" :on="tab.ignoreSpace === true" @toggle="toggleIgnoreSpace" />
          <WrapToggle v-if="!emptyState" :on="wordWrapOn" @toggle="wordWrapOverride = !wordWrapOn" />
        </template>
        <!-- **プレビューのあいだは隠さない**（`prominent`）。画像は最初からプレビューで開くので、
             ここが見えないとテキストの差分へ戻る入口に気付けない。 -->
        <button
          v-if="previewKind"
          class="editor-toggle"
          :class="{ active: previewOn }"
          :title="previewOn ? t('diff.previewHide') : t('diff.previewShow')"
          @click="previewOverride = !previewOn"
        >
          <Eye :size="14" :stroke-width="2" />
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.diff-tab {
  /* hunk ヘッダと省略の帯（#285）の下地。どちらも「差分の切れ目」なので同じ値を共有する。 */
  --hunk-tint: rgba(0, 122, 204, 0.08);
  /* 寸法とフォントは表の外（`.hscroll-inner`）でも要るので、いちばん上に置く。 */
  --num-w: 40px;
  --num-pad: 6px;
  --content-pad: 8px;
  --num-col: calc(var(--num-w) + var(--num-pad) * 2);
  --diff-font: "PlemolJP Console NF", "Cascadia Code", "Fira Code", monospace;
  --diff-font-size: 12px;
  --hscroll-h: 10px;
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-primary);
}

.diff-body {
  position: relative;
  flex: 1;
  min-height: 0;
}

/* **横には広げない**（#297）。長い行は `.cell-inner` をずらして読む。 */
.diff-scroll {
  position: absolute;
  inset: 0;
  overflow-x: hidden;
  overflow-y: auto;
}

.diff-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--diff-font);
  font-size: var(--diff-font-size);
  line-height: 1.5;
  table-layout: fixed;
}

/* `<col>` の幅は border-box なので、セル側の `width` と `padding` を足した値にする。 */
.col-num {
  width: var(--num-col);
}

/* 左の欄の幅。右の欄は指定せず、残りを取らせる。**測る前は `--pane-l` が無い**ので、
   宣言ごと無効になって `auto`＝左右半々に落ちる（それが既定の見え方でもある）。 */
.col-content-l {
  width: var(--pane-l);
}

.diff-row {
  height: 20px;
}

.line-num {
  width: var(--num-w);
  min-width: var(--num-w);
  padding: 0 var(--num-pad);
  text-align: right;
  color: var(--text-secondary);
  opacity: 0.5;
  user-select: none;
  border-right: 1px solid var(--border);
  font-size: 11px;
}

/* **`clip` であって `hidden` ではない**（#297）。`hidden` は欄をスクロール領域にしてしまうので、
   検索の `scrollIntoView` が欄そのものを横に動かし、`--scroll-x` のずらしと二重にかかる。
   `clip` は切るだけでスクロール領域を作らない。前の宣言は未対応のブラウザ向けの保険。 */
.line-content {
  padding: 0 var(--content-pad);
  white-space: pre;
  overflow: hidden;
  overflow: clip;
}

/* 横スクロールの実体（#297）。**`display: block` が要る**: 素のインライン要素には
   `transform` が効かない。幅は欄いっぱいで、はみ出したぶんは欄の `overflow: hidden` が切る。 */
.cell-inner {
  display: block;
  transform: translateX(calc(-1 * var(--scroll-x, 0px)));
}

/* 分割線（#297）。位置は DiffTab.vue が実測して渡す。見た目（カーソル・ホバー）は
   `theme.css` の `.drag-x-handle` と共有する。 */
.split-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 7px;
  margin-left: -3px;
  z-index: 5;
}

/* 横スクロールの帯。**要るときだけ高さを持たせる**（`display: none` にすると幅を測れず、
   出すかどうかの判定そのものができない）。 */
.hscroll {
  flex: 0 0 auto;
  height: 0;
  overflow-x: scroll;
  overflow-y: hidden;
}

.hscroll.on {
  height: var(--hscroll-h);
}

/* 動かせる幅は「最長行が、狭いほうの欄からはみ出すぶん」。欄の幅（`--pane-l` / `--pane-r`）は
   DiffTab.vue が実測した px で、`--content-ch`（最長行のセル数）も同じところから来る。
   **`1ch` と padding の足し込みはここに置くこと**: 足しているのは `.line-content` の宣言
   そのもので、JS 側に px の合計を持たせると、padding を変えたときに黙って横スクロールの
   範囲が足りなくなる。 */
.hscroll-inner {
  --over: max(
    0px,
    calc(var(--content-ch, 0) * 1ch + var(--content-pad) * 2 - min(var(--pane-l, 50%), var(--pane-r, 50%)))
  );
  width: calc(100% + var(--over));
  height: 1px;
  font-family: var(--diff-font);
  font-size: var(--diff-font-size);
}

.hscroll::-webkit-scrollbar:horizontal {
  height: var(--hscroll-h);
}

.hscroll::-webkit-scrollbar-thumb:horizontal {
  background: var(--scrollbar-thumb-hover);
}

/* 省略された行の帯（#285）。行番号の列を跨ぐので `.diff-row` の高さには乗らない。
   下地は hunk ヘッダと同じ色（どちらも「差分の切れ目」なので、値は `--hunk-tint` 1 つ）。 */
.diff-gap .gap-cell {
  padding: 0;
  background: var(--hunk-tint);
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
}

.gap-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  width: fit-content;
  height: 22px;
  padding: 0 4px;
}

.gap-btn,
.gap-all {
  height: 18px;
  padding: 0 4px;
  color: var(--accent);
  font-family: inherit;
  font-size: 11px;
}

/* 折り返しあり（#272）。行の高さが可変になるので `.diff-row` の固定高も外す。 */
.diff-table.wrap .line-content {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.diff-table.wrap .cell-inner {
  transform: none;
}

.diff-table.wrap .diff-row {
  height: auto;
}


.line-content:nth-child(2) {
  border-right: 1px solid var(--border);
}

/* 押した欄だけを選ばせる（#321）。**セルをまたぐ選択そのものは止められない**ので、反対側を
   選択の対象から外す（`user-select: none` の要素はコピーにも入らない）。列の指定は上の
   区切り線と同じ `nth-child`（2 = 左の本文、4 = 右の本文）。印が `.diff-scroll` に付く理由は
   `markSelectSide` の doc を参照（`<table>` は `:class` を持つので Vue に消される）。 */
.diff-scroll.sel-l .line-content:nth-child(4),
.diff-scroll.sel-r .line-content:nth-child(2) {
  user-select: none;
}

.del {
  background: rgba(244, 71, 71, 0.1);
}

.del .hl {
  background: rgba(244, 71, 71, 0.3);
  border-radius: 2px;
}

.add {
  background: rgba(78, 201, 176, 0.1);
}

.add .hl {
  background: rgba(78, 201, 176, 0.3);
  border-radius: 2px;
}

.hunk {
  background: var(--hunk-tint);
  color: var(--accent);
}

.search-hl {
  background: var(--find-match-bg);
  border-radius: 2px;
}

.search-current {
  background: var(--find-current-bg);
  color: var(--find-current-fg);
  border-radius: 2px;
}

.empty {
  background: var(--bg-secondary);
}

.diff-tab > .empty {
  display: flex;
  flex-direction: column;
  gap: 12px;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--text-secondary);
  font-size: 14px;
}

.open-file-btn {
  padding: 6px 14px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: 13px;
  cursor: pointer;
}

.open-file-btn:hover {
  background: var(--accent);
  color: var(--on-accent);
  border-color: var(--accent);
}

/* 枠なしのフラットなボタン（省略の帯）。検索バーのボタンは `FindBar.vue` が持つ。 */
.gap-btn,
.gap-all {
  display: flex;
  align-items: center;
  background: transparent;
  border: none;
  border-radius: 4px;
  cursor: pointer;
}

.gap-btn:hover,
.gap-all:hover {
  background: var(--tab-hover-bg);
}
</style>
