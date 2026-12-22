<script setup lang="ts">
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands'
import { indentUnit } from '@codemirror/language'
import { highlightSelectionMatches } from '@codemirror/search'
import { Compartment, EditorState, type StateEffect } from '@codemirror/state'
import { EditorView, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view'
import { ArrowUp, RefreshCw, Smartphone } from 'lucide-vue-next'
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useAnchoredPopup } from '../../composables/useAnchoredPopup'
import { choiceWithOption, confirmDialog, dialogOpen, promptDialog } from '../../composables/useConfirmDialog'
import type { CsvCellRef } from '../../composables/useCsvSelection'
import { type CsvCellEdit, useCsvTable } from '../../composables/useCsvTable'
import { type EditorActions, useEditorInfo } from '../../composables/useEditorInfo'
import { markRecentlySaved } from '../../composables/useFsWatcher'
import { useMarkdownImages } from '../../composables/useMarkdownImages'
import { useMarkdownLinkPaste } from '../../composables/useMarkdownLinkPaste'
import { type OutlineJump, useOutlineSource } from '../../composables/useOutlineSource'
import { usePreviewFind } from '../../composables/usePreviewFind'
import { injectToAgent } from '../../composables/useTerminalInject'
import { useI18n } from '../../i18n'
import { type CsvData, type CsvSort, parseCsv, replaceDelimitedCell } from '../../lib/csvPreview'
import { blameField, editorBlame, hasBlame, requestBlame, setBlame } from '../../lib/editorBlame'
import { conflictHighlight, hasConflictMarkers } from '../../lib/editorConflict'
import { diagnosticsExtension, type EditorDiagnostic, setDiagnostics } from '../../lib/editorDiagnostics'
import { FORMAT_MENU, type FormatKind, runFormat } from '../../lib/editorFormat'
import { gitDiffGutter, setDiffLines } from '../../lib/editorGitGutter'
import { jumpToDefinitionExtension } from '../../lib/editorJumpTo'
import { loadMoreRow } from '../../lib/editorLoadMore'
import { editorMacro, playMacro, toggleMacroRecording } from '../../lib/editorMacro'
import {
  isHttpUrl,
  type MarkdownAction,
  markdownAssistKeymap,
  runMarkdownAction,
  type ToolbarAction,
} from '../../lib/editorMarkdown'
import { minimap } from '../../lib/editorMinimap'
import { editorPathJump } from '../../lib/editorPathJump'
import { presetKeymap } from '../../lib/editorPresetKeys'
import { editorSearch, searchKeymap } from '../../lib/editorSearch'
import { getEditorTheme } from '../../lib/editorThemes'
import { type FileLinkMode, fileLinkService, shareFileLink } from '../../lib/fileLink'
import { fileTypeKey, firstLineOf, previewKindOfKey } from '../../lib/fileType'
import { buildFontFamily } from '../../lib/fontDetection'
import { formatFileSize, formatLineRange, lineRangeSuffix } from '../../lib/format'
import { chordLabel, matchChord } from '../../lib/keys'
import { languageByKey, languageLabelByKey } from '../../lib/languages'
import type { LargeViewerInfo } from '../../lib/largeFile'
import { openPathInTab, openProjectPath, openWithDefaultApp } from '../../lib/openFile'
import { isExternalLink, openUrlWithConfirm } from '../../lib/openUrl'
import { useOverlay } from '../../lib/overlay'
import { basename, dirname, extension, fileLineRef, isMarkdownPath, toRelativePath } from '../../lib/paths'
import {
  approveImageChip,
  assignHeadingIds,
  imageChipAt,
  type PreviewPathBase,
  renderMarkdownExtras,
  renderMarkdownHtml,
  renderMermaidInto,
  renderRstHtml,
  renderSvgHtml,
  resolvePreviewImages,
  resolvePreviewPath,
} from '../../lib/previewRender'
import { isSameOrUnder } from '../../lib/projectPaths'
import { createScrollFollow } from '../../lib/scrollFollow'
import { editorChords } from '../../lib/shortcuts'
import { loadJson, saveJson } from '../../lib/storage'
import {
  type FileChunk,
  fsDirsExist,
  fsReadFile,
  fsReadFileChunk,
  fsRevealInExplorer,
  fsWriteFile,
  gitBlame,
  gitDiffLines,
  gitShowCommit,
  pickSaveFile,
} from '../../lib/tauri'
import { escapeHtml } from '../../lib/text'
import type { VueChoice } from '../../lib/vuePreview'
import { useDiagnosticsStore } from '../../stores/diagnostics'
import { useGitStore } from '../../stores/git'
import { useIssuesStore } from '../../stores/issues'
import { useProjectStore } from '../../stores/project'
import { useSettingsStore } from '../../stores/settings'
import { useStatusMessageStore } from '../../stores/statusMessage'
import { useTabStore } from '../../stores/tabs'
import { useVuePreviewStore } from '../../stores/vuePreview'
import { type EditorTab, shellToPlatform } from '../../types/tab'
import BlameToggle from '../editor/BlameToggle.vue'
import FindBar from '../editor/FindBar.vue'
import HtmlPreview from '../editor/HtmlPreview.vue'
import LargeFileViewer from '../editor/LargeFileViewer.vue'
import MacroButtons from '../editor/MacroButtons.vue'
import MarkdownToolbar from '../editor/MarkdownToolbar.vue'
import MinimapToggle from '../editor/MinimapToggle.vue'
import VuePreview from '../editor/VuePreview.vue'
import VuePreviewInstall from '../editor/VuePreviewInstall.vue'
import WrapToggle from '../editor/WrapToggle.vue'
import HelpButton from '../HelpButton.vue'

/**
 * `#123` は issue タブを開けるプロジェクト（origin が GitHub で `gh` がある）の、
 * **そのプロジェクトの中のファイル**でだけリンクにする（#482）。開けないリンクと、
 * 別のリポジトリの README の `#12` から今のプロジェクトの #12 を開くリンクを作らない。
 * 無題のバッファは今のプロジェクトで書いているものとして扱う。
 */
function issueRefsOn(): boolean {
  if (!issuesStore.visible) return false
  const path = tab.value?.path
  const project = projectStore.currentProject
  if (!path) return true
  return !!project && isSameOrUnder(projectStore.activeRoot, path, shellToPlatform(project.shell))
}

const { t, locale } = useI18n()
const props = defineProps<{ tabId: string }>()
const tabStore = useTabStore()
const projectStore = useProjectStore()
const settingsStore = useSettingsStore()
const vuePreviewStore = useVuePreviewStore()
const editorInfo = useEditorInfo()
const outlineSource = useOutlineSource()
const statusMessageStore = useStatusMessageStore()
const diagStore = useDiagnosticsStore()
const issuesStore = useIssuesStore()
const gitStore = useGitStore()

// Dynamic compartments for settings that can change at runtime
const themeCompartment = new Compartment()
const minimapCompartment = new Compartment()
/** blame の表示（#510）。行末とガターの出し入れで張り直す。 */
const blameCompartment = new Compartment()
const wordWrapCompartment = new Compartment()
const tabSizeCompartment = new Compartment()
const indentUnitCompartment = new Compartment()
const fontCompartment = new Compartment()
const backdropCompartment = new Compartment()
// The conflict extension builds its button labels as raw DOM, so it has to be
// re-registered to pick up a new UI language (#223).
const conflictCompartment = new Compartment()
/** プリセットで変わる CodeMirror のキー（#261）。 */
const presetKeymapCompartment = new Compartment()
/** 部分読み込みの「続きを読む」を本文の末尾に出す（#362）。残りの大きさと読み込み中で張り直す。 */
const loadMoreCompartment = new Compartment()
// A Save As turns an untitled buffer into a real file without rebuilding the
// view, so everything the file's kind decides — its language and the Markdown
// assist bindings (#241) — has to be reconfigurable rather than settled once.
//
// Two compartments rather than one because they sit at different depths in the
// extension list, and that ordering is load-bearing: `defaultKeymap` binds
// `Mod-i` to `selectParentSyntax`, so the assist keymap only wins by being
// registered ahead of it. The language stays where it has always been, last.
const languageCompartment = new Compartment()
const markdownCompartment = new Compartment()

/** Editor font theme driven by the editor's own font settings. */
function fontTheme() {
  return EditorView.theme({
    '&': { fontSize: `${settingsStore.editorFontSize}px` },
    '.cm-scroller': { fontFamily: buildFontFamily(settingsStore.editorFontName) },
  })
}

/**
 * Window transparency (issue #162): when a backdrop is active, strip the editor
 * theme's opaque background so the translucent app surface (and the desktop
 * behind it) shows through. `!important` overrides the base theme's `&`
 * background regardless of stylesheet order.
 */
function backdropTheme() {
  if (settingsStore.windowBackdrop === 'none') return []
  return EditorView.theme({
    '&': { backgroundColor: 'transparent !important' },
    '.cm-gutters': { backgroundColor: 'transparent !important' },
  })
}

const tab = computed(() => tabStore.tabs.find((t): t is EditorTab => t.id === props.tabId && t.kind === 'editor'))

const editorRef = ref<HTMLDivElement>()
const previewRef = ref<HTMLDivElement>()
const mermaidRef = ref<HTMLDivElement>()
let editorView: EditorView | null = null
const loading = ref(true)
const saving = ref(false)
const error = ref<string | null>(null)
/** The path turned out to be a directory: offer ways to open it, not an error. */
const isDirectory = ref(false)
/** Directory actions target a new window by default — opening one in this
 *  window is a project switch, which kills every tab including the terminal the
 *  path was clicked in. */
const openInNewWindow = ref(true)
const directoryProject = computed(() =>
  isDirectory.value && tab.value?.path ? projectStore.projectForRoot(tab.value.path) : null,
)
/**
 * 上限を超えて丸ごとは開かなかったファイルのバイト数（#362）。null なら該当しない。
 * 開き方（部分読み込み・ほかのアプリ）を選ばせる画面を出す。
 */
const tooLargeSize = ref<number | null>(null)
/**
 * 上限を超えたファイルを大きなファイルビューア（#630、`LargeFileViewer.vue`）で見ているか。
 * 立っているあいだは `tooLargeSize` の画面の代わりにビューアを出し、CodeMirror は作らない。
 * **読み直しはビューアに渡す**（`reopenWithEncoding` の先頭）。素通しで読み直すとビューアが
 * 作り直され、索引を最初から作り直すうえ読んでいた位置も失われる。
 */
const largeViewer = ref(false)
/** `save` は書いたら `true`（変わっていなければ書かずに `false`）。 */
const largeViewerRef = useTemplateRef<{
  refresh: () => Promise<void>
  save: (encoding?: string) => Promise<boolean>
  setEncoding: (encoding: string) => Promise<void>
  /** 索引を作ったときのファイルのバイト数（まだ分からなければ undefined）。 */
  fileSize: () => number | undefined
}>('largeViewerRef')
/** ビューアが最後に知らせた StatusBar の中身（`onLargeViewerInfo`）。 */
let largeViewerInfo: LargeViewerInfo | null = null
/**
 * 先頭から少しずつ読んでいるとき（#362）。**このあいだは読み取り専用**: 保存すると、読んで
 * いない後半が消える。`nextOffset` は次に読むバイト位置。
 */
const partial = ref<{
  nextOffset: number
  totalSize: number
  /** 続きを読むときに指定するエンコード。**UTF-8 のあいだは持たない**（`applyChunk`）。 */
  encoding?: string
} | null>(null)

const loadingMore = ref(false)
/**
 * 部分読み込みに、まだ読んでいない続きがあるか（#362）。上部のバー・本文の末尾・CSV の表の上が見る。
 * **`partial` の隣に置くこと**: `previewHtml` はこれを読み、その watcher が setup の途中で
 * `previewHtml` を評価する。後ろで宣言すると初期化前の参照になり、タブが描けなくなる。
 */
const hasMore = computed(() => !!partial.value && partial.value.nextOffset < partial.value.totalSize)
const maxFileBytes = () => settingsStore.editorMaxFileSizeMb * 1024 * 1024
/** 部分読み込み中のコピーの警告を「以降は出さない」にしたか（`warnPartialCopy`）。マシンローカル。 */
const PARTIAL_COPY_KEY = 'pike:partial-copy-warned'
let savedContent = ''
const isDirty = ref(false)
const currentEncoding = ref('UTF-8')
const currentLineEnding = ref<'LF' | 'CRLF'>('LF')

// Markdown preview
const viewMode = ref<'edit' | 'split' | 'preview'>('edit')
// Floating "back to top" button: shown once the preview is scrolled past this.
const previewScrolled = ref(false)
const BACK_TO_TOP_THRESHOLD = 300
const debouncedDocVersion = ref(0)
let docVersionTimer: ReturnType<typeof setTimeout> | null = null
let syncingScroll = false
// 分割表示の同期の向き（#465。判断の実体は `lib/scrollFollow.ts` の doc）。
const scrollFollow = createScrollFollow()

function bumpDocVersion() {
  if (docVersionTimer) clearTimeout(docVersionTimer)
  docVersionTimer = setTimeout(() => {
    debouncedDocVersion.value++
  }, 250)
}

function registerOutlineSource() {
  if (!editorView || !tab.value) return
  outlineSource.set({
    tabId: props.tabId,
    path: tab.value.path ?? '',
    langId: typeKey,
    view: editorView,
    toggleBlame,
    shareFileLink: (mode) => shareLink(mode, cursorLineRange()),
  })
}

/** カーソルの行（選択があればその範囲）。パレットから開くときの対象（#540）。 */
function cursorLineRange(): { start: number; end: number } | null {
  if (!editorView) return null
  const { doc, selection } = editorView.state
  const { from, to } = selection.main
  // 次の行の先頭で終わる選択（Shift+↓ で行を選んだとき）は、その行を含めない。
  const endPos = to > from && doc.lineAt(to).from === to ? to - 1 : to
  return { start: doc.lineAt(from).number, end: doc.lineAt(endPos).number }
}

/**
 * blame の表示を切り替える（#510。右クリックとパレットの入口）。行末は設定の既定をタブ単位で
 * 上書きし、ガターはタブごとの出し入れ。blame を出せないタブ（`canBlame`）では何もしない。
 */
function toggleBlame(kind: 'inline' | 'gutter') {
  if (!canBlame.value) return
  if (kind === 'inline') inlineBlameOverride.value = !inlineBlameOn.value
  else blameGutterOn.value = !blameGutterOn.value
}

function toggleBlameFromMenu(kind: 'inline' | 'gutter') {
  closeCtxMenu()
  toggleBlame(kind)
}

const fileExt = computed(() => (tab.value ? extension(tab.value.path) : ''))

/**
 * 手動で選んだファイルタイプのキー（#312 の続き）。null なら自動判定。
 *
 * **タブ単位で、セッションには残さない**（`wordWrapOverride` / `minimapOverride` と同じ）。
 * 判定を直す手段ではなく「いま見ているものを別の言語として読みたい」ための一時的な上書きなので、
 * 開き直せば自動判定に戻る。
 */
const fileTypeOverride = ref<string | null>(null)

/**
 * プレビューの種別を決めるキー。**手動で選んだファイルタイプがあればそれ、無ければ拡張子**（#460）。
 * 拡張子の無いメモや `.txt` を Markdown として選んだら、Markdown としてプレビューできる。
 * 逆に `.md` を別の言語として選ぶと、そのあいだプレビューは出ない（「別の言語として読む」ので）。
 *
 * **連動させるのは本文から描くプレビューだけ。** 読むだけなので、選んだ種別で描いても何も
 * 書き込まない。一覧（`languageOptions`）から選べるのは Markdown・rst・SVG・JSON・JSON Lines と、
 * 色付けのモードを持たない CSV・TSV・Mermaid（#461。`languages.ts` の `PREVIEW_ONLY_KEYS`）。
 * **そこへキーを足すなら、下の述語が受けることを確かめる**（受けないと、選んでも何も起きない）。
 * 次の 2 つは上書きで増やさない:
 * - **Markdown の入力支援**（`markdownAssistOn`）。貼り付けた画像の置き場や paste ハンドラの
 *   ように、ファイルへの書き込みを伴う。色を選んだだけで `Ctrl+V` の書き込み先が変わらないようにする
 * - **HTML と Vue のプレビュー**（`isHtmlPreview` / `isVueFile`）。保存したファイルを子 webview が
 *   読むので、本文をどう読むかの上書きでは変わらない。別の種別を選んでいるあいだは出さない
 *
 * **値域が 2 つ混ざる**: 自動判定のときは拡張子、上書きのときは一覧の代表キー（ラベルで畳んだ
 * もの。`html` / `md` / `json`）。別名（`htm`・`markdown`・`jsonc`）は下の述語が両方を受ける。
 */
const previewKey = computed(() => fileTypeOverride.value ?? fileExt.value)
/**
 * 名前どおりの種別として読んでいるか（別の種別を手動で選んでいないか）。**キーではなくラベルで
 * 比べる**: 一覧のキーは代表の 1 本なので、`.htm` で「HTML」を選ぶとキーは `html` になり、
 * 文字列の比較では「別の種別」に見える。
 */
const readAsNamed = computed(
  () =>
    fileTypeOverride.value === null || languageLabelByKey(fileTypeOverride.value) === languageLabelByKey(fileExt.value),
)
/** 本文から描くプレビューのうち、diff タブと共有する 4 種（表は `previewKindOfKey`、#524）。 */
const proseKind = computed(() => previewKindOfKey(previewKey.value))
const isMarkdown = computed(() => proseKind.value === 'markdown')
const isCsv = computed(() => previewKey.value === 'csv' || previewKey.value === 'tsv')
const isMermaid = computed(() => proseKind.value === 'mermaid')
const isSvg = computed(() => proseKind.value === 'svg')
const isJson = computed(() => previewKey.value === 'json' || previewKey.value === 'jsonc')
const isJsonl = computed(() => previewKey.value === 'jsonl' || previewKey.value === 'ndjson')
const isRst = computed(() => proseKind.value === 'rst')
/**
 * 子 webview に描くプレビュー（#399 の HTML は `HtmlPreview.vue`、#397 の Vue SFC は
 * `VuePreview.vue`）。**描くのは保存したファイル**なので、無題のバッファには出さない
 * （`hasFile` は無題でも真になるので path を見る）。DOM のプレビューに要る処理
 * （`previewHtml`・検索・先頭へ戻るボタン）は `ownPanePreview` で外す。
 */
const isHtmlPreview = computed(
  () => (fileExt.value === 'html' || fileExt.value === 'htm') && !!tab.value?.path && readAsNamed.value,
)
/**
 * Vue SFC のプレビュー（#397）。**`vue-preview` が見つかったシェルの .vue にだけ描く**
 * （確かに無いシェルでは入れ方の案内、`isVueInstall`）。描画のルート（いちばん近い
 * package.json）は `VuePreview.vue` が探す。検出は下の watch。
 */
const isVueFile = computed(() => fileExt.value === 'vue' && !!tab.value?.path && readAsNamed.value)
const isVuePreview = computed(() => isVueFile.value && vuePreviewStore.available(projectStore.shellForIO))
// .vue を開いたら（シェルやプロジェクトが替わったら）vue-preview を探す。べき等で、答えを
// 覚えているあいだは何もしない（`stores/vuePreview.ts`）。cwd は見つかるかに関係しないので、
// プロジェクトが無いウィンドウではファイルの隣で聞く。
watch(
  [isVueFile, () => projectStore.shellForIO, () => projectStore.activeRoot],
  ([isVue, shell, root]) => {
    const path = tab.value?.path
    if (isVue && path) void vuePreviewStore.detect(shell, root ?? dirname(path))
  },
  { immediate: true },
)
const webviewPreview = computed(() => isHtmlPreview.value || isVuePreview.value)
/**
 * vue-preview が確かに無いシェルの .vue。Preview の欄に入れ方の案内とボタンを出す
 * （`VuePreviewInstall.vue`）。聞いている途中はどちらにも入らない（トグルも出さない）。
 */
const isVueInstall = computed(() => isVueFile.value && vuePreviewStore.missing(projectStore.shellForIO))
/** Preview の欄を DOM のプレビュー（`previewHtml`・検索・先頭へ戻るボタン）以外が持つか。 */
const ownPanePreview = computed(() => webviewPreview.value || isVueInstall.value)
const webPreview = useTemplateRef<{ onSaved: () => void }>('webPreview')
/**
 * スマートフォンの縦長の画面で見る（ブラウザのタブの同名の機能と同じ大きさ）。タブ単位で
 * セッションには残さない（`viewMode` と同じ寿命）。
 */
const previewMobile = ref(false)
/**
 * Vue のプレビューの帯で選んだ variant と値の組（#628）。Edit に切り替えて `VuePreview` が
 * 外れても残すためにタブが持つ。寿命は `previewMobile` と同じ。HTML のプレビューには渡さない。
 */
// **shallowRef にすること**: `ref` は代入したオブジェクトを proxy に包むので、`VuePreview` へ
// 戻ってくる値が書いた値と別物になり、あちらの「描いているあいだに選び直したか」の同一性の
// 比較（`picked.value === used`）が常に偽になる。
const vueChoice = shallowRef<VueChoice>({ variant: null, preset: null })
// Save As で別のファイルになったら捨てる（元のファイルの art ファイルと props の名前）。Edit の
// あいだの Save As もここで拾う（`VuePreview` は外れていて path の変化を見ない）。
watch(
  () => tab.value?.path,
  () => (vueChoice.value = { variant: null, preset: null }),
)
const vuePreviewModel = computed(() =>
  isVuePreview.value ? { choice: vueChoice.value, 'onUpdate:choice': (c: VueChoice) => (vueChoice.value = c) } : {},
)

/**
 * 本文を HTML として出すプレビュー（#284）。**画像の `data:` 化と見出し id を通す種別**という
 * 意味で、CSV / JSON のような表形式とは分かれる。3 か所（watcher 2 つと CSS クラス）が同じ
 * 条件を書いていたので、概念に名前を付けて 1 度だけ宣言する。
 */
const isProsePreview = computed(() => isMarkdown.value || isRst.value)

const jsonTokens = computed(() => getEditorTheme(settingsStore.effectiveEditorThemeName).tokens)

const JSON_POPUP_MAX_LEN = 50_000
const jsonStringPopup = ref<{ content: string; x: number; y: number; truncated: boolean } | null>(null)

function openJsonStringPopup(content: string, x: number, y: number) {
  const maxWidth = 560
  const margin = 8
  const clampedX = Math.min(Math.max(margin, x), window.innerWidth - maxWidth - margin)
  const truncated = content.length > JSON_POPUP_MAX_LEN
  const body = truncated ? content.slice(0, JSON_POPUP_MAX_LEN) : content
  jsonStringPopup.value = { content: body, x: clampedX, y, truncated }
}

function closeJsonStringPopup() {
  jsonStringPopup.value = null
}
const hasPreview = computed(
  () =>
    isMarkdown.value ||
    isRst.value ||
    isCsv.value ||
    isMermaid.value ||
    isSvg.value ||
    isJson.value ||
    isJsonl.value ||
    ownPanePreview.value,
)

const showEditor = computed(() => viewMode.value !== 'preview')
const showPreview = computed(() => viewMode.value !== 'edit')
// プレビューが後から無くなったら編集に戻す（#397）。Vue のプレビューはプロジェクトのルートと
// シェルにも依存するので、worktree の切り替えなどで消えうる。戻さないと、切り替えのトグルが
// 消えたまま Preview だけの表示に残り、エディタへ戻れなくなる。
watch(hasPreview, (has) => {
  if (!has) viewMode.value = 'edit'
})

// プレビューの検索（#360）。standalone の mermaid は別の要素に描くので、そちらを相手にする。
const findTarget = computed(() => (isMermaid.value ? mermaidRef.value : previewRef.value))
const previewFind = usePreviewFind(findTarget, props.tabId)
// --- CSV プレビュー（判断の実体は `lib/csvPreview.ts` と `useCsvTable`） ---
/** 本文を読んだもの。本文が変わったときだけ読み直す（ページを動かしても読み直さない）。 */
const csvData = computed<CsvData | null>(() => {
  void debouncedDocVersion.value
  if (!isCsv.value || !showPreview.value || !editorView) return null
  return parseCsv(editorView.state.doc.iterLines(), previewKey.value === 'tsv' ? '\t' : ',')
})

/**
 * CSV プレビューの表（ページ送り・表示件数・並べ替え・列と行の選択）。状態と操作は DB ビューワと
 * 共有する `useCsvTable` が持ち、ここは本文から表を読む（`csvData`）ところだけを持つ。
 *
 * **`csvData` と、`data` / `partial` が読む値はすべてこの呼び出しより前に定義しておく。**
 * `useCsvTable` は表の HTML を watch するので、呼んだその場で `data()` と `partial()` を評価する。
 * 後ろで `const` 定義したものを読むと TDZ の `ReferenceError` になり、タブの setup ごと落ちる。
 */
const csvTable = useCsvTable({
  container: previewRef,
  data: () => csvData.value,
  active: () => isCsv.value,
  partial: () => (hasMore.value ? { limitMb: settingsStore.editorMaxFileSizeMb, loading: loadingMore.value } : null),
  onLoadMore: () => void loadMore(false),
  // 読み取り専用（部分読み込みを含む）のタブでは編集させない。呼ばれるのはダブルクリックのときだけ。
  edit: () => (isCsv.value && !isReadOnlyTab.value ? csvCellEdit : null),
})
const { sort: csvSort, setSort: setCsvSort, selection: csvSelection } = csvTable

/**
 * CSV のセルの編集（#672）。**確定したら本文のその行を書き換える**（保存はエディタの保存と同じ。
 * 未保存の印も undo もエディタのものがそのまま効く）。書き換えるのはそのセルだけで、ほかのセルの
 * 綴りは残す（`replaceDelimitedCell`）。改行は入れさせない（表は本文を 1 行ずつ読むので、
 * 引用符の中の改行は次に読んだときに行を割る）。
 */
const csvCellEdit: CsvCellEdit = {
  multiline: false,
  canEdit: (row) => 'line' in row,
  commit: (row, col, value) => {
    const data = csvData.value
    if (!editorView || !data || !('line' in row)) return
    const doc = editorView.state.doc
    // CodeMirror の行は改行（`\r\n` も）を含まない。
    const line = row.at <= doc.lines ? doc.line(row.at) : null
    // 表を読んだあとで本文が変わっていたら（表の読み直しは打鍵が止まるのを待つ）、別の行を書かない。
    // ただし、ここで書いたばかりの行は表がまだ古いので、書いた中身とも比べる（同じ行の別のセルを続けて
    // 書き換えたとき）。
    if (!line || (line.text !== row.line && line.text !== csvWrittenLines.get(row.at))) {
      statusMessageStore.show({ text: t('csv.editStale'), variant: 'error' })
      return
    }
    const insert = replaceDelimitedCell(line.text, data.delimiter, col, value ?? '')
    editorView.dispatch({ changes: { from: line.from, to: line.to, insert }, userEvent: 'input' })
    csvWrittenLines.set(row.at, insert)
  },
}
/** セルの編集で最後に書いた行の中身（行番号 → 中身。`csvCellEdit` の古さの判定）。 */
const csvWrittenLines = new Map<number, string>()
const findBar = useTemplateRef<{ focus: () => void }>('findBar')

function openPreviewFind() {
  // 開いた直後のフォーカスは `FindBar` 自身が取る。ここで呼ぶのは開いたまま押し直したときのため。
  if (previewFind.open.value) findBar.value?.focus()
  previewFind.show()
}

// Header (plain editor): breadcrumb from the project root to the file.
const breadcrumbSegments = computed(() => {
  const p = tab.value?.path
  if (!p) return []
  return toRelativePath(p, projectStore.activeRoot).split(/[/\\]/).filter(Boolean)
})

/** 右クリックした列で並べ替える。 */
function sortFromMenu(m: CsvCellRef, dir: CsvSort['dir']) {
  if (m.col !== null) setCsvSort({ col: m.col, dir })
}

const JSON_TOKEN =
  /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g

/**
 * **色分けは生の JSON に当てて、エスケープは切り出したあとに行う。** 共有の `escapeHtml`
 * （`lib/text.ts`）は属性値のために `"` も `&#34;` にするので、エスケープ済みの文字列に
 * 文字列リテラルの規則を当てても 1 件も当たらないうえ、数値の規則が実体参照の中の `34` を
 * 拾ってタグを割り込ませる（`{"a":1}` が `&#<span class="json-number">34</span>;a…` になる）。
 */
function highlightJson(pretty: string): string {
  let html = ''
  let last = 0
  for (const m of pretty.matchAll(JSON_TOKEN)) {
    const [match, strVal, colon, boolVal, nullVal, numVal] = m
    html += escapeHtml(pretty.slice(last, m.index))
    last = m.index + match.length
    if (strVal) {
      const body = escapeHtml(strVal)
      if (colon) {
        html += `<span class="json-key">${body}</span>${colon}`
      } else {
        const cls = /\\[nr]/.test(strVal) ? 'json-string json-string-expandable' : 'json-string'
        html += `<span class="${cls}">${body}</span>`
      }
    } else if (boolVal) html += `<span class="json-bool">${boolVal}</span>`
    else if (nullVal) html += `<span class="json-null">${nullVal}</span>`
    else html += `<span class="json-number">${numVal}</span>`
  }
  return html + escapeHtml(pretty.slice(last))
}

function buildJsonPreview(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return `<div class="json-empty">${escapeHtml(t('json.empty'))}</div>`
  try {
    const parsed = JSON.parse(trimmed)
    const pretty = JSON.stringify(parsed, null, 2)
    return `<pre class="json-pretty">${highlightJson(pretty)}</pre>`
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return `<div class="json-error"><div class="json-error-title">${escapeHtml(t('json.parseError'))}</div><pre>${escapeHtml(msg)}</pre></div>`
  }
}

function buildJsonlPreview(text: string): string {
  const lines = text.split(/\r?\n/)
  const maxRecords = 1000
  let html = '<div class="jsonl-list">'
  let displayed = 0
  let total = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    total++
    if (displayed >= maxRecords) continue
    displayed++
    const lineNum = i + 1
    try {
      const parsed = JSON.parse(line)
      const pretty = JSON.stringify(parsed, null, 2)
      html += `<div class="jsonl-record"><div class="jsonl-index">${lineNum}</div><pre class="json-pretty">${highlightJson(pretty)}</pre></div>`
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      html += `<div class="jsonl-record jsonl-record-error"><div class="jsonl-index">${lineNum}</div><div class="json-error"><pre>${escapeHtml(msg)}</pre></div></div>`
    }
  }
  html += '</div>'
  if (total > maxRecords) {
    html += `<p class="jsonl-truncated">${escapeHtml(t('jsonl.truncated', { max: String(maxRecords) }))}</p>`
  }
  return html
}

/**
 * Whether the front matter block is expanded; null until the user decides. A plain
 * variable, not a ref: the preview HTML is rebuilt from scratch on every edit, so the
 * state has to survive outside the DOM, but making it reactive would rebuild the whole
 * preview (mermaid re-render and one IPC read per local image) on every disclosure click.
 */
let frontmatterOpen: boolean | null = null

const previewHtml = computed(() => {
  // CSV は `csvData` が本文を読み、本文の変更への依存もそちらが持つ（ページを動かしただけで
  // 全文を読み直さないように）。
  if (isCsv.value) return csvTable.html.value
  void debouncedDocVersion.value
  // HTML は子 webview が描く（#399）。本文を文字列にしない。
  if (!showPreview.value || !editorView || ownPanePreview.value) return ''
  const text = editorView.state.doc.toString()
  if (isMermaid.value) return '' // rendered asynchronously
  if (isSvg.value) return renderSvgHtml(text)
  if (isJson.value) return buildJsonPreview(text)
  if (isJsonl.value) return buildJsonlPreview(text)
  // どちらもテーマ名を描画の中で読むので、この computed はテーマに依存する（変えると組み直される）。
  if (isRst.value) return renderRstHtml(text)
  return renderMarkdownHtml(text, issueRefsOn())
})

const mermaidZoom = ref(1)

/**
 * **後から始まった描画が勝つ**（`standaloneMermaidRun`）。図種のチャンクを初めて読む描画は遅いので、
 * 図種を書き換えた直後は前の描画があとから終わって新しい図を上書きしうる。
 */
let standaloneMermaidRun = 0
async function renderStandaloneMermaid() {
  const run = ++standaloneMermaidRun
  await nextTick()
  if (!mermaidRef.value || !editorView) return
  await renderMermaidInto(
    mermaidRef.value,
    editorView.state.doc.toString(),
    `mermaid-${props.tabId}-${Date.now()}`,
    settingsStore.uiFontFamilyCss,
    () => run !== standaloneMermaidRun,
  )
}

/**
 * Markdown の中の数式と ```mermaid``` を描く（`renderMarkdownExtras`）。テーマを切り替えても描き直さない（色は
 * CSS 変数で追従する。`lib/mermaid.ts`）。書体を変えたときは、描いた図が持つ元のソース
 * （`data-mermaid-source`）から描き直す。`previewHtml` を作り直させる形は採れない: 図だけの文書では
 * HTML が書体で変わらず、computed が同じ値を返して watcher が動かない。
 *
 * **後から始まった描画が前の描画を止める**（`markdownExtrasRun`）。
 */
let markdownExtrasRun = 0
async function renderPreviewExtras() {
  const run = ++markdownExtrasRun
  await nextTick()
  if (!previewRef.value) return
  await renderMarkdownExtras(
    previewRef.value,
    `md-mermaid-${props.tabId}`,
    settingsStore.uiFontFamilyCss,
    () => run !== markdownExtrasRun,
  )
}

// Standalone mermaid: re-render on content or view mode changes.
// `isMermaid` も見る: ファイルタイプを手動で選ぶと偽になり、自動判定に戻すと真に戻る（#460）。
// 描く要素は `v-if` で作り直されるので、見ないと白紙のまま残る。
watch([debouncedDocVersion, showPreview, isMermaid], () => {
  if (isMermaid.value && showPreview.value) renderStandaloneMermaid()
})
// 書体はラベルの幅の計測に効くので、変わったら図を描き直す（色は CSS 変数で追従するので見ない）。
// 隠れているタブは見せたときに描き直す（#462）。
watch(
  () => settingsStore.uiFontFamilyCss,
  () =>
    applyWhenVisible('mermaidFont', 'preview', () => {
      if (!showPreview.value) return
      if (isMermaid.value) renderStandaloneMermaid()
      else if (isMarkdown.value) renderPreviewExtras()
    }),
)
/**
 * 相対パスを解く基準（このタブのファイルと、今のプロジェクト）。プロジェクトが無いときは null。
 * 無題のバッファはパスが空なので、プロジェクトのルートが基準になる。
 */
function previewPathBase(): PreviewPathBase | null {
  const project = projectStore.currentProject
  if (!project || !tab.value) return null
  return { filePath: tab.value.path, root: projectStore.activeRoot, shell: project.shell }
}

/** プレビューの `<img>` を webview が読める `data:` URL にする（`resolvePreviewImages`）。 */
async function resolveMarkdownImages() {
  await nextTick()
  const container = previewRef.value
  if (container) await resolvePreviewImages(container, previewPathBase())
}

/**
 * Restore the disclosure state and watch for changes. Re-run on every render: v-html
 * throws the previous element (and its listener) away.
 */
async function trackFrontmatterToggle() {
  await nextTick()
  const details = previewRef.value?.querySelector<HTMLDetailsElement>('details.frontmatter')
  if (!details) return
  if (frontmatterOpen !== null) details.open = frontmatterOpen
  details.addEventListener('toggle', () => {
    frontmatterOpen = details.open
  })
}

// Markdown mermaid / local images / heading ids: re-process after previewHtml is set
//
// **rst も画像と見出し id の処理を通す（#284）。** `.. image::` が出す `<img src="foo.png">` は
// この経路で `data:` URL にならないと、相対パスは webview から読めず、外部ホストは CSP に
// 弾かれて必ず壊れた画像になる。mermaid だけは Markdown 固有なので通さない。
//
// **折り畳みの追従も両方で要る（#302）。** rst の `.. meta::` は Markdown のフロントマターと
// 同じ `details.frontmatter` で出すので、通さないと打鍵のたびに開いた状態が閉じる。
watch(previewHtml, () => {
  // CSV の選択の印の付け直しは `useCsvTable` が受け持つ。
  if (isMarkdown.value) renderPreviewExtras()
  if (isProsePreview.value) {
    trackFrontmatterToggle()
    void nextTick(() => {
      const el = previewRef.value
      if (!el) return
      // Give preview headings GitHub-style ids so in-page `#anchor` links can scroll.
      assignHeadingIds(el)
      void resolvePreviewImages(el, previewPathBase())
    })
  }
})

// An approval (or a language switch) changes what the images resolve to, but
// not the markup — re-run the pass instead of invalidating previewHtml, which
// would also re-render every mermaid diagram.
watch([() => settingsStore.allowedImageHosts, locale], () => {
  // 隠れているタブは見せたときに解決し直す（#462。ローカル画像 1 枚につき 1 回の IPC 読みが走る）。
  applyWhenVisible('images', 'preview', () => {
    if (isProsePreview.value) resolveMarkdownImages()
  })
})

// Switching view mode re-creates the preview pane at the top — hide the
// back-to-top button. (Not reset on every edit, so it stays put while typing.)
watch(viewMode, () => {
  previewScrolled.value = false
})

function updateTitle() {
  if (!tab.value) return
  const baseName = tab.value.path ? basename(tab.value.path) : tab.value.title.replace(/ \*$/, '')
  tabStore.setTabTitle(props.tabId, isDirty.value ? `${baseName} *` : baseName)
}

function updateDirtyState() {
  // 部分読み込み中は読み取り専用で、変わるのは「続きを読む」だけ（#362）。全文の比較は数十 MB を
  // 足すたびに文書全体を文字列にするので、ここで抜ける。
  if (!editorView || partial.value) return
  const { doc } = editorView.state
  // **長さが違えば全文を文字列にしない。** 打鍵のたびに走るうえ、マクロの再生（#180）は
  // 1 手ごとに dispatch するので、長い文書では全文の文字列化が手数ぶん積み重なる。
  // `doc.length` は改行を 1 文字と数え、`savedContent` も `doc.toString()` から作るので比べられる。
  const dirty = doc.length !== savedContent.length || doc.toString() !== savedContent
  if (dirty !== isDirty.value) {
    isDirty.value = dirty
    updateTitle()
  }
  // Sync content for untitled tabs (non-reactive Map to avoid $subscribe churn)
  if (tab.value && !tab.value.path) {
    tabStore.untitledContent.set(props.tabId, doc.toString())
  }
}

function updateCursorInfo() {
  if (largeViewer.value) {
    updateLargeViewerInfo()
    return
  }
  if (!editorView || !tab.value) return
  // StatusBar は 1 つしかないので、打鍵の行き先のタブだけが書く（#308）。
  if (!tabStore.isTabFocused(props.tabId)) return
  const pos = editorView.state.selection.main.head
  const line = editorView.state.doc.lineAt(pos)
  editorInfo.update({
    line: line.number,
    col: pos - line.from + 1,
    encoding: currentEncoding.value,
    lineEnding: currentLineEnding.value,
    fileType: languageLabelByKey(typeKey),
    fileTypeKey: fileTypeOverride.value,
    tabSize: settingsStore.editorTabSize,
    tabId: props.tabId,
    actions: editorActions,
  })
}

/**
 * 大きなファイルビューア（#630）の StatusBar。**文字コードの指定は普通のエディタと同じ UI を使う**
 * （StatusBar の 2 段のメニュー）。操作は `largeViewerActions` がビューアへ振り替え、選択肢は
 * ビューアで扱える文字コードに絞る（Rust の `VIEWER_ENCODINGS` がビューア経由で届く）。列は
 * ビューアにカーソルが無いので 1。
 */
function updateLargeViewerInfo() {
  const info = largeViewerInfo
  if (!info || !tab.value || !tabStore.isTabFocused(props.tabId)) return
  editorInfo.update({
    line: info.line,
    col: 1,
    encoding: info.encoding,
    lineEnding: info.lineEnding,
    fileType: languageLabelByKey(''),
    fileTypeKey: null,
    tabSize: settingsStore.editorTabSize,
    tabId: props.tabId,
    actions: largeViewerActions,
    encodings: info.encodings,
  })
}

function onLargeViewerInfo(info: LargeViewerInfo) {
  // 文字コードと改行はビューアが持つ（`currentEncoding` には写さない。ビューアの読み直しと保存は
  // あちらの今の文字コードを使う）。
  largeViewerInfo = info
  updateLargeViewerInfo()
}

/** ビューアの文字コードを指定して読み直す。索引と未保存の編集は残る（`LargeFileViewer` の `setEncoding`）。 */
async function changeLargeViewerEncoding(encoding: string) {
  try {
    await largeViewerRef.value?.setEncoding(encoding)
  } catch (e) {
    statusMessageStore.show({ text: t('editor.encodingFailed', { error: String(e) }), variant: 'error' })
  }
}

/** ビューアで持たない操作（改行の切り替えと種別の上書き）。何もせず、できないことを知らせる。 */
function largeViewerUnsupported() {
  statusMessageStore.show({ text: t('largeFile.statusUnsupported'), variant: 'info' })
}

const largeViewerActions: EditorActions = {
  changeEncoding: (enc) => void changeLargeViewerEncoding(enc),
  changeLineEnding: largeViewerUnsupported,
  saveWithEncoding: (enc) => save(enc),
  changeFileType: largeViewerUnsupported,
}

/** Shell config for file I/O. 判断の実体は `projectStore.shellForIO`（そこの doc を参照）。 */
const shellForIO = computed(() => projectStore.shellForIO)

async function save(overrideEncoding?: string, auto = false) {
  if (largeViewer.value) return saveLargeViewer(overrideEncoding)
  if (!editorView || !tab.value || saving.value || isReadOnlyTab.value) return

  // Untitled tab: prompt for file path first
  if (!tab.value.path) {
    let chosen: string | null
    if (shellForIO.value.kind === 'wsl') {
      const root = projectStore.activeRoot || '/'
      const defaultPath = root.endsWith('/') ? root : `${root}/`
      chosen = await promptDialog(t('editor.saveAsPrompt'), defaultPath, t('editor.saveAsPlaceholder'))
    } else {
      chosen = await pickSaveFile()
    }
    if (!chosen) return
    tab.value.path = chosen
    tab.value.initialContent = undefined
    tabStore.untitledContent.delete(props.tabId)
  }

  const enc = overrideEncoding ?? currentEncoding.value
  saving.value = true
  try {
    // **書いた内容を控えておく。** ディスクに載るのはこの時点の文書で、`await` の
    // あいだに打たれた文字は入っていない。完了後にライブの doc を読み直して
    // `savedContent` にすると、書き込み中の打鍵が「保存済み」に化けて `*` が消え、
    // その後の自動リロード（clean なタブが対象）で黙って消える。自動保存は打鍵が
    // 止まってから書くので、少し考えてから打ち直すという普通の操作で当たる。
    const written = editorView.state.doc.toString()
    let content = written
    if (currentLineEnding.value === 'CRLF') {
      content = content.replace(/\n/g, '\r\n')
    }
    markRecentlySaved(tab.value.path)
    await fsWriteFile(shellForIO.value, tab.value.path, content, enc !== 'UTF-8' ? enc : undefined)
    if (overrideEncoding) {
      currentEncoding.value = enc
      updateCursorInfo()
    }
    savedContent = written
    autoSaveFailed = false
    tab.value.isNewFile = false
    updateDirtyState()
    updateTitle()
    refreshDiffGutter()
    // 自動保存では blame を取り直さない（打鍵が止まるたびに `git blame` が走る）。保存の
    // 前後で行は変わらず、触った行は `blameField` が既に「未コミット」にしている。見送った
    // 取得があればそれは取る（`blameStale`）。
    if (!auto || blameStale) void refreshBlame()
    diagStore.triggerAutoRun()
    // 監視の届かないファイル（グローバルモード・プロジェクトの外）でも描き直す。
    webPreview.value?.onSaved()
  } catch (e) {
    // **自動保存の失敗で本文を隠さない。** `error` が立つとエディタ本体が `v-show` で
    // 消え、画面に残るのは「破棄して読み直す」ボタンだけになる。人が `Ctrl+S` を押した
    // 結果ならその画面でよいが、WSL が落ちた等で**何も操作していないのに**そうなるのは、
    // 未保存の内容を捨てる操作しか残らないという最悪の形になる。自動保存では StatusBar に
    // 出すだけにして、次の契機で普通に再試行する。
    if (!auto) {
      error.value = String(e)
    } else if (!autoSaveFailed) {
      autoSaveFailed = true
      statusMessageStore.show({ text: t('editor.autoSaveFailed', { error: String(e) }), variant: 'error' })
    }
  } finally {
    saving.value = false
  }
}

/**
 * 大きなファイルビューア（#630）の保存。`save()` の入口から分かれる（書くのはビューアの `save`＝
 * Rust がピースの並びを一時ファイルへ書いて置き換える）。
 *
 * - **自動保存はしない**。止める条件は `maybeAutoSave` にある（`editor.md` の「保存の責任」の
 *   決まり。止める条件は `save()` に書かない）
 * - **自己書き込みの印（`markRecentlySaved`）は書き終えてから付ける**（普通の保存は書く前）。印は
 *   短い時間で切れる（`useFsWatcher` の `SAVE_TTL_MS`）ので、数百 MB〜GB を書くあいだに切れて、
 *   置き換えの知らせが外部変更に見える。置き換えの知らせは監視のまとめの時間のあとに届くので、
 *   戻ってから付けても間に合う。**書かなかったら付けない**（付けると本物の外部変更を 1 回飲む）
 * - 書いたら未保存の印をその場で下ろす（ビューアの状態の問い合わせを待つあいだに知らせが届いて
 *   も、警告ではなく自動の読み直しに回り、変わっていないので何もしない）
 * - **失敗は `error` に出さず StatusBar に出す**。`error` の画面はビューアより後ろの分岐なので
 *   出ないうえ、未保存の編集を捨てる操作しか残らない形になる（自動保存の失敗と同じ理由）
 */
async function saveLargeViewer(encoding?: string) {
  const path = tab.value?.path
  if (!path || saving.value || !largeViewerRef.value) return
  saving.value = true
  try {
    if (await largeViewerRef.value.save(encoding)) {
      markRecentlySaved(path)
      onLargeViewerDirty(false)
    }
    externalChangeNotice.value = null
  } catch (e) {
    statusMessageStore.show({ text: t('editor.saveFailed', { error: String(e) }), variant: 'error' })
  } finally {
    saving.value = false
  }
}

/** ビューアの未保存の状態（ピースの並びが保存したときから変わったか）をタブの `*` に写す。 */
function onLargeViewerDirty(dirty: boolean) {
  if (dirty === isDirty.value) return
  isDirty.value = dirty
  updateTitle()
}

/** 自動保存が失敗している最中か。同じ失敗を契機のたびに通知しないための記憶。 */
let autoSaveFailed = false

/**
 * 自動保存の入口（#262）。**保存の主体は人のまま**で、これは `Ctrl+S` の押し忘れを
 * 代行するだけ、というのが #276 で決めた原則。したがって
 *
 * - **書くのは `save()` を呼ぶことだけ**。別経路を作らない（CRLF 変換・エンコード・
 *   `markRecentlySaved`・ガター更新・診断の trigger が 1 箇所に残る）
 * - **止める条件はここに書く。`save()` の中には書かない。** あちらは人が押したときの
 *   経路で、下の理由のどれにも従わない（外部変更の警告バーの「上書き」がまさにそれ）
 *
 * 止めるのは 4 つ。
 *
 * 1. **無題タブ** … `save()` は保存先を聞くので、勝手にダイアログが開く
 * 2. **読み取り専用** … `git show` のスナップショット
 * 3. **外部変更の警告中** … 人が Reload / Overwrite を選ぶまで待つ。ここで書くと、
 *    エージェントや別のエディタが加えた変更を黙って潰す
 * 4. **コンフリクトのマーカーが残っている** … 解消の中間状態を勝手に残さない
 */
function maybeAutoSave() {
  if (settingsStore.autoSave === 'off') return
  if (!isDirty.value || saving.value) return
  if (!tab.value?.path || isReadOnlyTab.value) return
  // 大きなファイルビューア（#630）は自動保存しない。数百 MB〜GB を書き直すので、フォーカスが
  // 外れるたびや打鍵が止まるたびに走らせない（`saveLargeViewer`）。
  if (largeViewer.value) return
  if (externalChangeNotice.value) return
  if (editorView && hasConflictMarkers(editorView.state)) return
  // 見えていないタブ（別プロジェクトのぶんを保持している、#264）では書かない。
  // `shellForIO` は**今表示しているプロジェクト**のシェルを返すので、切り替えたあとに
  // 待っていたタイマーが発火すると、WSL のパスを PowerShell で書きに行く。人が押す
  // `Ctrl+S` は見えているタブにしか届かないため、この不変条件は自動保存で初めて壊れる。
  if (!tabStore.visibleTabs.some((t) => t.id === props.tabId)) return
  // 人に何かを聞いているあいだは黙って書かない。とくに「未保存の変更を破棄しますか」は
  // 答えを待つあいだコンポーネントが生きているので、そのまま撃つと破棄したはずの内容が
  // ディスクに残る。
  if (dialogOpen()) return
  void save(undefined, true)
}

/** `afterDelay` のタイマー。打鍵のたびに張り直す。 */
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null

function scheduleAutoSave() {
  if (autoSaveTimer) clearTimeout(autoSaveTimer)
  if (settingsStore.autoSave !== 'afterDelay') return
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null
    maybeAutoSave()
  }, settingsStore.autoSaveDelay)
}

/**
 * Report why the file could not be loaded. A directory fails the same read as an
 * unreadable file, so the reason is checked here and turned into the "open this
 * directory" actions instead of a raw error string — clicking a path in terminal
 * output lands here whenever that path is a directory.
 */
async function reportLoadError(e: unknown, seq: number) {
  // 大きすぎるのはエラーではなく、開き方を選ばせる画面にする（#362）。
  if (e instanceof FileTooLarge) {
    tooLargeSize.value = e.size
    error.value = null
    isDirectory.value = false
    return
  }
  tooLargeSize.value = null
  error.value = String(e)
  isDirectory.value = false
  const path = tab.value?.path
  if (!path) return
  const dirs = await fsDirsExist(shellForIO.value, [path]).catch(() => [false])
  // A reload started while the probe was in flight owns the state now
  if (seq !== loadSeq) return
  isDirectory.value = dirs[0] === true
}

/** Open the directory this tab points at, then drop the tab: it only ever
 *  existed to report that the path is not a file. A switch kills it anyway. */
async function openDirectoryTab(as: 'directory' | 'project') {
  const path = tab.value?.path
  if (!path) return
  const mode = openInNewWindow.value ? 'window' : 'switch'
  if (as === 'project') {
    await projectStore.openDirectoryAsProject(path, mode)
  } else {
    // ここは「ディレクトリを開く」と「プロジェクトとして開く」を並べて選ばせた直後なので、
    // 登録するかを聞き直さない（#286）。
    await projectStore.openDirectory(path, mode, { alreadyChose: true })
  }
  if (mode === 'window') await tabStore.closeTab(props.tabId)
}

async function loadContent(encoding?: string): Promise<string> {
  if (!tab.value) throw new Error('No tab')

  if (tab.value.initialContent !== undefined) {
    savedContent = tab.value.initialContent
    currentEncoding.value = 'UTF-8'
    currentLineEnding.value = tab.value.initialContent.includes('\r\n') ? 'CRLF' : 'LF'
    return savedContent
  }

  // 部分読み込み中なら、読み直しも先頭の 1 回ぶんから（#362）。上限を変えて丸ごと開き直したい
  // ときは、上限を超える画面から入り直す（タブを開き直す）。
  if (partial.value) {
    const requested = encoding === 'UTF-8' ? undefined : encoding
    const chunk = await fsReadFileChunk(shellForIO.value, tab.value.path, 0, maxFileBytes(), requested)
    const content = applyChunk(chunk, requested)
    currentLineEnding.value = chunk.content.includes('\r\n') ? 'CRLF' : 'LF'
    savedContent = content
    return content
  }

  // allowMissing: a nonexistent path opens as a blank new file (vim-like);
  // the first Ctrl+S creates it. The tab shows a "new" badge until then.
  const result = await fsReadFile(shellForIO.value, tab.value.path, encoding, {
    allowMissing: true,
    maxBytes: maxFileBytes(),
  })
  if (result.tooLarge !== undefined) throw new FileTooLarge(result.tooLarge)
  tab.value.isNewFile = result.isNew
  currentEncoding.value = result.encoding
  // Detect and normalize line endings for CodeMirror (which uses \n internally)
  currentLineEnding.value = result.content.includes('\r\n') ? 'CRLF' : 'LF'
  const normalized = normalizeLineEndings(result.content)
  savedContent = normalized
  return normalized
}

/** `loadContent` が上限を超えたファイルで投げる（#362）。呼び出し側は `reportLoadError` で受ける。 */
class FileTooLarge {
  constructor(readonly size: number) {}
}

/** CodeMirror は `\n` で持つ。CRLF を含まない断片では正規表現を走らせない（数十 MB の断片がある）。 */
function normalizeLineEndings(content: string): string {
  return content.includes('\r') ? content.replace(/\r\n/g, '\n') : content
}

/**
 * 部分読み込みの断片を受け取り、`partial` とエンコードを進めて、エディタに渡す本文を返す（#362）。
 * `requested` はその断片を読むときに指定したエンコード。
 *
 * **UTF-8 は「断片ごとに判定」のまま固定しない**: 先頭が ASCII だけのログは UTF-8 と判定されるが、
 * 後ろに Shift_JIS が出てくることがある。丸ごと読めば Shift_JIS に落ちるファイルなので、UTF-8 を
 * 固定すると続きだけが文字化けする。UTF-8 以外に決まったら、そこからは固定する（ASCII だけの
 * 断片で UTF-8 に戻らないように）。
 */
function applyChunk(chunk: FileChunk, requested: string | undefined): string {
  currentEncoding.value = chunk.encoding
  partial.value = {
    nextOffset: chunk.nextOffset,
    totalSize: chunk.totalSize,
    encoding: requested ?? (chunk.encoding === 'UTF-8' ? undefined : chunk.encoding),
  }
  return normalizeLineEndings(chunk.content)
}

/**
 * 上限を超えたファイルを大きなファイルビューアで開く（#630）。**未保存の印を下ろす**: 編集を
 * 捨てて読み直したらファイルが上限を超えていた、という流れでここへ来ると、捨てた編集の `*` が
 * 残る。残すと外部変更が自動の読み直しではなく警告になり、閉じるときにも確認が出る。
 */
function openLargeViewer() {
  largeViewer.value = true
  if (isDirty.value) {
    isDirty.value = false
    updateTitle()
  }
}

/**
 * 上限を超えたファイルを、先頭から読み取り専用で開く（#362）。エンコードは自動判定に戻す。
 * ここで立てる `partial` は「部分読み込みで読み直す」の印で、中身は `loadContent` が埋める。
 */
function openPartially() {
  partial.value = { nextOffset: 0, totalSize: 0 }
  void reopenWithEncoding()
}

/** 本文の末尾の「続きを読む」（#362）。末尾まで読み終えたら出さない。 */
function loadMoreExtension() {
  const p = partial.value
  if (!p || !hasMore.value) return loadMoreRow(null)
  return loadMoreRow({
    label: loadingMore.value
      ? t('common.loading')
      : t('editor.loadMoreRemaining', { size: formatFileSize(p.totalSize - p.nextOffset) }),
    busy: loadingMore.value,
    onClick: () => void loadMore(true),
  })
}

/**
 * 部分読み込み中のコピーが、読み込んだ範囲の末尾まで届いていたら知らせる。全選択して
 * コピーすると、入るのは読み込んだ範囲だけで、ファイルの残りは入らない。黙っていると
 * ファイル全体をコピーしたつもりになる（CSV の表が「全ページぶんをコピーする」と書いて
 * あるのと同じで、見えている範囲とコピーされる範囲の食い違いを言う）。
 *
 * **コピーは止めない**（`false` を返して CodeMirror に任せる）。途中の数行を選んだだけの
 * コピーには何も言わない。
 *
 * **ダイアログで知らせ、「以降は警告しない」を選べる**（利用者の判断。StatusBar だけだと
 * 気付かない）。選んだあとは StatusBar にだけ出す。記録はマシンローカル（`PARTIAL_COPY_KEY`）で、
 * **OK を押したときだけ書く**（Escape で閉じたときのチェックは読まない）。ほかのダイアログが
 * 開いていたら割り込まず、StatusBar に出す。
 */
function warnPartialCopy(view: EditorView): boolean {
  const p = partial.value
  if (!p || !hasMore.value) return false
  const end = view.state.doc.length
  if (!view.state.selection.ranges.some((r) => !r.empty && r.to === end)) return false
  const text = t('editor.partialCopy', {
    loaded: formatFileSize(Math.min(p.nextOffset, p.totalSize)),
    total: formatFileSize(p.totalSize),
  })
  if (loadJson<boolean>(PARTIAL_COPY_KEY, false) === true || dialogOpen()) {
    statusMessageStore.show({ text, variant: 'warn', durationMs: 6000 })
    return false
  }
  void choiceWithOption(
    text,
    [{ value: 'ok', label: t('common.ok'), primary: true }],
    t('editor.partialCopyDontWarn'),
  ).then(({ value, checked }) => {
    if (value && checked) saveJson(PARTIAL_COPY_KEY, true)
  })
  return false
}

// 部分読み込みを使っていないタブ（ほとんど全部）では張り直さない。言語の切り替えは開いている
// 全タブに届くので、空の行を空に張り直すだけの reconfigure がタブの数だけ走ることになる。
watch([partial, loadingMore, locale], (_, [prevPartial]) => {
  if (!partial.value && !prevPartial) return
  editorView?.dispatch({ effects: loadMoreCompartment.reconfigure(loadMoreExtension()) })
})

/**
 * 部分読み込みの続きを末尾に足す（#362）。**切れ目は Rust が行の境目に揃えている**
 * （`chunk_end`）ので、足すだけで 1 行が割れない。
 */
async function loadMore(fromEnd: boolean) {
  const p = partial.value
  if (!p || !editorView || !tab.value || loadingMore.value) return
  loadingMore.value = true
  try {
    const chunk = await fsReadFileChunk(shellForIO.value, tab.value.path, p.nextOffset, maxFileBytes(), p.encoding)
    // 待っているあいだに読み直された（外部変更・エンコードの変更）なら、その結果を優先する。
    if (partial.value !== p || !editorView) return
    const text = applyChunk(chunk, p.encoding)
    const end = editorView.state.doc.length
    // `savedContent` は伸ばさない: 部分読み込み中は未保存にならない（`updateDirtyState`）。
    editorView.dispatch({
      changes: { from: end, insert: text },
      // 末尾のボタンから読んだときは、それまでの最終行を画面の下端に据えたままにする（読んでいた
      // 続きから下へスクロールして読める）。上部のバーから読んだときは、読んでいる位置を動かさない。
      effects: fromEnd ? EditorView.scrollIntoView(end, { y: 'end' }) : [],
    })
  } catch (e) {
    statusMessageStore.show({ text: String(e), variant: 'error' })
  } finally {
    loadingMore.value = false
  }
}

function openFileWithDefaultApp() {
  if (tab.value?.path) void openWithDefaultApp(shellForIO.value, tab.value.path)
}

function revealInExplorer() {
  if (tab.value?.path) fsRevealInExplorer(shellForIO.value, tab.value.path).catch(() => {})
}

// --- Git diff gutter ---
async function refreshDiffGutter() {
  if (!editorView || !tab.value || isReadOnlyTab.value || tab.value.initialContent !== undefined) return
  const project = projectStore.currentProject
  if (!project) return // git diff requires a project root
  try {
    const diff = await gitDiffLines(projectStore.activeRoot, project.shell, tab.value.path)
    editorView?.dispatch({ effects: setDiffLines.of(diff) })
  } catch {
    // Not a git repo or file not tracked — ignore
  }
}

// --- blame（#510） ---
/**
 * 取得の通し番号。`requestBlame` と結果を対にして、追い越された古い結果を捨てる
 * （`lib/editorBlame.ts` の `blameField` が番号で照合する）。
 */
let blameSeq = 0
/** 取得中か、と、取得中に来た要求を 1 回に畳んだ印。`git blame` は履歴を歩くので重い。 */
let blameRunning = false
let blameAgain = false
/**
 * 未保存の変更があって取得を見送った印。次の保存で取る（**自動保存でも取る**。自動保存は
 * 普段は blame を取り直さないので、これが無いと、変更中に表示を出した・コミットした場合に
 * 人が保存するまで何も変わらない）。
 */
let blameStale = false

/**
 * 保存済みのファイルを blame して載せる。**未保存の変更があるあいだは取らない**: blame は
 * ディスクのファイルに対するもので、本文と行が合わない（次の保存で取り直す）。取ったあとの
 * 編集は `blameField` が追いかける。**走らせるのは 1 本ずつ**で、取得中の要求は終わってから
 * 1 回だけ取り直す。
 */
async function refreshBlame() {
  if (blameRunning) {
    blameAgain = true
    return
  }
  const view = editorView
  const path = tab.value?.path
  const project = projectStore.currentProject
  // 拡張がまだ入っていない（隠れているタブで張り直しを待っている）なら、入ったときに取る。
  if (!view || !path || !project || !view.state.field(blameField, false)) return
  if (isDirty.value) {
    blameStale = true
    return
  }
  blameStale = false
  const id = ++blameSeq
  view.dispatch({ effects: requestBlame.of(id) })
  blameRunning = true
  let blame = null
  try {
    blame = await gitBlame(projectStore.activeRoot, project.shell, path)
  } catch {
    // git を起こせなかった。追跡外などと同じく、何も出さない
  } finally {
    blameRunning = false
  }
  if (editorView === view) view.dispatch({ effects: setBlame.of({ id, blame }) })
  if (blameAgain) {
    blameAgain = false
    void refreshBlame()
  }
}

/** blame の行からコミットタブを開く。blame は親や本文を持たないので、1 件引いてから開く。 */
async function openBlameCommit(hash: string) {
  const project = projectStore.currentProject
  if (!project) return
  const root = projectStore.activeRoot
  try {
    tabStore.addCommitTabFromLog(await gitShowCommit(root, project.shell, hash), root)
  } catch {
    statusMessageStore.show({ text: t('blame.openFailed'), variant: 'warn', durationMs: 2500 })
  }
}

// --- Diagnostics squiggles ---
// Push the subset of store diagnostics that belong to this file into the editor.
let lastDiagCount = 0
function refreshDiagnosticsLayer() {
  if (!editorView || !tab.value?.path) return
  const list: EditorDiagnostic[] = diagStore.forFile(tab.value.path).map((d) => ({
    line: d.line,
    column: d.column,
    endLine: d.endLine ?? undefined,
    endColumn: d.endColumn ?? undefined,
    severity: d.severity,
    message: d.message,
    source: d.source,
    code: d.code ?? undefined,
  }))
  // Most open files have no diagnostics — skip the no-op transaction when this
  // file was already clean (avoids an empty dispatch per tab on every re-check).
  if (list.length === 0 && lastDiagCount === 0) return
  lastDiagCount = list.length
  editorView.dispatch({ effects: setDiagnostics.of(list) })
}

watch(
  () => diagStore.diagnostics,
  // 診断は走るたびに全エディタタブへ届く。隠れているタブは見せたときに反映する（#462）。
  () => applyWhenVisible('diagnostics', 'view', refreshDiagnosticsLayer),
)

// --- Context menu ---
const ctxMenu = ref(false)
const {
  style: ctxMenuStyle,
  placeAt: placeCtxMenu,
  reset: resetCtxMenu,
} = useAnchoredPopup(useTemplateRef<HTMLElement>('ctxMenuEl'))
const ctxLineRange = ref<{ start: number; end: number } | null>(null)
/** 右クリックした位置（整形の一覧へ切り替えたときに測り直す起点）。 */
let ctxMenuAnchor: { x: number; y: number } | null = null

async function onEditorContextMenu(e: MouseEvent) {
  e.preventDefault()
  ctxHasSelection.value = editorView ? !editorView.state.selection.main.empty : false
  ctxLineRange.value = computeContextLineRange(e)
  resetCtxMenu()
  ctxMenu.value = true
  // Measured, then clamped (#204): a right-click low in the editor used to open
  // a menu whose bottom entries were off-screen.
  ctxMenuAnchor = { x: e.clientX, y: e.clientY }
  await placeCtxMenu(ctxMenuAnchor)
  window.addEventListener('mousedown', closeCtxMenu, { once: true })
}

function computeContextLineRange(e: MouseEvent): { start: number; end: number } | null {
  if (!editorView) return null
  if (!editorView.state.selection.main.empty) return cursorLineRange()
  // 欲しいのは行だけなので y から引く。x を使う `posAtCoords` だと、行番号のガターでの
  // 右クリック（#540）で本文の外の x を受けて行を外す。
  // 文書の末尾より下（短いファイルの空いたところ）は行に当てない。
  const y = e.clientY - editorView.documentTop
  if (y < 0 || y > editorView.contentHeight) return null
  const block = editorView.lineBlockAtHeight(y)
  const line = editorView.state.doc.lineAt(block.from).number
  return { start: line, end: line }
}

function closeCtxMenu() {
  ctxMenu.value = false
  ctxFormatOpen.value = false
  resetCtxMenu()
}

// --- Quick format (#366) ---
/** 右クリックのメニューを整形の一覧に切り替えているか（子メニューは位置合わせが要るので出さない）。 */
const ctxFormatOpen = ref(false)

/**
 * 整形する（段取りの実体は `lib/editorFormat.ts` の `runFormat`）。ここで渡すのは種別だけで、
 * **手動の上書き（StatusBar で選んだ言語）を含む `typeKey`** を使う。パレットの入口は
 * `useOutlineSource` の `langId` を読むが、あれも同じ値なので 3 つの入口で種別は割れない。
 */
function formatInTab(kind: FormatKind | 'auto') {
  closeCtxMenu()
  const view = editorView
  if (!view) return
  void runFormat(view, kind, typeKey)
}

/**
 * 一覧に切り替える。**メニューを測り直す**: 項目の数が変わるので、画面の下端で開いた
 * メニューは切り替えたあとにはみ出しうる（位置は開いた場所のまま）。
 */
async function openFormatMenu() {
  ctxFormatOpen.value = true
  if (ctxMenuAnchor) await placeCtxMenu(ctxMenuAnchor)
}

/** キーボードの整形（ファイルの種別に合わせる）。`presetKeymap` に渡す。 */
const formatByType = () => formatInTab('auto')

const formatChordLabel = computed(() => chordLabel(editorChords.value.format))

function execUndo() {
  closeCtxMenu()
  if (editorView) undo(editorView)
}

function execRedo() {
  closeCtxMenu()
  if (editorView) redo(editorView)
}

function execCut() {
  closeCtxMenu()
  if (!editorView) return
  editorView.focus()
  document.execCommand('cut')
}

function execCopy() {
  closeCtxMenu()
  if (!editorView) return
  editorView.focus()
  document.execCommand('copy')
}

async function execPaste() {
  closeCtxMenu()
  if (!editorView) return
  const text = await navigator.clipboard.readText()
  if (text) editorView.dispatch(editorView.state.replaceSelection(text))
}

/** メニューに出す補助表示。パスは今開いているファイルなので、行の部分だけで足りる。 */
const ctxLineSuffix = computed(() => (ctxLineRange.value ? `:${lineRangeSuffix(ctxLineRange.value)}` : ''))

/**
 * メニューを閉じ、右クリックした位置の参照（#335）を `sink` に渡す。参照を使う 3 つの項目
 * （コピー・参照だけを送る・選択本文つきで送る）の入口で、**閉じる契機と「参照を作れるか」の
 * 判定がここ 1 つに集まる**。綴りそのものは `lib/paths.ts` の `fileLineRef` が持つ。
 *
 * 参照を作れるかは **`tab.path` で見る（`hasFile` ではない）**。あれは `initialContent` の
 * 有無で、無題バッファ（`addBlankEditorTab` が `initialContent: ''` で作る）では空文字が
 * falsy なので真になる。要るのは保存先のパスそのもの。
 */
function withLineRef(sink: (ref: string) => void) {
  const range = ctxLineRange.value
  const path = tab.value?.path
  closeCtxMenu()
  if (!range || !path) return
  sink(fileLineRef(path, projectStore.activeRoot, range))
}

function copyLineRef() {
  withLineRef((ref) => {
    navigator.clipboard.writeText(ref).catch(() => {})
  })
}

function sendLineRefToTerminal() {
  withLineRef((ref) => {
    void injectToAgent(ref)
  })
}

// Send the current selection to a terminal as a `relpath:lines` reference plus
// the selected text, so the user can ask their agent about that exact code.
function sendSelectionToTerminal() {
  withLineRef((ref) => {
    if (!editorView) return
    const sel = editorView.state.selection.main
    if (sel.empty) return
    void injectToAgent(`${ref}\n${editorView.state.doc.sliceString(sel.from, sel.to)}`)
  })
}

/**
 * 右クリックの「{サービス名} で開く」を出すときの名前（#540）。**出すかどうかはプロジェクトの
 * origin だけで決める**（メニューを開くたびに git を走らせない）。ファイルが属するリポジトリの
 * origin（サブモジュールなら別物）は、押してから `shareFileLink` が取る。
 */
const fileLinkLabel = computed(() => fileLinkService(gitStore.remoteUrl))

/** 段取りは `lib/fileLink.ts`。押せるのは blame と同じタブ（実ファイル・書ける・プロジェクトあり）。 */
function shareLink(mode: FileLinkMode, range: { start: number; end: number } | null) {
  const path = tab.value?.path
  // メニューでは押せないので、ここへ来るのはパレットから。黙って終えると何も起きなかったか分からない。
  if (!canBlame.value || !path) {
    statusMessageStore.show({ text: t('fileLink.unavailable'), variant: 'warn' })
    return
  }
  void shareFileLink(mode, { shell: projectStore.shellForIO, path, range, unsaved: isDirty.value })
}

function shareLinkFromMenu(mode: FileLinkMode) {
  const range = ctxLineRange.value
  closeCtxMenu()
  shareLink(mode, range)
}

function openGitHistory() {
  closeCtxMenu()
  if (!tab.value) return
  tabStore.addHistoryTab({ filePath: tab.value.path, root: projectStore.activeRoot })
}

function openGitHistoryForLine() {
  const range = ctxLineRange.value
  closeCtxMenu()
  if (!tab.value || !range) return
  tabStore.addHistoryTab({ filePath: tab.value.path, root: projectStore.activeRoot, lineRange: range })
}

const gitHistoryLineLabel = computed(() => {
  const range = ctxLineRange.value
  if (!range) return t('editor.gitHistoryRange', { range: '' })
  return t('editor.gitHistoryRange', { range: formatLineRange(range) })
})

/** 書けないタブ。git の過去の版と、部分読み込み中のファイル（#362）。**保存の可否もこれで見る**。 */
const isReadOnlyTab = computed(() => (tab.value?.readOnly ?? false) || partial.value !== null)

// ツールバーのマクロのボタン（#180）。ボタンはフォーカスを奪わないが、プレビューを
// 触ったあとなどエディタにフォーカスが無いこともあるので、押したら必ず戻す（記録は
// エディタに届いた打鍵しか拾わない）。
function onMacroToggle() {
  toggleMacroRecording()
  editorView?.focus()
}

function onMacroPlay() {
  if (editorView) playMacro(editorView)
  editorView?.focus()
}

/**
 * このタブだけの折り返し。null は「設定に従う」。
 *
 * **タブ単位にしてあるのは分割表示のため**（#241）。エディタ側が半分の幅になるので、
 * その文書だけ折り返したいことがある。タブのコンポーネントは `v-show` で生き続けるので、
 * 切り替えて戻っても保たれる（`viewMode` と同じ寿命で、セッションには残さない）。
 *
 * 一度触ったタブは、以後この値のまま。設定を変えても追従しないが、ボタンがその場に
 * あるので戻すのは 1 クリックで済む。
 */
const wordWrapOverride = ref<boolean | null>(null)
const wordWrapOn = computed(() => wordWrapOverride.value ?? settingsStore.editorWordWrap)

/** ミニマップも同じ形でタブ単位に上書きできる（#282）。折り返しの隣にボタンを置くので、
 *  片方だけ設定を直に触る作りにすると、並んだ 2 つで効き方が変わる。 */
const minimapOverride = ref<boolean | null>(null)
const minimapOn = computed(() => minimapOverride.value ?? settingsStore.editorMinimap)

/**
 * 行末の blame（#510）も同じ形でタブ単位に上書きできる（入口は右クリックとパレット）。
 * ガターの blame は既定を持たず、タブごとに出し入れするだけ（ファイル全体を見たいときに
 * 一時的に出すもの）。どちらもセッションには残さない。
 */
const inlineBlameOverride = ref<boolean | null>(null)
const inlineBlameOn = computed(() => inlineBlameOverride.value ?? settingsStore.editorInlineBlame)
const blameGutterOn = ref(false)

/**
 * 実ファイルのタブか。diff ガター・診断・ミニマップ・定義ジャンプはこれが真のときだけ入る
 * （`git show` のスナップショットは `initialContent` を持ち、ディスク上の状態と結び付かない）。
 * **ミニマップのボタンもこれで出し分ける**: 拡張が入っていないタブに出すと、押しても何も
 * 起きないボタンが点いたままになる。
 */
const hasFile = computed(() => !!tab.value && !tab.value.initialContent)

/**
 * blame を出せるタブか（#510）。書けないタブは対象外: `git show` のスナップショットは
 * ディスクのファイルと結び付かず、部分読み込み（#362）は行数が blame と合わない。無題の
 * タブはパスが無い。プロジェクトの無いウィンドウ（グローバルモード）は git のルートを持たない。
 */
const canBlame = computed(
  () => hasFile.value && !!tab.value?.path && !isReadOnlyTab.value && !!projectStore.currentProject,
)

/** blame の拡張を入れるか。**どちらの表示も要らなければ入れず、git blame も走らせない。** */
const blameWanted = computed(() => canBlame.value && (inlineBlameOn.value || blameGutterOn.value))

/** どちらの表示も要らなければ `editorBlame` が空を返す。 */
function blameExtension() {
  return editorBlame({
    inline: canBlame.value && inlineBlameOn.value,
    gutter: canBlame.value && blameGutterOn.value,
    open: (hash) => void openBlameCommit(hash),
  })
}

const markdownLinkPaste = useMarkdownLinkPaste()

/** Is this a file to write Markdown into? Gates the toolbar and its shortcuts
 *  together — one without the other is a half-feature. Read-only tabs (a
 *  `git show` snapshot) get neither. */
// **名前が Markdown であることを必ず求める**（`isMarkdown` だけでは決めない）: 入力支援は
// ファイルへ書き込むので、手動の上書きでは有効にしない（理由は `previewKey` の doc）。
// **逆向きには従う**: `.md` を別の種別として読んでいるあいだは外す。ツールバーはプレビューの
// 行に居るので、残すとボタンだけ消えてショートカットと paste ハンドラが働き続ける。
const markdownAssistOn = computed(
  () => isMarkdownPath(tab.value?.path ?? '') && isMarkdown.value && !isReadOnlyTab.value,
)

/** The Markdown assist bindings, or nothing when they do not apply here. */
function markdownAssist() {
  if (!markdownAssistOn.value) return []
  return [
    keymap.of(markdownAssistKeymap(() => runMarkdownToolbarAction({ kind: 'link' }))),
    // 差し替え位置の追跡もここに置く。基本の拡張リストに入れると、Markdown でないタブや
    // 読み取り専用タブ — pending が入りようのないタブ — でも打鍵のたびに update が走る。
    markdownLinkPaste.extension,
    EditorView.domEventHandlers({
      ...markdownImages.handlers,
      // 画像が先。ファイルを伴う貼り付けはあちらの担当で、URL の判定まで行かせない。
      // どちらも「受け持たなければ false」の規約なので、そのまま繋げられる。
      paste: (event, view) =>
        markdownImages.handlers.paste(event, view) || markdownLinkPaste.handlers.paste(event, view),
    }),
  ]
}

/**
 * Run a toolbar button or shortcut against the editor.
 *
 * Link is the one action that has to look outside the document first: a URL
 * sitting on the clipboard is nearly always the target the author meant, and
 * pre-filling it saves the paste.
 */
async function runMarkdownToolbarAction(action: ToolbarAction) {
  if (!editorView) return
  if (action.kind === 'pickImage') {
    await markdownImages.insertFromPicker(editorView)
    return
  }
  const resolved: MarkdownAction = action.kind === 'link' ? { kind: 'link', url: await clipboardUrl() } : action
  runMarkdownAction(editorView, resolved)
}

/** The clipboard's contents when they are a URL, else undefined. */
async function clipboardUrl(): Promise<string | undefined> {
  try {
    const text = (await navigator.clipboard.readText()).trim()
    // 貼り付け側（`useMarkdownLinkPaste`）と同じ述語を通す。許容する文字が食い違うと、
    // ツールバーの「リンク」と貼り付けで通る URL が割れる。
    return isHttpUrl(text) && !/\s/.test(text) ? text : undefined
  } catch {
    // No clipboard permission (or nothing textual on it) — insert an empty target.
    return undefined
  }
}

// Images are a feature of their own — see the composable for where they land.
const markdownImages = useMarkdownImages(
  computed(() => (tab.value?.path ? dirname(tab.value.path) : '')),
  shellForIO,
  computed(() => projectStore.activeRoot),
)

// Snapshot selection state when context menu opens (not reactive — avoids stale computed)
const ctxHasSelection = ref(false)

/**
 * このタブの種別のキー（`fileTypeKey` の答え、または手動の上書き）。無題で上書きも無ければ空。
 *
 * **ハイライト・アウトライン・定義ジャンプ・整形はこの 1 つを読む**（#456）。それぞれが
 * `fileTypeKey(path)` を呼び直すと 1 行目が渡らず、shebang で色の付いたファイルのアウトラインが
 * 空になる。構文木を歩く抽出器（JSON・Raku）は、木を作った言語と同じキーでないと何も拾えない
 * ので、手動の上書きもここに含める。StatusBar の種別の表示（#312）もここから引く。
 *
 * **判定の入力ではなく結果を控える。** ハイライトを決めるのは開いたときと Save As の 2 回だけ
 * なので、種別も同じ機会に決めた値を使わないと 2 つが食い違う。`updateCursorInfo` は打鍵の
 * たびに走るため、そこでライブの 1 行目から引き直すと、拡張子の無いファイルに `#!/bin/bash` を
 * 書き足したときに**種別だけ即座に Shell になり、本文はプレーンのまま**になる。
 *
 * **1 行目のほうを控える形にしない**こと: それだと「ライブの値を渡すな」という警告を
 * コメントで支え続けることになる。結果を持てば、渡せる入力が存在しないので誤用が書けない。
 */
let typeKey = ''

/** 言語と種別を決め直す。**この 2 つは必ず一緒に更新する。** */
function resolveLanguage(path: string | undefined, firstLine: string): ReturnType<typeof languageByKey> {
  typeKey = fileTypeOverride.value ?? (path ? fileTypeKey(path, firstLine) : '')
  return languageByKey(typeKey)
}

/**
 * StatusBar に渡す操作一式。**関数ではなく 1 つの値**にしてあるので、`update` のたびに
 * 同じオブジェクトが渡る。
 *
 * `saveWithEncoding` の包み直しだけは残すこと: `save(enc, auto)` の第 2 引数に
 * 「自動保存として扱う」が入っており、直接渡すと StatusBar の操作が黙って自動保存扱いになる。
 */
const editorActions: EditorActions = {
  changeEncoding: reopenWithEncoding,
  changeLineEnding,
  saveWithEncoding: (enc) => save(enc),
  changeFileType,
}

/**
 * 言語を決め直して反映する。**解決・適用・表示の更新は必ずセット**なので 1 本にまとめる
 * （`changeFileType` と Save As の watcher が呼ぶ。あちらは markdown の張り直しが加わる）。
 */
function applyLanguage(path: string | undefined, extra: StateEffect<unknown>[] = []) {
  const lang = resolveLanguage(path, firstLineOf(editorView?.state.doc.line(1).text ?? ''))
  editorView?.dispatch({ effects: [languageCompartment.reconfigure(lang ?? []), ...extra] })
  updateCursorInfo()
  // アウトラインは登録時の path と種別を焼き込む。このタブは既に active なので、ここで渡し直さないと
  // 誰も新しい値を渡さない。
  if (tabStore.isTabFocused(props.tabId)) registerOutlineSource()
}

/**
 * 手動で選んだ / 自動に戻した（#312 の続き）。**言語だけ差し替えて再読込はしない**:
 * 文字コードの変更（`reopenWithEncoding`）と違い、ディスクの中身の解釈は変わらない。
 *
 * **本文から描くプレビューは選んだ種別に従う**（#460。`previewKey` を `fileTypeOverride` から
 * 導いているので、ここで何もしなくても切り替わる）。プレビューが無い種別を選んだら、
 * `hasPreview` の watcher が編集表示へ戻す。**Markdown の入力支援は、上書きでは有効にしない**
 * （ファイルへの書き込みを伴う。線引きは `previewKey` の doc とマニュアル）。
 */
function changeFileType(key: string | null) {
  if (fileTypeOverride.value === key) return
  fileTypeOverride.value = key
  // 入力支援も張り直す（`.md` を別の種別として読むあいだは外れる。`markdownAssistOn`）。
  applyLanguage(tab.value?.path, [markdownCompartment.reconfigure(markdownAssist())])
}

function createEditorView(container: HTMLElement, content: string) {
  const isReadOnly = isReadOnlyTab.value
  const lang = resolveLanguage(tab.value?.path, firstLineOf(content))
  const extensions = [
    themeCompartment.of(getEditorTheme(settingsStore.effectiveEditorThemeName).extension),
    backdropCompartment.of(backdropTheme()),
    lineNumbers(),
    highlightActiveLine(),
    history(),
    editorSearch(),
    highlightSelectionMatches(),
    conflictCompartment.of(conflictHighlight()),
    loadMoreCompartment.of(loadMoreExtension()),
    EditorView.domEventHandlers({ copy: (_event, view) => warnPartialCopy(view) }),
    markdownCompartment.of(markdownAssist()),
    tabSizeCompartment.of(EditorState.tabSize.of(settingsStore.editorTabSize)),
    indentUnitCompartment.of(indentUnit.of(' '.repeat(settingsStore.editorTabSize))),
    wordWrapCompartment.of(wordWrapOn.value ? EditorView.lineWrapping : []),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        const wasDirty = isDirty.value
        updateDirtyState()
        // 編集を戻して保存時の内容に戻ったら blame を取り直す（触った行に付いた「未コミット」は、
        // 内容が戻っても印のまま残る）。保存は文書を変えないので、ここには来ない。
        if (wasDirty && !isDirty.value) void refreshBlame()
        bumpDocVersion()
        outlineSource.bumpVersion(props.tabId)
        scheduleAutoSave()
      }
      // **タブ切替でも発火する**（`v-show` の `display: none` はフォーカスを外す）ので、
      // `activeTabId` を別に見る必要はない。
      if (update.focusChanged && !update.view.hasFocus && settingsStore.autoSave === 'onFocusChange') {
        maybeAutoSave()
      }
      if (update.selectionSet || update.docChanged) {
        updateCursorInfo()
        outlineSource.updateCaret(props.tabId, update.state.selection.main.head)
      }
    }),
    fontCompartment.of(fontTheme()),
    EditorView.theme({
      '&': { height: '100%' },
      '.cm-searchMatch': {
        backgroundColor: 'rgba(255, 213, 0, 0.25)',
      },
      '.cm-searchMatch-selected': {
        backgroundColor: 'rgba(255, 213, 0, 0.5)',
      },
    }),
  ]

  // Git diff gutter + diagnostics squiggles + minimap (only for real files)
  if (hasFile.value) {
    // blame のガターは diff のガターより前（行番号の隣）に置く。diff の帯は本文に接していたい。
    extensions.push(blameCompartment.of(blameExtension()))
    extensions.push(gitDiffGutter())
    extensions.push(diagnosticsExtension())
    extensions.push(minimapCompartment.of(minimapOn.value ? minimap() : []))
  }

  // `パス:行` のタグジャンプ（#376）。検索結果を書き出した無題のタブで使うので、
  // 定義ジャンプと違ってファイルを持たないタブにも入れる。相対パスはプロジェクト
  // （worktree）のルートから解決する（書き出しもターミナルのリンクも同じ基準）。
  extensions.push(editorPathJump((target) => void openProjectPath(target.path, target.line).catch(() => {})))

  // Go-to-definition (only for real files; previews / readonly snapshots skipped)
  if (hasFile.value) {
    extensions.push(
      jumpToDefinitionExtension({
        getContext: () => {
          const t = tab.value
          const project = projectStore.currentProject
          if (!t?.path || !project) return null
          return {
            filePath: t.path,
            projectRoot: projectStore.activeRoot,
            shell: project.shell,
            langId: typeKey,
          }
        },
        onJump: (target) => {
          void openPathInTab({ path: target.path, line: target.line })
        },
        onStatus: (status) => {
          if (status.kind === 'searching') {
            statusMessageStore.show({ text: t('jumpTo.searching'), variant: 'loading' })
          } else if (status.kind === 'opened') {
            statusMessageStore.show({
              text: t('jumpTo.opened', { name: basename(status.target.path) }),
              variant: 'success',
              durationMs: 2500,
            })
          } else {
            statusMessageStore.show({ text: t('jumpTo.notFound'), variant: 'warn', durationMs: 2500 })
          }
        },
      }),
    )
  }

  if (!isReadOnly) {
    extensions.push(
      // プリセットで変わるキー（#261）。**`defaultKeymap` より前に置くこと**: IDEA 互換の
      // タブ移動 `Alt+←→` を CodeMirror の既定（`cursorSyntaxLeft/Right`）から奪い返す
      // 空のコマンドが入っている。
      presetKeymapCompartment.of(presetKeymap(formatByType)),
      // キーボードマクロ（#180）。読み取り専用のタブには入れない（再生しても書けない）。
      editorMacro(),
      keymap.of([
        ...searchKeymap,
        // CodeMirror's own redo is `Mod-y` plus a Linux-only `Ctrl-Shift-z`, so
        // on Windows the Ctrl+Shift+Z every shortcut list here advertises did
        // nothing. Both work now.
        { key: 'Mod-Shift-z', run: redo, preventDefault: true },
        ...historyKeymap,
        ...defaultKeymap,
        indentWithTab,
        {
          key: 'Mod-s',
          run: () => {
            save()
            return true
          },
        },
      ]),
    )
  } else {
    extensions.push(EditorState.readOnly.of(true))
    // No `presetKeymap` here on purpose: search is useful in a read-only view,
    // replace has nothing to write to.
    extensions.push(keymap.of([...searchKeymap, ...historyKeymap, ...defaultKeymap]))
  }
  extensions.push(languageCompartment.of(lang ?? []))

  return new EditorView({
    state: EditorState.create({ doc: content, extensions }),
    parent: container,
  })
}

// Monotonic token so overlapping loads (mount / auto-reload / manual reload)
// don't each append an EditorView into the same container — only the latest wins.
let loadSeq = 0

async function reopenWithEncoding(encoding?: string) {
  // 大きなファイルビューア（#630）では、読み直しはビューアが受け持つ（`largeViewer` の doc）。
  // 外部変更の自動の読み直し（見えていないタブは見せたとき）・CLI・「再読み込み」が全部ここを
  // 通る。ビューアの `refresh` は編集を捨てるので、未保存なら呼ぶ前に確かめる（外部変更は
  // `isDirty` で警告のバーに回り、「再読み込み」は `reloadFromDisk` が確かめる）。
  if (largeViewer.value) {
    await largeViewerRef.value?.refresh()
    return
  }
  if (!editorRef.value || !tab.value) return
  const seq = ++loadSeq
  loading.value = true
  try {
    editorView?.destroy()
    editorView = null
    const content = await loadContent(encoding)
    if (seq !== loadSeq || !editorRef.value) return
    loading.value = false
    error.value = null
    isDirectory.value = false
    tooLargeSize.value = null
    editorView = createEditorView(editorRef.value, content)
    if (viewMode.value === 'split') {
      editorView.scrollDOM.addEventListener('scroll', onEditorScroll)
    }
    isDirty.value = false
    updateTitle()
    updateCursorInfo()
    refreshDiffGutter()
    void refreshBlame()
    refreshDiagnosticsLayer()
    // previewHtml reads the (non-reactive) editorView — force a recompute so
    // the preview pane reflects the reloaded document.
    bumpDocVersion()
    if (tabStore.isTabFocused(props.tabId)) {
      registerOutlineSource()
    }
  } catch (e) {
    if (seq !== loadSeq) return
    loading.value = false
    // 部分読み込みに失敗した（UTF-16 など）なら、次の再読み込みは丸ごと開く経路からやり直す。
    partial.value = null
    await reportLoadError(e, seq)
  }
}

function changeLineEnding(le: 'LF' | 'CRLF') {
  currentLineEnding.value = le
  // Mark as dirty since the save output will differ
  if (!isDirty.value) {
    isDirty.value = true
    updateTitle()
  }
  updateCursorInfo()
}

function jumpToLine(lineNum?: number) {
  if (!lineNum || !editorView) return
  const docLines = editorView.state.doc.lines
  const line = editorView.state.doc.line(Math.min(lineNum, docLines))
  editorView.dispatch({
    selection: { anchor: line.from },
    effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
  })
  if (tab.value) tab.value.initialLine = undefined
}

function onGlobalKeyDown(e: KeyboardEvent) {
  // **隠れているタブは何もしない（#462）。** このリスナーは開いているエディタのタブ全部
  // （保持中のプロジェクトのぶんも含む）が `document` に張るので、打鍵 1 回でタブの枚数ぶん
  // 走る。下の 2 つはどちらも見えているタブでしか起きない。
  if (!tabStore.isTabVisible(props.tabId)) return
  if (e.key === 'Escape' && jsonStringPopup.value) {
    closeJsonStringPopup()
  }
  // プレビューの検索（#360）。**エディタにフォーカスがあるあいだは CodeMirror の検索に譲る**
  // （分割表示でどちらを探すかは、最後に触ったほうで決める）。プレビューだけの表示では
  // エディタが隠れているので、CodeMirror にキーが届くことは無い。
  // 子 webview のプレビュー（#399）は DOM の外なので、Pike の検索は届かない。
  if (
    matchChord(e, 'Mod+F') &&
    showPreview.value &&
    !ownPanePreview.value &&
    !largeViewer.value &&
    tabStore.isTabFocused(props.tabId)
  ) {
    if (showEditor.value && editorRef.value?.contains(document.activeElement)) return
    e.preventDefault()
    openPreviewFind()
  }
}

/**
 * CSV プレビューにフォーカスがあるときのキー（列・行の選択）。プレビューは `tabindex="-1"` で
 * クリックするとフォーカスを持つので、ペインの `@keydown` で受ければ「どこに向いたキーか」を
 * 推測しなくてよい。**`Ctrl+A` の既定（ペインの中の文字をすべて選ぶ）は `useKeyboardShortcuts`
 * が持つ**。ここで `preventDefault` すると、あちらは表の選択を優先して何もしない。
 */
function onPreviewKeydown(e: KeyboardEvent) {
  if (!isCsv.value) return
  // セルの編集（#672）は本文を書き換えるので、表にフォーカスがあっても保存と undo / redo を本文へ回す
  // （CodeMirror のキーマップは本文にフォーカスがあるときしか効かない）。セルの入力欄は `body` に
  // 置いてあり、ここへは届かない。
  if (editorView && !isReadOnlyTab.value) {
    const run = matchChord(e, 'Mod+S')
      ? () => void save()
      : matchChord(e, 'Mod+Z')
        ? () => undo(editorView as EditorView)
        : matchChord(e, 'Mod+Shift+Z') || matchChord(e, 'Mod+Y')
          ? () => redo(editorView as EditorView)
          : null
    if (run) {
      e.preventDefault()
      run()
      return
    }
  }
  csvTable.handleKeydown(e, copyCsvSelection)
}

/** 列・行の選択をコピーしてステータスバーに出す。 */
function copyCsvSelection(text: string) {
  copyToClipboard(text, t('csv.copied'))
}

/** クリップボードへ書き、結果をステータスバーに出す（CSV のコピーの 2 つの経路が共有する）。 */
function copyToClipboard(text: string, message: string) {
  navigator.clipboard.writeText(text).then(
    () => statusMessageStore.show({ text: message, variant: 'success' }),
    (err) => statusMessageStore.show({ text: String(err), variant: 'error' }),
  )
}

// --- CSV プレビューの右クリックメニュー ---
//
// WebView の既定のメニュー（戻る・再読み込み・検証…）は Pike では意味を持たないので、表の上では
// 選択とコピーのメニューに差し替える。行・列の項目は右クリックした場所のものを選ぶ。
const csvMenu = ref<CsvCellRef | null>(null)
// 手前に浮くものは数える（#396。ブラウザのタブの子 webview を隠すため）。分割していれば
// 反対のペインにブラウザのタブが出ているので、エディタの中のメニューでも被りうる。
useOverlay(() => ctxMenu.value || csvMenu.value !== null || jsonStringPopup.value !== null)
const {
  style: csvMenuStyle,
  placeAt: placeCsvMenu,
  reset: resetCsvMenu,
} = useAnchoredPopup(useTemplateRef<HTMLElement>('csvMenuEl'))

async function onPreviewContextMenu(e: MouseEvent) {
  if (!isCsv.value) return
  e.preventDefault()
  resetCsvMenu()
  csvMenu.value = csvSelection.locate(e.target as Element)
  await placeCsvMenu({ x: e.clientX, y: e.clientY })
  window.addEventListener('mousedown', closeCsvMenu, { once: true })
}

function closeCsvMenu() {
  csvMenu.value = null
  resetCsvMenu()
}

/** メニューの項目を実行して閉じる。 */
function runCsvMenu(action: (m: CsvCellRef) => void) {
  const m = csvMenu.value
  closeCsvMenu()
  if (m) action(m)
}

/**
 * メニューの「コピー」。列・行を選んでいればそれ、無ければセルの中で選んだ文字、それも無ければ
 * 右クリックしたセルの中身。
 */
function copyFromCsvMenu(m: CsvCellRef) {
  const selected = csvSelection.selectedText()
  if (selected !== null) return copyCsvSelection(selected)
  const text = window.getSelection()?.toString() || m.text
  if (text) copyToClipboard(text, t('common.copied'))
}

/**
 * 隠れているあいだに溜めた反映（#462）。**見えていないタブは、設定や診断が変わってもその場では
 * 反映しない。** どれも開いているタブ全部（保持中のプロジェクトのぶんも含む）に届くので、
 * その場で反映すると、設定を 1 つ変えるたびにタブの枚数ぶんの CodeMirror が張り直す。
 *
 * キーごとに最後の 1 つだけ残し、見せたとき（`isTabVisible` の watcher）に流す。**関数は流す
 * 時点の値を読むこと**（溜めた時点の値を閉じ込めると、隠れているあいだに 2 回変わった設定の
 * 古いほうを当てる）。
 *
 * **最初の読み込みは遅らせていない**（初めて見せるまで読まない案は #462 で見送った）。復元時の
 * 一斉読み込みは減るが、復元後に各タブへ初めて切り替えたときにファイル読みと `git diff` を
 * 待つことになり、#462 の主訴だった切替の速さを悪くする。
 */
const whenShown = new Map<string, Deferred>()

/**
 * 溜めた反映 1 つ。種類が 3 つあるのは、見せたときの流し方が違うため（`flushWhenShown`）。
 * - `effects` … CodeMirror の張り直し。**まとめて 1 回の dispatch で流す**（タブを切り替えた
 *   その場で流すので、設定ごとに別々のトランザクションにすると切替を待たせる）。読み直すなら
 *   要らない（作り直すビューが、いまの設定で組まれる）
 * - `view` … ビューに対する、張り直し以外の反映（診断・言語）。これも読み直すなら要らない
 * - `preview` … プレビューの DOM に対する反映（画像）。**読み直しでは戻らない**
 *   （本文が同じなら `previewHtml` が変わらず、描き直しの watcher が動かない）ので、
 *   読み直したあとに流す
 */
type Deferred =
  | { kind: 'effects'; effects: () => StateEffect<unknown> | StateEffect<unknown>[] }
  | { kind: 'view' | 'preview'; apply: () => void }

/** 見えていればその場で、隠れていれば見せたときに反映する。 */
function applyWhenVisible(key: string, kind: 'view' | 'preview', apply: () => void) {
  if (tabStore.isTabVisible(props.tabId)) apply()
  else whenShown.set(key, { kind, apply })
}

/** `applyWhenVisible` の、CodeMirror の張り直し版。ビューがまだ無ければ何もしない。 */
function reconfigureWhenVisible(key: string, effects: () => StateEffect<unknown> | StateEffect<unknown>[]) {
  if (tabStore.isTabVisible(props.tabId)) editorView?.dispatch({ effects: effects() })
  else whenShown.set(key, { kind: 'effects', effects })
}

/**
 * 溜めた反映を流す（見せたとき）。`reloading` は、このあと外部変更の読み直しが走るか。
 *
 * **1 つが投げても残りを流す。** 溜めた表は先に空にするので、途中で抜けると残りは二度と
 * 流れず、設定がもう一度変わるまでそのタブだけ古いまま残る。
 */
function flushWhenShown(reloading: boolean): Array<() => void> {
  const pending = [...whenShown.values()]
  whenShown.clear()
  const guarded = (apply: () => void) => {
    try {
      apply()
    } catch (e) {
      console.error('[editor] deferred update failed', e)
    }
  }
  const preview = pending.flatMap((d) => (d.kind === 'preview' ? [() => guarded(d.apply)] : []))
  if (reloading) return preview
  const effects: StateEffect<unknown>[] = []
  for (const d of pending) {
    if (d.kind === 'effects') guarded(() => effects.push(...[d.effects()].flat()))
  }
  if (effects.length > 0) guarded(() => editorView?.dispatch({ effects }))
  for (const d of pending) if (d.kind === 'view') guarded(d.apply)
  for (const apply of preview) apply()
  return []
}

onMounted(async () => {
  document.addEventListener('keydown', onGlobalKeyDown)
  if (!editorRef.value || !tab.value) return

  const seq = ++loadSeq
  try {
    const content = await loadContent()
    if (!editorRef.value) return
    loading.value = false
    if (seq === loadSeq) {
      editorView = createEditorView(editorRef.value, content)
    }
    // Open in the requested view mode (e.g. 'preview' from a Markdown link). Set
    // it after the editor exists so the preview computes its content right away.
    // One-shot: consume it so it isn't persisted / re-forced on session restore.
    if (tab.value?.initialViewMode) {
      if (hasPreview.value) viewMode.value = tab.value.initialViewMode
      tab.value.initialViewMode = undefined
    }
    jumpToLine(tab.value?.initialLine)
    updateCursorInfo()
    refreshDiffGutter()
    // 復元した隠れているタブでは、見せるまで blame を取らない（起動時にタブの数だけ
    // `git blame` が並ぶ。diff ガターより重い）。
    applyWhenVisible('blameLoad', 'view', () => void refreshBlame())
    refreshDiagnosticsLayer()

    if (tabStore.isTabFocused(props.tabId)) {
      registerOutlineSource()
    }
  } catch (e) {
    loading.value = false
    await reportLoadError(e, seq)
  }
})

/** Keep the split-mode sync from mirroring scrolls for the rest of this frame.
 *  アウトラインからのジャンプ専用。**同期が相手へ書いた結果の scroll はこれでは止まらない**
 *  （届くのは次のフレーム。そちらは `scrollFollow` が受け持つ、#465）。 */
function suppressSyncFrame() {
  syncingScroll = true
  requestAnimationFrame(() => {
    syncingScroll = false
  })
}

// Scroll sync
function onEditorScroll() {
  if (syncingScroll || viewMode.value !== 'split' || !previewRef.value || !editorView) return
  scrollFollow.mirror('editor', editorView.scrollDOM, previewRef.value)
}

function onPreviewScroll() {
  // Toggle the floating "back to top" button (works in preview-only mode too,
  // before the split-only scroll-sync early-return below).
  if (previewRef.value) previewScrolled.value = previewRef.value.scrollTop > BACK_TO_TOP_THRESHOLD
  if (syncingScroll || viewMode.value !== 'split' || !previewRef.value || !editorView) return
  scrollFollow.mirror('preview', previewRef.value, editorView.scrollDOM)
}

/** Scroll behaviour for in-preview navigation (anchors, back-to-top). */
function previewScrollBehavior(): ScrollBehavior {
  return settingsStore.previewSmoothScroll ? 'smooth' : 'auto'
}

/** Scroll the preview to a heading/anchor id. Returns whether it was found. */
function scrollPreviewToAnchor(id: string): boolean {
  const el = previewRef.value?.querySelector(`#${CSS.escape(id)}`)
  if (!el) return false
  el.scrollIntoView({ behavior: previewScrollBehavior(), block: 'start' })
  return true
}

function scrollPreviewToTop() {
  previewRef.value?.scrollTo({ top: 0, behavior: previewScrollBehavior() })
}

async function onPreviewClick(e: MouseEvent) {
  if (isCsv.value && csvTable.handleClick(e)) return

  // Approve a host for external images (#239).
  const chip = imageChipAt(e)
  if (chip) {
    e.preventDefault()
    await approveImageChip(chip, resolveMarkdownImages)
    return
  }

  const strEl = (e.target as HTMLElement).closest('.json-string-expandable')
  if (strEl) {
    try {
      const raw = strEl.textContent ?? ''
      const decoded = JSON.parse(raw)
      const rect = strEl.getBoundingClientRect()
      openJsonStringPopup(String(decoded), rect.left, rect.bottom + 4)
    } catch {
      /* skip malformed */
    }
    return
  }

  const target = (e.target as HTMLElement).closest('a')
  if (!target) return
  // `#123`（#482。`lib/issueRefs.ts` が付ける印で、`href` を持たない）は issue タブで開く。
  const issue = target.dataset.issue
  if (issue) {
    e.preventDefault()
    tabStore.addIssueTab(Number(issue))
    return
  }
  const href = target.getAttribute('href')
  if (!href) return
  e.preventDefault()

  if (isExternalLink(href)) {
    await openUrlWithConfirm(href)
    return
  }

  // In-page anchor → scroll the preview to the matching heading id.
  if (href.startsWith('#')) {
    // Tolerate malformed `%` sequences (decodeURIComponent would throw).
    let id = href.slice(1)
    try {
      id = decodeURIComponent(id)
    } catch {
      /* use the raw value */
    }
    if (id) scrollPreviewToAnchor(id)
    return
  }

  // Local file link → resolve and open in editor
  const base = previewPathBase()
  const resolved = base && resolvePreviewPath(href, base)
  if (resolved) {
    // Markdown → Markdown: keep the reader in the same preview/split mode.
    tabStore.addEditorTab({
      path: resolved,
      initialViewMode: isMarkdownPath(resolved) && viewMode.value !== 'edit' ? viewMode.value : undefined,
    })
  }
}

// Jump to line when initialLine changes on an existing tab
watch(
  () => tab.value?.initialLine,
  (lineNum) => {
    if (lineNum) jumpToLine(lineNum)
  },
)

// Outline click also scrolls a visible preview (#177). The panel already
// scrolled the editor via the shared EditorView; anchor the preview to the
// heading slug for Markdown, otherwise fall back to a source-line ratio.
watch(
  () => outlineSource.jumpRequest.value,
  (req) => {
    if (!req || req.tabId !== props.tabId || !showPreview.value) return
    scrollPreviewToJump(req)
  },
)

function scrollPreviewToJump(req: OutlineJump) {
  const preview = previewRef.value
  if (!preview || !editorView) return
  // Hold the split-mode sync guard across this frame so the editor's own
  // scrollIntoView (dispatched by the panel) doesn't overwrite our position.
  suppressSyncFrame()
  // Markdown headings anchor precisely; otherwise scroll by source-line ratio.
  if (isMarkdown.value && req.slug && scrollPreviewToAnchor(req.slug)) return
  const ratio = (req.line - 1) / Math.max(1, editorView.state.doc.lines - 1)
  preview.scrollTo({ top: ratio * (preview.scrollHeight - preview.clientHeight), behavior: previewScrollBehavior() })
}

// Reload file content when requested (e.g. from CLI)
watch(
  () => tab.value?.reloadRequested,
  (val) => {
    if (val) reopenWithEncoding(currentEncoding.value)
  },
)

// External file change detection
const externalChangeNotice = ref<'modified' | 'deleted' | null>(null)
let pendingReload: ReturnType<typeof setTimeout> | null = null
/**
 * 見えていないあいだに外部変更が届いた（#433）。**読み直すのは見えたとき**（diff タブの
 * `staleFromDisk` と同じ形）。読み直しは 1 枚につきディスク読みと `git diff` を伴い、WSL では
 * `wsl.exe` が 3 本立つ。監視を張り直したときは開いているタブ全部に知らせが来るので、
 * 見ていないタブまでその場で読むと、枚数ぶんが一度に走る。
 */
let reloadWhenShown = false
/** 見えていないあいだに `check` が届いた（#789）。比べるのは見えたとき（`reloadWhenShown` と同じ理由）。 */
let checkWhenShown = false
/**
 * `checkAgainstDisk` が最後に知らせたディスクの状態（中身、上限を超えていればバイト数、無ければ
 * null）と、そのときの `savedContent`。取りこぼしは続けて届くので、覚えておかないと「無視」を
 * 押した警告バーが同じ中身で出直す。ディスクが手元と一致したか、普段の知らせが届いたら忘れる。
 */
let reportedDisk: { state: string | number | null; saved: string } | null = null

/**
 * 変わったかもしれない（`externalChange` の `check`、#789）ので、ディスクの中身と比べる。
 * 変わっていたときだけ、普段の外部変更と同じ扱い（`applyExternalChange`）に回す。
 */
async function checkAgainstDisk() {
  const current = tab.value
  if (!current?.path || current.initialContent !== undefined || saving.value) return
  // 中身を出せていないタブ（読み込みの失敗・ディレクトリ・開き方を選ぶ画面）には比べる相手が無い。
  // **比べないこと**: 下の読み込みは文字コードを指定するのでバイナリの判定が働かず、エラーを
  // 出しているバイナリが、文字化けした編集できる本文に置き換わる。
  if (!largeViewer.value && !editorView) return
  const saved = savedContent
  const seq = loadSeq
  // 読めなかったとき（ほかのプロセスが掴んでいる等）は、変わったか分からないので触らない。
  const disk = await fsReadFile(shellForIO.value, current.path, currentEncoding.value, {
    allowMissing: true,
    maxBytes: maxFileBytes(),
  }).catch(() => null)
  // 待つあいだに保存か読み直しが走ったら、比べる相手が替わっている。
  if (!disk || !tab.value || saving.value || saved !== savedContent || seq !== loadSeq) return

  /** 同じ状態をもう知らせてあれば何もしない。 */
  const report = (change: 'modified' | 'deleted', state: string | number | null) => {
    if (reportedDisk && reportedDisk.state === state && reportedDisk.saved === saved) return
    reportedDisk = { state, saved }
    applyExternalChange(change)
  }

  if (disk.isNew) {
    if (!tab.value.isNewFile) report('deleted', null)
    return
  }
  if (largeViewer.value) {
    // 未編集なら、変わったかはビューアの読み直しが見極める（変わっていなければ何もしない）。
    // 編集中は大きさだけを見る: 同じ大きさの書き換えは保存のほうが断るが、末尾への追記は
    // 保存できて追記されたぶんが消える（Rust の `source_unchanged`）。
    if (!isDirty.value) applyExternalChange('modified')
    else if (disk.tooLarge !== largeViewerRef.value?.fileSize()) report('modified', disk.tooLarge ?? 0)
    return
  }
  if (disk.tooLarge !== undefined) {
    // 部分読み込みは元から上限を超えている。丸ごと開いたものだけが「変わった」と言える。
    if (!partial.value) report('modified', disk.tooLarge)
    return
  }
  // UTF-8 の BOM は、文字コードを指定した読み込みでは落ち、最初の読み込みでは残る（`decode_bytes`）。
  const content = normalizeLineEndings(disk.content).replace(/^\uFEFF/, '')
  if (content !== saved.replace(/^\uFEFF/, '')) {
    // 未編集のタブは読み直すだけなので、前に知らせた中身と同じでも省かない。
    if (!isDirty.value && !partial.value) reportedDisk = null
    report('modified', content)
    return
  }
  // ディスクは手元と同じ。前に出した「変わった」「消えた」はもう当てはまらない。
  reportedDisk = null
  externalChangeNotice.value = null
  // 改行コードだけが変わった。読み直さないと、次の保存が元の改行コードに戻す。編集中のタブでは
  // 見ない（改行コードは利用者も切り替えられ、どちらが変えたのか見分けられない）。
  const lineEnding = disk.content.includes('\r\n') ? 'CRLF' : 'LF'
  if (!isDirty.value && content.includes('\n') && lineEnding !== currentLineEnding.value) {
    applyExternalChange('modified')
  }
}

function applyExternalChange(change: 'modified' | 'deleted') {
  if (change === 'deleted') {
    externalChangeNotice.value = 'deleted'
    // 遅らせた読み直しは捨てる。無いファイルを読み直すと空の新規ファイルになり、本文が消える。
    reloadWhenShown = false
    return
  }
  // modified — debounce to coalesce burst events
  //
  // **部分読み込み中は自動で読み直さない**（#362）。読み直しは先頭の 1 回ぶんに戻るので、
  // 書き足され続けるログでは「続きを読む」で進めた位置が変更のたびに失われる。
  if (!isDirty.value && !partial.value) {
    // A modify after a (transient) delete means the file is back — drop the notice.
    externalChangeNotice.value = null
    if (!tabStore.isTabVisible(props.tabId)) {
      reloadWhenShown = true
      return
    }
    if (pendingReload) clearTimeout(pendingReload)
    pendingReload = setTimeout(() => {
      pendingReload = null
      reopenWithEncoding(currentEncoding.value)
    }, 300)
  } else {
    externalChangeNotice.value = 'modified'
  }
}

watch(
  () => tab.value?.externalChange,
  (change) => {
    if (!change || !tab.value) return
    tab.value.externalChange = undefined

    if (change === 'check') {
      // 未保存の変更があるタブは、見えていなくてもすぐ比べる（見せた直後の保存で上書きしないように）。
      if (isDirty.value || tabStore.isTabVisible(props.tabId)) void checkAgainstDisk()
      else checkWhenShown = true
      return
    }
    reportedDisk = null
    applyExternalChange(change)
  },
)

/**
 * ディスクから読み直す。未保存の変更があれば先に確認する。
 *
 * **外部変更の警告バーもここを通す**（#385）。以前はバー専用に、確認しない同じ処理が
 * 別にあった。バーは編集中のタブにしか出ず、すぐ隣に「上書き」と「無視」が並ぶので、
 * 押し間違えるとその場で編集が消えていた。ヘッダのボタンは元から確認していたので、
 * 同じ操作で挙動が割れてもいた。
 */
async function reloadFromDisk() {
  if (isDirty.value && !(await confirmDialog(t('editor.reloadDiscardConfirm')))) return
  externalChangeNotice.value = null
  reopenWithEncoding(currentEncoding.value)
}

function overwriteExternal() {
  externalChangeNotice.value = null
  save()
}

function dismissExternal() {
  externalChangeNotice.value = null
}

watch(
  () => viewMode.value,
  (mode) => {
    if (mode === 'split' && editorView) {
      editorView.scrollDOM.addEventListener('scroll', onEditorScroll)
    } else if (editorView) {
      editorView.scrollDOM.removeEventListener('scroll', onEditorScroll)
    }
  },
)

/**
 * 描かれるようになったら測り直す（#308）。**分割すると見えているタブは 2 枚になる**ので、
 * 打鍵の行き先ではないほうも測る必要がある（隠れているあいだ CodeMirror は寸法を知らない）。
 */
watch(
  () => tabStore.isTabVisible(props.tabId),
  (visible) => {
    if (!visible) {
      // **隠れたら、このタブが出していたものを畳む（#462）。** 3 つはどれも `body` へ
      // `Teleport` した `position: fixed` なので、タブが隠れても画面に残る（`v-show` は
      // 包みの `.tab-host` にしか効かない）。`useOverlay` に数えられているので、残ると
      // ブラウザのタブの子 webview が隠れたままにもなる。
      closeJsonStringPopup()
      closeCtxMenu()
      closeCsvMenu()
      return
    }
    editorView?.requestMeasure()
    // 隠れているあいだに溜めた反映（設定・診断など）をここで流す（`whenShown` の doc）。
    // 読み直すなら、読み直しでは戻らないぶん（プレビューの DOM）だけが返ってくる。
    const afterReload = flushWhenShown(reloadWhenShown)
    // 見えていないあいだに届いた外部変更を、ここで 1 回だけ読み直す（`reloadWhenShown` の doc）。
    // 隠れているタブは編集できないので、遅らせたあいだに未保存になっていることは無い。
    if (reloadWhenShown) {
      reloadWhenShown = false
      void reopenWithEncoding(currentEncoding.value).then(() => {
        for (const apply of afterReload) apply()
      })
    } else if (checkWhenShown) {
      void checkAgainstDisk()
    }
    checkWhenShown = false
  },
)

watch(
  () => tabStore.isTabFocused(props.tabId),
  (focused) => {
    if (focused && (editorView || largeViewer.value)) {
      // 操作（`EditorActions`）は表示と一緒に `update` が運ぶので、別に登録しない。ビューアの
      // ときは `updateCursorInfo` がビューアの表示へ振り分ける。
      updateCursorInfo()
      if (editorView) registerOutlineSource()
    } else if (!focused) {
      // 降りるのは自分がアクティブでなくなったときだけ。**ただしこの条件には頼らない**:
      // watcher の走る順はマウント順なので、来たタブが update した後にここへ来ることがある。
      // 実際に消さない保証は `clear(tabId)` の所有権チェック側にある（そちらの doc が正本）。
      editorInfo.clear(props.tabId)
      outlineSource.clear(props.tabId)
    }
  },
)

// The conflict buttons' labels are baked into DOM when it is built, so switching
// the UI language has to rebuild that extension (#223).
//
// **ここから下の設定への反応は、どれも `reconfigureWhenVisible` を通す**（#462）。設定は開いている
// タブ全部に届くので、隠れているタブはその場で張り直さず、見せたときに 1 回だけ張り直す。
// 渡す関数は**流す時点の値**から effect を組むこと（`whenShown` の doc）。
watch(locale, () => {
  reconfigureWhenVisible('conflict', () => conflictCompartment.reconfigure(conflictHighlight()))
})

// Live-apply editor settings changes
watch(
  () => settingsStore.effectiveEditorThemeName,
  () =>
    reconfigureWhenVisible('theme', () =>
      themeCompartment.reconfigure(getEditorTheme(settingsStore.effectiveEditorThemeName).extension),
    ),
)

// Window transparency (issue #162): re-apply the transparent-background override
// when the backdrop mode toggles.
watch(
  () => settingsStore.windowBackdrop,
  () => reconfigureWhenVisible('backdrop', () => backdropCompartment.reconfigure(backdropTheme())),
)

// blame の表示の出し入れ（#510）。張り直したあと、まだ取っていなければ取る（拡張を外していた
// あいだは blame を持たない）。`blameField` はモジュールに 1 つなので、行末とガターを
// 入れ替えるだけなら取得済みのものが残る。隠れているタブは見せたときに 1 回だけ。
watch([inlineBlameOn, blameGutterOn, canBlame], () =>
  applyWhenVisible('blame', 'view', () => {
    if (!editorView) return
    editorView.dispatch({ effects: blameCompartment.reconfigure(blameExtension()) })
    if (blameWanted.value && !hasBlame(editorView.state)) void refreshBlame()
  }),
)

// コミットで HEAD が動いたら取り直す（未コミットだった行がコミット済みになる）。checkout で
// ブランチを替えたときも同じ。未保存の変更があれば `refreshBlame` が見送り、次の保存で取る。
//
// **見た HEAD はルートと組で覚える**: プロジェクトや worktree を切り替えると、git の status は
// 別のリポジトリのものに替わり、HEAD が動いたように見える。status が届くのはルートが
// 替わったあとなので、2 つを 1 つの watcher で前後比較すると、届いた回を取り違える。
let headSeen: { root: string; head: string } | null = null
watch(
  () => gitStore.status?.head,
  (head) => {
    // 保持している別のプロジェクトのタブ（#264）は、今の git の status とは別のリポジトリ。
    if (!head) return
    const owner = tabStore.tabs.find((t) => t.id === props.tabId)?.projectId
    if (owner !== projectStore.currentProject?.id) return
    const root = projectStore.activeRoot
    const moved = headSeen?.root === root && headSeen.head !== head
    headSeen = { root, head }
    if (moved && blameWanted.value) applyWhenVisible('blameHead', 'view', () => void refreshBlame())
  },
)

watch(minimapOn, () => {
  reconfigureWhenVisible('minimap', () => minimapCompartment.reconfigure(minimapOn.value ? minimap() : []))
})

watch(wordWrapOn, () => {
  reconfigureWhenVisible('wordWrap', () =>
    wordWrapCompartment.reconfigure(wordWrapOn.value ? EditorView.lineWrapping : []),
  )
})

watch(
  () => settingsStore.editorTabSize,
  () =>
    reconfigureWhenVisible('tabSize', () => [
      tabSizeCompartment.reconfigure(EditorState.tabSize.of(settingsStore.editorTabSize)),
      indentUnitCompartment.reconfigure(indentUnit.of(' '.repeat(settingsStore.editorTabSize))),
    ]),
)

// キーのプリセット（#261）を変えたら、開いているタブのキーも張り直す。
watch(
  () => settingsStore.shortcutPreset,
  () => reconfigureWhenVisible('presetKeymap', () => presetKeymapCompartment.reconfigure(presetKeymap(formatByType))),
)

// `.sql` の方言（#358）を変えたら、開いているタブの言語も張り直す。**設定を流し込む側
// （`stores/settings.ts` の `setSqlDialect`）だけでは足りない**: あれは次に判定するときの
// 値を替えるだけなので、既に開いているタブは閉じて開き直すまで標準 SQL のままになる。
// **手動で種別を選んでいるタブは動かない**（`applyLanguage` は上書きが立っていれば自動判定を
// 見ない）ので、「手動選択はこの設定に縛られない」もそのまま保たれる。
watch(
  () => settingsStore.sqlDialect,
  () => applyWhenVisible('sqlDialect', 'view', () => applyLanguage(tab.value?.path)),
)

// Save As names an untitled buffer, which is what decides its language: without
// this the buffer stays plain text after saving as `notes.md` — no highlighting
// and, for Markdown, none of the language's own Enter/paste handling either.
watch(
  () => tab.value?.path,
  (path) => {
    // 名前が変われば Markdown の入力支援も張り直す（表示だけの上書きと違う点。#312 の続き）。
    // アウトラインの登録（path を焼き込む）は `applyLanguage` が張り直す。
    applyLanguage(path, [markdownCompartment.reconfigure(markdownAssist())])
  },
)

// The editor has its own font family / size — apply changes live.
watch(
  () => [settingsStore.editorFontName, settingsStore.editorFontSize],
  () => {
    reconfigureWhenVisible('font', () => fontCompartment.reconfigure(fontTheme()))
  },
)

onUnmounted(() => {
  document.removeEventListener('keydown', onGlobalKeyDown)
  if (docVersionTimer) clearTimeout(docVersionTimer)
  // 待っていた自動保存はここで捨てる。閉じるときに未保存なら、これまでどおり確認
  // ダイアログが先に出ている（保存の主体は人、という原則のまま）。
  if (autoSaveTimer) clearTimeout(autoSaveTimer)
  editorView?.scrollDOM.removeEventListener('scroll', onEditorScroll)
  editorView?.destroy()
  editorView = null
  editorInfo.clear(props.tabId)
  outlineSource.clear(props.tabId)
})
</script>

<template>
  <div class="editor-tab">
    <div v-if="hasPreview && !loading && !error && !largeViewer" class="preview-toolbar">
      <button class="preview-toggle" :class="{ active: viewMode === 'edit' }" @click="viewMode = 'edit'">{{ t('editor.edit') }}</button>
      <button class="preview-toggle" :class="{ active: viewMode === 'split' }" @click="viewMode = 'split'">{{ t('editor.split') }}</button>
      <button class="preview-toggle" :class="{ active: viewMode === 'preview' }" @click="viewMode = 'preview'">{{ t('editor.preview') }}</button>
      <template v-if="isMermaid && showPreview">
        <span class="toolbar-spacer" />
        <button class="preview-toggle" @click="mermaidZoom = Math.max(0.25, mermaidZoom - 0.25)">−</button>
        <span class="zoom-label">{{ Math.round(mermaidZoom * 100) }}%</span>
        <button class="preview-toggle" @click="mermaidZoom = Math.min(4, mermaidZoom + 0.25)">+</button>
        <button class="preview-toggle" @click="mermaidZoom = 1">{{ t('mermaid.reset') }}</button>
      </template>
      <MarkdownToolbar v-if="markdownAssistOn && showEditor" @run="runMarkdownToolbarAction" />
      <span class="toolbar-spacer" />
      <button
        v-if="webviewPreview && showPreview"
        class="editor-toggle"
        :class="{ active: previewMobile }"
        :title="t(previewMobile ? 'browser.mobileOff' : 'browser.mobileOn')"
        @click="previewMobile = !previewMobile"
      >
        <Smartphone :size="14" :stroke-width="2" />
      </button>
      <MacroButtons v-if="showEditor && !isReadOnlyTab" @toggle="onMacroToggle" @play="onMacroPlay" />
      <WrapToggle :on="wordWrapOn" @toggle="wordWrapOverride = !wordWrapOn" />
      <MinimapToggle v-if="hasFile" :on="minimapOn" @toggle="minimapOverride = !minimapOn" />
      <BlameToggle v-if="canBlame" :on="blameGutterOn" @toggle="toggleBlame('gutter')" />
      <HelpButton page="editor-and-preview.md" :size="15" />
    </div>
    <!-- Plain editor header: breadcrumb + reload + help -->
    <!-- パスの有無で出し分けない: 無題バッファにも折り返しの切り替えが要る
         （マニュアルは「タブごとに切り替えられる」と書いている）。パンくずだけを
         パスのあるときに出す。 -->
    <div v-if="!hasPreview && !loading && !error && !largeViewer" class="editor-header">
      <div v-if="tab?.path" class="breadcrumb">
        <template v-for="(seg, i) in breadcrumbSegments" :key="i">
          <span v-if="i > 0" class="crumb-sep">›</span>
          <span class="crumb" :class="{ leaf: i === breadcrumbSegments.length - 1 }">{{ seg }}</span>
        </template>
      </div>
      <div class="editor-header-actions">
        <MacroButtons v-if="!isReadOnlyTab" @toggle="onMacroToggle" @play="onMacroPlay" />
        <WrapToggle :on="wordWrapOn" @toggle="wordWrapOverride = !wordWrapOn" />
        <MinimapToggle v-if="hasFile" :on="minimapOn" @toggle="minimapOverride = !minimapOn" />
        <BlameToggle v-if="canBlame" :on="blameGutterOn" @toggle="toggleBlame('gutter')" />
        <!-- Readonly snapshots (git show) carry initialContent — reloading from disk is meaningless there -->
        <button
          v-if="!tab?.readOnly && tab?.initialContent === undefined"
          class="header-icon-btn"
          :title="t('editor.reloadFromDisk')"
          @click="reloadFromDisk"
        >
          <RefreshCw :size="14" :stroke-width="2" />
        </button>
        <HelpButton page="editor-and-preview.md" :size="15" />
      </div>
    </div>
    <!-- External change warning bar -->
    <div v-if="externalChangeNotice === 'modified'" class="notice-bar">
      <span>{{ t('editor.externalModified') }}</span>
      <div class="notice-actions">
        <button @click="reloadFromDisk">{{ t('editor.reload') }}</button>
        <button v-if="!isReadOnlyTab" @click="overwriteExternal">{{ t('editor.overwrite') }}</button>
        <button @click="dismissExternal">{{ t('editor.dismiss') }}</button>
      </div>
    </div>
    <div v-if="externalChangeNotice === 'deleted'" class="notice-bar warning">
      <span>{{ t('editor.externalDeleted') }}</span>
      <div class="notice-actions">
        <button v-if="!isReadOnlyTab" @click="save()">{{ t('editor.save') }}</button>
        <button @click="dismissExternal">{{ t('editor.dismiss') }}</button>
      </div>
    </div>
    <!-- 部分読み込み中（#362）。どこまで読んだかと、続き・ほかのアプリへの導線 -->
    <div v-if="partial && !loading" class="notice-bar">
      <span>{{
        t('editor.partialLoaded', {
          loaded: formatFileSize(Math.min(partial.nextOffset, partial.totalSize)),
          total: formatFileSize(partial.totalSize),
        })
      }}</span>
      <div class="notice-actions">
        <!-- CSV のプレビューでは出さない。表のページの帯と並ぶと、どちらが何を送るのか紛らわしい
             （続きはエディタの本文の末尾のボタンから読める）。 -->
        <button v-if="hasMore && !isCsv" :disabled="loadingMore" @click="loadMore(false)">
          {{ loadingMore ? t('common.loading') : t('editor.loadMore') }}
        </button>
        <button @click="openFileWithDefaultApp">{{ t('common.openWithDefaultApp') }}</button>
      </div>
    </div>
    <div v-if="loading" class="editor-status">{{ t('common.loading') }}</div>
    <!-- 上限を超えたファイルを、中身を持たずに全体を見せる（#630） -->
    <LargeFileViewer
      v-else-if="largeViewer && tooLargeSize !== null && tab?.path"
      ref="largeViewerRef"
      :path="tab.path"
      :shell="shellForIO"
      @open-default="openFileWithDefaultApp"
      @dirty="onLargeViewerDirty"
      @save="save()"
      @reload="reloadFromDisk"
      @info="onLargeViewerInfo"
    />
    <!-- 上限を超えたファイル（#362）。エラーにせず、開き方を選ばせる -->
    <div v-else-if="tooLargeSize !== null" class="editor-status choices">
      <div class="choice-path">{{ tab?.path }}</div>
      <div class="choice-note">
        {{
          t('editor.tooLarge', {
            size: formatFileSize(tooLargeSize),
            limit: `${settingsStore.editorMaxFileSizeMb} MB`,
          })
        }}
      </div>
      <div class="choice-actions">
        <button class="choice-primary" @click="openLargeViewer">{{ t('editor.openLargeViewer') }}</button>
        <button @click="openPartially">{{ t('editor.openPartially') }}</button>
        <button @click="openFileWithDefaultApp">{{ t('common.openWithDefaultApp') }}</button>
        <button @click="revealInExplorer">{{ t('editor.revealInFolder') }}</button>
      </div>
    </div>
    <!-- ディレクトリはエディタでは開けないので、開き方を選ばせる -->
    <div v-else-if="isDirectory" class="editor-status choices">
      <div class="choice-path">{{ tab?.path }}</div>
      <div class="choice-note">
        {{
          directoryProject
            ? t('editor.dirRegistered', { name: directoryProject.name })
            : t('editor.dirUnregistered')
        }}
      </div>
      <div class="choice-actions">
        <button v-if="!directoryProject" @click="openDirectoryTab('directory')">
          {{ t('editor.dirOpenDirectory') }}
        </button>
        <!-- 未登録で、登録もできない（ポータブル版で base の外、#451）なら出さない。 -->
        <button
          v-if="directoryProject || projectStore.canRegisterRoot(tab?.path ?? '')"
          class="choice-primary"
          @click="openDirectoryTab('project')"
        >
          {{ directoryProject ? t('editor.dirOpenProject') : t('editor.dirOpenAsProject') }}
        </button>
      </div>
      <label class="dir-window">
        <input v-model="openInNewWindow" type="checkbox" />
        {{ t('editor.dirNewWindow') }}
      </label>
    </div>
    <div v-else-if="error" class="editor-status error selectable">
      <span>{{ error }}</span>
      <button v-if="tab?.path && tab?.initialContent === undefined" class="error-retry" @click="reloadFromDisk">
        {{ t('editor.reload') }}
      </button>
    </div>
    <div class="editor-body" :class="{ split: viewMode === 'split' }" v-show="!loading && !error && !isDirectory && tooLargeSize === null">
      <!-- 入力の 4 つは分割表示の同期の向き（#465）。プレビュー側と対。 -->
      <div
        v-show="showEditor"
        ref="editorRef"
        class="editor-container"
        @contextmenu.prevent="onEditorContextMenu"
        @wheel.capture.passive="scrollFollow.release('editor')"
        @pointerdown.capture.passive="scrollFollow.release('editor')"
        @keydown.capture.passive="scrollFollow.release('editor')"
        @touchstart.capture.passive="scrollFollow.release('editor')"
      ></div>
      <component
        :is="isHtmlPreview ? HtmlPreview : VuePreview"
        v-if="showPreview && webviewPreview && tab?.path"
        ref="webPreview"
        class="preview-pane"
        :tab-id="props.tabId"
        :path="tab.path"
        :mobile="previewMobile"
        v-bind="vuePreviewModel"
      />
      <VuePreviewInstall
        v-if="showPreview && isVueInstall && projectStore.shellForIO && tab?.path"
        class="preview-pane"
        :shell="projectStore.shellForIO"
        :root="projectStore.activeRoot ?? dirname(tab.path)"
      />
      <div
        v-if="showPreview && !isMermaid && !ownPanePreview"
        ref="previewRef"
        class="preview-pane selectable"
        tabindex="-1"
        :class="{
          // rst にも `md-preview` を当てる（#284）。見出し・段落・リスト・コード・表の
          // 見た目は同じでよく、rst 固有の要素だけを `rst-preview` 側で足す。
          'md-preview': isProsePreview,
          'rst-preview': isRst,
          'csv-preview': isCsv,
          'svg-preview': isSvg,
          'json-preview': isJson || isJsonl,
          // 折り返しはエディタとプレビューで 1 つ（#367）。
          wrap: wordWrapOn,
        }"
        v-html="previewHtml"
        @scroll="onPreviewScroll"
        @wheel.capture.passive="scrollFollow.release('preview')"
        @pointerdown.capture.passive="scrollFollow.release('preview')"
        @keydown.capture.passive="scrollFollow.release('preview')"
        @touchstart.capture.passive="scrollFollow.release('preview')"
        @click="onPreviewClick"
        @keydown="onPreviewKeydown"
        @contextmenu="onPreviewContextMenu"
        @dblclick="csvTable.handleDblClick"
        @change="csvTable.handleChange"
      ></div>
      <div
        v-if="showPreview && isMermaid"
        ref="mermaidRef"
        class="preview-pane mermaid-preview selectable"
        tabindex="-1"
        :style="{ '--mermaid-zoom': mermaidZoom }"
      ></div>
      <button
        v-if="showPreview && !isMermaid && !ownPanePreview && previewScrolled"
        class="back-to-top"
        :title="t('editor.backToTop')"
        @click="scrollPreviewToTop"
      >
        <ArrowUp :size="18" :stroke-width="2" />
      </button>
      <FindBar
        v-if="previewFind.open.value"
        ref="findBar"
        v-model:query="previewFind.query.value"
        v-model:case-sensitive="previewFind.caseSensitive.value"
        :current="previewFind.currentIndex.value"
        :total="previewFind.result.value.ranges.length"
        :truncated="previewFind.result.value.truncated"
        @step="previewFind.step"
        @close="previewFind.close"
      />
    </div>
    <div v-if="saving" class="save-indicator popup-surface">{{ t('editor.saving') }}</div>

    <!-- CSV プレビューの右クリックメニュー -->
    <Teleport to="body">
      <div
        v-if="csvMenu"
        ref="csvMenuEl"
        class="editor-ctx-menu popup-surface"
        :style="csvMenuStyle"
        @mousedown.stop
      >
        <button @click="runCsvMenu(() => csvSelection.selectAll())">
          <span>{{ t('csv.selectAll') }}</span><span class="ctx-key">{{ chordLabel('Mod+A') }}</span>
        </button>
        <button :disabled="csvMenu.row === null" @click="runCsvMenu((m) => csvSelection.selectOne('rows', m.row))">
          <span>{{ t('csv.selectRow') }}</span>
        </button>
        <button :disabled="csvMenu.col === null" @click="runCsvMenu((m) => csvSelection.selectOne('cols', m.col))">
          <span>{{ t('csv.selectColumn') }}</span>
        </button>
        <div class="ctx-separator"></div>
        <button :disabled="csvMenu.col === null" @click="runCsvMenu((m) => sortFromMenu(m, 'asc'))">
          <span>{{ t('csv.sortAsc') }}</span>
        </button>
        <button :disabled="csvMenu.col === null" @click="runCsvMenu((m) => sortFromMenu(m, 'desc'))">
          <span>{{ t('csv.sortDesc') }}</span>
        </button>
        <button :disabled="!csvSort" @click="runCsvMenu(() => setCsvSort(null))">
          <span>{{ t('csv.sortReset') }}</span>
        </button>
        <div class="ctx-separator"></div>
        <button :disabled="!csvMenu.text && !csvSelection.hasSelection()" @click="runCsvMenu(copyFromCsvMenu)">
          <span>{{ t('editor.copy') }}</span><span class="ctx-key">{{ chordLabel('Mod+C') }}</span>
        </button>
      </div>
    </Teleport>

    <!-- Context Menu -->
    <Teleport to="body">
      <div
        v-if="ctxMenu"
        ref="ctxMenuEl"
        class="editor-ctx-menu popup-surface"
        :style="ctxMenuStyle"
        @mousedown.stop
      >
        <!-- クイック整形（#366）。「整形 ›」で同じメニューの中身を一覧に切り替える。 -->
        <template v-if="ctxFormatOpen">
          <button @click="ctxFormatOpen = false"><span>‹ {{ t('format.back') }}</span></button>
          <div class="ctx-separator"></div>
          <button @click="formatInTab('auto')">
            <span>{{ t('format.kind.auto') }}</span><span class="ctx-key">{{ formatChordLabel }}</span>
          </button>
          <template v-for="(group, gi) in FORMAT_MENU" :key="gi">
            <div class="ctx-separator"></div>
            <button v-for="kind in group" :key="kind" @click="formatInTab(kind)">
              <span>{{ t(`format.kind.${kind}`) }}</span>
            </button>
          </template>
        </template>
        <template v-else>
        <button @click="execUndo" :disabled="isReadOnlyTab"><span>{{ t('editor.undo') }}</span><span class="ctx-key">{{ chordLabel('Mod+Z') }}</span></button>
        <button @click="execRedo" :disabled="isReadOnlyTab"><span>{{ t('editor.redo') }}</span><span class="ctx-key">{{ chordLabel('Mod+Shift+Z') }}</span></button>
        <div class="ctx-separator"></div>
        <button @click="execCut" :disabled="isReadOnlyTab || !ctxHasSelection"><span>{{ t('editor.cut') }}</span><span class="ctx-key">{{ chordLabel('Mod+X') }}</span></button>
        <button @click="execCopy" :disabled="!ctxHasSelection"><span>{{ t('editor.copy') }}</span><span class="ctx-key">{{ chordLabel('Mod+C') }}</span></button>
        <button @click="execPaste" :disabled="isReadOnlyTab"><span>{{ t('editor.paste') }}</span><span class="ctx-key">{{ chordLabel('Mod+V') }}</span></button>
        <div class="ctx-separator"></div>
        <button :disabled="isReadOnlyTab" @click="openFormatMenu">
          <span>{{ ctxHasSelection ? t('format.menuSelection') : t('format.menuFile') }}</span><span class="ctx-key">›</span>
        </button>
        <div class="ctx-separator"></div>
        <button @click="sendSelectionToTerminal" :disabled="!ctxHasSelection"><span>{{ t('editor.sendToTerminal') }}</span></button>
        <button @click="copyLineRef" :disabled="!ctxLineRange || !tab?.path">
          <span>{{ t('editor.copyLineRef') }}</span><span class="ctx-key">{{ ctxLineSuffix }}</span>
        </button>
        <button @click="sendLineRefToTerminal" :disabled="!ctxLineRange || !tab?.path">
          <span>{{ t('editor.sendLineRefToTerminal') }}</span><span class="ctx-key">{{ ctxLineSuffix }}</span>
        </button>
        <template v-if="fileLinkLabel">
          <button @click="shareLinkFromMenu('open')" :disabled="!canBlame">
            <span>{{ t('fileLink.open', { service: fileLinkLabel }) }}</span><span class="ctx-key">{{ ctxLineSuffix }}</span>
          </button>
          <button @click="shareLinkFromMenu('copy')" :disabled="!canBlame">
            <span>{{ t('fileLink.copy', { service: fileLinkLabel }) }}</span><span class="ctx-key">{{ ctxLineSuffix }}</span>
          </button>
        </template>
        <div class="ctx-separator"></div>
        <button @click="openGitHistory"><span>{{ t('editor.gitHistory') }}</span><span class="ctx-key">{{ chordLabel('Alt+H') }}</span></button>
        <button @click="openGitHistoryForLine" :disabled="!ctxLineRange">
          <span>{{ gitHistoryLineLabel }}</span>
        </button>
        <template v-if="canBlame">
          <button @click="toggleBlameFromMenu('inline')">
            <span>{{ inlineBlameOn ? t('editor.blameInlineHide') : t('editor.blameInlineShow') }}</span>
          </button>
          <button @click="toggleBlameFromMenu('gutter')">
            <span>{{ blameGutterOn ? t('editor.blameGutterHide') : t('editor.blameGutterShow') }}</span>
          </button>
        </template>
        </template>
      </div>
    </Teleport>

    <Teleport to="body">
      <div
        v-if="jsonStringPopup"
        class="json-string-popup-backdrop"
        @mousedown="closeJsonStringPopup"
      >
        <div
          class="json-string-popup popup-surface"
          :style="{ left: jsonStringPopup.x + 'px', top: jsonStringPopup.y + 'px' }"
          @mousedown.stop
        >
          <div class="json-string-popup-header">
            <span>{{ t('json.stringPopup') }}</span>
            <button class="json-string-popup-close" @click="closeJsonStringPopup">×</button>
          </div>
          <pre class="json-string-popup-body selectable">{{ jsonStringPopup.content }}</pre>
          <div v-if="jsonStringPopup.truncated" class="json-string-popup-footer">
            {{ t('json.stringTruncated', { max: String(JSON_POPUP_MAX_LEN) }) }}
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.editor-tab {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.preview-toolbar {
  display: flex;
  align-items: center;
  gap: 1px;
  padding: 4px 8px;
  background: var(--bg-tertiary);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.editor-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 6px 3px 12px;
  background: var(--bg-tertiary);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.breadcrumb {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  overflow: hidden;
  white-space: nowrap;
  font-size: 11px;
  color: var(--text-secondary);
}

.crumb {
  overflow: hidden;
  text-overflow: ellipsis;
}

.crumb.leaf {
  color: var(--text-primary);
  flex-shrink: 0;
}

.crumb-sep {
  margin: 0 4px;
  color: var(--text-secondary);
  opacity: 0.6;
  flex-shrink: 0;
}

.editor-header-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.header-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 3px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  border-radius: 3px;
}

.header-icon-btn:hover {
  color: var(--text-active);
  background: var(--tab-hover-bg);
}

.preview-toggle {
  padding: 3px 10px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
  border-radius: 3px;
}

.preview-toggle.active {
  background: var(--accent);
  color: var(--on-accent);
}

.preview-toggle:hover:not(.active) {
  background: var(--tab-hover-bg);
}

.toolbar-spacer {
  flex: 1;
}

.zoom-label {
  font-size: 11px;
  color: var(--text-secondary);
  min-width: 36px;
  text-align: center;
  line-height: 24px;
}

.editor-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-height: 0;
  position: relative;
}

/* Floating "back to top" button, shown over the bottom-right of the preview. */
.back-to-top {
  position: absolute;
  right: 16px;
  bottom: 16px;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  cursor: pointer;
  opacity: 0.75;
  box-shadow: 0 2px 8px var(--shadow-color);
  transition: opacity 0.15s, color 0.15s, background 0.15s;
}

.back-to-top:hover {
  opacity: 1;
  color: var(--on-accent);
  background: var(--accent);
  border-color: var(--accent);
}

.editor-body.split {
  flex-direction: row;
}

.editor-body.split > .editor-container,
.editor-body.split > .preview-pane {
  width: 50%;
  border-right: 1px solid var(--border);
}

.editor-body.split > .preview-pane {
  border-right: none;
}

/* プレビューはキーを受けるためにフォーカスを持つ（`tabindex="-1"`）が、枠は出さない。 */
.preview-pane:focus {
  outline: none;
}

.editor-container {
  flex: 1;
  overflow: auto;
  min-width: 0;
}

.editor-container :deep(.cm-editor) {
  height: 100%;
}

/* プレビューの見た目は `assets/preview.css`（diff タブのプレビュー比較と共有、#524）。ここに
   置くのはペインとしての寸法だけ（エディタではペインそのものがスクロールする）。 */
.md-preview,
.svg-preview,
.mermaid-preview {
  flex: 1;
  overflow: auto;
}

/* 表の見た目は `assets/csvTable.css`（DB ビューワと共有、#632）。ここに置くのはペインとしての寸法だけ。 */
.csv-preview {
  flex: 1;
  overflow: auto;
}

/* 折り返し ON のプレビュー（#367）。**class を付け外しするだけで `previewHtml` を
   作り直さない**ので、切り替えても mermaid の再描画や画像の読み直しは起きない。
   空白の無い長い値（URL・base64・ハッシュ）の割り方は容器に 1 つだけ置いて継承させる
   （段落・インラインの code・pre・JSON のどれにも届く）。**`anywhere` にしないこと**: あれは
   min-content を 1 文字幅まで縮めるので、容器より広い表（列の多い CSV）で列が潰れる。
   `break-word` は min-content を変えず、表のセルは割らずに列が広がる。 */
.preview-pane.wrap {
  overflow-wrap: break-word;
}

/* 既定で折り返さないもの。JSON（`<pre class="json-pretty">`）もここに入る。 */
.preview-pane.wrap :deep(pre) {
  white-space: pre-wrap;
}

.preview-pane.wrap :deep(table) {
  white-space: normal;
}

/* JSONL の 1 行は grid の 2 列目。既定の `min-width: auto` のままだと中身の幅まで広がり、
   折り返す前に列ごと横へはみ出す。 */
.json-preview.wrap :deep(.jsonl-record > .json-pretty) {
  min-width: 0;
}

.json-preview {
  flex: 1;
  overflow: auto;
  padding: 12px 16px;
  background: var(--bg-primary);
  font-family: var(--terminal-font, 'Cascadia Code', 'Fira Code', monospace);
  font-size: 13px;
  line-height: 1.5;
}

.json-preview :deep(.json-pretty) {
  margin: 0;
  white-space: pre;
  color: var(--text-primary);
  tab-size: 2;
  font-family: inherit;
  font-size: inherit;
  line-height: inherit;
}

.json-preview :deep(.json-key) {
  color: v-bind('jsonTokens.key');
}

.json-preview :deep(.json-string) {
  color: v-bind('jsonTokens.string');
}

.json-preview :deep(.json-string-expandable) {
  cursor: pointer;
  text-decoration: underline;
  text-decoration-style: dotted;
  text-underline-offset: 2px;
}

.json-preview :deep(.json-string-expandable:hover) {
  filter: brightness(1.2);
}

.json-preview :deep(.json-number) {
  color: v-bind('jsonTokens.number');
}

.json-preview :deep(.json-bool) {
  color: v-bind('jsonTokens.bool');
}

.json-preview :deep(.json-null) {
  color: v-bind('jsonTokens.null');
}

.json-preview :deep(.json-empty) {
  color: var(--text-secondary);
  font-style: italic;
}

.json-preview :deep(.json-error) {
  color: var(--text-primary);
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-left: 3px solid #ff5370;
  padding: 8px 12px;
  border-radius: 4px;
}

.json-preview :deep(.json-error-title) {
  color: #ff5370;
  font-weight: 600;
  margin-bottom: 4px;
}

.json-preview :deep(.json-error pre) {
  margin: 0;
  white-space: pre-wrap;
  font-size: 12px;
}

.json-preview :deep(.jsonl-list) {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.json-preview :deep(.jsonl-record) {
  display: grid;
  grid-template-columns: 48px 1fr;
  gap: 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 6px 8px;
  background: var(--bg-secondary);
}

.json-preview :deep(.jsonl-record-error) {
  border-left: 3px solid #ff5370;
}

.json-preview :deep(.jsonl-index) {
  color: var(--text-secondary);
  font-size: 11px;
  text-align: right;
  user-select: none;
  padding-top: 2px;
}

.json-preview :deep(.jsonl-truncated) {
  text-align: center;
  color: var(--text-secondary);
  font-size: 12px;
  margin-top: 12px;
}


.editor-status {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--text-secondary);
  font-size: 14px;
}

.editor-status.error {
  color: var(--danger);
  padding: 20px;
  white-space: pre-wrap;
  gap: 12px;
}

/* 開けないものの開き方を選ばせる画面（ディレクトリと、上限を超えたファイル #362） */
.editor-status.choices {
  flex-direction: column;
  /* .editor-status は中央寄せなので、縦並びにしたときも軸を揃える */
  align-items: center;
  text-align: center;
  gap: 8px;
  padding: 20px;
  color: var(--text-primary);
}

.choice-path {
  max-width: 100%;
  font-family: var(--font-mono, monospace);
  word-break: break-all;
}

.choice-note {
  color: var(--text-secondary);
}

.choice-actions {
  display: flex;
  gap: 8px;
}

.choice-actions .choice-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}

.dir-window {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-secondary);
  cursor: pointer;
}

.error-retry,
.choice-actions button {
  padding: 3px 12px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--bg-tertiary);
  color: var(--text-primary);
  cursor: pointer;
  font-size: 12px;
  flex-shrink: 0;
}

.error-retry:hover,
.choice-actions button:hover {
  background: var(--tab-hover-bg);
}

.save-indicator {
  position: absolute;
  bottom: 8px;
  right: 16px;
  font-size: 11px;
  color: var(--text-secondary);
  background: var(--bg-secondary);
  padding: 2px 8px;
  border-radius: 3px;
}

.notice-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 12px;
  font-size: 12px;
  background: var(--bg-tertiary);
  border-bottom: 1px solid var(--accent);
  color: var(--text-primary);
  flex-shrink: 0;
}

.notice-bar.warning {
  border-bottom-color: var(--danger);
}

.notice-actions {
  display: flex;
  gap: 4px;
}

.notice-actions button {
  padding: 2px 8px;
  border: 1px solid var(--border);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: 11px;
  border-radius: 3px;
  cursor: pointer;
}

.notice-actions button:hover {
  background: var(--accent);
  color: var(--on-accent);
  border-color: var(--accent);
}
</style>

<style>
/* Context menu — unscoped so Teleport works */
.editor-ctx-menu {
  position: fixed;
  z-index: 9999;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px 0;
  min-width: 160px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
}

.editor-ctx-menu button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 5px 14px;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  gap: 16px;
}

.editor-ctx-menu button:hover:not(:disabled) {
  background: var(--tab-hover-bg);
}

.editor-ctx-menu button:disabled {
  color: var(--text-secondary);
  opacity: 0.5;
  cursor: default;
}

.editor-ctx-menu .ctx-separator {
  height: 1px;
  background: var(--border);
  margin: 4px 0;
}

/* JSON string popup */
.json-string-popup-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9998;
}

.json-string-popup {
  position: fixed;
  z-index: 9999;
  max-width: 560px;
  max-height: 60vh;
  min-width: 240px;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.json-string-popup-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px 6px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.4px;
}

.json-string-popup-close {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 3px;
}

.json-string-popup-close:hover {
  background: var(--tab-hover-bg);
  color: var(--text-primary);
}

.json-string-popup-body {
  margin: 0;
  padding: 10px 12px;
  overflow: auto;
  color: var(--text-primary);
  font-family: var(--terminal-font, 'Cascadia Code', 'Fira Code', monospace);
  font-size: 13px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.json-string-popup-footer {
  padding: 6px 12px;
  border-top: 1px solid var(--border);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: 11px;
  text-align: center;
}

/* Custom search panel */
.cm-panels {
  background: transparent !important;
  border: none !important;
}

.cm-search-custom {
  display: flex;
  flex-direction: column;
  gap: 4px;
  position: absolute;
  top: 4px;
  right: 72px;
  z-index: 10;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 8px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
}

.cm-search-custom .search-row,
.cm-search-custom .replace-row {
  display: flex;
  align-items: center;
  gap: 2px;
}

.cm-search-custom .search-field {
  width: 180px;
  padding: 3px 6px;
  background: var(--bg-tertiary);
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-radius: 3px;
  font-size: 12px;
  font-family: 'Cascadia Code', 'Fira Code', monospace;
  outline: none;
}

.cm-search-custom .search-field:focus {
  border-color: var(--accent);
}

.cm-search-custom .search-icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  border-radius: 3px;
  cursor: pointer;
  flex-shrink: 0;
}

.cm-search-custom .search-icon-btn:hover {
  background: var(--tab-hover-bg);
  color: var(--text-primary);
}

.cm-search-custom .search-close-btn:hover {
  color: var(--danger);
}

.cm-search-custom .search-toggle-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  height: 24px;
  padding: 0 4px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  border-radius: 3px;
  cursor: pointer;
  font-size: 12px;
  font-family: 'Cascadia Code', 'Fira Code', monospace;
  font-weight: 600;
  flex-shrink: 0;
}

.cm-search-custom .search-toggle-btn:hover {
  background: var(--tab-hover-bg);
  color: var(--text-primary);
}

.cm-search-custom .search-toggle-btn.active {
  background: rgba(var(--accent-rgb, 0, 122, 204), 0.2);
  border-color: var(--accent);
  color: var(--accent);
}

.cm-search-custom .search-match-info {
  font-size: 11px;
  color: var(--text-secondary);
  min-width: 60px;
  text-align: center;
  white-space: nowrap;
  padding: 0 2px;
}

.cm-search-custom .toggle-replace {
  width: 18px;
  height: 18px;
  padding: 0;
}

.cm-search-custom .replace-row {
  padding-left: 20px;
}
</style>
