//! `CLAUDE_CONFIG_DIR` の解決と、そこにログインしているアカウントの読み出し（#225）。
//!
//! Claude Code はこの環境変数で `~/.claude` の位置ごと差し替える。空ディレクトリを
//! 指して起動して確かめたところ、`projects/` も `sessions/` も `.claude.json` も
//! そこへ移る。つまり usage 集計・セッション一覧・レート取得・エージェントチャットの
//! 起動は、全部この解決結果を通す必要がある。
//!
//! 検出の順は `.envrc` → シェルの環境変数 → 既定（`$HOME/.claude`）。**`.envrc` を
//! 先に見る**のは、direnv を使っている端末では cd した時点でこちらが rc の export を
//! 上書きするため。実際に走る `claude` が見る値に合わせる。
//!
//! **`.envrc` は評価しない**（bash なので任意のコードが書ける）。`export
//! CLAUDE_CONFIG_DIR=...` の 1 行を取り出し、`~` と `$HOME` だけ Rust 側で展開する。
//!
//! Codex にも `CODEX_HOME` という同種の変数がある。今は `codex_usage` 側に要望が無い
//! ので claude 専用で書いてあるが、必要になったら claude 固有なのは変数名・ディレクトリ名・
//! `.claude.json` のアカウント読みの 3 つだけなので、そこを引数にすれば共用できる。

use crate::cache::ProbeRegistry;
use crate::types::{
    ShellConfig, cwd_matches_root, install_key, wsl_home_cached, wsl_home_subdir_cached,
    wsl_native_to_unc,
};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime};

/// 解決の再実行間隔。WSL では環境変数のプローブに `wsl.exe` の起動を伴うので、
/// 30 秒ごとの usage ポーリングに毎回付き合わせない。`.envrc` を書き換えてから
/// 反映までの上限であり、アカウント表示が切り替わるまでの上限でもある。
const RESOLVE_TTL: Duration = Duration::from_secs(300);

/// 解決した設定ディレクトリ。
#[derive(Debug, Clone)]
pub struct ClaudeConfig {
    /// シェルから見たパス。既定（`$HOME/.claude`）なら `None`。`claude` を起動する側
    /// （`rate.rs`・エージェントチャット）が export する値で、Windows から読むための
    /// ものではない。
    pub native_override: Option<String>,
    /// 検出した（申告・`.envrc`・シェルの環境変数）設定ディレクトリの、シェルから見た形。
    /// **上書きにしなかった既定の `~/.claude` の申告でも入る**。何も検出していなければ `None`。
    /// mod の報告（`agent_hook::reported_usage`）を引く鍵で、`native_override` と分けて持つ
    /// （#710）。報告は既定の dir で動くセッションからも `~/.claude` の名前で届くので、
    /// `native_override` で引くと既定の dir のプロジェクトでは報告を拾えない。
    pub config_dir: Option<String>,
    /// Pike（Windows プロセス）が読めるパス。WSL なら `\\wsl.localhost\…` の UNC。
    pub read_path: Option<PathBuf>,
    /// `read_path` の `.claude.json` にログインしているアカウント。
    ///
    /// ここで一緒に読むのは、`.claude.json` が Claude Code のカウンタ置き場でもあって
    /// 数十 KB あり、しかも稼働中は数十秒ごとに mtime が変わるため。ポーリングのたびに
    /// 読み直すと UNC 越しに毎回全文を舐めることになる。中身（メールアドレス）が変わる
    /// のはログインし直したときだけなので、この TTL に相乗りさせる。
    pub account: Option<ClaudeAccount>,
    /// `.claude.json` を**読めたうえで** `oauthAccount` が無かったか（#381）。
    ///
    /// `/logout` はこのキーを消すので、これが「ログインが切れている」の確かな印になる。
    /// **`account` が `None` であることを印にしてはいけない**: ファイルを読めなかった
    /// ときも `None` になるので、読めない構成で「要ログイン」を出し続けることになる。
    pub logged_out: bool,
}

/// `.claude.json` の `oauthAccount` から、どのアカウントかが分かる分だけ取り出す。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeAccount {
    pub email: Option<String>,
    pub display_name: Option<String>,
    pub organization: Option<String>,
    /// 表示用のプラン名。どのフィールドから来るかは `plan_label` を参照。
    pub plan: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ClaudeJson {
    #[serde(rename = "oauthAccount")]
    oauth_account: Option<OauthAccount>,
}

/// `.claude.json` の `oauthAccount`。綴りがフィールド名と違うので、素直に読める
/// `ClaudeAccount` とは分けてある。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OauthAccount {
    email_address: Option<String>,
    display_name: Option<String>,
    organization_name: Option<String>,
    seat_tier: Option<String>,
    organization_rate_limit_tier: Option<String>,
    organization_type: Option<String>,
    /// Claude が付けたプランの表示名（`Ultra` など）。Claude Code がプロフィール API の
    /// `organization.plan_display_name` から書き写す。古い Claude Code と、サーバーが
    /// まだ返さないアカウントでは無い。
    plan_display_name: Option<String>,
}

impl From<OauthAccount> for ClaudeAccount {
    fn from(a: OauthAccount) -> Self {
        let plan = plan_label(&a);
        Self {
            email: a.email_address,
            display_name: a.display_name,
            organization: a.organization_name,
            plan,
        }
    }
}

/// 表示するプラン名（#683）。
///
/// **表示名（`planDisplayName`）があればそれを使う**。Claude Code 自身の `/status` も
/// これを出す。無ければ内部の識別子から組み立てる。
///
/// **`seatTier` は個人のサブスクリプションでは `null`**（実機で確認）。Team /
/// Enterprise の席にしか入らないので、無ければ枠の等級（`organizationRateLimitTier`、
/// 例 `default_claude_max_20x`）、それも無ければ種別（`organizationType`、
/// 例 `claude_max`）に落とす。`default_` の接頭辞は情報を持たないので外す。
///
/// **識別子は改名に追従しない**（2026-10-30 に Max 20x が Ultra、Max 5x が Max に
/// なったあとも `claude_max_20x` / `claude_max_5x` のまま。2.1.335 の実機で確認）。
/// そこで `KNOWN_PLANS` に載せた値だけを今の名前に読み替え、載っていない値は
/// 加工せずに出す。将来増える等級を推測で読み替えて誤った名前を出すより、
/// Claude が付けた識別子をそのまま見せるほうが安全。
///
/// **読み替えは 3 つのフィールドを優先順に全部見てから決める。** 先頭の値だけを
/// 表に当てると、上のフィールドの知らない値（Pro の等級など）が、下のフィールドの
/// 読み替えられる値（`claude_pro`）を隠す。どれも表に無ければ、先頭の値をそのまま出す。
/// 空の値は無いものとして飛ばす（空で止まると、下のフィールドがあってもプランが消える）。
fn plan_label(a: &OauthAccount) -> Option<String> {
    if let Some(name) = a.plan_display_name.as_deref().map(str::trim)
        && !name.is_empty()
    {
        return Some(name.to_owned());
    }
    let ids: Vec<&str> = [
        &a.seat_tier,
        &a.organization_rate_limit_tier,
        &a.organization_type,
    ]
    .into_iter()
    .filter_map(|field| {
        let raw = field.as_deref()?.trim();
        let id = raw.strip_prefix("default_").unwrap_or(raw);
        (!id.is_empty()).then_some(id)
    })
    .collect();
    let known = ids.iter().find_map(|id| {
        KNOWN_PLANS
            .iter()
            .find_map(|&(known_id, name)| (known_id == *id).then_some(name))
    });
    known.or(ids.first().copied()).map(str::to_owned)
}

/// 内部の識別子（`default_` を外したもの）と、今の表示名の対応。
///
/// **1 つの名前に決まる値だけを載せる。** `organizationType` の `claude_max` は Max と
/// Ultra の両方に付くので載せない（載せると Ultra の人に「Max」と出る）。Team /
/// Enterprise の `seatTier` は実際の値を確かめていないので載せない。
const KNOWN_PLANS: &[(&str, &str)] = &[
    ("claude_max_20x", "Ultra"),
    ("claude_max_5x", "Max"),
    ("claude_pro", "Pro"),
];

/// シェルが持っている `CLAUDE_CONFIG_DIR`。
///
/// WSL は **対話ログインシェル（`-lic`）で** 引く。Ubuntu の `.bashrc` は先頭で
/// 非対話なら `return` するので、`bash -lc` だと `.bashrc` の export を取りこぼす。
/// Pike のターミナルは対話シェルなので、そちらに合わせないと「端末の claude と
/// Pike の集計で別のアカウントを見る」ことになる。
///
/// **問い方もキャッシュも `shell_probe.rs` の担当**（#275 の宿題 3）。あちらは同じ
/// `-lic` の中でエージェントの `bin` も探すので、**同じ distro に対話ログインシェルが
/// 2 本上がらない**。値は rc ファイル由来なのでプロジェクトではなく**インストール単位**で、
/// ウィンドウを何枚開いていても distro につき 1 回で足りる。
fn shell_env_value(shell: &ShellConfig) -> Option<String> {
    let ShellConfig::Wsl { .. } = shell else {
        // Windows シェルは Pike のプロセス環境をそのまま見る（cmd / Git Bash は起動時に
        // 継承するので同じ値）。PowerShell のプロファイルの中だけで設定した場合は拾えない。
        // macOS のローカルシェルもここへ落ちる（`.claude/rules/platform.md`）。
        return std::env::var("CLAUDE_CONFIG_DIR")
            .ok()
            .filter(|v| !v.is_empty());
    };
    crate::shell_probe::config_dir_env(shell)
}

/// `.envrc` から `export CLAUDE_CONFIG_DIR=<値>` の右辺を取り出す。行末コメントは扱わない
/// （クォートの中の `#` と区別できないため。誤解釈するくらいなら拾わない）。
fn envrc_value(text: &str) -> Option<&str> {
    text.lines()
        .filter_map(|line| {
            let rest = line.trim_start().strip_prefix("export ")?;
            let rhs = rest.trim_start().strip_prefix("CLAUDE_CONFIG_DIR=")?;
            Some(rhs.trim())
        })
        .find(|rhs| !rhs.is_empty())
}

/// クォートを外し、`~` と `$HOME` だけ展開する。他の展開が残る値は `None`。
fn expand_value(raw: &str, home: Option<&str>) -> Option<String> {
    let trimmed = raw.trim();
    let unquoted = ['"', '\'']
        .iter()
        .find_map(|q| trimmed.strip_prefix(*q).and_then(|s| s.strip_suffix(*q)))
        .unwrap_or(trimmed);
    // 引用符が残っている＝開いたまま閉じていない（行末コメントや連結）。切り出しを
    // 誤っているので拾わない。
    if unquoted.is_empty() || unquoted.contains(['"', '\'', '`']) {
        return None;
    }
    let expanded = match home {
        Some(home) => {
            let home = home.trim_end_matches('/');
            let s = unquoted.replace("${HOME}", home).replace("$HOME", home);
            match s.strip_prefix('~') {
                Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{home}{rest}"),
                _ => s,
            }
        }
        // HOME が分からないなら `~`/`$HOME` は解けない。
        None if unquoted.starts_with('~') => return None,
        None => unquoted.to_owned(),
    };
    // コマンド置換も、`$HOME` 以外の変数も、ここに引っかかる。
    if expanded.contains('$') {
        return None;
    }
    Some(expanded)
}

/// そのシェルのホームを、**シェルから見た形と Pike から読める形の対**で返す。
///
/// WSL は distro の中にホームがあり、Pike（Windows プロセス）が読むには UNC が要る、
/// という食い違いを吸収する 1 箇所。候補の列挙（`candidate_dirs`）と `agent_live.rs` も
/// 同じ対を使う（別々に書くと、distro のホーム解決や UNC 化の規則を変えたとき片方だけが直る）。
pub(crate) fn shell_home(shell: &ShellConfig) -> Option<(String, PathBuf)> {
    match shell {
        ShellConfig::Wsl { distro } => {
            let native = wsl_home_cached(shell, distro)?;
            let read = wsl_native_to_unc(distro, &native)?;
            Some((native, read))
        }
        // WSL 以外はホスト自身。`USERPROFILE` を直接読むと macOS で None になる。
        _ => {
            let native = crate::types::host_home()?;
            let read = PathBuf::from(&native);
            Some((native, read))
        }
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
/// セッションの一覧（`agent_live.rs`）が、申告の無いアカウントを集めるのに使う。
pub(crate) fn candidate_dirs(shell: &ShellConfig) -> Vec<(String, PathBuf)> {
    let Some((home_native, home_read)) = shell_home(shell) else {
        return Vec::new();
    };
    let sep = if shell.is_posix() { '/' } else { '\\' };
    let mut dirs: Vec<(String, PathBuf)> = std::fs::read_dir(&home_read)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_owned();
            let read = e.path();
            // **`DirEntry::file_type` で絞らない**（#320）。あれはリンクを辿らないので、
            // `~/.claude` ごと dotfiles への symlink にしている構成では「ディレクトリでは
            // ない」ことになり、候補が 1 つも出なくなる。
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

/// シェルから見た設定ディレクトリ（`native`）の、Pike から読めるパス。**実在するディレクトリの
/// ときだけ**返す（読めない値を採用しない、`resolve_uncached` の規則）。今動いているセッションの
/// 一覧（`agent_live.rs`）が申告を読むときも同じ規則を通す。
pub(crate) fn readable_dir(shell: &ShellConfig, native: &str) -> Option<PathBuf> {
    let read = match shell {
        ShellConfig::Wsl { distro } => wsl_native_to_unc(distro, native)?,
        _ => PathBuf::from(native),
    };
    read.is_dir().then_some(read)
}

/// `(HOME, .envrc の Windows から読めるパス)`。
fn home_and_envrc(shell: &ShellConfig, project_root: &str) -> (Option<String>, Option<PathBuf>) {
    let home = shell_home(shell).map(|(native, _)| native);
    let envrc = match shell {
        // `.envrc` はただのファイルなので UNC で直接読む。プロジェクトごとに違う
        // 唯一の入力がこれなので、ここを spawn 無しにできると解決全体が
        // インストール単位のキャッシュに乗る。
        ShellConfig::Wsl { distro } => wsl_native_to_unc(
            distro,
            &format!("{}/.envrc", project_root.trim_end_matches('/')),
        ),
        _ => Some(Path::new(project_root).join(".envrc")),
    };
    (home, envrc)
}

fn resolve_uncached(shell: &ShellConfig, project_root: &str) -> ClaudeConfig {
    let (home, envrc_path) = home_and_envrc(shell, project_root);
    // `.envrc` → シェルの環境変数。どちらも利用者が明示した値で、起動前の予測。
    let predict = || {
        envrc_path
            .as_deref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|text| envrc_value(&text).and_then(|v| expand_value(v, home.as_deref())))
            .or_else(|| shell_env_value(shell).and_then(|v| expand_value(&v, home.as_deref())))
    };
    // 申告（#299）が最優先。**これだけが「実際に走った claude が見ていた場所」**で、
    // 残りの 2 つは起動前の予測（起動ラッパーがシェル関数で被せる構成では、どちらも
    // 空になる）。展開は通さない: mod が渡してくるのは既に解決済みの絶対パス。
    let declared = crate::agent_hook::declared_config_dir(shell, project_root);
    let from_declaration = declared.is_some();
    let native = declared.or_else(predict);

    // 実在を確認できたときだけ採用する。読めない値を `native_override` に残すと、
    // `claude` を起動する側がそれを export して別の場所を作らせてしまう。
    let detected =
        native.and_then(|native| readable_dir(shell, &native).map(|read| (native, read)));
    // 既定の dir を明示しているか。申告からは分からない（`classify` の doc）ので、予測を
    // 見る。予測から来た値なら明示そのもの。シェルを起こしうるので、要るときだけ引く。
    let explicit_default = || {
        !from_declaration
            || predict().is_some_and(|p| {
                home.as_deref()
                    .is_some_and(|h| is_default_dir(shell, h, &p))
            })
    };
    let dirs = classify(
        shell,
        home.as_deref(),
        detected,
        explicit_default,
        || match shell {
            ShellConfig::Wsl { distro } => wsl_home_subdir_cached(shell, distro, ".claude"),
            _ => home.as_deref().map(|p| PathBuf::from(p).join(".claude")),
        },
    );
    let read = dirs
        .read_path
        .as_deref()
        .and_then(|dir| read_account(dir, dirs.native_override.is_some()));
    ClaudeConfig {
        // 読めて、かつアカウントが無いときだけ「ログアウト済み」と言える。
        logged_out: matches!(read, Some(None)),
        account: read.flatten(),
        native_override: dirs.native_override,
        config_dir: dirs.config_dir,
        read_path: dirs.read_path,
    }
}

/// 解決した設定ディレクトリの 3 つの形（`ClaudeConfig` の同名のフィールド）。
#[derive(Debug, PartialEq)]
struct Dirs {
    native_override: Option<String>,
    config_dir: Option<String>,
    read_path: Option<PathBuf>,
}

/// 検出した設定ディレクトリ（`detected`。シェルから見た形と読めるパスの対）を、上書きか
/// どうかで振り分ける。`default_read` は既定の dir の読めるパス（検出が無いときだけ呼ぶ）。
///
/// **申告された dir が既定の `<ホーム>/.claude` なら、上書きとして扱わない**（#710）。
/// 申告は transcript の場所から dir を取るので、既定の dir で動くセッションも
/// `~/.claude` を申告してくる。上書き扱いにすると、`.claude.json` を隣ではなく
/// `~/.claude/.claude.json` から読み（過去に `CLAUDE_CONFIG_DIR=$HOME/.claude` で起動した
/// 名残が別のアカウントのまま残っていることがある）、`claude` を起動する側もその値を
/// `CLAUDE_CONFIG_DIR` に渡して、そのファイルのログインで動く。
///
/// **`.envrc` かシェルの環境変数が `$HOME/.claude` を明示していれば上書きのまま**
/// （`explicit_default` が真を返す）。そのときの claude は実際に `~/.claude/.claude.json` を
/// 読むので、隣を読むと端末の claude と別のアカウントを出す。申告だけからはこの 2 つを
/// 区別できない。`explicit_default` は検出した dir が既定のときだけ呼ぶ。
///
/// `config_dir` は検出があったときだけ入れる。何も検出していないプロジェクトで既定の dir の
/// 報告を引くと、起動ラッパーが別の dir を被せている構成で別のアカウントの値を重ねうる
/// （その構成でも mod が動けば申告が届き、そこから引ける）。
fn classify(
    shell: &ShellConfig,
    home: Option<&str>,
    detected: Option<(String, PathBuf)>,
    explicit_default: impl FnOnce() -> bool,
    default_read: impl FnOnce() -> Option<PathBuf>,
) -> Dirs {
    match detected {
        Some((native, read)) => {
            let is_default = home.is_some_and(|h| is_default_dir(shell, h, &native));
            let overridden = !is_default || explicit_default();
            Dirs {
                native_override: overridden.then(|| native.clone()),
                config_dir: Some(native),
                read_path: Some(read),
            }
        }
        None => Dirs {
            native_override: None,
            config_dir: None,
            read_path: default_read(),
        },
    }
}

/// `native` が既定の `<ホーム>/.claude` か（どちらもシェルから見た形）。比べ方は
/// `cwd_matches_root`（Windows は大小と区切りを区別せず、WSL は区別する）。
pub(crate) fn is_default_dir(shell: &ShellConfig, home: &str, native: &str) -> bool {
    let default = format!("{}/.claude", home.trim_end_matches(['/', '\\']));
    cwd_matches_root(shell, native, &default)
}

/// キャッシュした解決 1 件。
struct CacheEntry {
    at: Instant,
    /// 読んだときの申告ファイルの更新時刻（#299）。
    declared_at: Option<SystemTime>,
    config: ClaudeConfig,
}

/// まだ使える解決結果。期限内で、かつ申告ファイルが動いていなければ返す。
fn usable(entry: &Option<CacheEntry>, declared_at: Option<SystemTime>) -> Option<ClaudeConfig> {
    let entry = entry.as_ref()?;
    (entry.at.elapsed() < RESOLVE_TTL && entry.declared_at == declared_at)
        .then(|| entry.config.clone())
}

/// 設定ディレクトリを解決する。`RESOLVE_TTL` のあいだキャッシュする。
///
/// **期限内でも、申告（#299）が更新されていれば解き直す。** 時間だけで失効させると、
/// mod が新しいアカウントを申告しても最大 5 分は古い結果を返すので、走行中の Pike へ
/// 「捨てろ」と伝える IPC が要ることになる。入力そのものの更新時刻を見れば、その経路も、
/// 経路を持てない非 Windows との非対称も要らない。代償はローカルの小さいファイルへの
/// stat 1 回で、この関数が miss で払うもの（WSL の対話ログインシェル、UNC 越しの
/// `.claude.json`）に比べれば無視できる。
///
/// **解決のあいだ答えのロックは握らない**（#315 で `cache::ProbeRegistry` に載せた）。
/// 1 本の `Mutex` を握ったままだったころは、**キーが違う解決まで待っていた**: この関数の
/// miss は WSL の対話ログインシェル（最長 10 秒）を伴うので、待つ側は無関係な
/// プロジェクトの usage・レート・セッション一覧だった。同じキーへの問い合わせを 1 本に
/// 畳む役目は `probing()` が引き継ぐ（usage と rate のポーリングは同じ tick で走るので、
/// そこを畳まないと期限切れのたびに 2 本が同時に解決を始める）。
pub fn resolve(shell: &ShellConfig, project_root: &str) -> ClaudeConfig {
    static CACHE: OnceLock<ProbeRegistry<(String, String), Option<CacheEntry>>> = OnceLock::new();
    let entry = CACHE
        .get_or_init(ProbeRegistry::new)
        .entry((install_key(shell), project_root.to_owned()));
    let declared_at = crate::agent_hook::declarations_mtime();

    let cached = usable(&entry.answer(), declared_at);
    if let Some(config) = cached {
        return config;
    }
    let _probing = entry.probing();
    // 待っているあいだに先客が解決していれば、それを使う。
    let cached = usable(&entry.answer(), declared_at);
    if let Some(config) = cached {
        return config;
    }
    let config = resolve_uncached(shell, project_root);
    *entry.answer() = Some(CacheEntry {
        at: Instant::now(),
        declared_at,
        config: config.clone(),
    });
    config
}

/// `.claude.json` からアカウントを読む。呼び出しは `resolve` 経由に限る
/// （`ClaudeConfig::account` の doc を参照）。
///
/// **場所が 2 通りある**。`CLAUDE_CONFIG_DIR` を設定していればその中（#225 で空の
/// ディレクトリを指して起動して確認）、既定では `~/.claude` の**中ではなく隣**の
/// `~/.claude.json`（Windows・WSL の実機で確認）。
///
/// **上書きの有無で場所を決め、フォールバックしない**。上書きしているのにその中に
/// まだ `.claude.json` が無いとき（ログイン前など）に親を見ると、`~/.claude.json` の
/// **既定アカウント**を上書き先のものとして表示してしまう。「今どのアカウントか」を
/// 出すための表示で嘘をつくのは、出さないより悪い。
/// **「読めなかった」を「アカウントが無い」と混ぜない**（#381）。外側の `None` は
/// 「分からない」で、`Some(None)` が「読めたが `oauthAccount` が無い」＝**ログアウト
/// 済み**。混ぜると、WSL の設定ディレクトリを symlink で配っている構成（`.claude.json`
/// を UNC 越しに読めない、`agent.md` の既知の制約）で「要ログイン」を出してしまう。
fn read_account(dir: &Path, overridden: bool) -> Option<Option<ClaudeAccount>> {
    let base = if overridden {
        dir.to_path_buf()
    } else {
        dir.parent()?.to_path_buf()
    };
    let text = std::fs::read_to_string(base.join(".claude.json")).ok()?;
    let parsed = serde_json::from_str::<ClaudeJson>(&text).ok()?;
    Some(parsed.oauth_account.map(Into::into))
}

/// その設定ディレクトリにログインしているアカウントのメールアドレス（#633）。`resolve` を
/// 通らないアカウント（今のプロジェクト以外のもの）の見出しに使う。**キャッシュは呼び出し側**
/// （`agent_live.rs` のアカウントの一覧が TTL で持つ）。場所の決め方は [`read_account`] と同じ。
pub(crate) fn account_email(dir: &Path, overridden: bool) -> Option<String> {
    read_account(dir, overridden).flatten()?.email
}

#[cfg(test)]
mod tests {
    use super::{
        ClaudeAccount, ClaudeJson, Dirs, classify, envrc_value, expand_value, is_default_dir,
        read_account,
    };
    use crate::types::ShellConfig;
    use std::path::PathBuf;

    #[test]
    fn the_default_dir_is_the_one_next_to_home() {
        let wsl = ShellConfig::Wsl {
            distro: "Ubuntu".to_owned(),
        };
        assert!(is_default_dir(&wsl, "/home/kan", "/home/kan/.claude"));
        assert!(is_default_dir(&wsl, "/home/kan/", "/home/kan/.claude/"));
        assert!(!is_default_dir(&wsl, "/home/kan", "/home/kan/.claude-ai"));
        let win = ShellConfig::Powershell;
        assert!(is_default_dir(
            &win,
            r"C:\Users\kan",
            r"c:\users\kan\.claude"
        ));
        assert!(!is_default_dir(
            &win,
            r"C:\Users\kan",
            r"C:\Users\kan\.claude-ai"
        ));
    }

    /// 既定の dir が申告されても上書きにしない。報告を引く鍵には申告の値を残す（#710）。
    #[test]
    fn a_declared_default_dir_is_not_an_override() {
        let wsl = ShellConfig::Wsl {
            distro: "Ubuntu".to_owned(),
        };
        let read = PathBuf::from(r"\\wsl.localhost\Ubuntu\home\kan\.claude");
        let dirs = classify(
            &wsl,
            Some("/home/kan"),
            Some(("/home/kan/.claude".to_owned(), read.clone())),
            || false,
            || unreachable!("検出があれば既定の読み先は引かない"),
        );
        assert_eq!(
            dirs,
            Dirs {
                native_override: None,
                config_dir: Some("/home/kan/.claude".to_owned()),
                read_path: Some(read),
            }
        );
        let other = classify(
            &wsl,
            Some("/home/kan"),
            Some(("/home/kan/.claude-ai".to_owned(), PathBuf::from("x"))),
            || unreachable!("既定の dir でなければ明示かどうかは問わない"),
            || None,
        );
        assert_eq!(
            other.native_override.as_deref(),
            Some("/home/kan/.claude-ai")
        );
    }

    /// `.envrc` などで `$HOME/.claude` を明示していれば、既定の dir でも上書きのまま。
    #[test]
    fn an_explicit_default_dir_stays_an_override() {
        let dirs = classify(
            &ShellConfig::Wsl {
                distro: "Ubuntu".to_owned(),
            },
            Some("/home/kan"),
            Some(("/home/kan/.claude".to_owned(), PathBuf::from("x"))),
            || true,
            || None,
        );
        assert_eq!(dirs.native_override.as_deref(), Some("/home/kan/.claude"));
    }

    /// 検出が無ければ既定の dir。報告を引く鍵は持たない。
    #[test]
    fn without_a_detection_the_default_dir_is_used() {
        let dirs = classify(
            &ShellConfig::Wsl {
                distro: "Ubuntu".to_owned(),
            },
            Some("/home/kan/"),
            None,
            || unreachable!("検出が無ければ明示かどうかは問わない"),
            || Some(PathBuf::from("read")),
        );
        assert_eq!(
            dirs,
            Dirs {
                native_override: None,
                config_dir: None,
                read_path: Some(PathBuf::from("read")),
            }
        );
    }

    /// 既定の dir が申告され、`~/.claude/.claude.json` に別のアカウントの古いファイルが
    /// 残っていても、隣の `~/.claude.json` を読む（#710 の症状そのもの）。
    #[test]
    fn a_stale_claude_json_inside_the_default_dir_is_not_read() {
        let home = std::env::temp_dir().join(format!("pike-config-{}", uuid::Uuid::new_v4()));
        let dir = home.join(".claude");
        std::fs::create_dir_all(&dir).unwrap();
        let write = |path: PathBuf, email: &str| {
            let json = serde_json::json!({ "oauthAccount": { "emailAddress": email } });
            std::fs::write(path, json.to_string()).unwrap();
        };
        write(home.join(".claude.json"), "now@example.com");
        write(dir.join(".claude.json"), "stale@example.com");

        let shell = ShellConfig::Powershell;
        let home_native = home.to_string_lossy().into_owned();
        let native = dir.to_string_lossy().into_owned();
        let dirs = classify(
            &shell,
            Some(&home_native),
            Some((native, dir.clone())),
            || false,
            || None,
        );
        let read_path = dirs.read_path.unwrap();
        let email = read_account(&read_path, dirs.native_override.is_some())
            .flatten()
            .and_then(|a| a.email);
        std::fs::remove_dir_all(&home).ok();
        assert_eq!(email.as_deref(), Some("now@example.com"));
    }

    /// `.claude.json` の `oauthAccount` の実際のキー名（実ファイルから抜粋）。
    /// フィールド名と綴りが違うものがあるので、対応が崩れたら気付けるようにする。
    #[test]
    fn reads_the_account_out_of_claude_json() {
        let json = serde_json::json!({
            "numStartups": 42,
            "oauthAccount": {
                "accountUuid": "u-1",
                "emailAddress": "kan@example.com",
                "displayName": "Kan",
                "organizationName": "Example Inc",
                "seatTier": "max_20x",
            },
        })
        .to_string();
        let account: ClaudeAccount = serde_json::from_str::<ClaudeJson>(&json)
            .unwrap()
            .oauth_account
            .unwrap()
            .into();
        assert_eq!(account.email.as_deref(), Some("kan@example.com"));
        assert_eq!(account.display_name.as_deref(), Some("Kan"));
        assert_eq!(account.organization.as_deref(), Some("Example Inc"));
        assert_eq!(account.plan.as_deref(), Some("max_20x"));
    }

    /// 個人のサブスクリプションでは `seatTier` が null。枠の等級に落とし、
    /// 情報を持たない `default_` の接頭辞だけ外す（実アカウントの値で確認）。
    #[test]
    fn plan_falls_back_when_seat_tier_is_null() {
        let json = serde_json::json!({
            "oauthAccount": {
                "emailAddress": "kan@example.com",
                "seatTier": null,
                "organizationRateLimitTier": "default_claude_max_20x",
                "organizationType": "claude_max",
            },
        })
        .to_string();
        let account: ClaudeAccount = serde_json::from_str::<ClaudeJson>(&json)
            .unwrap()
            .oauth_account
            .unwrap()
            .into();
        assert_eq!(account.plan.as_deref(), Some("Ultra"));
    }

    fn plan_of(oauth_account: serde_json::Value) -> Option<String> {
        let json = serde_json::json!({ "oauthAccount": oauth_account }).to_string();
        let account: ClaudeAccount = serde_json::from_str::<ClaudeJson>(&json)
            .unwrap()
            .oauth_account
            .unwrap()
            .into();
        account.plan
    }

    /// 等級も無ければ種別まで落ちる。
    #[test]
    fn plan_falls_back_to_organization_type() {
        let plan = plan_of(serde_json::json!({ "organizationType": "claude_pro" }));
        assert_eq!(plan.as_deref(), Some("Pro"));
    }

    /// 改名前の識別子は今の名前に読み替える（#683）。識別子は改名後も旧名のまま。
    #[test]
    fn plan_renames_the_known_tiers() {
        let plan = plan_of(serde_json::json!({
            "organizationType": "claude_max",
            "organizationRateLimitTier": "default_claude_max_5x",
        }));
        assert_eq!(plan.as_deref(), Some("Max"));
    }

    /// 対応表に無い値と、Max と Ultra の区別が付かない種別は加工しない。
    #[test]
    fn plan_keeps_unknown_values_as_they_are() {
        let unknown = plan_of(serde_json::json!({
            "organizationRateLimitTier": "default_claude_max_50x",
        }));
        assert_eq!(unknown.as_deref(), Some("claude_max_50x"));
        let ambiguous = plan_of(serde_json::json!({ "organizationType": "claude_max" }));
        assert_eq!(ambiguous.as_deref(), Some("claude_max"));
    }

    /// 上のフィールドの知らない値が、下のフィールドの読み替えられる値を隠さない。
    #[test]
    fn plan_looks_past_an_unknown_tier() {
        let plan = plan_of(serde_json::json!({
            "organizationRateLimitTier": "default_claude_ai",
            "organizationType": "claude_pro",
        }));
        assert_eq!(plan.as_deref(), Some("Pro"));
    }

    /// 空の値は無いものとして、下のフィールドへ進む。
    #[test]
    fn plan_skips_empty_values() {
        let plan = plan_of(serde_json::json!({
            "seatTier": "",
            "organizationRateLimitTier": "default_",
            "organizationType": "claude_team",
        }));
        assert_eq!(plan.as_deref(), Some("claude_team"));
    }

    /// Claude が付けた表示名があれば、識別子より先に使う。空白だけの値は無いものとみなす。
    #[test]
    fn plan_prefers_the_display_name() {
        let named = plan_of(serde_json::json!({
            "organizationRateLimitTier": "default_claude_max_20x",
            "planDisplayName": "Ultra",
        }));
        assert_eq!(named.as_deref(), Some("Ultra"));
        let blank = plan_of(serde_json::json!({
            "organizationRateLimitTier": "default_claude_max_5x",
            "planDisplayName": "  ",
        }));
        assert_eq!(blank.as_deref(), Some("Max"));
    }

    /// ログイン前は `oauthAccount` ごと無い。
    #[test]
    fn missing_account_is_none() {
        let parsed = serde_json::from_str::<ClaudeJson>("{\"numStartups\":1}").unwrap();
        assert!(parsed.oauth_account.is_none());
    }

    // マーカー行の拾い方（バナー混じり・空の値）は `types.rs` の `marker_values` の
    // テストが持つ。この 2 つはそこを薄く包んだ関数を試すだけだったので、
    // `shell_probe.rs` へ問い方ごと移したときに落とした。

    #[test]
    fn extracts_and_expands_envrc_value() {
        let text = "use flake\n  export CLAUDE_CONFIG_DIR=\"$HOME/.claude-work\"\n";
        let raw = envrc_value(text).unwrap();
        assert_eq!(
            expand_value(raw, Some("/home/kan")).as_deref(),
            Some("/home/kan/.claude-work")
        );
    }

    #[test]
    fn ignores_unrelated_exports() {
        assert_eq!(envrc_value("export PATH=/x\nexport FOO=1\n"), None);
    }

    #[test]
    fn expands_tilde_and_strips_quotes() {
        assert_eq!(
            expand_value("'~/.claude-alt'", Some("/home/kan/")).as_deref(),
            Some("/home/kan/.claude-alt")
        );
    }

    #[test]
    fn rejects_values_needing_evaluation() {
        assert_eq!(expand_value("$(pwd)/.claude", Some("/home/kan")), None);
        assert_eq!(expand_value("`pwd`/.claude", Some("/home/kan")), None);
        assert_eq!(
            expand_value("$XDG_STATE_HOME/claude", Some("/home/kan")),
            None
        );
        assert_eq!(expand_value("~/.claude", None), None);
    }

    /// 行末コメントや連結で切り出しを誤ると、引用符が値の中に残る。そのまま使うと
    /// 存在しないパスになるので拾わない。
    #[test]
    fn rejects_unbalanced_quotes() {
        assert_eq!(
            expand_value("\"$HOME/.claude\" # メモ", Some("/home/kan")),
            None
        );
        assert_eq!(expand_value("'/opt/claude", Some("/home/kan")), None);
    }
}
