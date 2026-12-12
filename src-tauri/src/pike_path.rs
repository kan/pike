//! ターミナルのシェルから `pike.exe` が見つかるかを調べる（#717）。
//!
//! `types::augment_process_path` が Pike のプロセスの PATH にインストール先を足しているので、
//! ふつうは見つかる。**見つからなくなるのは、そのあとシェルの rc が PATH を上書きしたときと、
//! WSL が Windows の PATH を足さない設定（`appendWindowsPath = false`）のとき**で、そうなると
//! ターミナルで打つ `pike <file>` も `GIT_EDITOR` の `pike.exe --wait` も動かない。
//!
//! **`shell_probe` に相乗りしない**（あちらは同じ rc の評価でエージェントの `bin` を探している）。
//! 起こし方が違い、ここではその差がそのまま誤った答えになる。
//!
//! - Windows のシェルは `cmd /C where` で探すので、Git Bash の `.bashrc` も PowerShell の
//!   プロファイルも読まない。上書きに気付けない
//! - WSL はログインシェル（`-lic`）で探すが、ターミナルはログインシェルではない。`/etc/profile`
//!   が PATH を作り直す distro では、ターミナルで見つかるものを「無い」と言う
//!
//! なので **rc の読ませ方は `pty::pty_spawn` の起動と揃える**（[`command`]）。あちらの引数を
//! 変えたら、ここも変えること。
//!
//! 費用はシェルを 1 本余分に起こすことで、0.3〜1.6 秒（実測。cmd を除く）。シェルごとに
//! Pike の起動につき 1 回しか払わない（見つからないあいだは除く。[`pike_path_check`]）。

use std::process::Command;
use std::sync::OnceLock;

use crate::cache::ProbeRegistry;
use crate::types::{
    CommandProbe, LOGIN_PROBE_TIMEOUT, ShellConfig, interactive_script, into_lossy_string,
    marker_values, silent_command, spawn_with_timeout,
};

/// 答えの行の目印。rc がバナーを出すことがあるので、行の位置では選べない（`marker_values`）。
const MARKER: &str = "PIKEPATH";

/// 対話の bash に渡す行（`interactive_script` で包む）。
const BASH_SCRIPT: &str = "if command -v pike.exe >/dev/null 2>&1; \
    then printf 'PIKEPATH\\tfound\\n'; else printf 'PIKEPATH\\tmissing\\n'; fi";

/// PowerShell 5 と 7 に渡す行。
const POWERSHELL_SCRIPT: &str = "if (Get-Command pike.exe -CommandType Application \
    -ErrorAction SilentlyContinue) { 'PIKEPATH' + [char]9 + 'found' } \
    else { 'PIKEPATH' + [char]9 + 'missing' }";

/// 調べるのに起こすシェル。`None` は調べる必要が無いシェル。
///
/// - **cmd** は rc を持たず、Pike のプロセスの PATH をそのまま継ぐ
/// - **ローカルの Unix シェル**には、PATH に載る `pike` コマンドがそもそも無い
fn command(shell: &ShellConfig) -> Result<Option<Command>, String> {
    let powershell = |program: &str| {
        let mut cmd = silent_command(program);
        cmd.args(["-NoLogo", "-NonInteractive", "-Command", POWERSHELL_SCRIPT]);
        cmd
    };
    Ok(match shell {
        // **`ShellConfig::command` を使わない。** あちらは `-e` で bash を直に起こすが、ターミナルは
        // `-e` を付けないので、bash は利用者の既定のシェルから起きる。既定が zsh なら `~/.zshenv`
        // が先に読まれ、そこで PATH を上書きしていれば bash まで届く。代わりに、渡す行も外側の
        // シェルが二重引用符の中として読む（`scripts_survive_the_outer_shell`）。
        ShellConfig::Wsl { distro } => {
            let mut cmd = silent_command("wsl.exe");
            cmd.args(["-d", distro, "bash", "-ic"]);
            cmd.arg(interactive_script(BASH_SCRIPT));
            Some(cmd)
        }
        ShellConfig::GitBash => {
            let mut cmd = silent_command(&crate::pty::find_git_bash()?);
            cmd.args(["--login", "-ic", &interactive_script(BASH_SCRIPT)]);
            Some(cmd)
        }
        ShellConfig::Powershell => Some(powershell("powershell.exe")),
        ShellConfig::Pwsh => Some(powershell(&crate::pty::find_pwsh())),
        ShellConfig::Cmd | ShellConfig::Unix { .. } => None,
    })
}

/// 目印の行を答えに直す。**目印が無ければ「分からない」**（rc が途中で `exec` した、など）。
fn parse(stdout: &str) -> CommandProbe {
    match marker_values(stdout, MARKER).last().map(String::as_str) {
        Some("found") => CommandProbe::Found,
        Some("missing") => CommandProbe::Missing,
        _ => CommandProbe::Unknown,
    }
}

/// 起動の失敗と時間切れは「分からない」に倒す。見つかる人に直し方を勧めないため。
fn probe(shell: &ShellConfig) -> CommandProbe {
    let ask = || -> Result<CommandProbe, String> {
        let Some(cmd) = command(shell)? else {
            return Ok(CommandProbe::Found);
        };
        let out = spawn_with_timeout(cmd, "shell", LOGIN_PROBE_TIMEOUT)?;
        Ok(parse(&into_lossy_string(out.stdout)))
    };
    ask().unwrap_or(CommandProbe::Unknown)
}

/// そのシェルから `pike.exe` が見つかるか。
///
/// **答えはプロセスに 1 つ覚え、`force`（利用者が「調べ直す」を押したとき）まで聞き直さない。**
/// 複数のウィンドウを復元する起動では、同じシェルの問い合わせが同時に来る。「分からない」も
/// 覚える: rc が固まる環境で、ウィンドウを開くたびに 30 秒のシェルを起こさないため。
///
/// **「無い」だけは覚えない。** 利用者が rc を直したあとに開いたターミナルやウィンドウが、
/// 直す前の答えで知らせ続けるため。
///
/// **鍵は `install_key` ではなくシェルそのもの**。Windows の 4 つは同じ PATH から始まるが、
/// 読む rc が違うので答えも違う。
#[tauri::command]
pub async fn pike_path_check(shell: ShellConfig, force: bool) -> Result<CommandProbe, String> {
    static ANSWERS: OnceLock<ProbeRegistry<String, Option<CommandProbe>>> = OnceLock::new();
    let entry = ANSWERS
        .get_or_init(ProbeRegistry::new)
        .entry(format!("{shell:?}"));
    tauri::async_runtime::spawn_blocking(move || {
        let _probing = entry.probing();
        let known = *entry.answer();
        if let Some(answer) = known.filter(|a| !force && *a != CommandProbe::Missing) {
            return answer;
        }
        let answer = probe(&shell);
        *entry.answer() = Some(answer);
        answer
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_marker_past_shell_banners() {
        assert_eq!(parse("welcome\r\nPIKEPATH\tfound\r\n"), CommandProbe::Found);
        assert_eq!(parse("PIKEPATH\tmissing\n"), CommandProbe::Missing);
    }

    /// 答えの行が無いときに「無い」と言うと、見つかる人に直し方を勧める。
    #[test]
    fn no_marker_is_unknown() {
        assert_eq!(parse(""), CommandProbe::Unknown);
        assert_eq!(
            parse("bash: no job control in this shell"),
            CommandProbe::Unknown
        );
    }

    /// 目印はスクリプトの中では字面で書いてある（`const` の `concat!` に定数を渡せない）。
    #[test]
    fn scripts_print_the_marker() {
        assert!(BASH_SCRIPT.contains(MARKER));
        assert!(POWERSHELL_SCRIPT.contains(MARKER));
    }

    #[test]
    fn shells_without_an_rc_are_not_started() {
        assert!(command(&ShellConfig::Cmd).unwrap().is_none());
        let unix = ShellConfig::Unix {
            program: String::new(),
        };
        assert!(command(&unix).unwrap().is_none());
    }

    /// ターミナル（`pty::pty_spawn`）と同じ rc を読ませること（モジュール doc）。
    #[test]
    fn wsl_is_interactive_but_not_a_login_shell() {
        let wsl = ShellConfig::Wsl {
            distro: "Ubuntu".to_owned(),
        };
        let cmd = command(&wsl).unwrap().unwrap();
        let args: Vec<_> = cmd.get_args().map(|a| a.to_string_lossy()).collect();
        assert_eq!(args[..4], ["-d", "Ubuntu", "bash", "-ic"]);
    }

    /// WSL では、渡す行を利用者の既定のシェルが二重引用符の中として先に読む（[`command`]）。
    /// そこで展開される文字があると、bash に届く前に書き換わる。
    #[test]
    fn scripts_survive_the_outer_shell() {
        assert!(!interactive_script(BASH_SCRIPT).contains(['$', '`', '"', '!']));
    }
}
