//! エージェントから Pike へ伝える口（#299 のアカウントの申告と、#265 の入力待ちの通知）。
//! 呼ぶのは同梱の mod（`agent_mod.rs`）だけ。
//!
//! `claude_usage::config` の解決（`.envrc` → シェルの環境変数 → 既定）は「これから
//! 起動する `claude` がどの設定ディレクトリを見るか」を**起動前に予測する**もので、
//! 起動ラッパーがシェル関数で `CLAUDE_CONFIG_DIR` を被せる運用では両方の入力に
//! 現れない。**予測をやめ、起動した本人に申告させる**のがこのモジュール。
//!
//! ## 経路
//!
//! セッションが始まると mod が `pike agent-hook` を起動し、stdin に JSON を渡す。
//! `transcript_path`（`<config dir>/projects/<slug>/<session_id>.jsonl`）から設定
//! ディレクトリが確定する（`WherePayload`）。
//!
//! **hook プロセスは Tauri を起動しない。** `main.rs` の先頭で分岐して、申告を
//! ファイルへ書いて終わる。プロセスの起動と数 KB の書き込みだけなので、セッション
//! 開始に体感できるコストを載せない。
//!
//! **申告は走っている Pike へ知らせない。** 反映は `claude_usage::config` の
//! キャッシュがこのファイルの mtime を見ることで起きる（`declarations_mtime`）。
//! IPC で「捨てろ」と伝える形も書けるが、(1) 受け側がメインスレッドなので、解決の
//! ロックを待つあいだ UI が止まりうる、(2) single-instance の WM_COPYDATA は Windows
//! にしか無いので非 Windows だけ遅れる、(3) 申告 1 件のために全プロジェクトの解決を
//! 捨てることになる。入力の更新時刻を見れば、3 つとも起きない。
//!
//! ## 入力待ちの通知（#265）
//!
//! 通知は `--event=` 付きで呼ばれ、**こちらは走っている Pike へ届ける**
//! （`notify_running_pike`）。即時性が要るのでファイル越しでは間に合わず、上の 3 つの
//! 理由もここには当てはまらない（配送は解決のロックを取らない）。
//!
//! 経路は single-instance の WM_COPYDATA（`wait::send_to_first_instance`）で、**WSL の
//! 中からでも届く**: interop で起動された `pike.exe` は Windows プロセスなので
//! `FindWindowW` がそのまま効く（`pike --wait` と同じ）。**配送は Windows にしか無い**ので、
//! 他の OS では mod が通知のために `pike` を起こさない（`agent_mod.rs` の `LIVE_ENV`）。
//! 宛先は開発版とインストール版の両方を探す（`wait::send_notice_to_first_instance`）。
//!
//! どのターミナルかは `PIKE_PTY_ID`（`pty::apply_pike_env` が export し、WSL へは
//! `WSLENV` 経由で渡る）で決まる。cwd では紐付けられない: 同じディレクトリで 2 枚
//! 開くと区別できない。
//!
//! ## ターミナルごとの状態（#437）
//!
//! 同梱の mod は、セッションの開始と終了・ターンの開始と終了を `--state=` 付きで知らせる
//! （`StateKind`）。**配送は通知と同じ**（`send_to_running_pike`）で、受けたウィンドウは
//! タブへ写す（フロントの `composables/useAgentRun.ts`）。
//!
//! ## `settings.json` に残っている hook からは受けない（#738）
//!
//! v0.78 までは、利用者の `settings.json` に同じ契機の hook を登録していた（#718 でやめた）。
//! **その行が残っている環境でも、`--via=mod` の無い呼び出しは何もせずに終わる**
//! （`run_hook`）。mod と同じ契機で両方走るので、受けると知らせが二重になる。
//!
//! ## 守ること（`SessionStart` の hook の作法。残っている行のため）
//!
//! - **stdout に何も出さない。** exit 0 のときの stdout は Claude のコンテキストへ
//!   追加されるので、毎回プロンプトにゴミが混ざる
//! - **exit 2 を返さない。** `SessionStart` の exit 2 は**セッション開始をブロック**
//!   する。Pike が走っていない・書き込みに失敗した、といったときも 0 で返す

use crate::agent_usage::AgentId;
use crate::fs::{file_name_of, parent_dir_of};
use crate::types::{ShellConfig, cwd_under_root, epoch_secs, pike_config_dir_for, same_install};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// 申告の置き場。
const FILENAME: &str = "agent-hooks.json";

/// 申告を置く identifier。**ビルドで分けない**（`app_identifier()` を使わない）。
///
/// 申告は Pike のアプリ状態ではなく「この cwd はこの設定ディレクトリを使っている」と
/// いう**利用者の環境についての観測**なので、開発版とインストール版で 1 本を共有する。
/// 分けると、片方のターミナルで動いた claude のアカウントをもう片方が知らない。
const STORE_IDENTIFIER: &str = "com.pike.dev";

/// このサブコマンドで hook を受ける。
const SUBCOMMAND: &str = "agent-hook";

/// 保持する申告の数。同じ (agent, cwd) は上書きするので、増えるのはディレクトリの
/// 種類ぶんだけ。上限に当たったら古いものから落とす。
const MAX_ENTRIES: usize = 200;

/// stdin から読む上限。hook の payload は数百バイトなので、これに当たるのは
/// 何かがおかしいとき。
const MAX_STDIN: u64 = 64 * 1024;

/// 今のところ hook を持つのは Claude Code だけ。**継ぎ目は `AgentId`**（`.claude/rules/
/// agent.md`）で、生の文字列を持たない: 綴りがずれても気付けないうえ、`agent_usage` 側の
/// `match` が持っている網羅性の保護から外れる。
const AGENT_CLAUDE: AgentId = AgentId::Claude;

/// どのエージェントからか。**呼ぶ側が名乗る**（#265）:
/// 受け側で定数を差し込むと、2 つ目のエージェントが知らせを持った日や、利用者が別の
/// ラッパーからこのサブコマンドを呼んだ日に、**黙って「Claude Code」という嘘の表示名**を
/// 出す。表に無い値は捨てる（`parse_notice`）。
const AGENT_FLAG: &str = "--agent=";

/// どのインストールの claude からか（`Declaration::install` を参照）。
const INSTALL_KEY_FLAG: &str = "--install-key=";

/// 通知の契機（#265）。
const EVENT_FLAG: &str = "--event=";

/// どの PTY から来たか。**走っている Pike へ送るときにだけ付ける**（呼ばれたプロセスは
/// `PIKE_PTY_ID` から読む）。
const PTY_FLAG: &str = "--pty=";

/// どのバックグラウンドのセッションから来たか（#809。`pty::calling_job`）。`PTY_FLAG` と同じく、
/// 走っている Pike へ送るときにだけ付ける。
const JOB_FLAG: &str = "--job=";

/// 同梱の mod（#437）が起こした呼び出しの印。**これが無い呼び出しは捨てる**（`run_hook`）。
/// 以前の版が `settings.json` に登録した行には付いていない。
const VIA_MOD_FLAG: &str = "--via=mod";

/// レートの報告（#437）。stdin の JSON を `agent-usage.json` へ書く。mod だけが使う。
const USAGE_FLAG: &str = "--usage";

/// ターミナルごとの状態の報告（#437。`StateKind`）。mod だけが使い、**通知と同じ配送で
/// 走っている Pike へ届ける**（`report_state`）。`--event=` と分けてあるのは、あちらが
/// 「知らせるか」を決める契機で、こちらは「いまどうなっているか」という状態だから:
/// 同じ値に畳むと、実行中になっただけで通知の判定を通ることになる。
const STATE_FLAG: &str = "--state=";

/// 状態の報告に添えるセッション id（`StateKind::Session`）。
const SESSION_FLAG: &str = "--session=";

/// 状態の報告に添えるコンテキストの埋まり具合（`ContextUsage::parse` の形）。
const CONTEXT_FLAG: &str = "--context=";

/// 状態の報告に添える、セッションのプロジェクトルート（`AgentState::root`）。
const ROOT_FLAG: &str = "--root=";

/// パスとして受け入れる長さ（`ROOT_FLAG`）。
const MAX_PATH_VALUE: usize = 1024;

/// `StateKind::Ended` に添える、利用者が自分でセッションを抜けた印（`AgentState::left`）。
const LEFT_FLAG: &str = "--left";

/// フラグの値に受け入れる長さ。値は `install_key` や `pty_spawn` が作ったものだが、
/// argv は誰でも渡せるので、ファイルへ書く・別プロセスへ渡す前に丈だけ見る（一致
/// しない値は無視されるので、これ以上の検証は要らない）。
const MAX_FLAG_VALUE: usize = 128;

/// どの設定ディレクトリのセッションか。mod の報告（申告とレート）の stdin が共通に持つ。
#[derive(Debug, Deserialize)]
struct WherePayload {
    /// 記録の場所。
    transcript_path: Option<String>,
    /// `transcript_path` が分からないとき（古い版の Claude Code）に、mod が Claude Code と
    /// 同じ規則（`CLAUDE_CONFIG_DIR`、無ければホームの `.claude`）で組み立てた場所（#527）。
    config_dir: Option<String>,
}

impl WherePayload {
    /// 設定ディレクトリ。**記録の場所があればそちらを採る**（実際に書いている場所なので確か）。
    fn config_dir(&self) -> Option<String> {
        if let Some(dir) = self
            .transcript_path
            .as_deref()
            .and_then(config_dir_from_transcript)
        {
            return Some(dir);
        }
        // 記録の場所と違い、中身は環境変数の値そのもの。ファイルへ書くので丈だけは見る。
        let dir = self.config_dir.as_deref()?.trim_end_matches(['/', '\\']);
        (!dir.is_empty() && safe_value(dir, MAX_PATH_VALUE)).then(|| dir.to_owned())
    }
}

/// アカウントの申告の stdin JSON。使わない欄は読み飛ばす。
#[derive(Debug, Deserialize)]
struct HookPayload {
    #[serde(flatten)]
    place: WherePayload,
    cwd: Option<String>,
}

/// 1 件の申告。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Declaration {
    /// どのエージェントか（`AGENT_CLAUDE` など）。
    pub agent: String,
    /// エージェントが動いていた cwd。**そのシェルから見た native パス**（WSL なら
    /// `/home/...`）で、Pike から読むためのパスではない。
    pub cwd: String,
    /// 申告された設定ディレクトリ。これも native パス。
    pub config_dir: String,
    /// どのインストールのものか（`types::install_key`）。**cwd だけでは足りない**:
    /// distro を 2 つ持っていて両方に `/home/kan/pike` があると、片方で記録した申告が
    /// もう片方のプロジェクトへ返る。呼ばれたプロセスは自分がどの distro の中から
    /// 呼ばれたかを知らない（`WSL_DISTRO_NAME` は `WSLENV` に載らない）ので、ターミナルを
    /// 開く側が環境変数で渡し、mod がフラグに写す（`INSTALL_KEY_FLAG`）。
    ///
    /// **空を「どれにでも一致」にしない。** 緩くすると distro の隣へ漏れる。空のまま
    /// 一致しなければ、推測の経路へ落ちるだけで済む。
    #[serde(default)]
    pub install: String,
    /// 申告の時刻（epoch 秒）。新しいものを採り、古いものから落とす。
    pub at: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Store {
    entries: Vec<Declaration>,
}

/// 通知の契機（#265 / #338）。**これが利用者に見せる区別そのもの**なので、鳴らし分けに
/// 使わない違いは持たない（どの matcher で発火したかは運ばない）。
/// **綴りの正本はバリアント名。** `serde` の `lowercase`（フロントへ渡る形）と `as_flag`
/// （コマンド行に書く形）が同じ語になる。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NoticeKind {
    /// 答えないと進まない（`Notification` の `permission_prompt` 等）。
    Waiting,
    /// 待たせているだけ（`Notification` の `idle_prompt`。60 秒なにも入力していない）。
    ///
    /// **`Waiting` と分けてあるのは #338。** 長く走るサブエージェントの終わりを待って
    /// いるあいだにも出るので、「答えを求められている」ものと同じ扱いにすると、鳴っても
    /// することが無い通知が混ざる。既定では鳴らさない（設定は `agentNotifyIdle`）。
    Idle,
    /// ターンが終わった（`Stop`）。
    Done,
}

impl NoticeKind {
    fn from_flag(value: &str) -> Option<Self> {
        [Self::Waiting, Self::Idle, Self::Done]
            .into_iter()
            .find(|k| k.as_flag() == value)
    }

    fn as_flag(self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Idle => "idle",
            Self::Done => "done",
        }
    }
}

/// 走っているウィンドウへ届ける 1 件（#265）。
///
/// **hook が受け取った本文（`message` / `last_assistant_message`）は運ばない。** 出す先が
/// 無い（知らせるのはタスクバーの点滅と画面内の印だけで、文を出す場所が無い）うえ、
/// single-instance の payload は `|` 区切りなので `|` を含みうる自由文をそのまま流せない。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentNotice {
    /// どのターミナルか（`PIKE_PTY_ID`）。フロントが pty id → タブ → プロジェクトと辿る。
    pub pty_id: String,
    /// どのエージェントか。**送り側が名乗る**（`AGENT_FLAG`）。フロントは表示名をこの id で
    /// `src/lib/agents.ts` の表から引く。
    pub agent: AgentId,
    /// `waiting` か `done`。
    pub event: NoticeKind,
}

/// ターミナルで動くエージェントの状態（#437）。同梱の mod が、状態が変わるたびに知らせる。
///
/// **通知の契機（`NoticeKind`）とは別の軸。** あちらは「人に知らせるか」で、こちらは
/// タブに出す「いまどうなっているか」。
///
/// **起きた順に届くことは送る側が守る**（mod が 1 本ずつ送る。`register.ts` の `enqueue`）。
/// 報告は 1 件ごとに別のプロセスなので、並べて起こすと順が入れ替わる。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StateKind {
    /// セッションが始まった（`SessionStart`。起動・再開・`/clear` のあと）。
    Session,
    /// ターンが走っている（`turn.start`。許可の確認に答えたあともここへ戻る）。
    Running,
    /// 許可の確認か質問が出ていて、答えるまで進まない（`session.state` の `waiting`）。
    ///
    /// **タブの印（`awaitingInput`）とは別に持つ。** あちらは「まだ見ていない」印で、
    /// タブを見れば下りる。確認に答えないままタブを離れても、待っていることは変わらない。
    Waiting,
    /// ターンが終わった（`turn.complete`。中断と失敗も含む）。
    Idle,
    /// セッションが終わった（`session.end`）。
    Ended,
}

impl StateKind {
    fn from_flag(value: &str) -> Option<Self> {
        [
            Self::Session,
            Self::Running,
            Self::Waiting,
            Self::Idle,
            Self::Ended,
        ]
        .into_iter()
        .find(|k| k.as_flag() == value)
    }

    fn as_flag(self) -> &'static str {
        match self {
            Self::Session => "session",
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::Idle => "idle",
            Self::Ended => "ended",
        }
    }
}

/// コンテキストの埋まり具合（Claude Code の `SessionContextUsage`）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct ContextUsage {
    /// 最後の応答が読んだ入力トークン。
    pub tokens: u64,
    /// そのセッションのモデルのコンテキスト長。
    pub window: u64,
}

impl ContextUsage {
    /// `<tokens>/<window>`。割合は運ばない（受け側が同じ 2 つから出せる）。
    fn parse(value: &str) -> Option<Self> {
        let (tokens, window) = value.split_once('/')?;
        let window = window.parse().ok().filter(|w| *w > 0)?;
        Some(Self {
            tokens: tokens.parse().ok()?,
            window,
        })
    }
}

/// 走っているウィンドウへ届ける状態 1 件（#437）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentState {
    /// どのターミナルか（`PIKE_PTY_ID`）。
    pub pty_id: String,
    pub agent: AgentId,
    pub state: StateKind,
    /// `Session` のときのセッション id。
    pub session_id: Option<String>,
    /// `Idle` のときに添えられる。最初の応答より前には値が無い。
    pub context: Option<ContextUsage>,
    /// `Idle` のときに添えられる、セッションのプロジェクトルート（そのシェルから見た
    /// native パス。Claude Code の `$.session.root()`）。
    ///
    /// **セッションを再開できる場所。** Claude は記録を「書いた時点の作業ディレクトリ」に
    /// 置くので、途中で worktree へ移ったセッションは移動先でしか `--resume` が通らない
    /// （`.claude/rules/agent.md` の #432）。シェルの `cd` では動かない値なので、Bash で
    /// サブディレクトリへ入っただけのターンで再開先がずれることは無い。
    pub root: Option<String>,
    /// `Ended` のとき、利用者が自分で抜けたか（`/exit`、Ctrl+C、ログアウト）。
    ///
    /// **プロセスごと落とされた終わりと分ける**ために要る。Pike を閉じると PTY が kill され、
    /// そのときも `session.end` は来る。そこで「このタブのセッションは終わった」と覚えると、
    /// 次の起動で再開する相手（タブに結び付けたセッション id）を自分で消すことになる。
    pub left: bool,
}

fn store_path() -> Option<PathBuf> {
    pike_config_dir_for(STORE_IDENTIFIER).map(|dir| dir.join(FILENAME))
}

// --- hook プロセス側（Tauri は起動していない） ---

/// `pike agent-hook` として呼ばれていれば、申告を記録して**プロセスを終える**。
/// それ以外は何もせず戻る。
///
/// **`wait::try_forward_pty_origin_and_exit` より先に呼ぶこと。** hook は Pike の
/// ターミナルの中で走るので `PIKE_WINDOW_LABEL` を持っており、あちらが先に走ると
/// `--from-window` を付けて転送され、`agent-hook` という名前のファイルを開こうと
/// するアクションになる。
pub fn try_agent_hook_and_exit() {
    if std::env::args().nth(1).as_deref() != Some(SUBCOMMAND) {
        return;
    }
    run_hook();
    // 失敗しても 0。exit 2 はセッション開始をブロックする（モジュール doc）。
    std::process::exit(0);
}

fn run_hook() {
    // **契機が付いていれば通知（#265）、無ければ申告（#299）。** stdin は分岐の前に
    // 読み切る: 読まずに終えると、書いている側（Claude Code）が EPIPE を受ける。
    let text = read_stdin();
    // `settings.json` に残っている hook の行からの呼び出しは受けない（モジュール doc）。
    if !std::env::args().any(|a| a == VIA_MOD_FLAG) {
        return;
    }
    if std::env::args().any(|a| a == USAGE_FLAG) {
        record_usage(&text);
        return;
    }
    if let Some(state) = flag_value(STATE_FLAG)
        .as_deref()
        .and_then(StateKind::from_flag)
    {
        // **セッションの開始は申告も兼ねる**（#299 と同じ stdin）。mod は `SessionStart` で
        // この 1 回だけ `pike` を起こし、申告と状態の報告にプロセスを 2 つ使わない。
        if state == StateKind::Session {
            record_declaration(&text);
        }
        report_state(state);
        // **契機も付いていれば、知らせも同じプロセスから送る**（許可の確認は、状態と
        // 知らせの両方が同時に変わる）。
        if let Some(kind) = notice_flag() {
            notify_running_pike(kind);
        }
        return;
    }
    match notice_flag() {
        Some(kind) => notify_running_pike(kind),
        None => record_declaration(&text),
    }
}

/// 自分の argv に書かれた通知の契機。
fn notice_flag() -> Option<NoticeKind> {
    flag_value(EVENT_FLAG)
        .as_deref()
        .and_then(NoticeKind::from_flag)
}

fn read_stdin() -> String {
    let mut text = String::new();
    let _ = std::io::stdin().take(MAX_STDIN).read_to_string(&mut text);
    text
}

/// 走っている Pike へ「このターミナルのエージェントが入力を待っている」と伝える（#265）。
///
/// **Pike のターミナルの外で走った claude では何もしない**（`PIKE_PTY_ID` が無い）。
/// 通知の宛先はタブなので、どのタブか分からないものを届ける先が無い。
///
/// **Pike が走っていなくても何もしない**（`FindWindowW` が空振りする）。hook は
/// エージェントの起動元とは無関係に走りうるので、これは異常ではない。
fn notify_running_pike(kind: NoticeKind) {
    send_to_running_pike(vec![format!("{EVENT_FLAG}{}", kind.as_flag())]);
}

/// 走っている Pike へ「このターミナルのエージェントの状態が変わった」と伝える（#437）。
/// 届け方も、届かないときに黙るのも `notify_running_pike` と同じ。
fn report_state(kind: StateKind) {
    let mut flags = vec![format!("{STATE_FLAG}{}", kind.as_flag())];
    for (prefix, max) in [
        (SESSION_FLAG, MAX_FLAG_VALUE),
        (CONTEXT_FLAG, MAX_FLAG_VALUE),
        (ROOT_FLAG, MAX_PATH_VALUE),
    ] {
        if let Some(value) = find_flag_within(std::env::args(), prefix, max) {
            flags.push(format!("{prefix}{value}"));
        }
    }
    if std::env::args().any(|a| a == LEFT_FLAG) {
        flags.push(LEFT_FLAG.to_owned());
    }
    send_to_running_pike(flags);
}

/// `flags` に、どのターミナルか・どのエージェントかを足して、走っている Pike へ送る。
fn send_to_running_pike(flags: Vec<String>) {
    let Some(pty_id) = std::env::var("PIKE_PTY_ID")
        .ok()
        .filter(|v| !v.is_empty() && safe_flag_value(v))
    else {
        return;
    };
    // 送るのは受け側（`try_handle_notice`）が読むぶんだけ。**自分の argv をそのまま
    // 転送しない**: `--install-key=` は申告のためのもので、通知には要らない。
    let mut args = vec![
        std::env::args().next().unwrap_or_default(),
        SUBCOMMAND.to_owned(),
    ];
    args.extend(flags);
    args.push(format!("{PTY_FLAG}{pty_id}"));
    if let Some(job) = crate::pty::calling_job() {
        args.push(format!("{JOB_FLAG}{job}"));
    }
    // 名乗りは受け取ったものをそのまま回す（無いものは受け側が捨てる）。
    if let Some(agent) = flag_value(AGENT_FLAG) {
        args.push(format!("{AGENT_FLAG}{agent}"));
    }
    crate::wait::send_notice_to_first_instance(&args);
}

/// アカウントの申告を記録する（#299）。
fn record_declaration(text: &str) {
    let Ok(payload) = serde_json::from_str::<HookPayload>(text) else {
        return;
    };
    let Some(config_dir) = payload.place.config_dir() else {
        return;
    };
    let Some(cwd) = payload.cwd.filter(|cwd| !cwd.is_empty()) else {
        return;
    };
    record(
        AGENT_CLAUDE.as_str(),
        &cwd,
        &config_dir,
        flag_value(INSTALL_KEY_FLAG).unwrap_or_default(),
    );
}

// --- レートの報告（#437。同梱の mod から） ---

/// 報告の置き場。**申告（`FILENAME`）とは別のファイル**にする: あちらの更新時刻は
/// `claude_usage::config` の解決を解き直す合図で、レートの報告（動いているあいだ毎分）を
/// 同じファイルに書くと、解決（WSL では対話ログインシェルを起こす）が毎分走る。
const USAGE_FILENAME: &str = "agent-usage.json";

/// 保持する報告の数。同じ (インストール, 設定ディレクトリ) は上書きするので、増えるのは
/// アカウントの数ぶんだけ。
const MAX_USAGE_ENTRIES: usize = 50;

/// mod が渡すレートの報告（stdin）。`rate_limits` は Claude Code の `SessionRateLimit`。
#[derive(Debug, Deserialize)]
struct UsagePayload {
    #[serde(flatten)]
    place: WherePayload,
    #[serde(default)]
    rate_limits: Vec<ReportedWindow>,
}

/// レートの枠 1 つ。綴りは Claude Code の mod API（`SessionRateLimit`）のまま。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedWindow {
    /// `five_hour` / `seven_day` / ゲートウェイの `spend_limit`。
    pub kind: String,
    pub percent_used: f64,
    /// リセットの時刻（ISO 8601）。
    #[serde(default)]
    pub resets_at: Option<String>,
}

/// 1 アカウントぶんの、最後に届いたレート。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    /// 設定ディレクトリ（native パス）。**レートはアカウントのもの**なので、これが
    /// 突き合わせの鍵になる（同じ設定ディレクトリを使う別のプロジェクトも読める）。
    pub config_dir: String,
    pub install: String,
    /// 報告の時刻（epoch 秒）。
    pub at: u64,
    pub windows: Vec<ReportedWindow>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct UsageStore {
    reports: Vec<UsageReport>,
}

fn usage_store_path() -> Option<PathBuf> {
    pike_config_dir_for(STORE_IDENTIFIER).map(|dir| dir.join(USAGE_FILENAME))
}

/// レートの報告を書く。同じ (インストール, 設定ディレクトリ) は差し替える。
fn record_usage(text: &str) {
    let Ok(payload) = serde_json::from_str::<UsagePayload>(text) else {
        return;
    };
    let Some(config_dir) = payload.place.config_dir() else {
        return;
    };
    let Some(path) = usage_store_path() else {
        return;
    };
    if payload.rate_limits.is_empty() {
        return;
    }
    let install = flag_value(INSTALL_KEY_FLAG).unwrap_or_default();
    let mut store: UsageStore = read_store(&path);
    store
        .reports
        .retain(|r| !(same_install(&r.install, &install) && r.config_dir == config_dir));
    store.reports.push(UsageReport {
        config_dir,
        install,
        at: epoch_secs(),
        windows: payload.rate_limits,
    });
    store.reports.sort_by_key(|r| std::cmp::Reverse(r.at));
    store.reports.truncate(MAX_USAGE_ENTRIES);
    let _ = write_store(&path, &store);
}

/// その設定ディレクトリ（＝アカウント）について、mod が最後に報告したレート。
///
/// **鍵は設定ディレクトリで、報告したセッションの cwd ではない。** レートはアカウントの
/// ものなので、同じアカウントの別のプロジェクトで動いているセッションの値も読める。
/// 逆に cwd で拾うと、同じディレクトリで別のアカウントの claude が動いたとき（起動
/// ラッパー、親ディレクトリをプロジェクトにしている場合）に別のアカウントの値を返す。
///
/// **どの設定ディレクトリかは呼び出し側が解決して渡す**（`claude_usage::config::resolve`）。
/// CLI の結果のキャッシュと同じ答えを使うので、重ねる相手とアカウントが食い違わない。
///
/// **新しさは見ない**（呼び出し側の `claude_usage::rate` が決める）。
pub fn reported_usage(install: &str, config_dir: &str) -> Option<UsageReport> {
    let path = usage_store_path()?;
    read_store::<UsageStore>(&path)
        .reports
        .into_iter()
        .find(|r| same_install(&r.install, install) && r.config_dir == config_dir)
}

/// mod が `pike` を起こすときの実行ファイル（`agent_mod` が環境変数で渡す）。
///
/// **引数ベクタの先頭にそのまま置く形**で返す（mod はシェルを通さないので、引用も
/// スラッシュへの置き換えも要らない）。WSL へは `/mnt/c/...` に直して渡し、
/// 直せないとき（UNC 上の実行ファイルなど）は PATH の `pike.exe` に任せる。
pub(crate) fn exe_argv0_for(shell: Option<&ShellConfig>) -> String {
    let exe = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    let wsl = cfg!(windows) && matches!(shell, None | Some(ShellConfig::Wsl { .. }));
    let resolved = if wsl {
        exe.as_deref().and_then(windows_to_mnt)
    } else {
        exe
    };
    resolved.unwrap_or_else(|| "pike.exe".to_owned())
}

/// 自分の argv から `--name=値` を取る。**長すぎる値と制御文字を含む値は無かったことに
/// する**（ファイルへ書く / 別プロセスへ渡すものなので、丈だけは見る）。
fn flag_value(prefix: &str) -> Option<String> {
    find_flag(std::env::args(), prefix)
}

/// 受け取った argv から `--name=値` を取る（`flag_value` の、自分以外の argv 版）。
fn find_flag(args: impl IntoIterator<Item = impl AsRef<str>>, prefix: &str) -> Option<String> {
    find_flag_within(args, prefix, MAX_FLAG_VALUE)
}

/// `find_flag` の、丈の上限を選べる版（パスは id より長い）。
fn find_flag_within(
    args: impl IntoIterator<Item = impl AsRef<str>>,
    prefix: &str,
    max: usize,
) -> Option<String> {
    args.into_iter()
        .find_map(|a| a.as_ref().strip_prefix(prefix).map(str::to_owned))
        .filter(|v| safe_value(v, max))
}

/// そのまま回してよい値か。**フラグから来た値も環境変数から来た値も同じ述語を通す**:
/// どちらもファイルへ書く / 別プロセスへ渡すもので、片方だけ緩いと、緩いほうが
/// WM_COPYDATA に載って出て行く（`PIKE_PTY_ID` がまさにそれ）。
fn safe_flag_value(value: &str) -> bool {
    safe_value(value, MAX_FLAG_VALUE)
}

/// **配送の区切り（`|`）を含む値も落とす**: single-instance の payload は `|` で argv を
/// 繋ぐので、含んだまま送ると受け側で別の引数に割れる。id や契機には現れないが、パスには
/// 現れうる（Linux のファイル名は `|` を許す）。
fn safe_value(value: &str, max: usize) -> bool {
    value.len() <= max && !value.contains(char::is_control) && !value.contains('|')
}

// --- Pike 側（通知を受ける、#265） ---

/// hook からの通知だったら、そのターミナルを持つウィンドウへ届けて `true` を返す。
///
/// **形が違っても、サブコマンドが一致したら `true`。** `CliAction` のディスパッチへ
/// 流すと引数なしの `pike` と同じ扱いになり、**グローバルターミナルウィンドウが開く**
/// （#299 で一度書いて消したのと同じ形）。
///
/// **ウィンドウが見つからないのは普通に起きる**（タブを閉じた直後、別のインスタンスの
/// ターミナルから届いた）ので、黙って捨てる。
pub fn try_handle_notice(app: &tauri::AppHandle, args: &[String]) -> bool {
    if args.get(1).map(String::as_str) != Some(SUBCOMMAND) {
        return false;
    }
    // 状態の報告（#437）と通知は同じ配送に載ってくる。**1 通はどちらか片方**（送る側が
    // 分けて送る）で、`--state=` を持つものが状態。
    //
    // **バックグラウンドのセッション（#809）の `--pty=` は起動元のターミナル**なので、画面を
    // つないでいるターミナルに読み替える。
    let job = find_flag(args, JOB_FLAG);
    let attached = crate::pty::attached_terminal(app, job.as_deref());
    if let Some(mut state) = parse_state(args) {
        // つないでいなければ捨てる。起動元のタブでは別のセッションが動いていて、そちらの状態を
        // 上書きしてしまう。
        if job.is_some() {
            let Some(pty_id) = attached else {
                return true;
            };
            state.pty_id = pty_id;
        }
        emit_state(app, state);
    } else if let Some(mut notice) = parse_notice(args) {
        // 知らせは、つないでいなくても起動元へ届ける（返答待ちに気付けるように）。
        if let Some(pty_id) = attached {
            notice.pty_id = pty_id;
        }
        emit_notice(app, notice);
    }
    true
}

fn parse_state(args: &[String]) -> Option<AgentState> {
    let state = find_flag(args, STATE_FLAG).and_then(|v| StateKind::from_flag(&v))?;
    Some(AgentState {
        pty_id: find_flag(args, PTY_FLAG)?,
        // mod は必ず名乗る。無いものと、表に無い id（`AgentId::Unknown` になる）は捨てる。
        agent: agent_from_flag(&find_flag(args, AGENT_FLAG)?)?,
        state,
        session_id: find_flag(args, SESSION_FLAG),
        context: find_flag(args, CONTEXT_FLAG).and_then(|v| ContextUsage::parse(&v)),
        root: find_flag_within(args, ROOT_FLAG, MAX_PATH_VALUE),
        left: args.iter().any(|a| a == LEFT_FLAG),
    })
}

fn emit_state(app: &tauri::AppHandle, state: AgentState) {
    use tauri::Emitter;
    if let Some(label) = window_of(app, &state.pty_id) {
        let _ = app.emit_to(label, "agent_state", state);
    }
}

/// そのターミナルを持つウィンドウ。通知も状態も**ここにだけ送る**（`emit` だと
/// 全ウィンドウが同じものを受ける）。
pub(crate) fn window_of(app: &tauri::AppHandle, pty_id: &str) -> Option<String> {
    use tauri::Manager;
    let state = app.try_state::<crate::pty::PtyState>()?;
    crate::pty::window_for_pty(&state, pty_id)
}

fn parse_notice(args: &[String]) -> Option<AgentNotice> {
    Some(AgentNotice {
        pty_id: find_flag(args, PTY_FLAG)?,
        // 扱いは `parse_state` と同じ。
        agent: agent_from_flag(&find_flag(args, AGENT_FLAG)?)?,
        event: find_flag(args, EVENT_FLAG).and_then(|v| NoticeKind::from_flag(&v))?,
    })
}

/// 表にある id なら `AgentId`。`serde` の変換に通すので、綴りの正本は enum 側 1 つ。
fn agent_from_flag(value: &str) -> Option<AgentId> {
    let id: AgentId = serde_json::from_value(serde_json::Value::String(value.to_owned())).ok()?;
    (id != AgentId::Unknown).then_some(id)
}

fn emit_notice(app: &tauri::AppHandle, notice: AgentNotice) {
    use tauri::Emitter;
    let Some(label) = window_of(app, &notice.pty_id) else {
        return;
    };
    // #337 の調査用。見出しに別のプロジェクトの名前が出るという報告があり、届け先の
    // 解決までが合っているかを確かめる。**原因が分かったら消す**（フロント側の
    // `useAgentNotice.ts` の同じ印も一緒に）。
    // **`debug!` にしないこと。** `tauri_plugin_log` の level は `Info` なので、
    // `debug!` は開発ビルドでも出ない（release ではロガー自体を登録しないので、
    // `info!` でも出力先が無い）。
    log::info!(
        "[agent-notice] pty={} event={:?} -> window={label}",
        notice.pty_id,
        notice.event
    );
    let _ = app.emit_to(label, "agent_notice", notice);
}

/// `<config dir>/projects/<slug>/<session_id>.jsonl` から設定ディレクトリを取り出す。
///
/// **`projects` の位置を確かめてから採る。** 3 つ上をそのまま返すと、記録の置き場が
/// 変わったときに無関係なディレクトリを設定ディレクトリとして覚えてしまう。
///
/// **`Path` を使わない。** 区切りの解釈はターゲット依存で、macOS / Linux では `\` が
/// ただの文字になる。Windows で走る Pike には WSL の `/home/...` と Windows の
/// `C:\Users\...` の両方が届くので、どちらの区切りも受ける必要がある（`Path` で
/// 書いていたときは、Windows パスのテストが macOS の CI でだけ落ちる形になっていた）。
fn config_dir_from_transcript(transcript: &str) -> Option<String> {
    let slug = parent_dir_of(transcript.trim_end_matches(['/', '\\']));
    let projects = parent_dir_of(slug);
    if file_name_of(projects) != "projects" {
        return None;
    }
    let dir = parent_dir_of(projects);
    (!dir.is_empty()).then(|| dir.to_owned())
}

/// 申告を書き足す。同じ (agent, インストール, cwd) は差し替える。
fn record(agent: &str, cwd: &str, config_dir: &str, install: String) {
    let Some(path) = store_path() else {
        return;
    };
    let mut store: Store = read_store(&path);
    store
        .entries
        .retain(|e| !(e.agent == agent && e.cwd == cwd && same_install(&e.install, &install)));
    store.entries.push(Declaration {
        agent: agent.to_owned(),
        cwd: cwd.to_owned(),
        config_dir: config_dir.to_owned(),
        install,
        at: epoch_secs(),
    });
    store.entries.sort_by_key(|e| std::cmp::Reverse(e.at));
    store.entries.truncate(MAX_ENTRIES);
    let _ = write_store(&path, &store);
}

/// 読めない・壊れているときは空。「読めなかった」と「1 件も無い」を呼び出し側が
/// 区別する意味が無いので、`Option` にしない。
fn read_store<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write_store<T: Serialize>(path: &Path, store: &T) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    write_atomic(path, serde_json::to_vec_pretty(store)?)
}

/// 一時ファイルへ書いてから置き換える。**同時に何本も走りうる**（hook プロセスは
/// セッション開始のたびに立つ）ので、途中まで書かれたファイルを次の読み手に見せない。
/// read-modify-write の取りこぼしは、次のセッション開始で直る程度なので許容する。
///
/// 名前に pid を入れるのは、同時に走る hook 同士が同じ一時ファイルを掴まないため。
///
/// **これは Pike 自身の置き場（申告）専用。** 利用者のファイルには使わないこと:
/// `rename` は宛先が symlink ならリンクごと置き換える（#320）。そちらは
/// `fs::write_bytes_atomic` が先にリンクを辿る。
fn write_atomic(path: &Path, bytes: Vec<u8>) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("pike-{}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    let result = std::fs::rename(&tmp, path);
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

// --- Pike 側（解決に使う） ---

/// 申告が最後に書かれた時刻。**`claude_usage::config` のキャッシュがこれを見て、
/// 期限内でも入力が変わっていれば解き直す。** 走行中の Pike へ「捨てろ」と伝える
/// IPC の代わりで、あちらの doc が判断の正本。
pub fn declarations_mtime() -> Option<SystemTime> {
    std::fs::metadata(store_path()?)
        .and_then(|m| m.modified())
        .ok()
}

/// そのプロジェクトについて最後に申告された設定ディレクトリ（native パス）。
///
/// **配下の申告も拾う**（`cwd_under_root`）。`cd src && claude` は普通の操作で、
/// そこで起動しても設定ディレクトリは同じものを見ている。
///
/// **実在の確認はしない。** 呼び出し側（`claude_usage::config`）が `.envrc` 由来の
/// 値と同じ検証（そのシェルから読めるディレクトリか）に通すので、ここで先に
/// 落とすと「申告はあるが読めない」ときに `.envrc` へ落ちる経路が 2 箇所に散る。
///
/// **キャッシュしない。** 読むのは `resolve` が miss したときだけで、あちらが払う
/// もの（WSL の対話ログインシェル、UNC 越しの `.claude.json`）に比べれば、この
/// 数 KB の JSON を読み直すコストは誤差。
pub fn declared_config_dir(shell: &ShellConfig, project_root: &str) -> Option<String> {
    let path = store_path()?;
    let install = crate::types::install_key(shell);
    read_store::<Store>(&path)
        .entries
        .into_iter()
        .filter(|e| matches_project(e, &install, shell, project_root))
        .max_by_key(|e| e.at)
        .map(|e| e.config_dir)
}

/// そのインストールで申告された Claude の設定ディレクトリ（native パス）。プロジェクトを
/// 問わず、重複を除いて新しい順（#633。セッションの一覧がアカウントを集めるのに使う）。
///
/// **古い申告を時刻で落とさない。** 使わなくなったアカウントでも、呼び出し側は「今
/// セッションが動いているか」しか見ないので、残っていても見出しは出ない（費用は
/// `sessions/` の `read_dir` 1 回）。ディレクトリごと消えたものは呼び出し側の実在の確認で
/// 落ちる。件数は `MAX_ENTRIES` が抑えている。
pub(crate) fn declared_config_dirs(install: &str) -> Vec<String> {
    let Some(path) = store_path() else {
        return Vec::new();
    };
    claude_dirs_of(read_store::<Store>(&path).entries, install)
}

/// [`declared_config_dirs`] の中身（ファイルを読まずに試せるよう分けてある）。インストールの比較は
/// `same_install`（distro の名前の大小を区別しない）、設定ディレクトリの重複は綴りどおりに見る
/// （Linux のパスは大小を区別する）。Windows のホストの大小違いを 1 つに畳むのは呼び出し側
/// （`agent_live.rs` の `same_dir`）。
fn claude_dirs_of(mut entries: Vec<Declaration>, install: &str) -> Vec<String> {
    entries.sort_by_key(|e| std::cmp::Reverse(e.at));
    let mut out: Vec<String> = Vec::new();
    for e in entries {
        if e.agent == AGENT_CLAUDE.as_str()
            && same_install(&e.install, install)
            && !out.contains(&e.config_dir)
        {
            out.push(e.config_dir);
        }
    }
    out
}

/// その申告がこのシェル・このプロジェクトのものか。インストールの比較は `same_install`（distro の
/// 名前の大小を区別しない）。`install` を持たない申告は一致しない（`Declaration::install` の doc）。
fn matches_project(
    e: &Declaration,
    install: &str,
    shell: &ShellConfig,
    project_root: &str,
) -> bool {
    e.agent == AGENT_CLAUDE.as_str()
        && same_install(&e.install, install)
        && cwd_under_root(shell, &e.cwd, project_root)
}

/// そのプロジェクトについての申告を捨てる。
///
/// **要る理由は、申告が `.envrc` とシェルの環境変数より優先されるから。** mod が動かなく
/// なる（設定をオフにした、Pike の外で claude を使うようになった）と新しい申告は来ないので、
/// 古い申告がそのプロジェクトを古いアカウントへ縛り続ける。設定画面の「受け取った値」を
/// 捨てるボタンがここを通る。
fn forget_declarations(shell: &ShellConfig, project_root: &str) {
    let Some(path) = store_path() else {
        return;
    };
    let install = crate::types::install_key(shell);
    let mut store: Store = read_store(&path);
    let before = store.entries.len();
    store
        .entries
        .retain(|e| !matches_project(e, &install, shell, project_root));
    // 書けなければ申告が残るだけで、直後に返す値（`agent_hook_forget`）に出る。
    if store.entries.len() != before
        && let Err(e) = write_store(&path, &store)
    {
        log::warn!("[agent-hook] failed to forget declarations: {e}");
    }
}

/// `C:\a\b` → `/mnt/c/a/b`。WSL の既定の自動マウントを前提にする。**当てにできない
/// ときは `None`**（UNC 上の実行ファイルなど）で、呼び出し側は PATH 頼みに落ちる。
fn windows_to_mnt(path: &str) -> Option<String> {
    let (drive, rest) = path.split_once(":\\")?;
    let mut chars = drive.chars();
    let letter = chars.next().filter(|c| c.is_ascii_alphabetic())?;
    if chars.next().is_some() {
        return None;
    }
    Some(format!(
        "/mnt/{}/{}",
        letter.to_ascii_lowercase(),
        rest.replace('\\', "/")
    ))
}

/// そのプロジェクトについて最後に申告された設定ディレクトリ（設定画面の「受け取った値」）。
#[tauri::command]
pub async fn agent_hook_declared(
    shell: ShellConfig,
    project_root: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || declared_config_dir(&shell, &project_root))
        .await
        .map_err(|e| e.to_string())
}

/// そのプロジェクトについて受け取った申告を捨て、解決を推測（`.envrc` → シェルの
/// 環境変数 → 既定）へ戻す。返すのは捨てたあとに残っている値（普通は `None`）。
#[tauri::command]
pub async fn agent_hook_forget(
    shell: ShellConfig,
    project_root: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        forget_declarations(&shell, &project_root);
        declared_config_dir(&shell, &project_root)
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::ShellConfig;

    fn declaration(install: &str, config_dir: &str, at: u64) -> Declaration {
        Declaration {
            agent: AGENT_CLAUDE.as_str().to_owned(),
            cwd: "/home/kan/pike".to_owned(),
            config_dir: config_dir.to_owned(),
            install: install.to_owned(),
            at,
        }
    }

    /// 申告の distro の綴りが一覧の環境と大小だけ違っても拾う（#633。ホームの外のアカウントは
    /// 申告からしか分からない）。設定ディレクトリの綴りの違いは別のものとして残す。
    #[test]
    fn declared_dirs_ignore_distro_casing_but_not_path_casing() {
        let entries = vec![
            declaration("wsl:Ubuntu", "/opt/claude-work", 3),
            declaration("wsl:ubuntu", "/opt/Claude-Work", 2),
            declaration("wsl:Debian", "/opt/other", 1),
            declaration("wsl:ubuntu", "/opt/claude-work", 0),
        ];
        assert_eq!(
            claude_dirs_of(entries, "wsl:ubuntu"),
            vec!["/opt/claude-work", "/opt/Claude-Work"]
        );
    }

    #[test]
    fn takes_the_config_dir_from_a_transcript_path() {
        assert_eq!(
            config_dir_from_transcript(
                "/home/kan/.claude-ai/projects/-home-kan-dotfiles/2a6039dc.jsonl"
            )
            .as_deref(),
            Some("/home/kan/.claude-ai")
        );
        assert_eq!(
            config_dir_from_transcript(
                r"C:\Users\kanfu\.claude\projects\C--Users-kanfu-pike\abc.jsonl"
            )
            .as_deref(),
            Some(r"C:\Users\kanfu\.claude")
        );
    }

    /// 記録の置き場が変わったら、無関係なディレクトリを覚えるより何も覚えないほうがよい。
    #[test]
    fn ignores_a_transcript_path_that_is_not_under_projects() {
        assert_eq!(
            config_dir_from_transcript("/home/kan/.claude/sessions/foo/abc.jsonl"),
            None
        );
        assert_eq!(config_dir_from_transcript("abc.jsonl"), None);
    }

    /// レートの報告は記録の場所を優先し、無いときだけ mod が組み立てた場所を使う（#527）。
    #[test]
    fn picks_the_config_dir_of_a_usage_report() {
        let dir = |text: &str| {
            serde_json::from_str::<UsagePayload>(text)
                .unwrap()
                .place
                .config_dir()
        };
        assert_eq!(
            dir(r#"{"transcript_path":"/home/kan/.claude-ai/projects/x/a.jsonl","config_dir":"/home/kan/.claude"}"#)
                .as_deref(),
            Some("/home/kan/.claude-ai")
        );
        assert_eq!(
            dir(r#"{"config_dir":"C:\\Users\\kanfu\\.claude\\"}"#).as_deref(),
            Some(r"C:\Users\kanfu\.claude")
        );
        assert_eq!(dir(r#"{"config_dir":""}"#), None);
        assert_eq!(dir(r#"{"config_dir":"/home/kan/a\nb"}"#), None);
        assert_eq!(dir("{}"), None);
    }

    /// 状態の報告（#437）。名乗りと pty id が要り、添え物は読めなければ落とすだけ。
    #[test]
    fn parses_a_state_report_from_the_forwarded_argv() {
        let args = |rest: &[&str]| {
            let mut v = vec!["pike.exe".to_owned(), "agent-hook".to_owned()];
            v.extend(rest.iter().map(|s| (*s).to_owned()));
            v
        };
        let started = parse_state(&args(&[
            "--state=session",
            "--session=0b5c",
            "--pty=abc",
            "--agent=claude",
        ]))
        .unwrap();
        assert_eq!(started.state, StateKind::Session);
        assert_eq!(started.session_id.as_deref(), Some("0b5c"));
        assert_eq!(started.context, None);

        let idle = parse_state(&args(&[
            "--state=idle",
            "--context=84000/200000",
            "--pty=abc",
            "--agent=claude",
        ]))
        .unwrap();
        assert_eq!(
            idle.context,
            Some(ContextUsage {
                tokens: 84_000,
                window: 200_000
            })
        );
        // 読めない添え物は落とすだけで、状態そのものは届ける。
        let odd = parse_state(&args(&[
            "--state=idle",
            "--context=84000/0",
            "--pty=abc",
            "--agent=claude",
        ]))
        .unwrap();
        assert_eq!(odd.context, None);

        // 再開先のパスは id より長くてよいが、配送の区切りを含むものは落とす。
        let root = |path: &str| {
            parse_state(&args(&[
                "--state=idle",
                &format!("--root={path}"),
                "--pty=abc",
                "--agent=claude",
            ]))
            .unwrap()
            .root
        };
        let long = format!("/home/kan/{}", "w".repeat(300));
        assert_eq!(root(&long).as_deref(), Some(long.as_str()));
        assert_eq!(
            root(r"C:\Users\kan\my repo").as_deref(),
            Some(r"C:\Users\kan\my repo")
        );
        assert_eq!(root("/home/kan/a|b"), None);

        // 自分で抜けた終わりと、プロセスごと落とされた終わりを分けて届ける。
        let ended = |rest: &[&str]| parse_state(&args(rest)).unwrap().left;
        assert!(ended(&[
            "--state=ended",
            "--left",
            "--pty=abc",
            "--agent=claude"
        ]));
        assert!(!ended(&["--state=ended", "--pty=abc", "--agent=claude"]));

        // 許可の確認は状態と知らせを別々の 1 通で送るので、状態の側に契機は付かない。
        let waiting =
            parse_state(&args(&["--state=waiting", "--pty=abc", "--agent=claude"])).unwrap();
        assert_eq!(waiting.state, StateKind::Waiting);

        assert!(parse_state(&args(&["--state=nope", "--pty=abc", "--agent=claude"])).is_none());
        assert!(parse_state(&args(&["--state=running", "--agent=claude"])).is_none());
        assert!(parse_state(&args(&["--state=running", "--pty=abc"])).is_none());
        // 通知の argv は状態として読まない（`try_handle_notice` が通知へ回す）。
        assert!(parse_state(&args(&["--event=waiting", "--pty=abc", "--agent=claude"])).is_none());
    }

    /// 通知の argv から届け先が決まる。契機か pty id が欠けたら何も送らない。
    #[test]
    fn parses_a_notice_from_the_forwarded_argv() {
        let args = |rest: &[&str]| {
            let mut v = vec!["pike.exe".to_owned(), "agent-hook".to_owned()];
            v.extend(rest.iter().map(|s| (*s).to_owned()));
            v
        };
        let notice =
            parse_notice(&args(&["--event=waiting", "--pty=abc", "--agent=claude"])).unwrap();
        assert_eq!(notice.pty_id, "abc");
        assert_eq!(notice.event, NoticeKind::Waiting);
        assert_eq!(notice.agent, AgentId::Claude);

        assert_eq!(
            parse_notice(&args(&["--event=done", "--pty=abc", "--agent=claude"]))
                .unwrap()
                .event,
            NoticeKind::Done
        );
        // 知らない契機・欠けた pty id・契機なし・欠けた名乗り・表に無いエージェントは
        // 届け先にならない。
        assert!(parse_notice(&args(&["--event=nope", "--pty=abc", "--agent=claude"])).is_none());
        assert!(parse_notice(&args(&["--event=waiting", "--agent=claude"])).is_none());
        assert!(parse_notice(&args(&["--pty=abc", "--agent=claude"])).is_none());
        assert!(parse_notice(&args(&["--event=waiting", "--pty=abc"])).is_none());
        assert!(parse_notice(&args(&["--event=waiting", "--pty=abc", "--agent=nope"])).is_none());
    }

    #[test]
    fn maps_a_windows_path_into_wsl() {
        assert_eq!(
            windows_to_mnt(r"C:\Users\kan\pike\src-tauri\target\debug\pike.exe").as_deref(),
            Some("/mnt/c/Users/kan/pike/src-tauri/target/debug/pike.exe")
        );
        // UNC やドライブでないものは当てにできない。
        assert_eq!(
            windows_to_mnt(r"\\wsl.localhost\Ubuntu\home\kan\pike"),
            None
        );
        assert_eq!(windows_to_mnt("/usr/local/bin/pike"), None);
    }

    #[test]
    fn matches_a_declaration_made_in_a_subdirectory() {
        let wsl = ShellConfig::Wsl {
            distro: "Ubuntu".to_owned(),
        };
        assert!(cwd_under_root(&wsl, "/home/kan/pike/src", "/home/kan/pike"));
        assert!(cwd_under_root(&wsl, "/home/kan/pike", "/home/kan/pike/"));
        assert!(!cwd_under_root(
            &wsl,
            "/home/kan/pike-old",
            "/home/kan/pike"
        ));
    }
}
