//! 今動いている Claude Code のセッション（#625）。
//!
//! **出所は設定ディレクトリの `sessions/<pid>.json`。** Claude Code は対話のセッションごとに
//! このファイルを置き、状態が変わるたびに書き直す（`status` は `busy` / `shell`（裏でコマンドが
//! 動いている）/ `idle` / `waiting`、`waitingFor` は待っている理由の文言）。バックグラウンドの
//! セッション（`claude --bg`、#809）も同じ場所に `kind: "bg"` と `jobId` 付きで並ぶ。Pike のターミナルの外で起動した claude も、別の
//! Pike のウィンドウのものも、同じ場所に並ぶ。ここが読むのは**渡された設定ディレクトリ 1 つ**で、
//! どのアカウント（設定ディレクトリ）とどの環境（Windows / WSL の distro）を読むかは
//! `agent_live.rs` が決める（#633）。
//!
//! **このディレクトリを読む口はここの [`live_records`] 1 つ。** 一覧（[`list`]）と
//! 使用量の集計（`find_active_sessions`。動いているセッションの記録を集計する）が共有する。
//! 「生きているセッションとは何か」の答えを 2 つ持たない。
//!
//! **ファイルは終わったセッションのぶんも残る**（kill されたプロセスは後始末をしない。手元で
//! 数か月前のものが残っていた）。だから載っている pid が今も同じプロセスかを確かめる。
//! pid は使い回されるので、生きているかだけでは足りない。Claude Code 自身と同じく、記録の
//! `procStart`（プロセスの開始時刻）と突き合わせる。
//!
//! | 記録を書いた OS | `procStart` の中身 | 照合の相手 |
//! |---|---|---|
//! | Windows | 作成時刻の FILETIME（100ns 単位） | `GetProcessTimes` の作成時刻 |
//! | Linux（WSL を含む） | `/proc/<pid>/stat` の 22 番目（starttime） | 同じ欄 |
//! | macOS | 未確認 | 照合しない（pid が生きているかだけ） |
//!
//! **死んでいると分かった記録は、ファイルの mtime で覚えて読み直さない**（[`DeadRecords`]）。
//! 一覧はポーリングするので、古い記録の数だけ読み取りと照合を毎回払わないため。同じ pid の
//! 新しいプロセスは同じ名前のファイルを書き直すので、mtime が変わって照合し直される。
//!
//! **WSL の `/proc` は UNC 越しに読む**（`\\wsl.localhost\<distro>\proc\<pid>\stat`）。`wsl.exe` を
//! 起こさずに済ませる。UNC で `/proc` が見えない環境では、distro に `kill -0` を問い合わせる
//! （[`alive_pids_wsl`]。開始時刻は照合しない）。
//!
//! **題とブランチはセッションの記録（`projects/<slug>/<id>.jsonl`）から読む**（再開のメニューと
//! 同じ `read_session`）。記録の場所は `cwd` の slug で決める。途中で worktree へ移った
//! セッションは移動先に書かれていて見つからないので、題が無いまま並ぶ（名前は `name` がある）。
//! ポーリングのたびに読み直さないよう、記録の mtime で覚える。

use super::{encode_project_path, sessions};
use crate::agent_live::{LiveSession, LiveStatus};
use crate::types::{
    LOGIN_PROBE_TIMEOUT, ShellConfig, bash_quote, first_line, marker_values, validate_slug,
};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

/// Windows で `claude stop` を待つ長さ（POSIX は `LOGIN_PROBE_TIMEOUT`）。
const STOP_TIMEOUT: Duration = Duration::from_secs(30);

/// `claude stop` の結果の行の目印（`marker_values`）。
const STOP_MARKER: &str = "__pike_stop__";

/// `sessions/<pid>.json` の 1 件。Claude Code の版によって欠ける欄があるので、要るもの以外は
/// どれも省略可能にしてある（古い版は `status` を持たない）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SessionRecord {
    pub(super) pid: u64,
    pub(super) session_id: Option<String>,
    pub(super) cwd: String,
    pub(super) started_at: Option<u64>,
    proc_start: Option<String>,
    #[cfg_attr(not(windows), allow(dead_code))]
    proc_start_ft: Option<String>,
    version: Option<String>,
    name: Option<String>,
    status: Option<String>,
    waiting_for: Option<String>,
    updated_at: Option<u64>,
    status_updated_at: Option<u64>,
    /// `interactive` か `bg`。
    kind: Option<String>,
    /// バックグラウンドのセッションの短い id（`claude attach` の引数）。
    job_id: Option<String>,
    /// 先に起こしておく予備のプロセス（まだ誰も使っていない）。一覧には出さない。
    #[serde(default)]
    spare: bool,
}

impl SessionRecord {
    /// `claude attach` に渡す id（`LiveSession::attach_id`）。シェルの行に埋まるので、形を確かめる。
    fn attach_id(&self) -> Option<String> {
        if self.kind.as_deref() != Some("bg") {
            return None;
        }
        self.job_id
            .clone()
            .filter(|id| validate_slug(id, "job id").is_ok())
    }
}

/// Claude Code の `status` を状態に写す。**知らない値は `Idle` へ倒す**（`LiveStatus::Idle` の doc）。
fn status_of(raw: &str) -> LiveStatus {
    match raw {
        "waiting" => LiveStatus::Waiting,
        "busy" | "shell" => LiveStatus::Busy,
        _ => LiveStatus::Idle,
    }
}

/// 裏のセッションの質問（`JobProgress::needs`）を、状態と待っているものに混ぜる（#814）。
///
/// - 本文で質問して止まったセッションは `status` が `idle` のままなので、返答待ちにする
/// - 質問の文は、Claude Code の決まり文句（`waitingFor`。`input needed` など）より先に使う
/// - **応答を作っているあいだ（`busy`）は使わない**（答えた直後は、前の質問が `state.json` に残っている）。
///   `shell`（ターンは終わり、裏でコマンドだけが動いている）では使う
fn waiting_on(
    raw: &str,
    waiting_for: Option<String>,
    needs: Option<String>,
) -> (LiveStatus, Option<String>) {
    match needs {
        Some(needs) if raw != "busy" => (LiveStatus::Waiting, Some(needs)),
        _ => (status_of(raw), waiting_for),
    }
}

/// その設定ディレクトリで動いているセッション。`shell` は**その記録を書いた環境**のシェル
/// （生存の照合と WSL の `/proc` の場所がこれで決まる）。
pub(crate) fn list(shell: &ShellConfig, claude_dir: &Path) -> Vec<LiveSession> {
    let projects = claude_dir.join("projects");
    live_records(shell, claude_dir)
        .into_iter()
        // `status` を持たないのは古い版の記録（手元の実測）。一覧には出さない。
        .filter_map(|r| {
            let attach_id = r.attach_id();
            let raw_status = r.status?;
            let session_id = r.session_id?;
            validate_slug(&session_id, "session id").ok()?;
            let (title, git_branch) = transcript_title(&projects, &r.cwd, &session_id)
                .map_or((None, None), |(t, b)| (Some(t), b));
            let mut job = attach_id
                .as_deref()
                .map(|id| super::job::progress(claude_dir, id));
            let needs = job.as_mut().and_then(|j| j.needs.take());
            let (status, waiting_for) = waiting_on(&raw_status, r.waiting_for, needs);
            Some(LiveSession {
                pid: Some(r.pid),
                cwd: r.cwd,
                name: r.name,
                status,
                waiting_for,
                started_at: r.started_at,
                status_since: r.status_updated_at.or(r.updated_at),
                version: r.version,
                title,
                git_branch,
                session_id,
                attach_id,
                job,
            })
        })
        .collect()
}

/// 裏で動いているセッションを `claude stop` で止める（#816）。**`claude rm` は使わない**
/// （セッションの worktree も消す）。
///
/// 走らせる場所はセッションの `cwd` にしない（消えていることがある）。
///
/// **POSIX は対話ログインシェルで走らせる**（[`posix_stop_script`]）。`claude` を nvm や mise で
/// 入れていると PATH は rc の中にしか無く、一覧に並んで attach もできるのに終了だけできない。
pub(crate) fn stop(
    shell: &ShellConfig,
    config_dir: &str,
    config_override: Option<&str>,
    attach_id: &str,
) -> Result<(), String> {
    let line = stop_line(attach_id)?;
    if shell.is_posix() {
        let out = shell
            .run_login_script(
                &posix_stop_script(&line, config_override),
                LOGIN_PROBE_TIMEOUT,
            )
            .ok_or("claude stop did not finish")?;
        return parse_stop_output(&out);
    }
    let env = super::rate::config_env(shell, config_override);
    let (code, stdout, stderr) = shell.run_shell_line_env(config_dir, &env, &line, STOP_TIMEOUT)?;
    if code == 0 {
        return Ok(());
    }
    Err(first_line(&stderr)
        .or_else(|| first_line(&stdout))
        .unwrap_or_else(|| format!("claude stop exited with code {code}")))
}

/// `CLAUDE_CONFIG_DIR` は rc のあとで決め直す（上書きが無ければ消す）。rc や Pike のプロセスから
/// 継いだ値が残ると、別のアカウントで id を探す。`command` は、利用者が `claude` という関数や alias で
/// 包んでいるときに、引数を足されて `stop` がプロンプトとして読まれるのを避ける。
fn posix_stop_script(line: &str, config_override: Option<&str>) -> String {
    let config = match config_override {
        Some(dir) => format!("export CLAUDE_CONFIG_DIR={}", bash_quote(dir)),
        None => "unset CLAUDE_CONFIG_DIR".to_owned(),
    };
    format!(
        "{config}\ncd /\nout=$(command {line} 2>&1)\ncode=$?\n\
         printf '\\n{STOP_MARKER}\\t%s %s\\n' \"$code\" \"$(printf '%s' \"$out\" | head -n 1)\""
    )
}

/// 終了コードと、出力の 1 行目（[`posix_stop_script`]）。
fn parse_stop_output(stdout: &str) -> Result<(), String> {
    let found = marker_values(stdout, STOP_MARKER);
    let value = found.first().ok_or("claude stop did not report a result")?;
    let (code, message) = value.split_once(' ').unwrap_or((value, ""));
    match (code, message.trim()) {
        ("0", _) => Ok(()),
        (code, "") => Err(format!("claude stop exited with code {code}")),
        (_, message) => Err(message.to_owned()),
    }
}

/// シェルの行に埋めるので形を確かめる。先頭の `-` も断る（オプションとして読まれる）。
fn stop_line(attach_id: &str) -> Result<String, String> {
    validate_slug(attach_id, "job id")?;
    if attach_id.starts_with('-') {
        return Err("job id must not start with '-'".to_owned());
    }
    Ok(format!("claude stop {attach_id}"))
}

/// `sessions/<pid>.json` のうち、今も同じプロセスが動いているもの。**このディレクトリを読む
/// 唯一の口**（モジュールの doc）。状態の有無では絞らない（使用量の集計は古い版の記録も数える）。
pub(super) fn live_records(shell: &ShellConfig, claude_dir: &Path) -> Vec<SessionRecord> {
    let Ok(entries) = fs::read_dir(claude_dir.join("sessions")) else {
        return Vec::new();
    };
    let dead = DeadRecords::get();
    let mut candidates: Vec<(PathBuf, SystemTime, SessionRecord)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().is_none_or(|x| x != "json") {
            continue;
        }
        let Some(mtime) = entry.metadata().ok().and_then(|m| m.modified().ok()) else {
            continue;
        };
        if dead.contains(&path, mtime) {
            continue;
        }
        // 読めない・解析できないものは覚えない（Claude Code が書き直している途中を読んだだけかも
        // しれない。覚えると、そのあと書き直されないアイドルのセッションが消えたままになる）。
        if let Some(record) = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<SessionRecord>(&s).ok())
            // 予備のプロセス（まだ誰も使っていない）はセッションに数えない。
            .filter(|r| !r.spare)
        {
            candidates.push((path, mtime, record));
        }
    }

    let live = Liveness::new(shell, candidates.iter().map(|(_, _, r)| r.pid));
    candidates
        .into_iter()
        .filter_map(|(path, mtime, record)| match live.verdict(&record) {
            Verdict::Live => Some(record),
            Verdict::Dead => {
                dead.insert(path, mtime);
                None
            }
            Verdict::Unknown => None,
        })
        .collect()
}

/// 記録のプロセスについての答え。**覚えてよいのは `Dead` だけ**: 問い合わせに失敗した
/// （`Unknown`）ものまで覚えると、一時的な失敗で動いているセッションが、そのファイルが
/// 書き直されるまで一覧から消える（アイドルのセッションは何時間も書き直さない）。
enum Verdict {
    Live,
    Dead,
    Unknown,
}

/// 死んでいると分かった記録（パスと、そのときの mtime）。プロセスで共有する。
///
/// **掃除は件数で行う**（増えすぎたら丸ごと捨てる）。走査の結果で retain すると、別の
/// アカウントの一覧を引いたウィンドウのぶんを毎回落とす（`transcript_title` と同じ理由）。
struct DeadRecords(Mutex<HashMap<PathBuf, SystemTime>>);

impl DeadRecords {
    const MAX_ENTRIES: usize = 4096;

    fn get() -> &'static Self {
        static DEAD: OnceLock<DeadRecords> = OnceLock::new();
        DEAD.get_or_init(|| Self(Mutex::new(HashMap::new())))
    }

    fn contains(&self, path: &Path, mtime: SystemTime) -> bool {
        self.0
            .lock()
            .is_ok_and(|map| map.get(path).is_some_and(|t| *t == mtime))
    }

    fn insert(&self, path: PathBuf, mtime: SystemTime) {
        if let Ok(mut map) = self.0.lock() {
            if map.len() >= Self::MAX_ENTRIES {
                map.clear();
            }
            map.insert(path, mtime);
        }
    }
}

/// 記録から題とブランチを読む。記録の mtime で覚え、変わっていなければ読み直さない。
///
/// **覚えるのは引いたものだけで、走査の結果では掃除しない**（キャッシュはプロセスで共有なので、
/// あるプロジェクトの一覧で retain すると、アカウントの違う別のウィンドウのぶんを毎回落とす）。
/// 増えすぎたら丸ごと捨てる（読み直しは記録の先頭と末尾だけ）。
fn transcript_title(
    projects: &Path,
    cwd: &str,
    session_id: &str,
) -> Option<(String, Option<String>)> {
    type Cache = HashMap<PathBuf, (u64, Option<(String, Option<String>)>)>;
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    const MAX_ENTRIES: usize = 256;

    let path = projects
        .join(encode_project_path(cwd))
        .join(format!("{session_id}.jsonl"));
    let modified = crate::agent_sessions::modified_ms(fs::metadata(&path).ok()?.modified().ok()?)?;
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(map) = cache.lock()
        && let Some((at, found)) = map.get(&path)
        && *at == modified
    {
        return found.clone();
    }
    let found = sessions::read_session(&path, modified, None).map(|s| (s.title, s.git_branch));
    if let Ok(mut map) = cache.lock() {
        if map.len() >= MAX_ENTRIES {
            map.clear();
        }
        map.insert(path, (modified, found.clone()));
    }
    found
}

/// 記録の pid が今も同じプロセスかを答える。問い合わせが要る方式（`kill -0`）は、
/// 全件を 1 回で聞いておく。
enum Liveness {
    /// `procStart` を `/proc/<pid>/stat` と突き合わせる（WSL は UNC、Linux はそのまま）。
    Proc(PathBuf),
    /// pid が生きているかだけを、問い合わせ済みの集合で答える。問い合わせに失敗したら `None`。
    Pids(Option<HashSet<u64>>),
    /// Windows のプロセス。作成時刻と突き合わせる。
    #[cfg(windows)]
    Windows,
    /// ホストの pid（macOS）。生きているかだけを見る。
    #[cfg(not(windows))]
    Host,
}

impl Liveness {
    fn new(shell: &ShellConfig, pids: impl Iterator<Item = u64>) -> Self {
        match shell {
            ShellConfig::Wsl { distro } => match wsl_proc_root(distro) {
                Some(root) => Self::Proc(root),
                None => Self::Pids(alive_pids_wsl(shell, &pids.collect::<Vec<_>>())),
            },
            #[cfg(windows)]
            _ => Self::Windows,
            #[cfg(not(windows))]
            _ => {
                let root = PathBuf::from("/proc");
                if proc_is_readable(&root) {
                    Self::Proc(root)
                } else {
                    Self::Host
                }
            }
        }
    }

    fn verdict(&self, r: &SessionRecord) -> Verdict {
        let live = |b: bool| if b { Verdict::Live } else { Verdict::Dead };
        match self {
            Self::Proc(root) => {
                let stat = match fs::read_to_string(root.join(r.pid.to_string()).join("stat")) {
                    Ok(stat) => stat,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Verdict::Dead,
                    Err(_) => return Verdict::Unknown,
                };
                match (proc_start_time(&stat), r.proc_start.as_deref()) {
                    (Some(now), Some(recorded)) => live(now == recorded.trim()),
                    // 記録に開始時刻が無い版では、pid が生きていることだけで認める。
                    (Some(_), None) => Verdict::Live,
                    (None, _) => Verdict::Unknown,
                }
            }
            Self::Pids(Some(alive)) => live(alive.contains(&r.pid)),
            Self::Pids(None) => Verdict::Unknown,
            #[cfg(windows)]
            Self::Windows => {
                let recorded = r
                    .proc_start_ft
                    .as_deref()
                    .or(r.proc_start.as_deref())
                    .and_then(|s| s.trim().parse::<u64>().ok());
                match windows_creation_time(r.pid) {
                    Ok(created) => live(recorded.is_none_or(|t| t == created)),
                    Err(verdict) => verdict,
                }
            }
            #[cfg(not(windows))]
            Self::Host => live(is_process_alive(r.pid)),
        }
    }
}

/// `/proc` の中が読めるか（`/proc/1/stat` が見えるか）。
fn proc_is_readable(root: &Path) -> bool {
    root.join("1").join("stat").is_file()
}

/// その distro の `/proc` の UNC。**読めると分かったものだけ覚える**（読めない答えを覚えると、
/// 冷えた distro で 1 回失敗しただけで以後ずっと `wsl.exe` に落ちる）。
fn wsl_proc_root(distro: &str) -> Option<PathBuf> {
    static READABLE: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
    let cache = READABLE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(root) = cache.lock().ok()?.get(distro) {
        return Some(root.clone());
    }
    let root = crate::types::wsl_native_to_unc(distro, "/proc")?;
    if !proc_is_readable(&root) {
        return None;
    }
    cache.lock().ok()?.insert(distro.to_owned(), root.clone());
    Some(root)
}

/// One `wsl.exe` call that echoes each still-running pid. The trailing `; true`
/// keeps the whole script's exit status 0 even when the last `kill -0` fails —
/// otherwise `run_stdout` would treat it as an error and discard the stdout that
/// already named the live pids. `None` when the distro could not be asked.
fn alive_pids_wsl(shell: &ShellConfig, pids: &[u64]) -> Option<HashSet<u64>> {
    if pids.is_empty() {
        return Some(HashSet::new());
    }
    let checks = pids
        .iter()
        .map(|p| format!("kill -0 {p} 2>/dev/null && echo {p}"))
        .collect::<Vec<_>>()
        .join("; ");
    let script = format!("{checks}; true");
    let out = shell.run_stdout("bash", &["-c", &script]).ok()?;
    Some(
        out.lines()
            .filter_map(|l| l.trim().parse::<u64>().ok())
            .collect(),
    )
}

/// `/proc/<pid>/stat` の starttime（22 番目の欄）。2 番目の欄（コマンド名）は括弧で囲まれ、
/// 空白や括弧を含みうるので、**最後の `)` から後ろ**を数える（その直後が 3 番目の欄）。
fn proc_start_time(stat: &str) -> Option<&str> {
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(22 - 3)
}

/// Windows のプロセスの作成時刻（FILETIME を 1 つの整数にしたもの）。取れなければその理由の
/// 答え: **その pid のプロセスが無い（`ERROR_INVALID_PARAMETER`）ときだけ `Dead`**、ほか
/// （権限・一時的な失敗）は `Unknown`。
#[cfg(windows)]
fn windows_creation_time(pid: u64) -> Result<u64, Verdict> {
    use windows::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, FILETIME};
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let pid = u32::try_from(pid).map_err(|_| Verdict::Dead)?;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).map_err(|e| {
            if e.code() == ERROR_INVALID_PARAMETER.to_hresult() {
                Verdict::Dead
            } else {
                Verdict::Unknown
            }
        })?;
        let (mut created, mut exited, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        let ok = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).is_ok();
        let _ = CloseHandle(handle);
        if ok {
            Ok((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
        } else {
            Err(Verdict::Unknown)
        }
    }
}

/// macOS / Linux 版。`kill(pid, 0)` はシグナルを送らずに「その pid へ送れるか」だけを
/// 見る、この問いの標準的な書き方。
///
/// **`false` を返すスタブに戻さないこと。** ここが常に false だと動いているセッションが
/// 1 つも見つからず、Claude usage の `active` が永久に false になる。その結果
/// `claudeRate` の再取得が `TTL_ACTIVE`（5 分）ではなく `TTL_IDLE`（1 時間）で回り、
/// セッション中でもレート表示が古いままになる。エラーも出ないので気付けない。
#[cfg(not(windows))]
fn is_process_alive(pid: u64) -> bool {
    let Ok(p) = i32::try_from(pid) else {
        return false;
    };
    if p <= 0 {
        return false;
    }
    if unsafe { libc::kill(p, 0) } == 0 {
        return true;
    }
    // 別ユーザーのプロセスは EPERM になるが、それは「生きている」ということ。
    // 死んでいるときだけ ESRCH が返る。
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(test)]
mod tests {
    use super::{LiveStatus, SessionRecord, proc_start_time, status_of, waiting_on};

    #[test]
    fn reads_the_start_time_after_the_command_name() {
        // コマンド名に空白と括弧が入っても、最後の `)` から数える。
        let stat =
            "1198953 (claude (x) y) S 2372 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 2372690 9";
        assert_eq!(proc_start_time(stat), Some("2372690"));
        assert_eq!(proc_start_time("garbage"), None);
    }

    #[test]
    fn a_question_makes_an_idle_background_session_wait() {
        use LiveStatus::*;
        let ask = || Some("Which one?".to_owned());
        let canned = || Some("input needed".to_owned());
        assert_eq!(waiting_on("idle", None, ask()), (Waiting, ask()));
        assert_eq!(waiting_on("waiting", canned(), ask()), (Waiting, ask()));
        // 裏でコマンドを動かしたまま質問した。
        assert_eq!(waiting_on("shell", None, ask()), (Waiting, ask()));
        // 答えて動き出したあとの、前の質問。
        assert_eq!(waiting_on("busy", None, ask()), (Busy, None));
        assert_eq!(waiting_on("waiting", canned(), None), (Waiting, canned()));
        assert_eq!(waiting_on("idle", None, None), (Idle, None));
    }

    #[test]
    fn maps_unknown_states_to_idle() {
        assert_eq!(status_of("waiting"), LiveStatus::Waiting);
        assert_eq!(status_of("busy"), LiveStatus::Busy);
        assert_eq!(status_of("shell"), LiveStatus::Busy);
        assert_eq!(status_of("idle"), LiveStatus::Idle);
        assert_eq!(status_of("something-new"), LiveStatus::Idle);
    }

    #[test]
    fn builds_the_stop_line_only_from_a_plain_id() {
        assert_eq!(
            super::stop_line("cf59098d").as_deref(),
            Ok("claude stop cf59098d")
        );
        for bad in ["", "--all", "a b", "a;b", "a&b"] {
            assert!(super::stop_line(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn stop_script_pins_the_account_and_bypasses_wrappers() {
        let line = "claude stop cf59098d";
        let default = super::posix_stop_script(line, None);
        assert!(default.starts_with("unset CLAUDE_CONFIG_DIR\n"));
        assert!(default.contains("$(command claude stop cf59098d 2>&1)"));
        let other = super::posix_stop_script(line, Some("/home/me/my work"));
        assert!(other.starts_with("export CLAUDE_CONFIG_DIR='/home/me/my work'\n"));
    }

    #[test]
    fn reads_the_stop_result_past_an_rc_banner() {
        let parse = super::parse_stop_output;
        assert_eq!(parse("banner\n__pike_stop__\t0 stopped\n"), Ok(()));
        assert_eq!(parse("__pike_stop__\t0 \n"), Ok(()));
        assert_eq!(
            parse("__pike_stop__\t127 bash: claude: command not found\n"),
            Err("bash: claude: command not found".to_owned())
        );
        assert_eq!(
            parse("__pike_stop__\t1 \n"),
            Err("claude stop exited with code 1".to_owned())
        );
        assert!(parse("banner only\n").is_err());
    }

    /// つなげるのはバックグラウンドのセッションだけで、id はシェルの行に置ける形に限る。
    #[test]
    fn takes_the_attach_id_from_background_records_only() {
        let attach = |kind: &str, job: &str| {
            let json = format!(
                r#"{{"pid":1,"cwd":"/x","status":"idle","kind":"{kind}","jobId":"{job}"}}"#
            );
            serde_json::from_str::<SessionRecord>(&json)
                .unwrap()
                .attach_id()
        };
        assert_eq!(attach("bg", "e93b781e").as_deref(), Some("e93b781e"));
        assert_eq!(attach("interactive", "e93b781e"), None);
        assert_eq!(attach("bg", "a; rm -rf x"), None);
    }

    #[test]
    fn parses_a_record_written_by_claude_code() {
        // 2.1.327 が Windows で書いた形（手元の実物から、要らない欄を削ったもの）。
        let json = r#"{"pid":12984,"sessionId":"affe1d77-5d0f-484e-970d-721954a845cc","cwd":"C:\\Users\\me\\pike","startedAt":1795016512851,"procStart":"134394901114631386","version":"2.1.327","kind":"interactive","entrypoint":"cli","name":"pike-47","status":"busy","updatedAt":1795016607370,"statusUpdatedAt":1795016607370}"#;
        let r: SessionRecord = serde_json::from_str(json).unwrap();
        assert_eq!(r.pid, 12984);
        assert_eq!(r.cwd, r"C:\Users\me\pike");
        assert_eq!(r.status.as_deref(), Some("busy"));
        assert_eq!(r.proc_start.as_deref(), Some("134394901114631386"));
        assert!(!r.spare);
        // 古い版の記録（状態を持たない）も読めはする。一覧からは外す。
        let old =
            r#"{"pid":10676,"sessionId":"6193e06a","cwd":"/home/me/x","startedAt":1774514586837}"#;
        let r: SessionRecord = serde_json::from_str(old).unwrap();
        assert!(r.status.is_none());
    }
}
