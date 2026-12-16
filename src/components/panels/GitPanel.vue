<script setup lang="ts">
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FileDiff,
  Folder,
  FolderOpen,
  List,
  ListTree,
  Minus,
  Plus,
  Undo2,
} from 'lucide-vue-next'
import { computed, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import { useActiveFile } from '../../composables/useActiveFile'
import { useAnchoredPopup } from '../../composables/useAnchoredPopup'
import { childWebviewShown } from '../../composables/useChildWebview'
import { confirmDialog, infoDialog, promptDialog } from '../../composables/useConfirmDialog'
import { useDragResize } from '../../composables/useDragResize'
import { useGitFileActions } from '../../composables/useGitFileActions'
import { useI18n } from '../../i18n'
import { buildChangeTree, type ChangeTreeRow, flattenChangeTree } from '../../lib/changeTree'
import { fileIconSvg } from '../../lib/fileIcons'
import { buildCommitLink } from '../../lib/forge'
import { buildGraph, DOT_RADIUS, LANE_WIDTH, ROW_HEIGHT } from '../../lib/gitGraph'
import { appendGitignoreLine, gitignoreEntry, hasGitignoreEntry } from '../../lib/gitignore'
import { useOverlay } from '../../lib/overlay'
import { absoluteDate, basename, extension, gitStatusColor, isImageFile, mimeType, relativeDate } from '../../lib/paths'
import { loadJson, saveJson } from '../../lib/storage'
import {
  fsReadFile,
  fsWriteFile,
  gitCreateBranch,
  gitDiff,
  gitDiffCommit,
  gitDiffRange,
  gitShowFile,
  gitShowFileBase64,
  gitShowFiles,
} from '../../lib/tauri'
import { useGitStore } from '../../stores/git'
import { useProjectStore } from '../../stores/project'
import { useSettingsStore } from '../../stores/settings'
import { useSidebarStore } from '../../stores/sidebar'
import { useStatusMessageStore } from '../../stores/statusMessage'
import { useTabStore } from '../../stores/tabs'
import type { GitFileChange, GitLogEntry } from '../../types/git'
import GitErrorBlock from './GitErrorBlock.vue'

const { t } = useI18n()
const { isActiveFile } = useActiveFile()

const gitStore = useGitStore()
const projectStore = useProjectStore()
const settings = useSettingsStore()
const tabStore = useTabStore()
const sidebar = useSidebarStore()
const statusMessage = useStatusMessageStore()

const { workingPath, openWorkingFile, discardFile, unstageFile } = useGitFileActions()
// 履歴の表示（#692）。開いたときの表示は設定の `gitLogView` で決める。`remember` のときは
// 最後に切り替えた表示を使う。最後の表示は設定が `remember` でなくても覚えておく
// （あとで `remember` に変えたときに、その時点の好みから始められる）。マシンローカル
// なので同期しない（グラフの幅 `GRAPH_WIDTH_KEY` と同じ扱い）。
const LAST_LOG_VIEW_KEY = 'pike:git-log-view'
type CommitView = 'list' | 'graph'
function initialCommitView(): CommitView {
  const pref = settings.gitLogView
  if (pref !== 'remember') return pref
  // まだ一度も切り替えていなければ、この設定ができる前と同じリストで開く。
  return loadJson<unknown>(LAST_LOG_VIEW_KEY, 'list') === 'graph' ? 'graph' : 'list'
}
const commitView = ref<CommitView>(initialCommitView())
const initializing = ref(false)

async function onInit() {
  initializing.value = true
  try {
    await gitStore.initRepo()
  } finally {
    initializing.value = false
  }
}

// --- Stopped operation banner (#222) ---------------------------------------
// `am` and `bisect` are reported too, so a stopped merge is never mislabeled as
// a rebase; the backend's `canContinue` says which kinds get buttons.
const operation = computed(() => gitStore.status?.operation ?? null)

const operationTitle = computed(() => {
  const op = operation.value
  if (!op) return ''
  const progress = op.step && op.total ? ` (${op.step}/${op.total})` : ''
  return `${t(`git.op.${op.kind}`)}${op.branch ? ` — ${op.branch}` : ''}${progress}`
})

const operationHint = computed(() => (operation.value ? t(`git.opHint.${operation.value.stop}`) : ''))

const continueLabel = computed(() =>
  operation.value?.stop === 'commit-failed' ? t('git.opRecommit') : t('git.opContinue'),
)

// Every `--continue` refuses outright while paths are still unmerged ("You must
// edit all merge conflicts and then mark them as resolved using git add"), so
// the button waits for the staging the hint asks for rather than handing the
// user that error.
const continueBlocked = computed(() => (gitStore.status?.conflicted.length ?? 0) > 0)

const graphRows = computed(() => buildGraph(gitStore.logEntries))

/**
 * 作業中の変更の件数（#526、グラフの先頭行に出す）。ステージ済みと未ステージの両方に出る
 * ファイル（`MM`）は 1 つに数える。
 */
const changeCount = computed(() => {
  const s = gitStore.status
  if (!s) return 0
  return new Set([...s.staged, ...s.unstaged, ...s.conflicted].map((f) => f.path)).size
})

/** HEAD のレーン（#526 の先頭行の点を置く列）。HEAD が取得範囲に無ければ左端。 */
const headColumn = computed(() => graphRows.value.find((r) => r.hash === gitStore.status?.head)?.column ?? 0)

// Compute set of unpushed commit hashes by following first-parent chain from HEAD
const unpushedHashes = computed(() => {
  const ahead = gitStore.status?.ahead ?? 0
  if (ahead === 0) return new Set<string>()

  const entries = gitStore.logEntries
  if (!entries.length) return new Set<string>()

  const entryMap = new Map<string, GitLogEntry>()
  for (const e of entries) entryMap.set(e.hash, e)

  const set = new Set<string>()
  let current: string | undefined = entries[0]?.hash
  for (let i = 0; i < ahead && current; i++) {
    set.add(current)
    const entry = entryMap.get(current)
    current = entry?.parents[0]
  }
  return set
})
/** How far a stub for an out-of-range parent reaches, as a fraction of the dot-to-edge distance. */
const STUB_REACH = 0.6

const graphSvgWidth = computed(() => {
  const maxCol = graphRows.value.reduce((m, r) => Math.max(m, r.maxCol), 0)
  return (maxCol + 2) * LANE_WIDTH
})

// --- Graph column width (#371) ----------------------------------------------
// Deep graphs used to take the whole row and push the commit message out of
// view. The lanes are now clipped to a width the user can drag (SourceTree
// style). The stored value is an upper bound, not a fixed width: a shallow
// graph still takes only what it needs, so the message gets the rest.
const GRAPH_WIDTH_KEY = 'pike:git-graph-width'
const GRAPH_DEFAULT_MAX = 8 * LANE_WIDTH
const GRAPH_MIN = 2 * LANE_WIDTH
/** Stored when dragged all the way out: "show every lane", including lanes a later, deeper graph adds. */
const GRAPH_UNBOUNDED = Number.MAX_SAFE_INTEGER
const storedGraphWidth = loadJson<unknown>(GRAPH_WIDTH_KEY, GRAPH_DEFAULT_MAX)
const graphMaxWidth = ref(
  typeof storedGraphWidth === 'number' && Number.isFinite(storedGraphWidth) ? storedGraphWidth : GRAPH_DEFAULT_MAX,
)
watch(graphMaxWidth, (w) => saveJson(GRAPH_WIDTH_KEY, w))

const clampGraphWidth = (w: number) => Math.min(graphSvgWidth.value, Math.max(GRAPH_MIN, w))
const graphWidth = computed(() => clampGraphWidth(graphMaxWidth.value))
const graphClipped = computed(() => graphSvgWidth.value > graphWidth.value)

const graphContainerEl = useTemplateRef<HTMLElement>('graphContainer')
let graphDragWidth = 0

// While dragging, write the CSS variable directly instead of going through the
// ref: every row reads it, and a reactive write per mousemove re-renders the
// whole list. The ref is committed once on release (and only if it moved, so
// a double-click doesn't re-render the list twice before resetting).
const { start: onGraphResizeStart } = useDragResize({
  onStart: () => {
    graphDragWidth = graphWidth.value
  },
  onMove: (dx) => {
    graphDragWidth = clampGraphWidth(graphWidth.value + dx)
    graphContainerEl.value?.style.setProperty('--graph-width', `${graphDragWidth}px`)
  },
  onEnd: () => {
    if (graphDragWidth === graphWidth.value) return
    graphMaxWidth.value = graphDragWidth >= graphSvgWidth.value ? GRAPH_UNBOUNDED : graphDragWidth
  },
})

function switchToGraph() {
  commitView.value = 'graph'
  saveJson(LAST_LOG_VIEW_KEY, 'graph')
  gitStore.refreshLog(true)
}

function switchToList() {
  commitView.value = 'list'
  saveJson(LAST_LOG_VIEW_KEY, 'list')
  gitStore.refreshLog(false)
}

// --- 変更ファイルのツリー表示（#747） ------------------------------------------
// ツリーを組むのは `lib/changeTree.ts`。表示の切り替えはステージ済みと未ステージで 1 つを
// 共有し、マシンローカルに覚える（履歴の表示 `LAST_LOG_VIEW_KEY` と同じ扱い。同期しない）。
// 開閉の状態は覚えない（変更の顔ぶれは数分で入れ替わるので、覚えても次に開いたときには
// 別のディレクトリになっている）。
const CHANGES_VIEW_KEY = 'pike:git-changes-view'
type ChangesView = 'tree' | 'flat'
const changesView = ref<ChangesView>(loadJson<unknown>(CHANGES_VIEW_KEY, 'tree') === 'flat' ? 'flat' : 'tree')
function toggleChangesView() {
  changesView.value = changesView.value === 'tree' ? 'flat' : 'tree'
  saveJson(CHANGES_VIEW_KEY, changesView.value)
}

type ChangesSection = 'staged' | 'unstaged' | 'unpushed'
// 区画ごとに持つ。同じディレクトリがステージ済みと未ステージの両方に出るので、
// 鍵をパスだけにすると片方を閉じたらもう片方も閉じる。
const collapsedDirs = ref<Record<ChangesSection, Set<string>>>({
  staged: new Set(),
  unstaged: new Set(),
  unpushed: new Set(),
})
function toggleChangeDir(section: ChangesSection, path: string) {
  const set = collapsedDirs.value[section]
  if (set.has(path)) set.delete(path)
  else set.add(path)
}

/** フラット表示も同じ行の形にそろえて、テンプレートを 1 つにする（名前はパス全体）。 */
function changeRows(files: GitFileChange[], section: ChangesSection): ChangeTreeRow<GitFileChange>[] {
  if (changesView.value === 'flat') return files.map((item) => ({ kind: 'file', name: item.path, item, depth: 0 }))
  return flattenChangeTree(buildChangeTree(files), collapsedDirs.value[section])
}
const stagedRows = computed(() => changeRows(gitStore.status?.staged ?? [], 'staged'))
const unstagedRows = computed(() => changeRows(gitStore.status?.unstaged ?? [], 'unstaged'))
const unpushedRows = computed(() => changeRows(gitStore.unpushed?.files ?? [], 'unpushed'))

/** ツリーの字下げ。ファイルの行は開閉の三角のぶんの空きを持つので、段の幅だけずらす */
const rowIndent = (depth: number) => ({ paddingLeft: `${depth * 12 + 4}px` })

// Commit tree expansion
const expandedCommits = ref<Set<string>>(new Set())
const commitFiles = ref<Record<string, GitFileChange[]>>({})

/**
 * **`GitFileChange` をそのまま受ける。** untracked かどうかも元の名前（#306）も、呼び出し元が
 * 持っている 1 つの値から導ける。ばらして渡していたころは、`file.status === '?'` の導出が
 * テンプレートの 4 箇所に写され、`GitFileChange` に diff で要るフィールドが増えるたびに
 * 呼び出しと `fileCtx` の型を並べて直すことになっていた。
 */
async function openDiffTab(file: GitFileChange, staged: boolean) {
  const project = projectStore.currentProject
  if (!project) return
  const untracked = file.status === '?'
  // **await の前に捕まえる**（#321）。WSL 越しの `git diff` は秒単位かかることがあり、
  // そのあいだに worktree セレクタで切り替えられると `activeRoot` が別物になる。読み直すと
  // 「新しい worktree の root」と「古い worktree の差分」がタブに入り、以後の取り直しが
  // 恒久的に別の worktree を見る（この issue が塞ごうとしている drift そのもの）。
  const root = projectStore.activeRoot
  const diff = await gitDiff(root, project.shell, file.path, staged, untracked, file.origPath ?? null)
  tabStore.addDiffTab({ filePath: file.path, root, diff, staged, untracked, origPath: file.origPath })
}

/**
 * Stage resolved conflicts. Editing the markers out of the working tree does
 * not touch the index — git keeps reporting the path as unmerged until it is
 * added — so this is what actually ends a conflict, and what re-enables the
 * stopped operation's "continue" (#222).
 *
 * Staging a file that still has markers in it is how they end up committed, so
 * the ones that do get named and confirmed first.
 */
async function markResolved(paths: string[]) {
  const shell = projectStore.currentProject?.shell
  if (!shell) return
  const contents = await Promise.all(
    paths.map((path) => {
      // 読めなかったものは空扱い＝マーカー無しとみなす（catch と同じ判断）。
      const full = workingPath(path)
      if (!full) return ''
      return fsReadFile(shell, full)
        .then((file) => file.content)
        .catch(() => '')
    }),
  )
  const unresolved = paths.filter((_, i) => /^<{7}(\s|$)/m.test(contents[i]))
  if (unresolved.length && !(await confirmDialog(t('git.stageWithMarkers', { paths: unresolved.join('\n') })))) {
    return
  }
  await gitStore.stageFiles(paths)
}

async function toggleCommitExpand(hash: string) {
  if (expandedCommits.value.has(hash)) {
    expandedCommits.value.delete(hash)
    delete commitFiles.value[hash]
    return
  }
  expandedCommits.value.add(hash)
  if (!commitFiles.value[hash]) {
    const project = projectStore.currentProject
    if (!project) return
    try {
      commitFiles.value[hash] = await gitShowFiles(projectStore.activeRoot, project.shell, hash)
    } catch {
      commitFiles.value[hash] = []
    }
  }
}

async function openCommitDiffTab(hash: string, path: string) {
  const project = projectStore.currentProject
  if (!project) return
  const root = projectStore.activeRoot
  const diff = await gitDiffCommit(root, project.shell, hash, path)
  tabStore.addDiffTab({ filePath: path, root, diff, commitHash: hash })
}

/**
 * 未 push の区画（#758）の行から、分岐点 → 取った時点の HEAD の差分を開く。範囲はストアが
 * 取ったときのものをそのまま使う（開いたあとに HEAD が動いても、タブの中身は変えない）。
 * **root も範囲を取ったときのもの**（`activeRoot` を読み直すと、別の worktree に sha を撃ちうる）。
 */
async function openUnpushedDiffTab(file: GitFileChange) {
  const project = projectStore.currentProject
  const range = gitStore.unpushed
  if (!project || !range) return
  const root = range.root
  const origPath = file.origPath ?? null
  const diff = await gitDiffRange(root, project.shell, range.mergeBase, range.head, file.path, origPath)
  tabStore.addDiffTab({
    filePath: file.path,
    root,
    diff,
    commitHash: range.head,
    baseRev: range.mergeBase,
    origPath: file.origPath,
  })
}

/**
 * グラフ表示でのクリックはコミットタブを開く（#374）。グラフの行はファイルの一覧を展開する
 * 場所を持たない（レーンの線が行の高さを前提にしている）ので、中身はタブで見せる。
 */
function openCommitTab(entry: GitLogEntry) {
  tabStore.addCommitTabFromLog(entry, projectStore.activeRoot)
}

// --- 履歴の自動読み込み（#374） ------------------------------------------------
// 一覧の末尾に置いた印が見えたら次のページを足す。スクロールしているのはサイドバーの
// パネルの器だが、`root` を省いた IntersectionObserver は祖先の `overflow` による切り取りを
// 考慮するので、器を探して渡す必要は無い。`rootMargin` で少し手前から読み始める。
const logEndEl = useTemplateRef<HTMLElement>('logEnd')
let logEndVisible = false
let loadingMore = false
const logEndObserver = new IntersectionObserver(
  (entries) => {
    logEndVisible = entries.some((e) => e.isIntersecting)
    void loadMoreWhileVisible()
  },
  { rootMargin: '0px 0px 300px 0px' },
)
watch(logEndEl, (el, prev) => {
  if (prev) logEndObserver.unobserve(prev)
  if (el) logEndObserver.observe(el)
})

/**
 * 印が見えているあいだ足し続ける。1 ページ足しても画面が埋まらないときは印が見えたまま
 * なので、観測の通知（見え方が変わったときにしか来ない）を待たずに続ける。
 */
async function loadMoreWhileVisible() {
  if (loadingMore) return
  loadingMore = true
  try {
    while (logEndVisible && gitStore.logHasMore) {
      const before = gitStore.logEntries.length
      await gitStore.loadMoreLog()
      if (gitStore.logEntries.length <= before) break
      // 足した行が描かれて、印の見え方が観測に反映されるまで待つ。
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    }
  } finally {
    loadingMore = false
  }
}

const hoveredCommit = ref<GitLogEntry | null>(null)
const {
  style: tooltipStyle,
  placeBeside: placeTooltip,
  reset: resetTooltip,
} = useAnchoredPopup(useTemplateRef<HTMLElement>('tooltipEl'))
let tooltipTimer: ReturnType<typeof setTimeout> | null = null
/**
 * 出すツールチップの相手。**ブラウザのタブかプレビューのページが見えているあいだは出さない**
 * （ページの下に隠れるため。#569）。出している最中にページが見えたときもここで消える。
 */
const tooltipCommit = computed(() => (childWebviewShown() ? null : hoveredCommit.value))

function onCommitEnter(entry: GitLogEntry, e: MouseEvent) {
  if (tooltipTimer) clearTimeout(tooltipTimer)
  tooltipTimer = null
  // 出せないあいだは待ちも位置合わせもしない。見えたあとで覚えた行に出すと、要素が無いまま
  // 位置を測るので位置が決まらず、見えないツールチップが残る。
  if (childWebviewShown()) return
  const target = e.currentTarget as HTMLElement
  tooltipTimer = setTimeout(async () => {
    tooltipTimer = null
    // 待っているあいだにページが見えた（ブラウザのタブへ切り替えた、など）ときも同じ理由で出さない。
    if (childWebviewShown()) return
    resetTooltip()
    hoveredCommit.value = entry
    // **パネルの横に出す**（#374）。行の上下に出すと、展開したファイルの一覧や隣の行に
    // 重なって、押そうとしたものが隠れる。行はパネルの幅いっぱいなので、行の右端＝パネルの右端。
    await placeTooltip(target.getBoundingClientRect())
  }, 400)
}

function onCommitLeave() {
  if (tooltipTimer) clearTimeout(tooltipTimer)
  tooltipTimer = null
  hoveredCommit.value = null
  resetTooltip()
}

const commitCtx = ref<{ entry: GitLogEntry } | null>(null)
const {
  style: commitCtxStyle,
  placeAt: placeCommitCtx,
  reset: resetCommitCtx,
} = useAnchoredPopup(useTemplateRef<HTMLElement>('commitCtxEl'))
const commitLink = computed(() =>
  commitCtx.value ? buildCommitLink(gitStore.remoteUrl, commitCtx.value.entry.hash) : null,
)

async function onCommitContext(e: MouseEvent, entry: GitLogEntry) {
  e.preventDefault()
  e.stopPropagation()
  // メニューを開くとページが隠れるので、待っていたツールチップがメニューの横に出る。先に畳む。
  onCommitLeave()
  // 同じメニューを開きっぱなしで右クリックされた場合に古い listener が残らないよう先に外す
  window.removeEventListener('mousedown', closeCommitCtx)
  resetCommitCtx()
  commitCtx.value = { entry }
  await placeCommitCtx({ x: e.clientX, y: e.clientY })
  window.addEventListener('mousedown', closeCommitCtx, { once: true })
}

function closeCommitCtx() {
  commitCtx.value = null
  resetCommitCtx()
  window.removeEventListener('mousedown', closeCommitCtx)
}

async function ctxCopyHash() {
  if (!commitCtx.value) return
  await navigator.clipboard.writeText(commitCtx.value.entry.hash)
  closeCommitCtx()
}

async function ctxCopyShortHash() {
  if (!commitCtx.value) return
  await navigator.clipboard.writeText(commitCtx.value.entry.hash.slice(0, 7))
  closeCommitCtx()
}

async function ctxCopyMessage() {
  if (!commitCtx.value) return
  await navigator.clipboard.writeText(commitCtx.value.entry.message)
  closeCommitCtx()
}

async function ctxCreateBranch() {
  if (!commitCtx.value) return
  const entry = commitCtx.value.entry
  closeCommitCtx()
  const project = projectStore.currentProject
  if (!project) return
  const name = await promptDialog(t('git.createBranchPrompt', { hash: entry.hash.slice(0, 7) }), '', 'feature/...')
  if (!name) return
  try {
    await gitCreateBranch(projectStore.activeRoot, project.shell, name.trim(), entry.hash)
    await gitStore.refreshLog()
  } catch (e) {
    await infoDialog(t('git.createBranchFailed', { error: String(e) }))
  }
}

/** リモートのコミットのページはブラウザのタブで開く（StatusBar のリポジトリリンクと同じ。#530） */
function ctxOpenOnRemote() {
  const link = commitLink.value
  closeCommitCtx()
  if (link) tabStore.addBrowserTab(link.url)
}

// File context menu (shared between CHANGES, CONFLICTS and COMMITS)
/**
 * ファイルの右クリックメニュー。**行が持っている値をそのまま覚える**（分解して写さない）。
 *
 * 1 枚のメニューを 4 か所で共有するので、どこから開いたかを `section` で持ち、**出せない項目は
 * 無効化ではなく出さない**（他のメニューと同じ流儀）。
 *
 * **操作の実体は行のホバーボタンと同じ関数を呼ぶこと。** untracked の破棄が `git checkout` では
 * なくファイル削除になること、ステージ済みの新規追加を外すときの確認、リネームの両方の名前を
 * 外すこと（#306）は、どれも `discardFile` / `unstageFile` が持っている分岐で、メニュー側で
 * 書き直すと同じ分岐が 2 か所に散る。
 */
/**
 * **`hash` は `commit` の腕にしか生やさない。** 素の `hash?: string` にすると
 * 「コミット配下の行か」の答えが `section === 'commit'` と `hash != null` の 2 通りになり、
 * 読む場所ごとにどちらを見るかが割れる（実際にテンプレートは前者、ハンドラは後者を見ていた）。
 * 判別共用体なら narrowing で `hash` が必ず取れるので、どこでも `section` だけを見れば済む。
 */
type FileCtx =
  | { section: 'staged' | 'unstaged' | 'conflict' | 'unpushed'; file: GitFileChange }
  | { section: 'commit'; file: GitFileChange; hash: string }
const fileCtx = ref<FileCtx | null>(null)
// 右クリックメニューは 2 つとも `useOverlay` に登録する（開いているあいだブラウザのタブと
// プレビューのページを隠す）。**コミットのツールチップだけは登録しない**: ホバーで出入りする
// ので、数に入れると行をなぞるたびにページが点滅する。代わりにページが見えているあいだは
// 出さない（`tooltipCommit`、#569）。
useOverlay(() => commitCtx.value !== null)
useOverlay(() => fileCtx.value !== null)
const {
  style: fileCtxStyle,
  placeAt: placeFileCtx,
  reset: resetFileCtx,
} = useAnchoredPopup(useTemplateRef<HTMLElement>('fileCtxEl'))

// 文脈は行が組み立てて渡す。ここで `section` と `hash` を別々に受けると、`commit` 以外に
// hash を渡す呼び出しが型で弾けない（それを弾くための判別共用体なので、入口も同じ形にする）。
async function onFileContext(e: MouseEvent, ctx: FileCtx) {
  e.preventDefault()
  e.stopPropagation()
  // コミット配下のファイルの行はコミットの行の中にあるので、ツールチップを待っていることがある。
  onCommitLeave()
  window.removeEventListener('mousedown', closeFileCtx)
  resetFileCtx()
  fileCtx.value = ctx
  await placeFileCtx({ x: e.clientX, y: e.clientY })
  window.addEventListener('mousedown', closeFileCtx, { once: true })
}

function closeFileCtx() {
  fileCtx.value = null
  resetFileCtx()
  window.removeEventListener('mousedown', closeFileCtx)
}

/**
 * 選ばれた項目の対象を取り出して、メニューを閉じる。**確認ダイアログを挟む項目があるので、
 * 実行より先に閉じる**（開いたままだとダイアログの裏にメニューが残る）。
 */
function takeFileCtx() {
  const ctx = fileCtx.value
  closeFileCtx()
  return ctx
}

async function ctxOpenDiff() {
  const ctx = takeFileCtx()
  if (!ctx) return
  if (ctx.section === 'commit') await openCommitDiffTab(ctx.hash, ctx.file.path)
  else if (ctx.section === 'unpushed') await openUnpushedDiffTab(ctx.file)
  else await openDiffTab(ctx.file, ctx.section === 'staged')
}

async function ctxOpenFile() {
  const ctx = takeFileCtx()
  if (!ctx) return
  if (ctx.section === 'commit') await openRevision(ctx.file.path, ctx.hash)
  else await openWorkingFile(ctx.file.path)
}

async function ctxStage() {
  const ctx = takeFileCtx()
  if (ctx) await gitStore.stageFiles([ctx.file.path])
}

async function ctxUnstage() {
  const ctx = takeFileCtx()
  if (ctx) await unstageFile(ctx.file)
}

async function ctxDiscard() {
  const ctx = takeFileCtx()
  if (ctx) await discardFile(ctx.file)
}

async function ctxResolve() {
  const ctx = takeFileCtx()
  if (ctx) await markResolved([ctx.file.path])
}

function ctxOpenHistory() {
  const ctx = takeFileCtx()
  // git が返すのはルート相対なので、そのまま渡せる（`addHistoryTab` は絶対でも受ける）。
  if (ctx) tabStore.addHistoryTab({ filePath: ctx.file.path, root: projectStore.activeRoot })
}

async function ctxCopyPath() {
  const ctx = takeFileCtx()
  const full = ctx && workingPath(ctx.file.path)
  if (full) await navigator.clipboard.writeText(full)
}

async function ctxCopyRelativePath() {
  const ctx = takeFileCtx()
  if (ctx) await navigator.clipboard.writeText(ctx.file.path)
}

/**
 * untracked なファイルを `.gitignore` に足す（#309）。1 行の作り方と重複の判定は
 * `lib/gitignore.ts` が正本で、ここに残るのは取得・書き込み・再読込。
 *
 * - **出すのは untracked の行だけ。** 追跡済みのファイルを書いても git は追跡をやめないので、
 *   出すと「押しても何も起きない項目」になる
 * - 書く先は **`activeRoot` 直下の `.gitignore`**。**リポジトリルートではない**ので、
 *   リポジトリのサブディレクトリをプロジェクトとして開いていれば、そのディレクトリの
 *   `.gitignore` に書く。git が返すパスも `-C <activeRoot>` からの相対なので、これで揃う。
 *   `.git/info/exclude` を採らないのは、あれが手元だけの除外で、コミットして共有する側とは
 *   用途が違うため
 * - 書いたら `refreshStatus`。git ストアは `fs_changed` を見ていないので、これが無いと
 *   一覧からその行が消えるまで次のポーリングを待つことになる
 */
async function ctxAddToGitignore() {
  const ctx = takeFileCtx()
  const shell = projectStore.currentProject?.shell
  const path = workingPath('.gitignore')
  if (!ctx || !shell || !path) return
  const entry = gitignoreEntry(ctx.file.path)
  try {
    const file = await fsReadFile(shell, path, undefined, { allowMissing: true })
    if (hasGitignoreEntry(file.content, entry)) {
      statusMessage.show({ text: t('git.gitignoreExists', { path: entry }) })
      return
    }
    await fsWriteFile(shell, path, appendGitignoreLine(file.content, entry), file.encoding)
    await gitStore.refreshStatus()
  } catch (e) {
    statusMessage.show({ text: t('git.gitignoreFailed', { error: String(e) }), variant: 'error' })
  }
}

/**
 * Open a file as it was at a commit. Binary revisions have to go through
 * base64: `gitShowFile` decodes stdout as text, so an image would land in the
 * editor as mojibake. Formats without a viewer are reported instead of shown.
 */
async function openRevision(path: string, hash: string) {
  const project = projectStore.currentProject
  if (!project) return
  const root = projectStore.activeRoot
  const revision = hash.slice(0, 7)

  const isPdf = extension(path) === 'pdf'
  if (isImageFile(path) || isPdf) {
    try {
      const base64 = await gitShowFileBase64(root, project.shell, hash, path)
      if (isPdf) {
        tabStore.addPdfTab({ path, revision, dataUrl: `data:application/pdf;base64,${base64}` })
      } else {
        tabStore.addPreviewTab({ path, revision, dataUrl: `data:${mimeType(path)};base64,${base64}` })
      }
    } catch (e) {
      statusMessage.show({ text: String(e), variant: 'error' })
    }
    return
  }

  const content = await gitShowFile(root, project.shell, hash, path)
  if (looksBinary(content)) {
    statusMessage.show({ text: t('git.binaryRevision', { name: basename(path) }) })
    return
  }
  tabStore.addEditorTab({
    path,
    readOnly: true,
    initialContent: content,
    titleSuffix: ` (${revision})`,
  })
}

/**
 * Whether text from `git show` is really binary. The command's stdout is
 * decoded lossily on the Rust side, so binary content arrives as NUL bytes and
 * replacement characters. A stray U+FFFD can occur in genuine text, so require
 * a few of them.
 */
function looksBinary(content: string): boolean {
  const head = content.slice(0, 8192)
  if (head.includes('\u0000')) return true
  return (head.match(/\uFFFD/g)?.length ?? 0) > 8
}

function refreshIfActive() {
  if (sidebar.isVisible('git') && projectStore.currentProject) {
    gitStore.refreshStatus()
    // 取得の範囲（一覧かグラフか）はストアが覚えているので、表示に合わせて渡す（#692）。
    // 渡さないと、グラフで開いたときに一覧の範囲の履歴が並ぶ。
    gitStore.refreshLog(commitView.value === 'graph')
    gitStore.fetchInBackground()
  }
}

watch(() => sidebar.isVisible('git'), refreshIfActive)
watch(
  () => projectStore.currentProject,
  () => {
    expandedCommits.value.clear()
    commitFiles.value = {}
    refreshIfActive()
  },
)

onMounted(refreshIfActive)
onUnmounted(() => {
  if (tooltipTimer) clearTimeout(tooltipTimer)
  logEndObserver.disconnect()
  // **`disconnect()` だけでは足りない**（#374）。最後の `isIntersecting: false` は配られない
  // ので、`logEndVisible` は true のまま残る。読み込みの最中にパネルを閉じると、飛んでいる
  // `git log` が返ったところでループが再開し、`logHasMore` が false になるまで
  // `git log -n <limit>` を走らせ続ける（`loadMoreLog` は毎回先頭から取り直すので、
  // 5 万コミットの repo なら 250 回ぶんの spawn。WSL では毎回 `wsl.exe` が上がる）。
  logEndVisible = false
})
</script>

<template>
  <div class="git-panel" data-testid="git-panel">
    <template v-if="!projectStore.currentProject">
      <div class="empty">{{ t('git.noProject') }}</div>
    </template>

    <template v-else-if="!gitStore.isRepo">
      <div class="no-repo">
        <p class="no-repo-msg">{{ t('git.notRepo') }}</p>
        <button class="init-btn" :disabled="initializing" @click="onInit">
          {{ t('git.initRepo') }}
        </button>
      </div>
    </template>

    <!-- Only when there is no status to show: an error must not take the panel
         away from a stopped rebase, which is when it is needed most (#222). -->
    <template v-else-if="gitStore.error && !gitStore.status">
      <GitErrorBlock />
    </template>

    <template v-else-if="gitStore.status">
      <!-- status があるときも、パネルを差し替えずに上へ足す（#222）。 -->
      <GitErrorBlock />

      <!-- A rebase/merge/… git stopped in the middle of (#222) -->
      <!-- data-testid は E2E の撮影が待ち合わせに使う。 -->
      <div v-if="operation" class="op-banner" data-testid="git-operation">
        <div class="op-title">{{ operationTitle }}</div>
        <p class="no-repo-msg">{{ operationHint }}</p>
        <div v-if="operation.canContinue" class="op-actions">
          <button
            class="commit-btn"
            :disabled="continueBlocked"
            :title="continueBlocked ? t('git.opContinueBlocked') : ''"
            @click="gitStore.continueOperation()"
          >
            {{ continueLabel }}
          </button>
          <button class="op-btn" @click="gitStore.abortOperation()">{{ t('git.opAbort') }}</button>
        </div>
      </div>

      <!-- Commit -->
      <div class="commit-section">
        <textarea
          v-model="gitStore.commitDraft"
          class="commit-input"
          placeholder="Commit message..."
          rows="2"
        ></textarea>
        <button
          class="commit-btn"
          :disabled="!gitStore.commitDraft.trim() || !gitStore.status.staged.length || gitStore.committing"
          @click="gitStore.commitChanges()"
        >{{ t('git.commit', { count: gitStore.status.staged.length }) }}</button>
        <div v-if="gitStore.status.ahead || gitStore.status.behind" class="sync-info">
          <span v-if="gitStore.status.ahead">{{ t('git.aheadInfo', { count: gitStore.status.ahead }) }}</span>
          <span v-if="gitStore.status.ahead && gitStore.status.behind"> · </span>
          <span v-if="gitStore.status.behind">{{ t('git.behindInfo', { count: gitStore.status.behind }) }}</span>
        </div>
      </div>

      <!-- Conflicts (unmerged paths) -->
      <div v-if="gitStore.status.conflicted.length" class="file-section">
        <div class="section-header">
          <span>{{ t('git.conflicts', { count: gitStore.status.conflicted.length }) }}</span>
          <button
            class="section-action"
            @click="markResolved(gitStore.status!.conflicted.map((f) => f.path))"
          >
            {{ t('git.resolveAll') }}
          </button>
        </div>
        <div
          v-for="file in gitStore.status.conflicted"
          :key="'c-' + file.path"
          class="file-item conflict"
          :class="{ 'active-file': isActiveFile(file.path) }"
          :title="t('git.openConflict')"
          @click="openWorkingFile(file.path)"
          @contextmenu="onFileContext($event, { section: 'conflict', file })"
        >
          <span class="row-icon row-icon-svg" v-html="fileIconSvg(file.path)"></span>
          <span class="file-status" :style="{ color: gitStatusColor(file.status) }">{{ file.status }}</span>
          <span class="file-path conflict-path" :title="file.path">{{ file.path }}</span>
          <button class="file-action" :title="t('git.resolve')" @click.stop="markResolved([file.path])">
            <Check :size="12" :stroke-width="2" />
          </button>
        </div>
      </div>

      <!-- Staged -->
      <div v-if="gitStore.status.staged.length" class="file-section">
        <div class="section-header">
          <span>{{ t('git.staged', { count: gitStore.status.staged.length }) }}</span>
          <span class="section-actions">
            <!-- 作業中の変更のタブ（#526）。未ステージの区画にも同じボタンがある。 -->
            <button
              class="section-action icon"
              :title="changesView === 'tree' ? t('git.flatView') : t('git.treeView')"
              @click="toggleChangesView"
            >
              <List v-if="changesView === 'tree'" :size="12" />
              <ListTree v-else :size="12" />
            </button>
            <button class="section-action icon" :title="t('git.openChangesTab')" @click="tabStore.addChangesTab()">
              <FileDiff :size="12" />
            </button>
            <button class="section-action" @click="gitStore.unstageFiles(gitStore.status!.staged)">
              {{ t('git.unstageAll') }}
            </button>
          </span>
        </div>
        <template v-for="row in stagedRows" :key="row.kind === 'dir' ? 'sd-' + row.path : 's-' + row.item.path">
          <!-- ディレクトリの行。操作は見出しの「すべてアンステージ」と同じ関数を配下のファイルに撃つ -->
          <div
            v-if="row.kind === 'dir'"
            class="file-item dir-item"
            :style="rowIndent(row.depth)"
            :title="row.path"
            @click="toggleChangeDir('staged', row.path)"
          >
            <span class="tree-chevron">
              <ChevronRight v-if="collapsedDirs.staged.has(row.path)" :size="12" :stroke-width="2" />
              <ChevronDown v-else :size="12" :stroke-width="2" />
            </span>
            <span class="row-icon tree-icon-folder">
              <Folder v-if="collapsedDirs.staged.has(row.path)" :size="16" :stroke-width="1.5" />
              <FolderOpen v-else :size="16" :stroke-width="1.5" />
            </span>
            <span class="file-path">{{ row.name }}</span>
            <button class="file-action" :title="t('git.unstage')" @click.stop="gitStore.unstageFiles(row.files)">
              <Minus :size="12" :stroke-width="2" />
            </button>
          </div>
          <div
            v-else
            class="file-item"
            :class="{ 'active-file': isActiveFile(row.item.path) }"
            :style="changesView === 'tree' ? rowIndent(row.depth) : undefined"
            @click="openDiffTab(row.item, true)"
            @contextmenu="onFileContext($event, { section: 'staged', file: row.item })"
          >
            <span v-if="changesView === 'tree'" class="tree-chevron-space"></span>
            <span class="row-icon row-icon-svg" v-html="fileIconSvg(row.item.path)"></span>
            <span class="file-status" :style="{ color: gitStatusColor(row.item.status) }">{{ row.item.status }}</span>
            <span class="file-path" :title="row.item.path">{{ row.name }}</span>
            <button class="file-action" :title="t('git.unstage')" @click.stop="unstageFile(row.item)"><Minus :size="12" :stroke-width="2" /></button>
          </div>
        </template>
      </div>

      <!-- Unstaged -->
      <div v-if="gitStore.status.unstaged.length" class="file-section">
        <div class="section-header">
          <span>{{ t('git.changes', { count: gitStore.status.unstaged.length }) }}</span>
          <span class="section-actions">
            <button
              class="section-action icon"
              :title="changesView === 'tree' ? t('git.flatView') : t('git.treeView')"
              @click="toggleChangesView"
            >
              <List v-if="changesView === 'tree'" :size="12" />
              <ListTree v-else :size="12" />
            </button>
            <button class="section-action icon" :title="t('git.openChangesTab')" @click="tabStore.addChangesTab()">
              <FileDiff :size="12" />
            </button>
            <button class="section-action" @click="gitStore.stageFiles(gitStore.status!.unstaged.map(f => f.path))">
              {{ t('git.stageAll') }}
            </button>
          </span>
        </div>
        <template v-for="row in unstagedRows" :key="row.kind === 'dir' ? 'ud-' + row.path : 'u-' + row.item.path">
          <!-- ディレクトリの行には破棄を置かない（配下をまとめて消す操作は、確認 1 回で済ませるには重い） -->
          <div
            v-if="row.kind === 'dir'"
            class="file-item dir-item"
            :style="rowIndent(row.depth)"
            :title="row.path"
            @click="toggleChangeDir('unstaged', row.path)"
          >
            <span class="tree-chevron">
              <ChevronRight v-if="collapsedDirs.unstaged.has(row.path)" :size="12" :stroke-width="2" />
              <ChevronDown v-else :size="12" :stroke-width="2" />
            </span>
            <span class="row-icon tree-icon-folder">
              <Folder v-if="collapsedDirs.unstaged.has(row.path)" :size="16" :stroke-width="1.5" />
              <FolderOpen v-else :size="16" :stroke-width="1.5" />
            </span>
            <span class="file-path">{{ row.name }}</span>
            <button
              class="file-action"
              :title="t('git.stage')"
              @click.stop="gitStore.stageFiles(row.files.map((f) => f.path))"
            >
              <Plus :size="12" :stroke-width="2" />
            </button>
          </div>
          <div
            v-else
            class="file-item"
            :class="{ 'active-file': isActiveFile(row.item.path) }"
            :style="changesView === 'tree' ? rowIndent(row.depth) : undefined"
            @click="openDiffTab(row.item, false)"
            @contextmenu="onFileContext($event, { section: 'unstaged', file: row.item })"
          >
            <span v-if="changesView === 'tree'" class="tree-chevron-space"></span>
            <span class="row-icon row-icon-svg" v-html="fileIconSvg(row.item.path)"></span>
            <span class="file-status" :style="{ color: gitStatusColor(row.item.status) }">{{ row.item.status }}</span>
            <span class="file-path" :title="row.item.path">{{ row.name }}</span>
            <button class="file-action discard" :title="t('git.discard')" @click.stop="discardFile(row.item)"><Undo2 :size="12" :stroke-width="2" /></button>
            <button class="file-action" :title="t('git.stage')" @click.stop="gitStore.stageFiles([row.item.path])"><Plus :size="12" :stroke-width="2" /></button>
          </div>
        </template>
      </div>

      <!-- 未 push のコミットで変わったファイル（#758）。比べる先が無いか、先行していなければ出さない。 -->
      <div v-if="gitStore.unpushed" class="file-section">
        <div class="section-header">
          <span :title="t('git.unpushedHint', { base: gitStore.unpushed.base })">
            {{ t('git.unpushed', { base: gitStore.unpushed.base, count: gitStore.unpushed.files.length }) }}
          </span>
          <span class="section-actions">
            <button
              class="section-action icon"
              :title="changesView === 'tree' ? t('git.flatView') : t('git.treeView')"
              @click="toggleChangesView"
            >
              <List v-if="changesView === 'tree'" :size="12" />
              <ListTree v-else :size="12" />
            </button>
          </span>
        </div>
        <template v-for="row in unpushedRows" :key="row.kind === 'dir' ? 'pd-' + row.path : 'p-' + row.item.path">
          <div
            v-if="row.kind === 'dir'"
            class="file-item dir-item"
            :style="rowIndent(row.depth)"
            :title="row.path"
            @click="toggleChangeDir('unpushed', row.path)"
          >
            <span class="tree-chevron">
              <ChevronRight v-if="collapsedDirs.unpushed.has(row.path)" :size="12" :stroke-width="2" />
              <ChevronDown v-else :size="12" :stroke-width="2" />
            </span>
            <span class="row-icon tree-icon-folder">
              <Folder v-if="collapsedDirs.unpushed.has(row.path)" :size="16" :stroke-width="1.5" />
              <FolderOpen v-else :size="16" :stroke-width="1.5" />
            </span>
            <span class="file-path">{{ row.name }}</span>
          </div>
          <div
            v-else
            class="file-item"
            :class="{ 'active-file': isActiveFile(row.item.path) }"
            :style="changesView === 'tree' ? rowIndent(row.depth) : undefined"
            @click="openUnpushedDiffTab(row.item)"
            @contextmenu="onFileContext($event, { section: 'unpushed', file: row.item })"
          >
            <span v-if="changesView === 'tree'" class="tree-chevron-space"></span>
            <span class="row-icon row-icon-svg" v-html="fileIconSvg(row.item.path)"></span>
            <span class="file-status" :style="{ color: gitStatusColor(row.item.status) }">{{ row.item.status }}</span>
            <span class="file-path" :title="row.item.origPath ? `${row.item.origPath} → ${row.item.path}` : row.item.path">
              {{ row.name }}
            </span>
          </div>
        </template>
      </div>

      <!-- No changes -->
      <div v-if="!gitStore.status.staged.length && !gitStore.status.unstaged.length && !gitStore.status.conflicted.length" class="empty">
        {{ t('git.noChanges') }}
      </div>

      <!-- Commits -->
      <div class="file-section">
        <div class="section-header">
          <span>{{ t('git.recentCommits') }}</span>
          <div class="view-toggle">
            <button class="view-btn" :class="{ active: commitView === 'list' }" @click="switchToList">{{ t('git.listView') }}</button>
            <button class="view-btn" :class="{ active: commitView === 'graph' }" @click="switchToGraph">{{ t('git.graphView') }}</button>
          </div>
        </div>

        <!-- List view -->
        <template v-if="commitView === 'list'">
          <div v-for="entry in gitStore.logEntries" :key="entry.hash" class="commit-group">
            <div
              class="log-item"
              :class="{ unpushed: unpushedHashes.has(entry.hash) }"
              @click="toggleCommitExpand(entry.hash)"
              @contextmenu="onCommitContext($event, entry)"
              @mouseenter="onCommitEnter(entry, $event)"
              @mouseleave="onCommitLeave"
            >
              <span class="expand-icon"><ChevronDown v-if="expandedCommits.has(entry.hash)" :size="12" :stroke-width="2" /><ChevronRight v-else :size="12" :stroke-width="2" /></span>
              <ArrowUp v-if="unpushedHashes.has(entry.hash)" class="unpushed-icon" :size="12" :stroke-width="2.5" />
              <span class="log-message">{{ entry.message.split('\n')[0] }}</span>
              <span class="log-meta log-author">{{ entry.author }}</span>
              <span class="log-meta">{{ relativeDate(entry.date) }}</span>
            </div>
            <div v-if="expandedCommits.has(entry.hash)" class="commit-files">
              <div v-if="!commitFiles[entry.hash]" class="empty small">{{ t('common.loading') }}</div>
              <div
                v-else
                v-for="file in commitFiles[entry.hash]"
                :key="file.path"
                class="file-item indent"
                @click.stop="openCommitDiffTab(entry.hash, file.path)"
                @contextmenu="onFileContext($event, { section: 'commit', file, hash: entry.hash })"
              >
                <span class="row-icon row-icon-svg" v-html="fileIconSvg(file.path)"></span>
                <span class="file-status" :style="{ color: gitStatusColor(file.status) }">{{ file.status }}</span>
                <span class="file-path" :title="file.path">{{ file.path }}</span>
              </div>
            </div>
          </div>
        </template>

        <!-- Graph view -->
        <template v-if="commitView === 'graph'">
          <div
            ref="graphContainer"
            class="graph-container"
            :class="{ clipped: graphClipped }"
            :style="{ '--graph-width': `${graphWidth}px` }"
          >
            <div
              class="graph-resize drag-x-handle"
              :title="t('git.graphResize')"
              @mousedown="onGraphResizeStart"
              @dblclick="graphMaxWidth = GRAPH_DEFAULT_MAX"
            ></div>
            <!--
              コミットされていない変更（#526）。SourceTree と同じくグラフの先頭に置き、押すと
              作業中の変更のタブを開く。点は HEAD のレーンに白抜きで描く（まだコミットではない）。
              HEAD が先頭の行とは限らない（他のブランチの新しいコミットが上に来る）ので線は引かない。
            -->
            <div v-if="changeCount" class="graph-row working-row" @click="tabStore.addChangesTab()">
              <svg class="graph-svg" :height="ROW_HEIGHT">
                <circle
                  :cx="headColumn * LANE_WIDTH + LANE_WIDTH / 2"
                  :cy="ROW_HEIGHT / 2"
                  :r="DOT_RADIUS"
                  fill="var(--bg-primary)"
                  stroke="var(--text-secondary)"
                  stroke-width="1.5"
                  stroke-dasharray="2 1.5"
                />
              </svg>
              <div class="graph-info">
                <span class="graph-message working-message">{{ t('git.uncommittedChanges') }}</span>
                <span class="graph-meta">{{ t('git.changeCount', { count: changeCount }) }}</span>
              </div>
            </div>
            <div
              v-for="row in graphRows"
              :key="row.hash"
              class="graph-row"
              :class="{ unpushed: unpushedHashes.has(row.hash) }"
              @click="openCommitTab(row.entry)"
              @contextmenu="onCommitContext($event, row.entry)"
              @mouseenter="onCommitEnter(row.entry, $event)"
              @mouseleave="onCommitLeave"
            >
              <svg class="graph-svg" :height="ROW_HEIGHT">
                <!-- Continuation lines -->
                <line
                  v-for="(line, li) in row.lines"
                  :key="'l' + li"
                  :x1="line.fromCol * LANE_WIDTH + LANE_WIDTH / 2"
                  :y1="0"
                  :x2="line.toCol * LANE_WIDTH + LANE_WIDTH / 2"
                  :y2="ROW_HEIGHT"
                  :stroke="line.color"
                  stroke-width="1.5"
                />
                <!-- This commit's own lane (#374): the upper half only when a child above
                     leads into it, the lower half only when the first parent keeps the lane
                     (a parent on another lane gets a merge line, one outside the range a stub). -->
                <line
                  v-if="row.hasChild || row.continuesDown"
                  :x1="row.column * LANE_WIDTH + LANE_WIDTH / 2"
                  :y1="row.hasChild ? 0 : ROW_HEIGHT / 2"
                  :x2="row.column * LANE_WIDTH + LANE_WIDTH / 2"
                  :y2="row.continuesDown ? ROW_HEIGHT : ROW_HEIGHT / 2"
                  :stroke="row.color"
                  stroke-width="1.5"
                />
                <!-- Parents outside the fetched range (#371). Stops short of the row's
                     bottom edge: the freed lane may be taken by an unrelated commit in the
                     next row, and a line reaching the edge would join the two. -->
                <line
                  v-for="(st, si) in row.stubs"
                  :key="'s' + si"
                  :x1="st.fromCol * LANE_WIDTH + LANE_WIDTH / 2"
                  :y1="ROW_HEIGHT / 2"
                  :x2="(st.fromCol + (st.toCol - st.fromCol) * STUB_REACH) * LANE_WIDTH + LANE_WIDTH / 2"
                  :y2="ROW_HEIGHT / 2 + (ROW_HEIGHT / 2) * STUB_REACH"
                  :stroke="st.color"
                  stroke-width="1.5"
                  stroke-dasharray="2 2"
                />
                <!-- Merge lines -->
                <line
                  v-for="(ml, mi) in row.mergeLines"
                  :key="'m' + mi"
                  :x1="ml.fromCol * LANE_WIDTH + LANE_WIDTH / 2"
                  :y1="ROW_HEIGHT / 2"
                  :x2="ml.toCol * LANE_WIDTH + LANE_WIDTH / 2"
                  :y2="ROW_HEIGHT"
                  :stroke="ml.color"
                  stroke-width="1.5"
                />
                <!-- Commit dot -->
                <circle
                  :cx="row.column * LANE_WIDTH + LANE_WIDTH / 2"
                  :cy="ROW_HEIGHT / 2"
                  :r="row.isMerge ? DOT_RADIUS + 1 : DOT_RADIUS"
                  :fill="row.color"
                  :stroke="unpushedHashes.has(row.hash) ? 'var(--text-active)' : 'none'"
                  :stroke-width="unpushedHashes.has(row.hash) ? 1.5 : 0"
                />
              </svg>
              <div class="graph-info">
                <ArrowUp v-if="unpushedHashes.has(row.hash)" class="unpushed-icon" :size="12" :stroke-width="2.5" />
                <span v-if="row.refs" class="graph-refs">{{ row.refs }}</span>
                <span class="graph-message">{{ row.entry.message.split('\n')[0] }}</span>
                <span class="log-meta log-author">{{ row.entry.author }}</span>
                <span class="graph-meta">{{ relativeDate(row.entry.date) }}</span>
              </div>
            </div>
          </div>
        </template>

        <div v-if="!gitStore.logEntries.length" class="empty">{{ t('git.noCommits') }}</div>
        <!-- 自動読み込みの印（#374）。先があるあいだだけ置く。 -->
        <div v-else-if="gitStore.logHasMore" ref="logEnd" class="empty small">{{ t('common.loading') }}</div>
      </div>
    </template>

    <template v-else>
      <div class="empty">{{ t('common.loading') }}</div>
    </template>

    <!-- Commit tooltip -->
    <Teleport to="body">
      <div
        v-if="tooltipCommit"
        ref="tooltipEl"
        class="commit-tooltip popup-surface"
        :style="tooltipStyle"
      >
        <div class="tooltip-meta">{{ tooltipCommit.hash.slice(0, 10) }}</div>
        <div class="tooltip-meta">{{ tooltipCommit.author }} &middot; {{ absoluteDate(tooltipCommit.date) }}</div>
        <div class="tooltip-message">{{ tooltipCommit.message }}</div>
      </div>
    </Teleport>

    <!-- File context menu (CHANGES + CONFLICTS + COMMITS) -->
    <Teleport to="body">
      <div
        v-if="fileCtx"
        ref="fileCtxEl"
        class="panel-ctx-menu commit-file-ctx popup-surface"
        :style="fileCtxStyle"
        @mousedown.stop
      >
        <!-- コンフリクト中のパスに `git diff` を撃つと combined diff が返り、diff タブの
             パーサが読めない。解消はエディタでやるものなので、開く先はファイルだけにする。 -->
        <button v-if="fileCtx.section !== 'conflict'" @click="ctxOpenDiff">{{ t('git.openDiff') }}</button>
        <!-- 未 push の区画の「開く」は作業ツリーのファイル。消したファイルには開く先が無い。 -->
        <button v-if="!(fileCtx.section === 'unpushed' && fileCtx.file.status === 'D')" @click="ctxOpenFile">
          {{ t('git.openFile') }}
        </button>
        <!-- index を動かす操作。コミットの行（コミット配下と未 push の区画）では成立しないので、この節ごと出さない。 -->
        <template v-if="fileCtx.section !== 'commit' && fileCtx.section !== 'unpushed'">
          <div class="ctx-separator" />
          <button v-if="fileCtx.section === 'conflict'" @click="ctxResolve">{{ t('git.resolve') }}</button>
          <button v-else-if="fileCtx.section === 'staged'" @click="ctxUnstage">{{ t('git.unstage') }}</button>
          <template v-else>
            <button @click="ctxStage">{{ t('git.stage') }}</button>
            <button @click="ctxDiscard">{{ t('git.discard') }}</button>
            <button v-if="fileCtx.file.status === '?'" @click="ctxAddToGitignore">{{ t('git.addToGitignore') }}</button>
          </template>
        </template>
        <div class="ctx-separator" />
        <!-- コンフリクト中のファイルは、まず解消するもの。履歴は解消後に落ち着いて見ればよい。 -->
        <button v-if="fileCtx.section !== 'conflict'" @click="ctxOpenHistory">{{ t('git.gitHistory') }}</button>
        <button @click="ctxCopyPath">{{ t('git.copyPath') }}</button>
        <button @click="ctxCopyRelativePath">{{ t('git.copyRelativePath') }}</button>
      </div>
    </Teleport>

    <!-- Commit context menu -->
    <Teleport to="body">
      <div
        v-if="commitCtx"
        ref="commitCtxEl"
        class="panel-ctx-menu commit-file-ctx popup-surface"
        :style="commitCtxStyle"
        @mousedown.stop
      >
        <button @click="ctxCopyHash">{{ t('git.copyHash') }}</button>
        <button @click="ctxCopyShortHash">{{ t('git.copyShortHash') }}</button>
        <button @click="ctxCopyMessage">{{ t('git.copyMessage') }}</button>
        <div class="ctx-separator" />
        <button @click="ctxCreateBranch">{{ t('git.createBranchFromCommit') }}</button>
        <template v-if="commitLink">
          <div class="ctx-separator" />
          <button @click="ctxOpenOnRemote">{{ t('git.openOnProvider', { provider: commitLink.label }) }}</button>
        </template>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.git-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.commit-section {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.commit-input {
  padding: 6px 8px;
  border: 1px solid var(--border);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: 12px;
  font-family: inherit;
  border-radius: 3px;
  outline: none;
  resize: vertical;
  min-height: 36px;
}

.commit-input:focus {
  border-color: var(--accent);
}

.commit-btn {
  padding: 5px 8px;
  border: none;
  background: var(--accent);
  color: var(--on-accent);
  font-size: 12px;
  cursor: pointer;
  border-radius: 3px;
}

.commit-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.sync-info {
  font-size: 11px;
  color: var(--text-secondary);
  text-align: center;
  padding: 2px 0;
}

.op-banner {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 6px;
  padding: 8px;
  border-left: 2px solid var(--git-modify);
  background: var(--bg-tertiary);
}

.op-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.op-actions {
  display: flex;
  gap: 6px;
}

.file-section {
  display: flex;
  flex-direction: column;
}

.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 0;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: var(--text-secondary);
}

.section-action {
  padding: 1px 6px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 10px;
  cursor: pointer;
  border-radius: 2px;
}

.section-action:hover {
  background: var(--tab-hover-bg);
  color: var(--text-primary);
}

.section-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.section-action.icon {
  display: inline-flex;
  align-items: center;
  padding: 2px 4px;
}

/* コミットされていない変更の行（#526）。コミットではないので斜体で分ける。 */
.working-message {
  font-style: italic;
  color: var(--text-secondary);
}

.file-item {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px 4px;
  border-radius: 3px;
  cursor: pointer;
  font-size: 12px;
}

.file-item:hover {
  background: var(--tab-hover-bg);
}

/* 印そのものは theme.css の `.active-file`。この 2 行はカスケードのために要る（scoped の
   `:hover` のほうが詳細度が高く、共有クラスの塗りを上書きしてしまう）。 */
.file-item.active-file,
.file-item.active-file:hover {
  background: var(--active-file-bg);
}


.file-item.indent {
  padding-left: 20px;
}

.file-status {
  font-family: monospace;
  font-size: 11px;
  font-weight: 600;
  width: 12px;
  text-align: center;
  flex-shrink: 0;
}

.file-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}

/* 変更ファイルのツリーのディレクトリの行（#747）。フォルダの色はファイルツリーと同じ accent。 */
.tree-icon-folder {
  color: var(--accent);
}

.file-path.conflict-path {
  color: var(--danger);
  font-weight: 600;
}

.file-action {
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  border-radius: 3px;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0;
  flex-shrink: 0;
}

.file-item:hover .file-action {
  opacity: 1;
}

.file-action:hover {
  background: var(--accent);
  color: var(--on-accent);
}

.file-action.discard:hover {
  background: var(--git-deleted, #f44747);
  color: var(--on-accent);
}

.commit-group {
  display: flex;
  flex-direction: column;
}

.log-item {
  display: flex;
  align-items: baseline;
  gap: 4px;
  padding: 3px 4px;
  font-size: 12px;
  cursor: pointer;
  border-radius: 3px;
}

.log-item:hover {
  background: var(--tab-hover-bg);
}

.log-item.unpushed {
  border-left: 2px solid var(--accent);
  padding-left: 2px;
}

.unpushed-icon {
  color: var(--accent);
  flex-shrink: 0;
}

.expand-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  flex-shrink: 0;
  color: var(--text-secondary);
}

.log-message {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}

.log-meta {
  font-size: 10px;
  color: var(--text-secondary);
  flex-shrink: 0;
  white-space: nowrap;
}

/* 一覧とグラフで共有。長い名前はメッセージより先に場所を取らないよう、幅を絞って省略する。 */
.log-author {
  max-width: 8em;
  overflow: hidden;
  text-overflow: ellipsis;
}

.commit-files {
  display: flex;
  flex-direction: column;
}

.view-toggle {
  display: flex;
  gap: 2px;
}

.view-btn {
  padding: 1px 6px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 10px;
  cursor: pointer;
  border-radius: 2px;
}

.view-btn:hover {
  background: var(--tab-hover-bg);
  color: var(--text-primary);
}

.view-btn.active {
  background: var(--accent);
  color: var(--on-accent);
}

.graph-container {
  position: relative;
  display: flex;
  flex-direction: column;
}

/* Spans every row at the lanes' right edge. `.graph-row.unpushed` shifts its
   own lanes by its 2px border; the handle is wide enough to cover that. */
.graph-resize {
  position: absolute;
  top: 0;
  bottom: 0;
  left: calc(var(--graph-width) - 3px);
  width: 6px;
  z-index: 1;
}

/* Marks the cut so hidden lanes don't read as lines that just stop. One line
   on the handle rather than a border on every row's SVG. */
.graph-container.clipped .graph-resize:not(:hover) {
  background: linear-gradient(var(--border), var(--border)) center / 1px 100% no-repeat;
}

.graph-row {
  display: flex;
  align-items: center;
  height: 24px;
  cursor: pointer;
  border-radius: 3px;
}

.graph-row:hover {
  background: var(--tab-hover-bg);
}

.graph-row.unpushed {
  border-left: 2px solid var(--accent);
}

/* Lanes past `--graph-width` (#371) fall outside the viewport, and an inline
   SVG clips its viewport (`overflow: hidden` in the UA stylesheet). No viewBox,
   so narrowing cuts lanes off instead of scaling them down. */
.graph-svg {
  width: var(--graph-width);
  flex-shrink: 0;
  overflow: hidden;
}

.graph-info {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  padding-right: 4px;
}

.graph-refs {
  font-size: 10px;
  font-weight: 600;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--accent);
  color: var(--on-accent);
  white-space: nowrap;
  flex-shrink: 0;
  max-width: 100px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.graph-message {
  font-size: 12px;
  color: var(--text-primary);
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.graph-meta {
  font-size: 10px;
  color: var(--text-secondary);
  flex-shrink: 0;
  white-space: nowrap;
}

.empty {
  color: var(--text-secondary);
  font-size: 12px;
  text-align: center;
  padding: 16px 0;
}

.no-repo {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 8px;
  align-items: stretch;
}

.no-repo-msg {
  margin: 0;
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.5;
  text-align: center;
}

.init-btn {
  padding: 6px 8px;
  border: none;
  background: var(--accent);
  color: var(--on-accent);
  font-size: 12px;
  cursor: pointer;
  border-radius: 3px;
}

.init-btn:hover:not(:disabled) {
  filter: brightness(1.1);
}

.init-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.empty.small {
  padding: 4px 0;
  font-size: 11px;
}

</style>

<style>
.commit-tooltip {
  position: fixed;
  z-index: 2000;
  max-width: 420px;
  /* A commit message can be longer than the window is tall; the placement keeps
     the top on screen and this drops the tail (the tooltip can't scroll — it is
     pointer-events: none). */
  max-height: calc(100vh - 2 * 8px);
  overflow: hidden;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 8px 10px;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.5);
  pointer-events: none;
  white-space: pre-wrap;
  word-break: break-word;
}

.tooltip-meta {
  font-size: 11px;
  color: var(--text-secondary);
  line-height: 1.4;
}

.tooltip-message {
  font-size: 12px;
  color: var(--text-active);
  margin-top: 4px;
  line-height: 1.5;
}

/* 器は共有の `.panel-ctx-menu`（`theme.css`）。ここに残すのは幅だけ。 */
.commit-file-ctx {
  min-width: 140px;
}
</style>
