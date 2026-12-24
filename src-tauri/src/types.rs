use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use crate::wsl_health;
/// `lpwstr_propvariant` の戻り値。シグネチャに出るぶんだけここで受ける（中で使う型は
/// 関数の中で `use` する）。
#[cfg(windows)]
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;

/// 外部コマンドの既定の待ち時間。`run` 系と検索が共有する。
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

/// Create a Command with CREATE_NO_WINDOW on Windows to prevent console window flashing.
#[cfg_attr(not(windows), allow(unused_mut))]
pub fn silent_command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    // 非 Windows にはコンソールウィンドウという概念が無いので何もしない。
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd
}

/// User-local binary paths to prepend to PATH when invoking WSL commands that
/// may need to find user-installed binaries (signing programs, hooks,
/// credential helpers, language toolchains). `bash -l` would pick these up via
/// `.profile`, but we use `bash -c` (non-login) to avoid tty-related hangs.
///
/// `/usr/local/go/bin` is where the official Go tarball installs, and only
/// `.profile` puts it on PATH — without it `go vet` in the Problems panel found
/// no `go` and reported an empty (not failed) run.
pub const WSL_EXTRA_PATH: &str = "$HOME/.local/bin:$HOME/bin:$HOME/.bun/bin:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.cargo/bin:$HOME/go/bin:/usr/local/bin:/usr/local/go/bin";

/// `-c core.quotePath=false`, which every git invocation carries (#300).
///
/// The default is `true`, and it makes git octal-escape non-ASCII paths
/// (`"7-\346\226\260\350\246\217.txt"`). Nothing downstream unquotes, so those
/// bytes reach the panel verbatim, and `fs::check_ignore`'s name matching
/// misses. It is **not** a macOS thing — the default is the same everywhere,
/// and the reporter simply had no `core.quotePath` in their config.
///
/// This only covers non-ASCII. A path holding `"`, `\` or a control character
/// stays C-quoted even with the flag; killing that needs `-z`, which changes
/// how porcelain v2 separates rename pairs and is left for its own change.
pub const QUOTEPATH_OFF: [&str; 2] = ["-c", "core.quotePath=false"];

/// The arguments that prefix every git invocation: `QUOTEPATH_OFF` and the
/// repository to run in. Callers append their own subcommand and arguments.
///
/// Lives here rather than in `git/` because `fs::check_ignore` needs the same
/// prefix; keeping only the const shared meant the *shape* was still written
/// twice, and the next flag added to it would land in one file only.
pub fn git_args<'a>(root: &'a str, args: &[&'a str]) -> Vec<&'a str> {
    [&QUOTEPATH_OFF[..], &["-C", root], args].concat()
}

/// `git_args` for the places that build a bash line instead of an argv —
/// the WSL helpers that fold several git calls into one `wsl.exe` spawn.
///
/// **Use it for every git call in those scripts, not just the ones that print
/// paths.** The flag is harmless on `rev-parse` and `remote get-url`, and
/// "all of them" is a rule the next editor cannot get wrong; "the ones I
/// reasoned about" silently reintroduces the escaping the moment someone adds
/// a `git diff --name-only` to the script.
pub fn git_bash_prefix(root: &str) -> String {
    format!("git {} -C {}", QUOTEPATH_OFF.join(" "), bash_quote(root))
}

/// `WSLENV` に名前を足した値。**同じ名前は 2 度入れない**（`WSLENV` はコロン区切りで、
/// 各項目は `NAME` か `NAME/フラグ` の形）。
///
/// **WSL では `Command::env` が distro の中へ届かない**（付くのは `wsl.exe` という Windows
/// プロセスにだけ）。Win32 → WSL へ値を渡す仕組みは `WSLENV` ひとつで、そこに並べた名前の
/// 値が Windows 側のプロセス環境から共有される。
///
/// **フラグは付けない**（`/p` のパス変換も要らない）。渡すのは distro の中で読み取った値
/// そのもので、そのまま distro の中で使われる。この既定は双方向なので、WSL から起こした
/// Windows バイナリもそれを継ぐ（`pty::apply_pike_env` が頼っているのはそちら側）。
pub fn wslenv_with(current: &str, names: &[&str]) -> String {
    let mut out = current.to_owned();
    for name in names {
        // 足す側もフラグ付きで来うる（`NAME/l`、#437）。名前の部分だけで比べる。
        let key = name.split('/').next();
        if out.split(':').any(|s| s.split('/').next() == key) {
            continue;
        }
        if out.is_empty() {
            out = (*name).to_owned();
        } else {
            out.push(':');
            out.push_str(name);
        }
    }
    out
}

/// `WSL_EXTRA_PATH` の macOS / Linux 版。**WSL 以上に必要**で、理由は
/// Finder / Dock から起動した GUI プロセスが `launchd` の最小 PATH
/// （`/usr/bin:/bin:/usr/sbin:/sbin`）しか継承しないこと。ターミナルから
/// `cargo tauri dev` したときは開発者のシェル PATH を継ぐので**開発中は再現せず、
/// インストール版だけで `git` も `rg` も `claude` も見つからない**という形になる。
/// Homebrew は Apple Silicon が `/opt/homebrew`、Intel が `/usr/local`。
///
/// **使うのは `augment_process_path` の 1 箇所だけ**。WSL 版と違い、個々のコマンドを
/// `sh -c 'PATH=... cmd'` で包む必要はない: WSL の `bash -c` が distro の素の PATH から
/// 始まるのに対し、こちらはプロセスの PATH をそのまま継ぐので、起動時に 1 回広げれば
/// 全経路に効く。**シェル経由で足す実装を再び入れないこと**（プロセス側と向きが食い違うと、
/// 同じツールが呼び出し経路によって別の実体に解決される）。
///
/// 唯一の読み手が `augmented_path_with`（非 Windows のみ）なので、Windows ビルドでは
/// `-D dead-code` に当たる。定数だけ残しても意味を持たないので、まとめて cfg で落とす。
///
/// 先頭の `$HOME/.local/bin` だけは `UNIX_INSTALL_BIN` として別扱いになる（実在しなくても
/// 足す）。並び順を変えるときはあちらの一致も一緒に見ること。
#[cfg(not(windows))]
pub const UNIX_EXTRA_PATH: &str = "$HOME/.local/bin:$HOME/bin:$HOME/.bun/bin:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.cargo/bin:$HOME/go/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/go/bin";

/// GUI から起動したプロセスの PATH に、`UNIX_EXTRA_PATH` のうち実在するもの（と
/// `UNIX_INSTALL_BIN`）を足す。
///
/// **Finder / Dock / `open` から起動した macOS の GUI プロセスは `launchd` の最小 PATH
/// （`/usr/bin:/bin:/usr/sbin:/sbin`）しか持たない。** そのため素の `Command::new("git")`
/// も `rg` も `claude` も解決できない。ターミナルから `cargo tauri dev` すると開発者の
/// シェル PATH を継ぐので**開発中はまったく再現せず、インストール版だけで壊れる**。
///
/// 呼び出し側で PATH を組み立てる（`run_shell_line_env` 等）だけでは、`ShellConfig` を
/// 通らない直接 spawn（PTY・エージェント・updater）が取り残される。プロセスの PATH を
/// 1 度だけ広げておけば全経路が同じ前提に乗る。
///
/// ログインシェルに `$PATH` を聞く方式（VS Code のやり方）は採らない。起動のたびに
/// 対話シェルを 1 本起こすことになり、rc が `exec tmux` するような環境で固まる。
/// 静的な一覧で足りなければ、ユーザーはターミナルから起動できる。
///
/// # Safety
///
/// **スレッドを起こす前に呼ぶこと**（`set_var` はプロセス全体を触る）。
#[cfg(not(windows))]
pub unsafe fn augment_process_path() {
    let home = std::env::var("HOME").unwrap_or_default();
    let current = std::env::var("PATH").unwrap_or_default();
    let next = augmented_path_with(&current, &home, |dir| std::path::Path::new(dir).is_dir());
    // SAFETY: 他のスレッドが無いことは呼び出し側が保証する（上の doc）。
    unsafe { std::env::set_var("PATH", next) };
}

/// Windows 版は**自分の置き場（インストール先）を PATH に足す**（#370）。
///
/// インストーラ（`hooks.nsi`）はユーザー PATH にインストール先を書くが、**既に走っている
/// プロセスの環境は変わらない**。Pike は 2 つの経路で古い環境のまま起動しうる:
///
/// - **インストール直後の「Pike を起動」**。per-user インストールは昇格しないので、
///   tauri の `RunAsUser` はインストーラ自身から `ShellExecuteW` する＝インストーラが
///   起動した時点の環境（PATH 追記前）を継ぐ。WM_SETTINGCHANGE で追従するのは Explorer だけ
/// - **セルフアップデート**。インストーラは Pike の子として起動し、再起動した Pike はその
///   環境を継ぐ。一度古い環境で起動すると、**完全に終了して Explorer から起動し直すまで
///   更新をまたいで古いまま**残る（トレイ常駐なので、終了する機会自体が少ない）
///
/// WSL は `wsl.exe` を起動したプロセスの PATH を distro の PATH の後ろに付ける（実測）ので、
/// Pike のターミナルの WSL から `pike.exe` が見つからない。Windows のシェルも同じ。
/// 足すのは**末尾**: 既に PATH にあるもの（インストール版）を押しのけない。開発版でも
/// `target\debug` が末尾に付くだけで、インストール版があればそちらが先に解決される。
///
/// もう 1 つ `%USERPROFILE%\.local\bin`（`user_bin_dir`）も足す。
///
/// # Safety
///
/// スレッドを起こす前に呼ぶこと（`set_var` はプロセス全体を触る）。
#[cfg(windows)]
pub unsafe fn augment_process_path() {
    let install_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|p| p.to_string_lossy().into_owned()));
    let mut path = std::env::var("PATH").unwrap_or_default();
    let mut changed = false;
    for dir in [install_dir, user_bin_dir()].into_iter().flatten() {
        if let Some(next) = path_with_dir(&path, &dir) {
            path = next;
            changed = true;
        }
    }
    if changed {
        // SAFETY: 他のスレッドが無いことは呼び出し側が保証する（上の doc）。
        unsafe { std::env::set_var("PATH", path) };
    }
}

/// `%USERPROFILE%\.local\bin`。Pike が Windows のシェルに vue-preview を入れる場所（#397。
/// 入れる 1 行は `src/lib/vuePreview.ts` の `vuePreviewInstallCommand`）。
///
/// **実在しなくても足す**（macOS の `augmented_path_with` と違う）: 無い状態で起動したあとに
/// Pike の導線で入れたとき、再起動せずに検出（`has_command`）とターミナルから見つかるように
/// するため。PATH は起動時にしか広げられない（`set_var` はスレッドが立つ前だけ）。足すのは
/// 1 つだけなので、無いディレクトリを探索する費用は無視できる。
#[cfg(windows)]
fn user_bin_dir() -> Option<String> {
    std::env::var("USERPROFILE")
        .ok()
        .filter(|home| !home.is_empty())
        .map(|home| format!(r"{home}\.local\bin"))
}

/// `dir` が `current` に無ければ末尾に足した PATH を返す（あれば `None`）。
/// 一致は `hooks.nsi` と同じく大小無視・末尾の `\` を無視する（`win_path_eq`）。
#[cfg(windows)]
fn path_with_dir(current: &str, dir: &str) -> Option<String> {
    if current.split(';').any(|e| win_path_eq(e, dir)) {
        return None;
    }
    let mut next = current.trim_end_matches(';').to_owned();
    if !next.is_empty() {
        next.push(';');
    }
    next.push_str(dir);
    Some(next)
}

/// Pike が自分で入れるものの置き場（#397 の vue-preview。入れる 1 行は
/// `src/lib/vuePreview.ts` の `vuePreviewInstallCommand`）。`augmented_path_with` が
/// 実在しなくても足す。
#[cfg(not(windows))]
const UNIX_INSTALL_BIN: &str = "$HOME/.local/bin";

/// `augment_process_path` の判断部分。プロセスの環境を触らないので単体で確かめられる
/// （`set_var` はテスト同士が干渉する）。**`exists` が真になったものだけを足す**: 存在しない
/// ディレクトリを並べても動作は変わらないが、PATH が長いほど毎回の exec 探索が伸びる。
///
/// **例外は `UNIX_INSTALL_BIN` だけ**。Pike の導線で vue-preview を入れると、**入れるまで
/// そのディレクトリが存在しない**ことがある。PATH は起動時にしか広げられないので、免除しないと
/// 入れた直後の検出が外れ、再起動するまで見つからない（#275 で ACP エージェントのインストーラが
/// 消えたときに一度外した例外を、#397 で同じ理由から戻した。Windows の `user_bin_dir` と同じ）。
#[cfg(not(windows))]
fn augmented_path_with(current: &str, home: &str, exists: impl Fn(&str) -> bool) -> String {
    let mut dirs: Vec<String> = current
        .split(':')
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    for entry in UNIX_EXTRA_PATH.split(':') {
        let dir = entry.replace("$HOME", home);
        if !dirs.iter().any(|d| d == &dir) && (entry == UNIX_INSTALL_BIN || exists(&dir)) {
            dirs.push(dir);
        }
    }
    dirs.join(":")
}

/// このプロセスを動かしているホストのホームディレクトリ。
///
/// **`USERPROFILE` は Windows にしか無い。** macOS / Linux で直に読むと `None` になり、
/// `~/.claude` や `~/.codex` の解決が黙って失敗する（エラーではなく「記録がありません」と
/// いう空の表示になるので気付きにくい）。WSL のホームは distro の中にあって別物なので、
/// ここではなく `wsl_home_cached` が解決する。
pub fn host_home() -> Option<String> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var(key).ok().filter(|v| !v.is_empty())
}

/// インストール版と開発版の identifier（`tauri.conf.json` / `tauri.dev.conf.json`）。
#[cfg(windows)]
const RELEASE_IDENTIFIER: &str = "com.pike.dev";
#[cfg(windows)]
const DEBUG_IDENTIFIER: &str = "com.pike.dev.debug";

/// このビルドのアプリ identifier（`tauri.conf.json` の値）。
///
/// **`AppHandle` を持てない場所のためにある。** 利用者は single-instance の
/// ウィンドウ名（`wait.rs`）で、あれは WM_COPYDATA の経路なので Windows 専用。
/// **`cfg` を外すと macOS で dead code になる**（Windows でだけ使われる関数を
/// `cfg` 無しで置くと、手元の `just check` は通って macOS の CI だけが落ちる。
/// `.claude/rules/platform.md` が書いている死角の裏返し）。
///
/// アプリの中では `app.config().identifier` が正本なので、そちらを使えるなら使う。
/// `pike agent-hook`（#299）の申告の置き場はこれを引かない: あちらは開発版と
/// インストール版で 1 本を共有するので、identifier を固定してある。
///
/// 判定は `cfg!(debug_assertions)`。`tauri build --config tauri.dev.conf.json`
/// （identifier は `.debug` だが release プロファイル）だけは食い違うが、これは
/// CSP の切り分け用の一時ビルドで、`wait.rs` も前から同じ前提で動いている。
///
/// **ポータブル版（#451）はフォルダごとの identifier を返す**（分岐は `app_identifiers` の
/// 1 か所）。あちらは起動時に `app.config().identifier` を差し替えるので、ここが定数のままだと
/// `--wait` もターミナルからの `pike` も相手のウィンドウを見つけられない。
#[cfg(windows)]
pub fn app_identifier() -> &'static str {
    app_identifiers()[0]
}

/// 走っている Pike を探すときに当たる identifier を、**自分のビルドから順に**返す（#333）。
///
/// 使うのは mod からの知らせ（`wait::send_notice_to_first_instance`）だけ。**起こされた
/// exe のビルドではなく、そのターミナルを持っているビルドへ届けたい**ので、両方に当たる
/// （食い違う場合はあちらの doc）。
///
/// **ポータブル版（#451）は自分だけ**。起こされるのは mod に絶対パスで渡した自分の exe で、
/// 相手も同じフォルダの Pike に決まっている。
#[cfg(windows)]
pub fn app_identifiers() -> Vec<&'static str> {
    match crate::portable::get() {
        Some(portable) => vec![&portable.identifier],
        None => identifiers_for(cfg!(debug_assertions)).to_vec(),
    }
}

/// 並びの規則そのもの。**`cfg!` から切り離してあるのはテストのため**: テストは debug
/// でしか走らないので、判定を中に持つとリリース側の並びを一度も確かめられない。
#[cfg(windows)]
fn identifiers_for(debug_build: bool) -> [&'static str; 2] {
    if debug_build {
        [DEBUG_IDENTIFIER, RELEASE_IDENTIFIER]
    } else {
        [RELEASE_IDENTIFIER, DEBUG_IDENTIFIER]
    }
}

/// VT_LPWSTR の `PROPVARIANT` を作る（シェルのプロパティを書く 2 箇所で共有）。
///
/// **crate の `From<&str>` は VT_BSTR になる。** シェルはそれを読まず、値が無いものとして
/// 扱うので、ジャンプリストの項目名（`PKEY_Title`）はタイトルとして表示されず、
/// ショートカットの `PKEY_AppUserModel_ID` は「AUMID が無い」と見なされる（＝トーストが
/// 出ない）。どちらも**静かに効かなくなる**ので、手組みするしかない。
///
/// 文字列は `CoTaskMemAlloc` で確保し、`PROPVARIANT` の Drop（`PropVariantClear`）が
/// `CoTaskMemFree` で解放する。
///
/// # Safety
///
/// COM が初期化されたスレッドで呼ぶこと（`CoTaskMemAlloc` の前提）。
#[cfg(windows)]
pub unsafe fn lpwstr_propvariant(s: &str) -> windows::core::Result<PROPVARIANT> {
    unsafe {
        use windows::Win32::Foundation::E_OUTOFMEMORY;
        use windows::Win32::System::Com::CoTaskMemAlloc;
        use windows::Win32::System::Com::StructuredStorage::{
            PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
        };
        use windows::Win32::System::Variant::VT_LPWSTR;
        use windows::core::PWSTR;

        let wide: Vec<u16> = s.encode_utf16().chain(std::iter::once(0)).collect();
        let mem = CoTaskMemAlloc(wide.len() * 2) as *mut u16;
        if mem.is_null() {
            return Err(windows::core::Error::from(E_OUTOFMEMORY));
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), mem, wide.len());
        Ok(PROPVARIANT {
            Anonymous: PROPVARIANT_0 {
                Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
                    vt: VT_LPWSTR,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: PROPVARIANT_0_0_0 {
                        pwszVal: PWSTR(mem),
                    },
                }),
            },
        })
    }
}

/// `PROPVARIANT`（`VT_CLSID`）を手組みする。ショートカットの
/// `PKEY_AppUserModel_ToastActivatorCLSID` に書くための版（#334）。
///
/// **`lpwstr_propvariant` と同じ理由でここにある**（crate の `From` に VT_CLSID の口が
/// 無い）。GUID は `CoTaskMemAlloc` で確保し、`PROPVARIANT` の Drop（`PropVariantClear`）が
/// `CoTaskMemFree` で解放する。
///
/// # Safety
///
/// COM が初期化されたスレッドで呼ぶこと（`CoTaskMemAlloc` の前提）。
#[cfg(windows)]
pub unsafe fn clsid_propvariant(guid: windows::core::GUID) -> windows::core::Result<PROPVARIANT> {
    unsafe {
        use windows::Win32::Foundation::E_OUTOFMEMORY;
        use windows::Win32::System::Com::CoTaskMemAlloc;
        use windows::Win32::System::Com::StructuredStorage::{
            PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
        };
        use windows::Win32::System::Variant::VT_CLSID;

        let mem =
            CoTaskMemAlloc(std::mem::size_of::<windows::core::GUID>()) as *mut windows::core::GUID;
        if mem.is_null() {
            return Err(windows::core::Error::from(E_OUTOFMEMORY));
        }
        std::ptr::write(mem, guid);
        Ok(PROPVARIANT {
            Anonymous: PROPVARIANT_0 {
                Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
                    vt: VT_CLSID,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: PROPVARIANT_0_0_0 { puuid: mem },
                }),
            },
        })
    }
}

/// Tauri が `app_config_dir` に解決する場所を、`AppHandle` 無しで組み立てる。
///
/// **アプリが立ち上がる前**（`pike agent-hook`、`window_geom::prune_plugin_state`）と、
/// **`AppHandle` を受け取らない解決経路**（`claude_usage::config::resolve`）の両方から
/// 要る。identifier を引数で受けるのは、正しい値（`app.config().identifier`）を持って
/// いる呼び出し元がそれを渡せるようにするため。
///
/// **ポータブル版（#451）は identifier に依らず `data` フォルダ**（`portable.rs`）。hook の
/// 申告は固定の identifier で開発版とインストール版が共有するが、ポータブル版はそこへも
/// 混ざらない。
pub fn pike_config_dir_for(id: &str) -> Option<PathBuf> {
    if let Some(portable) = crate::portable::get() {
        return Some(portable.data.clone());
    }
    #[cfg(windows)]
    {
        std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join(id))
    }
    #[cfg(target_os = "macos")]
    {
        host_home().map(|h| {
            PathBuf::from(h)
                .join("Library")
                .join("Application Support")
                .join(id)
        })
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| host_home().map(|h| PathBuf::from(h).join(".config")))
            .map(|d| d.join(id))
    }
}

/// `ShellConfig::Unix { program }` として受け付けてよい値か。
///
/// シェルは直接 spawn するので**絶対パスに限る**（PATH 探索させない）。空文字は
/// 「既定（`$SHELL`）に任せる」の意味なので、ここでは弾かれて `default_unix_shell()`
/// に落ちるのが正しい。長さと制御文字の制限は、id や設定ファイルから来る自由入力を
/// そのままコマンドラインに載せないため。
pub fn is_valid_unix_program(program: &str) -> bool {
    program.starts_with('/')
        && program.chars().count() <= 256
        && !program.chars().any(|c| c.is_control())
}

/// 対話 PTY で起動するローカルシェル。`$SHELL` があればそれ、無ければ
/// macOS の既定である zsh に落とす（`ShellConfig::Unix { program: "" }` の解決先）。
pub fn default_unix_shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/bin/zsh".to_owned())
}

/// OS 標準の「これを開く」プログラム。URL でもフォルダでも同じものが受け取る。
///
/// **どれもシェルを介さず引数をそのまま受ける**ので、`cmd.exe /C start` のような
/// メタ文字インジェクションの経路にならない（Windows の `explorer.exe` は内部で
/// `ShellExecuteW` に委譲する）。
///
/// **呼び出し側で `explorer.exe` を直書きしないこと。** 以前は `open_url`・
/// `fs_open_in_explorer`・Codex の OAuth ログイン 2 箇所に同じリテラルが散っていて、
/// macOS 対応で片方だけ直したため、あちらでは外部リンクも ChatGPT ログインも
/// 「`explorer.exe` を起動できない」で失敗していた。
pub fn os_open_program() -> &'static str {
    if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(windows) {
        "explorer.exe"
    } else {
        "xdg-open"
    }
}

/// `os_open_program()` に 1 引数を渡して起動する。戻りを待たない（開くだけ）。
///
/// **URL には使わないこと**（`os_open_url` がある）。理由はそちらの doc を参照。
pub fn os_open(arg: &str) -> Result<(), String> {
    silent_command(os_open_program())
        .arg(arg)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// ファイルを選んだ状態でファイラーを開く（#362）。戻りを待たない。
///
/// Windows は `explorer.exe /select,"<path>"`。**`raw_arg` で渡す**: `arg` に `/select,C:\a b` を
/// 渡すと std が引数全体を引用符で包み（`"/select,C:\a b"`）、explorer はそれを解釈できずに
/// 既定のフォルダ（ドキュメント）を開く。パスの側だけを引用符で包むのが explorer の作法。
/// Linux にはファイルを選ぶ標準の手段が無いので、親ディレクトリを開くだけにする。
pub fn os_reveal(path: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        silent_command("explorer.exe")
            .raw_arg(format!("/select,\"{path}\""))
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        silent_command("open")
            .args(["-R", path])
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let parent = std::path::Path::new(path)
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_owned());
        os_open(&parent)
    }
}

/// URL を既定のハンドラ（ブラウザ）で開く。
///
/// **Windows で `explorer.exe` に渡さないのが要点。** あれに URL を渡すのは文書化されていない
/// 使い方で、`explorer.exe` のコマンドラインはまず**シェルのオブジェクト（パス）**として
/// 解釈される。素の `https://example.com` はたまたま通るが、**クエリや fragment を含む URL は
/// パスとして解釈できず、ブラウザではなくエクスプローラーのウィンドウが開く**（実測）。
/// `ShellExecuteW` が「既定のハンドラで開く」の正規の API で、シェルを通さないので
/// メタ文字インジェクションの経路にもならない。
///
/// 非 Windows の `open` / `xdg-open` は URL をそのまま扱えるので、従来どおり `os_open` に乗る。
pub fn os_open_url(url: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        use windows::core::{HSTRING, w};

        let file = HSTRING::from(url);
        // ShellExecuteW は成功したときだけ 32 より大きい値を返す（HINSTANCE 型なのは
        // 16 ビット時代の名残で、ハンドルとしての意味は持たない）。
        let rc = unsafe { ShellExecuteW(None, w!("open"), &file, None, None, SW_SHOWNORMAL) };
        if rc.0 as isize > 32 {
            Ok(())
        } else {
            Err(format!("ShellExecute failed ({})", rc.0 as isize))
        }
    }
    #[cfg(not(windows))]
    {
        os_open(url)
    }
}

/// `run_shell_line_env` が POSIX 側で `bash -c` / `sh -c` に渡すスクリプト。
///
/// **環境変数と PATH は `export` で置く（`VAR=v cmd` の前置ではない）。** あの形は
/// **単純コマンドにしか付けられない**ので、`line` が `for … do … done` のような複合
/// コマンドだと bash が構文エラーで落ちる。呼び出し側が渡せる行の形を、この関数の
/// 都合で狭めないための書き方。
///
/// 実害は今もある: `diagnostics` の `golangciCommand` は**利用者が書いた行**がそのまま
/// 来るので、`&&` で繋いだ 2 つ目のコマンドに `WSL_EXTRA_PATH` が効かなかった。
/// cmd 側（`set "K=V" && …`）はもともと行全体に効くので、この変更で 2 つの腕の意味が
/// 揃った（前置のころは POSIX だけ 1 コマンド限定というずれがあった）。
///
/// PATH の前置が要るのは WSL だけ。ローカル Unix は `augment_process_path` が
/// プロセス側で広げてある。
fn posix_script(dir: &str, env: &[&(&str, &str)], shell: &ShellConfig, line: &str) -> String {
    let exports: String = env
        .iter()
        .map(|(k, v)| format!("export {k}={}; ", bash_quote(v)))
        .collect();
    let path_export = match shell {
        ShellConfig::Wsl { .. } => format!("export PATH=\"{WSL_EXTRA_PATH}:$PATH\"; "),
        _ => String::new(),
    };
    format!("cd {} && {exports}{path_export}{line}", bash_quote(dir))
}

/// Quote a string for safe interpolation into a `bash -c` command.
/// Bash-specific (single-quote wrapping); NOT safe for cmd.exe or PowerShell.
pub fn bash_quote(s: &str) -> String {
    if s.is_empty() {
        return "''".to_owned();
    }
    if s.chars()
        .all(|c| c.is_alphanumeric() || "-_./=@:+".contains(c))
    {
        return s.to_owned();
    }
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ShellConfig {
    Wsl {
        distro: String,
    },
    Cmd,
    Powershell,
    /// PowerShell 7+ (pwsh.exe) — Windows PowerShell 5 (`Powershell`) と併存
    Pwsh,
    GitBash,
    /// macOS / Linux でホスト上のシェルを直接使う。`program` は対話 PTY で起動する
    /// ログインシェルの絶対パス（空文字なら `default_unix_shell()` が決める）。
    ///
    /// **WSL と同じ POSIX 側だが、ファイル I/O は Windows 側と同じ `std::fs` を通る**
    /// という中間の性格を持つ。引用・パス区切り・null デバイスの分岐は `is_posix()` で
    /// 行い、ファイル操作は `fs/mod.rs` の `ShellConfig::Wsl` 以外の腕（`std::fs` 直接）に
    /// そのまま乗る。**`_ =>` を「Windows である」の意味で使わないこと。**
    ///
    /// `program` は **`serde(default)` が必須**。フロントは既定のシェルを
    /// `{ kind: 'unix' }` として送る（実体を焼き込まない方針）ので、これが無いと
    /// `shell: ShellConfig` を取る Tauri コマンドが軒並み「missing field `program`」で
    /// 落ちる。`shell_from_id_round_trips_unix` の隣の serde テストが見張っている。
    Unix {
        #[serde(default)]
        program: String,
    },
}

impl ShellConfig {
    /// パス区切り・引用規約・null デバイスが POSIX かどうか。`GitBash` は
    /// **含めない**: 引用こそ bash だが扱うパスは Windows のもので、既存の分岐は
    /// 一貫して Windows 側に置いている。
    pub fn is_posix(&self) -> bool {
        matches!(self, ShellConfig::Wsl { .. } | ShellConfig::Unix { .. })
    }

    /// Windows 側の作法（`\` 区切り・cmd の引用・管理者昇格）が当てはまるシェルか。
    /// フロントの `isWindowsShell`（`types/tab.ts`）と対。
    pub fn is_windows(&self) -> bool {
        !self.is_posix()
    }

    /// 対話 PTY で起動するシェルの実体パス（`Unix` 以外では意味を持たない）。
    ///
    /// **「絶対パスのみ」の検証はここで行う。** `shell_from_id` にも同じ規則があるが、
    /// あれはトレイ / ジャンプリスト / CLI の id 経由の入口だけで、`ShellConfig` は
    /// **serde 越しの IPC と `project.json` からも**そのまま届く。値が実際に
    /// `CommandBuilder::new` に渡るのはここ 1 箇所なので、経路が全部収束する。
    /// 妥当でなければ既定のログインシェルに落とす（PATH 探索させない）。
    pub fn unix_program(&self) -> String {
        match self {
            ShellConfig::Unix { program } if is_valid_unix_program(program) => program.clone(),
            _ => default_unix_shell(),
        }
    }

    /// このホストで既定にすべきシェル。Windows は従来どおり PowerShell、
    /// macOS / Linux はログインシェル。プロジェクト作成・CLI・診断の
    /// 「シェル指定が無いとき」がすべてここを通る。
    ///
    /// **`program` は空のままにすること**（実体は `unix_program()` が起動時に `$SHELL` から
    /// 解決する）。ここで焼き込むと `project/transient.rs` 経由でフロントへ渡り、
    /// `registerTransientProject` が `project.json` へそのまま保存するので、`pike <dir>` で
    /// 開いて登録したプロジェクトが `/bin/zsh` を恒久的に指す。さらに `shellId` が
    /// `unix:/bin/zsh` になり、シェルプロファイルの id（`unix`）と一致しなくなるため
    /// TabPane のドロップダウンでどれも既定として選ばれなくなる。
    pub fn host_default() -> ShellConfig {
        #[cfg(windows)]
        {
            ShellConfig::Powershell
        }
        #[cfg(not(windows))]
        {
            ShellConfig::Unix {
                program: String::new(),
            }
        }
    }

    /// Build a Command with WSL dispatch.
    /// WSL: `wsl.exe -d distro -e program args...` (bypasses bash, safe for special chars)
    /// Others: `program args...`
    pub fn command(&self, program: &str, args: &[&str]) -> Command {
        match self {
            ShellConfig::Wsl { distro } => {
                let mut cmd = silent_command("wsl.exe");
                cmd.arg("-d").arg(distro).arg("-e").arg(program);
                for a in args {
                    cmd.arg(a);
                }
                cmd
            }
            _ => {
                let mut cmd = silent_command(program);
                for a in args {
                    cmd.arg(a);
                }
                cmd
            }
        }
    }

    /// `command` に、そのコマンドにだけ効く環境変数を足したもの（#384）。
    ///
    /// **argv の形のまま渡せるのが要点。** 環境変数を前置する既存の口
    /// （`run_shell_line_env`）はシェルの 1 行を組み立てるので、引用を自分で正しく保つ
    /// 必要があり、しかも `run` 系の呼び出し（git など）はどれも argv で書かれている。
    ///
    /// WSL へ渡すために `WSLENV` を足す理由は `wslenv_with` の doc が正本。
    pub fn command_env(&self, program: &str, args: &[&str], env: &[(&str, String)]) -> Command {
        let mut cmd = self.command(program, args);
        if env.is_empty() {
            return cmd;
        }
        for (name, value) in env {
            cmd.env(name, value);
        }
        if matches!(self, ShellConfig::Wsl { .. }) {
            let names: Vec<&str> = env.iter().map(|(name, _)| *name).collect();
            let current = std::env::var("WSLENV").unwrap_or_default();
            cmd.env("WSLENV", wslenv_with(&current, &names));
        }
        cmd
    }

    /// `run` のネットワーク版。環境変数を足せて（`command_env`）、時間切れを WSL の固まりの
    /// 疑いに数えない（`spawn_unwatched`）。
    pub fn run_network(
        &self,
        program: &str,
        args: &[&str],
        env: &[(&str, String)],
    ) -> Result<(i32, String, String), String> {
        let cmd = self.command_env(program, args, env);
        spawn_unwatched(cmd, program, DEFAULT_TIMEOUT).map(decoded_output)
    }

    /// Execute with a 30 s timeout and return (exit_code, stdout, stderr).
    pub fn run(&self, program: &str, args: &[&str]) -> Result<(i32, String, String), String> {
        spawn_with_timeout(self.command(program, args), program, DEFAULT_TIMEOUT)
            .map(decoded_output)
    }

    /// Execute with a 30 s timeout and return stdout on success, Err on failure.
    pub fn run_stdout(&self, program: &str, args: &[&str]) -> Result<String, String> {
        let output = spawn_with_timeout(self.command(program, args), program, DEFAULT_TIMEOUT)?;
        stdout_on_success(output, program)
    }

    /// WSL: route through `bash -c` with `WSL_EXTRA_PATH` prepended so user-installed
    /// binaries (signing programs, git hooks) resolve. Non-WSL shells run normally —
    /// their Pike-inherited PATH already covers most cases.
    ///
    /// 呼ぶのは `git_commit` だけ。署名の承認やフックで長引くので、時間切れを WSL の固まりの
    /// 疑いに数えない（`spawn_unwatched`）。
    pub fn run_stdout_with_user_path(
        &self,
        program: &str,
        args: &[&str],
    ) -> Result<String, String> {
        let cmd = match self {
            ShellConfig::Wsl { distro } => {
                let mut parts = Vec::with_capacity(1 + args.len());
                parts.push(bash_quote(program));
                for a in args {
                    parts.push(bash_quote(a));
                }
                let script = format!("PATH=\"{WSL_EXTRA_PATH}:$PATH\" {}", parts.join(" "));
                let mut cmd = silent_command("wsl.exe");
                cmd.arg("-d")
                    .arg(distro)
                    .arg("-e")
                    .arg("bash")
                    .arg("-c")
                    .arg(script);
                cmd
            }
            // macOS / Linux はここで包む必要が無い。`augment_process_path` が起動時に
            // 同じ一覧をプロセスの PATH へ入れており、子はそれを継ぐ（`/bin/sh` を
            // 挟むと引用の正しさを別途保たなければならないぶん損）。
            _ => self.command(program, args),
        };
        let output = spawn_unwatched(cmd, program, DEFAULT_TIMEOUT)?;
        stdout_on_success(output, program)
    }

    /// Execute with a 30 s timeout and return raw Output (for binary data).
    pub fn run_raw(&self, program: &str, args: &[&str]) -> Result<std::process::Output, String> {
        self.run_with_timeout(program, args, DEFAULT_TIMEOUT)
    }

    /// POSIX のシェルで 1 行を走らせる `Command`（`run_shell_line_env` の POSIX の腕）。
    ///
    /// **切り出してあるのは、標準入力を繋ぐ経路（`run_posix_line_stdin`）が同じものを
    /// 要るから**。引用規約（`posix_script` / `bash_quote`）を 2 コピーにすると、
    /// `run_shell_line_env` の doc が言う「呼び出し側で組み立てると無言で壊れる」を
    /// この関数自身がやることになる。**呼ぶ前に `is_posix()` を確かめること**
    /// （Windows のシェルを渡すと bash で走らせてしまう）。
    fn posix_line_command(&self, dir: &str, env: &[&(&str, &str)], line: &str) -> Command {
        let script = posix_script(dir, env, self, line);
        match self {
            ShellConfig::Wsl { distro } => {
                let mut c = silent_command("wsl.exe");
                c.arg("-d")
                    .arg(distro)
                    .arg("-e")
                    .arg("bash")
                    .arg("-c")
                    .arg(script);
                c
            }
            _ => {
                let mut c = silent_command("/bin/sh");
                c.arg("-c").arg(script);
                c
            }
        }
    }

    /// `run_shell_line` に**標準入力**を足したもの（#386）。**POSIX のシェル専用**。
    ///
    /// **秘密を渡す唯一の経路。** SSH 鍵のパスフレーズがここを通る。標準入力なので
    /// argv にもディスクにも環境変数にも載らず、`ps` にも出ない（行そのものは argv に
    /// 出るので、**行に秘密を埋めないこと**）。
    ///
    /// **`run` 系には足せない。** あちらが通る `spawn_piped` は stdin を閉じる（#384。
    /// 閉じないと入力待ちのコマンドが黙って止まる）ので、ここだけ別に spawn する。
    ///
    /// 書き終えたら閉じる（`drop`）。閉じないと、`cat` のように EOF まで読む相手が
    /// 返ってこない。
    pub fn run_posix_line_stdin(
        &self,
        dir: &str,
        line: &str,
        input: &str,
        timeout: Duration,
    ) -> Result<(i32, String, String), String> {
        if !self.is_posix() {
            return Err("this shell cannot take input on stdin".to_owned());
        }
        run_with_stdin(
            self.posix_line_command(dir, &[], line),
            input,
            timeout,
            "shell",
        )
        .map_err(|e| format!("Failed to run shell: {e}"))
    }

    /// Run a shell command line inside `dir`, returning (exit_code, stdout, stderr)
    /// regardless of exit status (build/lint tools exit non-zero when they find
    /// problems). PATH is augmented so user toolchains (cargo, go, npx) resolve.
    ///
    /// WSL routes through `bash -c` (with `WSL_EXTRA_PATH` prepended). Every
    /// Windows shell routes through `cmd /C` — diagnostic tools live on the
    /// Windows PATH regardless of the project's interactive shell, and cmd honors
    /// PATHEXT so `npx`/`tsc` shims (.cmd) resolve.
    pub fn run_shell_line(
        &self,
        dir: &str,
        line: &str,
        timeout: Duration,
    ) -> Result<(i32, String, String), String> {
        self.run_shell_line_env(dir, &[], line, timeout)
    }

    /// `run_shell_line` の行に埋める 1 つの引数（ファイルのパスなど）。**引用は下の振り分けが
    /// 決める**ので、呼び出し側で組み立てず、振り分けの隣に置く（`run_shell_line_env` の doc
    /// と同じ理由）。POSIX は `bash_quote`、Windows のシェルは `cmd /C` なので `"…"` で包む。
    /// **cmd は `"` の中でも `%` を展開する**ので、`%` と `"` を含む値は断る。
    pub fn line_arg(&self, s: &str) -> Result<String, String> {
        if self.is_posix() {
            return Ok(bash_quote(s));
        }
        if s.contains(['"', '%']) {
            return Err(format!("unsupported character in argument: {s}"));
        }
        Ok(format!("\"{s}\""))
    }

    /// 外部コマンドが使えるか（`gh` / `vue-preview` の検出）。**`--version` が存在確認を兼ね**
    /// （`which` / `where` を別に叩かない）、**実際に走らせるときと同じ `run_shell_line` を
    /// 通す**。WSL では `WSL_EXTRA_PATH` が前置されるので `~/.local/bin` のものも見つかる。
    /// 素の `run` で探すと、探し方と走らせ方が食い違って「検出できないのに手で打てば動く」
    /// になる。`bin` はこちらが決めた定数だけを渡すこと（行にそのまま埋まる）。
    pub fn has_command(&self, dir: &str, bin: &str) -> bool {
        self.probe_command(dir, bin) == CommandProbe::Found
    }

    /// `has_command` の三値版（`CommandProbe`）。「無いなら入れる」を勧める呼び出し
    /// （`vue_preview_available`、#397）が使う。
    ///
    /// **POSIX（WSL / Unix）で無いと言うのは、シェルの「コマンドが見つからない」の 127 だけ**。
    /// それ以外の非 0 は `wsl.exe` 自体の失敗でも返るので分からない側に置く。**Windows の
    /// シェルは非 0 なら無い**: `run_shell_line` はどれも `cmd /C` で走らせ、見つからないときの
    /// 終了コードは 1（9009 はバッチの中の ERRORLEVEL で、プロセスの終了コードではない。実測）。
    /// cmd 自体を起こせなければ `Err` に来る。時間切れ（冷えた WSL で普通に起きる）は `Unknown`。
    /// そこで「無い」と言うと、入っている人に入れ直しを勧め、押せば動いているものを上書きする。
    pub fn probe_command(&self, dir: &str, bin: &str) -> CommandProbe {
        const TIMEOUT: Duration = Duration::from_secs(10);
        match self.run_shell_line(dir, &format!("{bin} --version"), TIMEOUT) {
            Ok((0, _, _)) => CommandProbe::Found,
            Ok((code, _, _)) if code == 127 || !self.is_posix() => CommandProbe::Missing,
            _ => CommandProbe::Unknown,
        }
    }

    /// `run_shell_line` plus environment variables for that one command. The
    /// quoting differs per shell (`export VAR=v; cmd` under bash, `set "VAR=v" && cmd`
    /// under cmd), so it lives here next to the dispatch that decides which shell
    /// actually runs — a caller assembling the prefix itself breaks silently when
    /// this dispatch changes. Values containing `"` are dropped: cmd cannot quote
    /// them, and every current caller passes a path.
    pub fn run_shell_line_env(
        &self,
        dir: &str,
        env: &[(&str, &str)],
        line: &str,
        timeout: Duration,
    ) -> Result<(i32, String, String), String> {
        let env: Vec<&(&str, &str)> = env.iter().filter(|(_, v)| !v.contains('"')).collect();
        let cmd = match self {
            // WSL とローカル Unix はスクリプトの字面が同じで、違いは 2 つだけ:
            // PATH の前置（WSL は distro の素の PATH から始まるので要る。ローカルは
            // `augment_process_path` がプロセス側で広げてあるので要らない）と、
            // それを走らせるシェルの起こし方。**引用規約（`bash_quote`）を腕ごとに
            // 書き写さないこと** — この関数の doc が「呼び出し側で組み立てると無言で
            // 壊れる」と言っている当のものが 2 コピーになる。
            // `cd` は `current_dir` ではなくスクリプトに入れる。
            s if s.is_posix() => s.posix_line_command(dir, &env, line),
            _ => {
                // `current_dir` + `raw_arg` avoids the cmd.exe/Rust quoting clash
                // that `cmd /C "cd /d ..."` triggers; cmd starts in `dir`, so
                // relative tools (node_modules/.bin, npx) resolve correctly.
                let assigns: String = env
                    .iter()
                    .map(|(k, v)| format!("set \"{k}={v}\" && "))
                    .collect();
                let mut c = silent_command("cmd.exe");
                c.current_dir(dir);
                c.arg("/C");
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    c.raw_arg(format!("{assigns}{line}"));
                }
                #[cfg(not(windows))]
                {
                    c.arg(format!("{assigns}{line}"));
                }
                c
            }
        };
        let output = spawn_with_timeout(cmd, "shell", timeout)?;
        // cmd 経由（Windows のシェル）では、cmd 自身のエラー文や組み込みコマンドの出力が
        // コンソールの文字コードで来る。
        Ok((
            output.status.code().unwrap_or(-1),
            decode_console_output(output.stdout),
            decode_console_output(output.stderr),
        ))
    }

    /// Path to the null device for this shell environment.
    pub fn null_device(&self) -> &'static str {
        if self.is_posix() { "/dev/null" } else { "NUL" }
    }

    /// `run_raw` の待ち時間を選べる版。30 秒では足りない処理（worktree の作成とファイルの
    /// コピー、#478）が使う。
    pub(crate) fn run_with_timeout(
        &self,
        program: &str,
        args: &[&str],
        timeout: Duration,
    ) -> Result<std::process::Output, String> {
        spawn_with_timeout(self.command(program, args), program, timeout)
    }

    /// **対話ログインシェル（`-lic`）に 1 問聞く。** POSIX 側でしか意味を持たない
    /// （`None` を返す）。
    ///
    /// `run_shell_line` との違いは「どんな環境で走るか」。あちらは非対話で、rc ファイルを
    /// 読まない。**利用者の PATH は rc の中にある**ことが多く（nvm / fnm / asdf / mise /
    /// Homebrew はどれもそう）、Pike のターミナルは対話シェルなので、**ターミナルと同じ
    /// 答えが欲しい問いはこちらを通す**。例外は `pike_path`: WSL のターミナルはログイン
    /// シェルではないので、ログインシェルの PATH と違いうることまで問う側は自分で起こす。
    ///
    /// 契約が 3 つあり、**呼び出し側に書かせない**（`claude_usage/config.rs` の環境変数
    /// プローブと `agents.rs` の検出が同じものを 2 回書いていた）:
    ///
    /// - **履歴を触らせない**（[`interactive_script`]）
    /// - **終了コードは見ない。** 対話シェルは job control の警告を出すし、`.bashrc` の
    ///   中身次第で非 0 で終わる
    /// - **起こすのは WSL なら distro の `bash`、ローカル Unix なら利用者のログインシェル**
    ///   （macOS の既定は zsh で、PATH は `.zshrc` にある）。`-lic` の綴りは bash と zsh で
    ///   同じ意味を持つ
    ///
    /// 拾い方は `marker_values` と対。`.bashrc` はバナーを出すことがある（この開発機の
    /// WSL は `git status` の結果を出す）ので、行の位置では選べない。
    pub fn run_login_script(&self, script: &str, timeout: Duration) -> Option<String> {
        if !self.is_posix() {
            return None;
        }
        let program = self.login_shell_program();
        let out = self
            .run_with_timeout(&program, &["-lic", &interactive_script(script)], timeout)
            .ok()?;
        Some(into_lossy_string(out.stdout))
    }

    /// `-lic` で起こすシェル。**WSL は distro の `bash`、ローカル Unix は利用者の
    /// ログインシェル**（PTY が起動するものと同じ。macOS の既定は zsh で、PATH は
    /// `.zshrc` にある）。`-lic` の綴りは bash と zsh で同じ意味を持つ。
    fn login_shell_program(&self) -> String {
        match self {
            ShellConfig::Wsl { .. } => "bash".to_owned(),
            _ => self.unix_program(),
        }
    }
}

/// 対話の bash / zsh に渡す行を包む。**`unset HISTFILE` を先頭に置く**: 対話シェルは終了時に
/// 履歴を書き戻すので、落とさないと `HISTSIZE` の設定次第でプローブが利用者の
/// `.bash_history` を削りうる。
pub(crate) fn interactive_script(body: &str) -> String {
    format!("unset HISTFILE\n{body}\nexit 0")
}

/// `run_login_script` に待てる時間。**呼び出し側に置かない**: rc を読ませるぶん非対話より
/// 長く要る、というのは問いの性質ではなくシェルの性質なので、起こし方の契約と同じ場所に置く。
pub const LOGIN_PROBE_TIMEOUT: Duration = Duration::from_secs(30);

/// 目印（`<tag>\t<値>`）の付いた行の値。**行の位置や「空でない行」では選べない**
/// （`run_login_script` の doc）ので、プローブの出力はこれで拾う。
pub fn marker_values(stdout: &str, tag: &str) -> Vec<String> {
    stdout
        .lines()
        .filter_map(|line| line.trim_start().strip_prefix(tag)?.strip_prefix('\t'))
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .collect()
}

/// Pipe stdout/stderr and spawn `cmd`.
///
/// **stdin は閉じる（#384）。** 閉じないと Pike のプロセスの stdin をそのまま継ぐので、
/// 入力を待つコマンドはタイムアウトまで黙って止まる（`rate.rs` が headless claude に対して
/// 個別にやっていたのと同じ話で、ここに置けば `run` 系の全員に効く）。**こちらに stdin を
/// 書く経路は 1 つも無い**（`Stdio::piped()` を stdin に設定している箇所が無く、
/// `child.stdin` を取り出す者も居ない）ので、閉じて失うものが無い。
///
/// **これだけでは ssh のパスフレーズ待ちは止まらない**（あれは stdin ではなく `/dev/tty` を
/// 開く。`wsl.exe` 越しでは stdio を 3 つとも繋ぎ替えても開けることを実測した）。そちらは
/// `git::ssh_config_arg` が `BatchMode=yes` で受け持つ。
fn spawn_piped(mut cmd: Command, label: &str) -> Result<std::process::Child, String> {
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to run {label}: {e}"))
}

/// Pipe stdout/stderr, spawn `cmd`, and wait up to `timeout`, returning the raw
/// Output regardless of exit status (the process tree is killed on timeout).
pub(crate) fn spawn_with_timeout(
    cmd: Command,
    label: &str,
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let wsl = wsl_health::target_of(&cmd);
    spawn_and_wait(wsl, cmd, label, timeout)
}

/// `spawn_with_timeout` と同じだが、時間切れになっても WSL が固まっていないかを確かめない（#791）。
/// 人の操作（1Password のロック解除、署名の承認）や回線を待つコマンドが使う。WSL が健康でも
/// 時間切れになるので、手がかりにならない。
fn spawn_unwatched(
    cmd: Command,
    label: &str,
    timeout: Duration,
) -> Result<std::process::Output, String> {
    spawn_and_wait(None, cmd, label, timeout)
}

fn spawn_and_wait(
    wsl: Option<Option<String>>,
    cmd: Command,
    label: &str,
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let child = spawn_piped(cmd, label)?;
    let pid = child.id();
    wait_with_timeout(wsl, pid, timeout, label, move || child.wait_with_output())
}

/// `spawn_capped_lines` の結果。
pub struct CappedRun<T> {
    pub items: Vec<T>,
    pub code: i32,
    pub stderr: String,
}

impl<T> CappedRun<T> {
    /// 終了コードと stderr はそのままに、読んだものだけを作り変える。
    pub fn map_items<U>(self, f: impl FnOnce(Vec<T>) -> Vec<U>) -> CappedRun<U> {
        CappedRun {
            items: f(self.items),
            code: self.code,
            stderr: self.stderr,
        }
    }
}

/// stdout を 1 行ずつ読み、`cap` 件そろったところで打ち切る（#257）。
///
/// **出力を全部溜める `run` 系との違いはここだけ。** あちらは子の出力をメモリに溜めてから
/// 返すので、検索のように「大量に出るが先頭しか要らない」コマンドでは、作らせたものの
/// 大半を捨てることになる（`function` の検索で rg が 8.3MB を作り、実測 2,054ms。打ち切ると
/// 215ms で、検索そのものは 22ms しか使っていない）。rg には**全体**の件数上限にあたる
/// フラグが無い（`--max-count` はファイルごと）ので、受け取る側で止めるしかない。
///
/// 止め方は**パイプを閉じること**。読み手が居なくなれば書き手は失敗して自分から終わる。
/// `kill` も撃つが、WSL では `wsl.exe` を殺してもディストロの中のプロセスには届かないので、
/// 効いているのはパイプのほう。
///
/// stderr は別スレッドで吸う。読まずに放っておくと、エラーを大量に出すコマンドがパイプを
/// 埋めたところで止まり、こちらは stdout を待ち続ける。
pub fn spawn_capped_lines<T: Send + 'static>(
    cmd: Command,
    label: &str,
    cap: usize,
    parse: impl FnMut(&str) -> Option<T> + Send + 'static,
) -> Result<CappedRun<T>, String> {
    let wsl = wsl_health::target_of(&cmd);
    let mut child = spawn_piped(cmd, label)?;
    let pid = child.id();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("{label}: no stdout pipe"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| format!("{label}: no stderr pipe"))?;

    let stderr_thread = std::thread::spawn(move || drain_stderr(stderr));

    wait_with_timeout(wsl, pid, DEFAULT_TIMEOUT, label, move || {
        // 読みで失敗しても後始末は必ず通す。`?` で抜けると、殺さないまま `Child` を drop
        // することになり、子とスレッドが残る。
        let read = read_capped(stdout, cap, parse);

        // もう終わっていれば kill は失敗するが、それは想定どおり。
        let _ = child.kill();
        let status = child.wait();
        let stderr = stderr_thread.join().unwrap_or_default();

        Ok(CappedRun {
            items: read?,
            code: status?.code().unwrap_or(-1),
            stderr,
        })
    })
}

/// `cap` 件そろうまで行を読む。抜けた時点で `stdout` は落ちている＝パイプが閉じている。
fn read_capped<T>(
    stdout: std::process::ChildStdout,
    cap: usize,
    mut parse: impl FnMut(&str) -> Option<T>,
) -> std::io::Result<Vec<T>> {
    let mut items = Vec::new();
    let mut reader = BufReader::new(stdout);
    let mut raw = Vec::new();
    while items.len() < cap {
        raw.clear();
        if reader.read_until(b'\n', &mut raw)? == 0 {
            break;
        }
        // 行ごとに lossy 変換する。grep は任意のバイトを流すので、不正な UTF-8 で全体を
        // 失敗させない（`run` 系も出力全体に対して同じことをしている）。
        let line = String::from_utf8_lossy(&raw);
        if let Some(item) = parse(line.trim_end_matches(['\n', '\r'])) {
            items.push(item);
        }
    }
    Ok(items)
}

/// 子プロセスの出力を `String` にする。**正常な UTF-8 なら 1 バイトも写さない**（#382）。
///
/// **`String::from_utf8_lossy(&bytes).into_owned()` を書かないこと。** あれは正常な
/// UTF-8 に対して `Cow::Borrowed` を返すので、`into_owned()` が出力の全長を memcpy する。
/// ここを通るのは Pike のほぼ全部の外部コマンドで、`git status`（10 秒ポーリング ×
/// ウィンドウ数）・`git diff`（ファイルを開くたび、保存のたび）・
/// `cargo check --message-format=json`（数 MB）が含まれる。
///
/// `from_utf8` は成功すれば `Vec` のバッファをそのまま `String` にする。壊れたバイトが
/// 混じっていたときだけ、これまでどおり置換文字を入れて作り直す（結果は同じ）。
pub fn into_lossy_string(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

/// Windows のコンソールのプログラム（cmd の組み込みコマンドとエラー文、`where` など）の
/// 出力を読む。**UTF-8 として読めなければ、コンソールの文字コード（OEM。日本語の Windows
/// では Shift_JIS）で読み直す。**
///
/// パイプへ書くときの文字コードはプログラムごとに違い、1 回の出力に混ざりうる（`git` や
/// `node` は UTF-8、cmd の「認識されていません」は OEM）。UTF-8 を先に試すのは、Shift_JIS
/// の日本語が UTF-8 として正しく読めることはまず無いため。`into_lossy_string` で読むと
/// 日本語が置換文字に化け、それがパスならそのまま化けたパスとして使われる。
///
/// Windows 以外では `into_lossy_string` と同じ（OEM の文字コードという考えが無い）。
#[cfg(windows)]
pub fn decode_console_output(bytes: Vec<u8>) -> String {
    // SAFETY: 引数を取らず、システムの設定を返すだけ。
    let cp = unsafe { windows::Win32::Globalization::GetOEMCP() };
    match codepage_encoding(cp) {
        Some(enc) => decode_or(bytes, enc),
        None => into_lossy_string(bytes),
    }
}

#[cfg(not(windows))]
pub fn decode_console_output(bytes: Vec<u8>) -> String {
    into_lossy_string(bytes)
}

/// UTF-8 として読み、読めない**行だけ** `fallback` で読む。
///
/// **行ごとに決める。** 全体で決めると、1 行だけ Shift_JIS が混ざった出力（Problems の
/// リンタが元のソース行を引用する、cmd のエラー文が UTF-8 の出力に挟まる）で UTF-8 の
/// 行まで Shift_JIS として読み、日本語が化けるうえ、2 バイト文字が後ろの `:` を
/// 取り込んで `path:line:col:` の解析が外れる。
#[cfg(any(windows, test))]
fn decode_or(bytes: Vec<u8>, fallback: &'static encoding_rs::Encoding) -> String {
    let bytes = match String::from_utf8(bytes) {
        Ok(s) => return s,
        Err(e) => e.into_bytes(),
    };
    let mut out = String::with_capacity(bytes.len());
    for line in bytes.split_inclusive(|&b| b == b'\n') {
        match std::str::from_utf8(line) {
            Ok(s) => out.push_str(s),
            Err(_) => out.push_str(&fallback.decode_without_bom_handling(line).0),
        }
    }
    out
}

/// コードページ番号から encoding_rs の文字コードへ。**encoding_rs に無いもの（437 / 850 など
/// 西欧の OEM）は `None`**（置換文字で読む。これまでと同じ）。
#[cfg(windows)]
fn codepage_encoding(cp: u32) -> Option<&'static encoding_rs::Encoding> {
    use encoding_rs::{BIG5, EUC_KR, Encoding, GBK, IBM866, SHIFT_JIS, UTF_8};
    match cp {
        932 => Some(SHIFT_JIS),
        936 => Some(GBK),
        949 => Some(EUC_KR),
        950 => Some(BIG5),
        866 => Some(IBM866),
        65001 => Some(UTF_8),
        874 | 1250..=1258 => Encoding::for_label(format!("windows-{cp}").as_bytes()),
        _ => None,
    }
}

/// 1 行ずつ読む。**バッファを 1 本使い回す**（#382）。
///
/// **`BufReader::lines()` を使わないこと。** あれは行ごとに `String` を確保する。
/// ここを通るのは使用量の集計（Claude の稼働中セッションの JSONL は数 MB・数万行まで
/// 育つうえ、30 秒ごとのポーリングで舐め直す）と、WSL の `inotifywait` の出力
/// （ビルド 1 回で数千行が流れる）。しかも大半は `contains` の前置フィルタや
/// 区切りの検査で即座に捨てられるので、確保したぶんはほぼそのまま無駄になる。
///
/// **ファイルにも子プロセスの stdout にも使う**ので `impl Read` で受ける。
///
/// `on_line` が `false` を返したら止める（先頭だけ読む利用者のため）。行末の改行は
/// 落として渡す（`lines()` と同じく `\r\n` も）。
///
/// **UTF-8 として読めない行も渡す**（置換文字を入れた形で）。**飛ばさないのが要点**:
/// 読んだ量を数えているのは閉包の側なので、飛ばすとその行が 1 バイトも数えられず、
/// 呼び出し側のバイト上限が上限でなくなる（壊れた行を多く含むファイルで、`read_session`
/// が 1MB の枠を超えて末尾まで読む形になっていた）。読めない行は `contains` にも
/// `from_str` にも当たらないので、渡しても捨てられるだけ。**打ち切りもしない**:
/// 壊れたバイトが 1 本混ざっただけでファイルの残りが集計から消えるのは割に合わない。
/// 子プロセスの出力を `into_lossy_string` で受けているのと同じ判断。
///
/// **読む量の上限は持たない。** 要る利用者が `read += line.len() + 1` で数えて `false` を
/// 返す（3 か所が同じ 2 行を持つ）。ここへ移すと「上限をまたいだ 1 行を処理するか」が
/// 全員で揃ってしまい、いま揃っていない（`copilot` は捨て、`sessions` は処理する）ぶんの
/// 挙動が変わる。4MB の枠に対して 1 行の差なので実害は無いが、確保を減らす変更で
/// 挙動を動かす理由が無い。
///
/// **`?` で関数ごと抜けたい読み手は `lines()` のままでよい。** 閉包の中からは
/// 関数を抜けられないので、旗に置き換えることになって読みにくくなる
/// （例: `codex_usage` の `session_head`。あちらは先頭 256KB だけを読む）。
pub fn for_each_line(source: impl Read, mut on_line: impl FnMut(&str) -> bool) {
    let mut reader = BufReader::new(source);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        // `read_line` ではなく `read_until`。あちらは読めないバイトを `Err` にして
        // 消費した行数を捨てるので、上の「渡す」が書けない。
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        // 正常な UTF-8 なら `Cow::Borrowed`（確保ゼロ）。読めない行のときだけ作り直す。
        let line = String::from_utf8_lossy(&buf);
        if !on_line(line.trim_end_matches(['\n', '\r'])) {
            return;
        }
    }
}

/// 覚えておく stderr の上限。理由を当てるのに要るのは先頭だけ。DB ビューワのコンテナの exec
/// （`db::exec_drain`）も同じ上限を使う。
pub const STDERR_KEEP_MAX: usize = 64 * 1024;

/// 子プロセスの stderr を**最後まで吸いながら**、先頭 `STDERR_KEEP_MAX` バイトだけ残す。
///
/// **上限で読むのをやめないこと。** `Read::take` は上限で EOF を返すので、抜けた時点で
/// 読み側のパイプが閉じる。以後 stderr へ書いた子は broken pipe（Linux なら SIGPIPE）で
/// 落ちるので、「保持する量を切る」つもりの上限が「それ以上書いたら子を殺す」になる。
/// 上限に当たった `inotifywait` はディレクトリの数だけ `Failed to watch …` を出すので、
/// これは普通に起きる。
///
/// **`read_to_string` も使わないこと。** 不正な UTF-8 で `Err` になり、**buf を空のまま
/// 残す**（`rust.md` が子プロセスの出力に lossy 変換を義務付けているのはこのため）。
/// `wsl.exe` 自身のエラー（distro が無い・止まっている）は UTF-16 で出るので、読めない
/// ときこそ手がかりが丸ごと消える。`for_each_line` が行ごとに lossy 変換するので、
/// ここはそれに乗る（＝上限はバイトではなく行の境目で当たる）。
pub fn drain_stderr(source: impl Read) -> String {
    let mut kept = String::new();
    for_each_line(source, |line| {
        if kept.len() < STDERR_KEEP_MAX {
            kept.push_str(line);
            kept.push('\n');
        }
        // 上限を超えても `true`。捨てるのは覚える量だけで、吸うのは最後まで。
        true
    });
    kept
}

/// `(終了コード, stdout, stderr)` に読み替える。
fn decoded_output(output: std::process::Output) -> (i32, String, String) {
    (
        output.status.code().unwrap_or(-1),
        decode_console_output(output.stdout),
        decode_console_output(output.stderr),
    )
}

/// 成功なら stdout、失敗なら stderr を添えたエラー。
fn stdout_on_success(output: std::process::Output, label: &str) -> Result<String, String> {
    if !output.status.success() {
        let stderr = decode_console_output(output.stderr);
        return Err(format!("{label} error: {stderr}"));
    }
    Ok(decode_console_output(output.stdout))
}

/// `cmd` を起こし、`input` を標準入力に書いて閉じ、`(終了コード, stdout, stderr)` を返す。
/// `ShellConfig::run_posix_line_stdin` と、Windows のホストの `gh` を直に起こす経路
/// （`settings_gist.rs`）が共有する。
///
/// **書き終えたら閉じる**（`drop`）。閉じないと、`cat` のように EOF まで読む相手が返って
/// こない。起こせなかったときの `io::Error` はそのまま返す（呼び出し側が「見つからない」を
/// 見分ける）。
pub fn run_with_stdin(
    mut cmd: Command,
    input: &str,
    timeout: Duration,
    label: &str,
) -> Result<(i32, String, String), RunError> {
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::piped());
    let wsl = wsl_health::target_of(&cmd);
    let mut child = cmd.spawn().map_err(RunError::Spawn)?;
    let pid = child.id();
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write as _;
        // 書けなかったこと自体は失敗にしない（子が既に終わっていれば broken pipe に
        // なる）。答えは終了コードで分かる。
        let _ = stdin.write_all(input.as_bytes());
    }
    let output = wait_with_timeout(wsl, pid, timeout, label, move || child.wait_with_output())
        .map_err(RunError::Wait)?;
    Ok((
        output.status.code().unwrap_or(-1),
        into_lossy_string(output.stdout),
        into_lossy_string(output.stderr),
    ))
}

/// `run_with_stdin` の失敗。起こせなかった（`Spawn`）と、起こしたあと待てなかった（時間切れ
/// など）を分ける。
#[derive(Debug)]
pub enum RunError {
    Spawn(std::io::Error),
    Wait(String),
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RunError::Spawn(e) => write!(f, "{e}"),
            RunError::Wait(e) => write!(f, "{e}"),
        }
    }
}

/// Run a closure in a background thread with a timeout.
/// If the timeout expires, the process tree rooted at `pid` is killed via `taskkill`.
/// Used by both `ShellConfig::run_with_timeout` and `fs::write_bytes`.
///
/// `wsl` は `wsl_health::target_of` の答え。時間切れになったら、WSL が固まっていないかを
/// 裏で確かめる（#769）。確かめなくてよい呼び出しは `None` を渡す。**`label` はそのログに
/// 残る**ので、引数やパスを入れない。
pub fn wait_with_timeout<T: Send + 'static>(
    wsl: Option<Option<String>>,
    pid: u32,
    timeout: Duration,
    label: &str,
    f: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    match rx.recv_timeout(timeout) {
        Ok(result) => result.map_err(|e| format!("Failed to run {label}: {e}")),
        Err(_) => {
            // Fire-and-forget so a slow kill doesn't block the caller
            let pid_str = pid.to_string();
            std::thread::spawn(move || {
                // Windows は taskkill /T がプロセスツリーごと落とす。Unix には
                // 相当するものが無いので、少なくとも当該プロセスは確実に落とす
                // （子まで追うには setsid してプロセスグループを作る必要があり、
                // portable-pty を通らないこの経路では割に合わない）。
                let (program, args): (&str, Vec<&str>) = if cfg!(windows) {
                    ("taskkill", vec!["/F", "/T", "/PID", &pid_str])
                } else {
                    ("kill", vec!["-9", &pid_str])
                };
                let _ = silent_command(program)
                    .args(args)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            });
            if let Some(distro) = wsl {
                wsl_health::suspect(distro, &format!("{label}, {}s", timeout.as_secs()));
            }
            // この綴りはフロントの `lib/gitErrors.ts` が `timeout` の案内を出すために見ている（#436）。
            // Rust で見分けるときは `is_timeout` を使う。
            Err(format!("{label} timed out after {}s", timeout.as_secs()))
        }
    }
}

/// `wait_with_timeout`（と、同じ綴りで返す `db` の `exec_drain`）の時間切れのエラーか。
pub fn is_timeout(error: &str) -> bool {
    error.contains("timed out after")
}

/// Canonicalize a Windows-style path for case-insensitive comparison: forward
/// slashes → backslashes, trailing separators stripped, lowercased.
fn normalize_win_path(p: &str) -> String {
    p.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// Match a session/agent cwd against a project root. Windows paths compare
/// case-insensitively; WSL paths are case-sensitive (trailing `/` ignored).
/// Shared by `claude_usage` and `codex_usage` (the single comparison that
/// decides whether a tool session belongs to the current project).
pub fn cwd_matches_root(shell: &ShellConfig, cwd: &str, root: &str) -> bool {
    if shell.is_posix() {
        cwd.trim_end_matches('/') == root.trim_end_matches('/')
    } else {
        win_path_eq(cwd, root)
    }
}

/// Windows のパス 2 つが同じ場所を指すか。**文字列を作らずに比べる**（#382）。
///
/// `normalize_win_path` を両辺に掛けると 1 回の比較で `String` が 4 本できる
/// （`replace` と `to_lowercase` がそれぞれ 1 本ずつ）。ここは使用量の集計が記録の件数だけ
/// 回すところで、POSIX 側は元から無確保なので、**同じ問いの 2 つの腕で確保が揃っていない**
/// という形でもあった。
///
/// ASCII なら畳んで比べ、そうでなければこれまでどおり作って比べる。`to_lowercase` は
/// Unicode の規則（ギリシャ語の語末シグマなど）を持つので、**非 ASCII の答えは変えない**。
///
/// **「配下か」を見る `cwd_under_root` は確保する側のまま。** あちらは一致ではなく
/// 残りが要る（`starts_with_segment` に渡す）ので、同じ畳み方では書けない。呼ぶのは
/// hook の申告の突き合わせで、件数は集計側よりずっと少ない。
fn win_path_eq(a: &str, b: &str) -> bool {
    let a = a.trim_end_matches(['/', '\\']);
    let b = b.trim_end_matches(['/', '\\']);
    if a.is_ascii() && b.is_ascii() {
        let sep = |c: u8| if c == b'/' { b'\\' } else { c };
        return a.len() == b.len()
            && a.bytes()
                .zip(b.bytes())
                .all(|(x, y)| sep(x).eq_ignore_ascii_case(&sep(y)));
    }
    normalize_win_path(a) == normalize_win_path(b)
}

/// エポック秒。時計が壊れているときは 0（比較に使うだけで、0 なら「最も古い」）。
///
/// `agent_usage` にある同名の関数は `Option` を返す別物で、あちらは「値が無い」を
/// そのまま欄の欠落として出す。こちらの 2 つの利用者（レート取得の試行時刻、hook の
/// 申告の時刻）はどちらも比較にしか使わないので、分岐を持たない。
pub fn epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// `s` が `prefix` で始まり、その直後が区切り `sep` か。
///
/// **前置を `format!("{prefix}/")` で組んでから `starts_with` に渡さない**（#382）。
/// 判定 1 回につき捨てるだけの文字列を 1 つ作ることになる。
///
/// **「配下か」を見る述語はここを通す。** 以前は同じ判定が 3 通りの綴りで散っていた
/// （`diagnostics` の `is_at_or_under`、`tasks` の `is_self_or_ancestor` は byte index
/// で区切りを見ていた、`lib.rs` の `is_under_root` は `format!` で前置を組んでいた）。
/// 完全一致を含めるか、区切りが 1 種か 2 種か、比べる前に正規化するかは**呼び出し側の
/// 政策**なので、ここには持ち込まない。
pub fn starts_with_segment(s: &str, prefix: &str, sep: char) -> bool {
    s.strip_prefix(prefix)
        .is_some_and(|rest| rest.starts_with(sep))
}

/// Git Bash の MSYS パス（`/c/Users/x`）を Windows のパスに直す（#373）。
///
/// **直せないものがある**ので `Option`。`/usr/bin` のように Git のインストール先へ
/// 写されるパスはドライブ文字を持たないので、Windows の名前が決まらない。呼ぶ側は
/// `None` を「その場所は名前を付けられない」として扱う（`pty_get_cwd` の doc）。
///
/// `/cygdrive/` は Cygwin の形。Git Bash は使わないが、同じ規則で直せるので受ける。
pub fn msys_to_windows(path: &str) -> Option<String> {
    let rest = path.strip_prefix('/')?;
    let rest = rest.strip_prefix("cygdrive/").unwrap_or(rest);
    let mut chars = rest.chars();
    let drive = chars.next().filter(|c| c.is_ascii_alphabetic())?;
    let tail = chars.as_str();
    // ドライブ文字の直後は区切りか終端（`/tmp` を `T:` にしない）。
    if !tail.is_empty() && !tail.starts_with('/') {
        return None;
    }
    Some(format!(
        "{}:{}",
        drive.to_ascii_uppercase(),
        if tail.is_empty() {
            "\\".to_owned()
        } else {
            tail.replace('/', "\\")
        }
    ))
}

/// `cwd` がプロジェクトの `root` そのものか、その配下か。
///
/// `cwd_matches_root` が完全一致しか見ないのは、あちらの用途（セッションの記録を
/// プロジェクトへ割り当てる）では配下まで拾うと隣のプロジェクトのぶんまで混ざる
/// ため。こちらは hook の申告（#299）の突き合わせ用で、**`cd src && claude` の
/// ように配下で起動された申告も拾いたい**。区切りと大小の扱いはあちらと共有する。
///
/// **`lib.rs` の `is_under_root` は別の答えを返す**（常に小文字化して `/` へ寄せる）。
/// あちらは CLI のファイル引数をどのウィンドウへ配るかの判定で、WSL でも大小を
/// 無視する。1 本にするなら、まずどちらの意味を採るかを決めることになる。
pub fn cwd_under_root(shell: &ShellConfig, cwd: &str, root: &str) -> bool {
    if cwd_matches_root(shell, cwd, root) {
        return true;
    }
    if shell.is_posix() {
        let root = root.trim_end_matches('/');
        !root.is_empty() && starts_with_segment(cwd, root, '/')
    } else {
        let root = normalize_win_path(root);
        !root.is_empty() && starts_with_segment(&normalize_win_path(cwd), &root, '\\')
    }
}

/// First non-empty line of `text`, clipped so a runaway error can't bloat the
/// payload. `None` when there is nothing to report.
///
/// **外部ツールの失敗をそのまま UI に出す側はここを通す。** 打ち切りが要るのは、
/// シェルの初期化や壊れたツールが 1 行に数 KB を吐くことがあり、それが IPC に載って
/// パネルを埋めるため（`diagnostics` の `ProviderRun.error` と `issues` が共有する）。
pub fn first_line(text: &str) -> Option<String> {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    Some(line.chars().take(200).collect())
}

/// `max` 文字で切り、切ったときだけ末尾に `…` を足す。
///
/// **文字数で切る（バイトではない）。** `&s[..n]` はマルチバイトの途中で panic するし、
/// 通ったとしても壊れた文字が末尾に残る。
///
/// **省略記号を呼び出し側で足さないこと。** 3 つの消費者（セッション一覧の題 2 つと、
/// diff ガターのホバー #322）がそれぞれ書いていたころは、片方に `…` が無く上限も
/// リテラルだった。「切ったかどうか」を知っているのはここだけなので、印もここが付ける。
pub fn truncate_chars(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((at, _)) => format!("{}…", &s[..at]),
        None => s.to_owned(),
    }
}

/// `truncate_chars` の逆向き。**末尾の `max` 文字を残し**、切ったときだけ先頭に `…` を足す
/// （原因が後ろの行に出るエラー出力のため）。
pub fn truncate_chars_tail(s: &str, max: usize) -> String {
    let count = s.chars().count();
    if count <= max {
        return s.to_owned();
    }
    match s.char_indices().nth(count - max) {
        Some((at, _)) => format!("…{}", &s[at..]),
        None => s.to_owned(),
    }
}

/// `ShellConfig::probe_command` の答え。そのままフロントへ返せる形にしてある
/// （`vue_preview_available`。`missing` のときだけ入れ方を案内する）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CommandProbe {
    Found,
    /// シェルが「コマンドが見つからない」と答えた。
    Missing,
    /// 時間切れなどで分からない。**入れ方を勧めない**（入っている人に上書きさせない）。
    Unknown,
}

/// Cache key for things that are per claude/codex *installation* rather than per
/// project — a WSL distro has its own home and its own tool config, the Windows
/// shells all share the host's. Shared so the several caches keyed this way
/// (`claude_usage::config`, `claude_usage::rate`) agree on what counts as one
/// installation.
pub fn install_key(shell: &ShellConfig) -> String {
    match shell {
        ShellConfig::Wsl { distro } => format!("wsl:{distro}"),
        // ホスト上のインストールは 1 つ。Unix と Windows でキーを分けているのは
        // 同じプロセスで両方が出てくることが無いためで、区別のためではない。
        ShellConfig::Unix { .. } => "host".to_owned(),
        _ => "windows".to_owned(),
    }
}

/// 2 つの `install_key` が同じインストールか。**WSL の distro の名前は大小を区別しない**
/// （`wsl -d ubuntu` も `Ubuntu` に当たる。シェルプロファイル・プロジェクト・hook のコマンド行で
/// 綴りが違いうる）。ホストの鍵は小文字の定数なので、全体を大小無視で比べてよい。
/// 鍵そのもの（キャッシュの鍵）は変えない。
pub fn same_install(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// Resolve (and cache per distro) a WSL distro's `$HOME`, as its native Linux path.
pub fn wsl_home_cached(shell: &ShellConfig, distro: &str) -> Option<String> {
    static CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(home) = cache.lock().ok()?.get(distro) {
        return Some(home.clone());
    }
    // `echo $HOME` → e.g. "/home/kan"; take the last line in case of any banner.
    let raw = shell.run_stdout("bash", &["-c", "echo $HOME"]).ok()?;
    let home = raw
        .lines()
        .last()
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/');
    if home.is_empty() {
        return None;
    }
    cache
        .lock()
        .ok()?
        .insert(distro.to_owned(), home.to_owned());
    Some(home.to_owned())
}

/// Map a WSL-native path to the Windows UNC that reaches it, probing the modern
/// `\\wsl.localhost\…` share and falling back to the legacy `\\wsl$\…` one. The
/// share name is decided once per distro (by looking at the distro root, so this
/// works for files as well as directories) and cached.
///
/// Existence of the *target* is not checked — callers that need it say so.
pub fn wsl_native_to_unc(distro: &str, native: &str) -> Option<PathBuf> {
    static CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let host = match cache.lock().ok()?.get(distro) {
        Some(host) => host.clone(),
        None => ["wsl.localhost", "wsl$"]
            .into_iter()
            .find(|host| PathBuf::from(format!("\\\\{host}\\{distro}\\")).is_dir())?
            .to_owned(),
    };
    cache.lock().ok()?.insert(distro.to_owned(), host.clone());
    let tail = native.trim_end_matches('/').replace('/', "\\");
    Some(PathBuf::from(format!("\\\\{host}\\{distro}{tail}")))
}

/// Resolve (and cache per `(distro, subdir)`) a WSL home subdirectory — e.g.
/// `.claude`, `.codex` — as a Windows UNC path. Not cached on failure, so it keeps
/// retrying until the tool has actually written into the distro.
pub fn wsl_home_subdir_cached(shell: &ShellConfig, distro: &str, subdir: &str) -> Option<PathBuf> {
    static CACHE: OnceLock<Mutex<HashMap<(String, String), PathBuf>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let key = (distro.to_owned(), subdir.to_owned());
    if let Some(dir) = cache.lock().ok()?.get(&key) {
        return Some(dir.clone());
    }
    let home = wsl_home_cached(shell, distro)?;
    let dir = wsl_native_to_unc(distro, &format!("{home}/{subdir}")).filter(|p| p.is_dir())?;
    cache.lock().ok()?.insert(key, dir.clone());
    Some(dir)
}

pub fn validate_slug(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 64 {
        return Err(format!("{label} must be 1-64 characters"));
    }
    if !value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("{label} must contain only [a-zA-Z0-9_-]"));
    }
    Ok(())
}

/// シェル識別子（フロントの `shellId`（`src/types/tab.ts`）と同じ表記:
/// `wsl:<distro>` / `cmd` / `powershell` / `pwsh` / `git-bash`）を `ShellConfig`
/// に戻す。ジャンプリストの `--shell=<id>` とトレイの `tray:new-terminal:<id>`
/// が同じ文字列を運ぶ（#240）。**信頼できない入力の入口**なので distro は形だけ
/// 検証する。
pub fn shell_from_id(id: &str) -> Option<ShellConfig> {
    if let Some(distro) = id.strip_prefix("wsl:") {
        // distro 名は `wsl.exe -d <distro>` へ引数として渡るだけでシェル展開はされない
        // ので、弾くのは名前として成立しないものだけにする。**ここを絞りすぎない**:
        // 検出側（`detect_wsl_distros`）は行を trim するだけで、インポートした distro は
        // `Ubuntu (dev)` のように空白も括弧も持てる。落とすとメニューには項目が出たまま
        // ジャンプリストは globalShell で開き（無言で別のシェル）、トレイは何も起きない。
        // 引用符と \ はジャンプリストの引数文字列の引用を壊すので除く。
        let ok = !distro.is_empty()
            && distro.chars().count() <= 64
            && !distro
                .chars()
                .any(|c| c.is_control() || c == '"' || c == '\\');
        return ok.then(|| ShellConfig::Wsl {
            distro: distro.to_owned(),
        });
    }
    // `unix:<絶対パス>`（例 `unix:/bin/zsh`）。distro と違いここはシェルの実行ファイルを
    // 直接 spawn するので、絶対パスであることだけは確かめる（PATH 探索させない）。
    if let Some(program) = id.strip_prefix("unix:") {
        return is_valid_unix_program(program).then(|| ShellConfig::Unix {
            program: program.to_owned(),
        });
    }
    match id {
        "cmd" => Some(ShellConfig::Cmd),
        "powershell" => Some(ShellConfig::Powershell),
        "pwsh" => Some(ShellConfig::Pwsh),
        "git-bash" => Some(ShellConfig::GitBash),
        // 実体はログインシェル。id に焼き込まないのは、`$SHELL` を変えたときに
        // 保存済みのタブが古いシェルを指し続けないようにするため。
        "unix" => Some(ShellConfig::Unix {
            program: String::new(),
        }),
        _ => None,
    }
}

/// メニュー（ジャンプリスト #160 / トレイ #161）に並べるシェル 1 つ分。
/// シェル一覧はフロントの localStorage（`pike:shell-profiles`、マシンローカル）に
/// あって Rust からは読めないので、`menus_refresh` の引数として受け取り、Rust は
/// 表示と `--shell=<id>` の組み立てだけを行う（#240）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuShell {
    /// `shell_from_id` が受け付ける識別子（フロントの `shellId`）
    pub id: String,
    /// 表示ラベル（フロントの `shellProfileLabel`。UI 言語には依存しない固有名）
    pub label: String,
}

/// macOS のメニューに並べる Pike 固有の項目 1 つ分（#254）。
///
/// ラベルはフロントの i18n、アクセラレータは `lib/shortcuts.ts` の `KEY_BINDINGS` に
/// あって、どちらも Rust からは読めない。**Rust に写しを持たせない**ために
/// `menus_refresh` の引数として受け取る（`MenuShell` と同じ理由・同じ経路）。
/// 写しを持っていたころは、同じ操作がメニューとショートカット一覧で別の名前で
/// 呼ばれていた（「コマンドパレット」対「クイックオープン」など 5 件）。
///
/// メニューの構造（サブメニュー・区切り・predefined 項目）は Rust 側が持つ。
/// あれは AppKit の作法であってフロントの持ち物ではない。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuAction {
    /// フロントの `AppActionId`。`pike://menu` の payload としてそのまま返る。
    pub id: String,
    /// 表示ラベル（UI 言語のもの）
    pub label: String,
    /// Tauri のアクセラレータ表記（`Cmd+T`）。無しの項目もある（`Cmd+K` 等、
    /// WebView 側の層が握るキーはメニューに載せてはいけない）
    pub accelerator: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_args_are_quoted_per_shell() {
        let wsl = ShellConfig::Wsl {
            distro: "Ubuntu".to_owned(),
        };
        assert_eq!(
            wsl.line_arg("src/it's.vue").unwrap(),
            bash_quote("src/it's.vue")
        );
        assert_eq!(
            ShellConfig::Cmd.line_arg("src/A B.vue").unwrap(),
            "\"src/A B.vue\""
        );
        assert!(ShellConfig::Powershell.line_arg("src/100%.vue").is_err());
    }

    #[test]
    fn truncate_tail_keeps_the_end() {
        assert_eq!(truncate_chars_tail("あいうえお", 10), "あいうえお");
        assert_eq!(truncate_chars_tail("あいうえお", 2), "…えお");
    }

    /// コンソールの出力は UTF-8 で読めればそのまま、読めなければコンソールの文字コードで
    /// 読み直す（日本語の Windows の cmd は Shift_JIS で書く。実測の `dir` の出力の形）。
    #[test]
    fn console_output_falls_back_to_the_oem_code_page() {
        let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode(r"C:\Users\kan\日本語\同期.json");
        let sjis = sjis.into_owned();
        let oem = encoding_rs::SHIFT_JIS;
        assert_eq!(
            decode_or(sjis.clone(), oem),
            r"C:\Users\kan\日本語\同期.json"
        );
        // UTF-8 で書くプログラム（git など）の出力は、OEM に関係なくそのまま読む。
        assert_eq!(decode_or("日本語".as_bytes().to_vec(), oem), "日本語");
        // **行ごとに決める**: Shift_JIS の行が混ざっても、UTF-8 の行は UTF-8 のまま読む。
        let mut mixed = "a.go:1:2: 日本語の指摘\n".as_bytes().to_vec();
        mixed.extend_from_slice(&sjis);
        assert_eq!(
            decode_or(mixed, oem),
            "a.go:1:2: 日本語の指摘\nC:\\Users\\kan\\日本語\\同期.json"
        );
    }

    /// 対応表に無いコードページ（西欧の OEM）は `None`＝置換文字で読む。
    #[cfg(windows)]
    #[test]
    fn codepages_map_to_encodings() {
        assert_eq!(codepage_encoding(932), Some(encoding_rs::SHIFT_JIS));
        assert_eq!(codepage_encoding(1252), Some(encoding_rs::WINDOWS_1252));
        assert_eq!(codepage_encoding(874), Some(encoding_rs::WINDOWS_874));
        assert!(codepage_encoding(437).is_none());
    }

    /// 通知の宛先は**自分のビルドが先頭で、もう一方も必ず入る**（#333）。片方しか
    /// 見ていないと、開発版とインストール版のあいだで hook の通知が届かない。
    ///
    /// **先頭が入れ替わると通知以外も壊れる**: `app_identifier()` はこの先頭を返し、
    /// single-instance のミューテックス名と CLI の転送（`wait.rs`）がそれを読むので、
    /// `pike file.rs` と `pike --wait` が相手のビルドへ飛ぶ。
    #[cfg(windows)]
    #[test]
    fn app_identifiers_start_with_this_build_and_include_the_other() {
        assert_eq!(
            identifiers_for(true),
            [DEBUG_IDENTIFIER, RELEASE_IDENTIFIER]
        );
        assert_eq!(
            identifiers_for(false),
            [RELEASE_IDENTIFIER, DEBUG_IDENTIFIER]
        );
    }

    /// **複合コマンドを渡しても構文が壊れないこと。** `VAR=v cmd` の前置は単純コマンド
    /// にしか付けられないので、以前の書き方では `for … do … done` を渡した瞬間に
    /// bash が `syntax error near unexpected token 'do'` で落ちていた（#275）。
    #[test]
    fn posix_script_exports_so_compound_commands_survive() {
        let script = posix_script(
            "/home/kan/proj",
            &[],
            &ShellConfig::Wsl {
                distro: "Ubuntu".into(),
            },
            "for c in claude; do command -v \"$c\"; done",
        );
        assert!(script.contains("export PATH="));
        // 代入の直後がループの先頭に来ない（`;` で切れている）。
        assert!(!script.contains("$PATH\" for "));
        assert!(script.contains("$PATH\"; for "));
    }

    /// `WSLENV` は既にある名前を 2 度入れない（`wslenv_with`）。
    #[test]
    fn wslenv_adds_each_name_once() {
        assert_eq!(wslenv_with("", &["A", "B"]), "A:B");
        assert_eq!(wslenv_with("A", &["A", "B"]), "A:B");
        // フラグ付きで既に入っているものも「ある」とみなす。
        assert_eq!(wslenv_with("A/p:C", &["A", "B"]), "A/p:C:B");
        assert_eq!(wslenv_with("C", &[]), "C");
        // 足す側がフラグ付きでも、名前が同じなら重ねない（#437）。
        assert_eq!(wslenv_with("A", &["B/l"]), "A:B/l");
        assert_eq!(wslenv_with("A:B/l", &["B/l", "B"]), "A:B/l");
    }

    /// **目印の付いた行だけを拾う。** `.bashrc` はバナーを出すことがある（この開発機の
    /// WSL は `git status` の結果を出す）ので、行の位置や「空でない行」では選べない。
    #[test]
    fn marker_values_ignores_shell_banners() {
        let out = "On branch main\nPIKE\tclaude\nnothing to commit\n  PIKE\tcodex  \nPIKE\t\n";
        assert_eq!(marker_values(out, "PIKE"), vec!["claude", "codex"]);
    }

    /// 対話シェルが `\r\n` で返しても値に混ぜない（`CLAUDE_CONFIG_DIR` の解決が
    /// これに依存している）。
    #[test]
    fn marker_values_trim_carriage_returns() {
        assert_eq!(
            marker_values("PIKE\t/home/kan/.claude-ai\r\n", "PIKE"),
            vec!["/home/kan/.claude-ai"]
        );
    }

    #[test]
    fn login_shell_is_bash_under_wsl_and_the_users_shell_locally() {
        assert_eq!(
            ShellConfig::Wsl {
                distro: "Ubuntu".into()
            }
            .login_shell_program(),
            "bash"
        );
        assert_eq!(
            ShellConfig::Unix {
                program: "/bin/zsh".into()
            }
            .login_shell_program(),
            "/bin/zsh"
        );
    }

    #[test]
    fn posix_script_exports_caller_env() {
        let env = ("CLAUDE_CONFIG_DIR", "/home/kan/.claude-ai");
        let script = posix_script(
            "/tmp",
            &[&env],
            &ShellConfig::Unix {
                program: String::new(),
            },
            "claude -p /usage",
        );
        assert!(script.contains("export CLAUDE_CONFIG_DIR=/home/kan/.claude-ai; "));
        // ローカル Unix は PATH を足さない（`augment_process_path` が済ませている）。
        assert!(!script.contains("export PATH="));
    }

    #[test]
    fn shell_from_id_round_trips_menu_ids() {
        assert!(matches!(
            shell_from_id("powershell"),
            Some(ShellConfig::Powershell)
        ));
        assert!(matches!(
            shell_from_id("git-bash"),
            Some(ShellConfig::GitBash)
        ));
        assert!(
            matches!(shell_from_id("wsl:Ubuntu-24.04"), Some(ShellConfig::Wsl { distro }) if distro == "Ubuntu-24.04")
        );
        // A distro name is required, and only name-shaped ones are accepted:
        // the id reaches us from CLI args and tray menu ids.
        assert!(shell_from_id("wsl").is_none());
        assert!(shell_from_id("wsl:").is_none());
        // Imported distros can carry spaces and punctuation — those must work.
        assert!(
            matches!(shell_from_id("wsl:Ubuntu (dev)"), Some(ShellConfig::Wsl { distro }) if distro == "Ubuntu (dev)")
        );
        assert!(shell_from_id("wsl:a\"b").is_none());
        assert!(shell_from_id("bash").is_none());
    }

    #[test]
    fn shell_from_id_round_trips_unix() {
        assert!(matches!(
            shell_from_id("unix"),
            Some(ShellConfig::Unix { program }) if program.is_empty()
        ));
        assert!(
            matches!(shell_from_id("unix:/bin/zsh"), Some(ShellConfig::Unix { program }) if program == "/bin/zsh")
        );
        // シェルは直接 spawn するので、PATH 探索させる相対名は受け付けない。
        assert!(shell_from_id("unix:zsh").is_none());
        assert!(shell_from_id("unix:").is_none());
    }

    /// フロントが送る既定のシェル（`{ kind: 'unix' }`）が受け取れること。`program` の
    /// `serde(default)` が外れると、`shell` を取る Tauri コマンドが全部落ちる。
    /// `shell_from_id` を通らない経路（serde / project.json）でも同じ規則が効くこと。
    #[test]
    fn unix_program_rejects_values_that_shell_from_id_would_reject() {
        // 相対名は PATH 探索になるので採らない。既定のログインシェルへ落ちる。
        let relative = ShellConfig::Unix {
            program: "zsh".to_owned(),
        };
        assert_eq!(relative.unix_program(), default_unix_shell());
        // 空は「既定に任せる」の意味。
        let empty = ShellConfig::Unix {
            program: String::new(),
        };
        assert_eq!(empty.unix_program(), default_unix_shell());
        // 絶対パスはそのまま通る。
        let absolute = ShellConfig::Unix {
            program: "/bin/bash".to_owned(),
        };
        assert_eq!(absolute.unix_program(), "/bin/bash");
    }

    #[test]
    fn unix_shell_deserializes_without_program() {
        let shell: ShellConfig = serde_json::from_str(r#"{"kind":"unix"}"#).unwrap();
        assert!(matches!(shell, ShellConfig::Unix { program } if program.is_empty()));
        let shell: ShellConfig =
            serde_json::from_str(r#"{"kind":"unix","program":"/bin/bash"}"#).unwrap();
        assert!(matches!(shell, ShellConfig::Unix { program } if program == "/bin/bash"));
    }

    /// インストール直後の古い環境（#370）: 自分の置き場が無ければ末尾に足し、
    /// 大小や末尾の `\` が違うだけの既存エントリがあれば触らない。
    #[cfg(windows)]
    #[test]
    fn path_with_dir_appends_install_dir_once() {
        let dir = r"C:\Users\me\AppData\Local\Pike";
        assert_eq!(
            path_with_dir(r"C:\Windows;C:\bin;", dir).as_deref(),
            Some(r"C:\Windows;C:\bin;C:\Users\me\AppData\Local\Pike")
        );
        assert_eq!(path_with_dir("", dir).as_deref(), Some(dir));
        assert_eq!(
            path_with_dir(r"C:\Windows;c:\users\me\appdata\local\pike\", dir),
            None
        );
    }

    /// GUI 起動の最小 PATH（launchd がくれるもの）に Homebrew 等が足され、
    /// 既にあるものは重複しない。
    #[cfg(not(windows))]
    #[test]
    fn augmented_path_appends_missing_dirs_once() {
        let current = "/usr/bin:/bin:/opt/homebrew/bin";
        let got = augmented_path_with(current, "/Users/me", |_| true);
        let dirs: Vec<&str> = got.split(':').collect();

        // 元の並びは先頭に残る（ユーザーの PATH の優先順を壊さない）。
        assert_eq!(&dirs[..3], &["/usr/bin", "/bin", "/opt/homebrew/bin"]);
        // 既にあるものは 1 回だけ。
        assert_eq!(
            dirs.iter().filter(|d| **d == "/opt/homebrew/bin").count(),
            1
        );
        // $HOME は展開される。
        assert!(dirs.contains(&"/Users/me/.cargo/bin"));
    }

    /// 実在しないものは足さない。例外は Pike が入れる先の `~/.local/bin` だけ（#397。
    /// 入れる前に起動していても、入れた直後に見つかるように）。
    #[cfg(not(windows))]
    #[test]
    fn augmented_path_skips_missing_dirs_but_the_install_bin() {
        let got = augmented_path_with("/usr/bin", "/Users/me", |_| false);
        assert_eq!(got, "/usr/bin:/Users/me/.local/bin");
    }

    /// 前置の一致（#382）。
    #[test]
    fn starts_with_segment_wants_a_separator_right_after_the_prefix() {
        for (s, prefix, sep, want) in [
            ("/home/kan/pike/src", "/home/kan/pike", '/', true),
            // 隣り合う名前を配下と読まない（素の `starts_with` との違い）
            ("/home/kan/pike-old", "/home/kan/pike", '/', false),
            // 完全一致は「配下」ではない（呼び出し側が別に見る）
            ("/home/kan/pike", "/home/kan/pike", '/', false),
            (r"c:\src\pike\a", r"c:\src\pike", '\\', true),
            ("/a", "/b", '/', false),
        ] {
            assert_eq!(starts_with_segment(s, prefix, sep), want, "{s} / {prefix}");
        }
    }

    /// Git Bash が OSC 7 で名乗るパスを Windows の名前に直す（#373）。**名前を付けられない
    /// 場所は `None`**（Git のインストール先へ写されるもの）。
    #[test]
    fn msys_paths_become_windows_paths() {
        let win = |p: &str| msys_to_windows(p);
        assert_eq!(
            win("/c/Users/kan/pike").as_deref(),
            Some(r"C:\Users\kan\pike")
        );
        assert_eq!(win("/d/src").as_deref(), Some(r"D:\src"));
        // ドライブの直下。
        assert_eq!(win("/c").as_deref(), Some(r"C:\"));
        assert_eq!(win("/c/").as_deref(), Some(r"C:\"));
        // Cygwin の綴りも同じ規則で直せる。
        assert_eq!(win("/cygdrive/e/tmp").as_deref(), Some(r"E:\tmp"));
        // ドライブ文字に見えるだけのもの（`/tmp` を `T:` にしない）。
        assert_eq!(win("/tmp"), None);
        assert_eq!(win("/usr/bin"), None);
        // Windows のパスはそのまま渡ってくる側（呼び出し側が `/` 始まりだけを通す）。
        assert_eq!(win(r"C:\Users\kan"), None);
    }

    /// **壊れた 1 行でファイルの残りを捨てない**（#382）。使用量の集計がこれを通るので、
    /// 打ち切るとトークン合計が黙って下振れする。
    ///
    /// **飛ばさずに渡す**のも要点で、読んだ量を数えているのは閉包の側。飛ばすと
    /// その行が数えられず、呼び出し側のバイト上限が効かなくなる。
    #[test]
    fn undecodable_lines_are_passed_through_not_fatal() {
        let data: &[u8] = b"first\n\xff\xfe bad\nthird\n";
        let mut seen = Vec::new();
        for_each_line(data, |line| {
            seen.push(line.to_owned());
            true
        });
        assert_eq!(seen.len(), 3, "壊れた行も 1 行として届く: {seen:?}");
        assert_eq!(seen[0], "first");
        assert_eq!(seen[2], "third");
        assert!(
            seen[1].ends_with(" bad"),
            "読めたところは残る: {:?}",
            seen[1]
        );
    }

    /// Windows のパスの突き合わせ（#382）。**確保を減らしても答えを変えない**ことを、
    /// ASCII の速い腕と非 ASCII の腕の両方で見る。
    #[test]
    fn win_paths_match_regardless_of_separator_and_case() {
        for (a, b, want) in [
            (r"C:\src\Pike", r"c:/src/pike", true),
            (r"C:\src\pike\", r"C:\src\pike", true),
            (r"C:\src\pike", r"C:\src\pike2", false),
            (r"C:\src\pike", r"C:\src\pik", false),
            // 非 ASCII は `to_lowercase` の腕へ落ちる（答えは従来どおり）。
            (r"C:\ユーザー\Pike", r"c:/ユーザー/pike", true),
            (r"C:\ユーザー\pike", r"C:\ユーザー\pike2", false),
        ] {
            assert_eq!(win_path_eq(a, b), want, "{a} / {b}");
            // 対称であること（片方の腕にしか通らない組を作らない）。
            assert_eq!(win_path_eq(b, a), want, "{b} / {a}");
        }
    }
}
