//! `pike run -- <コマンド>`（#787）。呼び出し元のターミナルと同じウィンドウに新しいタブを開き、
//! そこでコマンドを走らせ、終わるまで待って同じ終了コードで終わる。
//!
//! 使うのは主に coding agent（Claude Code の Bash ツールなど）。あちらが起こすコマンドには
//! 端末が無いので、パスワードや確認を聞くコマンドが動かない。Claude には同梱の mod の
//! スキル（`claude-mod/pike/skills/`）で知らせる。
//!
//! ## 名前付きパイプでやりとりする
//!
//! `--wait` の名前付きイベントは「終わった」しか運べず、WM_COPYDATA の引数は `|` 区切りなので
//! `|` を含むコマンドが壊れる。だから **WM_COPYDATA では合図（`run --run-id=<uuid>`）だけを送り、
//! 中身は CLI が作ったパイプに載せる**:
//!
//! 1. CLI が `\\.\pipe\pike-run-<uuid>` を作り、走っている Pike へ合図を送る
//! 2. Pike がつなぐ。**つながったことが「届いた」の証拠**で、来なければ CLI は待たずに失敗する
//! 3. CLI が依頼（`RunRequest`）を 1 行で送り、Pike は終わったときに結果（`RunResult`）を 1 行で返す
//!
//! Pike が途中で落ちるかウィンドウが閉じると、パイプが切れて CLI の待ちが解ける。
//!
//! ## コマンドの失敗と、`pike run` の失敗を分ける
//!
//! コマンドが終わったときは、その終了コードをそのまま返す。走らせられなかったときと結果が
//! 分からないときは `EXIT_NOT_RUN` と stderr の 1 行（`docker run` の 125 と同じ約束）。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::sync::Mutex;

const SUBCOMMAND: &str = "run";
const RUN_ID_FLAG: &str = "--run-id=";
/// `pike run` 自身の失敗を表す終了コード。
const EXIT_NOT_RUN: i32 = 125;

const USAGE: &str = "usage: pike run [--output] [--] <command> [args...]
Runs a command in a new terminal tab next to the calling Pike terminal, waits
for it, and exits with its exit code. A single argument is run as a shell
command line. --output prints the end of what the tab showed.
Exit code 125 means pike run itself failed (see stderr).";

/// CLI → Pike。
#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    /// 呼び出し元のターミナル（`PIKE_PTY_ID`）。開くウィンドウとシェルはここから決まる。
    pty_id: String,
    /// 呼び出し元がバックグラウンドのセッションなら、その id（#809。`pty::calling_job`）。
    #[serde(default)]
    job: Option<String>,
    /// CLI の現在地。WSL から呼ばれたときは UNC（`\\wsl.localhost\...`）で、シェルに合わせて
    /// 直すのはフロント（`usePikeRun.ts`）。
    cwd: String,
    args: Vec<String>,
    /// 画面に出た内容も返すか（`--output`）。
    output: bool,
}

/// 走らせられなかった、または結果が分からない理由。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunFailure {
    /// 呼び出し元のターミナルが見つからない。
    NoTerminal,
    /// 現在地をそのターミナルのシェルから名指しできない。
    Cwd,
    /// シェルを起こせなかった。
    Spawn,
    /// 終わる前にタブが閉じられた。
    Closed,
    /// 終わる前にタブが別のウィンドウへ移された（コマンドは続いている）。
    Moved,
}

impl RunFailure {
    fn message(self) -> &'static str {
        match self {
            Self::NoTerminal => "the calling terminal was not found in the running Pike",
            Self::Cwd => "the current directory cannot be opened from the calling terminal's shell",
            Self::Spawn => "the terminal tab could not start its shell",
            Self::Closed => "the tab was closed before the command finished",
            Self::Moved => {
                "the tab was moved to another window; the command is still running and its result is unknown"
            }
        }
    }
}

/// Pike → CLI。`failure` があれば `code` は読まない。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunResult {
    code: i32,
    output: Option<String>,
    failure: Option<RunFailure>,
}

/// フロントへ渡す依頼（`usePikeRun.ts`）。
#[cfg(windows)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunEvent {
    run_id: String,
    #[serde(flatten)]
    request: RunRequest,
}

struct RunEntry {
    /// 結果を書くパイプ。**落とすと CLI の待ちが解ける**。
    pipe: File,
    window: String,
}

/// 終わるのを待っている `pike run`（run id → 返事の書き先）。
#[derive(Default)]
pub struct RunState {
    active: Mutex<HashMap<String, RunEntry>>,
}

/// 打ち込む行に載せられない文字を含むか。コマンドはターミナルへの打鍵として流すので、改行は
/// そこで実行され、タブは補完を起こす。
fn has_control_char(args: &[String]) -> bool {
    args.iter().any(|a| a.chars().any(char::is_control))
}

/// `run` より後ろの引数を読む。`(--output があるか, コマンド)`。
fn parse(args: &[String]) -> Result<(bool, Vec<String>), String> {
    let mut output = false;
    let mut rest = args;
    while let Some((first, tail)) = rest.split_first() {
        match first.as_str() {
            "--" => {
                rest = tail;
                break;
            }
            "--output" => output = true,
            other if other.starts_with('-') => {
                return Err(format!("unknown option: {other}\n{USAGE}"));
            }
            _ => break,
        }
        rest = tail;
    }
    if rest.iter().all(|a| a.trim().is_empty()) {
        return Err(format!("no command given\n{USAGE}"));
    }
    if has_control_char(rest) {
        return Err(
            "the command contains a line break or another control character; put it in a script file and run that"
                .to_owned(),
        );
    }
    Ok((output, rest.to_vec()))
}

/// argv が `pike run ...` なら、走っている Pike に頼んで終わる（戻らない）。Tauri は起動しない。
///
/// **`wait::try_wait_and_exit` と `wait::try_forward_pty_origin_and_exit` より先に呼ぶこと。**
/// あちらは `run` をファイル名として転送し、後ろのコマンドに `--wait` があれば自分宛てと読む。
pub fn try_run_and_exit() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) != Some(SUBCOMMAND) {
        return;
    }
    if matches!(args.get(1).map(String::as_str), Some("--help" | "-h")) {
        println!("{USAGE}");
        std::process::exit(0);
    }
    let code = parse(&args[1..])
        .and_then(|(output, command)| request(command, output))
        .and_then(|result| match result.failure {
            Some(failure) => Err(failure.message().to_owned()),
            None => Ok(result),
        })
        .map_or_else(
            |message| {
                eprintln!("pike run: {message}");
                EXIT_NOT_RUN
            },
            |result| {
                if let Some(text) = result.output {
                    println!("{text}");
                }
                result.code
            },
        );
    std::process::exit(code);
}

#[cfg(not(windows))]
fn request(_command: Vec<String>, _output: bool) -> Result<RunResult, String> {
    Err("not supported on this OS yet (Windows and WSL only)".to_owned())
}

#[cfg(windows)]
fn pipe_name(run_id: &str) -> String {
    format!(r"\\.\pipe\pike-run-{run_id}")
}

/// Pike がパイプにつなぐのを待つ上限。つないだあとは、コマンドが終わるまで待ち続ける。
#[cfg(windows)]
const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

#[cfg(windows)]
fn request(command: Vec<String>, output: bool) -> Result<RunResult, String> {
    let pty_id = std::env::var("PIKE_PTY_ID")
        .ok()
        .filter(|id| !id.is_empty())
        .ok_or("this only works inside a Pike terminal")?;
    let cwd = std::env::current_dir()
        .map_err(|e| format!("cannot read the current directory: {e}"))?
        .to_string_lossy()
        .into_owned();
    let request = RunRequest {
        pty_id,
        job: crate::pty::calling_job(),
        cwd,
        args: command,
        output,
    };
    let run_id = uuid::Uuid::new_v4().to_string();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    runtime.block_on(async {
        // **合図より先に作る。** 後だと、Pike がつなぎに来たときにまだ無い。
        let server = tokio::net::windows::named_pipe::ServerOptions::new()
            .first_pipe_instance(true)
            .create(pipe_name(&run_id))
            .map_err(|e| format!("cannot create a pipe: {e}"))?;
        let signal = [
            "pike".to_owned(),
            SUBCOMMAND.to_owned(),
            format!("{RUN_ID_FLAG}{run_id}"),
        ];
        if !crate::wait::send_run_to_first_instance(&signal) {
            return Err("Pike is not running".to_owned());
        }
        exchange(server, &request).await
    })
}

#[cfg(windows)]
async fn exchange(
    server: tokio::net::windows::named_pipe::NamedPipeServer,
    request: &RunRequest,
) -> Result<RunResult, String> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    tokio::time::timeout(CONNECT_TIMEOUT, server.connect())
        .await
        .map_err(|_| "the running Pike did not answer".to_owned())?
        .map_err(|e| format!("cannot reach Pike: {e}"))?;
    let mut line = serde_json::to_string(request).map_err(|e| e.to_string())?;
    line.push('\n');
    let mut pipe = BufReader::new(server);
    pipe.write_all(line.as_bytes())
        .await
        .map_err(|e| format!("cannot reach Pike: {e}"))?;
    let mut reply = String::new();
    // Pike かウィンドウが先に終わると、読み取りの失敗か空の行で戻る。
    match pipe.read_line(&mut reply).await {
        Ok(n) if n > 0 => serde_json::from_str(&reply).map_err(|e| e.to_string()),
        _ => Err("Pike or its window closed before the command finished".to_owned()),
    }
}

// --- Pike 側 ---

/// `pike run` の合図なら受けて `true`。**CLI のアクションへ流さないこと**（`run` というファイルを
/// 開こうとする）。
pub fn try_handle(app: &tauri::AppHandle, args: &[String]) -> bool {
    if args.get(1).map(String::as_str) != Some(SUBCOMMAND) {
        return false;
    }
    // パイプの名前になるので、形を決めて受ける。
    let run_id = args
        .iter()
        .find_map(|a| a.strip_prefix(RUN_ID_FLAG))
        .and_then(|id| uuid::Uuid::parse_str(id).ok());
    if let Some(run_id) = run_id {
        let app = app.clone();
        // パイプの読み取りは相手を待つので、イベントループを塞がない。
        std::thread::spawn(move || accept(&app, &run_id.to_string()));
    }
    true
}

#[cfg(not(windows))]
fn accept(_app: &tauri::AppHandle, _run_id: &str) {}

/// CLI のパイプにつなぎ、依頼を読む。
#[cfg(windows)]
fn receive(run_id: &str) -> std::io::Result<(File, RunRequest)> {
    use std::io::BufRead;
    use std::os::windows::fs::OpenOptionsExt;

    /// パイプの相手（CLI）に、Pike の権限を借りさせない（SECURITY_IDENTIFICATION）。
    const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;

    let pipe = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .security_qos_flags(SECURITY_IDENTIFICATION)
        .open(pipe_name(run_id))?;
    let mut line = String::new();
    std::io::BufReader::new(&pipe).read_line(&mut line)?;
    let request = serde_json::from_str(&line)?;
    Ok((pipe, request))
}

#[cfg(windows)]
fn accept(app: &tauri::AppHandle, run_id: &str) {
    use tauri::{Emitter, Manager};

    let (mut pipe, mut request) = match receive(run_id) {
        Ok(received) => received,
        Err(e) => {
            log::warn!("[run] cannot read the request: {e}");
            return;
        }
    };
    // バックグラウンドのセッションは、画面をつないでいるタブの隣に開く。つないでいなければ、
    // 引き継いだ `PIKE_PTY_ID`（起動元のターミナル）のまま。
    if let Some(pty_id) = crate::pty::attached_terminal(app, request.job.as_deref()) {
        request.pty_id = pty_id;
    }
    let window = crate::agent_hook::window_of(app, &request.pty_id);
    let (Some(window), Some(state)) = (window, app.try_state::<RunState>()) else {
        reply(
            &mut pipe,
            &RunResult {
                failure: Some(RunFailure::NoTerminal),
                ..Default::default()
            },
        );
        return;
    };
    // **登録してから送る。** 逆だと、すぐ返ってきた結果の書き先が無い。
    if let Ok(mut active) = state.active.lock() {
        active.insert(
            run_id.to_owned(),
            RunEntry {
                pipe,
                window: window.clone(),
            },
        );
    }
    let event = RunEvent {
        run_id: run_id.to_owned(),
        request,
    };
    let _ = app.emit_to(window, "pike_run", event);
}

fn reply(pipe: &mut File, result: &RunResult) {
    let Ok(mut line) = serde_json::to_string(result) else {
        return;
    };
    line.push('\n');
    // 失敗するのは、CLI が先に終わっている（利用者が中断した）とき。伝える相手が居ない。
    let _ = pipe.write_all(line.as_bytes());
}

/// コマンドが終わった、または走らせられなかったことを、待っている CLI に返す。
#[tauri::command]
pub async fn run_finish(
    run_id: String,
    result: RunResult,
    state: tauri::State<'_, RunState>,
) -> Result<(), String> {
    let entry = state
        .active
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&run_id);
    if let Some(mut entry) = entry {
        reply(&mut entry.pipe, &result);
    }
    Ok(())
}

/// ウィンドウが無くなったら、そこで走らせていたぶんの待ちを解く（パイプを閉じる）。
pub fn drop_for_window(state: &RunState, window: &str) {
    if let Ok(mut active) = state.active.lock() {
        active.retain(|_, entry| entry.window != window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn parses_options_before_the_command_only() {
        assert_eq!(
            parse(&args(&["gh", "auth", "login"])),
            Ok((false, args(&["gh", "auth", "login"])))
        );
        assert_eq!(
            parse(&args(&["--output", "--", "ls", "--output"])),
            Ok((true, args(&["ls", "--output"])))
        );
        // コマンド自身の `--` は残す。
        assert_eq!(
            parse(&args(&["npm", "run", "x", "--", "-v"])),
            Ok((false, args(&["npm", "run", "x", "--", "-v"])))
        );
    }

    #[test]
    fn rejects_what_cannot_be_typed() {
        assert!(parse(&[]).is_err());
        assert!(parse(&args(&["--"])).is_err());
        assert!(parse(&args(&["--nope", "ls"])).is_err());
        assert!(parse(&args(&["echo", "a\nb"])).is_err());
        assert!(parse(&args(&["echo", "a\tb"])).is_err());
    }

    /// 依頼と結果がパイプを往復する（`|` と日本語を含むコマンドが壊れない）。
    #[cfg(windows)]
    #[tokio::test]
    async fn round_trip_over_the_pipe() {
        let run_id = uuid::Uuid::new_v4().to_string();
        let server = tokio::net::windows::named_pipe::ServerOptions::new()
            .create(pipe_name(&run_id))
            .unwrap();
        let sent = RunRequest {
            pty_id: "p".to_owned(),
            job: Some("e93b781e".to_owned()),
            cwd: r"C:\x".to_owned(),
            args: args(&["echo 日本語 | cat"]),
            output: true,
        };
        let expected = sent.clone();
        let pike = std::thread::spawn(move || {
            let (mut pipe, got) = receive(&run_id).unwrap();
            assert_eq!(got, expected);
            reply(
                &mut pipe,
                &RunResult {
                    code: 3,
                    output: Some("a\nb".to_owned()),
                    failure: None,
                },
            );
        });
        let result = exchange(server, &sent).await.unwrap();
        pike.join().unwrap();
        assert_eq!(result.code, 3);
        assert_eq!(result.output.as_deref(), Some("a\nb"));
    }

    /// 返事をせずにパイプを閉じると、待ちが解けて失敗になる。
    #[cfg(windows)]
    #[tokio::test]
    async fn a_dropped_pipe_releases_the_caller() {
        let run_id = uuid::Uuid::new_v4().to_string();
        let server = tokio::net::windows::named_pipe::ServerOptions::new()
            .create(pipe_name(&run_id))
            .unwrap();
        let sent = RunRequest {
            pty_id: "p".to_owned(),
            job: None,
            cwd: String::new(),
            args: args(&["x"]),
            output: false,
        };
        let pike = std::thread::spawn(move || drop(receive(&run_id).unwrap()));
        assert!(exchange(server, &sent).await.is_err());
        pike.join().unwrap();
    }
}
