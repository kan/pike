//! ターミナルで「シェル以外のプロセスが動いているか」の判定 (#178)。
//!
//! シェルの種類で見る場所が変わる。
//!
//! - Windows シェル (cmd / PowerShell / pwsh / Git Bash): シェルプロセスの
//!   子孫がいれば実行中。ConPTY の下でもアイドル時の子孫は 0 件になる
//! - WSL: Linux 側のプロセスは Windows のプロセスツリーに出てこない
//!   （wsl.exe の子には wslhost.exe / conhost.exe が常駐するため、ツリーを
//!   見ると常に実行中になってしまう）。代わりに spawn 時に注入した
//!   `PIKE_PTY_ID` が子孫へ継承されることを利用し、そのマーカーを持つ
//!   プロセスがシェル自身より多ければ実行中と見なす
//!
//! いずれも判定できなかった場合は「実行中ではない」を返す（fail open）。
//! 確認ダイアログは操作を止めるものなので、判定不能を理由に毎回止めるより
//! 従来どおり閉じられる方に倒す。
//!
//! **例外は保持しているプロジェクトの一括解除（#741）**で、こちらは `probe_states` で
//! 「判定できなかった」を分けて受け取る（`BusyState::Unknown`）。一括解除は利用者が 1 件ずつ
//! 確かめない操作なので、fail open のまま使うと動いているプロセスを黙って終了させうる。
//! **fail open の `is_busy` / `count_busy` を一括解除に使わないこと。**

use std::collections::HashSet;
use std::time::Duration;

/// spawn するシェルの種別。どちらの判定を使うかだけを表す。
///
/// **`Host` を OS ごとに割らないこと。** 「PTY 直下のシェルに子がいるか」という問いは
/// Windows でも macOS でも同じで、違うのは数え方（Toolhelp スナップショットか
/// `pgrep -P` か）だけ。これは*ホスト*の話なので `has_child` の中の `cfg` が答える。
/// 種別を割ると、どちらのホストでも 2 つの実装のうち片方が到達不能なスタブになり、
/// さらに「macOS で `Cmd` シェル」のような噛み合わない組み合わせが黙って
/// スタブへ落ちる（実際 `ProbeKind::Windows` はそうなっていた）。
pub enum ProbeKind {
    /// ホスト上で直に動くシェル（Windows 系・macOS / Linux のローカルシェル）。
    Host,
    /// None なら既定ディストロ。
    Wsl(Option<String>),
}

/// セッションごとの判定方法。spawn 時に確定する。
#[derive(Clone)]
pub enum BusyProbe {
    /// ホスト上のシェル。値は PTY の直下プロセス (シェル) の PID。
    HostTree { pid: u32 },
    /// WSL シェル。`distro` が None なら既定ディストロ。
    Wsl {
        distro: Option<String>,
        marker: String,
    },
    /// PID が取れなかった等で判定できない。
    Unavailable,
}

impl BusyProbe {
    /// spawn 直後のシェル PID と PTY id (WSL のマーカー) から作る。
    pub fn new(kind: ProbeKind, shell_pid: Option<u32>, pty_id: &str) -> Self {
        match kind {
            ProbeKind::Wsl(distro) => BusyProbe::Wsl {
                distro,
                marker: pty_id.to_owned(),
            },
            ProbeKind::Host => {
                shell_pid.map_or(BusyProbe::Unavailable, |pid| BusyProbe::HostTree { pid })
            }
        }
    }

    /// 単発の判定（fail open。判定できなければ偽）。`count_busy` と違いスナップショットを
    /// その場で取る。
    pub fn is_busy(&self) -> bool {
        probe_states(std::slice::from_ref(self))[0] == BusyState::Busy
    }
}

/// 判定の結果を 3 つに分けたもの（#741。一括解除が使う。理由はモジュール冒頭）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BusyState {
    /// シェル以外のプロセスが動いている。
    Busy,
    /// シェルだけ。
    Idle,
    /// 判定できなかった（プロセスの一覧を取れない・`wsl.exe` が答えない・PID が無い）。
    Unknown,
}

/// 渡した判定のそれぞれについて 3 値で答える（#741）。並びは `probes` と同じ。
/// **判定の実体はこれ 1 つ**で、fail open の `is_busy` / `count_busy` はこの上に載っている
/// （`Unknown` を「動いていない」と読むだけ）。2 本にすると、タブを閉じるときの確認と
/// 一括解除が同じターミナルに違う答えを出しうる。
///
/// **ホスト側のスナップショットは 1 回だけ取る**（1 件ずつ取ると、ターミナルの枚数だけ
/// プロセステーブルの走査 / `ps` の起動が走る）。WSL は distro ごとに `wsl.exe` が要るので
/// 並列に起こす。
pub fn probe_states(probes: &[BusyProbe]) -> Vec<BusyState> {
    let needs_host = probes
        .iter()
        .any(|p| matches!(p, BusyProbe::HostTree { .. }));
    let parents = if needs_host {
        parent_pids_checked()
    } else {
        None
    };

    std::thread::scope(|scope| {
        // **この `collect` を外さないこと**（`clippy::needless_collect` が外せと言う）。
        // 全部 spawn し終えてから join するから並列になるので、繋いで 1 本の iterator に
        // すると 1 つ起こしては待つ形になり、distro の数だけ直列で足し算される。
        let handles: Vec<_> = probes
            .iter()
            .map(|p| match p {
                BusyProbe::Wsl { distro, marker } => {
                    Some(scope.spawn(move || wsl_probe(distro.as_deref(), marker)))
                }
                _ => None,
            })
            .collect();
        probes
            .iter()
            .zip(handles)
            .map(|(p, handle)| match (p, handle) {
                (_, Some(h)) => h.join().unwrap_or(BusyState::Unknown),
                (BusyProbe::HostTree { pid }, None) => match &parents {
                    Some(set) if set.contains(pid) => BusyState::Busy,
                    Some(_) => BusyState::Idle,
                    None => BusyState::Unknown,
                },
                _ => BusyState::Unknown,
            })
            .collect()
    })
}

/// 何件が実行中か（fail open。判定できなかったものは数えない）。`is_busy` を N 回呼ばず、
/// `probe_states` でまとめて判定する。
pub fn count_busy(probes: &[BusyProbe]) -> usize {
    probe_states(probes)
        .iter()
        .filter(|s| **s == BusyState::Busy)
        .count()
}

/// 生きているプロセスの「親 PID」の集合。**1 回のスナップショットで全件に答える**のが
/// 要点で、`probe_states` はターミナルが何枚開いていてもこれを 1 度しか取らない。
///
/// 以前は判定 1 件につき 1 回、Windows は Toolhelp のプロセステーブル全走査、macOS は
/// `pgrep` の起動（＋見張りスレッド）を行っていた。`pty_busy_count` は終了時に全ウィンドウ
/// 分をまとめて呼ぶので、ターミナル N 枚で N 回になっていた。
///
/// 孫がいるなら子も必ずいるので、ツリーを降りずに直下だけ見れば「何か動いている」は
/// 判定できる。取れないときは `None`（`probe_states` が `Unknown` にする。#741）。
///
/// Windows の親 PID は親の終了後も更新されないため、死んだ親の PID が再利用されると
/// 無関係なプロセスを子と見なす可能性がある。判定対象のシェルは生存中で PID を
/// 再利用されないので、実害は「別の孤児プロセスがたまたま同じ PID を親に持つ」稀な
/// ケースに限られる。
#[cfg(windows)]
fn parent_pids_checked() -> Option<HashSet<u32>> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };

    let mut parents = HashSet::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let read = Process32FirstW(snapshot, &mut entry).is_ok();
        if read {
            loop {
                if entry.th32ParentProcessID != entry.th32ProcessID {
                    parents.insert(entry.th32ParentProcessID);
                }
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
        // 1 件も読めないスナップショットは取れなかったのと同じ（自分のプロセスは必ずいる）。
        read.then_some(parents)
    }
}

/// `parent_pids_checked` の macOS / Linux 版。`ps -Ao ppid=` は両方にあり、見出し無しで親 PID を
/// 1 行 1 つ出す。WSL 側のような環境変数マーカーが要らないのは、PID が同じ名前空間に
/// あるため。出力が空なら取れなかったものとする（`ps` 自身の行は必ず出る）。
#[cfg(not(windows))]
fn parent_pids_checked() -> Option<HashSet<u32>> {
    let out = probe_stdout(
        crate::types::silent_command("ps").args(["-Ao", "ppid="]),
        "ps busy probe",
    );
    let parents: HashSet<u32> = out
        .lines()
        .filter_map(|l| l.trim().parse::<u32>().ok())
        .filter(|ppid| *ppid > 0)
        .collect();
    (!parents.is_empty()).then_some(parents)
}

/// 判定用の子プロセスを起こし、stdout を返す。取れなければ空文字。
#[cfg(not(windows))]
fn probe_stdout(cmd: &mut std::process::Command, label: &'static str) -> String {
    let Ok(child) = cmd
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return String::new();
    };
    let pid = child.id();
    crate::types::wait_with_timeout(None, pid, PROBE_TIMEOUT, label, move || {
        child.wait_with_output()
    })
    .map(|out| crate::types::into_lossy_string(out.stdout))
    .unwrap_or_default()
}

/// 判定用の子プロセスを起こし、終了コードを返す。
///
/// タブを閉じる操作の途中で走るので、応答しないときは待たずに諦める。spawn 失敗も
/// タイムアウトも `None`（判定できなかった）。fail open に倒すかは呼び出し側が決める。
/// **タイムアウト値をここ 1 つに置く**（WSL 版とホスト版で別々に持つと、閉じる操作の
/// ブロック時間を調整したとき片方だけ変わる）。
fn probe_exit_code(cmd: &mut std::process::Command, label: &'static str) -> Option<i32> {
    let child = cmd
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let pid = child.id();
    // 上限が短く、WSL が混んでいるだけでも切れるので、固まったかの確認（#769）にはつなげない。
    crate::types::wait_with_timeout(None, pid, PROBE_TIMEOUT, label, move || {
        child.wait_with_output()
    })
    .ok()
    .and_then(|out| out.status.code())
}

/// 判定プロセスの待ち時間。タブを閉じる操作を人が待つので短く。
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// マーカーが `/proc/*/environ` 走査用のシェルスクリプトに埋め込んで安全か。
/// 実体は UUID なので、想定外の文字が混ざっていたら判定を諦める。
fn is_safe_marker(marker: &str) -> bool {
    !marker.is_empty()
        && marker.len() <= 64
        && marker
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// WSL のスクリプトが「シェルだけ」を表す終了コード。**1 にしないこと**: `wsl.exe` と
/// `bash` 自身の失敗（distro が無い・起動できない）も 1 などの非 0 で終わるので、
/// 「動いていない」と「判定できなかった」の区別が付かなくなる（#741）。
const WSL_IDLE_EXIT: i32 = 3;

/// マーカーを持つプロセスが 1 つも見つからなかったときの終了コード（#741）。シェル自身は
/// 必ず持っているはずなので、`grep -z` が使えない（BusyBox など）か、読めなかったことを表す。
const WSL_NO_SHELL_EXIT: i32 = 4;

/// WSL 側のシェルが子プロセスを持っているか。
///
/// 1. `/proc/*/environ` からマーカーを持つプロセスを探す（environ は NUL 区切りなので
///    `grep -z` で 1 エントリを完全一致させる）。シェル自身も必ず 1 つ数えられるので、
///    2 つ以上なら子孫がいる
/// 2. 1 つ（シェルだけ）なら、**そのシェルを親に持つプロセスがあるかも見る**（`status` の
///    `PPid`。誰でも読める）。`sudo` のように root で動くものは environ を読めず、`sudo` が
///    環境を消した子にはマーカーが無いので、1 だけでは「シェルだけ」に見える（#741 の
///    一括解除が `sudo apt upgrade` を止めうる）
/// 3. 1 つも見つからなければ判定できなかったことにする（`WSL_NO_SHELL_EXIT`）
fn wsl_probe(distro: Option<&str>, marker: &str) -> BusyState {
    if !is_safe_marker(marker) {
        return BusyState::Unknown;
    }
    let script = format!(
        "n=0; for p in /proc/[0-9]*; do grep -qz '^PIKE_PTY_ID={marker}$' \"$p/environ\" 2>/dev/null && {{ n=$((n+1)); sh=${{p#/proc/}}; }}; [ $n -gt 1 ] && exit 0; done; \
         [ $n -eq 0 ] && exit {WSL_NO_SHELL_EXIT}; \
         grep -qsx \"PPid:[[:space:]]*$sh\" /proc/[0-9]*/status && exit 0; \
         exit {WSL_IDLE_EXIT}"
    );

    let mut cmd = crate::types::silent_command("wsl.exe");
    if let Some(d) = distro {
        cmd.arg("-d").arg(d);
    }
    cmd.args(["-e", "bash", "-c", &script]);
    match probe_exit_code(&mut cmd, "wsl busy probe") {
        Some(0) => BusyState::Busy,
        Some(WSL_IDLE_EXIT) => BusyState::Idle,
        _ => BusyState::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_must_be_uuid_like() {
        assert!(is_safe_marker("2f1a9c4e-0b7d-4f11-9a3e-6c5d8e7f0a1b"));
        assert!(!is_safe_marker(""));
        assert!(!is_safe_marker("a'; rm -rf /; echo '"));
        assert!(!is_safe_marker("with space"));
        assert!(!is_safe_marker(&"x".repeat(65)));
    }

    /// 埋め込めないマーカーは判定しない。`is_busy` からは「実行中ではない」に見える（fail open）。
    #[test]
    fn unsafe_marker_is_unknown() {
        assert_eq!(wsl_probe(None, "bad marker"), BusyState::Unknown);
        let probe = BusyProbe::Wsl {
            distro: None,
            marker: "bad marker".into(),
        };
        assert!(!probe.is_busy());
    }

    /// PID の無い判定は、一括解除には「判定できなかった」と答える（#741）。
    #[test]
    fn unavailable_probe_is_unknown() {
        assert_eq!(
            probe_states(&[BusyProbe::Unavailable]),
            [BusyState::Unknown]
        );
    }

    /// ホストのシェル: 子を持たない PID は動いていない。並びは渡した順のまま返る。
    #[test]
    fn host_probe_without_children_is_idle() {
        // u32::MAX は実在しない PID なので、親として現れない。
        let states = probe_states(&[
            BusyProbe::Unavailable,
            BusyProbe::HostTree { pid: u32::MAX },
        ]);
        assert_eq!(states, [BusyState::Unknown, BusyState::Idle]);
    }

    /// 子を持つ PID（スナップショットに親として現れるもの）は動いている。
    #[test]
    fn host_probe_with_children_is_busy() {
        let parents = parent_pids_checked().expect("process list");
        let pid = *parents.iter().next().expect("some parent");
        assert_eq!(
            probe_states(&[BusyProbe::HostTree { pid }]),
            [BusyState::Busy]
        );
    }
}
