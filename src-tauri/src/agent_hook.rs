//! エージェントの hook から Pike へ伝える口（#299 のアカウントの申告と、#265 の
//! 入力待ちの通知）。
//!
//! `claude_usage::config` の解決（`.envrc` → シェルの環境変数 → 既定）は「これから
//! 起動する `claude` がどの設定ディレクトリを見るか」を**起動前に予測する**もので、
//! 起動ラッパーがシェル関数で `CLAUDE_CONFIG_DIR` を被せる運用では両方の入力に
//! 現れない。**予測をやめ、起動した本人に申告させる**のがこのモジュール。
//!
//! ## 経路
//!
//! Claude Code の `SessionStart` hook が `pike agent-hook` を起動し、stdin の JSON を
//! 渡す。`transcript_path`（`<config dir>/projects/<slug>/<session_id>.jsonl`）から
//! 設定ディレクトリが確定するので、環境変数を読む必要すらない。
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
//! `Notification` と `Stop` の hook は `--event=` 付きで登録し、**こちらは走っている
//! Pike へ届ける**（`notify_running_pike`）。通知は即時性が要るのでファイル越しでは
//! 間に合わず、上の 3 つの理由もここには当てはまらない（配送は解決のロックを取らない）。
//!
//! 経路は single-instance の WM_COPYDATA（`wait::send_to_first_instance`）で、**WSL の
//! 中からでも届く**: interop で起動された `pike.exe` は Windows プロセスなので
//! `FindWindowW` がそのまま効く（`pike --wait` と同じ）。**配送が Windows にしか無い
//! ぶん、通知の hook も Windows でだけ登録する**（`HookSpec::windows_only`）。
//!
//! どのターミナルかは `PIKE_PTY_ID`（`pty::apply_pike_env` が export し、WSL へは
//! `WSLENV` 経由で渡る）で決まる。cwd では紐付けられない: 同じディレクトリで 2 枚
//! 開くと区別できない。
//!
//! ## ターミナルごとの状態（#437）
//!
//! 同梱の mod は、セッションの開始と終了・ターンの開始と終了を `--state=` 付きで知らせる
//! （`StateKind`）。**配送は通知と同じ**（`send_to_running_pike`）で、受けたウィンドウは
//! タブへ写す（フロントの `composables/useAgentRun.ts`）。settings に登録する hook には
//! この契機が無いので、mod が動いているセッションでしか届かない。
//!
//! ## 守ること（`SessionStart` の作法）
//!
//! - **stdout に何も出さない。** exit 0 のときの stdout は Claude のコンテキストへ
//!   追加されるので、毎回プロンプトにゴミが混ざる
//! - **exit 2 を返さない。** `SessionStart` の exit 2 は**セッション開始をブロック**
//!   する。Pike が走っていない・書き込みに失敗した、といったときも 0 で返す

use crate::agent_usage::AgentId;
use crate::fs::{file_name_of, parent_dir_of};
use crate::types::{
    ShellConfig, bash_quote, cwd_under_root, epoch_secs, pike_config_dir_for, same_install,
};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// 申告の置き場。
const FILENAME: &str = "agent-hooks.json";

/// 申告を置く identifier。**ビルドで分けない**（`app_identifier()` を使わない）。
///
/// 申告は Pike のアプリ状態ではなく「この cwd はこの設定ディレクトリを使っている」と
/// いう**利用者の環境についての観測**なので、開発版とインストール版で 1 本を共有して
/// よい。分けていたころは、どちらのビルドで登録したかによってもう片方が申告を
/// 受け取れず、それを避けるために「`settings.json` に 2 行並べる」「開発ビルドだけ
/// コマンド行を変える」という特別扱いが要り、**そこから 2 つの不具合が出た**
/// （Git Bash がバックスラッシュを食う / 一致判定が厳しすぎて古い行を消せない）。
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

/// どのエージェントの hook か。**`--event=` と同じく登録するコマンド行に書く**（#265）:
/// 受け側で定数を差し込むと、2 つ目のエージェントが hook を持った日や、利用者が別の
/// ラッパーからこのサブコマンドを呼んだ日に、**黙って「Claude Code」という嘘の表示名**を
/// 出す。表に無い値は捨てる（`parse_notice`）。
const AGENT_FLAG: &str = "--agent=";

/// 登録するコマンド行に載せる、どのインストールの hook かの目印
/// （`Declaration::install` を参照）。
const INSTALL_KEY_FLAG: &str = "--install-key=";

/// 通知の契機（#265）。**登録するコマンド行に書く。** `Notification` の stdin には
/// 12 個ある matcher のどれで発火したかが入らず（あるのは `message` の文言だけ）、
/// `Stop` と見分けられるのも `hook_event_name` までなので、登録するのが Pike 自身で
/// あることを使って、そのとき書いておく。
const EVENT_FLAG: &str = "--event=";

/// どの PTY から来たか。**送るときにだけ付ける**（hook プロセスは `PIKE_PTY_ID` から
/// 読むので、登録するコマンド行には書かない）。
const PTY_FLAG: &str = "--pty=";

/// 同梱の mod（#437）が起こした呼び出しの印。`settings.json` に登録した行には付かない。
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

/// `StateKind::Session` に添える、classic の `SessionStart` から送った印（`AgentState::classic`）。
const CLASSIC_FLAG: &str = "--classic";

/// 同梱の mod がそのセッションで動いている目印（mod が自分で立てる環境変数）。
///
/// **`settings.json` の hook は、これが立っていれば何もしない。** mod と settings の hook は
/// 同じ契機で両方走るので、黙らせないと通知が二重になる。立てるのが Pike（PTY の環境）では
/// なく mod 自身なのは、**mod が実際に動いたことの証拠**が要るため: 古い Claude Code や
/// `disableAllHooks` の環境では mod が読み込まれず、そのとき settings の hook まで黙ると
/// 何も届かなくなる。
pub const MOD_ENV: &str = "PIKE_AGENT_MOD";

/// フラグの値に受け入れる長さ。値は `install_key` や `pty_spawn` が作ったものだが、
/// argv は誰でも渡せるので、ファイルへ書く・別プロセスへ渡す前に丈だけ見る（一致
/// しない値は無視されるので、これ以上の検証は要らない）。
const MAX_FLAG_VALUE: usize = 128;

/// `SessionStart` hook の stdin JSON。使うのは 2 つだけなので、他は読み飛ばす。
#[derive(Debug, Deserialize)]
struct HookPayload {
    transcript_path: Option<String>,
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
    /// もう片方のプロジェクトへ返る。hook プロセスは自分がどの distro の中から
    /// 呼ばれたかを知らない（`WSL_DISTRO_NAME` は `WSLENV` に載らない）ので、
    /// **登録するときにコマンド行へ書いておく**（`INSTALL_KEY_FLAG`）。
    ///
    /// **空を「どれにでも一致」にしない。** 目印が無いのは、利用者が hook の
    /// コマンド行から手で削ったときだけで、そこを緩くすると distro の隣へ漏れる。
    /// 空のまま一致しなければ、この機能が入る前と同じ推測の経路へ落ちるだけで済む。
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
    /// 許可の確認が出ていて、答えるまで進まない（`PermissionRequest`）。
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
    /// `Session` のとき、classic の `SessionStart` から送ったか（#527）。
    ///
    /// **mod の `classic.*` の hook が実際に呼ばれている証拠。** Claude Code の組み込みの
    /// `cc-plugin-sec-default` が外側にいると、利用者の mod の `classic.*` は飛ばされ、
    /// `session.start` や `turn.*` だけが届く。そのとき入力待ちの知らせと申告を運べるのは
    /// `settings.json` の hook だけなので、フロントはこの印が来ないターミナルで hook の
    /// 登録を勧める（`useAgentRun` の `expectAgentReport`）。
    pub classic: bool,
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
    let via_mod = std::env::args().any(|a| a == VIA_MOD_FLAG);
    // mod が動いているセッションでは、settings の hook は mod に任せて黙る（`MOD_ENV`）。
    if !via_mod && std::env::var_os(MOD_ENV).is_some() {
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
    for flag in [LEFT_FLAG, CLASSIC_FLAG] {
        if std::env::args().any(|a| a == flag) {
            flags.push(flag.to_owned());
        }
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
    // 名乗りは受け取ったものをそのまま回す（登録行に無ければ付けない＝受け側が
    // 古い行として Claude に落とす）。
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
    let (Some(transcript), Some(cwd)) = (payload.transcript_path, payload.cwd) else {
        return;
    };
    let Some(config_dir) = config_dir_from_transcript(&transcript) else {
        return;
    };
    if cwd.is_empty() {
        return;
    }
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
    transcript_path: Option<String>,
    /// `transcript_path` が無いときの設定ディレクトリ（#527）。mod が classic のイベントを
    /// 受けられない環境では記録の場所を知る手段が無いので、Claude Code と同じ規則
    /// （`CLAUDE_CONFIG_DIR`、無ければホームの `.claude`）で mod が組み立てて渡す。
    config_dir: Option<String>,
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
    let Some(config_dir) = usage_config_dir(&payload) else {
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
/// スラッシュへの置き換えも要らない。`current_exe_for` は settings の hook のコマンド行＝
/// シェルが解釈する 1 行のためのもので、形が違う）。WSL へは `/mnt/c/...` に直して渡し、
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
    if let Some(state) = parse_state(args) {
        emit_state(app, state);
    } else if let Some(notice) = parse_notice(args) {
        emit_notice(app, notice);
    }
    true
}

fn parse_state(args: &[String]) -> Option<AgentState> {
    let state = find_flag(args, STATE_FLAG).and_then(|v| StateKind::from_flag(&v))?;
    Some(AgentState {
        pty_id: find_flag(args, PTY_FLAG)?,
        // 状態を送るのは mod だけで、mod は必ず名乗る。無いものは受けない。
        agent: agent_from_flag(&find_flag(args, AGENT_FLAG)?)?,
        state,
        session_id: find_flag(args, SESSION_FLAG),
        context: find_flag(args, CONTEXT_FLAG).and_then(|v| ContextUsage::parse(&v)),
        root: find_flag_within(args, ROOT_FLAG, MAX_PATH_VALUE),
        left: args.iter().any(|a| a == LEFT_FLAG),
        classic: args.iter().any(|a| a == CLASSIC_FLAG),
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
fn window_of(app: &tauri::AppHandle, pty_id: &str) -> Option<String> {
    use tauri::Manager;
    let state = app.try_state::<crate::pty::PtyState>()?;
    crate::pty::window_for_pty(&state, pty_id)
}

fn parse_notice(args: &[String]) -> Option<AgentNotice> {
    Some(AgentNotice {
        pty_id: find_flag(args, PTY_FLAG)?,
        // **表に無い id は捨てる**（`AgentId::Unknown` になる）。無いときだけ Claude に
        // 落とすのは、この機能より前に登録された行が `--agent=` を持たないため。
        agent: match find_flag(args, AGENT_FLAG) {
            Some(v) => agent_from_flag(&v)?,
            None => AGENT_CLAUDE,
        },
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

/// レートの報告の設定ディレクトリ。**記録の場所があればそちらを採る**（実際に書いている
/// 場所なので確か）。無いときだけ mod が組み立てた `config_dir` を使う（#527）。
fn usage_config_dir(payload: &UsagePayload) -> Option<String> {
    if let Some(dir) = payload
        .transcript_path
        .as_deref()
        .and_then(config_dir_from_transcript)
    {
        return Some(dir);
    }
    // 記録の場所と違い、中身は環境変数の値そのもの。ファイルへ書くので丈だけは見る。
    let dir = payload.config_dir.as_deref()?.trim_end_matches(['/', '\\']);
    (!dir.is_empty() && safe_value(dir, MAX_PATH_VALUE)).then(|| dir.to_owned())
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

/// そのプロジェクトについての申告を捨てる。捨てたら `true`。
///
/// **要る理由は、申告が `.envrc` とシェルの環境変数より優先されるから。** hook を
/// 入れていないアカウントへ起動ラッパーを切り替えると、新しい申告は来ないので、
/// 古い申告がそのプロジェクトを恒久的に古いアカウントへ縛る（しかも、この機能が
/// 入る前は正しく答えていた 2 つの経路まで上書きする）。設定画面の「受け取った値」
/// を捨てるボタンと、hook を外したときの後始末がここを通る。
pub fn forget_declarations(shell: &ShellConfig, project_root: &str) -> bool {
    let Some(path) = store_path() else {
        return false;
    };
    let install = crate::types::install_key(shell);
    let mut store: Store = read_store(&path);
    let before = store.entries.len();
    store
        .entries
        .retain(|e| !matches_project(e, &install, shell, project_root));
    if store.entries.len() == before {
        return false;
    }
    write_store(&path, &store).is_ok()
}

// --- hook の登録（設定画面から） ---

/// 登録先の `settings.json` のファイル名。Claude Code 自身も書き戻すファイルなので、
/// 丸ごと置き換えず `hooks` キーだけを足す。
const SETTINGS_FILE: &str = "settings.json";

/// hook の待ち時間（秒）。既定の 600 秒は起動フックには長すぎるので明示する。
/// Pike 側はファイルを 1 つ書く / メッセージを 1 通投げるだけなので、これに当たるのは
/// 何かがおかしいとき。
const HOOK_TIMEOUT_SECS: u64 = 10;

/// 登録する hook 1 つ。
struct HookSpec {
    /// `hooks` 直下のイベント名。
    event: &'static str,
    /// 絞り込み。`None` はそのイベントの全部で発火する。
    matcher: Option<&'static str>,
    /// コマンド行に書く契機。**`None` は申告（#299）の行**で、この違いがそのまま
    /// 「通知の hook か」を意味する（`windows_only`）。
    kind: Option<NoticeKind>,
}

impl HookSpec {
    /// 配送が WM_COPYDATA なので、通知の hook は Windows でだけ登録する（#265）。
    /// **届かない hook を利用者の `settings.json` に書かない**のが目的。
    ///
    /// **真偽のフィールドで持たない。** 「契機を持つ＝通知＝Windows 限定」は構造上の
    /// 同値なので、別々に書けるようにすると `kind: Some(..)` と `windows_only: false` の
    /// 組み合わせが書けてしまい、非 Windows で**何もしない hook を登録して終わる**。
    fn windows_only(&self) -> bool {
        self.kind.is_some()
    }

    /// この hook を呼ぶコマンド行（`hook_command` の基本行に契機を足したもの）。
    fn command(&self, base: &str) -> String {
        match self.kind {
            Some(kind) => format!("{base} {EVENT_FLAG}{}", kind.as_flag()),
            None => base.to_owned(),
        }
    }
}

/// Pike が登録する hook。**足すときはここに 1 行**（判定・登録・削除の 3 つが同じ表を回る）。
const HOOKS: &[HookSpec] = &[
    // アカウントの申告（#299）。**matcher は付けない**: `SessionStart` の matcher
    // （`startup` / `resume` / `clear` / `compact` / `fork`）は絞り込みで、省略すると
    // 全部で発火する。申告は冪等なので、どの入口から始まったセッションでも受けてよい。
    HookSpec {
        event: "SessionStart",
        matcher: None,
        kind: None,
    },
    // 入力待ち（#265）。**12 個ある matcher のうち待っているものだけ**を拾う。残りは
    // 認証や quota の知らせ（`auth_success` / `quota_auto_resume_*` 等）で、見に行っても
    // 待っているものが無い。
    HookSpec {
        event: "Notification",
        matcher: Some("permission_prompt|agent_needs_input|elicitation_dialog"),
        kind: Some(NoticeKind::Waiting),
    },
    // 待たせているだけ（#338）。**同じ `Notification` でも行を分ける**: 契機はコマンド行に
    // 書くものなので（`EVENT_FLAG`）、鳴らし分けたい単位で matcher を割るしかない。
    HookSpec {
        event: "Notification",
        matcher: Some("idle_prompt"),
        kind: Some(NoticeKind::Idle),
    },
    // ターンの完了（#265）。`Stop` は matcher を持たない。
    HookSpec {
        event: "Stop",
        matcher: None,
        kind: Some(NoticeKind::Done),
    },
];

/// このマシンで登録する hook。
///
/// **設定（`agentNotify`）では絞らない。** 通知を出すかはフロントの持ち物で、切り替える
/// たびに `settings.json` を書き換えると、(1) 設定を変えるだけで他人も読むファイルが
/// 動く、(2) 「登録済み」の意味が設定によって変わる。off のあいだ hook プロセスが立つ
/// コストは、ファイルを 1 つも書かずに終わるぶんミリ秒で済む。
fn installable_hooks() -> impl Iterator<Item = &'static HookSpec> {
    HOOKS
        .iter()
        .filter(|spec| !spec.windows_only() || cfg!(windows))
}

/// 登録できる設定ディレクトリ 1 つ。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookTarget {
    /// そのシェルから見たパス（native）。表示と、`install` の宛先の指定に使う。
    pub config_dir: String,
    /// 書き込む `settings.json`（**そのシェルから見た native パス**）。UNC ではないので、
    /// 確認ダイアログに出た綴りをそのままターミナルで開ける。
    pub settings_path: String,
    /// このマシンで登録する hook が**全部**入っているか（`has_hook`）。
    pub registered: bool,
    /// Pike の行が**1 本でもある**か（#265）。**削除の導線はこちらで出す。** `registered`
    /// で出していると、#299 の版が書いた `SessionStart` だけのファイルは「未登録」に
    /// なるので、**一度「登録」を押して 3 本にしないと消せない**（`remove_hook` の doc に
    /// ある「古い行が UI から消せない」の再発）。
    pub has_any: bool,
    /// 今の解決結果がこのディレクトリを指しているか（表示の目印）。
    pub active: bool,
    /// このディレクトリを使うインストール（`types::install_key`）。**宛先ごとに違う**
    /// ので、install / uninstall はこれを受けて、そのシェル向けのコマンド行を組む。
    pub install_key: String,
    /// この宛先に書く（書いた）コマンド行。シェルによって違う（WSL は `/mnt/c/...`）。
    pub command: String,
}

/// 設定画面に出す、hook の登録の状態。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookStatus {
    /// 登録できる設定ディレクトリ。**アカウントごと・シェルごとにある**。
    pub targets: Vec<HookTarget>,
    /// このプロジェクトについて最後に申告された設定ディレクトリ。hook が実際に
    /// 届いているかは、登録の有無ではなくこれで分かる。
    pub declared: Option<String>,
}

/// hook に書くコマンド行。
///
/// **exec 形式（`args` を分けて渡す形）は使わない。** その形を知らない版の Claude
/// Code に当たると `args` が落ちて `pike.exe` だけが走り、**引数なしの pike ＝
/// グローバルターミナルウィンドウ**が開く。1 文字列のシェル形式ならどの版でも
/// 同じ意味になる。
///
/// Windows と WSL はどちらも `pike.exe`（インストーラがユーザー PATH に置き、WSL は
/// Windows の PATH を継ぐ）。macOS には PATH に載る CLI が無いので、今動いている
/// 実行ファイルの絶対パスを書く。
fn hook_command(shell: &ShellConfig) -> String {
    // macOS には PATH に載る CLI が無い（インストーラが PATH を足すのは Windows
    // だけ）ので、常に自分自身の絶対パスを書く。
    //
    // Windows / WSL の開発ビルドも同じにする。**PATH の `pike.exe` はインストール版**
    // なので、開発中の変更を確かめられないため。申告の置き場は共有している
    // （`STORE_IDENTIFIER`）ので、どちらが走っても両方が受け取れる。
    //
    // **通知（#265）も共有する**（#333）。`wait::send_notice_to_first_instance` が
    // 走っている Pike を両方の identifier で探すので、どちらのビルドが書いた行でも、
    // そのとき走っているほうへ届く。**ここを非対称にしないこと**: 通知だけがビルド
    // 固有だったころは、緩い一致（`matches_spec`）と噛み合って、インストール版の
    // 設定画面が開発版の行を「登録済み」と出し、解除すると相手の行を消していた。
    //
    // **共有されるのは届け先であって、書いた exe ではない。** 開発ビルドの行が指すのは
    // `target/debug` なので、そのビルドを消せば hook 自体が走らない（`remove_hook`）。
    // 緩い一致は「登録済み」と出したままなので、消したときは登録し直す。
    let own = matches!(shell, ShellConfig::Unix { .. }) || cfg!(debug_assertions);
    let program = own
        .then(|| current_exe_for(shell))
        .flatten()
        .unwrap_or_else(|| "pike.exe".to_owned());
    // どのインストールの hook かを載せる（`Declaration::install`）。hook プロセスは
    // 自分がどの distro の中から呼ばれたかを知らないので、ここで書いておく。
    // エージェントも同じく、受け側で決め打ちにしない（`AGENT_FLAG`）。
    format!(
        "{program} {SUBCOMMAND} {INSTALL_KEY_FLAG}{} {AGENT_FLAG}{}",
        crate::types::install_key(shell),
        AGENT_CLAUDE.as_str()
    )
}

/// 今動いている実行ファイルを、そのシェルから起動できる形にする。
fn current_exe_for(shell: &ShellConfig) -> Option<String> {
    let exe = std::env::current_exe().ok()?.to_string_lossy().into_owned();
    Some(match shell {
        ShellConfig::Wsl { .. } => bash_quote(&windows_to_mnt(&exe)?),
        ShellConfig::Unix { .. } => bash_quote(&exe),
        // **バックスラッシュを残さない。** Windows で hook を走らせるのは Claude Code
        // 自身が選んだシェルで、既定は Git Bash。そこへ `C:\Users\...` を裸で渡すと
        // `\` がエスケープとして食われ、`C:Userskanfu...: command not found` になる
        // （実際に踏んだ）。スラッシュに直せば Windows API がそのまま解決するので、
        // Git Bash・cmd・PowerShell のどれでも通る（Git Bash で実測）。
        //
        // 引用符は空白があるときだけ。常に囲むと、PowerShell が引用符で始まる行を
        // 文字列式として評価してしまい（実行には `&` が要る）、何も起きなくなる。
        _ => {
            let slashed = exe.replace('\\', "/");
            if slashed.contains(' ') {
                format!("\"{slashed}\"")
            } else {
                slashed
            }
        }
    })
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

/// `hooks.<event>` の各コマンド行を舐める。
fn hook_commands<'a>(
    settings: &'a serde_json::Value,
    event: &'static str,
) -> impl Iterator<Item = &'a str> {
    settings
        .get("hooks")
        .and_then(|h| h.get(event))
        .and_then(|s| s.as_array())
        .into_iter()
        .flatten()
        .filter_map(|g| g.get("hooks")?.as_array())
        .flatten()
        .filter_map(|h| h.get("command")?.as_str())
}

/// その行がこの hook のものか。
///
/// **見るのはサブコマンドと契機だけ**（コマンド行の一致ではない）。申告の置き場を
/// ビルドで分けない（`STORE_IDENTIFIER`）ので、**どのビルドが書いた 1 行でも両方が
/// 受け取れる**。一致で見ていたころは、パスの綴りが変わっただけで「未登録」に化け、
/// 古い行が UI から消せなくなった。
///
/// 代償は、利用者が別のラッパー越しに呼ぶ形へ書き換えても「登録済み」と見えること。
/// 実際に走るのは利用者が書いた行なので、それで正しい。
///
/// **同じイベントの中では契機まで見る。** 1 つのイベントに 2 つの契機を載せる日
/// （`Notification` の `agent_completed` を完了として足す等）に、片方しか無い状態を
/// 「登録済み」と誤らないため。
fn matches_spec(command: &str, spec: &HookSpec) -> bool {
    is_pike_command(command)
        && match spec.kind {
            Some(kind) => command.contains(&format!("{EVENT_FLAG}{}", kind.as_flag())),
            None => !command.contains(EVENT_FLAG),
        }
}

/// Pike が足した行か。**`has_any_hook` と `remove_from_event` が同じ述語を読む**ので、
/// 削除ボタンを出す条件と、実際に消える範囲が食い違わない。
fn is_pike_command(command: &str) -> bool {
    command.contains(SUBCOMMAND)
}

fn has_spec(settings: &serde_json::Value, spec: &HookSpec) -> bool {
    hook_commands(settings, spec.event).any(|c| matches_spec(c, spec))
}

/// このマシンで登録する hook が**全部**入っているか。
///
/// **「1 つでもあるか」ではない（#265）。** #299 の版は `SessionStart` しか書かないので、
/// 緩く見ると通知の 2 つが永久に入らないまま「登録済み」と出る。全部揃って初めて
/// 登録済みとすれば、足りないぶんは登録ボタン 1 回で足される（`ensure_hook` は足りない
/// ものだけ足すので、既にある行は動かない）。
fn has_hook(settings: &serde_json::Value) -> bool {
    installable_hooks().all(|spec| has_spec(settings, spec))
}

/// Pike の行が 1 本でもあるか。**契機も `windows_only` も見ない**（`remove_hook` と同じ
/// 広さ）。これで消せる対象と、削除ボタンを出す条件が一致する。
fn has_any_hook(settings: &serde_json::Value) -> bool {
    HOOKS
        .iter()
        .any(|spec| hook_commands(settings, spec.event).any(is_pike_command))
}

/// グループの中のコマンド行。
fn group_commands(group: &serde_json::Value) -> impl Iterator<Item = &str> {
    group
        .get("hooks")
        .and_then(|h| h.as_array())
        .into_iter()
        .flatten()
        .filter_map(|h| h.get("command")?.as_str())
}

/// そのグループが、この spec の置いた形か。**matcher まで見る**。
fn group_matches_spec(group: &serde_json::Value, spec: &HookSpec) -> bool {
    group.get("matcher").and_then(|v| v.as_str()) == spec.matcher
        && group_commands(group).any(|c| matches_spec(c, spec))
}

/// 現行の表と形の合わない、Pike が置いた古い行か（#338）。
///
/// **matcher を見るのはここだけ。** `matches_spec` が契機しか見ないのは、コマンド行の
/// 綴りが変わっても古い行に手が届くようにするため（`hook_command` の doc）。一方
/// **matcher を割る改訂は行の意味そのものを変える**: #338 で `Notification` を「答えないと
/// 進まない」と「待たせているだけ」に分けたとき、両方を含む古い matcher の行が残ると、
/// idle が waiting としても届いて 2 回鳴る（しかも片方は新しい設定を素通りする）。
///
/// **契機だけが違う行は古いと見なさない**（`matches_spec` に任せる）。ここが見るのは
/// 「今の表のどの行とも matcher が噛み合わない」ことだけ。
fn is_stale_group(group: &serde_json::Value, event: &str) -> bool {
    !HOOKS
        .iter()
        .filter(|spec| spec.event == event)
        .any(|spec| group_matches_spec(group, spec))
}

/// 足りない hook を足す。**その前に、古い形の行を落とす**（`is_stale_group`）。
/// 何も書き換えなければ `false`（書かない）。
fn ensure_hook(settings: &mut serde_json::Value, command: &str) -> bool {
    // 同じ event を持つ spec が並ぶと 2 度呼ぶことになるが、掃除は冪等（2 度目は
    // 消すものが無い）。
    let mut changed = false;
    for spec in HOOKS {
        changed |= remove_from_event(settings, spec.event, |group| {
            is_stale_group(group, spec.event)
        });
    }
    let missing: Vec<&HookSpec> = installable_hooks()
        .filter(|spec| !has_spec(settings, spec))
        .collect();
    if missing.is_empty() {
        return changed;
    }
    if !settings.is_object() {
        *settings = serde_json::json!({});
    }
    for spec in missing {
        add_hook(settings, spec, command);
    }
    true
}

/// `hooks.<event>` へ 1 グループ足す。契機は**コマンド行に書く**（`EVENT_FLAG` の doc）。
fn add_hook(settings: &mut serde_json::Value, spec: &HookSpec, command: &str) {
    let command = spec.command(command);
    let entries = serde_json::json!([{ "type": "command", "command": command, "timeout": HOOK_TIMEOUT_SECS }]);
    let entry = match spec.matcher {
        Some(matcher) => serde_json::json!({ "matcher": matcher, "hooks": entries }),
        None => serde_json::json!({ "hooks": entries }),
    };
    let hooks = settings
        .as_object_mut()
        .expect("object")
        .entry("hooks")
        .or_insert_with(|| serde_json::json!({}));
    if !hooks.is_object() {
        *hooks = serde_json::json!({});
    }
    let events = hooks
        .as_object_mut()
        .expect("object")
        .entry(spec.event)
        .or_insert_with(|| serde_json::json!([]));
    match events.as_array_mut() {
        Some(groups) => groups.push(entry),
        // 配列でない値が入っていたら、読めない設定として作り直す（そのままでは
        // Claude Code 自身も読めない）。
        None => *events = serde_json::json!([entry]),
    }
}

/// Pike が足した hook を全部取り除く。消したら `true`。
///
/// **`has_hook` と同じ緩い一致**（サブコマンドを含む行）。要るのは、開発ビルドが書いた
/// 絶対パスが `target/debug` を消した時点で死んだ行になるため（hook が発火するたびに
/// Claude Code のトランスクリプトへエラーが出る）。コマンド行の一致で消していたころは、
/// **パスの綴りを直しただけで古い行に手が届かなくなった**。
///
/// **契機は見ない**（`matches_spec` と違うのはここだけ）。外すのは「Pike の hook を
/// やめる」操作なので、`--event=` の値が何であれ全部消す。**`windows_only` も見ない**:
/// 同じ設定ディレクトリを別の OS の Pike が触っていた可能性があるので、消す側は広く取る。
///
/// **空になった入れ物は畳む。** 足す前の形へ戻すのが目的で、`"SessionStart": []` や
/// `"hooks": {}` を残すと、Pike が触ったことが利用者のファイルに残り続ける。
fn remove_hook(settings: &mut serde_json::Value) -> bool {
    let mut removed = false;
    for spec in HOOKS {
        // 外すのは「Pike の hook をやめる」操作なので、グループは選ばない。
        removed |= remove_from_event(settings, spec.event, |_| true);
    }
    if settings
        .get("hooks")
        .and_then(|h| h.as_object())
        .is_some_and(|h| h.is_empty())
    {
        settings
            .as_object_mut()
            .expect("object")
            .shift_remove("hooks");
    }
    removed
}

/// `hooks.<event>` から、`group_doomed` が真を返したグループの中の **Pike の行**を消す。
/// 消したら `true`。
///
/// **述語がグループ単位なのは、行を消す前にグループ全体を見る必要があるため**（#338 の
/// `is_stale_group` は matcher を読む）。コマンド単位の条件は `is_pike_command` に固定:
/// 利用者が置いた hook は、どの述語で呼ばれても残す。
fn remove_from_event(
    settings: &mut serde_json::Value,
    event: &str,
    group_doomed: impl Fn(&serde_json::Value) -> bool,
) -> bool {
    let Some(hooks) = settings.get_mut("hooks").and_then(|h| h.as_object_mut()) else {
        return false;
    };
    let Some(groups) = hooks.get_mut(event).and_then(|s| s.as_array_mut()) else {
        return false;
    };
    let mut removed = false;
    // 空になったグループを落とすのは**この呼び出しで空にしたときだけ**。元から
    // 空のグループは利用者が置いたものかもしれないので、そのまま残す。
    groups.retain_mut(|group| {
        if !group_doomed(group) {
            return true;
        }
        let Some(entries) = group.get_mut("hooks").and_then(|h| h.as_array_mut()) else {
            return true;
        };
        let len = entries.len();
        entries.retain(|h| {
            !h.get("command")
                .and_then(|c| c.as_str())
                .is_some_and(is_pike_command)
        });
        let changed = entries.len() != len;
        removed |= changed;
        !(changed && entries.is_empty())
    });
    // **`remove` を使わないこと。** `preserve_order` 有効時のあれは `swap_remove` で、
    // 末尾のキーを削除位置へ動かす＝この feature を入れた理由（利用者のファイルの
    // キー順を保つ）を自分で壊す。
    //
    // 何も消していなければ `groups` は縮まないので、空なら元から空（触らない）。
    if groups.is_empty() && removed {
        hooks.shift_remove(event);
    }
    removed
}

/// そのシェルのパスの区切り。**`candidate_dirs` と `settings_path` は同じ規則で組む**
/// 必要がある（`edit_settings` は native パスの文字列一致で宛先を照合するので、片方だけ
/// 変えると「候補にあるのに書けない」になる）。
fn sep_of(shell: &ShellConfig) -> char {
    if shell.is_posix() { '/' } else { '\\' }
}

/// 宛先の `settings.json`（**そのシェルから見た native パス**）。
///
/// **UNC で組み立てないこと。** `settings.json` は dotfiles への symlink であることが
/// あり、`\\wsl.localhost` 越しの Windows API はそれを追従できない（#320）。読み書きは
/// distro の中で行うので、パスも native で持つ。
fn settings_path(config_dir: &str, shell: &ShellConfig) -> String {
    let sep = sep_of(shell);
    format!("{}{sep}{SETTINGS_FILE}", config_dir.trim_end_matches(sep))
}

/// 宛先の中身。**読めなければ `Err`**（`crate::fs::read_text` の契約）で、そのとき
/// `edit_settings` は書かずに止まる。空として扱うと、hook を足すつもりの書き込みが
/// **利用者の設定を丸ごと置き換える**（#320）。無ければ `{}`＝新規作成してよい。
fn read_settings(shell: &ShellConfig, path: &str) -> Result<serde_json::Value, String> {
    match crate::fs::read_text(shell, path)? {
        None => Ok(serde_json::json!({})),
        Some(text) if text.trim().is_empty() => Ok(serde_json::json!({})),
        Some(text) => serde_json::from_str(&text).map_err(|e| format!("{path}: {e}")),
    }
}

/// ホームの直下で Claude Code の設定ディレクトリらしいものの名前か。
///
/// `CLAUDE_CONFIG_DIR` はどこでも指せるので、これは**候補を挙げるための当て推量**。
/// 中身で確かめる（`settings.json` / `projects` / `.claude.json` のどれかがある）ので、
/// 名前が似ているだけの空ディレクトリは挙げない。
fn looks_like_config_dir(read_path: &Path, name: &str) -> bool {
    name.starts_with(".claude")
        && ["settings.json", "projects", ".claude.json"]
            .iter()
            // **`exists()` では足りない**（#320）。あれはリンクを辿るので、WSL の
            // `settings.json` が dotfiles を指す symlink だと（UNC 越しには追従できず）
            // 無いことになる。ここで見たいのは「その名前で何かあるか」だけ。
            .any(|f| read_path.join(f).symlink_metadata().is_ok())
}

/// そのシェルから見える設定ディレクトリの候補（native パス, Pike から読めるパス）。
///
/// **1 つに絞らない。** 解決結果だけを宛先にすると、まだ何も申告が届いていないあいだは
/// 既定の `~/.claude` しか出てこない。実際に使っているのが `~/.claude-ai` なら、そこへ
/// hook が入らないまま「登録済み」に見えて、申告は永久に届かない（ニワトリと卵）。
/// アカウントごとに 1 つ登録する必要がある、というのは #299 の前提でもある。
pub(crate) fn candidate_dirs(shell: &ShellConfig) -> Vec<(String, PathBuf)> {
    // ホームの解決（distro の中か、ホスト自身か）と UNC 化は `claude_usage::config` の
    // 持ち物。解決経路とここで別々に書くと、規則を変えたとき片方だけが直る。
    let Some((home_native, home_read)) = crate::claude_usage::config::shell_home(shell) else {
        return Vec::new();
    };
    let sep = sep_of(shell);
    let mut dirs: Vec<(String, PathBuf)> = std::fs::read_dir(&home_read)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_owned();
            let read = e.path();
            // **`DirEntry::file_type` で絞らない**（#320）。あれはリンクを辿らないので、
            // `~/.claude` ごと dotfiles への symlink にしている構成では「ディレクトリでは
            // ない」ことになり、**候補が 1 つも出ず UI から登録する手段が消える**。
            // `metadata()` は辿る（名前と中身で絞ったあとなので、増える stat は `.claude*`
            // の数だけ）。WSL の symlink は UNC 越しに辿れないままなので、効くのはホスト側。
            (looks_like_config_dir(&read, &name) && read.metadata().is_ok_and(|m| m.is_dir())).then(
                || {
                    (
                        format!("{}{sep}{name}", home_native.trim_end_matches(sep)),
                        read,
                    )
                },
            )
        })
        .collect();
    dirs.sort_by(|a, b| a.0.cmp(&b.0));
    dirs
}

/// 候補を挙げるシェルの一覧。
///
/// **プロジェクトのシェルに絞らない。** hook はアカウント（設定ディレクトリ）ごとに
/// 持つもので、そこはマシン全体の話。Windows プロジェクトを開いているからといって
/// WSL の `~/.claude` を隠すと、**WSL で claude を使っている人が登録できない**
/// （Windows のパスしか出ない、という形で実際に出た）。
///
/// `distros` はフロントが渡す（設定タブは既に検出している）。ここで `wsl.exe` を
/// 起こさないのは、設定タブを開くたびに 1 本増やさないため。
fn shells_for_targets(project_shell: &ShellConfig, distros: &[String]) -> Vec<ShellConfig> {
    let mut shells = vec![ShellConfig::host_default()];
    shells.extend(
        distros
            .iter()
            .filter(|d| !d.is_empty())
            .map(|d| ShellConfig::Wsl { distro: d.clone() }),
    );
    // プロジェクトのシェルが一覧に無い（distro の検出が間に合っていない等）なら足す。
    if !shells
        .iter()
        .any(|s| crate::types::install_key(s) == crate::types::install_key(project_shell))
    {
        shells.push(project_shell.clone());
    }
    shells
}

fn status_for(shell: &ShellConfig, project_root: &str, distros: &[String]) -> HookStatus {
    let config = crate::claude_usage::config::resolve(shell, project_root);
    let mut targets: Vec<HookTarget> = Vec::new();
    for target_shell in shells_for_targets(shell, distros) {
        let mut dirs = candidate_dirs(&target_shell);
        // 解決結果がホームの外を指している（`CLAUDE_CONFIG_DIR` は任意の場所を指せる）
        // ときのために、一覧に無ければ足す。プロジェクトのシェルでしか解決していない
        // ので、その腕でだけ効く。
        //
        // **native パスが分かるときだけ足す**（#320）。`config_dir` が `None` の解決結果は
        // 何も検出していない既定の `~/.claude` で、そこは候補の列挙が拾う（拾わないのは
        // Claude Code を一度も起動していないディレクトリ）。読めるほうのパス（WSL なら
        // UNC）を native の位置へ置くと、distro の中で読み書きする今は開けない綴りになる。
        // `native_override` ではなく `config_dir` を見るのは、申告された既定の dir が
        // 上書きにならない（#710）ため。
        if crate::types::install_key(&target_shell) == crate::types::install_key(shell)
            && let (Some(native), Some(read)) =
                (config.config_dir.as_deref(), config.read_path.as_deref())
            && !dirs.iter().any(|(_, p)| p == read)
        {
            dirs.insert(0, (native.to_owned(), read.to_path_buf()));
        }
        let command = hook_command(&target_shell);
        let install_key = crate::types::install_key(&target_shell);
        let paths: Vec<String> = dirs
            .iter()
            .map(|(native, _)| settings_path(native, &target_shell))
            .collect();
        // **候補ぶんをまとめて読む**（WSL なら `wsl.exe` は 1 回）。ここは表示のための
        // 判定なので、読めなかったものは「未登録」で構わない（**書き込む前の読みは
        // `edit_settings` の厳密な版が受け持つ**）。渡すのは絶対パスなので、`root` と
        // 区切りは使われない。
        let texts = crate::fs::batch_read_files(&target_shell, "", "", &paths);
        for ((native, read), (path, text)) in dirs.into_iter().zip(paths.into_iter().zip(texts)) {
            let settings = text.and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
            targets.push(HookTarget {
                registered: settings.as_ref().is_some_and(has_hook),
                has_any: settings.as_ref().is_some_and(has_any_hook),
                settings_path: path,
                active: config.read_path.as_deref() == Some(read.as_path()),
                config_dir: native,
                install_key: install_key.clone(),
                command: command.clone(),
            });
        }
    }
    HookStatus {
        targets,
        declared: declared_config_dir(shell, project_root),
    }
}

/// 3 つのコマンドはどれも**ブロッキング**（`resolve` は WSL では対話ログインシェルを
/// 起こし、候補の列挙は UNC 越しの `read_dir`、書き込みはファイル I/O）なので、
/// `spawn_blocking` に逃がす（`rust.md`）。
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn agent_hook_status(
    shell: ShellConfig,
    project_root: String,
    distros: Vec<String>,
) -> Result<HookStatus, String> {
    blocking(move || Ok(status_for(&shell, &project_root, &distros))).await
}

/// そのプロジェクトについて受け取った申告を捨て、解決を推測（`.envrc` → シェルの
/// 環境変数 → 既定）へ戻す。
#[tauri::command]
pub async fn agent_hook_forget(
    shell: ShellConfig,
    project_root: String,
    distros: Vec<String>,
) -> Result<HookStatus, String> {
    blocking(move || {
        forget_declarations(&shell, &project_root);
        Ok(status_for(&shell, &project_root, &distros))
    })
    .await
}

/// `install_key` からシェルを戻す。**Windows の 4 つ（cmd / PowerShell / pwsh /
/// Git Bash）は区別しない**: どれも同じホームと同じ `pike.exe` を見るので、hook の
/// 登録先とコマンド行は変わらない。
///
/// 外から来た文字列なので、distro の検証は `types::shell_from_id` に通す（受けない
/// 値はホストの既定へ落ちるが、その先の宛先の照合で弾かれる）。
fn shell_from_install_key(key: &str) -> ShellConfig {
    crate::types::shell_from_id(key).unwrap_or_else(ShellConfig::host_default)
}

/// 宛先の `settings.json` を書き換える。
///
/// **宛先は候補の中からしか受けない。** 引数の文字列をそのままパスとして開くと、
/// IPC を投げられる誰でも任意の JSON ファイルを書き換えられる。**照合に `status_for` を
/// 通さないこと**: あちらは `resolve`（WSL では対話ログインシェル）と候補ぶんの
/// `settings.json` 読みを伴うので、宛先を確かめるためだけに払うには高すぎる。
fn edit_settings(
    target_shell: &ShellConfig,
    config_dir: &str,
    edit: impl FnOnce(&mut serde_json::Value, &str) -> bool,
) -> Result<(), String> {
    // ポータブル版（#451）は利用者の `settings.json` に触らない（同梱の mod だけを使う）。
    // 書く行は実行ファイルの場所に依存し、フォルダを移すと死んだ行としてホストに残る。
    crate::portable::ensure_installed()?;
    if !candidate_dirs(target_shell)
        .iter()
        .any(|(native, _)| native == config_dir)
    {
        return Err(format!("unknown config dir: {config_dir}"));
    }
    let path = settings_path(config_dir, target_shell);
    let mut settings = read_settings(target_shell, &path)?;
    if edit(&mut settings, &hook_command(target_shell)) {
        let mut bytes = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
        bytes.push(b'\n');
        // Claude Code が同じファイルを書き戻すので、途中まで書かれた状態を見せない。
        // **symlink は置き換えない**（#320）ので、dotfiles から配っていても壊れない。
        crate::fs::write_bytes_atomic(target_shell, &path, &bytes)
            .map_err(|e| format!("{path}: {e}"))?;
    }
    Ok(())
}

/// 指定した設定ディレクトリの `settings.json` へ hook を足す。
///
/// `install_key` は**宛先のシェル**（`HookTarget::install_key`）。プロジェクトの
/// シェルとは限らない: Windows のプロジェクトを開いたまま WSL のアカウントへ
/// 登録できる。
#[tauri::command]
pub async fn agent_hook_install(
    shell: ShellConfig,
    project_root: String,
    distros: Vec<String>,
    config_dir: String,
    install_key: String,
) -> Result<HookStatus, String> {
    blocking(move || {
        edit_settings(
            &shell_from_install_key(&install_key),
            &config_dir,
            ensure_hook,
        )?;
        Ok(status_for(&shell, &project_root, &distros))
    })
    .await
}

/// 未登録の候補すべてへまとめて登録する。起動時の提案（1 回きり）が使う。
///
/// **1 回の IPC にまとめる。** フロントから候補の数だけ `agent_hook_install` を呼ぶと、
/// そのたびに `status_for`（`resolve` ＋ 候補ぶんの `settings.json` 読み）が走る。
///
/// **1 つでも書ければ成功にする。** 片方の設定ディレクトリが読めない（WSL が止まって
/// いる等）ときに全部を巻き戻すより、書けたぶんを残すほうが利用者の意図に近い。
/// 何も書けなかったときだけ、最初の理由を返す。
#[tauri::command]
pub async fn agent_hook_install_missing(
    shell: ShellConfig,
    project_root: String,
    distros: Vec<String>,
) -> Result<HookStatus, String> {
    blocking(move || {
        let missing: Vec<(String, String)> = status_for(&shell, &project_root, &distros)
            .targets
            .into_iter()
            .filter(|t| !t.registered)
            .map(|t| (t.config_dir, t.install_key))
            .collect();
        let mut wrote = false;
        let mut first_error: Option<String> = None;
        for (config_dir, install_key) in missing {
            match edit_settings(
                &shell_from_install_key(&install_key),
                &config_dir,
                ensure_hook,
            ) {
                Ok(()) => wrote = true,
                Err(e) => {
                    first_error.get_or_insert(e);
                }
            }
        }
        match first_error {
            Some(e) if !wrote => Err(e),
            _ => Ok(status_for(&shell, &project_root, &distros)),
        }
    })
    .await
}

/// 足した hook を取り除く。**消えるのは Pike が足した行のどれも**（`remove_hook` の
/// 緩い一致。開発ビルドが書いた絶対パスの行も含む）で、利用者が置いた別の hook は残る。
///
/// **受け取った申告も一緒に捨てる。** hook を外したのに申告だけ残ると、そのプロジェクトは
/// 以後も申告された設定ディレクトリに縛られ、`.envrc` とシェルの環境変数が効かない。
#[tauri::command]
pub async fn agent_hook_uninstall(
    shell: ShellConfig,
    project_root: String,
    distros: Vec<String>,
    config_dir: String,
    install_key: String,
) -> Result<HookStatus, String> {
    blocking(move || {
        edit_settings(
            &shell_from_install_key(&install_key),
            &config_dir,
            |s, _| remove_hook(s),
        )?;
        forget_declarations(&shell, &project_root);
        Ok(status_for(&shell, &project_root, &distros))
    })
    .await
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
        let dir = |text: &str| usage_config_dir(&serde_json::from_str(text).unwrap());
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

    /// 既存のキーを残したまま `hooks.SessionStart` に足す。2 回目は書かない。
    #[test]
    fn adds_the_hook_without_touching_the_rest() {
        let mut settings = serde_json::json!({ "theme": "dark" });
        assert!(ensure_hook(&mut settings, "pike.exe agent-hook"));
        assert_eq!(settings["theme"], "dark");
        assert!(has_hook(&settings));
        assert_eq!(
            settings["hooks"]["SessionStart"].as_array().unwrap().len(),
            1
        );
        assert_eq!(
            settings["hooks"]["SessionStart"][0]["hooks"][0]["command"],
            "pike.exe agent-hook"
        );

        assert!(!ensure_hook(&mut settings, "pike.exe agent-hook"));
        assert_eq!(
            settings["hooks"]["SessionStart"].as_array().unwrap().len(),
            1
        );
    }

    /// 他の hook が既に登録されているファイルでも、その隣に足す。
    #[test]
    fn keeps_existing_hooks() {
        let mut settings = serde_json::json!({
            "hooks": {
                "SessionStart": [{ "hooks": [{ "type": "command", "command": "echo hi" }] }],
                "PreToolUse": [{ "matcher": "Bash", "hooks": [] }]
            }
        });
        assert!(ensure_hook(&mut settings, "pike.exe agent-hook"));
        let groups = settings["hooks"]["SessionStart"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["hooks"][0]["command"], "echo hi");
        assert!(settings["hooks"]["PreToolUse"].is_array());
    }

    /// 通知の hook（#265）は matcher と契機を持ち、申告の行と混ざらない。
    #[cfg(windows)]
    #[test]
    fn registers_the_notice_hooks_with_a_matcher_and_an_event_flag() {
        let mut settings = serde_json::json!({});
        assert!(ensure_hook(&mut settings, "pike.exe agent-hook"));

        let notification = &settings["hooks"]["Notification"][0];
        assert!(
            notification["matcher"]
                .as_str()
                .unwrap()
                .contains("permission_prompt")
        );
        assert_eq!(
            notification["hooks"][0]["command"],
            "pike.exe agent-hook --event=waiting"
        );
        // 待たせているだけのぶんは別の行（#338）。
        let idle = &settings["hooks"]["Notification"][1];
        assert_eq!(idle["matcher"], "idle_prompt");
        assert_eq!(
            idle["hooks"][0]["command"],
            "pike.exe agent-hook --event=idle"
        );
        assert_eq!(
            settings["hooks"]["Stop"][0]["hooks"][0]["command"],
            "pike.exe agent-hook --event=done"
        );
        // `Stop` は matcher を持たない（Claude Code 側の仕様）。
        assert!(settings["hooks"]["Stop"][0].get("matcher").is_none());
        // 申告の行は契機を持たないまま。
        assert_eq!(
            settings["hooks"]["SessionStart"][0]["hooks"][0]["command"],
            "pike.exe agent-hook"
        );
    }

    /// #265 の版が書いた「1 本にまとまった `Notification`」は作り直す（#338）。
    ///
    /// 残したままだと、`idle_prompt` が古い行の `--event=waiting` と新しい行の
    /// `--event=idle` の両方で発火し、2 回鳴るうえ片方が新しい設定を素通りする。
    #[cfg(windows)]
    #[test]
    fn replaces_the_old_combined_notification_matcher() {
        let mut settings = serde_json::json!({
            "hooks": {
                "Notification": [{
                    "matcher": "permission_prompt|idle_prompt|agent_needs_input|elicitation_dialog",
                    "hooks": [{ "type": "command", "command": "pike.exe agent-hook --event=waiting" }],
                }],
            },
        });
        assert!(ensure_hook(&mut settings, "pike.exe agent-hook"));

        let groups = settings["hooks"]["Notification"].as_array().unwrap();
        assert_eq!(groups.len(), 2, "古い行が残っている: {groups:?}");
        assert_eq!(
            groups[0]["matcher"],
            "permission_prompt|agent_needs_input|elicitation_dialog"
        );
        assert_eq!(groups[1]["matcher"], "idle_prompt");
    }

    /// 利用者が置いた `Notification` の hook は、matcher が表と違っても消さない（#338）。
    #[cfg(windows)]
    #[test]
    fn keeps_hooks_that_are_not_pikes() {
        let mut settings = serde_json::json!({
            "hooks": {
                "Notification": [{ "matcher": "idle_prompt", "hooks": [
                    { "type": "command", "command": "notify-send hi" },
                ]}],
            },
        });
        ensure_hook(&mut settings, "pike.exe agent-hook");

        let groups = settings["hooks"]["Notification"].as_array().unwrap();
        assert!(
            groups
                .iter()
                .any(|g| g["hooks"][0]["command"] == "notify-send hi")
        );
    }

    /// #299 の版が書いた `SessionStart` だけの設定は「登録済み」ではない（#265）。
    /// 登録ボタン 1 回で足りない 2 つだけが足され、既にある行は動かない。
    #[cfg(windows)]
    #[test]
    fn treats_a_session_start_only_file_as_incomplete() {
        let mut settings = serde_json::json!({
            "hooks": {
                "SessionStart": [{ "hooks": [{ "type": "command", "command": "pike.exe agent-hook" }] }]
            }
        });
        assert!(!has_hook(&settings));

        assert!(ensure_hook(
            &mut settings,
            "pike.exe agent-hook --install-key=windows"
        ));
        assert!(has_hook(&settings));
        // 足りない 2 つだけ。元の行はそのまま（`--install-key` を持たないまま）。
        let groups = settings["hooks"]["SessionStart"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["hooks"][0]["command"], "pike.exe agent-hook");
        assert!(settings["hooks"]["Notification"].is_array());
        assert!(settings["hooks"]["Stop"].is_array());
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

        // classic の `SessionStart` から来た開始だけが印を持つ（#527）。
        let classic = |rest: &[&str]| parse_state(&args(rest)).unwrap().classic;
        assert!(classic(&[
            "--state=session",
            "--classic",
            "--pty=abc",
            "--agent=claude"
        ]));
        assert!(!classic(&[
            "--state=session",
            "--pty=abc",
            "--agent=claude"
        ]));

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
            parse_notice(&args(&["--event=done", "--pty=abc"]))
                .unwrap()
                .event,
            NoticeKind::Done
        );
        // 名乗りが無いのは、この機能より前に登録された行（Claude のものしかない）。
        assert_eq!(
            parse_notice(&args(&["--event=done", "--pty=abc"]))
                .unwrap()
                .agent,
            AgentId::Claude
        );
        // 知らない契機・欠けた pty id・申告の行（契機なし）・表に無いエージェントは
        // 届け先にならない。
        assert!(parse_notice(&args(&["--event=nope", "--pty=abc"])).is_none());
        assert!(parse_notice(&args(&["--event=waiting"])).is_none());
        assert!(parse_notice(&args(&["--install-key=windows"])).is_none());
        assert!(parse_notice(&args(&["--event=waiting", "--pty=abc", "--agent=nope"])).is_none());
    }

    /// **どのビルドが書いた行でも 1 本で足りる**（申告の置き場を共有するため）。
    /// 別のパスで登録済みなら足さず、消すときは綴りが違っても手が届く。
    #[test]
    fn recognizes_a_hook_written_by_another_build() {
        let dev =
            "C:/Users/kan/pike/src-tauri/target/debug/pike.exe agent-hook --install-key=windows";
        let mut settings = serde_json::json!({});
        assert!(ensure_hook(&mut settings, dev));

        // インストール版から見ても「登録済み」で、二重に足さない。
        assert!(has_hook(&settings));
        assert!(!ensure_hook(
            &mut settings,
            "pike.exe agent-hook --install-key=windows"
        ));
        assert_eq!(
            settings["hooks"]["SessionStart"].as_array().unwrap().len(),
            1
        );

        // 綴りの違う行にも手が届く（パス表記を直した版から古い行を消せる）。
        assert!(remove_hook(&mut settings));
        assert!(!has_hook(&settings));
    }

    /// 足す前の形に戻す（`"SessionStart": []` のような抜け殻を残さない）。
    #[test]
    fn removing_the_last_hook_restores_the_file() {
        let mut settings = serde_json::json!({ "theme": "dark" });
        assert!(ensure_hook(&mut settings, "pike.exe agent-hook"));
        assert!(remove_hook(&mut settings));
        assert_eq!(settings, serde_json::json!({ "theme": "dark" }));

        // 入っていない行を消しても、ファイルには触らない。
        assert!(!remove_hook(&mut settings));
    }

    /// 元から空だったグループは、こちらが空にしたものではないので残す。
    #[test]
    fn removal_keeps_a_group_that_was_already_empty() {
        let mut settings = serde_json::json!({
            "hooks": { "SessionStart": [{ "matcher": "startup", "hooks": [] }] }
        });
        assert!(ensure_hook(&mut settings, "pike.exe agent-hook"));
        assert!(remove_hook(&mut settings));
        let groups = settings["hooks"]["SessionStart"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["matcher"], "startup");
    }

    /// `preserve_order` を入れた目的（触っていないキーの順を保つ）を、削除の側でも守る。
    /// 素の `Map::remove` はこの feature の下では `swap_remove` なので、末尾のキーが
    /// 削除位置へ動いてしまう。
    #[test]
    fn removal_keeps_the_key_order() {
        let mut settings: serde_json::Value =
            serde_json::from_str(r#"{"theme":"dark","model":"opus","env":{}}"#).unwrap();
        assert!(ensure_hook(&mut settings, "pike.exe agent-hook"));
        assert!(remove_hook(&mut settings));
        assert_eq!(
            serde_json::to_string(&settings).unwrap(),
            r#"{"theme":"dark","model":"opus","env":{}}"#
        );
    }

    /// 隣に並ぶ利用者の hook は消さない。
    #[test]
    fn removal_keeps_other_hooks() {
        let mut settings = serde_json::json!({
            "hooks": {
                "SessionStart": [{ "hooks": [{ "type": "command", "command": "echo hi" }] }]
            }
        });
        assert!(ensure_hook(&mut settings, "pike.exe agent-hook"));
        assert!(remove_hook(&mut settings));
        let groups = settings["hooks"]["SessionStart"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["hooks"][0]["command"], "echo hi");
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
    fn puts_settings_json_under_the_config_dir_in_the_shells_own_spelling() {
        let wsl = ShellConfig::Wsl {
            distro: "Ubuntu".to_owned(),
        };
        assert_eq!(
            settings_path("/home/kan/.claude-ai", &wsl),
            "/home/kan/.claude-ai/settings.json"
        );
        assert_eq!(
            settings_path("/home/kan/.claude/", &wsl),
            "/home/kan/.claude/settings.json"
        );
        assert_eq!(
            settings_path(r"C:\Users\kanfu\.claude", &ShellConfig::Powershell),
            r"C:\Users\kanfu\.claude\settings.json"
        );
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
