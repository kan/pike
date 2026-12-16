<script setup lang="ts">
import { ChevronDown, ChevronRight, Folder, FolderCog, FolderOpen, Loader } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'
import { useActiveFile } from '../../composables/useActiveFile'
import { useAnchoredPopup } from '../../composables/useAnchoredPopup'
import { confirmDialog, infoDialog } from '../../composables/useConfirmDialog'
import { useDragAndDrop } from '../../composables/useDragAndDrop'
import { fileToBase64 } from '../../composables/useImagePaste'
import { useI18n } from '../../i18n'
import { fileIconSvg } from '../../lib/fileIcons'
import { hasMod, isCopyDragModifier } from '../../lib/keys'
import { openPathInTab, openWithDefaultApp } from '../../lib/openFile'
import { useOverlay } from '../../lib/overlay'
import { basename, gitStatusColor, pathSep } from '../../lib/paths'
import {
  type FsEntry,
  fsCopy,
  fsCreateDir,
  fsCreateFile,
  fsDelete,
  fsListDir,
  fsRename,
  fsWriteFileBase64,
} from '../../lib/tauri'
import { useFileTreeStore } from '../../stores/fileTree'
import { useGitStore } from '../../stores/git'
import { useProjectStore } from '../../stores/project'
import { useSearchStore } from '../../stores/search'
import { useSettingsStore } from '../../stores/settings'
import { useSidebarStore } from '../../stores/sidebar'
import { useTabStore } from '../../stores/tabs'
// 監視についての知らせは `WatcherNotice.vue`（#385）が自分で読む。**変更の受け手は
// `stores/fileTree.ts`**（#303）: このパネルは `v-if` でマウントされるので、ここで
// 購読すると別のパネルを見ているあいだ変更が届かない。
import WatcherNotice from '../WatcherNotice.vue'

const { t } = useI18n()
const { activeFilePath, isActiveFile } = useActiveFile()

const projectStore = useProjectStore()
const tabStore = useTabStore()
const settingsStore = useSettingsStore()
const sidebar = useSidebarStore()
const gitStore = useGitStore()
const fileTreeStore = useFileTreeStore()

const panelEl = ref<HTMLElement | null>(null)

function sep(): string {
  return pathSep(projectStore.currentProject?.shell)
}

function join(parent: string, child: string): string {
  const s = sep()
  return parent.endsWith(s) ? parent + child : parent + s + child
}

/** Ctrl+クリック（macOS は Cmd）は、開き直しの設定（#746）に関わらず新しいタブで開く。 */
function onItemClick(node: FlatNode, e: MouseEvent) {
  if (node.entry.isDir) toggleDir(node.path)
  else openFile(node.path, hasMod(e))
}

function toggleDir(path: string) {
  if (fileTreeStore.expanded.has(path)) {
    fileTreeStore.expanded.delete(path)
  } else {
    fileTreeStore.expanded.add(path)
    fileTreeStore.loadDir(path)
  }
  fileTreeStore.saveExpanded()
}

// Precomputed git status map: full path → status string
const gitStatusMap = computed(() => {
  const status = gitStore.status
  const root = projectStore.activeRoot
  if (!status || !root) return new Map<string, string>()
  const s = sep()
  const map = new Map<string, string>()
  for (const list of [status.unstaged, status.staged]) {
    for (const f of list) {
      const full = root + s + f.path.replace(/\//g, s)
      map.set(full, f.status)
      // Propagate to parent directories
      let dir = full
      // biome-ignore lint/suspicious/noAssignInExpressions: intentional assign-in-while for directory traversal
      while ((dir = dir.substring(0, dir.lastIndexOf(s))).length > root.length) {
        if (!map.has(dir)) map.set(dir, f.status)
      }
    }
  }
  return map
})

async function openFile(path: string, inNewTab = false) {
  fileTreeStore.selectedPath = path
  await openPathInTab({ path, reuse: inNewTab ? false : undefined })
}

function openInNewTab() {
  const path = ctxMenu.value?.path
  closeCtxMenu()
  if (path) void openFile(path, true)
}

// Context menu
const ctxMenu = ref<{ path: string; isDir: boolean; ignored: boolean } | null>(null)
// 手前に浮くものは数える（#396。ブラウザのタブの子 webview を隠すため）。
useOverlay(() => ctxMenu.value !== null)
const {
  style: ctxMenuStyle,
  placeAt: placeCtxMenu,
  reset: resetCtxMenu,
} = useAnchoredPopup(useTemplateRef<HTMLElement>('ctxMenuEl'))
const renaming = ref<string | null>(null)
const renameValue = ref('')
const creating = ref<{ parentPath: string; type: 'file' | 'dir' } | null>(null)
const createValue = ref('')

async function onContextMenu(e: MouseEvent, path: string, isDir: boolean, ignored: boolean) {
  e.preventDefault()
  resetCtxMenu()
  ctxMenu.value = { path, isDir, ignored }
  // Measure before placing (#204): this menu has up to eight items, so near the
  // bottom of a short window it used to run off the screen.
  await placeCtxMenu({ x: e.clientX, y: e.clientY })
  window.addEventListener('mousedown', closeCtxMenu, { once: true })
}

function closeCtxMenu() {
  ctxMenu.value = null
  resetCtxMenu()
}

/** OS に開かせる。フォルダはエクスプローラー、ファイルは関連付けられたアプリ（実行形式は確認を挟む、#362）。 */
function openInOs() {
  const path = ctxMenu.value?.path
  const shell = projectStore.currentProject?.shell
  closeCtxMenu()
  if (path && shell) void openWithDefaultApp(shell, path)
}

function startRename(path: string, isDir: boolean) {
  closeCtxMenu()
  renaming.value = path
  const name = basename(path)
  renameValue.value = name
  nextTick(() => {
    const input = document.querySelector('.rename-input') as HTMLInputElement
    if (!input) return
    input.focus()
    // Select the stem only (exclude the extension), so retyping the name keeps
    // the suffix. A leading dot (dotfiles like `.gitignore`) or directories have
    // no extension to skip → select all. setSelectionRange needs focus first
    // (select() focuses implicitly, setSelectionRange does not).
    const dot = name.lastIndexOf('.')
    if (!isDir && dot > 0) input.setSelectionRange(0, dot)
    else input.select()
  })
}

async function commitRename() {
  if (!renaming.value || !renameValue.value.trim()) {
    renaming.value = null
    return
  }
  const project = projectStore.currentProject
  if (!project) return
  const oldPath = renaming.value
  const s = sep()
  const parentDir = oldPath.substring(0, oldPath.lastIndexOf(s))
  const newPath = parentDir + s + renameValue.value.trim()
  if (newPath !== oldPath) {
    await fsRename(project.shell, oldPath, newPath)
    await fileTreeStore.loadDir(parentDir)
  }
  renaming.value = null
}

async function deleteItem() {
  if (!ctxMenu.value) return
  const project = projectStore.currentProject
  if (!project) return
  const path = ctxMenu.value.path
  const name = basename(path)
  closeCtxMenu()
  if (!(await confirmDialog(t('fileTree.confirmDelete', { name })))) return
  await fsDelete(project.shell, path)
  const s = sep()
  const parentDir = path.substring(0, path.lastIndexOf(s))
  await fileTreeStore.loadDir(parentDir)
}

function startCreate(type: 'file' | 'dir', targetDir?: string) {
  if (!targetDir && ctxMenu.value) {
    targetDir = ctxMenu.value.path
  }
  if (!targetDir) {
    targetDir = projectStore.activeRoot || undefined
  }
  closeCtxMenu()
  if (!targetDir) return
  if (!fileTreeStore.expanded.has(targetDir)) {
    fileTreeStore.expanded.add(targetDir)
    fileTreeStore.loadDir(targetDir)
  }
  creating.value = { parentPath: targetDir, type }
  createValue.value = ''
  nextTick(() => {
    const input = document.querySelector('.create-input') as HTMLInputElement
    input?.focus()
  })
}

function startCreateAtRoot(type: 'file' | 'dir') {
  startCreate(type, projectStore.activeRoot || undefined)
}

async function commitCreate() {
  if (!creating.value || !createValue.value.trim()) {
    creating.value = null
    return
  }
  const project = projectStore.currentProject
  if (!project) return
  const s = sep()
  const newPath = creating.value.parentPath + s + createValue.value.trim()
  const isFile = creating.value.type === 'file'
  try {
    if (isFile) {
      await fsCreateFile(project.shell, newPath)
    } else {
      await fsCreateDir(project.shell, newPath)
    }
    await fileTreeStore.loadDir(creating.value.parentPath)
    if (isFile) {
      tabStore.addEditorTab({ path: newPath })
    }
  } catch (err) {
    await confirmDialog(String(err))
  }
  creating.value = null
}

/**
 * そのフォルダの中だけを検索する状態で検索パネルを開く（#376）。範囲は検索ストアが持ち、
 * パネルが入力欄にフォーカスを移す（`Ctrl+Shift+F` と同じ `requestOpen` の経路）。
 *
 * **除外ディレクトリ（`node_modules` 等）とその配下には出さない**（`isUnderIgnored`）。rg はそこを起点に渡しても
 * `.gitignore` の判定で中身を落とすことがあり（`node_modules/vue` は 0 件、その下の
 * `dist` を渡すと当たる。実測）、押しても当たらない項目になる。
 */
function searchInFolder() {
  const path = ctxMenu.value?.path
  closeCtxMenu()
  if (!path) return
  const searchStore = useSearchStore()
  searchStore.setScope(path)
  searchStore.requestOpen(null)
  sidebar.openPanel('search')
}

function showGitHistory() {
  if (!ctxMenu.value) return
  const filePath = ctxMenu.value.path
  closeCtxMenu()
  // 相対化は `addHistoryTab` が root を見て行う（絶対のまま渡してよい）。
  tabStore.addHistoryTab({ filePath, root: projectStore.activeRoot })
}

function relativePath(absPath: string): string {
  const s = sep()
  const root = projectStore.activeRoot
  return absPath.startsWith(root + s) ? absPath.slice(root.length + s.length) : absPath
}

function copyRelativePath() {
  if (!ctxMenu.value) return
  const rel = relativePath(ctxMenu.value.path)
  navigator.clipboard.writeText(rel)
  closeCtxMenu()
}

// Drag & Drop
const {
  dragId: dragPath,
  dragOverTarget: dropTarget,
  startDrag: onDragStart,
  resetDrag: onDragEnd,
} = useDragAndDrop<string>('all')

function onDragOver(e: DragEvent, path: string, isDir: boolean, ignored: boolean) {
  if (ignored) return // no drops into ignored dirs
  const s = sep()
  const targetDir = isDir ? path : path.substring(0, path.lastIndexOf(s))
  const external = !dragPath.value && !!e.dataTransfer?.types.includes('Files')
  if (dragPath.value) {
    // Prevent dropping a directory into itself or its descendants
    if (targetDir === dragPath.value || targetDir.startsWith(dragPath.value + s)) return
  } else if (!external) {
    return
  }
  e.preventDefault()
  dropTarget.value = targetDir
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = external || isCopyDragModifier(e) ? 'copy' : 'move'
  }
}

function onDragLeave() {
  dropTarget.value = null
}

// The filler under the last row drops into the project root.
const rootDropActive = computed(() => dropTarget.value === projectStore.activeRoot)
const onRootDragOver = (e: DragEvent) => onDragOver(e, projectStore.activeRoot, true, false)
const onRootDrop = (e: DragEvent) => onDrop(e, projectStore.activeRoot, true)

/** Does an entry named `name` already exist directly under `dir`? */
async function destExists(shell: Parameters<typeof fsListDir>[0], dir: string, name: string): Promise<boolean> {
  try {
    const entries = await fsListDir(shell, dir)
    return entries.some((en) => en.name === name)
  } catch {
    return false
  }
}

async function onDrop(e: DragEvent, path: string, isDir: boolean) {
  e.preventDefault()
  const source = dragPath.value
  const isCopy = isCopyDragModifier(e)
  // The DataTransfer is neutered after the first await, so snapshot the external
  // files synchronously (kind/getAsFile/webkitGetAsEntry must run during the event).
  const dropped: { file: File; isDir: boolean }[] = []
  if (!source && e.dataTransfer) {
    const items = e.dataTransfer.items
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (it.kind !== 'file') continue
      const entry = it.webkitGetAsEntry?.()
      const file = it.getAsFile()
      if (file) dropped.push({ file, isDir: !!entry?.isDirectory })
    }
  }
  onDragEnd()

  const project = projectStore.currentProject
  if (!project) return
  const s = sep()
  const targetDir = isDir ? path : path.substring(0, path.lastIndexOf(s))

  // External files dropped from the OS (Explorer etc.) → copy into the target dir.
  if (!source) {
    if (dropped.length) await copyExternalFiles(project.shell, targetDir, dropped)
    return
  }

  const name = basename(source)
  const dest = targetDir + s + name
  if (source === dest) return

  if (await destExists(project.shell, targetDir, name)) {
    if (!(await confirmDialog(t('fileTree.confirmOverwrite', { name })))) return
  }

  try {
    if (isCopy) {
      await fsCopy(project.shell, source, dest)
    } else {
      await fsRename(project.shell, source, dest)
    }
    const sourceDir = source.substring(0, source.lastIndexOf(s))
    await Promise.all([fileTreeStore.loadDir(sourceDir), fileTreeStore.loadDir(targetDir)])
  } catch (err) {
    confirmDialog(String(err))
  }
}

/** Copy externally-dropped files into `targetDir` by content (confirm overwrites). */
async function copyExternalFiles(
  shell: Parameters<typeof fsListDir>[0],
  targetDir: string,
  files: { file: File; isDir: boolean }[],
) {
  const s = sep()
  const skippedDirs: string[] = []
  let copied = false
  for (const { file, isDir } of files) {
    if (isDir) {
      skippedDirs.push(file.name)
      continue
    }
    if (await destExists(shell, targetDir, file.name)) {
      if (!(await confirmDialog(t('fileTree.confirmOverwrite', { name: file.name })))) continue
    }
    try {
      const base64 = await fileToBase64(file)
      await fsWriteFileBase64(shell, targetDir + s + file.name, base64)
      copied = true
    } catch (err) {
      await confirmDialog(String(err))
    }
  }
  if (copied) await fileTreeStore.loadDir(targetDir)
  if (skippedDirs.length) await infoDialog(t('fileTree.dirDropUnsupported', { names: skippedDirs.join(', ') }))
}

const refreshing = ref(false)

async function refresh() {
  const root = projectStore.activeRoot
  if (!root) return
  refreshing.value = true
  const minDelay = new Promise((r) => setTimeout(r, 300))
  try {
    fileTreeStore.invalidateCollapsed()
    const paths = [...fileTreeStore.expanded]
    await Promise.all([...paths.map((p) => fileTreeStore.loadDir(p)), minDelay])
  } finally {
    refreshing.value = false
  }
}

interface FlatNode {
  entry: FsEntry
  path: string
  depth: number
}

const flatNodes = computed((): FlatNode[] => {
  const root = projectStore.activeRoot
  if (!root) return []
  const result: FlatNode[] = []

  function walk(parentPath: string, depth: number) {
    const children = fileTreeStore.tree[parentPath]
    if (!children) return
    for (const entry of children) {
      const path = join(parentPath, entry.name)
      result.push({ entry, path, depth })
      // `IGNORED_DIRS` のディレクトリも展開して中を見られる（#303）。監視・検索・タスク
      // 検出の対象外であることは変わらないので、開いているあいだの変更は自動で反映されない。
      if (entry.isDir && fileTreeStore.expanded.has(path)) {
        walk(path, depth + 1)
      }
    }
  }

  walk(root, 0)
  return result
})

watch(
  () => projectStore.currentProject?.id,
  () => fileTreeStore.initTree(),
)
watch(
  () => sidebar.isVisible('files'),
  (shown) => {
    if (shown && projectStore.currentProject) {
      fileTreeStore.ensureInit()
    }
  },
)

// 開いているファイルへツリーを追従させる。**判定は `useActiveFile` に一本化する**
// （#274）: ここが独自に `kind === 'editor'` を見ていたころは、行に付く印（あちらは
// プレビューや diff も対象）と選択がずれていた。
//
// **選択するだけでなく開く。** 深いところにあるファイルは親が畳まれていると行そのものが
// 描かれず、選択もスクロールも見えない（VSCode の `explorer.autoReveal` と同じ挙動に
// 揃える）。既に開いていればディスクは読まない。
watch(activeFilePath, () => {
  if (!sidebar.isVisible('files')) return
  void revealActiveFile()
})

function scrollToSelected() {
  if (!fileTreeStore.selectedPath || !panelEl.value) return
  const el = panelEl.value.querySelector('.tree-item.selected')
  if (el) {
    el.scrollIntoView({ block: 'nearest' })
  }
}

/** ツリーを `path` まで開いて選び、見える位置まで送る。追従も依頼もここを通る。 */
async function reveal(path: string | null) {
  if (!path) return
  if (await fileTreeStore.revealFile(path)) nextTick(() => scrollToSelected())
}

const revealActiveFile = () => reveal(activeFilePath.value)

/**
 * 他のパネルからの「ここを出しておいて」を消化する（#407）。**依頼のほうが、開いている
 * ファイルへの追従より優先**: 人が今そこへ行きたいと言った結果なので、`revealActiveFile`
 * に上書きされては意味が無い。**先に消す**ので 1 回だけ効く。
 */
async function takePendingReveal(): Promise<boolean> {
  const path = fileTreeStore.pendingReveal
  if (!path) return false
  fileTreeStore.pendingReveal = null
  await reveal(path)
  return true
}

// 消化する場所は 2 つ。頼まれた時点でパネルが無ければマウント直後に、**もう開いていれば
// watch で**受ける（#749。左右のサイドバーに分けると、頼む側の検索パネルとこのパネルが
// 同時に開いていられる）。どちらも `takePendingReveal` が null に戻すので、二重には動かない。
watch(
  () => fileTreeStore.pendingReveal,
  (path) => {
    if (path && sidebar.isVisible('files') && projectStore.currentProject) void takePendingReveal()
  },
)
onMounted(async () => {
  if (sidebar.isVisible('files') && projectStore.currentProject) {
    fileTreeStore.ensureInit()
    if (await takePendingReveal()) return
    if (activeFilePath.value) {
      await revealActiveFile()
    } else {
      nextTick(() => {
        const scrollEl = panelEl.value?.parentElement
        if (scrollEl) scrollEl.scrollTop = fileTreeStore.scrollTop
      })
    }
  }
})

onBeforeUnmount(() => {
  const scrollEl = panelEl.value?.parentElement
  if (scrollEl) {
    fileTreeStore.scrollTop = scrollEl.scrollTop
  }
})

defineExpose({ refresh, refreshing, startCreateAtRoot })
</script>

<template>
  <div class="filetree-panel" ref="panelEl" data-testid="files-panel">
    <div v-if="!projectStore.currentProject" class="empty">{{ t('fileTree.noProject') }}</div>
    <template v-else>
      <!-- 監視についての知らせ（#385）。出すかどうかも中身も部品側が決める。 -->
      <WatcherNotice />
      <!-- Create input at root level -->
      <div
        v-if="creating && creating.parentPath === projectStore.activeRoot"
        class="tree-item"
        :style="{ paddingLeft: '4px' }"
      >
        <span class="tree-chevron-space"></span>
        <span v-if="creating.type === 'dir'" class="row-icon tree-icon-folder"><Folder :size="16" :stroke-width="1.5" /></span>
        <span v-else class="tree-chevron-space"></span>
        <input
          class="create-input"
          v-model="createValue"
          :placeholder="creating.type === 'file' ? t('fileTree.newFile') : t('fileTree.newFolder')"
          @keydown.enter="commitCreate"
          @keydown.esc="creating = null"
          @blur="commitCreate"
        />
      </div>
      <template v-for="node in flatNodes" :key="node.path">
        <div
          v-if="renaming === node.path"
          class="tree-item"
          :style="{ paddingLeft: (node.depth * 16 + 4) + 'px' }"
        >
          <span class="tree-chevron-space"></span>
          <input
            class="rename-input"
            v-model="renameValue"
            @keydown.enter="commitRename"
            @keydown.esc="renaming = null"
            @blur="commitRename"
          />
        </div>
        <div
          v-else
          class="tree-item"
          :class="{ 'drop-target': dropTarget === node.path, selected: fileTreeStore.selectedPath === node.path, 'active-file': isActiveFile(node.path), ignored: node.entry.ignored, gitignored: node.entry.gitignored }"
          :style="{ paddingLeft: (node.depth * 16 + 4) + 'px' }"
          :draggable="!node.entry.ignored"
          @click="onItemClick(node, $event)"
          @contextmenu="onContextMenu($event, node.path, node.entry.isDir, node.entry.ignored)"
          @dragstart="onDragStart($event, node.path)"
          @dragover="onDragOver($event, node.path, node.entry.isDir, node.entry.ignored)"
          @dragleave="onDragLeave"
          @dragend="onDragEnd"
          @drop="onDrop($event, node.path, node.entry.isDir)"
        >
          <span v-if="node.entry.isDir" class="tree-chevron">
            <Loader v-if="fileTreeStore.loading.has(node.path)" :size="12" :stroke-width="2" class="spinning" />
            <ChevronDown v-else-if="fileTreeStore.expanded.has(node.path)" :size="12" :stroke-width="2" />
            <ChevronRight v-else :size="12" :stroke-width="2" />
          </span>
          <span v-else class="tree-chevron-space"></span>
          <span v-if="node.entry.isDir" class="row-icon tree-icon-folder">
            <FolderCog v-if="node.entry.ignored" :size="16" :stroke-width="1.5" />
            <FolderOpen v-else-if="fileTreeStore.expanded.has(node.path)" :size="16" :stroke-width="1.5" />
            <Folder v-else :size="16" :stroke-width="1.5" />
          </span>
          <span v-else class="row-icon row-icon-svg" v-html="fileIconSvg(node.entry.name)"></span>
          <span class="tree-name" :style="!node.entry.ignored && gitStatusMap.has(node.path) ? { color: gitStatusColor(gitStatusMap.get(node.path)!) } : undefined">{{ node.entry.name }}</span>
        </div>
        <!-- Create input inside this directory -->
        <div
          v-if="creating && creating.parentPath === node.path && node.entry.isDir"
          class="tree-item"
          :style="{ paddingLeft: ((node.depth + 1) * 16 + 4) + 'px' }"
        >
          <span class="tree-chevron-space"></span>
          <span v-if="creating.type === 'dir'" class="row-icon tree-icon-folder"><Folder :size="16" :stroke-width="1.5" /></span>
          <span v-else class="tree-chevron-space"></span>
          <input
            class="create-input"
            v-model="createValue"
            :placeholder="creating.type === 'file' ? t('fileTree.newFile') : t('fileTree.newFolder')"
            @keydown.enter="commitCreate"
            @keydown.esc="creating = null"
            @blur="commitCreate"
          />
        </div>
      </template>
      <div v-if="!flatNodes.length" class="empty">{{ t('fileTree.empty') }}</div>

      <!-- The tree renders only the root's children, so a drop below the last
           row had nothing to land on: the window-level guard swallowed it and
           the file silently went nowhere. This filler takes the leftover space
           and drops into the project root. -->
      <div
        class="tree-root-drop"
        :class="{ 'drop-target': rootDropActive }"
        @dragover="onRootDragOver"
        @dragleave="onDragLeave"
        @drop="onRootDrop"
      ></div>

      <!-- Context menu -->
      <Teleport to="body">
        <div v-if="ctxMenu" ref="ctxMenuEl" class="panel-ctx-menu tree-ctx-menu popup-surface" :style="ctxMenuStyle" @mousedown.stop>
          <!-- ignored dirs: copy path / Explorer only, mutating actions stay off -->
          <template v-if="ctxMenu.ignored">
            <button @click="copyRelativePath()">{{ t('fileTree.copyPath') }}</button>
            <button @click="openInOs()">{{ t('fileTree.openInExplorer') }}</button>
          </template>
          <template v-else>
            <template v-if="ctxMenu.isDir">
              <button @click="startCreate('file')">{{ t('fileTree.newFile') }}</button>
              <button @click="startCreate('dir')">{{ t('fileTree.newFolder') }}</button>
              <button v-if="!fileTreeStore.isUnderIgnored(ctxMenu.path)" @click="searchInFolder()">
                {{ t('fileTree.searchInFolder') }}
              </button>
              <div class="ctx-separator"></div>
            </template>
            <!-- 普通のクリックが新しいタブで開く設定では同じ操作になるので出さない（#746） -->
            <template v-else-if="settingsStore.editorOpenIn === 'reuse'">
              <button @click="openInNewTab()">{{ t('fileTree.openInNewTab') }}</button>
              <div class="ctx-separator"></div>
            </template>
            <button @click="copyRelativePath()">{{ t('fileTree.copyPath') }}</button>
            <button @click="startRename(ctxMenu.path, ctxMenu.isDir)">{{ t('fileTree.rename') }}</button>
            <button @click="deleteItem()">{{ t('fileTree.delete') }}</button>
            <button v-if="!ctxMenu.isDir" @click="showGitHistory()">{{ t('fileTree.gitHistory') }}</button>
            <button @click="openInOs()">
              {{ ctxMenu.isDir ? t('fileTree.openInExplorer') : t('common.openWithDefaultApp') }}
            </button>
          </template>
        </div>
      </Teleport>

    </template>
  </div>
</template>

<style scoped>
.filetree-panel {
  display: flex;
  flex-direction: column;
  /* Fill the sidebar's scroll area so the space below the tree belongs to the
     panel (and to .tree-root-drop) rather than to the container. */
  min-height: 100%;
}

/* Drop zone for the project root: the space under the last row. The 24px floor
   keeps a strip at the very bottom of the scroll, so the root is still reachable
   once the tree overflows. */
.tree-root-drop {
  flex: 1;
  min-height: 24px;
}

.tree-item {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px;
  cursor: pointer;
  font-size: 12px;
  border-radius: 3px;
  white-space: nowrap;
}

.tree-item:hover,
.tree-item.selected {
  background: var(--tab-hover-bg);
}

/* 印そのものは theme.css の `.active-file`。**この 2 行はカスケードのために要る**:
   `.tree-item.selected` と `.tree-item:hover` は scoped の属性が付くぶん詳細度が高く、
   共有クラスの塗りを上書きしてしまう。同じ詳細度で後に置いて塗りを保つ（色は共有の変数の
   まま。`selected` は別の状態なので、見た目も別のままにする）。 */
.tree-item.active-file,
.tree-item.active-file:hover {
  background: var(--active-file-bg);
}

/* 開閉の三角とその空き枠は共有の `.tree-chevron` / `.tree-chevron-space`（`theme.css`）。 */

/* アイコンの枠は共有の `.row-icon`（`theme.css`）。ここに残すのは、ファイルツリー固有の
   色分けだけ。 */
.tree-icon-folder {
  color: var(--accent);
}

.spinning {
  animation: spin 1s linear infinite;
}

.tree-name {
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-primary);
}

/* `IGNORED_DIRS` のディレクトリ。淡色のまま展開できる（#303）ので、cursor は
   他の行と同じ pointer。歯車付きのアイコンが「監視も検索もしない場所」の印。 */
.tree-item.ignored .tree-name,
.tree-item.ignored .tree-icon-folder {
  color: var(--text-secondary);
  opacity: 0.6;
}

/* gitignore されたエントリ（ファイル / 展開可能なディレクトリ）。VS Code に倣い
   グレーの淡色で示し、untracked の緑と色相で区別する。ディレクトリは chevron 付きで
   展開できる点も IGNORED_DIRS との違い。 */
.tree-item.gitignored .tree-name,
.tree-item.gitignored .tree-icon-folder {
  color: var(--git-ignored);
}
.tree-item.gitignored .tree-name,
.tree-item.gitignored .row-icon-svg,
.tree-item.gitignored .tree-icon-folder {
  opacity: 0.6;
}

.tree-item.drop-target,
.tree-root-drop.drop-target {
  background: rgba(0, 122, 204, 0.15);
  outline: 1px dashed var(--accent);
  outline-offset: -1px;
}

.rename-input,
.create-input {
  flex: 1;
  min-width: 0;
  padding: 1px 4px;
  border: 1px solid var(--accent);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: 12px;
  border-radius: 2px;
  outline: none;
}

.empty {
  color: var(--text-secondary);
  font-size: 12px;
  text-align: center;
  padding: 16px 0;
}
</style>

<style>
/* 器は共有の `.panel-ctx-menu`（`theme.css`）。ここに残すのは幅だけ。 */
.tree-ctx-menu {
  min-width: 120px;
}
</style>
