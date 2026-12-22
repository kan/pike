import { listen } from '@tauri-apps/api/event'
import { computed, ref } from 'vue'
import { t } from '../i18n'
import { normalizeSep, wslUncToNative } from '../lib/paths'
import { fsWatchStart, fsWatchStop } from '../lib/tauri'
import { useTabStore } from '../stores/tabs'
import { installKey, isWindowsShell, type ShellType } from '../types/tab'
import { askOnce } from './useConfirmDialog'

export interface FsChangeEntry {
  path: string
  kind: 'create' | 'modify' | 'delete'
}

const SAVE_TTL_MS = 2000

/**
 * 自分が書いたファイルの印。**通知 1 回ぶんで使い切る**（#276）。
 *
 * 以前は「保存から 2 秒のあいだの通知を全部捨てる」形で、しかも保存のたびに窓が延びた。
 * 自動保存（#262）を 2 秒より短い間隔で走らせると窓が開きっぱなしになり、**その最中に
 * エージェントが同じファイルを書いても外部変更として届かない**。届かなければ警告バーも
 * 出ず、「警告中は自動保存しない」というガードも素通りして、次の自動保存が相手の変更を
 * 黙って上書きする。
 *
 * 1 回の書き込みが生む通知は 1 回（Rust 側の `EventBuffer` がパスで畳んでから送る）なので、
 * 使い切りにすれば「自分のぶんを 1 回吸って、次からは他人のもの」になる。まとめ切れずに
 * 2 回に割れたときは、余ったほうが外部変更として出る。clean なタブなら同じ内容で読み直す
 * だけ、dirty なら消せる警告バーが 1 回出る。**黙って上書きするより、消せる誤検知を採る。**
 *
 * **`isRecentlySaved` が真を返した時点で落とす。** 判定と消費が同じ 1 回なので、
 * 「1 回ぶんで使い切る」がそのまま読める。**読む人を 2 人目にしないこと**: 同じバッチで
 * 2 つのリスナが呼ぶ形にすると、先に呼んだほうが印を食べて、後ろのリスナには自分の
 * 書き込みが他人のものとして届く（配り終えてから落とす仕組みが要る）。
 */
const selfWrites = new Map<string, number>()

export function markRecentlySaved(path: string) {
  // Keys are separator-normalized: editor tab paths can mix `/` and `\` on
  // Windows while watcher events always use `\`.
  selfWrites.set(normalizeSep(path), Date.now() + SAVE_TTL_MS)
}

export function isRecentlySaved(path: string): boolean {
  const key = normalizeSep(path)
  const expires = selfWrites.get(key)
  if (expires === undefined) return false
  selfWrites.delete(key)
  return Date.now() < expires
}

interface FsChangedPayload {
  watcherId: string
  changedDirs: string[]
  changedFiles: FsChangeEntry[]
}

/**
 * 監視が落ちた知らせ（#385）。**綴りの正本は Rust の `WatchFailReason`**（camelCase で
 * serialize される）。`watcher.<reason>` の i18n キーもこの綴りで引く。
 */
interface FsWatchFailedPayload {
  watcherId: string
  reason: 'missingTool' | 'watchLimit' | 'other'
  detail: string
}

/**
 * 案内に出す理由。**Rust の 3 つに `wslUnc` を足した集合**（#385）。
 *
 * `wslUnc` だけはフロントが自分で立てる。あれは「監視は動いているが、WSL の中からの
 * 変更は届かない」という**警告**で、Rust から見れば失敗ではない（`notify` は成功を返す）。
 * しかも判定に要るのはシェルの種別とルートの綴りだけで、どちらも `start()` が持っている。
 */
type WatchNoticeReason = FsWatchFailedPayload['reason'] | 'wslUnc'

/**
 * 監視についての知らせ 1 件（#385）。
 *
 * **理由と文言を別々の ref にしないこと。** 3 か所すべてで対で代入・対でクリアされるので、
 * 分けると「理由は null なのに文言は前回のまま」という表せてはいけない状態が作れる。
 */
interface WatchNotice {
  reason: WatchNoticeReason
  /** 実際に出た文言（`wslUnc` ではルート）。理由を当てられなかったときの手がかり。 */
  detail: string
}

/**
 * `inotify-tools` を入れる 1 行。**パッケージマネージャを当てる**のは、WSL の distro が
 * Ubuntu とは限らないため。当たらなければそのまま案内が出るので、ターミナルで見た人が
 * 自分で直せる。
 */
const INSTALL_INOTIFY =
  'if command -v apt-get >/dev/null; then sudo apt-get install -y inotify-tools; ' +
  'elif command -v dnf >/dev/null; then sudo dnf install -y inotify-tools; ' +
  'elif command -v pacman >/dev/null; then sudo pacman -S --noconfirm inotify-tools; ' +
  'elif command -v apk >/dev/null; then sudo apk add inotify-tools; ' +
  'elif command -v zypper >/dev/null; then sudo zypper install -y inotify-tools; ' +
  'else echo "inotify-tools を手で入れてください"; fi'

/**
 * 「入れますか」を聞いたことの記録。**シェルの導入単位ごと**。distro を跨いで 1 回に
 * すると、別の distro のプロジェクトを開いたときに聞かれないまま監視が死ぬ。
 */
const ASKED_KEY = 'pike:inotify-asked'

type DirChangeHandler = (dirs: string[]) => void
type FileChangeHandler = (files: FsChangeEntry[]) => void

const currentWatcherId = ref<string | null>(null)
/**
 * いま出ている知らせ（#385）。null なら何も出さない。出し分けは `reason` を見る
 * （**文面で分岐しないこと**: 翻訳を変えると黙って壊れる）。
 */
const notice = ref<WatchNotice | null>(null)
/**
 * 案内に出す一文。**翻訳結果を ref に焼き込まないこと**: `t()` は呼んだ時点で解決するので、
 * 入れてしまうと UI 言語を切り替えても帯だけ古い言語のまま残る。computed にすれば `locale`
 * への依存が張られて追従する。
 */
const noticeText = computed(() => (notice.value ? t(`watcher.${notice.value.reason}`) : null))
const dirHandlers: DirChangeHandler[] = []
const fileHandlers: FileChangeHandler[] = []
/**
 * 取り直しを頼む理由。`restarted` は監視を張り直した（`restart` の doc）、`missed` は監視は
 * 動いているが通知の一部を取りこぼした（#789）。`missed` は `npm install` やビルドのあいだに
 * 繰り返し届くので、変わっていないものに警告を出したり表示を作り直したりしない。
 */
type ResyncReason = 'restarted' | 'missed'
type ResyncHandler = (reason: ResyncReason) => void
/** 何が変わったか分からないときに呼ぶ受け手（`onResync`）。 */
const resyncHandlers: ResyncHandler[] = []

let initialized = false

async function init() {
  if (initialized) return
  initialized = true

  await listen<FsChangedPayload>('fs_changed', (event) => {
    const { watcherId, changedDirs, changedFiles } = event.payload
    if (watcherId !== currentWatcherId.value) return
    for (const h of dirHandlers) h(changedDirs)
    for (const h of fileHandlers) h(changedFiles)
  })

  // 続けて届いたぶんは Rust がまとめてから送る（`MissedNotice`）。
  await listen<{ watcherId: string }>('fs_missed', (event) => {
    if (event.payload.watcherId !== currentWatcherId.value) return
    for (const h of resyncHandlers) h('missed')
  })

  await listen<FsWatchFailedPayload>('fs_watch_failed', (event) => {
    const { watcherId, reason, detail } = event.payload
    if (watcherId !== currentWatcherId.value) return
    // 監視はもう動いていない。id を落として、以後のイベントを拾わないようにする。
    // **`fsWatchStop` は投げない**: 子は既に終わっていて、後始末（ハンドルの削除と
    // flush スレッドの停止）は Rust 側が自分で済ませる。ここで投げると、死んだ PID に
    // `taskkill` を撃つことになる（Windows が再利用していれば無関係なプロセスを殺す）。
    currentWatcherId.value = null
    notice.value = { reason, detail }
    if (reason === 'missingTool') void askToInstallInotify()
  })
}

/** 直近の監視の材料。落ちたあと入れ直したときに、同じ相手で張り直すために持つ。 */
let lastTarget: { shell: ShellType; root: string } | null = null

/**
 * 監視を出し入れする操作の列（#433）。**1 つずつ順に走らせる。**
 *
 * `fsWatchStart` を待っているあいだは `currentWatcherId` がまだ null なので、そこへ次の
 * `start` が重なると、止める相手を知らないまま 2 本目を立てる。先に返った id は上書きされ、
 * ウィンドウを閉じるまで誰も止めない（WSL では `inotifywait` が 1 本余り、watch の上限も
 * 二重に使う）。入口がプロジェクトの切り替えだけだったころは重なりにくかったが、帯の
 * 「再開」で人が押せるようになった。
 */
let queue: Promise<void> = Promise.resolve()

function enqueue(op: () => Promise<void>): Promise<void> {
  const run = queue.then(op)
  // 失敗しても列は止めない（次の操作まで道連れにしない）。
  queue = run.catch(() => {})
  return run
}

async function doStop() {
  if (!currentWatcherId.value) return
  try {
    await fsWatchStop(currentWatcherId.value)
  } catch {
    /* ignore */
  }
  currentWatcherId.value = null
}

async function doStart(shell: ShellType, root: string) {
  await doStop()
  lastTarget = { shell, root }
  try {
    currentWatcherId.value = await fsWatchStart(shell, root)
    notice.value = unwatchableWslUnc(shell, root) ? { reason: 'wslUnc', detail: root } : null
  } catch (e) {
    notice.value = { reason: 'other', detail: String(e) }
  }
}

const start = (shell: ShellType, root: string) => enqueue(() => doStart(shell, root))
const stop = () => enqueue(doStop)

/**
 * 落ちた監視を、同じ相手で張り直す（#433。帯の「再開」と、`inotify-tools` を入れた直後）。
 *
 * **張り直しただけでは足りない。** 止まっていたあいだの変更は 1 件も届いていないので、
 * そのままだとファイルツリーも開いているエディタも古いまま「監視は動いている」ことになる。
 * 何が変わったかは分からないので、受け手（`onResync`）がそれぞれ見えているものを取り直す。
 *
 * **張り直せなかったら受け手は呼ばない**（帯が失敗の理由に差し替わるだけ）。WSL は
 * spawn が成功してから子が落ちることがある（`fs_watch_failed` で届く）ので、その場合は
 * 受け手が走ったあとに帯が戻る。取り直しは無害なので、そこまでは待たない。
 *
 * **順番が来たときに監視が動いていれば何もしない。** 相手（`lastTarget`）も動いているかも、
 * 押した時点ではなく順番が来た時点で見る。連打の 2 回目と、切り替えの `start` を待って
 * いるあいだに押された 1 回がここで落ちる。
 */
function restart() {
  return startAgain(false)
}

/**
 * WSL を再起動したあとの張り直し（#769）。**監視が動いていることになっていても張り直す**:
 * `inotifywait` は WSL と一緒に死んでいて、その知らせ（`fs_watch_failed`）がまだ届いて
 * いないだけのことがある。
 */
function recover() {
  return startAgain(true)
}

/** `restart` と `recover` の実体。`evenIfRunning` が偽なら、動いている監視には触らない。 */
function startAgain(evenIfRunning: boolean) {
  return enqueue(async () => {
    const target = lastTarget
    if (!target || (currentWatcherId.value && !evenIfRunning)) return
    await doStart(target.shell, target.root)
    if (currentWatcherId.value) for (const h of resyncHandlers) h('restarted')
  })
}

/**
 * Windows の種別で WSL のディレクトリを開いている（#385）。
 *
 * そのとき監視に使われるのは `ReadDirectoryChangesW` で、**開始は成功するのに WSL の中
 * からの書き込みが 1 件も届かない**（9p 越しでは通知が上がらない。2026-09-21 にこの開発機で
 * 実測: 開始 OK / 受信 0 件）。Windows 側から書いたぶんは届くので監視は止めず、**帯だけ
 * 出す**。エラーが無いぶん、これは `inotify-tools` の不在より気付きにくい。
 *
 * **判定をフロントに置いてあるのは、根がプロジェクトの種別だから。** 直し方は「WSL の
 * プロジェクトとして登録し直す」で、そこは Rust が知らない。
 */
function unwatchableWslUnc(shell: ShellType, root: string): boolean {
  return isWindowsShell(shell) && wslUncToNative(root) !== null
}

/**
 * `inotifywait` が無いので入れるか聞く（#385）。
 *
 * **ダイアログで聞くのは、これが WSL では必須だから。** 入っていないと外部の変更が
 * 一切届かず、しかも**静かに**届かない（エージェントがファイルを書いてもエディタが
 * 古いまま）。以前はファイルツリーのパネルにだけ案内を置いていたが、そもそもその案内が
 * 出ない作りだったうえ、パネルを開いていない人には届かなかった。
 *
 * **聞くのはシェルの導入単位ごとに 1 度**。断った人に切り替えのたび聞かない。以後は
 * パネルと設定画面の帯が残る。
 */
async function askToInstallInotify() {
  const target = lastTarget
  if (!target) return
  // **`shellId` ではなく `installKey`**。distro ごとに 1 度で、Windows の 4 シェルは同じ
  // 1 つにまとまる。譲り方と記録の順序は `askOnce` の doc。
  if (await askOnce(ASKED_KEY, installKey(target.shell), t('watcher.installPrompt'))) installInotify()
}

/**
 * インストールを実際に走らせる（#385）。
 *
 * **「聞いたか」を見ない。** パネルと設定画面のボタンはここを呼ぶが、そのボタンが出て
 * いる時点で提案は必ず済んでいる（断ったか、割り込まれたか）。`askToInstallInotify` を
 * そのまま繋ぐと、記録に当たって**押しても何も起きないボタン**になる。
 */
function installInotify() {
  const target = lastTarget
  if (!target) return
  useTabStore().runCommandTab(INSTALL_INOTIFY, target.root, target.shell, {
    title: t('watcher.installTitle'),
    keepOnError: true,
    // 入ったら張り直す。**切り替えで相手が変わっていたら何もしない**（`lastTarget` を
    // 見るので、そのときは新しい相手の監視が既に動いている）。入れるまでのあいだの
    // 変更も届いていないので、帯の「再開」と同じ道を通す。
    onExit: (code) => {
      if (code === 0 && lastTarget === target) void restart()
    },
  })
}

function onDirChange(handler: DirChangeHandler) {
  dirHandlers.push(handler)
  return () => {
    const idx = dirHandlers.indexOf(handler)
    if (idx >= 0) dirHandlers.splice(idx, 1)
  }
}

function onFileChange(handler: FileChangeHandler) {
  fileHandlers.push(handler)
  return () => {
    const idx = fileHandlers.indexOf(handler)
    if (idx >= 0) fileHandlers.splice(idx, 1)
  }
}

/** 届かなかった変更があるときに呼ばれる。見えているものを取り直す場所（`ResyncReason` の doc）。 */
function onResync(handler: ResyncHandler) {
  resyncHandlers.push(handler)
  return () => {
    const idx = resyncHandlers.indexOf(handler)
    if (idx >= 0) resyncHandlers.splice(idx, 1)
  }
}

export const fsWatcher = {
  init,
  start,
  stop,
  restart,
  recover,
  onDirChange,
  onFileChange,
  onResync,
  notice,
  noticeText,
  installInotify,
}
