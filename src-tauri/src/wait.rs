use std::collections::HashMap;
use std::sync::Mutex;
use tauri::State;

const EVENT_DONE_PREFIX: &str = "pike-wait-done-";
const EVENT_ABORT_PREFIX: &str = "pike-wait-abort-";

/// Matches `WMCOPYDATA_SINGLE_INSTANCE_DATA` in tauri-plugin-single-instance.
#[cfg(windows)]
const COPYDATA_SINGLE_INSTANCE: usize = 1542;

/// Suffix conventions from tauri-plugin-single-instance (appended to the app identifier):
///   -sim  = single-instance mutex
///   -sic  = single-instance window class
///   -siw  = single-instance window name
/// これらは single-instance の Windows 実装（WM_COPYDATA + 名前付きミューテックス）
/// にしか出てこない。非 Windows ではプラグインが別の仕組みを使うので参照されない。
#[cfg(windows)]
const SI_MUTEX_SUFFIX: &str = "-sim";
#[cfg(windows)]
const SI_CLASS_SUFFIX: &str = "-sic";
#[cfg(windows)]
const SI_WINDOW_SUFFIX: &str = "-siw";

/// single-instance の名前に使う identifier。正本は `types::app_identifier`。
#[cfg(windows)]
use crate::types::app_identifier as app_id;

pub struct WaitEntry {
    /// Normalized file path the editor tab uses
    path: String,
    /// Label of the window that hosts the tab
    window: String,
}

pub struct WaitState {
    /// Maps wait_id → waiting entry
    pub active: Mutex<HashMap<String, WaitEntry>>,
}

pub fn extract_wait_id(args: &[String]) -> Option<String> {
    args.iter()
        .find_map(|a| a.strip_prefix("--wait-id=").map(|s| s.to_owned()))
}

pub fn register(state: &WaitState, wait_id: String, path: &str, window: &str) {
    let norm = crate::normalize_path(path);
    log::debug!("[wait] register: wait_id={wait_id}, norm={norm:?}, window={window}");
    if let Ok(mut active) = state.active.lock() {
        active.insert(
            wait_id,
            WaitEntry {
                path: norm,
                window: window.to_owned(),
            },
        );
    }
}

/// Abort the waiters owned by `window` (its editor tab can no longer be
/// closed normally). Waits hosted by other windows are unaffected — global
/// terminal windows come and go and must not release a pending GIT_EDITOR.
pub fn signal_abort_for_window(state: &WaitState, window: &str) {
    let ids: Vec<String> = if let Ok(mut active) = state.active.lock() {
        let ids: Vec<String> = active
            .iter()
            .filter(|(_, e)| e.window == window)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &ids {
            active.remove(id);
        }
        ids
    } else {
        return;
    };
    for id in &ids {
        signal_event(&format!("{EVENT_ABORT_PREFIX}{id}"));
    }
}

/// Release a single --wait CLI that never got a wait registration
/// (e.g. `pike --wait` with no file argument — nothing to wait on).
pub fn signal_abort(wait_id: &str) {
    signal_event(&format!("{EVENT_ABORT_PREFIX}{wait_id}"));
}

/// 渡したパスのうち、`--wait` の呼び出し元がそのタブを閉じるのを待っているもの（#741）。
/// **渡された綴りのまま返す**（正規化した形で返すと、フロントのタブのパスと一致しない）。
/// **解放はしない**（読むだけ）。
///
/// 保持しているプロジェクトの一括解除が、待たれているタブを持つプロジェクトを外さないために
/// 使う。タブを閉じると呼び出し元（`git commit` など）が、書き終える前に解放される。
#[tauri::command]
pub fn wait_paths_waiting(paths: Vec<String>, state: State<'_, WaitState>) -> Vec<String> {
    let Ok(active) = state.active.lock() else {
        // 読めなければ全部「待たれている」と答える。外す側を止めるほうが安全なため。
        return paths;
    };
    paths
        .into_iter()
        .filter(|p| {
            let norm = crate::normalize_path(p);
            active.values().any(|e| e.path == norm)
        })
        .collect()
}

/// Returns true if any wait_ids were signaled.
#[tauri::command]
pub fn wait_signal_by_path(path: String, state: State<'_, WaitState>) -> bool {
    let norm = crate::normalize_path(&path);
    let ids: Vec<String> = if let Ok(mut active) = state.active.lock() {
        let matched: Vec<String> = active
            .iter()
            .filter(|(_, e)| e.path == norm)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &matched {
            active.remove(id);
        }
        matched
    } else {
        return false;
    };
    for id in &ids {
        signal_event(&format!("{EVENT_DONE_PREFIX}{id}"));
    }
    !ids.is_empty()
}

// --- Windows-specific implementation ---

#[cfg(windows)]
fn signal_event(name: &str) {
    use windows::Win32::System::Threading::{EVENT_MODIFY_STATE, OpenEventW, SetEvent};
    use windows::core::HSTRING;

    unsafe {
        let hname = HSTRING::from(name);
        if let Ok(handle) = OpenEventW(EVENT_MODIFY_STATE, false, &hname) {
            let _ = SetEvent(handle);
            let _ = windows::Win32::Foundation::CloseHandle(handle);
        }
    }
}

#[cfg(not(windows))]
fn signal_event(_name: &str) {}

/// Probe the single-instance mutex to determine whether another Pike instance
/// is already running. Creates+closes the mutex; safe to call multiple times
/// from the same (second) process.
#[cfg(windows)]
fn is_second_instance() -> bool {
    let mutex_name = encode_wide(&format!("{}{SI_MUTEX_SUFFIX}", app_id()));
    unsafe {
        use windows::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError};
        use windows::Win32::System::Threading::CreateMutexW;

        let handle = CreateMutexW(None, true, windows::core::PCWSTR(mutex_name.as_ptr()));
        let already = GetLastError() == ERROR_ALREADY_EXISTS;
        if let Ok(h) = handle {
            let _ = CloseHandle(h);
        }
        already
    }
}

/// If pike CLI was invoked from inside a Pike terminal (PIKE_WINDOW_LABEL set
/// by pty_spawn) and another Pike instance is already running, forward the args
/// with `--from-window=<label>` appended, then exit. Returns immediately if not
/// applicable, letting normal flow proceed.
///
/// Skips when `--wait` is present (handled by `try_wait_and_exit`) or when
/// argv has no meaningful payload (no point routing an empty action).
#[cfg(windows)]
pub fn try_forward_pty_origin_and_exit() {
    let label = match std::env::var("PIKE_WINDOW_LABEL") {
        Ok(s) if !s.is_empty() => s,
        _ => return,
    };

    let args: Vec<String> = std::env::args().collect();

    if args.iter().any(|a| a == "--wait") {
        return;
    }

    let has_payload = args
        .iter()
        .skip(1)
        .any(|a| !crate::cli::is_internal_flag(a));
    if !has_payload {
        return;
    }

    if !is_second_instance() {
        return;
    }

    let mut augmented = args;
    augmented.push(format!("--from-window={label}"));
    // ターミナルの id も添える（#469）。ラベルは spawn 時の値なので、プロジェクトを別の
    // ウィンドウへ移したあとは古い。受け側は id から今の持ち主を引き、引けなければ
    // ラベルに落ちる（`cli::extract_from_pty` の doc）。
    if let Ok(pty_id) = std::env::var("PIKE_PTY_ID")
        && !pty_id.is_empty()
    {
        augmented.push(format!("--from-pty={pty_id}"));
    }
    // バックグラウンドのセッションからなら、その id も添える（#809。`pty::calling_job`）。
    if let Some(job) = crate::pty::calling_job() {
        augmented.push(format!("--from-job={job}"));
    }

    let cwd = std::env::current_dir()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();

    send_to_first_instance(&augmented, &cwd);
    std::process::exit(0);
}

#[cfg(not(windows))]
pub fn try_forward_pty_origin_and_exit() {}

/// Called early in main(), before the Tauri runtime.
/// If `--wait` is in args and an existing Pike instance is running,
/// this function sends the args to that instance, blocks until the
/// edit is complete, and then exits the process — it never returns.
#[cfg(windows)]
pub fn try_wait_and_exit() {
    let args: Vec<String> = std::env::args().collect();

    if !args.iter().any(|a| a == "--wait") {
        return;
    }

    if !is_second_instance() {
        return;
    }

    let wait_id = uuid::Uuid::new_v4().to_string();

    let done_name = format!("{EVENT_DONE_PREFIX}{wait_id}");
    let abort_name = format!("{EVENT_ABORT_PREFIX}{wait_id}");

    let (done_event, abort_event) = unsafe {
        use windows::Win32::System::Threading::CreateEventW;
        use windows::core::HSTRING;

        let done = CreateEventW(None, true, false, &HSTRING::from(&done_name))
            .expect("CreateEventW failed for done event");
        let abort = CreateEventW(None, true, false, &HSTRING::from(&abort_name))
            .expect("CreateEventW failed for abort event");
        (done, abort)
    };

    let rewritten: Vec<String> = args
        .iter()
        .map(|a| {
            if a == "--wait" {
                format!("--wait-id={wait_id}")
            } else {
                a.clone()
            }
        })
        .collect();

    let cwd = std::env::current_dir()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();

    send_to_first_instance(&rewritten, &cwd);

    let exit_code = unsafe {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{INFINITE, WaitForMultipleObjects};

        let handles = [done_event, abort_event];
        let result = WaitForMultipleObjects(&handles, false, INFINITE);

        let _ = CloseHandle(done_event);
        let _ = CloseHandle(abort_event);

        if result.0 == 0 { 0 } else { 1 }
    };

    std::process::exit(exit_code);
}

#[cfg(not(windows))]
pub fn try_wait_and_exit() {}

/// エージェントの hook からの通知を送るときの待ち時間（ミリ秒、#265）。
///
/// **`--wait` と違って返事を待ち続けない。** あちらは利用者が起こす稀な操作だが、通知の
/// hook は**ターンのたび**に走る。素の `SendMessageW` は受け側がメッセージを処理するまで
/// 戻らないので、Pike の UI スレッドが詰まっているあいだ（ジャンプリストの構築で実績が
/// ある。`jumplist/mod.rs`）、Claude Code のターンの終わりが hook のタイムアウトまで
/// 止まる。届かなかったときに失うのは通知 1 回だけなので、待たずに諦める。
///
/// **宛先が 2 つになっても（#333）これは合計の予算**。開発版とインストール版を同時に
/// 走らせているマシンでだけ倍待つ、という形にしない。
#[cfg(windows)]
const NOTICE_TIMEOUT_MS: u64 = 1000;

/// Send argv to the running instance the way the single-instance plugin does.
///
/// **宛先は自分のビルドだけ**（`app_id()`）。これは「二重起動した自分の argv を本体へ
/// 渡す」経路なので、もう一方のビルドへ渡すと、開いたファイルもウィンドウの復元も
/// 頼んでいない側で起きる。
#[cfg(windows)]
fn send_to_first_instance(args: &[String], cwd: &str) {
    send_copydata(app_id(), args, cwd, None);
}

/// `pike run` の合図を送る（#787、`run.rs`）。走っている Pike が見つからなければ `false`。
///
/// **宛先は自分のビルドだけ。** 呼び出し元のターミナルは、この exe の Pike が開いたもの。
/// 届いたかどうかはパイプにつないできたことで分かるので、ここは長く待たない。
#[cfg(windows)]
pub(crate) fn send_run_to_first_instance(args: &[String]) -> bool {
    const TIMEOUT_MS: u32 = 5000;
    send_copydata(app_id(), args, "", Some(TIMEOUT_MS))
}

/// 同じ経路で、返事を待たずに送る（#265）。hook プロセスは Tauri を起動しないので、
/// この WM_COPYDATA が走っている Pike へ届ける唯一の手段。
///
/// **こちらは両方のビルドへ送る（#333）。** 同梱の mod は、そのターミナルを開いた Pike の
/// exe を起こすが、WSL でそのパスを `/mnt/…` に直せないときは PATH の `pike.exe`
/// （インストール版）に落ちる（`register.ts`）。そのとき、**ターミナルを持っている Pike は
/// もう一方のビルドでありうる**。
///
/// **誤配は起きない。** 届け先は pty id（uuid）で決まるので、そのタブを持たない
/// インスタンスは黙って捨てる（`agent_hook::emit_notice`）。走っていないほうは
/// `FindWindowW` が空振りして即座に戻るので、片方だけのマシンでは往復も増えない。
///
/// **`NOTICE_TIMEOUT_MS` は 2 本の合計の予算**（1 本ごとではない）。あれが定めたのは
/// 「ターンの終わりを止めてよい上限」なので、宛先が 2 つになったからといって倍に
/// しない。1 本目で使い切ったら 2 本目は諦める（失うのは通知 1 回）。
///
/// **cwd は送らない。** 届け先は pty id で決まるので受け側が読まないうえ、hook プロセスの
/// cwd は WSL の native パスで、Windows 側では意味を持たない。
#[cfg(windows)]
pub(crate) fn send_notice_to_first_instance(args: &[String]) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(NOTICE_TIMEOUT_MS);
    for id in crate::types::app_identifiers() {
        let remaining = deadline
            .saturating_duration_since(std::time::Instant::now())
            .as_millis() as u32;
        if remaining == 0 {
            return;
        }
        send_copydata(id, args, "", Some(remaining));
    }
}

/// 戻り値は、宛先のウィンドウが見つかったか（受け取られたかではない）。
#[cfg(windows)]
fn send_copydata(identifier: &str, args: &[String], cwd: &str, timeout_ms: Option<u32>) -> bool {
    use windows::Win32::System::DataExchange::COPYDATASTRUCT;
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SMTO_ABORTIFHUNG, SendMessageTimeoutW, SendMessageW, WM_COPYDATA,
    };
    use windows::core::PCWSTR;

    let class_name = encode_wide(&format!("{identifier}{SI_CLASS_SUFFIX}"));
    let window_name = encode_wide(&format!("{identifier}{SI_WINDOW_SUFFIX}"));

    unsafe {
        let hwnd = match FindWindowW(PCWSTR(class_name.as_ptr()), PCWSTR(window_name.as_ptr())) {
            Ok(h) if !h.is_invalid() => h,
            _ => return false,
        };

        let data = format!("{cwd}|{}\0", args.join("|"));
        let bytes = data.as_bytes();

        let cds = COPYDATASTRUCT {
            dwData: COPYDATA_SINGLE_INSTANCE,
            cbData: bytes.len() as u32,
            lpData: bytes.as_ptr() as *mut std::ffi::c_void,
        };

        // `SendMessageW` は `Option` で受け、`SendMessageTimeoutW` は素の値で受ける
        // （windows クレート 0.62 のシグネチャの差）。
        let wparam = windows::Win32::Foundation::WPARAM(0);
        let lparam = windows::Win32::Foundation::LPARAM(&cds as *const _ as isize);
        match timeout_ms {
            // `SMTO_ABORTIFHUNG`: 受け側が既にハングしていると分かっているなら待たない。
            Some(ms) => {
                SendMessageTimeoutW(
                    hwnd,
                    WM_COPYDATA,
                    wparam,
                    lparam,
                    SMTO_ABORTIFHUNG,
                    ms,
                    None,
                );
            }
            None => {
                let _ = SendMessageW(hwnd, WM_COPYDATA, Some(wparam), Some(lparam));
            }
        }
    }
    true
}

/// 配送は WM_COPYDATA だけなので、非 Windows では届ける先が無い（#265 が Windows
/// 限定なのはこれが理由）。呼び出し側を `cfg` で割らずに済むよう、ここで何もしない。
#[cfg(not(windows))]
pub(crate) fn send_notice_to_first_instance(_args: &[String]) {}

/// `send_notice_to_first_instance` が実際に届けるか。送る側（同梱の mod、
/// `agent_mod::pty_env`）が、届け先の無い OS で `pike` を起こさないために読む。
pub(crate) const DELIVERS_NOTICES: bool = cfg!(windows);

#[cfg(windows)]
fn encode_wide(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}
