import { getCurrentWindow } from '@tauri-apps/api/window'
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { confirmDialog, confirmWithOption, infoDialog } from '../composables/useConfirmDialog'
import { ptyRouter } from '../composables/usePtyRouter'
import { locale, t } from '../i18n'
import { restoreCommandFor } from '../lib/agents'
import { normalizeRemoteUrl } from '../lib/gitRemote'
import { HOST_PLATFORMS, hostDefaultShell, isHostPlatform, isMacHost } from '../lib/host'
import { type BusyState, editorPathsToCheck, ptyIdsToProbe, releasableProjectIds } from '../lib/idleRelease'
import { openablePathForShell, stripTrailingSep } from '../lib/paths'
import { portableBase } from '../lib/portable'
import {
  baseForPlatform,
  isProjectPlatform,
  isSameOrUnder,
  joinBase,
  type ProjectBase,
  type ProjectPlatform,
  relativeToBase,
  rootKey,
} from '../lib/projectPaths'
import { moveProjectStorage, PROJECT_ID_LIST_KEY, PROJECT_KEY_PREFIX, replaceProjectId } from '../lib/projectStorage'
import { moveByKey } from '../lib/reorder'
import { menuActions } from '../lib/shortcuts'
import { loadJson, pushRecent, saveJson } from '../lib/storage'
import { stableKey } from '../lib/syncMerge'
import {
  focusProjectWindow,
  fsDirsExist,
  gitRemoteUrls,
  menusRefresh,
  openProjectWindow,
  projectAddOpen,
  projectCreate,
  projectDelete,
  projectGet,
  projectGetLast,
  projectGroupsList,
  projectGroupsSave,
  projectHeldElsewhere,
  projectList,
  projectMoveToWindow,
  projectRename,
  projectSetParked,
  projectTakeMoved,
  projectTransientBind,
  projectTransientCreate,
  projectTransientDrop,
  projectTransientGet,
  projectUpdate,
  ptyBusyStates,
  ptyResume,
  type WindowSession,
  waitPathsWaiting,
  windowRestore,
} from '../lib/tauri'
import { exportTerminalScreen } from '../lib/terminalHandoff'
import { ephemeralWindow, globalMode, isMainWindow } from '../lib/window'
import type { DeletedProject, ProjectConfig, SyncedProject } from '../types/project'
import { buildShell, isUnsavedEditor, quoteArg, type ShellType, shellId, shellToPlatform } from '../types/tab'
import { useCiStore } from './ci'
import { useDiagnosticsStore } from './diagnostics'
import { useIssuesStore } from './issues'
import { useSearchStore } from './search'
import { useSettingsStore } from './settings'
import { useStatusMessageStore } from './statusMessage'
import { type MovedProject, useTabStore } from './tabs'
import { useTaskStore } from './tasks'

/** How `openProject` places a project. */
type OpenMode = 'switch' | 'window' | 'focusOrSwitch'

/** 同期の結果を手元に反映したときに何が起きたか（#403。設定画面の報告に使う）。 */
export interface SyncApplyResult {
  created: number
  updated: number
  /** 他のマシンで消されたので、ここでも消したもの。 */
  removed: number
  /** このマシンでは作れない（基準のディレクトリや WSL の distro が無い）もの。 */
  unresolvable: number
  /** 同期で remote URL が変わったもの（呼び出し側が手元の origin をそろえる）。 */
  remoteChanged: RemoteChange[]
}

/** `rejoinProject` の結果（#463）。 */
export type RejoinResult = 'ok' | 'held' | 'stale'

/** 同期で remote URL が変わったプロジェクト（`SyncApplyResult.remoteChanged`）。 */
export interface RemoteChange {
  id: string
  root: string
  shell: ShellType
  url: string
}

/** 同期で結果の値にそろえるプロジェクトのフィールド（置き場所の platform / path は含めない）。 */
const SYNCED_FIELDS = [
  'name',
  'color',
  'icon',
  'group',
  'remoteUrl',
  'golangciCommand',
  'order',
] as const satisfies readonly (keyof ProjectConfig)[]

export const useProjectStore = defineStore('project', () => {
  const projects = ref<ProjectConfig[]>([])
  const groups = ref<string[]>([])
  const currentProject = ref<ProjectConfig | null>(null)
  const showSwitcher = ref(false)
  const showQuickOpen = ref(false)

  // The directory this window opened without registering it (#230). Deliberately
  // kept out of `projects`, which is the registered list and drives the panel,
  // the switcher, the jump list and the sync push — leaving it out is what makes
  // all of those skip it, rather than each of them testing a flag.
  const transientProject = ref<ProjectConfig | null>(null)
  const isTransient = computed(() => !!transientProject.value && currentProject.value?.id === transientProject.value.id)

  /** A project by id, registered or transient. */
  function findProject(id: string): ProjectConfig | null {
    return (
      projects.value.find((p) => p.id === id) ?? (transientProject.value?.id === id ? transientProject.value : null)
    )
  }

  // The git worktree the file tree / git / search / tasks / docker / editor
  // surfaces currently reference. `null` means the project's main root. Reset
  // whenever the project changes; switching worktrees is window-scoped and not
  // persisted.
  const activeWorktreeRoot = ref<string | null>(null)
  // Single source of truth for "which root do root-relative operations use".
  // Always a string (empty only when no project is open), so callers never need
  // their own `?? project.root` fallback — any remaining `project.root` read for
  // a root-relative operation is a bug that forgot to follow the worktree.
  // 末尾の区切りはここで落とす（#303）。root は `/home/kan/proj/` の形で登録されている
  // ことがあり、そのままだと `root + sep + name` で作ったパスと OS 由来のパスが一致せず、
  // ファイルツリーの自動更新が root 直下だけ効かなかった。理由は `stripTrailingSep`。
  const activeRoot = computed<string>(() =>
    stripTrailingSep(activeWorktreeRoot.value ?? currentProject.value?.root ?? ''),
  )

  /**
   * このウィンドウが持っているプロジェクトの id（#264）。**並びはここで決まり、以後
   * 変わらない**: 開いた順に足し、手放すまで残す。タブバーのチップがこの順なので、
   * 切り替えるたびに並びが動くと狙って押せなくなる。
   *
   * **タブを 1 つも持たないものも入る。** 前回の保持を復元しただけのものと、開いたまま
   * タブを作らなかった・全部閉じたもの（#301）。**起動時にタブまで作らない**のは、
   * タブの中身が常にマウントされる＝作った瞬間にその数だけシェルが立ち上がるため。
   * 切り替えたときに通常のセッション復元が走る（`switchProject` は「タブが無ければ
   * 復元する」なので、そのまま乗る）。
   *
   * **手放す入口は ✕（`releaseProject`）だけに保つこと（#301）。** ウィンドウを閉じると
   * Rust 側の `Destroyed` がそのウィンドウの `window_projects` を drain し、ここにある
   * ぶんが `last_project.txt` ごと消える。登録せずに開いたディレクトリ（#230）なら一覧にも
   * 残らないので戻る手段が無い。だから**タブが尽きたことを理由にウィンドウを閉じない**
   * （`Mod+W` が最後の 1 枚の次の打鍵で閉じていたのが #301 の症状）。閉じてよいかを
   * 決めるのは `App.vue` の `tabs.length` の watcher 1 箇所で、ウィンドウを閉じる操作
   * （✕ / `Mod+Shift+W` / トレイ）で保持が終わるのは仕様どおり。
   */
  const heldIds = ref<string[]>([])

  // タブを持ったものと、**いま見せているもの**を末尾に足す。**消すのは手放したときだけ**
  // （`forgetHeld`）で、タブが 0 になっても並びは保つ。
  //
  // 見せているものを足すのは、**タブを 1 つも持たないプロジェクトも保持するため**（#301）。
  // `switchProject` は `lastSession` も `pinnedTabs` も空ならタブを作らないので、タブを
  // 持ったものだけを見ていると、そこから別のプロジェクトへ移った時点で保持から外れる。
  //
  // **一時プロジェクト（#230）は入れない。** あれは切り替えると破棄されるので、
  // 「戻ってきたらそのままある」ものだけを並べる一覧とは意味が合わない
  // （出るのに戻れない、という食い違いになる）。
  watch(
    () => [...useTabStore().projectIdsWithTabs, currentProject.value?.id],
    (ids) => {
      for (const id of ids) {
        if (id && id !== transientProject.value?.id && !heldIds.value.includes(id)) {
          heldIds.value.push(id)
        }
      }
    },
    { immediate: true },
  )

  function forgetHeld(id: string) {
    heldIds.value = heldIds.value.filter((held) => held !== id)
  }

  /**
   * 保持しているプロジェクトを手放す（#264）。プロジェクトパネルの電源ボタンと、
   * タブバーのチップの ✕ が共有する。
   *
   * **タブがあるときだけ確認する。** 復元待ち（起動時に覚えただけで、まだタブを作って
   * いない）のものは動いているものが無いので、「実行中のプロセスも終了します」と聞くのは
   * 嘘になる。その場合は覚えているのをやめるだけ。
   */
  async function releaseProject(id: string): Promise<void> {
    if (useTabStore().hasTabsFor(id)) {
      const name = findProject(id)?.name ?? id
      if (!(await confirmDialog(t('project.confirmRelease', { name })))) return
    }
    const before = [...heldIds.value]
    if (await closeAndForget(id)) offerUndoRelease(before, [id])
  }

  /** 外したあと「元に戻す」を押せる時間（#752）。通知を出しておく時間と同じ。 */
  const UNDO_RELEASE_MS = 10_000

  /**
   * 外した直後に、ステータスバーへ「元に戻す」付きの通知を出す（#752）。まとめて外したときも
   * 1 回で全部を戻す。`before` は外す前の保持の並び（戻す位置に使う）。
   *
   * **戻るのは保持の一覧の位置まで**（ピン留めは外しても消していないので、そのまま効く）。
   * タブとプロセスは閉じたあとなので、戻したものは復元待ち（タブを持たない保持）になり、
   * 次に切り替えたときにセッションの復元が走る。
   */
  function offerUndoRelease(before: string[], removed: string[]) {
    if (removed.length === 0) return
    const text =
      removed.length === 1
        ? t('project.released', { name: findProject(removed[0])?.name ?? removed[0] })
        : t('project.releasedMany', { count: removed.length })
    useStatusMessageStore().show({
      text,
      durationMs: UNDO_RELEASE_MS,
      action: { label: t('project.undoRelease'), run: () => void restoreHeld(before, removed) },
    })
  }

  /**
   * 外したものを保持へ戻す（#752）。**外す前の並びでの位置へ戻す**: `before` の並びを基準に、
   * 今も保持しているものと戻すものを並べ、そのあとに外したあとで増えたものを続ける。
   * 外したあとで削除されたもの、保持し直したもの、**別のウィンドウが開いたもの**は戻さない
   * （戻すと同じプロジェクトを 2 つのウィンドウが持ち、両方でセッションが動く）。問い合わせに
   * 失敗したら何も戻さない（安全側）。
   */
  async function restoreHeld(before: string[], removed: string[]) {
    const candidates = removed.filter((id) => findProject(id) && !heldIds.value.includes(id))
    if (candidates.length === 0) return
    const elsewhere = await projectHeldElsewhere(candidates).catch(() => null)
    if (!elsewhere) return
    // 問い合わせのあいだにこのウィンドウで保持し直したものも外して、ここで数え直す。
    const held = new Set(heldIds.value)
    const back = new Set(candidates.filter((id) => !elsewhere.includes(id) && !held.has(id)))
    if (back.size === 0) return
    heldIds.value = [
      ...before.filter((id) => held.has(id) || back.has(id)),
      ...heldIds.value.filter((id) => !before.includes(id)),
    ]
  }

  /**
   * タブを閉じて保持から外す（1 件ずつの解除と一括解除の共有部）。タブを閉じるのを断られたら
   * 保持に残す。`confirmBusy` は `closeProjectTabs` へそのまま渡す。
   */
  async function closeAndForget(id: string, opts?: { confirmBusy?: boolean }): Promise<boolean> {
    const tabStore = useTabStore()
    if (tabStore.hasTabsFor(id) && !(await tabStore.closeProjectTabs(id, opts))) return false
    forgetHeld(id)
    return true
  }

  /** 一括解除（`releaseIdleProjects` / `releaseOtherProjects`）が走っているあいだ。二重に起こさない。 */
  const releasingBulk = ref(false)

  /**
   * プロセスの動いていない保持中のプロジェクトをまとめて外す（#741）。外すかの判定は
   * `lib/idleRelease.ts` の `releasableProjectIds` が正本で、ここは材料を集めて 1 回だけ聞く。
   *
   * - **判定はこの操作のときだけ行う**（プルダウンを開くたびにはしない）。WSL のターミナルは
   *   1 枚ごとに `wsl.exe` を起こすので、開くたびに走らせると重い
   * - **判定には `ptyBusyStates` を使う**（`ptyIsBusy` ではない）。あちらは判定に失敗すると
   *   「動いていない」と答えるので、動いているプロセスを黙って終了させうる
   * - **今見ているものとピン留めしたものは対象外**（前者は ✕ を出さないのと同じ理由。候補は
   *   `idleReleaseCandidateIds`）
   * - 確認は 1 回で、外すものの一覧を見せる（1 件ずつ聞かない）
   * - **確認のあとにもう一度判定する**（下のコメント）。閉じるときの確認（未保存のエディタ）で
   *   断られたプロジェクトは保持に残す
   */
  async function releaseIdleProjects(): Promise<void> {
    if (releasingBulk.value) return
    releasingBulk.value = true
    const status = useStatusMessageStore()
    try {
      status.show({ text: t('project.releaseIdleChecking'), variant: 'loading' })
      const ids = await findReleasable(idleReleaseCandidateIds.value)
      status.hide()
      if (ids.length === 0) {
        await infoDialog(t('project.releaseIdleNone'))
        return
      }
      const names = ids.map((id) => findProject(id)?.name ?? id)
      if (!(await confirmDialog(t('project.releaseIdleConfirm', { count: ids.length }), names.join('\n')))) return
      // **確認のあいだに変わったものを判定し直す**（コマンドを打ち始めた・編集した・見せる
      // ものに変わった・手放した）。`closeProjectTabs` の確認（1 枚ずつの fail open の判定）に
      // 任せず、同じ厳しさでまとめて 1 回だけ問い合わせる。外せなくなったものは黙って残す。
      const still = await findReleasable(ids.filter((id) => idleReleaseCandidateIds.value.includes(id)))
      await releaseAll(still)
    } finally {
      releasingBulk.value = false
    }
  }

  /**
   * 今見ているものとピン留めしたもの以外を、動いているかに依らずまとめて外す（#753）。
   * 候補は一括解除と同じ `idleReleaseCandidateIds`（ピン留めは「外さない」という意思表示なので残す）。
   *
   * - **動いているものも終了する**ので、確認の一覧で印を付ける（`findRunning`）。判定できなかった
   *   ものも動いている側に数える（安全側に見せる）
   * - 未保存のエディタは、閉じるときに `closeProjectTabs` がプロジェクトごとに聞く（断られたものは
   *   保持に残る）
   * - **`pike --wait` に待たれているエディタがあるものは外さない**（`withoutWaited`）。待たれた
   *   エディタを閉じると、待ちを解いたうえでウィンドウごと閉じる（`closeTabs`）ので、今見ている
   *   ものを含めて全部が消える
   * - **確認のあとにもう一度判定し、確認で「実行中」と見せなかったものが動き始めていたら外さない**
   *   （見せていない印のプロセスを黙って終了させない）
   */
  async function releaseOtherProjects(): Promise<void> {
    if (releasingBulk.value) return
    if (idleReleaseCandidateIds.value.length === 0) return
    releasingBulk.value = true
    const status = useStatusMessageStore()
    try {
      status.show({ text: t('project.releaseIdleChecking'), variant: 'loading' })
      const ids = await withoutWaited(idleReleaseCandidateIds.value)
      const running = await findRunning(ids)
      status.hide()
      if (ids.length === 0) {
        await infoDialog(t('project.releaseOthersNone'))
        return
      }
      const lines = ids.map((id) => {
        const name = findProject(id)?.name ?? id
        return running.has(id) ? t('project.releaseOthersRunning', { name }) : name
      })
      const message =
        running.size > 0
          ? t('project.releaseOthersConfirmRunning', { count: ids.length, running: running.size })
          : t('project.releaseIdleConfirm', { count: ids.length })
      if (!(await confirmDialog(message, lines.join('\n')))) return
      const stillCandidates = ids.filter((id) => idleReleaseCandidateIds.value.includes(id))
      const [nowRunning, notWaited] = await Promise.all([findRunning(stillCandidates), withoutWaited(stillCandidates)])
      await releaseAll(notWaited.filter((id) => running.has(id) || !nowRunning.has(id)))
    } finally {
      releasingBulk.value = false
    }
  }

  /**
   * `ids` のうち、`pike --wait` に待たれているエディタを持たないもの（#753）。問い合わせに
   * 失敗したら、パスを持つエディタがあるものはすべて待たれているものとして外す（安全側。
   * `findReleasable` と同じ扱い）。
   */
  async function withoutWaited(ids: string[]): Promise<string[]> {
    const tabStore = useTabStore()
    const projects = ids.map((id) => ({ id, paths: editorPathsToCheck(tabStore.tabsOfProject(id)) }))
    const all = projects.flatMap((p) => p.paths)
    if (all.length === 0) return [...ids]
    const waiting = await waitPathsWaiting(all).catch(() => null)
    const waited = waiting ? new Set(waiting) : null
    return projects.filter((p) => p.paths.every((path) => waited !== null && !waited.has(path))).map((p) => p.id)
  }

  /**
   * 一括解除の閉じる部分（#741 / #753）。終わったら「元に戻す」を出す（#752）。
   * 確認のあとは `confirmBusy: false` で閉じる（確認は呼び出し側が 1 回で済ませている）。
   */
  async function releaseAll(ids: string[]): Promise<void> {
    const before = [...heldIds.value]
    const released: string[] = []
    for (const id of ids) {
      // 1 件閉じるのを待つあいだにも切り替えられうるので、見せるものになったもの（とピン留めしたもの）は飛ばす。
      if (!idleReleaseCandidateIds.value.includes(id)) continue
      if (await closeAndForget(id, { confirmBusy: false })) released.push(id)
    }
    offerUndoRelease(before, released)
  }

  /**
   * `ids` のうち、プロセスが動いているターミナルを持つもの（#753 の確認の印）。判定できなかった
   * ターミナルと、起動の途中（pty の id がまだ無い）のターミナルも動いている側に数える。
   */
  async function findRunning(ids: string[]): Promise<Set<string>> {
    const tabStore = useTabStore()
    const projects = ids.map((id) => ({ id, tabs: tabStore.tabsOfProject(id) }))
    const ptyIds = ptyIdsToProbe(projects.flatMap((p) => p.tabs))
    const states = ptyIds.length > 0 ? await ptyBusyStates(ptyIds).catch(() => null) : []
    const stateOf = new Map<string, BusyState>(states ? ptyIds.map((id, i) => [id, states[i] ?? 'unknown']) : [])
    const running = new Set<string>()
    for (const { id, tabs } of projects) {
      const busy = tabs.some(
        (tab) =>
          tab.kind === 'terminal' &&
          tab.exitCode == null &&
          !tab.attachId &&
          (!tab.ptyId || stateOf.get(tab.ptyId) !== 'idle'),
      )
      if (busy) running.add(id)
    }
    return running
  }

  /**
   * `ids` のうち外してよいもの（判定は `releasableProjectIds`）。ターミナルの状態と `--wait` の
   * 待ちは、全部のプロジェクトのぶんを 1 回ずつ並べて問い合わせる。
   */
  async function findReleasable(ids: string[]): Promise<string[]> {
    const tabStore = useTabStore()
    const projects = ids.map((id) => ({ id, tabs: tabStore.tabsOfProject(id) }))
    const allTabs = projects.flatMap((p) => p.tabs)
    const ptyIds = ptyIdsToProbe(allTabs)
    const paths = editorPathsToCheck(allTabs)
    const [states, waiting] = await Promise.all([
      ptyIds.length > 0 ? ptyBusyStates(ptyIds).catch(() => null) : Promise.resolve([]),
      paths.length > 0 ? waitPathsWaiting(paths).catch(() => null) : Promise.resolve([]),
    ])
    // 問い合わせごと失敗したら、どのターミナルも判定できなかったものとして扱う（外さない）。
    const ptyStates = new Map<string, BusyState>(states ? ptyIds.map((id, i) => [id, states[i] ?? 'unknown']) : [])
    return releasableProjectIds({ projects, waitingPaths: waiting ? new Set(waiting) : null, ptyStates })
  }

  /**
   * 復元した保持一覧を入れる（#264）。**記録の並びのまま入れる**（#741）。記録には今見せて
   * いるものもその位置で入っている。
   *
   * 入っていなければ先頭に置く（#741 より前の形式の記録）。先頭に置くのは**並びのため**で、
   * 載せる仕事ではない（現在地は上の watch が入れる）。
   */
  function setHeldProjects(ids: string[]) {
    const current = currentProject.value?.id
    const list = [...new Set(ids)]
    heldIds.value = current && !list.includes(current) ? [current, ...list] : list
  }

  /**
   * 保持の並びを入れ替える（#741。プルダウンの行のドラッグ）。並びは `projectSetParked` で
   * Rust へ伝わり、`last_project.txt` に並びのまま書かれるので、再起動しても保たれる。
   */
  function moveHeldProject(moved: string, target: string, side: 'top' | 'bottom') {
    // ピン留めの内と外をまたぐ移動は受けない（表示ではピン留めが先頭に寄るので、またいでも
    // 動いたように見えない）。プルダウンの側もドロップの印を出さない（`canMoveHeld`）。
    if (!canMoveHeld(moved, target)) return
    const next = moveByKey(heldIds.value, (id) => id, moved, target, side)
    if (next !== heldIds.value) heldIds.value = next
  }

  /** `moved` を `target` の隣へ動かせるか。ピン留めの内と外は分ける（#741）。 */
  function canMoveHeld(moved: string, target: string): boolean {
    return isPinnedHeld(moved) === isPinnedHeld(target)
  }

  /**
   * 保持の一覧でピン留めしたプロジェクト（#741）。**ピン留めしたものはプルダウンの先頭に
   * 並び、一括解除（`releaseIdleProjects`）の対象から外れる。** ✕ での 1 件ずつの解除は
   * これまでどおりできる（明示的に押した操作なので止めない）。
   *
   * **マシンごとの localStorage に置き、ウィンドウをまたいで共有する**（プロジェクトの属性で、
   * ウィンドウの状態ではない）。保持していないプロジェクトのピン留めも覚えておき、次に
   * 保持したときに効く。鍵は `PROJECT_ID_LIST_KEY` の表から作る（id の付け替えで移すため）。
   */
  const pinnedHeldIds = ref<string[]>(loadPinnedHeld())

  function loadPinnedHeld(): string[] {
    const raw = loadJson<unknown>(PROJECT_ID_LIST_KEY.heldPinned, [])
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : []
  }

  function isPinnedHeld(id: string): boolean {
    return pinnedHeldIds.value.includes(id)
  }

  function togglePinnedHeld(id: string) {
    pinnedHeldIds.value = isPinnedHeld(id) ? pinnedHeldIds.value.filter((p) => p !== id) : [...pinnedHeldIds.value, id]
    saveJson(PROJECT_ID_LIST_KEY.heldPinned, pinnedHeldIds.value)
  }

  // 他のウィンドウで付け外ししたら読み直す（`storage` は書いたウィンドウ以外にだけ届く）。
  window.addEventListener('storage', (e) => {
    if (e.key === PROJECT_ID_LIST_KEY.heldPinned) pinnedHeldIds.value = loadPinnedHeld()
  })

  /**
   * このウィンドウが持っているプロジェクト（#264）。タブがあるものと、復元待ちのもの。
   * **ピン留めしたものが先頭**（#741）で、その内と外はそれぞれ `heldIds` の並び。引けない id
   * （削除済みなど）は落とす。**表示用**で、Rust へ伝えて記録する並びは `heldIds` のまま
   * （下の `projectSetParked` の watcher）。
   */
  const heldProjects = computed<ProjectConfig[]>(() => {
    const held = heldIds.value.flatMap((id) => findProject(id) ?? [])
    return [...held.filter((p) => isPinnedHeld(p.id)), ...held.filter((p) => !isPinnedHeld(p.id))]
  })

  /** 保持中（＝今は見せていない）プロジェクト。一覧とスイッチャーのバッジが使う。 */
  const parkedProjects = computed<ProjectConfig[]>(() =>
    heldProjects.value.filter((p) => p.id !== currentProject.value?.id),
  )

  const parkedProjectIds = computed(() => parkedProjects.value.map((p) => p.id))

  /** 一括解除の候補（今見ていない、ピン留めしていない保持中のもの。#741）。 */
  const idleReleaseCandidateIds = computed(() => parkedProjectIds.value.filter((id) => !isPinnedHeld(id)))

  /**
   * Shell to route file I/O through — the project's, or this host's default when
   * there is no project (a global window opened by `pike <file>`).
   *
   * **`{ kind: 'powershell' }` を各所に直書きしないこと。** この値は I/O の振り分けだけ
   * でなく `pathSep` にも渡るので、macOS では区切りが `\` になり
   * `/Users/me/notes\img.png` のような名前のファイルを作りに行く。以前は EditorTab /
   * PdfTab / openFile / TabPane の 4 箇所に同じリテラルが散っていて、そのうち 1 つだけが
   * 直された状態だった（PdfTab のコメントは「EditorTab と同じ」と言ったまま食い違った）。
   */
  const shellForIO = computed<ShellType>(() => currentProject.value?.shell ?? hostDefaultShell())

  // Project ids whose `root` is not a directory on this machine (#164): the
  // repository was registered on another machine, moved, or deleted. Populated
  // by `checkRoots`, which the project panel runs when it opens — ids absent
  // from the set are treated as present, so an unchecked list looks normal.
  const missingRoots = ref<Set<string>>(new Set())
  // Each WSL distro in the list costs a `wsl.exe` launch, so a re-check this
  // soon after the last one reuses the previous answer.
  const ROOT_CHECK_TTL_MS = 10_000
  let lastRootCheck = 0
  let rootCheck: Promise<void> | null = null
  /**
   * 最後に終わった probe が調べたプロジェクト。**`missingRoots` に居ないことは、ここに
   * 居て初めて「ある」を意味する**（居なければ、まだ調べていないだけ）。同期や他の
   * ウィンドウで足されたばかりのプロジェクトがそれに当たる。
   */
  let probedIds = new Set<string>()

  let saveTimer: ReturnType<typeof setTimeout> | null = null

  /** 一覧を一度でも読んだか（同期が「空の一覧」を「全部消した」と読まないため、#403）。 */
  let projectsLoaded = false
  let groupsLoaded = false

  async function loadProjects() {
    projects.value = await projectList()
    projectsLoaded = true
  }

  /**
   * 同期（#403）の前に、プロジェクトとグループの一覧が読み込み済みであることを保証する。
   * **読み込み済みなら読み直さない**: 読み直すと `projects` の要素が新しいオブジェクトに
   * 差し替わり、同じ要素を指しているはずの `currentProject` とずれる（自動の同期は数秒ごとに
   * 走りうる）。
   */
  async function ensureListsLoaded() {
    if (!projectsLoaded) await loadProjects()
    if (!groupsLoaded) await loadGroups()
  }

  /** Group projects by what a batched shell probe can answer in one call: one
   *  bucket per WSL distro, one for every host shell (native probes run in
   *  this process and never look at the shell). */
  function byProbeShell<T extends { shell: ShellType }>(list: T[]): T[][] {
    const buckets = new Map<string, T[]>()
    for (const p of list) {
      const key = p.shell.kind === 'wsl' ? shellId(p.shell) : 'host'
      const bucket = buckets.get(key)
      if (bucket) bucket.push(p)
      else buckets.set(key, [p])
    }
    return [...buckets.values()]
  }

  /** Refresh which roots exist, then fill in any origin URL still unknown.
   *  Each WSL distro costs a `wsl.exe` launch per probe, so repeat calls within
   *  `ROOT_CHECK_TTL_MS` reuse the last result unless forced.
   *
   *  A caller that arrives while a probe runs waits for that one instead of
   *  reading a set that is about to be replaced: the list watcher below starts a
   *  probe the moment projects load, which is exactly when a window checks the
   *  root it was handed (#212). A forced call always re-probes — `cloneProject`
   *  needs an answer that postdates the clone. */
  function checkRoots(force = false): Promise<void> {
    if (!force && (rootCheck || Date.now() - lastRootCheck < ROOT_CHECK_TTL_MS)) {
      return rootCheck ?? Promise.resolve()
    }
    lastRootCheck = Date.now()
    const run = probeRoots().finally(() => {
      if (rootCheck === run) rootCheck = null
    })
    rootCheck = run
    return run
  }

  async function probeRoots() {
    const missing = new Set<string>()
    // 調べる相手はここで固定する。待っているあいだに足されたプロジェクトは、この probe の
    // 答えを持たない（`probedIds` に入れない）。
    const targets = [...projects.value]
    await Promise.all(
      byProbeShell(targets).map(async (group) => {
        const flags = await fsDirsExist(
          group[0].shell,
          group.map((p) => p.root),
        ).catch(() => null)
        // A failed probe says nothing about the roots — leave them as present.
        if (!flags) return
        group.forEach((p, i) => {
          if (!flags[i]) missing.add(p.id)
        })
      }),
    )
    missingRoots.value = missing
    probedIds = new Set(targets.map((p) => p.id))
    // Not awaited: it only reads origins of roots that are present, so it can
    // change neither this set nor the URL of a project waiting to be cloned.
    // Whoever is blocked on the answer above should not also wait on git.
    backfillRemotes().catch(() => {})
  }

  /** Read `origin` for every present project that has no stored URL yet, and
   *  save what comes back. Projects registered before Pike started recording
   *  the remote (#164) would otherwise only get one the next time they are
   *  opened, which never happens for the ones already gone from this machine. */
  async function backfillRemotes() {
    const targets = projects.value.filter((p) => !p.remoteUrl && !missingRoots.value.has(p.id))
    if (targets.length === 0) return
    await Promise.all(
      byProbeShell(targets).map(async (group) => {
        const urls = await gitRemoteUrls(
          group[0].shell,
          group.map((p) => p.root),
        ).catch(() => null)
        if (!urls) return
        await Promise.all(
          group.map((p, i) => (urls[i] ? saveProject({ ...p, remoteUrl: urls[i] }).catch(() => {}) : null)),
        )
      }),
    )
  }

  /** Clone a missing project back into place from its stored origin URL. The
   *  clone runs in a terminal tab (like task / compose runs) so credential and
   *  passphrase prompts work, and the tab is kept open on exit so failures stay
   *  readable. When it succeeds `onCloned` runs — the caller already knows what
   *  the user asked for; without one, offer to switch to the project. */
  function cloneProject(id: string, onCloned?: () => void | Promise<void>) {
    const project = projects.value.find((p) => p.id === id)
    if (!project?.remoteUrl) return
    // `git clone` creates the leading directories, so an absolute destination
    // needs no cwd — the terminal starts wherever the shell defaults to.
    const command = `git clone ${quoteArg(project.shell, project.remoteUrl)} ${quoteArg(project.shell, project.root)}`
    useTabStore().runCommandTab(command, undefined, project.shell, {
      title: `clone ${project.name}`,
      keepOnError: true,
      onExit: async (code) => {
        await checkRoots(true).catch(() => {})
        if (code !== 0 || missingRoots.value.has(id)) return
        if (onCloned) {
          await onCloned()
          return
        }
        if (currentProject.value?.id === id) return
        if (await confirmDialog(t('project.cloneDoneSwitch', { name: project.name }))) {
          await switchProject(id)
        }
      },
    })
  }

  /**
   * Put a project in a window, with no questions asked:
   *
   * - `switch`: take over this window.
   * - `window`: give it its own window (the backend focuses one already on it).
   *
   * **`focusOrSwitch` はここには来ない**（`openProject` が自分で解決してから、残りの 2 つに
   * 潰して呼ぶ）。あのモードの意味は `openProject` が持つ 1 箇所だけにしてある: 両方が
   * 解釈を持っていたころは、こちらの分岐が誰からも通らないまま「前に出さない版」の定義として
   * 残り、`placeProject` を直に使う人に #340 を再現させる形になっていた。
   *
   * `openProject` runs this after its check. Calling it directly skips that, so
   * the only caller allowed to is project creation: the root the user just typed
   * may not exist yet and a new project has no origin, which would leave the
   * check refusing to open what was asked for.
   */
  async function placeProject(id: string, mode: Exclude<OpenMode, 'focusOrSwitch'>): Promise<void> {
    if (mode === 'window') {
      await openProjectWindow(id)
      return
    }
    await switchProject(id)
  }

  /** Open a project the user picked from a list. The one entry point for that,
   *  so a root that is not on this machine is offered for cloning (#212)
   *  wherever a project can be chosen. */
  async function openProject(id: string, mode: OpenMode): Promise<void> {
    // A window already showing it proves the root is there, and jumping to it is
    // the whole point of that mode — settle it before checking anything. What is
    // left afterwards is this window, unless a dedicated one was asked for.
    if (mode === 'focusOrSwitch' && (await focusProjectWindow(id))) return
    const open = () => placeProject(id, mode === 'window' ? 'window' : 'switch')
    if (!(await ensureRootPresent(id, open))) return
    // **今いるプロジェクトへは切り替えない（#354）。** `switchProject` は離れる側の後始末を
    // 無条件に行うので、走らせると worktree の選択が main に戻り、検索・問題・タスク・issue の
    // キャッシュも落ちる。**置き場はここ**: 一覧から選ぶ経路（スイッチャー・切替のプルダウン・
    // パネル）が全部ここを通るので、呼び出し側それぞれに写しを置かずに済む。
    //
    // **`switchProject` 側に置けない**: `adoptProject` と clone 後の張り直し（すぐ上の
    // `ensureRootPresent` の `onCloned`）が、**現在地と同じ id で意図的に**呼ぶ。
    // **関数の先頭にも置けない**: `ensureRootPresent` ごと飛ばすと、今いるプロジェクトの
    // root が消えたときに clone を提案できなくなる。
    if (mode === 'switch' && id === currentProject.value?.id) return
    await open()
    // ここまで来た `focusOrSwitch` は「他にウィンドウが無いので**このウィンドウが引き受けた**」
    // （見つかっていれば上の行で return している）。**前に出すところまでがモードの意味**で、
    // 埋めないと「他のウィンドウなら前に出すが、自分のウィンドウなら出さない」という非対称が
    // 残る。#340（通知からのコールドスタートで、あとから出てきた子ウィンドウにフォーカスを
    // 奪われる）は、その穴が表に出た場面。
    //
    // **`open` の中に入れないこと。** あれは clone の完了後（`ensureRootPresent` の
    // `onCloned`）にも走る。clone はターミナルで数分かかりうるので、そこで前に出すと、
    // 別のアプリを使っている利用者からフォーカスを奪う。
    //
    // **このモードはフォーカスを奪うようになった。** 通知由来の経路（`useAgentNotice` は今
    // `'switch'`）が乗り換えると、「見えているものには何もしない」という #265 の方針を
    // 黙って破る。
    if (mode === 'focusOrSwitch') await windowRestore().catch(() => {})
  }

  /**
   * このウィンドウの一覧に無いプロジェクトを、ディスクから 1 件だけ読んで足す（#352）。
   * 別のウィンドウが登録した / 同期で入ったものを Rust から渡されたときに要る。無ければ何もしない。
   */
  async function readMissingProject(id: string) {
    const fresh = await projectGet(id).catch(() => null)
    if (fresh) projects.value = [...projects.value, fresh]
  }

  /** Open a project this window was handed rather than picked: the startup
   *  restore, and the windows the backend opens for the jump list, the tray or a
   *  CLI launch. The offer to clone can only come after the window is showing
   *  the project, so a successful clone reopens it (#212). Kept as one call so
   *  no caller can do the first half and forget the second. */
  async function adoptProject(id: string, opts?: { restoreSession?: boolean }): Promise<void> {
    // An id the registered list doesn't have is either a transient project (#230)
    // the backend made for this window, or a project that vanished. Resolve the
    // former before switching; the root of a directory just opened is there by
    // definition, so the clone offer below doesn't apply to it.
    if (!projects.value.some((p) => p.id === id)) {
      const transient = await projectTransientGet(id).catch(() => null)
      if (transient) {
        // 一時プロジェクトの据え付けと `projectTransientBind` は `switchProject` の持ち物。
        await switchProject(id, { ...opts, transient })
        // Not awaited, for the same reason the clone offer below isn't: the
        // caller's startup sequence must not park on a dialog waiting for a
        // human. Kept in here rather than in the caller so a future adopt path
        // cannot open a directory and silently never ask about it.
        offerToRegisterDirectory().catch(() => {})
        return
      }
      // 一時でもないなら、このウィンドウの一覧が古い（#352）。Rust はディスクから読むので、
      // 別のウィンドウが登録した / 同期で入ったプロジェクトを渡されうる。`applyExternalUpdate`
      // は既にある id しか差し替えないため、足さないと下の `switchProject` が黙って戻る。
      // **全件ではなく 1 件だけ読む**: 一覧の読み直しは `project.json` を全部開くので、
      // 「渡された id が無い」を直すには高すぎる。
      await readMissingProject(id)
    }
    await switchProject(id, opts)
    ensureRootPresent(id, () => void switchProject(id, opts)).catch(() => {})
  }

  /**
   * Decide whether the directory this window opened should become a project
   * (#230, 設定は #286)。
   *
   * 粒度が 2 段ある。**素の「いいえ」はそのディレクトリだけ**を記録して二度と聞かない
   * （switcher の「ディレクトリを開く」も開いた時点で同じ記録をするので、あの経路は
   * ここに来ない）。**「今後は確認しない」を付けたときだけ設定そのもの**を切り替える。
   */
  async function offerToRegisterDirectory(): Promise<void> {
    const project = transientProject.value
    if (!project || !isTransient.value) return
    // 登録できないものを勧めない（#451）。設定が `auto` でも同じ。
    if (!canRegisterRoot(project.root)) return
    const settings = useSettingsStore()
    if (settings.registerDirectory === 'never') return
    if (settings.registerDirectory === 'auto') {
      await registerTransientProject()
      return
    }
    if (settings.skipsRegisterPrompt(project.root)) return
    const { ok, checked } = await confirmWithOption(
      t('project.registerDirectoryConfirm', { root: project.root }),
      t('project.registerDirectoryRemember'),
    )
    if (checked) settings.registerDirectory = ok ? 'auto' : 'never'
    if (ok) await registerTransientProject()
    else settings.rememberTransientRoot(project.root)
  }

  /**
   * 最近開いたディレクトリ（#271）。**マシン全体**で持つ（`localStorage`）: ファイルの
   * 履歴と違い、「どのプロジェクトからでも同じ場所に戻りたい」ものなので、プロジェクトで
   * 分けると用を成さない。同期の対象にもしない（パスはマシンごと）。
   */
  const RECENT_DIRS_KEY = 'pike:recent-dirs'
  const MAX_RECENT_DIRS = 10
  const recentDirs = ref<string[]>(loadJson<string[]>(RECENT_DIRS_KEY, []))

  /**
   * フォルダ選択ダイアログの初期位置（#271）。WSL プロジェクトでは
   * `wsl.localhost` の UNC にして、そのまま WSL の中から選べるようにする。
   * プロジェクトが無ければ既定（＝ダイアログ任せ）。
   */
  function pickerStartDir(): string | undefined {
    const project = currentProject.value
    if (!project) return undefined
    return openablePathForShell(project.shell, project.root)
  }

  function trackRecentDir(path: string) {
    recentDirs.value = pushRecent(recentDirs.value, path, RECENT_DIRS_KEY, MAX_RECENT_DIRS)
  }

  /**
   * 最近開いたファイル（#271）。**プロジェクトごとに分ける**（上のディレクトリとは逆）:
   * 他プロジェクトのファイルが混ざると、パレットで上位に出す意味が無くなる。
   *
   * ディレクトリの履歴と同じくストアが持つ。プロジェクト id を見て読み直す仕掛けは
   * `fileTree` の `expanded` や `tasks` の折り畳みと同じもので、コンポーネント側に
   * 書くと「最近開いたファイル」を読みたい画面が増えるたびに写しが増える。
   */
  const MAX_RECENT_FILES = 20
  const recentFiles = ref<string[]>([])

  function recentFilesKey(): string | null {
    const id = currentProject.value?.id
    return id ? PROJECT_KEY_PREFIX.recentFiles + id : null
  }

  watch(
    () => currentProject.value?.id,
    () => {
      const key = recentFilesKey()
      recentFiles.value = key ? loadJson<string[]>(key, []) : []
    },
    { immediate: true },
  )

  function trackRecentFile(path: string) {
    const key = recentFilesKey()
    if (!key) return
    recentFiles.value = pushRecent(recentFiles.value, path, key, MAX_RECENT_FILES)
  }

  /**
   * Open a directory without registering it (#230): the window behaves like a
   * project window, but nothing is written to disk and the config dies with it.
   *
   * **登録するかは設定に従う（#286）。** 以前は「この操作を選ぶこと自体が答え」とみなして
   * 黙って一時プロジェクトにし、その root を二度と聞かない側へ記録していた。設定に
   * 「確認する」を置いた以上そちらが優先で、実際「確認するのに聞かれない」という形で出た。
   *
   * `alreadyChose` は、呼び出し側が既に登録するかを選ばせている場合（`EditorTab` の
   * ディレクトリ用の 2 択）。そこで聞き直すと、同じことを続けて 2 回聞くことになる。
   */
  async function openDirectory(
    path: string,
    mode?: 'switch' | 'window',
    opts?: { alreadyChose?: boolean },
  ): Promise<void> {
    trackRecentDir(path)
    // 既定は「ここで開く」。ただしプロジェクトを持たないウィンドウは自分がその
    // ディレクトリの入れ物になれないので新しいウィンドウへ。この判断を呼び出し側に
    // 置くと入口ごとに書き写すことになる（実際 1 箇所が `.value` を落として
    // 常に新しいウィンドウを開いていた）。
    const settings = useSettingsStore()
    const target = mode ?? (globalMode.value ? 'window' : 'switch')
    const decided = opts?.alreadyChose === true
    if (!decided && settings.registerDirectory === 'auto' && canRegisterRoot(path)) {
      await openDirectoryAsProject(path, target)
      return
    }
    const config = await projectTransientCreate(path, distroHintFor(path))
    // 呼び出し側で選んだ結果なら、そのディレクトリは以後聞かない側に倒す。
    if (decided) settings.rememberTransientRoot(config.root)
    if (target === 'window') {
      // 新しいウィンドウは自分で adopt して聞くので、ここでは聞かない。
      await openProjectWindow(config.id)
      return
    }
    // 据え付けも `projectTransientBind` も `switchProject` の持ち物（#352。自分で
    // `transientProject` を差し替えると、離れる側の後始末が飛ぶ）。
    if (!(await switchProject(config.id, { transient: config }))) return
    // 聞くかどうかの判断は `offerToRegisterDirectory` の 1 箇所に寄せてある（設定が
    // `never` なら黙って戻る）。**await しない**: CLI の adopt と同じ理由で、開く処理を
    // ダイアログの答えで止めない。
    if (!decided) offerToRegisterDirectory().catch(() => {})
  }

  /**
   * The distro to build a config for `path` under, or null for none.
   *
   * A native WSL path (`/home/...`) carries no distro of its own — the backend
   * can only read one out of a `\\wsl.localhost\<distro>\...` UNC path — so a
   * path that came from inside a WSL project (terminal output, a link) needs the
   * window's own distro passed alongside it. Without this the directory is built
   * as a Windows project and the new window looks for `/home/...` on the C:
   * drive. Windows and UNC paths must not get a hint: it would win over the path.
   */
  function distroHintFor(path: string, from?: ShellType): string | null {
    if (!path.startsWith('/')) return null
    // **渡されたシェルを優先する**（#373）。ターミナルの cwd から登録する経路は、その
    // タブのシェルを知っている。ウィンドウの今のプロジェクトを見るだけだと、グローバル
    // モードの WSL ターミナル（プロジェクトが無い）で distro を取りこぼす。
    const shell = from ?? currentProject.value?.shell
    return shell?.kind === 'wsl' ? shell.distro : null
  }

  /**
   * このウィンドウが登録せずに開いているディレクトリ（#230）の root か（#373）。
   *
   * **`projectForRoot` では引けない。** あちらが見る `projects` は登録済みの一覧で、
   * `transientProject` は意図的にそこから外してある（一覧・同期・ジャンプリストに
   * 出さないため）。ここを通さないと同じ root で 2 つ目の id が生まれ、`placeProject` の
   * 切り替えが「一時プロジェクトから離れる」枝に入って**今開いているタブを全部閉じる**
   * （右クリックしたターミナルごと消える）。`registerTransientProject` なら id を保った
   * まま登録し、タブの持ち主も付け替える。
   */
  function matchesTransient(root: string): boolean {
    const transient = transientProject.value
    return !!transient && isTransient.value && rootKey(transient.root) === rootKey(root)
  }

  /** The registered project whose root is this path, if there is one. */
  function projectForRoot(root: string): ProjectConfig | null {
    const key = rootKey(root)
    return projects.value.find((p) => rootKey(p.root) === key) ?? null
  }

  /**
   * Register a directory as a project and open it. The counterpart to
   * `openDirectory` for someone who already knows they want to keep it — the
   * directory actions an editor tab offers when a path turns out to be one.
   *
   * The config comes from the same backend inference the transient path uses
   * (platform / shell / WSL distro), so a path clicked in terminal output gets
   * the defaults a directory picked in the switcher would get. `placeProject`
   * is the creation entry point: the root was just probed, so there is nothing
   * for `openProject`'s clone check to do.
   *
   * **選んだパスがプロジェクトになるのはここだけ**（#373。そのウィンドウ自身が登録せずに
   * 開いているディレクトリは `registerTransientProject` が受ける。3 つ目の入口を足さない
   * こと）。以前あった「新規プロジェクト」のフォーム 2 つ（パネルとスイッチャー）は、
   * 同じことを 7 項目で聞いていたので落とした。プラットフォーム・シェル・distro は
   * root から推測できるもので、実際この経路が推測している。
   *
   * `from` は、パスの出どころのシェル（ターミナルの cwd から登録する経路）。
   */
  async function openDirectoryAsProject(path: string, mode: 'switch' | 'window', from?: ShellType): Promise<void> {
    const existing = projectForRoot(path)
    if (existing) {
      await openProject(existing.id, mode)
      return
    }
    // ポータブル版で base の外（#451）。**登録せずに開く**: 選んだディレクトリを見られない
    // まま終わらせない。既にこのウィンドウが開いているときと、ターミナルの現在地を登録
    // しようとしたとき（`from`。頼まれたのは登録で、そこを開くことではない）は理由を出すだけ。
    if (!canRegisterRoot(path)) {
      notifyCannotRegister()
      if (!from && !matchesTransient(path)) await openDirectory(path, mode, { alreadyChose: true })
      return
    }
    // **このウィンドウが登録せずに開いているディレクトリなら、それを登録する**（#373。
    // 理由は `matchesTransient` の doc）。**生のパスで先に引く**ので、当たるうちは
    // `projectTransientCreate` の往復ごと省ける。
    if (matchesTransient(path)) {
      await registerTransientProject()
      return
    }
    const config = await projectTransientCreate(path, distroHintFor(path, from))
    // 比べるために作っただけの一時プロジェクトの後始末。**失敗は握り潰す**（もう
    // 無ければそれでよい）ので、その作法を 1 か所に残す。
    const dropConfig = () => projectTransientDrop(config.id).catch(() => {})
    // **正規化した root でもう一度引く。** `rootKey` は区切りと大小を揃えるだけなので、
    // WSL を UNC（`\\wsl.localhost\<distro>\home\…`）で選ぶと登録済みの native な root
    // （`/home/…`）と一致しない。バックエンドは UNC から distro を読んで native に直すので、
    // ここで引き直さないと同じディレクトリを指すエントリが 2 つ `project.json` に残る
    // （フォルダ選択ダイアログは WSL を UNC で返すため、普通の操作で踏む）。同じ理由で、
    // 一時プロジェクトとの突き合わせもここでやり直す。
    if (matchesTransient(config.root)) {
      await dropConfig()
      await registerTransientProject()
      return
    }
    const same = projectForRoot(config.root)
    if (same) {
      await dropConfig()
      await openProject(same.id, mode)
      return
    }
    const stored = { ...config, id: newProjectId(config.id), lastOpened: new Date().toISOString() }
    await dropConfig()
    await addProject(stored)
    useSettingsStore().forgetTransientRoot(stored.root)
    await placeProject(stored.id, mode)
    // **登録したときだけ知らせる**（#373）。名前・色・アイコンを聞かなくなったぶん、
    // 何が起きたかを言わないと「開いただけ」と区別が付かない。既に登録済みだった枝は
    // 普通に開くだけなので出さない（一時プロジェクトの枝は向こうが出す）。
    notifyRegistered(stored.name)
  }

  /**
   * `root` をプロジェクトとして登録できるか（#451）。**ポータブル版は base（実行ファイルの
   * フォルダ）と同じか、その下だけ**。インストール版では常に真。
   *
   * WSL の native パス（`/home/...`）も UNC（`\\wsl.localhost\...`）も base の下には
   * 来ないので、ここで落ちる。登録せずに開くことはできる（#230）。
   *
   * **判定の正本は Rust**（`portable.rs` の `can_register`。`project.json` を書く 1 か所が
   * 同じ条件で断る）。こちらは、断られる前に登録の入口を畳んで理由を出すための写し。
   */
  function canRegisterRoot(root: string): boolean {
    const base = portableBase()
    if (base === null) return true
    // `..` を含むパスは、文字列の上で下に見えても外を指しうる（Rust も同じく断る）。
    if (/(^|[\\/])\.\.?([\\/]|$)/.test(root)) return false
    return isSameOrUnder(base, root, 'windows')
  }

  /** このウィンドウが登録せずに開いているディレクトリを、登録できるか。登録の入口が読む。 */
  const canRegisterTransient = computed(
    () => isTransient.value && transientProject.value !== null && canRegisterRoot(transientProject.value.root),
  )

  function notifyCannotRegister() {
    useStatusMessageStore().show({
      text: t('project.portableOutside', { base: portableBase() ?? '' }),
      variant: 'error',
      durationMs: 8000,
    })
  }

  /**
   * 登録したことの知らせ（#373）。**編集フォームは開かない**: 色やアイコンを付けない人に
   * 閉じる手間が増えるので、直したい人がプロジェクトパネルの鉛筆へ行く形にする。
   */
  function notifyRegistered(name: string) {
    useStatusMessageStore().show({
      text: t('project.registeredHint', { name }),
      variant: 'success',
      durationMs: 6000,
    })
  }

  /**
   * Turn the directory this window opened into a registered project.
   *
   * The id always changes here: `newProjectId` adds a random suffix to the
   * transient slug so it cannot collide with another machine's project (#404).
   * `projectAddOpen` then points `window_projects` at the new id, which is what
   * keeps focus and CLI routing on this window.
   */
  async function registerTransientProject(): Promise<void> {
    const config = transientProject.value
    if (!config || !isTransient.value) return
    if (!canRegisterRoot(config.root)) {
      notifyCannotRegister()
      return
    }
    const stored = { ...config, id: newProjectId(config.id), lastOpened: new Date().toISOString() }
    await addProject(stored)
    await projectTransientDrop(config.id).catch(() => {})
    transientProject.value = null
    // 登録で id が変わるので、開いているタブの持ち主も付け替える（#264）。
    useTabStore().renameProjectOwner(config.id, stored.id)
    currentProject.value = projects.value.find((p) => p.id === stored.id) ?? stored
    useSettingsStore().forgetTransientRoot(stored.root)
    await projectAddOpen(stored.id).catch(() => {})
    await flushSession()
    notifyRegistered(stored.name)
  }

  /**
   * Make sure a project's root is on this machine before it is opened (#212).
   * Projects the sync file brought in (#164) are not cloned here until someone
   * asks for them, so any list of projects can offer one that has no local copy.
   *
   * Returns whether the root is there now. `false` means the caller must not
   * open the project: either there is no origin URL to clone from, or a clone
   * just started and `onCloned` runs once it lands.
   */
  async function ensureRootPresent(id: string, onCloned: () => void | Promise<void>): Promise<boolean> {
    // Read the batched answer rather than probing this one root: every surface
    // that offers a project keeps it fresh (the panel and the switcher refresh
    // on open, the list watcher re-probes on any change), the batch costs one
    // `wsl.exe` launch per distro instead of one per project, and the badge in
    // those lists then cannot disagree with what happens on click.
    //
    // **答えが既にあって「ある」なら、probe を待たずに開く（#441）。** probe は登録済みの
    // 全プロジェクトを調べ、WSL は distro ごとに `wsl.exe` を起こす。TTL（10 秒）が切れた
    // あとの切り替えがそれを毎回待っていたので、WSL が冷えていると、押しても数秒から
    // 最長 30 秒（`run` の上限）何も起きなかった。行き先が Windows のプロジェクトでも、
    // タブを保持したままのプロジェクトでも同じだけ待つ。
    //
    // 取り直しは裏で走らせる（一覧のバッジと次の判定のため）。代償は、最後の probe の
    // あとに root が消えたプロジェクトを 1 度は開いてしまうこと（#212 より前と同じ挙動で、
    // パネルが読み込みに失敗するだけ）。**「無い」と出ているほうは待つ**: clone を
    // 持ちかける前に、いまも無いことを確かめる。**そのプロジェクトの答えがまだ無いあいだ**
    // （起動直後にウィンドウがプロジェクトを渡された場面と、同期で足された直後）も、
    // これまでどおり待つ。
    const probe = checkRoots().catch(() => {})
    if (probedIds.has(id) && !missingRoots.value.has(id)) return true
    await probe
    if (!missingRoots.value.has(id)) return true
    const project = projects.value.find((p) => p.id === id)
    if (!project) return false
    if (!project.remoteUrl) {
      await infoDialog(t('project.missingNoRemote', { name: project.name, root: project.root }))
      return false
    }
    if (await confirmDialog(t('project.cloneConfirm', { name: project.name, url: project.remoteUrl }))) {
      cloneProject(id, onCloned)
    }
    return false
  }

  // --- Project list sync (#164) -------------------------------------------
  // The list rides in the same file as the UI settings but under its own key,
  // because the whole section is not replaced wholesale: a machine publishes the
  // projects it has and leaves every other entry alone, so nobody's list is ever
  // dropped by a machine that has never seen it. What stays local: the real path
  // (only the base-relative part travels), shell, pinned tabs, session, recency,
  // and agent session ids.

  /**
   * この端末で消したプロジェクトの記録（#164）のうち、**同じ id のプロジェクトが手元に無いもの**
   * （#599）。削除は `project.json` ごと消す（`removeProject`）ので、同じ id の実体が手元にあれば、
   * 記録は id を使い回した別のプロジェクトのもの（root もプラットフォームも違う）。
   *
   * **id で記録と照合する箇所はこれを読む**（同期の `deletedHere` と食い違いの判定。`stores/sync.ts`
   * の `dropForeign`）。素の記録で照合すると、生きているプロジェクトを「消した」として他の端末へ
   * 伝える。root と origin で照合する `planSyncedCreate` は素の記録を読む（同じリポジトリの
   * 兄弟エントリを作り直さないための照合で、id は問わない）。
   *
   * 一覧（パネル・スイッチャー）は記録で絞らない。手元にあるものは消していないものだけなので、
   * 絞ると、この食い違いのときに生きているプロジェクトが隠れるだけになる。
   */
  const deletedRecords = computed(() => {
    const live = new Set(projects.value.map((p) => p.id))
    return useSettingsStore().deletedProjects.filter((r) => !live.has(r.id))
  })

  const deletedIds = computed(() => new Set(deletedRecords.value.map((r) => r.id)))

  /**
   * この端末で消したプロジェクトか（`deletedRecords` の id）。**id で「消したか」を問う箇所は
   * すべてこれを読む**（settings ストアには同じ問いの関数を置いていない）。同期のマージは
   * 項目ごとに呼ぶので、毎回一覧を走査せずに集合で引く。
   */
  function isDeletedHere(id: string): boolean {
    return deletedIds.value.has(id)
  }

  /**
   * 最近開いた順の並び（#354）。スイッチャーとプロジェクトパネルの「最近開いた順」が
   * **同じ規則を読む**ための比較関数。
   *
   * **バックエンドの並びに頼らないこと。** `project_list` は `lastOpened` の降順で返すが、
   * それは**読み込んだ時点の順**でしかない。`switchProject` は配列の中の `lastOpened` を
   * 書き換えるだけで並べ替えないので、そのままだと**セッション中どれだけ行き来しても
   * 並びが起動時のまま**になり、いま出てきたプロジェクトが上に来ない。
   *
   * 時刻は固定幅の ISO なので素の比較で足りる（`localeCompare` は要らない）。同じ時刻の
   * とき（同期で入ってきた直後など）は名前で決める: 並びが実行のたびに変わらないほうが、
   * 位置で覚えて押せる。
   */
  function byRecency(a: ProjectConfig, b: ProjectConfig): number {
    if (a.lastOpened !== b.lastOpened) return a.lastOpened < b.lastOpened ? 1 : -1
    return a.name.localeCompare(b.name)
  }

  const recentProjects = computed(() => [...projects.value].sort(byRecency))

  /** Portable form of a project, or null when it cannot be shared: no base set
   *  for its platform, or a root outside that base. */
  function toSynced(project: ProjectConfig, base: ProjectBase): SyncedProject | null {
    const platform = shellToPlatform(project.shell)
    const path = relativeToBase(baseForPlatform(base, platform), project.root, platform)
    if (path === null) return null
    return {
      id: project.id,
      name: project.name,
      platform,
      path,
      color: project.color,
      icon: project.icon,
      group: project.group,
      remoteUrl: project.remoteUrl,
      golangciCommand: project.golangciCommand,
      order: project.order,
    }
  }

  /** Projects that stay on this machine: no base set for their platform, or a
   *  root outside it. Surfaced in settings so the exclusion isn't silent. */
  const unsyncableProjects = computed(() => projects.value.filter((p) => !toSynced(p, useSettingsStore().projectBase)))

  /** 同期する形のプロジェクト（#403。基準のディレクトリの外にあるものは含めない）。 */
  function syncableProjects(): SyncedProject[] {
    const base = useSettingsStore().projectBase
    return projects.value.map((p) => toSynced(p, base)).filter((p): p is SyncedProject => p !== null)
  }

  /**
   * 手元のプロジェクトがどこにあり、どこから clone したものか（同期で入ってきたものが
   * 「既に持っているもの」かを見る鍵）。id は鍵にならない: 別々に登録したマシンごとに 1 つの
   * リポジトリが別の id を持つので、置き場所と origin でも照合する。origin は正規化して比べる
   * （同じリポジトリが `git@host:owner/repo.git` と `https://host/owner/repo` の両方で届く）。
   *
   * **origin は「どのプラットフォームで持っているか」まで覚える**（#404）。同じリポジトリを
   * WSL と Windows の両方へ clone して別々に登録することがあり、origin だけで畳むと 2 つ目の
   * エントリが「既に持っている」と判定されて、他のマシンには片方しか作られない。
   * 照合の当て方は `hasRepo` が持つ。
   */
  interface SeenIdentities {
    roots: Set<string>
    remotes: Map<string, Set<ProjectPlatform>>
  }

  function rememberRemote(seen: SeenIdentities, platform: ProjectPlatform, remote: string) {
    const platforms = seen.remotes.get(remote)
    if (platforms) platforms.add(platform)
    else seen.remotes.set(remote, new Set([platform]))
  }

  /**
   * このリポジトリを手元に持っているか。**`inferred`（落とし先を推測した）ならプラットフォームを
   * 問わない**（#407）: 推測した先は手元の同じリポジトリと別のプラットフォームになりうるので、
   * そろえて比べると「実体の無いパスを指す複製」ができる。名乗れているエントリだけ厳密に見る。
   */
  function hasRepo(seen: SeenIdentities, remote: string, platform: ProjectPlatform, inferred: boolean): boolean {
    const platforms = seen.remotes.get(remote)
    return !!platforms && (inferred || platforms.has(platform))
  }

  function localIdentities(): SeenIdentities {
    const seen: SeenIdentities = { roots: new Set(), remotes: new Map() }
    for (const p of projects.value) {
      seen.roots.add(rootKey(p.root))
      const remote = normalizeRemoteUrl(p.remoteUrl)
      if (remote) rememberRemote(seen, shellToPlatform(p.shell), remote)
    }
    return seen
  }

  type CreatePlan =
    | { kind: 'create'; root: string; key: string; remote: string | null; platform: ProjectPlatform }
    | { kind: 'skip' | 'unresolvable' }

  /**
   * エントリをこのマシンのどこへ作るか（#407）。`baseDir` も返すのは、呼び出し側が同じ
   * `baseForPlatform` を引き直さずに済ませるため（「空でない」の前提を 2 度置かない）。
   *
   * **このホストがそもそも持てないプラットフォームのときだけ、持てるほうへ落とす。** macOS には
   * `windows` / `wsl` の base が無いので、落とさないと Windows で登録したプロジェクトが 1 件も
   * materialize せず、「同期したのに一覧が空のまま」になる（要約に出るのは「このマシンでは
   * 作れない N 件」だけ）。落とす先の候補と順は `lib/host.ts` の `HOST_PLATFORMS`。
   *
   * **持てるのに base を設定していないだけなら落とさない**（null＝作れない）。Windows で
   * WSL の base だけを設定している人に、Windows 側のプロジェクトを WSL の下へ作るのは
   * 「設定していない」という選択を踏み越えることになる。知らない platform（新しい版の Pike が
   * 書いたもの）も同じく落とさず、ファイルに残して知っているマシンに任せる。
   *
   * **落とした先は同期ファイルへ書き戻らない**（`platform` は `CREATE_ONLY_FIELDS`）ので、
   * 各マシンが自分の流儀で解決するだけで、値がマシン間で行き来しない。
   */
  interface CreateTarget {
    platform: ProjectPlatform
    baseDir: string
    /** 落とし先を推測したか（エントリが名乗るプラットフォームをこのホストが持てなかった）。 */
    inferred: boolean
  }

  function resolveCreatePlatform(entry: SyncedProject, base: ProjectBase): CreateTarget | null {
    // WSL は distro が決まっていないと native パスを解決できない。
    const baseDirOf = (p: ProjectPlatform) => (p !== 'wsl' || base.wslDistro ? baseForPlatform(base, p) : '')
    if (!isProjectPlatform(entry.platform)) return null
    if (isHostPlatform(entry.platform)) {
      const baseDir = baseDirOf(entry.platform)
      return baseDir ? { platform: entry.platform, baseDir, inferred: false } : null
    }
    for (const platform of HOST_PLATFORMS) {
      const baseDir = baseDirOf(platform)
      if (baseDir) return { platform, baseDir, inferred: true }
    }
    return null
  }

  /**
   * 手元に無い同期のエントリを、このマシンで作るか（#403）。**反映（`applySyncedProjects`）と
   * インポートの一覧（`creatableSyncedIds`）がこの 1 つを読む**: 片方だけ判定を足すと、
   * 一覧に「取り込める」と出たものが黙って作られない、またはその逆が起きる。
   * 重複の判定と削除の判定を並べて持つのも同じ理由（どちらかだけ直すと、複製か復活が出る）。
   * 副作用は持たない（消した記録を外すのは作ると決めた呼び出し側）。
   */
  function planSyncedCreate(entry: SyncedProject, seen: SeenIdentities): CreatePlan {
    const settings = useSettingsStore()
    const base = settings.projectBase
    // このマシンで消したもの（削除の記録がある）が結果にあるのは、衝突やインポートで「残す」を
    // 選んだときなので、作り直す（記録を外すのは呼び出し側）。
    const target = resolveCreatePlatform(entry, base)
    // このマシンでは置き場所を決められない。エントリはファイルに残り、決められるマシンが作る。
    if (!target) return { kind: 'unresolvable' }
    const { platform, baseDir, inferred } = target
    const root = joinBase(baseDir, entry.path, platform)
    const key = rootKey(root)
    if (seen.roots.has(key)) return { kind: 'skip' }
    const remote = normalizeRemoteUrl(entry.remoteUrl)
    if (remote && hasRepo(seen, remote, platform, inferred)) return { kind: 'skip' }
    // A sibling entry for a repository deleted here (another machine's id for the
    // same checkout) is recognised by where it lands and what it clones from.
    // そのエントリ自身の記録は数えない（上で作り直すと決めたもの）。
    // origin での照合の軸は `hasRepo` と同じ（記録にプラットフォームが無い古いものは問わない）。
    // **プラットフォームの比較を先に置く**: `normalizeRemoteUrl` は正規表現と `URL` の構築を
    // 含むので、記録の数だけ回るここでは安い側から短絡させる。
    const sameRepo = (h: DeletedProject) =>
      (inferred || (h.platform ?? platform) === platform) && normalizeRemoteUrl(h.remoteUrl) === remote
    const deleted = settings.deletedProjects.some(
      (h) => h.id !== entry.id && ((h.root && rootKey(h.root) === key) || (remote && sameRepo(h))),
    )
    return deleted ? { kind: 'skip' } : { kind: 'create', root, key, remote, platform }
  }

  /**
   * 同期のエントリのうち、手元に無く、このマシンで作られるものの id（インポートの一覧が、
   * 取り込んでも何も起きない行を出さないために使う）。同じリポジトリのエントリが 2 つあれば、
   * 反映と同じく先のものだけ。
   */
  function creatableSyncedIds(entries: SyncedProject[]): Set<string> {
    const seen = localIdentities()
    const ids = new Set(projects.value.map((p) => p.id))
    const out = new Set<string>()
    for (const entry of entries) {
      if (ids.has(entry.id)) continue
      const plan = planSyncedCreate(entry, seen)
      if (plan.kind !== 'create') continue
      out.add(entry.id)
      seen.roots.add(plan.key)
      if (plan.remote) rememberRemote(seen, plan.platform, plan.remote)
    }
    return out
  }

  /**
   * 同期のマージの結果（#403）を手元に反映する。**決めるのはマージの側**で、ここは言われた
   * 状態に合わせるだけ。
   *
   * **変えるのは、マージに使った手元（`before`）から結果が変わったところだけ。** 同期の
   * 最中（同期ファイルの読み込みを待つあいだ）に利用者が変えたものを、開始時点の値で
   * 巻き戻さないため。
   *
   * - `before` にあるもの（このマシンから出したもの）は、結果で変わったフィールドだけを
   *   そろえる。結果に無ければ、他のマシンで消されたのでここでも消す
   * - 手元にあるが `before` に無いもの（base の外にあって同期しない）には触らない
   * - 手元に無いものは、このマシンの基準のディレクトリの下に作る。作れない（基準が無い、
   *   WSL の distro が無い）ものと、同じリポジトリを別の id で既に持っているものは作らない。
   *   どちらもファイルには残る（同期の側がこのマシンの「追っていない」ものとして据え置く）
   * - このマシンで消したもの（削除の記録）が結果にあるのは、衝突やインポートで「残す」を
   *   選んだときだけなので、記録を外して作り直す
   * - remote URL が変わったものは `remoteChanged` で返す（手元の origin をそろえるのは
   *   呼び出し側。git のストアを読むとストアの依存が循環する）
   */
  async function applySyncedProjects(
    target: { projects: SyncedProject[]; groups: string[] },
    before: { projects: SyncedProject[]; groups: string[] },
  ): Promise<SyncApplyResult> {
    const result: SyncApplyResult = { created: 0, updated: 0, removed: 0, unresolvable: 0, remoteChanged: [] }
    const settings = useSettingsStore()
    const base = settings.projectBase
    const entries = target.projects
    const published = new Map(before.projects.map((p) => [p.id, p]))
    // 書き換える元はディスクから読み直す（他のウィンドウが更新したセッションを、このウィンドウの
    // 古い写しで巻き戻さないため）。**`projects` には代入しない**: 要素が新しいオブジェクトに
    // 差し替わり、`currentProject` とずれる。書いたものは `saveProject` が 1 件ずつ差し替える。
    const fresh = await projectList()
    const known = new Map(fresh.map((p) => [p.id, p]))
    // 作ったものも鍵に足していく（同じリポジトリのエントリが 2 つあれば先のものだけ作る）。
    const seen = localIdentities()
    // Patches to known projects go out together at the end: a shared order (#203)
    // touches every project in a reordered group.
    const patched: ProjectConfig[] = []
    for (const entry of entries) {
      // このウィンドウで開いているものはメモリの写しが最新（セッションの書き出しは遅れて届く）。
      const local = currentProject.value?.id === entry.id ? currentProject.value : known.get(entry.id)
      if (local) {
        const prev = published.get(entry.id)
        if (!prev) continue
        // 置き場所（platform / path）は作るときにだけ使う（`lib/syncFormat.ts` の
        // `CREATE_ONLY_FIELDS`）。残りは、結果で変わったフィールドだけをそろえる。
        const changed = SYNCED_FIELDS.filter((f) => entry[f] !== prev[f] && entry[f] !== local[f])
        if (changed.length > 0) {
          const config: ProjectConfig = { ...local, ...Object.fromEntries(changed.map((f) => [f, entry[f]])) }
          patched.push(config)
          if (changed.includes('remoteUrl') && config.remoteUrl && !missingRoots.value.has(config.id)) {
            result.remoteChanged.push({ id: config.id, root: config.root, shell: config.shell, url: config.remoteUrl })
          }
        }
        continue
      }
      const plan = planSyncedCreate(entry, seen)
      if (plan.kind === 'unresolvable') result.unresolvable++
      if (plan.kind !== 'create') continue
      const { root, key, remote, platform } = plan
      // 衝突で「残す」を選んだ（手元で消していた）もの。記録を外して作り直す。
      if (isDeletedHere(entry.id)) settings.forgetDeletedProject(entry.id, platform, root)
      await addProject({
        id: entry.id,
        name: entry.name,
        root,
        // 同期ファイルはプラットフォームしか持たないので、シェルはこのマシンの
        // 流儀で決める（`unix` はローカルのログインシェル 1 つしかない）。
        // **`entry.platform` ではなく解決した先**（#407）: macOS で Windows のエントリを
        // 受けたとき、そのまま渡すと動かない PowerShell のプロジェクトができる。
        shell: buildShell(platform, base.wslDistro, settings.defaultWindowsShellKind()),
        pinnedTabs: [],
        lastOpened: new Date().toISOString(),
        color: entry.color,
        icon: entry.icon,
        group: entry.group,
        remoteUrl: entry.remoteUrl,
        golangciCommand: entry.golangciCommand,
        order: entry.order,
      }).catch(() => {})
      seen.roots.add(key)
      if (remote) rememberRemote(seen, platform, remote)
      result.created++
    }
    result.updated = patched.length
    await Promise.all(patched.map((config) => saveProject(config).catch(() => {})))
    // 他のマシンで消されたもの。タブの後始末で断られたら残る（次の同期でまた出て行く）。
    const kept = new Set(entries.map((e) => e.id))
    for (const p of [...projects.value]) {
      if (!published.has(p.id) || kept.has(p.id)) continue
      await removeProject(p.id).catch(() => {})
      if (!projects.value.some((q) => q.id === p.id)) result.removed++
    }
    // グループは結果の一覧と順にそろえる。プロジェクトが参照しているのに一覧に無いものは
    // 後ろへ足す（`loadGroups` と同じ扱い）。**同期の最中に手元で変えていたら触らない**
    // （開始時点の一覧で巻き戻さない。次の同期で手元の変更として出て行く）。
    const beforeGroups = stableKey(before.groups)
    if (stableKey(target.groups) !== beforeGroups && stableKey(groups.value) === beforeGroups) {
      const referenced = projects.value.map((p) => p.group?.trim()).filter((g): g is string => !!g)
      groups.value = [...new Set([...target.groups, ...referenced])]
      await persistGroups()
    }
    if (result.created > 0) await checkRoots(true)
    return result
  }

  // Keep `missingRoots` owned by the store rather than by whoever happens to
  // render the list: any change to the set of roots re-probes, so every entry
  // point (panel, switcher) sees the same answer. Keyed on id+root only, so
  // recency and session writes don't re-probe.
  watch(
    () => projects.value.map((p) => `${p.id} ${p.root}`).join('\n'),
    () => {
      checkRoots(true).catch(() => {})
    },
  )

  // Rebuild the taskbar jump list (#160) and system-tray menu (#161) whenever a
  // menu-relevant field changes: the project set, a name/root edit, recency
  // order, the UI locale (label language), or the visible shell list (#240 —
  // both menus offer a terminal per shell, and WSL entries only appear once
  // detection has run). Keyed on exactly those fields so ~1s-debounced
  // session-flush writes — which mutate `lastSession` on objects that also live
  // in `projects` — do NOT trigger a refresh: Vue's per-property tracking never
  // re-runs this getter for `lastSession`. Both are single per-process OS
  // resources (Rust dedups the jump list by signature), so refreshing from any
  // window is enough. Best-effort, Windows-only; each persists from the last
  // run so a failed refresh just goes slightly stale.
  watch(
    () =>
      JSON.stringify([
        locale.value,
        projects.value.map((p) => [p.id, p.name, p.root, p.lastOpened]),
        useSettingsStore().menuShells,
        // キーのプリセット（#261）。メニューのアクセラレータは割り当ての表から引くので、
        // 切り替えたら張り直さないと macOS のメニューだけ古いキーを出し続ける。
        useSettingsStore().shortcutPreset,
      ]),
    () => {
      menusRefresh(locale.value, useSettingsStore().menuShells, menuActions()).catch(() => {})
    },
    // **macOS では初回が要る（#254）。** あちらのメニューは起動時には空で、これが
    // 埋める唯一の経路。グローバルモードのウィンドウは `loadProjects()` を呼ばず、
    // locale もシェル一覧も localStorage から読み終わっているので、これが無いと
    // キーが 1 つも無いメニューバーのまま座り続ける。
    //
    // **mac 以外では走らせない。** あちらの `appmenu::refresh` は何もしないスタブなのに、
    // `menus_refresh` は毎回**全プロジェクトの `project.json` を読み直す**（このマシンは
    // 40 件）。復元するウィンドウの枚数だけ、起動直後のいちばん混む時間帯に空振りする。
    { immediate: isMacHost },
  )

  // 保持しているプロジェクトを backend に伝える（#264）。ジャンプリスト / トレイ /
  // `pike <dir>` の解決はあちらで行われるので、伝えないと保持中のプロジェクトを開く
  // たびに新しいウィンドウができ、同じリポジトリでエージェントが二重に動く。
  // 監視する値をそのまま使う（id は slug なので空白を含まない）。タブが動くたびに
  // `heldProjects` は新しい配列になるので、配列を直接 watch すると中身が同じでも発火する。
  //
  // **送る並びは `heldIds` のまま**（`heldProjects` の表示の並びではない。#741）。あちらは
  // ピン留めを先頭に寄せているので、それを記録すると、再起動のあとにピン留めを外しても元の
  // 位置へ戻らない。ピン留めはウィンドウをまたいで共有するので、付け外しのたびに他の
  // ウィンドウの記録まで書き換わることにもなる。
  watch(
    () => heldIds.value.filter((id) => findProject(id)).join(' '),
    (key) => {
      // 復元待ちのぶんも含める。含めないと、`pike <そのパス>` が新しいウィンドウを開いて
      // しまい、このウィンドウが覚えている意味が無くなる。
      projectSetParked(key ? key.split(' ') : []).catch(() => {})
    },
  )

  async function loadGroups() {
    try {
      const stored = await projectGroupsList()
      const set = new Set(stored)
      let added = false
      for (const p of projects.value) {
        const g = p.group?.trim()
        if (g && !set.has(g)) {
          stored.push(g)
          set.add(g)
          added = true
        }
      }
      groups.value = stored
      groupsLoaded = true
      if (added) await persistGroups()
    } catch {
      groups.value = []
    }
  }

  async function persistGroups() {
    try {
      await projectGroupsSave(groups.value)
    } catch {
      // best-effort
    }
  }

  async function addGroup(name: string) {
    const trimmed = name.trim()
    if (!trimmed) return
    if (groups.value.includes(trimmed)) return
    groups.value = [...groups.value, trimmed]
    await persistGroups()
  }

  async function renameGroup(oldName: string, newName: string) {
    const trimmed = newName.trim()
    if (!trimmed || trimmed === oldName) return
    if (groups.value.includes(trimmed)) {
      // merge into existing group
      groups.value = groups.value.filter((g) => g !== oldName)
    } else {
      groups.value = groups.value.map((g) => (g === oldName ? trimmed : g))
    }
    await persistGroups()
    const targets = projects.value.filter((p) => p.group === oldName)
    await Promise.all(targets.map((p) => saveProject({ ...p, group: trimmed })))
  }

  async function removeGroup(name: string) {
    groups.value = groups.value.filter((g) => g !== name)
    await persistGroups()
    const targets = projects.value.filter((p) => p.group === name)
    await Promise.all(targets.map((p) => saveProject({ ...p, group: undefined })))
  }

  async function setProjectGroup(projectId: string, group: string | undefined) {
    const project = projects.value.find((p) => p.id === projectId)
    if (!project) return
    const normalized = group?.trim() ? group.trim() : undefined
    if (project.group === normalized) return
    // The manual position belongs to the group it was set in (#203): carrying it
    // over would drop the project into the middle of the new one. Without an
    // order it lands at the end, where the drop happened.
    await saveProject({ ...project, group: normalized, order: undefined })
    if (normalized) await addGroup(normalized)
  }

  /** Put the groups in this order (#203). The array order IS the stored order,
   *  so reordering is just a rewrite of groups.json. */
  async function reorderGroups(ordered: string[]) {
    // Keep any group the caller did not mention (another window may have added
    // one since the panel rendered) instead of dropping it from the file.
    const rest = groups.value.filter((g) => !ordered.includes(g))
    const next = [...ordered, ...rest]
    // The sync pull calls this on every launch with the shared order, which is
    // usually the order already on disk.
    if (next.length === groups.value.length && next.every((g, i) => g === groups.value[i])) return
    groups.value = next
    await persistGroups()
  }

  /**
   * Assign `order` 0..n-1 along `orderedIds`, optionally moving them all into
   * `group` (#203). Only projects whose stored values actually change are
   * written: each save is a whole-object `project_update` plus a cross-window
   * broadcast, so a drag that shifts one row should not rewrite the group.
   */
  async function reorderProjects(orderedIds: string[], group: string | undefined) {
    const normalized = group?.trim() ? group.trim() : undefined
    const writes: ProjectConfig[] = []
    orderedIds.forEach((id, index) => {
      const project = projects.value.find((p) => p.id === id)
      if (!project) return
      if (project.order === index && project.group === normalized) return
      writes.push({ ...project, order: index, group: normalized })
    })
    // Parallel like renameGroup/removeGroup: an insertion at the top shifts the
    // whole group, and each write is its own file.
    await Promise.all(writes.map((config) => saveProject(config)))
    if (normalized) await addGroup(normalized)
  }

  /**
   * 前回のセッションを復元する（`last_project.txt` の 1 行につき 1 ウィンドウ、#264）。
   *
   * `focus` を渡すと、**復元で開いた子ウィンドウが出そろってから**そのプロジェクトを前に
   * 出す（通知からのコールドスタート、#334 / #340）。子ウィンドウは表示のたびにフォーカスを
   * 取るので、先に前へ出しても後から出てきたものに奪われる。
   *
   * **順序をこの関数の中に閉じてあるのは、半分だけ呼んで後半を忘れられないようにするため**
   * （`adoptProject` と同じ理由）。待ち合わせの handle を返す形にすると、2 人目の呼び出し元が
   * 待ち忘れても型検査も lint も通り、症状は #340 と同じ「コールドスタートのときだけ
   * フォーカスが当たらない」になる。
   *
   * **前に出すところは await しない。** main の mount の続き（listener の登録・`initCliOpen`）を
   * 子ウィンドウの生成で止めない（`isElevated` と同じ扱い）。`focus` が
   * 無ければ待つものも無い。
   */
  async function restoreLastProject(focus?: string): Promise<void> {
    await loadProjects()
    // 同期（#403）は起動時に読まない。いつ同期するかは同期の調停役（`stores/sync.ts`）が決める。
    // 消してから各ウィンドウに書き直させる、はもう要らない（#264）。書き込みは生きて
    // いるウィンドウからの全量書き直しなので、古い行は最初の `project_add_open` で消える。
    const sessions = await projectGetLast().catch(() => [] as WindowSession[])
    const known = (id: string) => projects.value.some((p) => p.id === id)
    // 復元で開いた子ウィンドウ。1 枚ずつ待たない（生成は Rust 側でどのみち直列化される）ので、
    // 入るのは「開き終わった」Promise。落ちた 1 枚が下の待ち合わせを壊さないよう、失敗は
    // ここで潰してある。
    let opened: Promise<void>[] = []
    if (sessions.length > 0) {
      // Main window opens the first window's project, and remembers what that
      // window was holding (#264).
      const main = sessions[0]
      if (known(main.shown)) {
        await adoptProject(main.shown)
        setHeldProjects(main.held.filter(known))
      }
      // Remaining windows open separately, each adopting its own (#212)
      opened = sessions
        .slice(1)
        .filter((session) => known(session.shown))
        .map((session) => openProjectWindow(session.shown, session.held.filter(known)).catch(() => {}))
    } else {
      // Nothing to restore: show the switcher so the user can open/create a
      // project or switch this window into global mode. Shown even with zero
      // projects (first-ever launch) so the global-mode entry is reachable.
      showSwitcher.value = true
    }
    if (!focus) return
    void Promise.all(opened)
      .then(() => openProject(focus, 'focusOrSwitch'))
      .catch(() => {})
  }

  async function switchProject(
    id: string,
    opts?: { restoreSession?: boolean; transient?: ProjectConfig },
  ): Promise<boolean> {
    if (saveTimer) clearTimeout(saveTimer)
    const tabStore = useTabStore()
    // **一時プロジェクト（#230）の入れ替えはここが唯一の場所（#352）。** 呼び出し側で
    // `transientProject` を先に差し替えると、下の「離れる側の後始末」が自分自身を見て
    // 素通りする（`id !== id` にならない）。一時 → 一時の切り替えで、確認も
    // `closeProjectTabs` も `projectTransientDrop` も飛ばされ、**一覧に出ないのに
    // プロセスを抱えたタブ**が残る。`pike <未登録 dir>` を続けて叩くと踏む。
    const project = opts?.transient ?? findProject(id)
    if (!project) return false
    // 「前のプロジェクト」の候補（#741）。一時プロジェクトは離れた時点で破棄されるので覚えない。
    const leavingId = isTransient.value ? null : (currentProject.value?.id ?? null)
    // Moving this window off a transient project (#230) is the end of that
    // project: drop it here rather than at window close, or `pike <that dir>`
    // would keep focusing a window that no longer shows it.
    if (transientProject.value && transientProject.value.id !== id) {
      const leaving = transientProject.value
      // **破棄されることを先に言う**（#271）。登録済みのプロジェクトは切り替えても
      // タブが残るので、ここだけ挙動が違う。黙って捨てると、戻ってきて初めて気付く。
      // タブが無ければ失うものが無いので聞かない。
      if (tabStore.hasTabsFor(leaving.id)) {
        if (!(await confirmDialog(t('project.confirmLeaveTransient', { name: leaving.name })))) return false
      }
      // **タブを先に手放す**（#264）。パークだけして記録を消すと、一覧にも出ず
      // 切り替えても戻れない id のタブが、プロセスを抱えたまま残る。断られたら
      // 切り替え自体をやめる（記録だけ消すと、同じ迷子のタブができる）。
      if (!(await tabStore.closeProjectTabs(leaving.id))) return false
      forgetHeld(leaving.id)
      projectTransientDrop(leaving.id).catch(() => {})
      transientProject.value = null
    }
    // 離れる側を片付けたあとで、入る側を据える（`isTransient` は `currentProject` と
    // 突き合わせるので、下の `projectAddOpen` のガードより前であればよい）。
    if (opts?.transient) transientProject.value = opts.transient
    // Elevated admin project window opens the project context only; the caller
    // adds the single pinned-shell terminal, so skip session/pinned restore.
    const restore = opts?.restoreSession !== false

    dropProjectCaches()

    // 切り替えではタブを捨てない（#264）。ターミナルのプロセスとエージェントのセッションを
    // 生かしたままパークし、戻ってきたらそのまま見せる。**復元するかは切り替える前に
    // 決める**（パークしたぶんが既にあるなら、復元すると二重になる）。
    const shouldRestore = restore && !tabStore.hasTabsFor(id)
    tabStore.setOwnerProject(id)

    project.lastOpened = new Date().toISOString()
    currentProject.value = project
    if (leavingId && leavingId !== id) {
      previousProjectId.value = leavingId
      markLeft(leavingId)
    }

    // A transient project (#230) has no file to update and must stay out of the
    // open list, or the throwaway directory would reopen on the next plain launch.
    // Fire-and-forget: don't block tab restoration on metadata persistence
    if (!isTransient.value) {
      Promise.all([projectUpdate(project).catch(() => {}), projectAddOpen(id).catch(() => {})])
    } else {
      // 一時プロジェクトの `projectAddOpen` にあたるもの（#352）。**ここが置き場**:
      // 呼び出し側に任せていたころは、切り替えが成ったかを各自で確かめる必要があり、
      // 結び忘れると `window_projects` が古いまま残って `pike <同じ dir>` が 2 枚目の
      // ウィンドウを開いた。ウィンドウ生成の経路では Rust が既に seed 済みだが、
      // 同じ値を書くだけなので二重に呼んでも害が無い。
      projectTransientBind(id).catch(() => {})
    }

    if (!shouldRestore) return true

    if (project.lastSession && project.lastSession.tabs.length > 0) {
      // 分割（#308）は先に立てる。各タブの置き場は `def.pane` をそのまま渡し、
      // 選択とフォーカスは作り終えてから `applySessionPanes` が戻す。
      tabStore.beginSessionRestore(project.lastSession)
      for (const def of project.lastSession.tabs) {
        if (def.kind === 'terminal') {
          tabStore.addTerminalTab({
            id: def.id,
            title: def.title,
            pinned: def.pinned,
            // 固定タブの `autoStart` は「続きから」に読み替える。対応は `lib/agents.ts` の
            // 表が持つ（#275。ここに第 2 の表を置くと、エージェントを増やすたびに両方を
            // 揃えることになる）。そのタブのセッションが分かっていればそれを再開する（#437）。
            // **`autoStart` は書き換えない**（保存される行。`TerminalTab.restore` の doc）。
            autoStart: def.pinned ? def.autoStart : undefined,
            restore: def.pinned && def.autoStart ? restoreCommandFor(def.autoStart, def.agentSession) : undefined,
            cwd: activeRoot.value,
            shell: project.shell,
            pane: def.pane,
          })
        } else if (def.kind === 'editor') {
          if (def.path) {
            tabStore.addEditorTab({ path: def.path, pane: def.pane })
          } else if (def.content !== undefined) {
            tabStore.addBlankEditorTab({ title: def.title, content: def.content, pane: def.pane })
          }
        } else if (def.kind === 'browser' && def.url) {
          // ページは作らない（#368）。子 webview はタブが初めて見えたときに `BrowserTab` が作るので、
          // 復元したタブの数だけ起動時に読み込みが走ることはない。
          tabStore.addBrowserTab(def.url, {
            forceNew: true,
            title: def.title,
            pinned: def.pinned,
            pane: def.pane,
            mobile: def.mobile,
          })
        }
        // `codex-chat` / `agent-chat` は #275 で廃止した。**専用の後始末は要らない**:
        // このループが知らない kind を読み飛ばし、`snapshotSession` は生きている kind だけを
        // 全量で書き戻すので、次の flush でディスクからも消える（設定の削除を移行なしで
        // 済ませたのと同じ理屈）。
      }
      tabStore.applySessionPanes(project.lastSession)
    } else {
      // `agent-chat` は #275 で廃止したので、pin してあっても復元しない。
      for (const def of project.pinnedTabs.filter((d) => d.kind === 'terminal')) {
        tabStore.addTerminalTab({
          id: def.id,
          title: def.title,
          pinned: true,
          autoStart: def.autoStart,
          cwd: activeRoot.value,
          shell: project.shell,
        })
      }
    }

    // Ensure at least one plain terminal tab exists (for CWD detection, etc.)
    const hasPlainTerminal = tabStore.visibleTabs.some((t) => t.kind === 'terminal' && !t.autoStart)
    if (!hasPlainTerminal) {
      tabStore.addTerminalTab({ cwd: activeRoot.value, shell: project.shell })
    }
    return true
  }

  /**
   * プロジェクト単位のキャッシュを捨てる（issue と CI は絞り込みなどの見せ方だけ。一覧は
   * プロジェクトごとに残す、#795）。見せるプロジェクトが変わるとき（`switchProject`）と、
   * 見せるものが無くなるとき（`leaveMovedProject`）が通る。
   *
   * **エージェントの検出は捨てない**（#275）。あちらはシェルごとの表を持っていて、
   * 切り替え先のシェルが違えば別のキーを引くだけ。捨てると、有効な答えを消したうえで
   * 「タブが見えたら取り戻す」という後始末が要る。
   */
  function dropProjectCaches() {
    useSearchStore().clear()
    useDiagnosticsStore().clear()
    useTaskStore().clear()
    useIssuesStore().clear()
    useCiStore().clear()
    activeWorktreeRoot.value = null
  }

  // --- 別のウィンドウへの移動（#469） ---------------------------------------------
  //
  // プロジェクトを、タブとターミナルのプロセスを生かしたまま別のウィンドウへ移す。
  // 「消して別のウィンドウで開き直す」だと、そのあいだにターミナルとエージェントの
  // セッションが止まる。
  //
  // ウィンドウごとに JS が別なので、運べるのは値だけ: タブ（`tabStore.exportProjectTabs`）と、
  // ターミナルの画面（`lib/terminalHandoff.ts`）。PTY は Rust にあり、持ち主のウィンドウを
  // 付け替える。順序は `moveProject` の中のコメントが正本。

  /**
   * このウィンドウから別のウィンドウへ移せるプロジェクトか。**このウィンドウが保持している
   * もの**（`heldIds`。今見せているものを含む）に限る。
   *
   * **一時プロジェクト（#230）は移せない**（`heldIds` に入らない）。あれの寿命は見せている
   * ウィンドウと結び付いていて（Rust の `Destroyed` が記録ごと落とす）、移すにはその
   * 結び付きを付け替える口が要る。登録すれば移せる。
   */
  function canMoveProject(id: string): boolean {
    return heldIds.value.includes(id) && !ephemeralWindow.value
  }

  /**
   * プロジェクトを別のウィンドウへ移す。`target` はウィンドウのラベル（`projectWindowList` の
   * 行）で、null なら新しいウィンドウ。
   */
  async function moveProject(id: string, target: string | null): Promise<void> {
    // **同じプロジェクトの移動を重ねて始めない。** 新しいウィンドウの生成を待つあいだに
    // 押し直されると、2 回目は Rust に断られ、その後始末（預からせた出力を戻す）が、
    // もう移動先のものになったターミナルの出力を受け口の無いまま流して失わせる。
    if (!canMoveProject(id) || moving.has(id)) return
    moving.add(id)
    try {
      await runMove(id, target)
    } finally {
      moving.delete(id)
    }
  }

  /** 移動の途中のプロジェクト（`moveProject` の二重起動の番人）。 */
  const moving = new Set<string>()

  async function runMove(id: string, target: string | null): Promise<void> {
    const tabStore = useTabStore()
    const status = useStatusMessageStore()
    const owned = tabStore.tabsOfProject(id)
    // 起動の途中のターミナルは pty の id がまだ確定していないので、持ち主を付け替えられない。
    // 数百 ms で終わる状態なので、待つ仕掛けは持たずに押し直してもらう。
    if (owned.some((tab) => tab.kind === 'terminal' && !tab.ptyId && tab.exitCode == null)) {
      status.show({ text: t('project.moveSpawning'), variant: 'warn' })
      return
    }
    // **編集中の中身は運ばない**（移動先は保存済みのファイルを開き直す）ので、先に聞く。
    // 無題のタブは中身ごと運ぶので、ここには数えない。
    const dirty = owned.filter((tab) => isUnsavedEditor(tab) && tab.path)
    if (dirty.length > 0) {
      const names = dirty.map((tab) => tab.title.slice(0, -2)).join(', ')
      if (!(await confirmDialog(t('project.moveUnsaved', { names })))) return
    }
    // 今見せているものなら、離れる前のセッションを書いておく（以後に書くのは移動先）。
    if (currentProject.value?.id === id) await saveSessionNow()

    const moved = tabStore.exportProjectTabs(id)
    const terminals = moved.tabs.flatMap((tab) => (tab.kind === 'terminal' && tab.ptyId ? [tab] : []))
    const ptyIds = terminals.flatMap((tab) => tab.ptyId ?? [])
    // 1. 出力を Rust に預からせる。ここから移動先がつなぐまでの出力は、失われずに
    //    移動先へ流れる（新しいウィンドウなら生成を待つので、秒の単位になる）。
    //    **預からせたあとは、どこで失敗しても必ず戻す**（下の catch）。戻さないと、
    //    そのターミナルは入力だけ受けて何も出さなくなる。
    const settled = await ptyRouter.hold(ptyIds)
    try {
      // 出力が流れ続けていて、預かる前のぶんが届き切らなかった。このまま書き出すと、
      // 届いていないぶんが画面にも預かりにも入らず欠ける。
      if (!settled) throw new Error(t('project.moveBusy'))
      // 2. 預かり始めた時点の画面を書き出す。
      const screens = Object.fromEntries(
        await Promise.all(terminals.map(async (tab) => [tab.id, await exportTerminalScreen(tab.id)] as const)),
      )
      // 3. Rust がターミナルの持ち主と `window_projects` を移し、荷物を移動先へ預ける。
      //    **タブを外すのはこれが成功してから**: 失敗したら、預からせた出力を戻すだけで
      //    元のまま続けられる。
      await projectMoveToWindow(id, target, ptyIds, { id, ...moved, screens } satisfies MovedProject)
    } catch (e) {
      await Promise.all(ptyIds.map((ptyId) => ptyResume(ptyId).catch(() => {})))
      const error = e instanceof Error ? e.message : String(e)
      status.show({ text: t('project.moveFailed', { error }), variant: 'error', durationMs: 8000 })
      return
    }
    // 4. このウィンドウから外す（プロセスは止めない）。**外すのは運んだタブだけ**:
    //    待っているあいだにそのプロジェクトで開かれたタブは荷物に入っていないので、
    //    渡した扱いにすると誰のものでもないシェルが残る。
    await leaveMovedProject(id, new Set(moved.tabs.map((tab) => tab.id)))
  }

  /**
   * 移したプロジェクトを、このウィンドウから外す。今見せていたものなら行き先を決める:
   * 保持しているものが他にあればその先頭へ切り替え、無ければ何も見せない状態にして、
   * **子ウィンドウは閉じ、main はスイッチャーを出す**（利用者の判断。main を閉じると、
   * トレイの設定しだいでアプリの終了に絡む）。
   *
   * **切り替えを先に済ませてからタブを外す。** 逆だと、外した瞬間にタブバーが空になり、
   * 既定のターミナルを足す類の「タブが無い」への反応が、去るプロジェクトに対して走る。
   */
  async function leaveMovedProject(id: string, movedTabIds: Set<string>) {
    const tabStore = useTabStore()
    if (currentProject.value?.id === id) {
      const next = heldProjects.value.find((p) => p.id !== id)
      if (next) {
        await switchProject(next.id)
      } else {
        if (saveTimer) clearTimeout(saveTimer)
        dropProjectCaches()
        currentProject.value = null
        tabStore.setOwnerProject('')
      }
    }
    forgetHeld(id)
    tabStore.detachProjectTabs(id, movedTabIds)
    // 運ばなかったタブ（移動のあいだに開かれたもの）は、持ち主が去ったので閉じる。
    await tabStore.closeProjectTabs(id)
    if (currentProject.value) return
    if (isMainWindow()) {
      showSwitcher.value = true
      return
    }
    await getCurrentWindow()
      .close()
      .catch(() => {})
  }

  /**
   * 別のウィンドウから移ってきたプロジェクトを受け取る。入口は 2 つで、どちらも Rust に
   * 預けてある荷物を取りに行く: 既にあるウィンドウは知らせ（`project_moved_in`）を受けたとき、
   * 移動のために作られたウィンドウは起動時（`App.vue`。**プロジェクトを開く前**に呼ぶ:
   * 先にタブを受け取っておけば、`switchProject` がセッションを復元して二重にしない）。
   *
   * `show` は受け取ったプロジェクトへ切り替えてウィンドウを前に出す。移した本人は続きを
   * そこでやるつもりなので、保持の一覧に入れただけでは「どこへ行ったか」を探させる。
   */
  async function receiveMovedProjects(opts?: { show?: boolean }): Promise<void> {
    const arrived = await projectTakeMoved<MovedProject>().catch(() => [])
    const tabStore = useTabStore()
    let last: string | null = null
    for (const moved of arrived) {
      // このウィンドウの一覧が古いことがある（`adoptProject` の #352 と同じ）。
      if (!findProject(moved.id)) await readMissingProject(moved.id)
      tabStore.adoptProjectTabs(moved)
      // 移すあいだに消されたプロジェクト。持ち主の居ないタブを残さない。
      if (!findProject(moved.id)) {
        await tabStore.closeProjectTabs(moved.id)
        continue
      }
      // タブを 1 つも持たないプロジェクトも保持に載せる（#301。上の watch はタブを見る）。
      if (!heldIds.value.includes(moved.id)) heldIds.value.push(moved.id)
      last = moved.id
    }
    if (!opts?.show || !last) return
    await switchProject(last)
    await windowRestore().catch(() => {})
  }

  async function flushSession() {
    // Ephemeral (elevated admin) window: never persist — its lean session would
    // clobber the real one written by the non-elevated instance (#138).
    if (ephemeralWindow.value) return
    // Transient project (#230): there is no project.json to write to.
    if (isTransient.value) return
    if (!currentProject.value) return
    const next = useTabStore().snapshotSession()
    // **同じ内容なら書かない**（#321 で入れた `staleAt` の巻き添えを断つ）。書き出しは
    // `project.json` の全量書き直しと全ウィンドウへの broadcast を伴うのに、`snapshotSession`
    // が拾うのは terminal / editor / browser だけなので、他の種別のタブが持つ状態が動いても中身は
    // 変わらない。契機は `$subscribe`（タブの**どのフィールド**が変わっても発火する）で、
    // diff タブの自動取り直しはファイルが書き換わるたびにここへ来る。
    // Rust 側の `write_open_windows` が `last_written_sessions` で同じことをしている。
    if (JSON.stringify(currentProject.value.lastSession) === JSON.stringify(next)) return
    currentProject.value.lastSession = next
    await projectUpdate(currentProject.value).catch(() => {})
  }

  function saveSessionDebounced() {
    if (!currentProject.value) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(flushSession, 1000)
  }

  async function saveSessionNow() {
    if (saveTimer) clearTimeout(saveTimer)
    await flushSession()
  }

  /**
   * 登録するプロジェクトの id（`dotfiles-k3f9x2` の形）。一時プロジェクトの id（ディレクトリ名の
   * slug）に**ランダムな接尾辞を付ける**（#404）。
   *
   * **同期ファイルはプロジェクトを id で突き合わせる**（`lib/syncFormat.ts` の `project/<id>/…`）。
   * slug のままだと、別々の端末で同じ名前のディレクトリ（WSL と Windows の dotfiles など）を
   * 同期の前に登録したとき、中身の違う 2 つが同じ id になり、名前や色が片方にそろうか衝突する。
   * 手元の一覧をどれだけ見ても、まだ届いていない他の端末の id は避けられない。
   *
   * 手元の一覧と、この端末で消したもの（#164）の id も避ける: 消したものの id を使い回すと、
   * そのエントリの状態を黙って引き継ぐ。
   */
  function newProjectId(base: string): string {
    for (;;) {
      const suffix = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join('')
      const candidate = `${base}-${suffix}`
      if (!isProjectIdTaken(candidate)) return candidate
    }
  }

  /**
   * この id を手元の新しいプロジェクトに使えないか（手元の一覧にあるか、この端末で消した
   * 記録がある）。**新しい id を振るとき（`newProjectId`）と、同期に戻すときの寄せる先
   * （`stores/sync.ts` の `findRejoinTargets`、#463）が同じ判定を読む**: 片方だけ条件を足すと、
   * 振るときには避ける id を、寄せる先としては勧めることになる。
   */
  function isProjectIdTaken(id: string): boolean {
    return projects.value.some((p) => p.id === id) || isDeletedHere(id)
  }

  async function addProject(config: ProjectConfig) {
    const created = await projectCreate(config)
    projects.value.unshift(created)
  }

  async function saveProject(config: ProjectConfig) {
    // A transient project (#230) has no project.json, so the write would reject.
    // Guarded here rather than in each caller: this is the one place a config
    // reaches disk, and `stores/git.ts` already calls it to record `origin`.
    // The in-memory copies are still updated, so the value holds for this window.
    if (transientProject.value?.id === config.id) {
      transientProject.value = config
      if (currentProject.value?.id === config.id) currentProject.value = config
      return
    }
    await projectUpdate(config)
    const idx = projects.value.findIndex((p) => p.id === config.id)
    if (idx !== -1) {
      projects.value[idx] = config
    }
    if (currentProject.value?.id === config.id) {
      currentProject.value = config
    }
  }

  /** Apply a `project_groups_updated` broadcast from another window (see
   *  `project_groups_save` for why the list has to travel). */
  function applyExternalGroups(list: string[]) {
    groups.value = list
  }

  // Apply a project_updated broadcast from another window: refresh in-memory
  // copies so this window's full-object writes don't revert the edit. The
  // window-local live session is kept (this window owns it while open).
  function applyExternalUpdate(config: ProjectConfig) {
    const idx = projects.value.findIndex((p) => p.id === config.id)
    if (idx !== -1) projects.value[idx] = config
    // 他のウィンドウで作られたもの（`project_create` も同じ口で知らせる）。一覧をまだ読んで
    // いないウィンドウには足さない（読むときにディスクから入る。足すと読んだことになりかねない）。
    else if (projectsLoaded) projects.value.unshift(config)
    if (currentProject.value?.id === config.id) {
      currentProject.value = { ...config, lastSession: currentProject.value.lastSession }
    }
  }

  /**
   * id の付け替え（`project_renamed`）をこのウィンドウの写しに当てる。付け替えたウィンドウ
   * 自身と、知らせを受けた他のウィンドウの両方が通る。
   *
   * **付け替えられるのは、どのウィンドウも持っていないプロジェクトだけ**（Rust の
   * `project_rename` が断る）なので、`currentProject`・タブの持ち主・保持の一覧に古い id は
   * 居ない。動かすのは一覧だけで足りる（「root があるか」の答えは、一覧の id が変わったことで
   * 走る `checkRoots` が取り直す）。
   */
  function applyRename(oldId: string, config: ProjectConfig) {
    const idx = projects.value.findIndex((p) => p.id === oldId)
    if (idx !== -1) projects.value[idx] = config
    // 古い id を知らないウィンドウでは、新しい id のものが届いたのと同じに扱う。
    else applyExternalUpdate(config)
    useDiagnosticsStore().renameProject(oldId, config.id)
    // 保存したぶんは `moveProjectStorage` が移すので、ここはこのウィンドウの写しだけを直す。
    if (isPinnedHeld(oldId)) pinnedHeldIds.value = replaceProjectId(pinnedHeldIds.value, oldId, config.id)
    if (previousProjectId.value === oldId) previousProjectId.value = config.id
  }

  /**
   * 同期から外れたプロジェクトを同期に戻す（#463）。id を `shared`（共有されている同じ
   * リポジトリのエントリ）の id へ付け替え、**共有の項目（名前・カラーなど）もそのエントリの
   * 値にそろえる**。既にあるエントリに加わる操作なので、手元の値を残すと次の同期が
   * 「手元で変えた」と読んで、他のマシンの表示を書き換える。`shared` が無ければ新しい id を
   * 振るだけ（次の同期で新しいエントリとして出て行く）。
   *
   * 削除して登録し直す形にしないのは、削除が記録を残し、その記録が同じリポジトリの
   * 作り直しを止めるため（`planSyncedCreate`）。
   *
   * 戻り値は結果。`held` は、どれかのウィンドウがそのプロジェクトを持っている（開いているか、
   * 保持している）。`stale` は、頼まれた内容がもう成り立たない（プロジェクトが無い、寄せる先を
   * 手元の別のプロジェクトが使っている）。**2 つを分けて返す**のは、直し方が違うため
   * （閉じるか、同期し直すか）。
   */
  async function rejoinProject(oldId: string, shared: SyncedProject | null): Promise<RejoinResult> {
    if (!projects.value.some((p) => p.id === oldId)) return 'stale'
    // 寄せる先を手元の別のプロジェクトが使っていたら、2 つを 1 つの id に畳むことになる。
    if (shared && isProjectIdTaken(shared.id)) return 'stale'
    // 元にするのはディスクの中身（`applySyncedProjects` と同じ理由。`project_rename` は全量を
    // 書くので、このウィンドウの古い写しを使うと他のウィンドウが書いたセッションを巻き戻す）。
    const project = await projectGet(oldId)
    const config: ProjectConfig = shared
      ? { ...project, ...Object.fromEntries(SYNCED_FIELDS.map((f) => [f, shared[f]])), id: shared.id }
      : // id は 64 バイトまで（Rust の `validate_slug`）。接尾辞のぶんを空けておく。
        { ...project, id: newProjectId(oldId.slice(0, 48)) }
    if (!(await projectRename(oldId, config))) return 'held'
    moveProjectStorage(localStorage, oldId, config.id)
    applyRename(oldId, config)
    return 'ok'
  }

  async function removeProject(id: string) {
    const project = projects.value.find((p) => p.id === id)
    // **タブを先に手放す**（#264）。あとに回すと、`closeTabs` の中の確認（未保存の
    // エディタ・実行中のターミナル）で断られたときに、一覧から消えた id のタブが
    // プロセスを抱えたまま残る。断られたら削除自体をやめる。
    const tabStore = useTabStore()
    if (!(await tabStore.closeProjectTabs(id))) return
    forgetHeld(id)
    await projectDelete(id)
    // Remember the deletion (#164 / #403): the sync reads the record as a deletion
    // to pass on to every machine, and without it a machine syncing for the first
    // time would read the project as "not seen here yet" and recreate it. The
    // root and origin go in the record too — see `planSyncedCreate`. After the
    // delete succeeds — a project hidden but still on disk is unreachable.
    useSettingsStore().recordDeletedProject({
      id,
      name: project?.name ?? id,
      root: project?.root,
      remoteUrl: project?.remoteUrl,
      platform: project ? shellToPlatform(project.shell) : undefined,
    })
    projects.value = projects.value.filter((p) => p.id !== id)
    if (currentProject.value?.id === id) {
      currentProject.value = null
      // 所有者も手放す。残すと、以後このウィンドウで作るタブに消えた id が焼かれる。
      useTabStore().setOwnerProject('')
    }
  }

  /**
   * このウィンドウで直前に見ていたプロジェクト（#741。「前のプロジェクトへ戻る」の行き先）。
   * 切り替えが成ったときに `switchProject` が書く。戻ると今いた場所がここに入るので、
   * 続けて押すと 2 つを行き来する（`cd -` と同じ）。ウィンドウごとの状態なので保存しない。
   */
  const previousProjectId = ref<string | null>(null)

  /**
   * そのプロジェクトから最後に離れた時刻（#754。プルダウンの「3 時間前」）。**離れた時刻**を
   * 使うのは、開いた時刻（`lastOpened`）だと長く作業してから離れても古い時刻になるため。
   *
   * 書くのは 2 か所: `switchProject` が切り替えを終えたところ（`previousProjectId` と同じ）と、
   * ウィンドウを閉じるとき（`markCurrentLeft`。終了も含む）。**別のウィンドウへ移したときは
   * 書かない**（移動先で見せ続けている）。トレイへ畳んだときも書かない（作業を続けている扱い）。
   * **マシンごとの localStorage に置く**（再起動しても残り、ウィンドウをまたいで共有する）。
   * 鍵は `PROJECT_KEY_PREFIX.leftAt` から作る（id の付け替えで移すため）。読むのは表示のときだけで、
   * 反応する値として持たない（プルダウンは開くたびに読み直す）。
   */
  function markLeft(id: string) {
    try {
      localStorage.setItem(PROJECT_KEY_PREFIX.leftAt + id, String(Date.now()))
    } catch {
      // 見た目の情報なので、書けなくても切り替えは止めない。
    }
  }

  /** ウィンドウを閉じるとき、見せていたプロジェクトから離れたことを記録する（一時プロジェクトは除く）。 */
  function markCurrentLeft() {
    const id = currentProject.value?.id
    if (id && !isTransient.value) markLeft(id)
  }

  /** `markLeft` で記録した時刻（エポックミリ秒）。記録が無ければ null。 */
  function leftAt(id: string): number | null {
    const value = Number(localStorage.getItem(PROJECT_KEY_PREFIX.leftAt + id))
    return Number.isFinite(value) && value > 0 ? value : null
  }

  /**
   * 前のプロジェクトへ戻る。戻る先が無い（まだ切り替えていない・削除した）ときは偽を返す。
   * 保持から外したものでも、登録が残っていれば開き直す（直前に見ていたことに変わりはない）。
   * 開くのは一覧から選んだのと同じ `openProject` で、root が無ければ取得を案内する。
   *
   * **`focusOrSwitch` で開く**（`switch` にしない）。戻り先は別のウィンドウへ移したもの（#469）や、
   * 外したあとで別のウィンドウが開いたものでありうる。`switch` だとそれをこのウィンドウでも開き、
   * 同じプロジェクトのエージェントが 2 つのウィンドウで動く。ふだんは戻り先をこのウィンドウが
   * 保持しているので、Rust がこのウィンドウへ切り替えを返して、ここで切り替わる。
   */
  function openPreviousProject(): boolean {
    const id = previousProjectId.value
    if (!id || !findProject(id) || id === currentProject.value?.id) return false
    void openProject(id, 'focusOrSwitch')
    return true
  }

  function toggleSwitcher() {
    showSwitcher.value = !showSwitcher.value
  }

  function toggleQuickOpen() {
    showQuickOpen.value = !showQuickOpen.value
  }

  return {
    projects,
    groups,
    currentProject,
    findProject,
    heldProjects,
    parkedProjectIds,
    setHeldProjects,
    moveHeldProject,
    canMoveHeld,
    isPinnedHeld,
    togglePinnedHeld,
    idleReleaseCandidateIds,
    releaseIdleProjects,
    releaseOtherProjects,
    releasingBulk,
    releaseProject,
    canMoveProject,
    moveProject,
    receiveMovedProjects,
    isTransient,
    canRegisterRoot,
    canRegisterTransient,
    notifyCannotRegister,
    openDirectory,
    openDirectoryAsProject,
    recentDirs,
    recentFiles,
    trackRecentFile,
    pickerStartDir,
    projectForRoot,
    registerTransientProject,
    showSwitcher,
    showQuickOpen,
    activeWorktreeRoot,
    activeRoot,
    shellForIO,
    missingRoots,
    deletedRecords,
    isDeletedHere,
    recentProjects,
    byRecency,
    unsyncableProjects,
    syncableProjects,
    creatableSyncedIds,
    byProbeShell,
    applySyncedProjects,
    checkRoots,
    cloneProject,
    placeProject,
    openProject,
    adoptProject,
    loadProjects,
    loadGroups,
    ensureListsLoaded,
    addGroup,
    renameGroup,
    removeGroup,
    setProjectGroup,
    reorderGroups,
    reorderProjects,
    restoreLastProject,
    saveSessionDebounced,
    saveSessionNow,
    // **`addProject` と `newProjectId` は公開しない**（#373）。登録を書けるのは
    // `openDirectoryAsProject` と `registerTransientProject` の 2 つだけ、という
    // 不変条件を型で守る（`switchProject` を非公開にしてあるのと同じ手）。
    saveProject,
    applyExternalUpdate,
    applyExternalGroups,
    applyRename,
    rejoinProject,
    isProjectIdTaken,
    removeProject,
    toggleSwitcher,
    openPreviousProject,
    leftAt,
    markCurrentLeft,
    toggleQuickOpen,
  }
})
