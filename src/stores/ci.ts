import { defineStore } from 'pinia'
import { computed, reactive, ref, watch } from 'vue'
import { infoDialog } from '../composables/useConfirmDialog'
import { useFocusPolling } from '../composables/useFocusPolling'
import { fsWatcher } from '../composables/useFsWatcher'
import { t } from '../i18n'
import { ciConfigsMayHaveChanged } from '../lib/ciConfigs'
import {
  createListCache,
  emptyRemoteList,
  fetchInto,
  invalidateList,
  needsFetch,
  projectListKey,
  RETRY_AFTER_ERROR_MS,
  type RemoteList,
  staleSince,
} from '../lib/listCache'
import { fuzzyMatch } from '../lib/paths'
import { loadJson, saveJson } from '../lib/storage'
import { ciAct, ciCircleciAvailable, ciConfigs, ciJobs, ciList } from '../lib/tauri'
import type { CiAction, CiConfigs, CiJob, CiProvider, CiRun, CiState } from '../types/ci'
import { type ShellType, shellToPlatform } from '../types/tab'
import { useGitStore } from './git'
import { useIssuesStore } from './issues'
import { useProjectStore } from './project'
import { createShellProbe } from './shellProbe'
import { useSidebarStore } from './sidebar'

/**
 * 一度に取る run の件数。issue の一覧（50）より少ないのは、行が 2 段で、見るのは直近だけなため。
 * 古い run を探すなら CI のページのほうが早い。
 */
const LIMIT = 30

/**
 * 実行中の run があるあいだの取り直しの間隔。`gh run list` は約 1 秒で返り、WSL では
 * `wsl.exe` の起動を伴うので、Docker の一覧（5 秒）より長く取ってある。
 */
const POLL_MS = 15_000

/**
 * 再実行や中止のあと、実行中の run が一覧に無くても取り直しを続ける時間。操作の直後は
 * サービスの側の一覧がまだ古く、「終わった run しか無い」と見えてポーリングが始まらない。
 */
const WATCH_AFTER_ACT_MS = 60_000

/**
 * 設定のディレクトリが変わった知らせから、聞き直すまでの待ち。監視は 200ms 静かになるか
 * 1 秒たつとまとめて送ってくる（`watcher.md`）ので、続けて届く知らせを 1 回に畳める長さにする。
 */
const RECHECK_DELAY_MS = 1000

/** タブの並び。両方使えるリポジトリでは、覚えている選択が無ければ先頭を出す。 */
const CI_PROVIDERS: readonly CiProvider[] = ['github', 'circleci']

/** どちらの CI を出すか。マシンローカルの好み（`pike:issues-kind` と同じ扱い）。 */
const PROVIDER_KEY = 'pike:ci-provider'

/** 今のブランチの run だけを出すか。マシンローカルの好み。 */
const BRANCH_ONLY_KEY = 'pike:ci-branch-only'

/** 開いた run の job。`jobs` が null のあいだは 1 度も取れていない。 */
interface JobsEntry {
  jobs: CiJob[] | null
  error: string | null
  loading: boolean
  /** 取ったときの run の状態。変わっていたら取り直す。 */
  forState: CiState
}

/**
 * 残してある一覧を、パネルを見せるときに裏で取り直すまでの時間（#795）。issue の一覧（5 分）より
 * 短いのは、run の状態のほうが早く変わるため。
 */
const MAX_AGE_MS = 60_000

/** run の一覧と、それに付く状態。鍵は `listKey`。 */
interface RunList extends RemoteList<CiRun> {
  /** 今の取得がポーリングによるものか。ヘッダの更新ボタンを 15 秒ごとに回さないために見る。 */
  silent: boolean
  /** 開いている run（id → job）。 */
  jobs: Map<string, JobsEntry>
}

function emptyList(): RunList {
  return { ...emptyRemoteList<CiRun>(), silent: false, jobs: new Map() }
}

/** どこで何を取るか。取得を始めた時点で固定する（待つあいだにプロジェクトを切り替えられる）。 */
interface Source {
  shell: ShellType
  root: string
  provider: CiProvider
}

/**
 * CI の実行の一覧（#457）。GitHub Actions と CircleCI を、同じ行の形で出す。
 *
 * **出す条件は CI ごとに 2 つ**（`available`）: リポジトリにその CI の設定があり、かつ
 * プロジェクトのシェルにその CLI がある。GitHub Actions は origin が GitHub であることも要る
 * （`gh` の検出ごと `issuesStore.visible` を借りる）。
 *
 * **`issuesStore.visible` は「GitHub かつ `gh` がある」とは限らなくなった**（#541。issue パネルを
 * 持つサービスかつ、その CLI がある）。今は GitHub しか該当しないので同じ答えになるが、GitLab を
 * 足すとき（#541 の段階 3）はここを「GitHub の CLI が使えるか」を聞く形に直すこと。直さないと、
 * `.github/workflows/` を持つ GitLab のリポジトリで GitHub Actions のタブが出て `gh run` が走る。
 *
 * **取得はパネルを見せたとき（未取得か、`MAX_AGE_MS` を過ぎた一覧だけ）・更新ボタン・実行中の run が
 * あるあいだのポーリング**（`shouldPoll`）。
 * issue パネルと違って定期実行を持つのは、run が終わるのを待つ使い方があるため（利用者の判断）。
 * 実行中のものが無ければ外部プロセスは起こさない。
 */
export const useCiStore = defineStore('ci', () => {
  const projectStore = useProjectStore()
  const issuesStore = useIssuesStore()

  /**
   * リポジトリが持つ CI の設定（root ごと）。**覚えるのはウィンドウの寿命のあいだ**: WSL では
   * 1 回聞くのに `wsl.exe` の起動が要るので、設定があると分かっている root は、プロジェクトを
   * 行き来しても聞き直さない。聞き直す契機は 3 つ: 監視の知らせ（下の `onFileChange`）、
   * どちらの設定も無いと覚えている root へ戻ってきたとき（下の watch）、更新ボタン（`refresh`）。
   */
  const configsByRoot = reactive(new Map<string, CiConfigs>())
  /** 聞いている最中の root。同じ root に 2 本立てない。 */
  const configsInFlight = new Map<string, Promise<void>>()

  /** 設定を引くキー。worktree を切り替えると root が変わるので、id ではなく root で持つ。 */
  const rootKey = computed(() => {
    const project = projectStore.currentProject
    return project ? `${project.id}\n${projectStore.activeRoot}` : null
  })
  const configs = computed(() => (rootKey.value ? (configsByRoot.get(rootKey.value) ?? null) : null))

  /** `circleci` を探すラッチ。規約は `issuesStore` の `ghProbe` と同じ（見つかっただけ覚える）。 */
  const circleciProbe = createShellProbe<boolean>((shell, root, force) => ciCircleciAvailable(shell, root, force), {
    keep: (found) => found,
  })
  const currentShell = computed(() => projectStore.currentProject?.shell ?? null)
  const circleciAvailable = computed(() => circleciProbe.answerFor(currentShell.value) === true)

  /** このプロジェクトで使える CI（`CI_PROVIDERS` の並び）。 */
  const available = computed<CiProvider[]>(() => {
    const c = configs.value
    if (!c) return []
    const usable: Record<CiProvider, boolean> = {
      github: c.github && issuesStore.visible,
      circleci: c.circleci && circleciAvailable.value,
    }
    return CI_PROVIDERS.filter((p) => usable[p])
  })
  const visible = computed(() => available.value.length > 0)

  /**
   * **このプロジェクトでは CI を扱えないと確定した**か（`usePanelAvailability` が、開いている
   * パネルを逃がす判断に使う。`stores/issues.ts` の `ruledOut` と同じ意味）。**設定をまだ
   * 聞いていないあいだは false**。CLI が無いだけのときも false（入れれば直るので、パネルに
   * 理由が出ているほうが親切）。
   */
  const ruledOut = computed(() => {
    const c = configs.value
    if (!c) return false
    return !c.circleci && (!c.github || issuesStore.ruledOut)
  })

  const chosen = ref<CiProvider>(loadJson<CiProvider>(PROVIDER_KEY, 'github') === 'circleci' ? 'circleci' : 'github')
  /** 今出している CI。覚えている選択が使えなければ、使えるものの先頭。 */
  const provider = computed<CiProvider | null>(() =>
    available.value.includes(chosen.value) ? chosen.value : (available.value[0] ?? null),
  )

  const lists = createListCache(emptyList)

  /**
   * 今のプロジェクトの、`p` の一覧を残す鍵（#795）。**取得の状態も CI ごとに持つ**（理由は
   * `stores/issues.ts` の `listKey`）。ブランチの絞り込みも入れる（絞った一覧は別物になる）。
   *
   * `branchPending` のあいだは、ブランチ名に使えない `?` を付けた別の鍵にする。絞らない一覧の鍵に
   * すると、前に取った全ブランチの一覧が一瞬見える。鍵を無しにすると、git の status が
   * 取れないままのとき、更新ボタンを押しても何も取れない。
   */
  const listKey = (p: CiProvider) => {
    const project = projectStore.currentProject
    return project ? projectListKey(project, p, branchPending.value ? '?' : (branchFilter.value ?? '')) : null
  }
  const current = computed(() => {
    const key = provider.value && listKey(provider.value)
    return key ? lists.peek(key) : null
  })
  const runs = computed(() => current.value?.items ?? [])
  const error = computed(() => current.value?.error ?? null)
  const loading = computed(() => current.value?.loading ?? false)
  /** 取得に失敗して前の一覧を出しているとき、それを取った時刻（epoch ms）。 */
  const shownSince = computed(() => staleSince(current.value))

  /** 再実行や中止の最中のプロジェクト（`issuesStore` の `actingIn` と同じ形・同じ理由）。 */
  const actingIn = reactive(new Set<string>())
  const acting = computed(() => {
    const id = projectStore.currentProject?.id
    return id !== undefined && actingIn.has(id)
  })
  /** 更新ボタン（`refresh`）が設定と CLI を聞き直している最中か。 */
  const detecting = ref(false)
  /** ヘッダの更新ボタンを回すか。**ポーリングの取得では回さない**（15 秒ごとに回り続ける）。 */
  const busy = computed(() => (loading.value && !current.value?.silent) || acting.value || detecting.value)

  const filter = ref('')
  const branchOnly = ref(loadJson<boolean>(BRANCH_ONLY_KEY, false) === true)

  /**
   * 絞り込むブランチ（絞らないなら null）。**絞り込みは CLI に渡す**（理由は Rust の `ci_list`）。
   * detached のあいだは git が `(detached)` を返すので、絞らずに全部を出す。
   */
  const branchFilter = computed(() => {
    if (!branchOnly.value) return null
    const branch = useGitStore().status?.branch
    return branch && !branch.startsWith('(') ? branch : null
  })

  /**
   * ブランチで絞るのに、今のブランチをまだ知らないか。**このあいだは取得を待つ**: 待たないと、
   * プロジェクトを開いた直後に全ブランチで 1 回取り、git の status が届いてからもう 1 回取る
   * （CLI が 2 回起き、全ブランチの一覧が一瞬見える）。
   */
  const branchPending = computed(() => branchOnly.value && !useGitStore().status)

  /** 絞り込みの述語。題名・ワークフロー名・ブランチに、他のパネルと同じ `fuzzyMatch` を当てる。 */
  const filtered = computed(() => {
    const q = filter.value.trim()
    if (!q) return runs.value
    return runs.value.filter((r) => fuzzyMatch(`${r.title} ${r.workflow} ${r.branch}`, q))
  })

  function setProvider(next: CiProvider) {
    chosen.value = next
    saveJson(PROVIDER_KEY, next)
  }

  function setBranchOnly(next: boolean) {
    branchOnly.value = next
    saveJson(BRANCH_ONLY_KEY, next)
  }

  /**
   * 設定の有無と `circleci` を調べる。**既定の `idle` はべき等**（覚えていれば何もしない）。
   * `force` は更新ボタンから。`stale` は、覚えている設定の有無が古くなったかもしれないとき
   * （下の監視の受け口）で、設定だけを必ず聞き直す。
   *
   * - **`stale` でも、覚えている答えは新しい答えが届くまで捨てない**（捨てると、そのあいだ
   *   `configs` が null になってアイコンとパネルの中身が一瞬消える）
   * - **`stale` で答えが変わらなかったら、そこで終わる**（CLI は探さない）。Windows では
   *   ワークフローを保存するたびにここへ来るので（`ciConfigsMayHaveChanged` の doc）、
   *   `circleci` の無いマシンで毎回プロセスを起こさない
   *
   * **`circleci` は設定があるリポジトリでしか探さない**（「検出のためだけに起動時へ `wsl.exe` を
   * 足さない」の例外にする範囲を、CircleCI を使うリポジトリに絞る）。`gh` は issue パネルの
   * 検出に任せ、`force` のときだけ、見つかっていなければ聞き直させる。
   */
  async function detect(mode: 'idle' | 'force' | 'stale' = 'idle'): Promise<void> {
    const project = projectStore.currentProject
    const key = rootKey.value
    if (!project || !key) return
    const root = projectStore.activeRoot
    const { shell } = project
    const force = mode === 'force'
    // 更新ボタンでも、両方の設定が在ると分かっていれば聞き直さない（新しく見つかるものが無い）。
    const known = configsByRoot.get(key)
    if (!known || mode === 'stale' || (force && !(known.github && known.circleci))) {
      if (mode === 'stale') {
        // **走っている 1 本に相乗りしない**（その答えは変更の前に見たものかもしれない）。
        // 終わるのを待って、あとからもう 1 本聞く。待つあいだに切り替えられたら聞かない
        // （裏のプロジェクトのために `wsl.exe` を起こさない）。
        await configsInFlight.get(key)
        if (rootKey.value !== key) return
      }
      let asking = configsInFlight.get(key)
      if (!asking) {
        asking = ciConfigs(shell, root)
          .then((found) => {
            // 同じ答えなら入れ替えない（`available` を無駄に起こさず、下で「変わったか」を
            // 入れ物の同一性で見分けられる）。
            const prev = configsByRoot.get(key)
            if (prev?.github !== found.github || prev.circleci !== found.circleci) configsByRoot.set(key, found)
          })
          // 聞けなかったら何も覚えない（次に切り替えたときにまた聞く）。覚えていた答えは残す。
          .catch(() => {})
          .finally(() => configsInFlight.delete(key))
        configsInFlight.set(key, asking)
      }
      await asking
    }
    const found = configsByRoot.get(key)
    if (!found) return
    if (mode === 'stale' && found === known) return
    const probes: Promise<void>[] = []
    if (found.circleci) probes.push(circleciProbe.ask(shell, root, force && !circleciAvailable.value))
    // origin が GitHub でないと確定しているなら `gh` は探さない（答えを使う者が居ない）。
    if (found.github && force && !issuesStore.visible && !issuesStore.ruledOut) probes.push(issuesStore.detect(true))
    await Promise.all(probes)
  }

  /** 今のプロジェクトで `p` を取るときの `Source`。使えない CI なら null。 */
  function sourceOf(p: CiProvider | null): Source | null {
    const project = projectStore.currentProject
    if (!project || !p || !available.value.includes(p)) return null
    return { shell: project.shell, root: projectStore.activeRoot, provider: p }
  }

  /**
   * 開いている run の job を取る。**応答は取りに行った一覧の、その時点で開いている行にだけ
   * 入れる**（待っているあいだに閉じられたりする）。
   */
  async function loadJobs(source: Source, list: RunList, run: CiRun): Promise<void> {
    const entry = list.jobs.get(run.id)
    if (!entry || entry.loading) return
    entry.loading = true
    entry.forState = run.state
    // 取り直しのあいだも、読めていた中身は残す（消すと行が畳まれて見える）。
    // **一覧の seq とは突き合わせない**: 一覧はポーリングで 15 秒ごとに取り直すので、seq で
    // 捨てると `loading` を下ろす者が居なくなる。行を閉じたことは、`entry` が入れ替わる
    // ことで見分けが付く。
    const settle = (patch: Partial<JobsEntry>) => {
      if (list.jobs.get(run.id) === entry) Object.assign(entry, patch, { loading: false })
    }
    try {
      const jobs = await ciJobs(source.shell, source.root, source.provider, run.id)
      settle({ jobs, error: null })
    } catch (e) {
      settle({ error: String(e) })
    }
  }

  /** 行を開閉する。開いたときに job を取る。 */
  function toggleExpanded(run: CiRun) {
    const list = current.value
    const source = sourceOf(provider.value)
    if (!list || !source || list.jobs.delete(run.id)) return
    list.jobs.set(run.id, { jobs: null, error: null, loading: false, forState: run.state })
    void loadJobs(source, list, run)
  }

  /**
   * 一覧を取り直したあと、開いている行の job を合わせる。**取り直すのは実行中の run と、
   * 状態が変わった run だけ**（終わった run の job は変わらないので、ポーリングのたびに
   * CLI を起こさない）。一覧から消えた run の行は捨てる。
   */
  function syncJobs(source: Source, list: RunList) {
    for (const [id, entry] of list.jobs) {
      const run = list.items.find((r) => r.id === id)
      if (!run) list.jobs.delete(id)
      else if (run.state === 'running' || run.state !== entry.forState) void loadJobs(source, list, run)
    }
  }

  /**
   * 取得の本体（`loading` と、古い応答の扱いは `fetchInto`）。
   *
   * 書き込み先は呼んだ時点の一覧に固定する（取得中にタブやプロジェクトを切り替えても、
   * 応答は取りに行った側へ入る）。
   */
  async function load(silent = false, p: CiProvider | null = provider.value): Promise<void> {
    const source = sourceOf(p)
    const key = source && listKey(source.provider)
    if (!source || !key) return
    const list = lists.take(key)
    const branch = branchFilter.value
    list.silent = silent
    const updated = await fetchInto(list, async () => {
      const result = await ciList(source.shell, source.root, source.provider, LIMIT, branch)
      return { items: result.runs, error: result.error }
    })
    if (!updated) return
    if (list === current.value) syncJobs(source, list)
    // もう見せていない一覧の job は取らない（行の数だけ CLI が起きる）。戻ったときに
    // 一覧から取り直させて、そこで合わせる。
    else if (list.jobs.size) list.stale = true
  }

  /** 更新ボタン。設定と CLI の検出もやり直す（CLI を入れたあと、ここから戻れるように）。 */
  async function refresh(): Promise<void> {
    if (busy.value) return
    detecting.value = true
    try {
      await detect('force')
    } finally {
      detecting.value = false
    }
    await load()
  }

  /** パネルを見せるときの取得。残してある一覧が使えるなら走らない（`needsFetch`）。 */
  async function ensureLoaded(): Promise<void> {
    if (!branchPending.value && needsFetch(current.value, MAX_AGE_MS)) await load()
  }

  /**
   * run の状態を変える操作を 1 つ実行する。`ask` が確認を出して、操作と対象の id を返す
   * （断ったら null）。確認の中身は `lib/ciActions.ts`。流れは `issuesStore.act` と同じ:
   * シェルと root は呼んだ時点のものを使い、失敗は CLI の文面をダイアログに出し、CLI まで
   * 進んだら失敗しても取り直す。
   *
   * **済んだ行は落とさない**（issue のクローズと違い、再実行も中止も行は残って状態が変わる）。
   * 代わりに `watchUntil` を立てて、変化が一覧に出るまでポーリングを続ける。古い印は、
   * ほかのブランチで絞った一覧にも付ける（同じ run が載っている）。
   */
  async function act(ask: () => Promise<{ action: CiAction; ids: string[] } | null>): Promise<void> {
    const project = projectStore.currentProject
    const p = provider.value
    if (!project || !p || actingIn.has(project.id)) return
    const { id, shell } = project
    const allBranches = projectListKey(project, p, '')
    const root = projectStore.activeRoot
    let attempted = false
    actingIn.add(id)
    try {
      const request = await ask()
      if (!request) return
      attempted = true
      await ciAct(shell, root, p, request.action, request.ids)
    } catch (e) {
      await infoDialog(t('ci.actionFailed', { error: String(e) }))
    } finally {
      actingIn.delete(id)
      if (attempted) {
        for (const list of lists.matching(allBranches)) invalidateList(list)
        watchUntil.set(id, Date.now() + WATCH_AFTER_ACT_MS)
        if (projectStore.currentProject?.id === id) void load(false, p)
      }
    }
  }

  /** プロジェクトを切り替えるときに、見せ方だけを戻す。**一覧は捨てない**（#795）。 */
  function clear() {
    filter.value = ''
  }

  // --- ポーリング ---------------------------------------------------------------

  /**
   * 操作の直後に、実行中の run が無くても取り直しを続ける期限（プロジェクトの id → epoch ms）。
   * **切り替えても消さない**: 操作の直後に取った一覧はまだ古いことがあり、残しておくので、
   * 消すと戻ったときに「新しい一覧」として出たまま取り直されない。
   */
  const watchUntil = reactive(new Map<string, number>())
  const watching = computed(() => watchUntil.has(projectStore.currentProject?.id ?? ''))
  const panelOpen = computed(() => useSidebarStore().isVisible('ci'))
  const hasRunning = computed(() => runs.value.some((r) => r.state === 'running'))

  /**
   * ポーリングするか。**パネルを開いていて、実行中の run があるあいだだけ**（フォーカスは
   * `useFocusPolling` が見る）。全部終わったら止まるので、見ているだけの人に外部プロセスの
   * 起動を払わせない。
   */
  const shouldPoll = computed(() => panelOpen.value && visible.value && (hasRunning.value || watching.value))

  function tick() {
    // 取得中なら重ねない（遅い回線で、前の応答を待たずに次を撃つことになる）。
    if (!shouldPoll.value || loading.value) return
    // 取ったばかりの一覧は取り直さない（プロジェクトを切り替えてもタイマーの周期は変わらない）。
    // 失敗のあとは間を空ける: 前の一覧を残すので実行中の run が見えたままで、ポーリングが
    // 止まらない。半周期の余裕は、タイマーのわずかなずれで 1 周ぶん余計に待たないため。
    const list = current.value
    const wait = list?.error ? RETRY_AFTER_ERROR_MS : POLL_MS
    if (list && Date.now() - list.triedAt < wait - POLL_MS / 2) return
    // 期限が切れていても、この 1 回は取る（別のプロジェクトを見ているあいだに切れていると、
    // 操作のあとの状態をまだ 1 度も取れていないことがある）。
    const id = projectStore.currentProject?.id
    if (id && Date.now() > (watchUntil.get(id) ?? Number.POSITIVE_INFINITY)) watchUntil.delete(id)
    void load(true)
  }

  // **ストアの setup 直下で張る**（`useFocusPolling` の doc）。
  const polling = useFocusPolling([{ every: POLL_MS, tick }])
  watch(shouldPoll, (on) => (on ? polling.start() : polling.stop()), { immediate: true })

  // 検出もここで 1 回だけ張る（`stores/issues.ts` の watcher と同じ理由）。
  //
  // **どちらの設定も無いと覚えている root へ戻ってきたときは、聞き直す。** 監視が見ているのは
  // 今の root だけなので、別のプロジェクトを見ているあいだに足された設定（裏のターミナルで
  // エージェントが足したワークフロー）は、下の受け口には届かない。アイコンが出ていないので
  // 更新ボタンも押せない。設定が 1 つでもあれば聞かない（アイコンが出ていて、更新ボタンが届く）。
  watch(
    [rootKey, currentShell],
    () => {
      const known = configs.value
      void detect(known && !known.github && !known.circleci ? 'stale' : 'idle')
    },
    { immediate: true },
  )

  // 開いているあいだに設定のディレクトリが増減したら聞き直す。**更新ボタンだけに任せない**:
  // あれはパネルの中にあり、設定が無いと覚えたリポジトリではアイコンごと出ていないので届かない
  // （ワークフローを初めて足したリポジトリで、ウィンドウを開き直すまで CI が出なかった）。
  // 監視が見ているのは今の root だけ。裏のプロジェクトのぶんは、戻ってきたときに上の watch が拾う。
  //
  // **知らせが落ち着くまで待ってから 1 回だけ聞く**（`RECHECK_DELAY_MS`）。ブランチの切り替えは
  // 知らせが何回かに分かれて届くので、そのたびに聞くと WSL では `wsl.exe` が並ぶ。stash や
  // rebase の途中で一瞬だけ消えるディレクトリを「無い」と覚えて、開いている CI パネルを
  // 逃がす（`ruledOut`）ことも減る。
  let recheckTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleRecheck() {
    const key = rootKey.value
    if (!key) return
    clearTimeout(recheckTimer)
    recheckTimer = setTimeout(() => {
      // 待つあいだに切り替えられたら聞かない（切り替え先は `detect()` が自分で聞く）。
      if (rootKey.value === key) void detect('stale')
    }, RECHECK_DELAY_MS)
  }
  fsWatcher.onFileChange((files) => {
    const project = projectStore.currentProject
    if (!project) return
    // **まだ答えを覚えていないあいだも見る**（どちらも無いものとして）。最初の問い合わせは
    // WSL では数秒かかることがあり、そのあいだに足された設定を、変更の前に見た答えで
    // 覚えてしまう。
    const known = configs.value ?? { github: false, circleci: false }
    const platform = shellToPlatform(project.shell)
    if (ciConfigsMayHaveChanged(projectStore.activeRoot, files, known, platform)) scheduleRecheck()
  })
  // 届かなかった変更がある（`useFsWatcher.ts` の `ResyncReason`）。
  // 最初の問い合わせが失敗して何も覚えていないとき（distro が落ちていた等）も、ここで聞く。
  fsWatcher.onResync(scheduleRecheck)

  // ブランチの絞り込みが変わったら、出すのは別の一覧になる（鍵が変わる）ので、要れば取る。
  // `branchPending` も見るのは、detached のように「status は届いたが絞り込みは null のまま」の
  // とき、待たせていた最初の取得を始める者が要るため。
  watch([branchFilter, branchPending], () => {
    if (panelOpen.value && visible.value) void ensureLoaded()
  })

  return {
    available,
    visible,
    ruledOut,
    provider,
    setProvider,
    runs,
    filtered,
    error,
    shownSince,
    loading,
    acting,
    busy,
    filter,
    branchOnly,
    setBranchOnly,
    jobsOf: (id: string) => current.value?.jobs.get(id) ?? null,
    toggleExpanded,
    act,
    refresh,
    ensureLoaded,
    clear,
  }
})
