use crate::types::ShellConfig;
use percent_encoding::percent_decode_str;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State, Window};

pub mod busy;
use busy::{BusyProbe, BusyState};

pub struct PtyState {
    pub sessions: Arc<Mutex<HashMap<String, PtySession>>>,
}

pub struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    cwd: Arc<Mutex<Option<String>>>,
    /// このシェルが MSYS のパスで現在地を報告するか（Git Bash、#373）。
    /// 変換の理由は `pty_get_cwd` の doc。
    msys: bool,
    window_label: String,
    /// `claude attach` で画面をつないでいるバックグラウンドのセッション（#809。
    /// `attached_terminal`）。
    attach_id: Option<String>,
    /// タブを閉じる前に「シェル以外が動いているか」を調べる手段 (#178)
    busy: BusyProbe,
    /// 出力を送らずに預かっているあいだの置き場（#469。`Held` の doc）。
    hold: Arc<HoldSlot>,
    /// シェルが終わったか（`pty_exit` を送ったら立つ）。ピン留めのタブや、失敗で残したタブは、
    /// 終わったあとも `sessions` に残る（`open_wsl_distros` が数えないため）。
    exited: Arc<AtomicBool>,
}

impl PtyState {
    /// Pike のターミナルが開いている WSL の distro（全ウィンドウ、重複なし）。**その distro は
    /// 確かに動いている**（ターミナルの `wsl.exe` が保っている）ので、UNC 越しに読んでも distro を
    /// 起こさない。今動いているセッションの一覧（`agent_live.rs`、#633）が、読んでよい distro を
    /// 決めるのに使う。
    ///
    /// **シェルが終わったターミナルは数えない**（`exited`）。タブが残っていても `wsl.exe` は
    /// もう distro を保っていないので、数えると止まった distro を読んで起こし続ける。
    pub(crate) fn open_wsl_distros(&self) -> Vec<String> {
        let Ok(sessions) = self.sessions.lock() else {
            return Vec::new();
        };
        live_wsl_distros(
            sessions
                .values()
                .map(|s| (&s.busy, s.exited.load(Ordering::SeqCst))),
        )
    }
}

/// `(判定の手段, 終わったか)` の並びから、動いているターミナルの distro を重複なしで集める
/// （`PtyState::open_wsl_distros` の中身。`PtySession` を組まずに試せるよう分けてある）。distro の名前は
/// 大小を区別しない（`wsl -d ubuntu` も `Ubuntu` に当たる）。
fn live_wsl_distros<'a>(terminals: impl Iterator<Item = (&'a BusyProbe, bool)>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (busy, exited) in terminals {
        if exited {
            continue;
        }
        if let BusyProbe::Wsl {
            distro: Some(d), ..
        } = busy
            && !out.iter().any(|o| o.eq_ignore_ascii_case(d))
        {
            out.push(d.clone());
        }
    }
    out
}

/// 別のウィンドウへ移すあいだ、送らずに預かっている出力と終了コード（#469）。
///
/// **移動のあいだだけ持つ。** 移動元は画面を書き出した時点で受け取るのをやめ、移動先は
/// 受け口を登録するまで受け取れない（新しいウィンドウなら生成を待つので秒の単位になる）。
/// そのあいだの出力を捨てると、素のシェルのログが欠け、エスケープシーケンスの途中で
/// 切れた TUI の画面が崩れる。`pty_resume` が中身を 1 回で流して空に戻す。
///
/// 「Rust はステートレスに」（CLAUDE.md）の例外だが、画面の状態は持たない。持つのは
/// まだ誰にも渡していないバイト列だけで、渡したら消える。
#[derive(Default)]
struct Held {
    data: String,
    exit: Option<i32>,
}

/// 預かる出力の上限。移動先が受け取りに来ないまま出力が続いても、ここで頭から捨てる。
const HOLD_MAX_BYTES: usize = 4 * 1024 * 1024;

type HoldSlot = Mutex<Option<Held>>;

fn lock_hold(hold: &HoldSlot) -> std::sync::MutexGuard<'_, Option<Held>> {
    hold.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// 出力を送るか、預かる。**判定と emit をロックの中で続けて行う**（#469）: 分けると、
/// 読み取りスレッドが「預かっていない」と見たあとで `pty_hold` が印（`pty_held`）を送り、
/// そのあとに出力が届く。移動元は印を見てから画面を書き出すので、その出力が失われる。
fn emit_output(app: &AppHandle, hold: &HoldSlot, id: &str, data: &str) {
    let mut slot = lock_hold(hold);
    let Some(held) = slot.as_mut() else {
        let _ = app.emit("pty_output", PtyOutputPayload { id, data });
        return;
    };
    held.data.push_str(data);
    if held.data.len() > HOLD_MAX_BYTES {
        // **半分まで一度に削る。** 超えたぶんだけ削ると、以後は読み取りのたびに上限ぶんを
        // 前へ詰めることになり、出力が流れ続けるターミナルで読み取りスレッドが詰まる。
        let mut cut = held.data.len() - HOLD_MAX_BYTES / 2;
        while !held.data.is_char_boundary(cut) {
            cut += 1;
        }
        held.data.drain(..cut);
    }
}

/// 終了を知らせるか、預かる（`emit_output` と同じ理由）。
fn emit_exit(app: &AppHandle, hold: &HoldSlot, id: &str, code: i32) {
    let mut slot = lock_hold(hold);
    match slot.as_mut() {
        Some(held) => held.exit = Some(code),
        None => {
            let _ = app.emit("pty_exit", PtyExitPayload { id, code });
        }
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        let _ = self.killer.kill();
    }
}

/// **文字列は借りる**（#382）。`emit` は `Serialize + Clone` しか求めないので、
/// ここで所有する理由が無い。**Pike で最も数が出る経路**で（ビルドログを流すと
/// 4KB ごとに呼ばれる）、所有すると 1 回につき id と本文の 2 つを作って、JSON へ
/// 書き出した直後に捨てることになる。
#[derive(Clone, Serialize)]
struct PtyOutputPayload<'a> {
    id: &'a str,
    data: &'a str,
}

#[derive(Clone, Serialize)]
struct PtyExitPayload<'a> {
    id: &'a str,
    code: i32,
}

#[derive(Serialize)]
pub struct PtySpawnResult {
    id: String,
}

/// Common PTY spawn logic: open PTY, run command, start reader thread.
///
/// `id` は呼び出し側が先に採番する。spawn 前に `PIKE_PTY_ID` として環境変数へ
/// 入れる必要があり（WSL の busy 判定がこのマーカーを辿る、#178）、spawn 後に
/// 採番したのでは間に合わないため。
struct SpawnSpec {
    id: String,
    probe_kind: busy::ProbeKind,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    /// Git Bash か（#373。`PtySession::msys` の理由はそちら）。
    msys: bool,
    window_label: String,
    attach_id: Option<String>,
}

fn spawn_pty_with_command(
    cmd: CommandBuilder,
    spec: SpawnSpec,
    app: AppHandle,
    state: &PtyState,
) -> Result<PtySpawnResult, String> {
    let SpawnSpec {
        id,
        probe_kind,
        cols,
        rows,
        cwd,
        msys,
        window_label,
        attach_id,
    } = spec;
    // id は呼び出し側が決める（`pty_spawn` はフロントから受ける）。使用中の id で起こすと、
    // 下の `insert` が動いているセッションを落とす。
    if state
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .contains_key(&id)
    {
        return Err(format!("PTY '{id}' already exists"));
    }
    let pty_system = native_pty_system();

    let size = PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    };

    let pair = pty_system.openpty(size).map_err(|e| e.to_string())?;

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    let killer = child.clone_killer();
    let busy = BusyProbe::new(probe_kind, child.process_id(), &id);

    drop(pair.slave);

    let reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;

    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let shared_cwd = Arc::new(Mutex::new(cwd));
    let exit_emitted = Arc::new(AtomicBool::new(false));
    let hold: Arc<HoldSlot> = Arc::new(Mutex::new(None));

    {
        let mut sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions.insert(
            id.clone(),
            PtySession {
                master: pair.master,
                writer: Arc::new(Mutex::new(writer)),
                killer,
                cwd: Arc::clone(&shared_cwd),
                msys,
                window_label,
                attach_id,
                busy,
                hold: Arc::clone(&hold),
                exited: Arc::clone(&exit_emitted),
            },
        );
    }

    // Waiter thread: emits `pty_exit` when the child actually exits, with its
    // real status code. Windows ConPTY can keep the master open past child
    // death, so the reader thread's EOF alone is unreliable.
    {
        let wait_id = id.clone();
        let wait_app = app.clone();
        let exit_emitted_flag = Arc::clone(&exit_emitted);
        let wait_hold = Arc::clone(&hold);
        std::thread::spawn(move || {
            let code = child.wait().map(|s| s.exit_code() as i32).unwrap_or(-1);
            if !exit_emitted_flag.swap(true, Ordering::SeqCst) {
                emit_exit(&wait_app, &wait_hold, &wait_id, code);
            }
        });
    }

    // Spawn reader thread to forward PTY output to frontend.
    //
    // **このスレッドの最初の出力は、コマンドの戻り値より先にフロントへ届きうる**（#459）。
    // だから `pty_spawn` は id をフロントから受け取り、フロントは呼ぶ前に受け口を登録する。
    let read_id = id.clone();
    let reader_flag = Arc::clone(&exit_emitted);
    std::thread::spawn(move || {
        let mut reader = reader;
        let mut buf = vec![0u8; 4096];
        let mut carry = Vec::new(); // Incomplete UTF-8 bytes from previous read
        let mut osc_buf = Vec::new(); // Buffer for accumulating OSC 7 sequence
        let mut in_osc7 = false;
        loop {
            match std::io::Read::read(&mut reader, &mut buf) {
                Ok(0) => {
                    if !reader_flag.swap(true, Ordering::SeqCst) {
                        emit_exit(&app, &hold, &read_id, 0);
                    }
                    break;
                }
                Ok(n) => {
                    // Fast path (~99%): no leftover bytes, validate buf directly
                    let chunk = if carry.is_empty() {
                        &buf[..n]
                    } else {
                        carry.extend_from_slice(&buf[..n]);
                        &carry
                    };
                    let (valid, remainder) = match std::str::from_utf8(chunk) {
                        Ok(s) => (s, &[] as &[u8]),
                        Err(e) => {
                            let at = e.valid_up_to();
                            // Safety: from_utf8 confirmed bytes up to `at` are valid
                            let s = unsafe { std::str::from_utf8_unchecked(&chunk[..at]) };
                            (s, &chunk[at..])
                        }
                    };
                    if !valid.is_empty() {
                        // Parse OSC 7 sequences for CWD tracking
                        extract_osc7(valid, &mut in_osc7, &mut osc_buf, &shared_cwd);
                        emit_output(&app, &hold, &read_id, valid);
                    }
                    // Keep only incomplete trailing bytes (max 3 for UTF-8)
                    if remainder.len() > 4 {
                        // Not an incomplete sequence — flush as lossy
                        let lossy = String::from_utf8_lossy(remainder);
                        emit_output(&app, &hold, &read_id, &lossy);
                        carry.clear();
                    } else {
                        carry = remainder.to_vec();
                    }
                }
                Err(_) => {
                    if !reader_flag.swap(true, Ordering::SeqCst) {
                        emit_exit(&app, &hold, &read_id, -1);
                    }
                    break;
                }
            }
        }
    });

    Ok(PtySpawnResult { id })
}

/// Claude Code がバックグラウンドのセッションの環境に置く、そのセッションのディレクトリ
/// （`<設定ディレクトリ>/jobs/<id>`。2.1.358 で実測）。
const JOB_DIR_ENV: &str = "CLAUDE_JOB_DIR";

/// このプロセスを起こしたのがバックグラウンドのセッションなら、その id（#809。`pike` の CLI の側で
/// 呼ぶ）。**そのとき `PIKE_PTY_ID` は起動元のターミナルを指す**（環境を引き継ぐため）ので、
/// 画面の居場所はこの id で引き直す（`attached_terminal`）。
pub(crate) fn calling_job() -> Option<String> {
    job_of_dir(&std::env::var(JOB_DIR_ENV).ok()?)
}

/// `<設定ディレクトリ>/jobs/<id>` の末尾。
fn job_of_dir(dir: &str) -> Option<String> {
    let id = crate::fs::file_name_of(dir.trim_end_matches(['/', '\\']));
    validate_slug(id, "job id").ok()?;
    Some(id.to_owned())
}

/// Inject `PIKE_WINDOW_LABEL` so child processes (including pike CLI invoked
/// from the shell) can identify the originating Pike window, and `PIKE_PTY_ID`
/// so the WSL busy probe can find the shell and its children by env marker
/// (#178). For WSL, also add both vars to `WSLENV` so they propagate into the
/// Linux side and are then inherited by Windows binaries (pike.exe) launched
/// via WSL interop.
///
/// WSLENV flags: `/u` is Win32→WSL only and `/w` is WSL→Win32 only. We need
/// both directions (env enters WSL bash, then a pike.exe spawned from bash
/// must inherit it back), so we use no flag — the documented bidirectional
/// default — with no path translation. 組み立ては `types::wslenv_with`（#384 で
/// `command_env` と共有した）。
///
/// `agent_mod` は、同梱の Claude Code の mod を読み込ませるための環境変数（#437。
/// `agent_mod::pty_env`）。使わない設定のときは `None`。
fn apply_pike_env(
    cmd: &mut CommandBuilder,
    label: &str,
    pty_id: &str,
    is_wsl: bool,
    agent_mod: Option<Vec<(&'static str, String)>>,
) {
    cmd.env("PIKE_WINDOW_LABEL", label);
    cmd.env("PIKE_PTY_ID", pty_id);
    // `CLAUDE_JOB_DIR` は Claude Code がバックグラウンドのセッションに付ける（#809。読むのは
    // `calling_job`）。WSL から起こされた pike.exe にも届くよう `WSLENV` に載せる。Pike 自身が継いで
    // いたら外す（ここで開くターミナルは、そのセッションのものではない）。
    cmd.env_remove(JOB_DIR_ENV);
    let mut names = vec!["PIKE_WINDOW_LABEL", "PIKE_PTY_ID", JOB_DIR_ENV];
    if let Some(vars) = agent_mod {
        for (name, value) in &vars {
            cmd.env(name, value);
        }
        names.extend(crate::agent_mod::WSLENV_NAMES);
    }
    if is_wsl {
        let current = std::env::var("WSLENV").unwrap_or_default();
        cmd.env("WSLENV", crate::types::wslenv_with(&current, &names));
    }
}

/// Locate PowerShell 7+ (pwsh.exe): PATH first (MSI/winget installs register
/// it), then the default install location, and finally the bare name so
/// CreateProcess resolves it via PATH / App Execution Aliases.
///
/// The Microsoft Store install exposes `pwsh.exe` as a 0-byte execution-alias
/// reparse stub under `WindowsApps`, for which `is_file()` returns false — so
/// the explicit probes miss it. Returning the bare name lets the OS resolve
/// the alias at spawn time (a genuinely-missing pwsh then surfaces as a normal
/// spawn failure in the terminal).
pub(crate) fn find_pwsh() -> String {
    // 見つからなくても素の `pwsh.exe` に賭ける（Store 版の実行エイリアスは PATH 上の
    // ファイルとして見えないことがある）。
    find_pwsh_path().unwrap_or_else(|| "pwsh.exe".to_owned())
}

/// 実在が確認できた pwsh のパス。無ければ `None`。
fn find_pwsh_path() -> Option<String> {
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join("pwsh.exe");
            if p.is_file() {
                return Some(p.to_string_lossy().into_owned());
            }
        }
    }
    let fallback = std::path::Path::new(r"C:\Program Files\PowerShell\7\pwsh.exe");
    fallback
        .is_file()
        .then(|| fallback.to_string_lossy().into_owned())
}

pub(crate) fn find_git_bash() -> Result<String, String> {
    let candidates = [
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
    ];
    for path in candidates {
        if std::path::Path::new(path).exists() {
            return Ok(path.to_owned());
        }
    }
    // PATH の git.exe から辿る（`find_pwsh_path` と同じく自分で歩く）。以前は `where git` を
    // 起こしていたが、あれはコンソールの文字コードで書くので、日本語を含むパスが UTF-8 として
    // 読めずに「見つからない」扱いになっていた。
    let path_var = std::env::var("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path_var) {
        if !dir.join("git.exe").is_file() {
            continue;
        }
        // `<Git>/cmd/git.exe` → `<Git>/bin/bash.exe`
        if let Some(root) = dir.parent() {
            let bash = root.join("bin").join("bash.exe");
            if bash.is_file() {
                return Ok(bash.to_string_lossy().into_owned());
            }
        }
    }
    Err("Git Bash not found. Install Git for Windows.".into())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pty_spawn(
    // pty の id。**フロントが決めて渡す**（#459）。読み取りスレッドの最初の出力は、この
    // コマンドの戻り値より先にフロントへ届きうる。id を戻り値で知らせる形だと、フロントは
    // その出力の受け口をまだ登録できていない。Windows ではそれが conhost のカーソル位置の
    // 問い合わせ（`ESC[6n`）で、返事が無いとシェルが永久に起動しない。
    id: String,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    shell: Option<ShellConfig>,
    // 同梱の Claude Code の mod を読み込ませるか（#437）。**設定はフロントの持ち物**なので
    // spawn のたびに受ける（プロセスに 1 つの static へ写す形だと、起動直後に復元される
    // ターミナルが写しより先に立ちうる）。
    agent_mod: bool,
    // `claude attach` で画面をつなぐタブなら、つなぐ相手（`PtySession::attach_id`）。
    attach: Option<String>,
    window: Window,
    app: AppHandle,
    state: State<'_, PtyState>,
) -> Result<PtySpawnResult, String> {
    // シェル未指定は「このホストの既定」に落とす。Windows では従来どおり WSL、
    // macOS / Linux ではログインシェル（wsl.exe が無いので WSL に落とすと即死する）。
    let shell = shell.or_else(|| (!cfg!(windows)).then(ShellConfig::host_default));
    // ログインシェルにするかなど、読ませる rc が変わる変更をしたら `pike_path::command` も直す。
    let mut cmd = match &shell {
        Some(unix @ ShellConfig::Unix { .. }) => {
            let mut c = CommandBuilder::new(unix.unix_program());
            // ログインシェルとして起動する。GUI プロセスの PATH は最小なので、
            // ここで rc / profile を読ませないとターミナルから何も呼べない。
            c.arg("-l");
            // cwd 未指定（グローバルモード等）でホームに開くのは WSL 側の `--cd ~` と
            // 同じ判断。`.app` を Finder / Dock から起動するとプロセスの cwd は `/` で、
            // 継承させるとターミナルがルートで開く。
            let home = crate::types::host_home();
            if let Some(dir) = cwd.as_deref().or(home.as_deref()) {
                c.cwd(dir);
            }
            c
        }
        None | Some(ShellConfig::Wsl { .. }) => {
            let mut c = CommandBuilder::new("wsl.exe");
            if let Some(ShellConfig::Wsl { distro }) = &shell {
                c.args(["-d", distro]);
            }
            // cwd 未指定（グローバルモード等）だと wsl.exe は Pike の Windows cwd
            // （/mnt/c/... に変換）を継承するため、明示的に Linux ホームを指定する
            c.args(["--cd", cwd.as_deref().unwrap_or("~")]);
            c.arg("bash");
            c
        }
        Some(ShellConfig::Cmd) => {
            let mut c = CommandBuilder::new("cmd.exe");
            if let Some(dir) = &cwd {
                c.cwd(dir);
            }
            c
        }
        Some(ShellConfig::Powershell) => {
            let mut c = CommandBuilder::new("powershell.exe");
            c.arg("-NoLogo");
            if let Some(dir) = &cwd {
                c.cwd(dir);
            }
            c
        }
        Some(ShellConfig::Pwsh) => {
            let mut c = CommandBuilder::new(find_pwsh());
            c.arg("-NoLogo");
            if let Some(dir) = &cwd {
                c.cwd(dir);
            }
            c
        }
        Some(ShellConfig::GitBash) => {
            let bash_path = find_git_bash()?;
            let mut c = CommandBuilder::new(bash_path);
            c.arg("--login");
            if let Some(dir) = &cwd {
                c.cwd(dir);
            }
            c
        }
    };
    if !matches!(shell, Some(ShellConfig::Cmd)) {
        cmd.env("TERM", "xterm-256color");
    }
    let probe_kind = match &shell {
        None => busy::ProbeKind::Wsl(None),
        Some(ShellConfig::Wsl { distro }) => busy::ProbeKind::Wsl(Some(distro.clone())),
        // WSL 以外はホスト上で直に動くので、数え方はホストが決める（`busy::has_child`）。
        Some(_) => busy::ProbeKind::Host,
    };
    let is_wsl = matches!(probe_kind, busy::ProbeKind::Wsl(_));
    // 環境変数（`PIKE_PTY_ID`）とイベントの宛先に使うので、形を決めて受ける。
    let id = uuid::Uuid::parse_str(&id)
        .map_err(|_| "Invalid PTY id".to_owned())?
        .to_string();
    let mod_env = if agent_mod {
        crate::agent_mod::pty_env(shell.as_ref())
    } else {
        None
    };
    apply_pike_env(&mut cmd, window.label(), &id, is_wsl, mod_env);
    spawn_pty_with_command(
        cmd,
        SpawnSpec {
            id,
            probe_kind,
            cols,
            rows,
            cwd,
            msys: matches!(shell, Some(ShellConfig::GitBash)),
            window_label: window.label().to_owned(),
            attach_id: attach,
        },
        app,
        &state,
    )
}

use crate::types::validate_slug;

#[tauri::command]
pub async fn pty_spawn_tmux(
    session_name: String,
    cols: u16,
    rows: u16,
    window: Window,
    app: AppHandle,
    state: State<'_, PtyState>,
) -> Result<PtySpawnResult, String> {
    validate_slug(&session_name, "Session name")?;
    let tmux_cmd = format!(
        "tmux has-session -t {name} 2>/dev/null && tmux -2 attach-session -t {name} || tmux -2 new-session -s {name}",
        name = session_name
    );
    let mut cmd = CommandBuilder::new("wsl.exe");
    cmd.args(["bash", "-lc", &tmux_cmd]);
    cmd.env("TERM", "xterm-256color");
    let id = uuid::Uuid::new_v4().to_string();
    apply_pike_env(&mut cmd, window.label(), &id, true, None);
    spawn_pty_with_command(
        cmd,
        SpawnSpec {
            id,
            probe_kind: busy::ProbeKind::Wsl(None),
            cols,
            rows,
            cwd: None,
            // tmux は WSL の中で起こすので、報告される現在地は WSL の native なパス。
            msys: false,
            window_label: window.label().to_owned(),
            attach_id: None,
        },
        app,
        &state,
    )
}

/// このセッションの現在地。**シェルが名乗る形ではなく、Pike が扱える形で返す**（#373）。
///
/// **Git Bash は MSYS のパスで名乗る。** OSC 7 のフックは Git Bash にも入れてあり
/// （`TerminalTab.vue` の `isBash`）、そこで報告されるのは `$PWD`＝`/c/Users/x`。
/// **しかも形式はセッションの途中で変わる**: ここは spawn 時の cwd（Windows のパス）で
/// 始まり、最初のプロンプトで MSYS のパスに入れ替わる。生のまま返すと、消費者は
/// 「どちらの形か」を自分で見分けることになる。実際、見分けていなかった 2 つが
/// 黙って壊れていた（プロジェクトの登録は Windows が解決できない root を作り、
/// エージェントのセッション一覧は名前が一致せず常に空になる）。
///
/// **名前を付けられない場所は `None`**（`/usr/bin` のように Git のインストール先へ
/// 写されるパス）。消費者はどちらも「現在地が分からない」枝を既に持っている。
#[tauri::command]
pub async fn pty_get_cwd(id: String, state: State<'_, PtyState>) -> Result<Option<String>, String> {
    let (cwd_arc, msys) = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let Some(session) = sessions.get(&id) else {
            return Ok(None);
        };
        (Arc::clone(&session.cwd), session.msys)
    };
    let cwd = cwd_arc.lock().map_err(|e| e.to_string())?.clone();
    // spawn 時の値はまだ Windows のパスなので、`/` で始まるものだけを直す。
    match cwd {
        Some(p) if msys && p.starts_with('/') => Ok(crate::types::msys_to_windows(&p)),
        other => Ok(other),
    }
}

#[tauri::command]
pub async fn pty_write(id: String, data: String, state: State<'_, PtyState>) -> Result<(), String> {
    // Clone the Arc so the sessions lock is released before the write.
    // This prevents a blocked write from deadlocking resize/kill.
    let writer = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions.get(&id).ok_or("Session not found")?;
        Arc::clone(&session.writer)
    };
    tokio::task::spawn_blocking(move || {
        let mut w = writer.lock().map_err(|e| e.to_string())?;
        // Write in chunks to avoid overwhelming ConPTY pipe buffer (typically 4KB on Windows).
        // Flushing after each chunk ensures data is pushed through before sending more.
        const CHUNK_SIZE: usize = 4096;
        for chunk in data.as_bytes().chunks(CHUNK_SIZE) {
            w.write_all(chunk).map_err(|e| e.to_string())?;
            w.flush().map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pty_resize(
    id: String,
    cols: u16,
    rows: u16,
    state: State<'_, PtyState>,
) -> Result<(), String> {
    let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = sessions.get(&id).ok_or("Session not found")?;
    session
        .master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Whether something other than the shell itself is running in this terminal
/// (#178). Used to confirm before closing a tab that would kill a running
/// process. Unknown sessions and probe failures report `false` so a broken
/// probe never blocks closing a tab.
#[tauri::command]
pub async fn pty_is_busy(id: String, state: State<'_, PtyState>) -> Result<bool, String> {
    let probe = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        match sessions.get(&id) {
            Some(session) => session.busy.clone(),
            None => return Ok(false),
        }
    };
    // WSL の判定は wsl.exe を起動するので、UI スレッドを塞がないよう逃がす
    tokio::task::spawn_blocking(move || probe.is_busy())
        .await
        .map_err(|e| e.to_string())
}

/// 渡したターミナルのそれぞれで、シェル以外のプロセスが動いているか（#741）。並びは `ids` と
/// 同じ。`pty_is_busy` と違い、**判定できなかったものを `Unknown` で分けて返す**（保持している
/// プロジェクトの一括解除が、判定できないプロジェクトを外さないため。理由は `busy.rs` の冒頭）。
///
/// セッションが無い id は `Idle`。セッションを消すのは `pty_kill` だけなので、無いものは
/// 既に終了させてあり、動いているプロセスを持たない。
#[tauri::command]
pub async fn pty_busy_states(
    ids: Vec<String>,
    state: State<'_, PtyState>,
) -> Result<Vec<BusyState>, String> {
    let probes: Vec<Option<BusyProbe>> = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        ids.iter()
            .map(|id| sessions.get(id).map(|s| s.busy.clone()))
            .collect()
    };
    // WSL の判定は wsl.exe を起動するので、UI スレッドを塞がないよう逃がす。
    tokio::task::spawn_blocking(move || {
        let known: Vec<BusyProbe> = probes.iter().flatten().cloned().collect();
        let mut states = busy::probe_states(&known).into_iter();
        probes
            .iter()
            .map(|p| match p {
                Some(_) => states.next().unwrap_or(BusyState::Unknown),
                None => BusyState::Idle,
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

/// How many terminals across *all* windows are running something (#178).
///
/// Used by the exit path, where every window's PTY dies at once and the
/// frontend asking for confirmation only knows its own tabs. Probes run
/// concurrently so several WSL terminals don't add up to a visible stall.
#[tauri::command]
pub async fn pty_busy_count(state: State<'_, PtyState>) -> Result<usize, String> {
    busy_count(&state).await
}

/// `pty_busy_count` の実体。コマンドを経ずに終了の判断をする経路（トレイの「終了」）も呼ぶ。
/// バックグラウンドのセッションに画面をつないだだけのもの（#809）は数えない（終わらせても
/// セッションは止まらない。フロントの `isProbeableTerminal` と同じ扱い）。
pub async fn busy_count(state: &PtyState) -> Result<usize, String> {
    let probes: Vec<BusyProbe> = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions
            .values()
            .filter(|s| s.attach_id.is_none())
            .map(|s| s.busy.clone())
            .collect()
    };
    tokio::task::spawn_blocking(move || busy::count_busy(&probes))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pty_kill(id: String, state: State<'_, PtyState>) -> Result<(), String> {
    let mut sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    sessions.remove(&id);
    Ok(())
}

/// 出力を送るのをやめて預かり始める（#469。別のウィンドウへ移す前に移動元が呼ぶ）。
///
/// **id ごとに `pty_held` を送る。** これより前の出力は全部その印より先に届くので、
/// 移動元は印を受けてから画面を書き出せば取りこぼさない（順序の保証は `emit_output`）。
/// 無い id にも印は送る（待っている側を止めないため。シェルが終わったタブがそれに当たる）。
#[tauri::command]
pub async fn pty_hold(
    ids: Vec<String>,
    app: AppHandle,
    state: State<'_, PtyState>,
) -> Result<(), String> {
    let slots: Vec<(String, Option<Arc<HoldSlot>>)> = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        ids.into_iter()
            .map(|id| {
                let slot = sessions.get(&id).map(|s| Arc::clone(&s.hold));
                (id, slot)
            })
            .collect()
    };
    for (id, slot) in slots {
        // ロックは emit のあとまで握る（判定と emit を続けて行う。`emit_output` の doc）。
        let mut guard = slot.as_deref().map(lock_hold);
        if let Some(held) = guard.as_mut() {
            held.get_or_insert_with(Held::default);
        }
        let _ = app.emit("pty_held", &id);
    }
    Ok(())
}

/// 預かっていた出力を流して、送るのを再開する（#469）。移動先が受け口を登録してから呼ぶ。
/// 移動に失敗したときは移動元が呼んで元へ戻す。預かっていなければ何もしない。
#[tauri::command]
pub async fn pty_resume(
    id: String,
    app: AppHandle,
    state: State<'_, PtyState>,
) -> Result<(), String> {
    let hold = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        match sessions.get(&id) {
            Some(session) => Arc::clone(&session.hold),
            None => return Ok(()),
        }
    };
    // 流し終えるまでロックを握る（`emit_output` と同じ理由。あいだに届いた出力が先に出ない）。
    let mut slot = lock_hold(&hold);
    if let Some(held) = slot.take() {
        if !held.data.is_empty() {
            let _ = app.emit(
                "pty_output",
                PtyOutputPayload {
                    id: &id,
                    data: &held.data,
                },
            );
        }
        if let Some(code) = held.exit {
            let _ = app.emit("pty_exit", PtyExitPayload { id: &id, code });
        }
    }
    Ok(())
}

/// ターミナルの持ち主のウィンドウを付け替える（#469）。
///
/// 持ち主は 2 つのことを決める: ウィンドウを閉じたときに一緒に止めるか
/// （`cleanup_for_window`）と、エージェントの知らせをどのウィンドウへ届けるか
/// （`window_for_pty`）。付け替えないと、移動元を閉じた瞬間に移した先のシェルが止まる。
pub fn reassign_window(state: &PtyState, ids: &[String], label: &str) {
    let Ok(mut sessions) = state.sessions.lock() else {
        return;
    };
    for id in ids {
        if let Some(session) = sessions.get_mut(id) {
            session.window_label = label.to_owned();
        }
    }
}

/// そのターミナルを持つウィンドウのラベル（#265）。
///
/// エージェントの hook は `PIKE_PTY_ID` しか知らないので、通知を届ける先はここで引く。
/// **無いのは普通に起きる**（タブを閉じた直後、別のインスタンスのターミナルから届いた）。
pub fn window_for_pty(state: &PtyState, id: &str) -> Option<String> {
    let sessions = state.sessions.lock().ok()?;
    sessions.get(id).map(|s| s.window_label.clone())
}

/// バックグラウンドのセッション `job`（`calling_job` が添えたもの。無ければ `None`）の画面を
/// つないでいるターミナル（#809）。シェルが終わったものは除く（切り離したあと）。
/// **`PIKE_PTY_ID` で呼び出し元を決める経路は、先にこれを引く**（エージェントの知らせ・
/// `pike run`・`pike <パス>`）。
pub fn attached_terminal(app: &AppHandle, job: Option<&str>) -> Option<String> {
    use tauri::Manager;
    let job = job?;
    let state = app.try_state::<PtyState>()?;
    let sessions = state.sessions.lock().ok()?;
    sessions
        .iter()
        .find(|(_, s)| s.attach_id.as_deref() == Some(job) && !s.exited.load(Ordering::SeqCst))
        .map(|(id, _)| id.clone())
}

/// Remove all PTY sessions belonging to a specific window.
///
/// Explicitly calls `killer.kill()` on each removed session before dropping it.
/// `PtySession::drop` also kills, but doing it here makes the intent clear and
/// decouples cleanup correctness from field declaration order.
pub fn cleanup_for_window(state: &PtyState, label: &str) {
    let mut sessions = match state.sessions.lock() {
        Ok(g) => g,
        // Poisoned mutex: a previous holder panicked. Recover the inner map so
        // we still tear down children rather than leaving them orphaned.
        Err(poisoned) => poisoned.into_inner(),
    };
    sessions.retain(|_, session| {
        if session.window_label == label {
            let _ = session.killer.kill();
            false
        } else {
            true
        }
    });
}

/// Scan `text` for OSC 7 sequences (`\x1b]7;file://host/path\x07`) and update
/// the shared CWD when found.  `in_osc7` and `osc_buf` carry state across calls
/// to handle sequences split across read boundaries.
///
/// Known limitation: the 4-byte prefix `\x1b]7;` must appear within a single
/// chunk.  If a read boundary splits the prefix (e.g., chunk ends with `\x1b]`),
/// the sequence will be missed.  In practice this is extremely unlikely with
/// 4096-byte reads.
fn extract_osc7(
    text: &str,
    in_osc7: &mut bool,
    osc_buf: &mut Vec<u8>,
    shared_cwd: &Arc<Mutex<Option<String>>>,
) {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if *in_osc7 {
            // Look for terminator: BEL (\x07) or ST (\x1b\\)
            let is_bel = bytes[i] == 0x07;
            let is_st = bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\';
            if is_bel || is_st {
                if let Some(path) = parse_osc7_url(osc_buf)
                    && let Ok(mut cwd) = shared_cwd.lock()
                {
                    *cwd = Some(path);
                }
                osc_buf.clear();
                *in_osc7 = false;
                if is_st {
                    i += 1; // skip the backslash
                }
            } else {
                osc_buf.push(bytes[i]);
                if osc_buf.len() > 4096 {
                    // Runaway sequence — abort
                    osc_buf.clear();
                    *in_osc7 = false;
                }
            }
        } else if bytes[i] == 0x1b
            && i + 3 < bytes.len()
            && bytes[i + 1] == b']'
            && bytes[i + 2] == b'7'
            && bytes[i + 3] == b';'
        {
            *in_osc7 = true;
            osc_buf.clear();
            i += 3; // skip `]7;`, the loop increment handles the `;`
        }
        i += 1;
    }
}

/// Parse an OSC 7 URL payload like `file://hostname/path` and return the path.
fn parse_osc7_url(buf: &[u8]) -> Option<String> {
    let s = std::str::from_utf8(buf).ok()?;
    // Format: file://hostname/path  or  file:///path
    let rest = s.strip_prefix("file://")?;
    // Skip hostname (everything up to the first `/` after `//`)
    let slash_pos = rest.find('/')?;
    let path = &rest[slash_pos..];
    Some(percent_decode_str(path).decode_utf8_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::{BusyProbe, job_of_dir, live_wsl_distros};

    /// Windows と WSL のどちらの形からも、末尾の id だけを取る（#809）。
    #[test]
    fn reads_the_job_id_from_its_directory() {
        let id = Some("e93b781e".to_owned());
        assert_eq!(job_of_dir(r"C:\Users\me\.claude\jobs\e93b781e"), id);
        assert_eq!(job_of_dir("/home/me/.claude/jobs/e93b781e/"), id);
        assert_eq!(job_of_dir(""), None);
        assert_eq!(job_of_dir("/home/me/jobs/a|b"), None);
    }

    fn wsl(distro: &str) -> BusyProbe {
        BusyProbe::Wsl {
            distro: Some(distro.to_owned()),
            marker: String::new(),
        }
    }

    /// 終わったターミナル（ピン留めで残したタブ）の distro は数えない。数えると、止まった distro を
    /// 一覧のポーリングが UNC 越しに読んで起こし続ける（#633）。
    #[test]
    fn exited_terminals_do_not_keep_a_distro_listed() {
        let ubuntu = wsl("Ubuntu");
        let debian = wsl("Debian");
        let terminals = [(&ubuntu, false), (&debian, true)];
        assert_eq!(live_wsl_distros(terminals.into_iter()), vec!["Ubuntu"]);
    }

    /// 同じ distro の綴り違いは 1 つに畳み、名前の無いもの（既定の distro）とホストは数えない。
    #[test]
    fn folds_case_and_skips_unnamed_and_host() {
        let a = wsl("Ubuntu");
        let b = wsl("ubuntu");
        let unnamed = BusyProbe::Wsl {
            distro: None,
            marker: String::new(),
        };
        let host = BusyProbe::Unavailable;
        let terminals = [(&a, false), (&b, false), (&unnamed, false), (&host, false)];
        assert_eq!(live_wsl_distros(terminals.into_iter()), vec!["Ubuntu"]);
    }
}
