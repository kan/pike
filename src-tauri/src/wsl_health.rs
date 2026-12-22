//! WSL が固まったことの検出と、`wsl --shutdown` での再起動（#769）。
//!
//! WSL が応答しなくなると、Pike の中の `wsl.exe` は全部黙って待つだけになり、画面には何も
//! 出ない。ここは「固まっているらしい」をフロントへ知らせ、頼まれたら再起動する。**聞くか
//! どうかと、再起動のあとに画面を取り直す段取りはフロント**（`composables/useWslRecovery.ts`）。
//!
//! ## 時間切れだけで固まったと言わない
//!
//! `gh` やネットワーク越しの git は、WSL が健康でも時間切れになる。時間切れ（[`suspect`]）は
//! 疑うきっかけにとどめ、何もしない `true` を別に走らせて（[`probe`]）、それも返らなかった
//! ときだけ知らせる。**`true` の終了コードは見ない**（distro が無い、などの失敗も
//! 「WSL は応答している」の証拠になる）。人の操作や回線を待つ git は、きっかけにもしない
//! （`types.rs` の `spawn_unwatched`）。
//!
//! ## `true` が 1 回返らないだけでも固まったと言わない（#791）
//!
//! WSL は `true` も返せないまま 2 分近く止まり、そのあと自分で戻ることがある（実測。
//! 1 回 15 秒で判定していた v0.81.0 のログに、続けて失敗したあと止んだ記録が何度もある）。
//! CPU の負荷（96 プロセスで 1 秒）や、Windows の `ssh.exe` の待ち（変わらず 0.3 秒）では
//! `true` はほとんど遅れない。疑わしいのはメモリ不足だが、確かめてはいない。再起動すると
//! 動いているものを全部失うので、[`PROBE_ATTEMPTS`] 回続けて返らないときだけ知らせる。
//!
//! ## 自前のスレッドで走らせる
//!
//! コマンドは同期の `fn` で、すぐ `std::thread` へ渡して戻る。固まっているあいだは `wsl.exe`
//! を待つ処理がワーカーを塞いでいることがあり、`async` のコマンドにすると、復帰のための処理が
//! その後ろに並ぶ。答えは全ウィンドウへのイベントで返す。

use std::collections::BTreeSet;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::types::{decode_console_output, is_timeout, silent_command, spawn_with_timeout};

/// 応答確認 1 回の待ち時間。遅いだけで返ってくるもの（止まっている distro の起動はふつう数秒）を
/// 待ちきれる長さにする。
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
/// 続けて何回返らなければ固まったとみなすか。`PROBE_TIMEOUT` と掛けた 3 分は、自分で戻った
/// 停止の実測の最長（約 2 分）より長く取ってある。
const PROBE_ATTEMPTS: u32 = 6;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(30);
/// 再起動したあと、distro が最初に応答するまでの待ち時間。
const BOOT_TIMEOUT: Duration = Duration::from_secs(90);

type Sink = Box<dyn Fn(&str, serde_json::Value) + Send + Sync>;

/// イベントの送り口（`init` が入れる）。
///
/// **`AppHandle` を直に持たないこと。** [`suspect`] は `types.rs` の実行の共通部から呼ばれるので、
/// ここから `AppHandle` に届くと、ユニットテストの exe まで Tauri の GUI をリンクする。
/// マニフェストの無いテストの exe は comctl32 の `TaskDialogIndirect` を解決できず、
/// 起動した時点で `STATUS_ENTRYPOINT_NOT_FOUND` で落ちる。
static SINK: OnceLock<Sink> = OnceLock::new();
/// 応答を確かめている途中の distro。時間切れはまとめて届くので、確認は distro ごとに同時に
/// 1 本だけにする。**全体で 1 本にしないこと**: 片方の distro だけが固まっているとき、
/// もう片方を確かめているあいだに届いた知らせを捨ててしまう。
static PROBING: Mutex<BTreeSet<Option<String>>> = Mutex::new(BTreeSet::new());
/// 再起動の途中か。複数のウィンドウから頼まれても 1 回だけ走らせる。
static RESTARTING: AtomicBool = AtomicBool::new(false);

#[derive(Serialize)]
struct UnresponsivePayload {
    distro: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "phase")]
enum RestartPayload {
    /// これから止める。WSL のターミナルは、このあと終了の知らせが届く。
    Started,
    /// 止め終えた。`error` は、止めたあと distro が応答しなかった理由。**止まった以上、
    /// ターミナルは開き直す**ので `Failed` と分ける（確かめた distro だけが壊れていて、
    /// ほかの distro は動くことがある）。
    Done { error: Option<String> },
    /// 止められなかった。
    Failed { error: String },
}

pub fn init(app: &AppHandle) {
    let app = app.clone();
    let _ = SINK.set(Box::new(move |event, payload| {
        let _ = app.emit(event, payload);
    }));
}

/// `wsl.exe` を起こすコマンドなら、その distro（`-d` が無ければ `Some(None)` ＝既定の distro）。
pub fn target_of(cmd: &Command) -> Option<Option<String>> {
    if cmd.get_program() != "wsl.exe" {
        return None;
    }
    let mut args = cmd.get_args();
    let distro = (args.next().is_some_and(|a| a == "-d"))
        .then(|| args.next().map(|d| d.to_string_lossy().into_owned()))
        .flatten();
    Some(distro)
}

/// 固まっているかを別のスレッドで確かめ、応答が無ければ `wsl_unresponsive` を送る。待たない。
/// `types::wait_with_timeout` が時間切れのたびに呼ぶ。`trigger` は疑ったきっかけで、ログに残す
/// （コマンドの引数やパスは入れない）。
pub fn suspect(distro: Option<String>, trigger: &str) {
    // 再起動の途中に時間切れになるのは当たり前なので、疑わない。
    if !cfg!(windows) || RESTARTING.load(Ordering::SeqCst) || !probing().insert(distro.clone()) {
        return;
    }
    log::info!("[wsl] checking (trigger: {trigger})");
    std::thread::spawn(move || {
        let started = Instant::now();
        // 再起動が始まったら、残りの回数を待たずにやめる。
        let responsive = responds(PROBE_ATTEMPTS, || {
            RESTARTING.load(Ordering::SeqCst) || probe(distro.as_deref())
        });
        probing().remove(&distro);
        let ms = started.elapsed().as_millis();
        if RESTARTING.load(Ordering::SeqCst) {
            return;
        }
        if responsive {
            log::info!("[wsl] responded after {ms}ms");
            return;
        }
        log::warn!("[wsl] no response in {ms}ms ({PROBE_ATTEMPTS} attempts)");
        emit("wsl_unresponsive", UnresponsivePayload { distro });
    });
}

/// `attempts` 回までに 1 回でも返事が来たか。来た時点でやめる。
fn responds(attempts: u32, mut probe: impl FnMut() -> bool) -> bool {
    (0..attempts).any(|_| probe())
}

fn probing() -> MutexGuard<'static, BTreeSet<Option<String>>> {
    PROBING.lock().unwrap_or_else(PoisonError::into_inner)
}

/// distro の中で `true` を走らせるコマンド。
///
/// ここと下の `--shutdown` の時間切れも [`suspect`] を呼ぶが、`PROBING` に同じ distro が
/// 入っているか `RESTARTING` が立っているあいだなので、次の確認は始まらない。
fn true_command(distro: Option<&str>) -> Command {
    let mut cmd = wsl_command();
    if let Some(d) = distro {
        cmd.arg("-d").arg(d);
    }
    cmd.args(["-e", "true"]);
    cmd
}

/// `wsl.exe` 自身の文言は既定で UTF-16 なので、UTF-8 で出させる（失敗の理由を見せるため）。
fn wsl_command() -> Command {
    let mut cmd = silent_command("wsl.exe");
    cmd.env("WSL_UTF8", "1");
    cmd
}

/// 待ち時間の中で返事が来たか。起こせなかったとき（WSL が入っていない）は固まりではない。
fn probe(distro: Option<&str>) -> bool {
    match spawn_with_timeout(true_command(distro), "wsl probe", PROBE_TIMEOUT) {
        Ok(_) => true,
        Err(e) => !is_timeout(&e),
    }
}

fn run(cmd: Command, label: &str, timeout: Duration) -> Result<(), String> {
    let out = spawn_with_timeout(cmd, label, timeout)?;
    if out.status.success() {
        return Ok(());
    }
    // `wsl.exe` は失敗の理由を stdout に書くことがある。
    let stderr = decode_console_output(out.stderr);
    let stdout = decode_console_output(out.stdout);
    let detail = [stderr.trim(), stdout.trim()]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or("unknown error")
        .to_owned();
    Err(format!("{label}: {detail}"))
}

fn shutdown_and_boot(distro: Option<&str>) -> RestartPayload {
    let shutdown = |force: bool| {
        let mut cmd = wsl_command();
        cmd.arg("--shutdown");
        if force {
            cmd.arg("--force");
        }
        run(cmd, "wsl --shutdown", SHUTDOWN_TIMEOUT)
    };
    // 固まり方によっては通常の停止も返らない。`--force` を知らない古い WSL では 2 回目も
    // 失敗するので、見せるのは 1 回目の理由にする。
    if let Err(error) = shutdown(false) {
        log::warn!("[wsl] {error}; retrying with --force");
        if shutdown(true).is_err() {
            return RestartPayload::Failed { error };
        }
    }
    let error = run(true_command(distro), "wsl start", BOOT_TIMEOUT).err();
    RestartPayload::Done { error }
}

fn emit<P: Serialize>(event: &str, payload: P) {
    if let (Some(send), Ok(value)) = (SINK.get(), serde_json::to_value(payload)) {
        send(event, value);
    }
}

/// 固まっているかを確かめる（ターミナルが何も出さないときにフロントが頼む）。
/// 応答が無ければ `wsl_unresponsive` が届く。前に固まったと知らせたものの確かめ直しにも使うが、
/// 回数は減らさない（知らせから何時間も経っていて、別の一時的な停止に当たることがある）。
#[tauri::command]
pub fn wsl_check(distro: Option<String>) {
    suspect(distro, "frontend");
}

/// `wsl --shutdown` で止め、`distro` が応答するまで待つ。**全部の distro が止まる**ので、
/// 利用者の承諾を得てから呼ぶ。経過は `wsl_restart` で全ウィンドウへ送る。
#[tauri::command]
pub fn wsl_restart(distro: Option<String>) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("WSL is only available on Windows".to_owned());
    }
    if RESTARTING.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    std::thread::spawn(move || {
        log::info!("[wsl] restarting");
        emit("wsl_restart", RestartPayload::Started);
        let payload = shutdown_and_boot(distro.as_deref());
        RESTARTING.store(false, Ordering::SeqCst);
        log::info!("[wsl] restart finished: {payload:?}");
        emit("wsl_restart", payload);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::ShellConfig;

    #[test]
    fn finds_the_distro_of_a_wsl_command() {
        let wsl = ShellConfig::Wsl {
            distro: "Ubuntu (dev)".to_owned(),
        };
        assert_eq!(
            target_of(&wsl.command("git", &["status"])),
            Some(Some("Ubuntu (dev)".to_owned()))
        );
        // `-d` が先頭に無ければ既定の distro。後ろの `-d` はコマンドの引数なので拾わない。
        let mut default = Command::new("wsl.exe");
        default.args(["-e", "ls", "-d", "x"]);
        assert_eq!(target_of(&default), Some(None));
        assert_eq!(target_of(&Command::new("git")), None);
    }

    #[test]
    fn one_answer_is_enough_to_be_responsive() {
        let run = |answers: &[bool]| {
            let mut calls = 0;
            let ok = responds(3, || {
                calls += 1;
                answers[calls - 1]
            });
            (ok, calls)
        };
        assert_eq!(run(&[true]), (true, 1));
        assert_eq!(run(&[false, false, true]), (true, 3));
        assert_eq!(run(&[false, false, false]), (false, 3));
    }

    /// フロントの `WslRestartPayload`（`useWslRecovery.ts`）が前提にしている形。
    #[test]
    fn restart_payload_is_tagged_by_phase() {
        let json = |p: RestartPayload| serde_json::to_string(&p).unwrap();
        assert_eq!(json(RestartPayload::Started), r#"{"phase":"started"}"#);
        assert_eq!(
            json(RestartPayload::Done { error: None }),
            r#"{"phase":"done","error":null}"#
        );
        assert_eq!(
            json(RestartPayload::Failed {
                error: "x".to_owned()
            }),
            r#"{"phase":"failed","error":"x"}"#
        );
    }
}
