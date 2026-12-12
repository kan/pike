// Pike が同梱する Claude Code の mod（#437）。Pike のターミナルで動く claude から、
// アカウントの申告・入力待ちの知らせ・レート制限・ターミナルごとの状態を Pike へ渡す。
//
// **渡し方は `pike agent-hook` を起こすだけ**（受け側の正本は `src-tauri/src/agent_hook.rs`）。
// この mod が持つのは「いつ、何を付けて起こすか」だけで、申告の置き場も配送も Rust の側にある。
//
// **Pike のターミナルの外では何もしない**（`PIKE_PTY_ID` と `PIKE_HOOK_EXE` が無い）。
// 利用者がこのフォルダを別の場所から読み込ませても、起こす相手が居ない。
//
// **セッションを待たせない。** `pike` の起動は待たずに `next(e)` へ進む（失敗も握り潰す）。
// 例外は 2 つ。目印の環境変数を立てるところ（`markCarrying`）と、セッションの終わり
// （待たないと、起こす前にプロセスが終わる）。
//
// **`classic.*` に頼らない（#718）。** Claude Code の組み込みの `cc-plugin-sec-default` が
// 外側にいる環境では、この mod の `classic.*` だけが飛ばされる（`agent_mod.rs` の doc）。
// 待ちは `session.state`、完了は `turn.complete`、開始は `session.start` と `session.load` で
// 取る。`classic.*` を残してあるのは、`session.state` を持たない版（2.1.333 より前）のため。
import type { EngineInterface, Register, SessionState, Timer } from 'claude-code'

/** レートの報告の最短間隔。ターンのたびにプロセスを起こさない。 */
const USAGE_INTERVAL_MS = 60_000
/** 枠が動いたときの最短間隔。動くたびに送ると、応答のたびにプロセスが立つ。 */
const USAGE_CHANGED_MS = 15_000
/** ターンが終わってから、放置の知らせを送るまで。Claude Code の `idle_prompt` と同じ（実測）。 */
const IDLE_NOTICE_MS = 60_000

/**
 * `Notification` の種類 → Pike の契機（`agent_hook.rs` の `NoticeKind`）。載っていない種類は
 * 知らせない。使うのは `session.state` を持たない版だけ。
 */
const NOTICE_EVENTS: Record<string, string> = {
  permission_prompt: 'waiting',
  agent_needs_input: 'waiting',
  elicitation_dialog: 'waiting',
  idle_prompt: 'idle',
}

type Pike = {
  exe: string
  installKey: string
  /** 走っている Pike へ届ける配送があるか（Pike が `PIKE_HOOK_LIVE` で知らせる。無い OS がある）。 */
  live: boolean
}

let lastUsageAt = 0

/**
 * `session.state` が届く版か（`session.start` で `hasStateEvents` を見るか、届いた時点で立てる）。届く版では
 * 待ちと放置をそちらで取り、`classic.*` の同じ役目のものは何もしない（二重に送らない）。
 */
let stateEvents = false

/** 開始を報告したセッション id。同じセッションを 2 度報告しないために覚える。 */
let reportedSession: string | undefined

/**
 * 最後に送ったターミナルの状態。`session.state` は「何をしているか」だけを言うので、
 * 待ちが明けたのか、ターンが始まったのかをここと比べて決める。
 */
let phase: 'idle' | 'running' | 'waiting' = 'idle'

/** ターンが終わってから、まだ放置の時計を掛けていないか。 */
let turnEnded = false
/** 最後に届いた `session.state`。`turn.complete` とどちらが先に来ても時計を掛けられるように覚える。 */
let sessionStatus: SessionState['status'] | undefined
let idleTimer: Timer | undefined

/**
 * 設定ディレクトリ。記録の場所が読めないとき（`whereOf`）だけ使う。**Claude Code と同じ規則で
 * 組み立てる**: `CLAUDE_CONFIG_DIR` があればそれ、無ければホームの `.claude`。
 *
 * ホームは、`HOME` が POSIX のパスならそれ（WSL・macOS。WSL では `WSLENV` で
 * `USERPROFILE` が渡っていることがあるので、そちらを先に見ない）。そうでなければ
 * Windows で動く claude なので `USERPROFILE`（Claude Code の `os.homedir()` と同じ）。
 */
let configDirCache: string | undefined

async function configDirOf($: EngineInterface): Promise<string | undefined> {
  if (configDirCache) return configDirCache
  const explicit = await $.env.get('CLAUDE_CONFIG_DIR')
  if (explicit) return (configDirCache = explicit)
  const posixHome = await $.env.get('HOME')
  const home = posixHome?.startsWith('/') ? posixHome : (await $.env.get('USERPROFILE')) || posixHome
  if (!home) return undefined
  const sep = home.includes('\\') ? '\\' : '/'
  return (configDirCache = `${home.replace(/[\\/]+$/, '')}${sep}.claude`)
}

/**
 * どのアカウントかの手がかり。申告とレートの報告に添える。記録の場所（実際に書いている
 * 場所なので確か）を先に読み、`$.session.info` を持たない版と、記録を残さない
 * セッションでは設定ディレクトリを組み立てる。
 */
async function whereOf($: EngineInterface): Promise<{ transcript_path?: string; config_dir?: string }> {
  try {
    const { transcriptPath } = await $.session.info()
    if (transcriptPath) return { transcript_path: transcriptPath }
  } catch {
    // この版には無い。
  }
  return { config_dir: await configDirOf($) }
}

/** 読めた結果は覚える。どれも Pike が PTY の環境に置いた値で、セッションの途中で変わらない。 */
let pikeCache: Pike | undefined

async function pikeOf($: EngineInterface): Promise<Pike | undefined> {
  if (pikeCache) return pikeCache
  const exe = await $.env.get('PIKE_HOOK_EXE')
  const pty = await $.env.get('PIKE_PTY_ID')
  if (!exe || !pty) return undefined
  pikeCache = {
    exe,
    installKey: (await $.env.get('PIKE_INSTALL_KEY')) ?? '',
    live: (await $.env.get('PIKE_HOOK_LIVE')) === '1',
  }
  return pikeCache
}

/**
 * 知らせと状態の報告の宛先。**走っている Pike へ届ける配送が無い環境では `undefined`**
 * （`Pike.live`）で、そこではプロセスを起こさない。申告とレートの報告は `pikeOf` を使う
 * （ファイルに書くものなので、配送に依らない）。
 */
async function liveOf($: EngineInterface): Promise<Pike | undefined> {
  const pike = await pikeOf($)
  return pike?.live ? pike : undefined
}

/**
 * **この mod が知らせを運んでいる目印。** 以前の版の Pike が `settings.json` に登録した hook は、
 * これを見て何もせずに終わる（`agent_hook.rs` の `MOD_ENV`。二重の通知を防ぐ）。
 *
 * **待ちを知らせられると分かってから立てる**（`session.state` が届く版か、`classic.*` が
 * 届いたとき）。どちらでもない環境で立てると、登録済みの hook まで黙って待ちが届かなくなる。
 *
 * 名前を定数に括り出さないのは、Claude Code が `$.env` の引数にリテラルを求めるため
 * （変数を渡すと mod 全体の読み込みが断られる）。
 */
async function markCarrying($: EngineInterface): Promise<void> {
  await $.env.set('PIKE_AGENT_MOD', '1')
}

/** 目印が立っているか。**変数に覚えない**: mod が読み直されると、変数だけが初期化される。 */
async function isCarrying($: EngineInterface): Promise<boolean> {
  return (await $.env.get('PIKE_AGENT_MOD')) === '1'
}

/** `pike agent-hook` を起こす。**待たない**（呼び出し側は `void` で捨てる）。 */
async function report($: EngineInterface, pike: Pike, flags: string[], payload: unknown): Promise<void> {
  const argv = [pike.exe, 'agent-hook', '--via=mod', `--install-key=${pike.installKey}`, '--agent=claude', ...flags]
  try {
    await $.process.run(argv, { stdin: JSON.stringify(payload), timeoutMs: 10_000 })
  } catch {
    // Pike が居ない・起こせない。セッションには関係が無い。
  }
}

/**
 * 状態の報告（`--state=`）を、起きた順に 1 本ずつ送るための列。
 *
 * **報告は 1 件ごとに別のプロセス**なので、並べて起こすと Pike に届く順が入れ替わる
 * （終わったセッションに「待機中」が後から届いて一覧に残る、中断したターンの「実行中」が
 * 「待機中」の後に届いて印が回り続ける）。前の 1 本が終わってから次を起こす。
 */
let stateQueue: Promise<void> = Promise.resolve()

function enqueue(task: () => Promise<void>): Promise<void> {
  // **失敗を列に残さない。** 残すと、以後の報告が 1 件も走らない。
  stateQueue = stateQueue.then(task).catch(() => {})
  return stateQueue
}

/**
 * セッションが始まったことと、アカウントの申告（stdin）を 1 回で渡す。**同じ id なら送らない**
 * ので、開始に当たるイベントのどれから呼んでもよい（起動のときは `classic.SessionStart` と
 * `session.start`、`/clear` と `/resume` のあとは `classic.SessionStart` と `session.load` の
 * 両方が来る。どれが届くかは版と環境による。ターンの始まりからも呼ぶのは、どれも届かない
 * 版のため）。`again` は同じ id でも送る（圧縮のあと。Pike は開始の報告で、古くなった
 * コンテキストの値を捨てる）。
 *
 * 配送が無い環境では申告だけを渡す（フラグ無しが申告。`agent_hook.rs` の `run_hook`）。
 */
async function reportSession($: EngineInterface, again = false): Promise<void> {
  const pike = await pikeOf($)
  if (!pike) return
  let id: string
  try {
    id = await $.session.id()
  } catch {
    return
  }
  if (id === reportedSession && !again) return
  reportedSession = id
  const flags = pike.live ? ['--state=session', `--session=${id}`] : []
  void enqueue(async () => {
    const cwd = await $.session.cwd().catch(() => undefined)
    await report($, pike, flags, { ...(await whereOf($)), cwd })
  })
}

/** ターンが走っていることを知らせる（始まったときと、確認に答えが出たとき）。 */
async function reportRunning($: EngineInterface): Promise<void> {
  phase = 'running'
  const pike = await liveOf($)
  if (pike) void enqueue(() => report($, pike, ['--state=running'], {}))
}

/**
 * 確認に答えが出た（ツールが走った・失敗した・断られた）ので「実行中」へ戻す。
 * `session.state` を持たない版だけが使う。
 */
async function reportResumed($: EngineInterface): Promise<void> {
  if (!stateEvents && phase === 'waiting') await reportRunning($)
}

/**
 * 答えないと進まないことを知らせる。**知らせ（`--event=`）と状態（`--state=`）を 1 回で渡す**:
 * 知らせは「まだ見ていない」あいだだけの印で、状態は答えるまで続く
 * （`agent_hook.rs` の `StateKind::Waiting`）。
 */
async function reportWaiting($: EngineInterface): Promise<void> {
  phase = 'waiting'
  const pike = await liveOf($)
  if (pike) void enqueue(() => report($, pike, ['--state=waiting', '--event=waiting'], {}))
}

/**
 * ターンが終わったことを、コンテキストの埋まり具合を添えて知らせる。`done` のときは完了の
 * 知らせも同じ 1 回で渡す。
 *
 * **`session.measure` を待たずにここで読む。** あちらは値が動いたときにしか来ないので、
 * 応答の前に中断したターンでは来ず、タブが「実行中」のまま残る。
 */
async function reportIdle($: EngineInterface, done: boolean): Promise<void> {
  phase = 'idle'
  const pike = await liveOf($)
  if (!pike) return
  void enqueue(async () => {
    const flags = ['--state=idle']
    if (done) flags.push('--event=done')
    try {
      const { context } = await $.session.usage()
      // 最初の応答より前（始めたばかり・圧縮の直後）は `tokens` が無い。
      if (context.tokens !== undefined) flags.push(`--context=${context.tokens}/${context.window}`)
    } catch {
      // 読めなくても、終わったことは知らせる。
    }
    try {
      // セッションを再開できる場所（`agent_hook.rs` の `AgentState::root`）。worktree へ
      // 移ると動くので、ターンのたびに読む。
      flags.push(`--root=${await $.session.root()}`)
    } catch {
      // 無ければ、Pike はタブの場所で再開する。
    }
    await report($, pike, flags, {})
  })
}

function stopIdleTimer(): void {
  idleTimer?.cancel()
  idleTimer = undefined
}

/** 放置の時計を掛ける。**ターンの終わりにつき 1 回**（ダイアログを閉じただけでは掛け直さない）。 */
function startIdleTimer($: EngineInterface): void {
  if (!turnEnded) return
  turnEnded = false
  idleTimer = $.clock.after(IDLE_NOTICE_MS, () => {
    void liveOf($).then((pike) => pike && report($, pike, ['--event=idle'], {}))
  })
}

/** この版が `session.state` を送ってくるか（2.1.333 から。同じ版で `$.session.info()` に `state` が付いた）。 */
async function hasStateEvents($: EngineInterface): Promise<boolean> {
  try {
    return (await $.session.info()).state !== undefined
  } catch {
    return false
  }
}

async function onSessionState($: EngineInterface, state: SessionState): Promise<void> {
  stopIdleTimer()
  sessionStatus = state.status
  if (state.status === 'waiting') {
    // `dialog open` は利用者が自分で開いたもの（`/config` など）。待たせてはいない。
    if (state.waitingFor !== 'dialog open') await reportWaiting($)
  } else if (state.status === 'busy') {
    // 待ちが明けた。ターンの始まりは `turn.start` が送る（`busy` はサブエージェントだけが
    // 動いているあいだも続くので、ここで「実行中」と決めない）。
    if (phase === 'waiting') await reportRunning($)
  } else {
    // ターンの外の待ち（裏で動くサブエージェントの確認など）は `turn.complete` が来ない。
    if (phase !== 'idle') await reportIdle($, false)
    startIdleTimer($)
  }
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    if (!(await pikeOf($))) return next(e)
    stateEvents = await hasStateEvents($)
    if (stateEvents) await markCarrying($)
    await reportSession($)
    return next(e)
  })

  // **`session.state` と `session.load` は名前で登録しないこと。** 知らないイベントの名前が
  // 書いてあるだけで、mod 全体の読み込みが断られる（try で囲んでも同じ。2.1.330 で実測）。
  // まとめて受けて、来たものの名前で分ける。
  on('session.*', async ($, e, next) => {
    if (next.event === 'session.state') {
      // 届いたこと自体が証拠。`session.start` の時点ではまだ状態が無いことがあり、mod が
      // 読み直されると、そこで決めた値も消えている。
      if (!stateEvents && (await pikeOf($))) await markCarrying($)
      stateEvents = true
      await onSessionState($, e as SessionState)
    }
    const result = await next(e)
    // `/clear` と `/resume` のあと。新しい id は `next` が済んでから読める。
    if (next.event === 'session.load') await reportSession($)
    return result
  })

  on('classic.SessionStart', async ($, e, next) => {
    if (!(await pikeOf($))) return next(e)
    // `next(e)` が `settings.json` の hook を走らせるので、先に立てる。
    await markCarrying($)
    await reportSession($, e.source === 'compact')
    return next(e)
  })

  // ここから 5 つは、`session.state` を持たない版のための待ちと放置の知らせ。

  on('classic.Notification', async ($, e, next) => {
    if (stateEvents) return next(e)
    const event = NOTICE_EVENTS[e.notification_type]
    // 許可の確認は `PermissionRequest` で知らせ済み（`permission_prompt` は約 6 秒後に来る）。
    const known = phase === 'waiting' && e.notification_type === 'permission_prompt'
    const pike = event && !known ? await liveOf($) : undefined
    if (pike) void report($, pike, [`--event=${event}`], {})
    return next(e)
  })

  on('classic.PermissionRequest', async ($, e, next) => {
    if (!stateEvents) await reportWaiting($)
    return next(e)
  })

  on('classic.PostToolUse', async ($, e, next) => (await reportResumed($), next(e)))
  on('classic.PostToolUseFailure', async ($, e, next) => (await reportResumed($), next(e)))
  on('classic.PermissionDenied', async ($, e, next) => (await reportResumed($), next(e)))

  // 実行中かどうか。**見るのは本線だけ**（サブエージェントのターンも届く）。
  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    turnEnded = false
    await reportSession($)
    await reportRunning($)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    turnEnded = true
    // 完了を知らせるのは応答し終えたときだけ（中断と API のエラーでは知らせない）。
    // 目印が無い環境では、登録済みの hook が知らせる。
    const done = (e.reason === 'answer' || e.reason === 'refusal') && (await isCarrying($))
    await reportIdle($, done)
    // 普段は、このあとに来る `session.state` の `idle` が掛ける。
    if (sessionStatus === 'idle') startIdleTimer($)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    stopIdleTimer()
    turnEnded = false
    phase = 'idle'
    reportedSession = undefined
    const pike = await liveOf($)
    // 列の後ろに並べて待つ。先に送ると、まだ列にいるターンの終わりが後から届く。
    // 利用者が自分で抜けたときは印を付ける（`agent_hook.rs` の `AgentState::left`）。
    // `clear` と `resume` は付けない: 同じプロセスが次のセッションを始めて名乗り直す。
    const left = e.reason === 'prompt_input_exit' || e.reason === 'logout'
    const flags = left ? ['--state=ended', '--left'] : ['--state=ended']
    if (pike) await enqueue(() => report($, pike, flags, {}))
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    // 枠が動いたときは早めに、そうでなければ間隔を空けて送る（「まだこの値」という鮮度のため）。
    const since = Date.now() - lastUsageAt
    const due = since >= (e.changed.includes('rateLimits') ? USAGE_CHANGED_MS : USAGE_INTERVAL_MS)
    const pike = due && e.rateLimits.length > 0 ? await pikeOf($) : undefined
    if (pike) {
      lastUsageAt = Date.now()
      void report($, pike, ['--usage'], { ...(await whereOf($)), rate_limits: e.rateLimits })
    }
    return next(e)
  })
}
