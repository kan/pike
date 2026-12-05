//! Windows 管理者権限（昇格）連携。
//!
//! ConPTY は Pike プロセス配下に子シェルを spawn するため、非昇格ウィンドウ内に
//! 昇格タブを混在させることはできない。代わりに `ShellExecuteW` の `runas` で
//! Pike 自身を管理者権限の別インスタンスとして起動し、そのウィンドウでグローバル
//! ターミナルを 1 タブ開く（#138）。対象は Windows シェルのみ（WSL は対象外）。

/// 現在のプロセスが昇格（管理者トークン）で動作しているか。
#[cfg(windows)]
pub fn is_process_elevated() -> bool {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{
        GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut core::ffi::c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        );
        let _ = CloseHandle(token);
        ok.is_ok() && elevation.TokenIsElevated != 0
    }
}

#[cfg(not(windows))]
pub fn is_process_elevated() -> bool {
    false
}

#[tauri::command]
pub fn is_elevated() -> bool {
    is_process_elevated()
}

/// 管理者として動くプロセスの WebView2 のユーザーデータを置くフォルダ（local data の下）。
const ELEVATED_LOCAL_DATA: &str = "elevated";

/// **管理者として動くプロセスは、WebView2 のユーザーデータを別のフォルダに置く（#691）。**
///
/// WebView2 は、権限（整合性レベル）の違うプロセスどうしで 1 つのユーザーデータのフォルダを
/// 共有させない。Tauri は Windows で webview のフォルダを local data（`app_local_data_dir`）に
/// 固定するので、通常の Pike が動いているところへ管理者として開き直すと、昇格したプロセスの
/// webview の生成が失敗する。設定のウィンドウ（main）は `setup` の前に作られるので、ログも
/// 開かないまま終わり、利用者には「ウィンドウが消えた」としか見えない。
///
/// 動かすのは local data だけ（config・data・ログはそのまま）。プロジェクトの設定は同じものを
/// 読み、ログは `app_log` が別の名前で同じフォルダに書く。**代償は localStorage が分かれること**:
/// 管理者のウィンドウはフロントの設定（テーマ・フォント・シェル一覧など）を通常の Pike と共有しない。
///
/// **分けるのは「管理者として開き直したプロセス」（`--new-instance` かつ昇格）だけ。** 最初から
/// 管理者で動かしている人（UAC を切っている・Administrator のアカウント）は全プロセスが同じ
/// 権限なので共有でき、分けると更新した途端に今までの設定が消えたように見える。
///
/// `portable::apply` より後に呼ぶ（ポータブル版の置き場を土台にする）。
pub fn separate_webview_data<R: tauri::Runtime>(context: &mut tauri::Context<R>, standalone: bool) {
    if !standalone || !is_process_elevated() {
        return;
    }
    let config = context.config_mut();
    let default_local = std::path::PathBuf::from("$LOCALDATA").join(&config.identifier);
    let current = config.app.app_directories_override.take();
    config.app.app_directories_override = Some(elevated_overrides(current, default_local));
}

/// 今の上書き（`None` / ポータブル版の `Root`）に、local data だけを `elevated` の下へ動かす
/// 指定を重ねる。`Root` は 1 つで全部を決める形なので、同じ置き場を個別の指定に展開してから
/// local data だけを差し替える（Tauri の `Root` の規則：cache は `caches`、ログは `logs`）。
///
/// 上書きが無いときの土台（`default_local`）は `$LOCALDATA\{identifier}` で、Tauri が解決する
/// （`app_local_data_dir` の既定と同じ場所）。環境変数を自分で読まないので、`LOCALAPPDATA` を
/// 持たない環境でも分離が効き、ポータブル版の「データの置き場」の規則にも触れない。
fn elevated_overrides(
    current: Option<tauri::utils::config::AppDirectoriesOverride>,
    default_local: std::path::PathBuf,
) -> tauri::utils::config::AppDirectoriesOverride {
    use tauri::utils::config::{AppDirectoriesOverride, AppDirectoryOverrides};
    let mut dirs = match current {
        Some(AppDirectoriesOverride::Root(root)) => AppDirectoryOverrides {
            config: Some(root.clone()),
            data: Some(root.clone()),
            local_data: Some(root.clone()),
            cache: Some(root.join("caches")),
            log: Some(root.join("logs")),
        },
        Some(AppDirectoriesOverride::Directories(d)) => d,
        None => AppDirectoryOverrides::default(),
    };
    let local = dirs.local_data.take().unwrap_or(default_local);
    dirs.local_data = Some(local.join(ELEVATED_LOCAL_DATA));
    AppDirectoriesOverride::Directories(dirs)
}

/// 昇格起動を許可するシェル種別。id の語彙は `types::shell_from_id` が単一の
/// 出典で（#240）、ここは WSL とローカル Unix シェルを除外する（昇格は Windows 限定）。
/// 判定は `types` の `is_windows_shell` に寄せてあるので、シェル種別が増えても
/// ここが素通りにならない。
fn is_windows_shell_kind(kind: &str) -> bool {
    matches!(
        crate::types::shell_from_id(kind),
        Some(shell) if shell.is_windows()
    )
}

/// 指定シェルのターミナルを、管理者権限の別 Pike インスタンスで開く。UAC 承認後に
/// `--new-instance` 付きで自身を再起動する（single-instance をスキップし、昇格
/// インスタンスが非昇格の既存インスタンスへ引数転送されるのを防ぐ）。
///
/// - `project_id` あり: 呼び出し元がプロジェクトウィンドウ。同じプロジェクトを
///   通常モードで開き、そのシェルのターミナルを 1 タブ開く（モード引き継ぎ）。
///   ターミナルの cwd はプロジェクトルート（昇格側で config から解決）。
/// - `project_id` なし: グローバルモード。グローバルターミナルとして開く。
///
/// 昇格プロセスへ渡す引数は固定リテラルと検証済みの値のみ（`shell` は許可リスト、
/// `project_id` は `validate_slug`）。呼び出し元由来の自由文字列は載せない
/// ＝ 昇格コマンドラインへの引数注入面を持たない。
#[tauri::command]
pub fn open_elevated_terminal(shell: String, project_id: Option<String>) -> Result<(), String> {
    if !is_windows_shell_kind(&shell) {
        return Err(format!("unsupported shell for elevation: {shell}"));
    }
    if let Some(id) = project_id.as_deref() {
        crate::types::validate_slug(id, "project id")?;
    }
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut params = vec!["--new-instance".to_owned()];
        match project_id.filter(|s| !s.is_empty()) {
            Some(id) => {
                params.push(format!("--open-project={id}"));
                params.push(format!("--shell={shell}"));
            }
            None => {
                params.push("--terminal".to_owned());
                params.push(format!("--shell={shell}"));
            }
        }
        run_elevated(&exe, &params)
    }
    #[cfg(not(windows))]
    {
        Err("elevation is only supported on Windows".to_owned())
    }
}

#[cfg(windows)]
fn run_elevated(exe: &std::path::Path, params: &[String]) -> Result<(), String> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::{HSTRING, PCWSTR};

    // Defense in depth: every current param is a fixed literal or a validated
    // value (allowlisted shell kind, slug-checked project id) with no spaces or
    // quotes, so the naive quoting below is never exercised with dangerous
    // input. Reject anything that could break out of it (whitespace or `"`), so a
    // future caller adding an unsanitized arg can't inject into this *elevated*
    // command line. Full CommandLineToArgvW quoting is intentionally avoided —
    // we simply forbid the characters that would require it.
    if params
        .iter()
        .any(|p| p.is_empty() || p.chars().any(|c| c == '"' || c.is_whitespace()))
    {
        return Err("internal: unsafe argument for elevated launch".to_owned());
    }
    let joined = params.join(" ");

    let verb = HSTRING::from("runas");
    let file = HSTRING::from(&*exe.to_string_lossy());
    let args = HSTRING::from(joined.as_str());

    let ret = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR(args.as_ptr()),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    // ShellExecuteW は HINSTANCE 相当を返し、値が 32 超なら成功。UAC キャンセルは
    // SE_ERR_ACCESSDENIED(5) 等の小さい値になる。
    if ret.0 as isize > 32 {
        Ok(())
    } else {
        Err(format!(
            "elevation failed or was cancelled (code {})",
            ret.0 as isize
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tauri::utils::config::{AppDirectoriesOverride, AppDirectoryOverrides};

    #[test]
    fn moves_only_local_data_for_the_installed_build() {
        let base = PathBuf::from("$LOCALDATA").join("id");
        let got = elevated_overrides(None, base.clone());
        assert_eq!(
            got,
            AppDirectoriesOverride::Directories(AppDirectoryOverrides {
                local_data: Some(base.join("elevated")),
                ..Default::default()
            })
        );
    }

    #[test]
    fn keeps_the_portable_folder_for_everything_else() {
        let root = PathBuf::from("P");
        let got = elevated_overrides(
            Some(AppDirectoriesOverride::Root(root.clone())),
            PathBuf::from("unused"),
        );
        assert_eq!(
            got,
            AppDirectoriesOverride::Directories(AppDirectoryOverrides {
                config: Some(root.clone()),
                data: Some(root.clone()),
                local_data: Some(root.join("elevated")),
                cache: Some(root.join("caches")),
                log: Some(root.join("logs")),
            })
        );
    }
}
