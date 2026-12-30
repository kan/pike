/// macOS のアプリケーションメニュー（#254）。`Cmd+W` などを AppKit から奪い返す
/// 唯一の手段で、Windows / Linux にはメニューバーを出さない（ショートカットは
/// フロントの window keydown が拾う）。
#[cfg(target_os = "macos")]
mod appmenu;
#[cfg(not(target_os = "macos"))]
mod appmenu {
    pub fn refresh(_app: &tauri::AppHandle, _lang: &str, _actions: &[crate::types::MenuAction]) {}
    pub fn on_menu_event(_app: &tauri::AppHandle, _event: tauri::menu::MenuEvent) {}
}
/// エージェントの mod からの申告（#299）。`main.rs` が Tauri より前に呼ぶので pub。
pub mod agent_hook;
mod agent_live;
mod agent_mod;
mod agent_sessions;
mod agent_usage;
mod agents;
mod app_log;
mod autostart;
mod bell;
mod browser;
mod browser_nav;
mod cache;
mod ci;
mod claude_usage;
mod cli;
mod codex_usage;
mod db;
mod diagnostics;
/// Windows のファイル / フォルダ選択ダイアログ（#638）。入口は下の `mod dialog`。
#[cfg(windows)]
mod dialog_win;
mod docker;
/// タブバーへの OS ファイルドロップの実パス解決は WebView2 の COM API に依存する
/// （#見出し「タブバーへの OS ファイルドロップ」）。macOS の WKWebView には相当する
/// 経路が無いので、非 Windows では何もしない（ドロップは App.vue の window ガードが
/// 飲むだけで、実害はドロップからタブが開けないこと）。
#[cfg(windows)]
mod drop_paths;
#[cfg(not(windows))]
mod drop_paths {
    pub fn attach(_window: &tauri::WebviewWindow) {}
}
/// 本体の webview へのフォーカスの転送（#439）。wry の Windows 実装が落とした処理の補いなので、
/// 非 Windows では何もしない。
#[cfg(windows)]
mod webview_focus;
#[cfg(not(windows))]
mod webview_focus {
    pub fn attach(_window: &tauri::WebviewWindow) {}
}
mod elevate;
mod favicon;
mod font;
mod fs;
mod git;
mod issues;
/// ジャンプリスト（タスクバー右クリック、#160）は `ICustomDestinationList` という
/// Windows 専用 COM API。macOS の Dock メニューは別物なので、ここでは何もしない
/// （トレイメニュー側は tray-icon が macOS を見るのでそのまま動く）。
#[cfg(windows)]
mod jumplist;
#[cfg(not(windows))]
mod jumplist {
    pub fn refresh(
        _lang: &str,
        _projects: &[crate::project::ProjectConfig],
        _shells: &[crate::types::MenuShell],
    ) {
    }
}
mod html_preview;
mod http;
mod page_title;
mod pike_path;
mod portable;
mod project;
mod pty;
mod remote_image;
pub mod run;
mod search;
mod service_cli;
mod settings_gist;
mod settings_sync;
mod shell_probe;
mod site_rules;
mod ssh_agent;
mod tasks;
/// デスクトップ通知（#318）。中で Windows / それ以外を分けるので、ここでは割らない
/// （`toast_notify` コマンドは両方でコンパイルされる必要がある）。
mod toast;
mod tray;
mod types;
/// main.rs から起動時に呼ぶ（macOS / Linux の GUI プロセスの PATH 補正）。
pub use types::augment_process_path;
mod vdesk;
mod vue_preview;
pub mod wait;
mod watcher;
mod window_geom;
mod wsl_health;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, Window, WindowEvent,
};
use tauri_plugin_window_state::{AppHandleExt as _, StateFlags};

/// Prefix for project-window labels (`project-{uuid}`). Opaque to the frontend:
/// the window_projects map, not this label, says which project a window shows.
const PROJECT_WINDOW_PREFIX: &str = "project-";
/// Project-independent (global-mode) window: sidebar-less editor/terminal.
/// Must match the prefix checked in isGlobalWindow() in src/lib/window.ts
const GLOBAL_PREFIX: &str = "global-";

/// Close-to-tray setting (issue #161): when true, closing main hides it to the
/// tray and keeps Pike resident; when false (default), closing main exits the
/// app. The frontend syncs the persisted `closeToTray` setting via
/// `tray_set_close_to_tray`. Read synchronously in the main CloseRequested
/// handler, so it lives in a process-global atomic rather than managed state.
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(false);

/// Set when main was hidden by its own close while close-to-tray is off (#202).
/// Main can never be destroyed — it owns the async runtime — so hiding stands in
/// for closing it, and this flag says the window is logically gone: it no longer
/// keeps Pike alive, and the app exits once the last real window closes. Cleared
/// whenever main is shown again (tray click, "Show", project focus).
static MAIN_CLOSED_HIDDEN: AtomicBool = AtomicBool::new(false);

/// Whether the window backdrop setting is `acrylic` (#277).
///
/// DWM turns the `DWMWA_SYSTEMBACKDROP_TYPE` material off for an *inactive*
/// window and paints an opaque fallback behind it, so an unfocused Pike stopped
/// looking translucent at all even though its per-pixel alpha was still on. The
/// material is therefore taken off on blur and asked for again on focus, which
/// leaves the plain `transparent` look (no blur, still see-through) in between.
/// The focus handler needs to know the setting, and `window_set_backdrop` is
/// stateless, so it is mirrored here — the same trick `CLOSE_TO_TRAY` uses for a
/// frontend setting Rust cannot read. One flag for the process is enough: the
/// setting lives in `pike:settings`, which every window shares and re-broadcasts.
#[cfg(windows)]
static ACRYLIC_BACKDROP: AtomicBool = AtomicBool::new(false);

/// Put the acrylic material on the window, or take it off, following the
/// setting and the window's focus. Taking it off leaves the per-pixel alpha
/// alone, so the window stays see-through. Must run on the thread owning it.
///
/// Takes the handle trait window-vibrancy itself asks for, so the callers pass
/// the `Window` they already hold.
#[cfg(windows)]
fn sync_acrylic_material(window: impl raw_window_handle::HasWindowHandle, focused: bool) {
    if ACRYLIC_BACKDROP.load(Ordering::Relaxed) && focused {
        let _ = window_vibrancy::apply_acrylic(window, None);
    } else {
        let _ = window_vibrancy::clear_acrylic(window);
    }
}

/// The dark theme's opaque surface color, kept in sync with `--bg-primary-rgb`
/// in `src/assets/theme.css`. Used as the pre-mount window background and as the
/// fallback when the frontend's color cannot be parsed (issue #162).
const DARK_SURFACE_RGB: (u8, u8, u8) = (30, 30, 30);

/// ライトの下地色。`theme.css` の `:root[data-theme='light']` の `--bg-primary-rgb` と手動同期
/// （ダーク側と同じ扱い）。
const LIGHT_SURFACE_RGB: (u8, u8, u8) = (255, 255, 255);

/// 生成直後のウィンドウの下地を OS のテーマに合わせる。**表示する前に呼ぶこと**（#310）。
///
/// `tauri.conf.json` の `backgroundColor` とビルダーの `.background_color()` は静的な値しか
/// 取れないので、ダーク固定で作ってからここで塗り直す。
///
/// **フロントの設定は読めない**（`themeMode` は localStorage にあり、webview の中）。ここで
/// 見られるのは OS のテーマだけなので、追従モードのときに正しくなる。既定が追従なので
/// 大半はこれで合い、明示モードで OS と逆を選んでいる人だけ mount までの数フレームがずれる。
/// **そこまで消すには「前回の解決結果」を Rust から読めるファイルに持つ必要があり、
/// 数フレームのために永続化を 1 つ増やす価値が無いと判断した。**
fn apply_startup_surface(window: &Window) {
    let (r, g, b) = if window.theme().ok() == Some(tauri::Theme::Light) {
        LIGHT_SURFACE_RGB
    } else {
        DARK_SURFACE_RGB
    };
    let _ = window.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
}

/// The window's `HWND` as the `windows` crate version this crate depends on
/// directly. `Window::hwnd()` hands back tauri's own `HWND`, which comes
/// from an older `windows` release and is therefore a *different* type, so the
/// handle has to be re-wrapped through a raw pointer.
#[cfg(windows)]
fn win32_hwnd(window: &Window, tag: &str) -> Option<windows::Win32::Foundation::HWND> {
    match window.hwnd() {
        Ok(h) => Some(windows::Win32::Foundation::HWND(h.0 as isize as *mut _)),
        Err(e) => {
            log::warn!("[{tag}] hwnd() failed: {e}");
            None
        }
    }
}

pub(crate) fn iso_now() -> String {
    let d = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = d.as_secs();
    let s = secs % 60;
    let m = (secs / 60) % 60;
    let h = (secs / 3600) % 24;
    let days = (secs / 86400) as i64;
    // Approximate date from days since epoch (good enough for sorting)
    let (y, mo, day) = days_to_ymd(days);
    format!("{y:04}-{mo:02}-{day:02}T{h:02}:{m:02}:{s:02}Z")
}

fn days_to_ymd(mut days: i64) -> (i64, i64, i64) {
    // Civil days algorithm (Howard Hinnant)
    days += 719468;
    let era = if days >= 0 { days } else { days - 146096 } / 146097;
    let doe = days - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

pub(crate) fn normalize_path(p: &str) -> String {
    p.to_lowercase()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_owned()
}

fn is_under_root(file_path: &str, root: &str) -> bool {
    let f = normalize_path(file_path);
    let r = normalize_path(root);
    f == r || types::starts_with_segment(&f, &r, '/')
}

fn load_all_projects(app: &AppHandle) -> Vec<project::ProjectConfig> {
    let Some(state) = app.try_state::<project::ProjectState>() else {
        return vec![];
    };
    project::read_all_projects(&state.config_dir)
}

/// The registered project whose root a path argument names, if any.
fn project_for_root<'a>(
    projects: &'a [project::ProjectConfig],
    path: &str,
) -> Option<&'a project::ProjectConfig> {
    let norm = normalize_path(path);
    projects.iter().find(|p| normalize_path(&p.root) == norm)
}

/// Read a lone path argument that names a registered project root as a
/// directory. `resolve_path_arg` can only ask the file system, so the root of a
/// project the sync file brought in and nobody cloned here yet (#212) — or of a
/// WSL project whose distro is stopped — looks like a file, and the launch would
/// end up as an editor tab on a directory. The jump list (#160) passes exactly
/// these roots, so route them as the project launch they are and let the window
/// offer to clone what is missing.
///
/// The correction lives here rather than in `parse_args` because the project
/// list is app state and the parser is deliberately free of it. Every caller of
/// `parse_args` therefore has to apply this.
fn as_project_dir(projects: &[project::ProjectConfig], action: cli::CliAction) -> cli::CliAction {
    if let cli::CliAction::OpenFiles { files } = &action
        && let [f] = files.as_slice()
        && f.line.is_none()
        && project_for_root(projects, &f.path).is_some()
    {
        return cli::CliAction::OpenDirectory {
            path: f.path.clone(),
            distro: f.distro.clone(),
        };
    }
    action
}

/// The id of the project whose root is `path` — registered, or transient (#230)
/// and therefore only alive as long as the window showing it. Both kinds live in
/// `window_projects`, so the caller can focus either one the same way.
fn project_id_for_root(
    app: &AppHandle,
    projects: &[project::ProjectConfig],
    path: &str,
) -> Option<String> {
    if let Some(proj) = project_for_root(projects, path) {
        return Some(proj.id.clone());
    }
    let state = app.try_state::<project::transient::TransientState>()?;
    state.find_by_root(path).map(|c| c.id)
}

/// The root of the project with `id`, registered or transient (#230). Only the
/// root is returned: a whole `ProjectConfig` would have to be cloned out of the
/// transient map, dragging along `last_session`, which holds the full text of
/// every unsaved editor buffer.
fn project_root_for_id(
    app: &AppHandle,
    projects: &[project::ProjectConfig],
    id: &str,
) -> Option<String> {
    if let Some(proj) = projects.iter().find(|p| p.id == id) {
        return Some(proj.root.clone());
    }
    let state = app.try_state::<project::transient::TransientState>()?;
    state.find_by_id_root(id)
}

/// Register a transient project for an unregistered directory and return its id.
/// Nothing is written to disk: the window offers to register the directory once
/// it is up, and the entry dies with the window (see `project/transient.rs`).
/// `projects` is the registered list the caller already loaded.
fn create_transient_project(
    app: &AppHandle,
    projects: &[project::ProjectConfig],
    path: &str,
    distro_hint: Option<&str>,
) -> Option<String> {
    let transient = app.try_state::<project::transient::TransientState>()?;
    let config = transient.create(projects, path, distro_hint)?;
    log::debug!(
        "[transient] {} → {} ({:?})",
        config.id,
        config.root,
        config.shell
    );
    Some(config.id)
}

/// setup の時点で当てられる、main ウィンドウの geometry キー（#317）。
///
/// **2 つの経路がある。** CLI にディレクトリを渡された起動では `window_projects` の main が
/// 既に seed されている（#212）。素の起動では `last_project.txt` の 1 行目で、フロントの
/// `restoreLastProject` が `sessions[0]` として開くのと同じもの。どちらでもなければ、
/// プロジェクトを持たないウィンドウとして開く。
///
/// **ファイルやターミナルを渡されたコールドスタートは、先にそちらを見る**（#363）。
/// フロントはその起動をグローバルモードにする（App.vue の `peekInitialCliAction` の分岐と
/// 同じ 2 つ）ので、`last_project.txt` の 1 行目を読むと、ジャンプリストから開いた
/// ターミナルが前回のプロジェクトのデスクトップへ飛ぶ。
fn main_geom_key(app: &AppHandle) -> String {
    let opens_global = app.try_state::<cli::CliState>().is_some_and(|state| {
        matches!(
            state.initial_action.lock().ok().as_deref(),
            Some(Some(
                cli::CliAction::OpenFiles { .. } | cli::CliAction::OpenTerminal { .. }
            ))
        )
    });
    if opens_global {
        return window_geom::GLOBAL_KEY.to_owned();
    }
    app.try_state::<project::ProjectState>()
        .and_then(|state| {
            state
                .window_projects
                .lock()
                .ok()
                .and_then(|map| map.get("main").map(|w| w.shown.clone()))
                .filter(|shown| !shown.is_empty())
                .or_else(|| project::first_shown(&state))
        })
        .unwrap_or_else(|| window_geom::GLOBAL_KEY.to_owned())
}

/// そのウィンドウ宛てに積んだ操作が処理されるまで待つ。
///
/// **ウィンドウ操作は ack を待たない。** `show()` / `set_focus()` は `tauri-runtime-wry` の
/// `send_user_message` を通り、**メインスレッド以外から呼ばれるとイベントを積むだけ**で返る
/// （結果が要る `build()` や getter だけが待つ、という非対称）。だから「その関数から返った
/// ＝もう出ている」は素直には成り立たない。
///
/// キューは FIFO なので、**空のタスクを 1 つ積んで、それが走るまで待てば**先に積んだぶんは
/// 必ず処理済みになる。メインスレッドから呼ばれたときはその場で実行されるので、待ちも
/// デッドロックも起きない。
///
/// **返り値を捨てる getter（`is_visible()` 等）で代えないこと。** 同じことは起きるが、
/// 「その getter が毎回往復し続ける」という契約の無い性質に寄りかかることになるうえ、
/// 値を使っていない行なので整理のパスで落とされうる。`run_on_main_thread` は公開された
/// 契約で、名前が待ちの意図を述べる。
fn wait_for_window_queue(window: &Window) {
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    // 積めなかった（イベントループが終わっている）なら待つ相手が居ない。
    if window.run_on_main_thread(move || drop(tx)).is_err() {
        return;
    }
    // 送らずに落とすので `Err` で戻る。要るのは「走った」ことだけ。
    let _ = rx.recv();
}

fn current_desktop_windows(app: &AppHandle) -> Vec<Window> {
    app.windows()
        .into_values()
        .filter(vdesk::on_current)
        .collect()
}

/// Build a window, restoring the size / position stored for `geom_key` (#200):
/// the project id for a project window, `GLOBAL_KEY` for a project-less one.
/// tauri-plugin-window-state cannot do this itself because these labels are
/// single-use uuids.
///
/// **事後条件: この関数から返った時点で、ウィンドウは画面に出ている**（`wait_for_window_queue`
/// がそれを保証する。素直には成り立たない理由はあちらの doc）。**乗っているのは 2 つ**:
///
/// - 直後の `restore_desktop`（#317）。COM で HWND を直に叩くので tauri のキューを通らず、
///   `Show` が未処理のまま走ると「表示されてからでないと仮想デスクトップの管理下に入らない」
///   という前提を満たさない（あの節の「環境によって黙って失敗する」はこの競合の姿）
/// - 復元した全ウィンドウを待ってから 1 枚を前に出す経路（#340、`restoreLastProject`）
///
/// **どちらか一方が消えても、もう一方のために残すこと。** 落ちても無音で、片方は確率的に、
/// もう片方はコールドスタートかつ復元 2 枚以上のときだけ再現する。
///
/// **撮影用ビルドでは main ウィンドウと同じブラウザの引数を渡す**（`e2e_browser_args`）。
///
/// **同期の Tauri コマンドから呼ばないこと。** `WebviewWindowBuilder::new` の doc が「Windows
/// では同期コマンドとイベントハンドラの中でデッドロックする」と言っている。効いているのは
/// **WebView2 の IPC 配送の内側で再入するな**という話（WebView2 の生成は `wait_with_pump` で
/// メッセージループを回す）で、イベントループ側のコールバックから呼ぶのは問題ない
/// （setup / トレイ / single-instance が実際にそうしている）。ウィンドウを作るコマンド
/// （`open_project_window` / `open_global_window`）が `async` なのはこれが理由。
fn build_window(app: &AppHandle, label: &str, geom_key: &str) -> Result<Window, tauri::Error> {
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::default());
    #[cfg(feature = "e2e")]
    let builder = match e2e_browser_args(app) {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    let builder = builder
        .title("Pike")
        .inner_size(
            f64::from(window_geom::DEFAULT_LOGICAL_SIZE.0),
            f64::from(window_geom::DEFAULT_LOGICAL_SIZE.1),
        )
        .resizable(true);
    // 背景透過（issue #162）: 透過はランタイムで切替えるため常に透過ウィンドウで生成し、
    // 実際の透け方は window_set_backdrop が決める。アクリルもこの透過を前提に乗る。
    //
    // macOS では `transparent` は `macos-private-api` feature（App Store 非対応）が
    // 要るため、そもそもビルダーにメソッドが生えない。透過を諦めて不透明で生成する。
    #[cfg(not(target_os = "macos"))]
    let builder = builder.transparent(true);
    let builder = builder
        // ただし window_set_backdrop はフロントの mount 後にしか走らないので、
        // それまでの数フレームは下地を不透明にしておく（既定の不透明モードで
        // デスクトップが一瞬透けるのを防ぐ）。tauri.conf.json の main ウィンドウ
        // 側は backgroundColor に同じ値を置いてある。
        .background_color(tauri::window::Color(
            DARK_SURFACE_RGB.0,
            DARK_SURFACE_RGB.1,
            DARK_SURFACE_RGB.2,
            255,
        ))
        // 保存した geometry は物理ピクセルなので、論理ピクセルを取るビルダーではなく
        // build 後に適用する（window_geom::restore）。既定サイズから復元サイズへ飛ぶのが
        // 見えないよう、非表示で生成して適用後に show する。
        .visible(false)
        .disable_drag_drop_handler();
    let webview_window = builder.build()?;
    // WebView2 の COM を触るので webview ごと渡す。作った直後（子 webview がまだ無い）なので
    // `WebviewWindow` として扱えるのはここだけ（理由は `.claude/rules/rust-window.md`）。
    drop_paths::attach(&webview_window);
    webview_focus::attach(&webview_window);
    let window = webview_window.as_ref().window();
    window_geom::restore(app, geom_key, &window);
    // 非表示で作ってあるので、ここで塗り直せば最初の 1 フレームから OS のテーマに合う。
    apply_startup_surface(&window);
    let _ = window.show();
    wait_for_window_queue(&window);
    // **表示のあとにもう一度移す（#317）。** 仮想デスクトップの管理下に入るのは表示されて
    // からなので、`restore` の中の移動（非表示の時点）は環境によって黙って失敗する。冪等な
    // 操作で、既にそのデスクトップに居れば何も起きない。**先の 1 回を消さないこと**: 効く
    // 環境ではあちらが表示前に済ませており、そこを削ると一瞬だけ今のデスクトップに見える。
    window_geom::restore_desktop(app, geom_key, &window);
    Ok(window)
}

/// 撮影用ビルドで webview に渡すブラウザの引数（#506）。値は `tauri.e2e.conf.json` の main
/// ウィンドウの `additionalBrowserArgs`（表示倍率を 1.5 に固定する指定）で、写しは持たない。
///
/// **main 以外の webview（ウィンドウと子 webview）にも同じものを渡す。** WebView2 は同じ
/// データディレクトリの webview が同じ引数を持つことを求めるので、main にだけ渡すと後から
/// 作る webview の生成が失敗しうる。
#[cfg(feature = "e2e")]
pub(crate) fn e2e_browser_args<R: tauri::Runtime, M: Manager<R>>(m: &M) -> Option<String> {
    m.config()
        .app
        .windows
        .first()?
        .additional_browser_args
        .clone()
}

fn create_global_window(app: &AppHandle) -> String {
    let label = format!("{GLOBAL_PREFIX}{}", uuid::Uuid::new_v4());
    let _ = build_window(app, &label, window_geom::GLOBAL_KEY);
    label
}

/// Build a project window with an opaque unique label, seeding `window_projects`
/// (label → project id) BEFORE the window is built. The label is meaningless on
/// its own — the map is the single source of truth for which project a window
/// shows — so the frontend's `project_for_window` and the focus resolution must
/// be able to read the entry the moment the webview mounts. An optional pending
/// CLI action is queued (also before build) for the new window to drain.
fn build_project_window(
    app: &AppHandle,
    project_id: &str,
    pending: Option<cli::CliAction>,
) -> String {
    let label = new_project_window_label();
    if let Some(state) = app.try_state::<project::ProjectState>() {
        project::set_window_project(&state, &label, project_id);
    }
    if let Some(action) = pending {
        store_pending(app, &label, action);
    }
    let _ = build_window(app, &label, project_id);
    label
}

fn new_project_window_label() -> String {
    format!("{PROJECT_WINDOW_PREFIX}{}", uuid::Uuid::new_v4())
}

fn store_pending(app: &AppHandle, label: &str, action: cli::CliAction) {
    if let Some(state) = app.try_state::<cli::CliState>()
        && let Ok(mut pending) = state.pending.lock()
    {
        pending.insert(label.to_owned(), action);
    }
}

/// Send a CLI action to an existing window via event. The window may be hidden
/// (main closed to the tray), so it goes through the shared restore.
fn emit_action_to(app: &AppHandle, window: &Window, action: &cli::CliAction) {
    restore_window(window);
    let _ = app.emit_to(window.label(), "cli_open", action);
}

/// Path form the editor tab will use for a --wait file in a global window.
/// WSL-native paths are rebuilt as UNC there (Windows-side file I/O), so the
/// wait registration must match that form for close-signal lookup.
/// Must stay in sync with `tabPathFor` in src/composables/useCliOpen.ts.
fn wait_tab_path(f: &cli::CliFileTarget) -> String {
    match &f.distro {
        Some(d) => format!(r"\\wsl.localhost\{d}{}", f.path.replace('/', "\\")),
        None => f.path.clone(),
    }
}

/// Handle the second-instance callback (deferred from WM_COPYDATA context).
fn handle_second_instance(app: &AppHandle, args: &[String], cwd: &str) {
    // エージェントの mod からの通知（#265）は CLI のアクションではない。**ディスパッチ
    // へ流さないこと**: 引数なしの `pike` と同じ扱いになり、グローバルターミナル
    // ウィンドウが開く。
    if agent_hook::try_handle_notice(app, args) {
        return;
    }
    // `pike run`（#787）の合図。中身は名前付きパイプで受ける。
    if run::try_handle(app, args) {
        return;
    }
    // デスクトップ通知が押された（#334）。**これも CLI のアクションではない**: `pike://…`
    // をディスパッチへ流すと、そういう名前のファイルを開こうとする。
    if try_handle_activation(app, args) {
        return;
    }
    let wait_id = wait::extract_wait_id(args);
    // 叩いたターミナルの今の持ち主を先に引く（#469）。`--from-window` はシェルを起こした
    // ときのウィンドウで、プロジェクトを別のウィンドウへ移したあとは古い。
    // バックグラウンドのセッション（#809）は、画面をつないでいるターミナルを優先する。
    let from_window = pty::attached_terminal(app, cli::extract_from_job(args).as_deref())
        .or_else(|| cli::extract_from_pty(args))
        .and_then(|pty_id| {
            app.try_state::<pty::PtyState>()
                .and_then(|state| pty::window_for_pty(&state, &pty_id))
        })
        .or_else(|| cli::extract_from_window(args));
    let action = cli::parse_args(args, cwd);
    // Both path-carrying shapes need the registered projects: to spot a root that
    // is not on this machine (`as_project_dir`) and to route to the window that
    // owns it. Read the list once here — the other shapes never look at it.
    let projects = if matches!(
        action,
        cli::CliAction::OpenFiles { .. } | cli::CliAction::OpenDirectory { .. }
    ) {
        load_all_projects(app)
    } else {
        Vec::new()
    };
    let action = as_project_dir(&projects, action);
    log::debug!(
        "[single-instance] args={args:?}, cwd={cwd:?}, action={action:?}, wait_id={wait_id:?}, from_window={from_window:?}"
    );

    // --wait: register wait_id and always open in a new dedicated global window.
    // GIT_EDITOR passes exactly one file; with multiple files, the first governs.
    if let Some(ref wid) = wait_id {
        if let cli::CliAction::OpenFiles { ref files } = action {
            let label = create_global_window(app);
            if let (Some(state), Some(f)) = (app.try_state::<wait::WaitState>(), files.first()) {
                wait::register(&state, wid.clone(), &wait_tab_path(f), &label);
            }
            store_pending(app, &label, action);
            return;
        }
        // --wait without an openable file (bare flag, directory arg): there is
        // nothing to wait on — release the blocked CLI immediately, then
        // handle the action normally.
        wait::signal_abort(wid);
    }

    match &action {
        cli::CliAction::None => {
            // 引数なしの `pike`（走っているあいだ）: **main ウィンドウを前に出す**（トレイの
            // 「表示」と同じ）。以前はグローバルのターミナルウィンドウを開いていたが、
            // タスクバーのボタンからの起動も同じ経路に来るので、トレイに畳んだ Pike を
            // 呼び戻そうとするとグローバルモードのウィンドウが開いた。ターミナルの
            // ウィンドウはジャンプリストとトレイのメニュー（`--terminal`）から開ける。
            log::debug!("[single-instance] no args: show main window");
            show_main_window(app);
        }

        cli::CliAction::OpenTerminal { .. } => {
            // `--terminal`（ジャンプリストとトレイのシェルごとの項目）: 専用の
            // グローバルのターミナルウィンドウを開く。
            let label = create_global_window(app);
            store_pending(app, &label, action);
        }

        cli::CliAction::OpenDirectory { path, distro } => {
            let existing = project_id_for_root(app, &projects, path);

            // 1. A window already on this root — registered or transient (#230)?
            //    → focus it, so a second `pike <dir>` never opens a duplicate.
            //    **`from_window` より先に見る**（#352）: 1 プロジェクト 1 ウィンドウを
            //    崩さない。叩いた当人のウィンドウが持っているなら、ここで前に出るだけ。
            if let Some(id) = &existing
                && focus_project_window_anywhere(app, id, None)
            {
                log::debug!("[single-instance] dir: focus project window for {id}");
                return;
            }

            // 2. Pike のターミナルから叩かれた（#352）→ そのウィンドウで開く。
            //    **グローバルウィンドウは除く**: プロジェクトの入れ物になれない
            //    （サイドバーを持たず、`globalMode` はラベルで決まって降りない）ので、
            //    そこで切り替えるとプロジェクトはあるのに UI が無い半端な状態になる。
            if let Some(label) = from_window
                .as_deref()
                .filter(|l| !l.starts_with(GLOBAL_PREFIX))
            {
                if let Some(w) = app.get_window(label) {
                    let id = existing.clone().or_else(|| {
                        create_transient_project(app, &projects, path, distro.as_deref())
                    });
                    if let Some(id) = id {
                        log::debug!(
                            "[single-instance] dir: adopt {id} in originating window {label}"
                        );
                        emit_action_to(app, &w, &cli::CliAction::AdoptProject { id });
                        return;
                    }
                }
                log::debug!("[single-instance] dir: from_window {label} unusable, falling back");
            }

            // 3. Registered but no window → new window for that project.
            //    (A transient project cannot reach here: its entry is dropped
            //    with the window, so a match implies a live window.)
            //    **アクションは渡さない**（#734）。プロジェクトは `window_projects` から開かれ、
            //    ターミナルもそこで用意される。渡すとフロントがもう 1 枚足す。
            if let Some(id) = existing {
                log::debug!("[single-instance] dir: open project {id} in new window");
                build_project_window(app, &id, None);
                return;
            }

            // 4. Unregistered directory → transient project window. The window
            //    asks whether to register it once it is up (#230).
            log::debug!("[single-instance] dir: transient window for {path}");
            if let Some(id) = create_transient_project(app, &projects, path, distro.as_deref()) {
                build_project_window(app, &id, None);
            } else {
                let label = create_global_window(app);
                store_pending(app, &label, action);
            }
        }

        cli::CliAction::OpenFiles { files } => {
            // 0. Invoked from inside a Pike terminal? Route to that window
            // unconditionally — the user explicitly chose where to launch it.
            if let Some(ref label) = from_window {
                if let Some(w) = app.get_window(label) {
                    log::debug!("[single-instance] files: open in originating window {label}");
                    emit_action_to(app, &w, &action);
                    return;
                }
                log::debug!("[single-instance] files: from_window {label} not found, falling back");
            }

            // Files land on the desktop the user is on (current_desktop_windows),
            // unlike project focus which dedups to the canonical window anywhere.
            let windows = current_desktop_windows(app);
            let win_projects = window_projects_snapshot(app);

            // 1. Window whose project contains ALL files on this desktop? → open there
            for w in &windows {
                if let Some(pid) = win_projects.get(w.label()) {
                    // Transient projects (#230) are not in the list, and a window
                    // showing one owns its root just as much: `pike file.rs` from
                    // inside a directory opened without registering it must land
                    // there rather than in a new sidebar-less window.
                    if let Some(root) = project_root_for_id(app, &projects, pid)
                        && files.iter().all(|f| is_under_root(&f.path, &root))
                    {
                        log::debug!(
                            "[single-instance] files: open in project window {}",
                            w.label()
                        );
                        emit_action_to(app, w, &action);
                        return;
                    }
                }
            }

            // 2. No matching project window → global (sidebar-less) editor window
            log::debug!("[single-instance] files: new global window");
            let label = create_global_window(app);
            store_pending(app, &label, action);
        }

        cli::CliAction::OpenProject { id, .. } => {
            // The elevated relaunch uses `--new-instance` (single-instance is
            // skipped), so this only runs for a manual `pike --open-project=<id>`
            // while another instance is live. Focus or open the project window;
            // its handleActionLocal adds the pinned-shell terminal.
            if load_all_projects(app).iter().any(|p| &p.id == id)
                && !focus_project_window_anywhere(app, id, Some(&action))
            {
                build_project_window(app, id, Some(action.clone()));
            }
        }

        // 走っているインスタンスには来ない（通知の活性化は `try_handle_activation` が
        // 先に受ける）。コールドスタートで `initial_action` に積むためだけの形。
        cli::CliAction::FocusProject { .. } => {}

        // `parse_args` は作らない（`OpenDirectory` の腕が、叩いたウィンドウへ届けるために
        // 組み立てる形。#352）。ここへ来るのは手で `--open-project` 相当を打った場合だけ
        // なので、行き先が決まっていない以上は何もしない。
        cli::CliAction::AdoptProject { .. } => {}
    }
}

/// プロジェクト 1 つに専用のウィンドウを与える（既に開いていればそちらを前に出す）。
///
/// **`async` のままにすること**（理由は `build_window` の doc）。
#[tauri::command]
async fn open_project_window(
    project_id: String,
    held: Option<Vec<String>>,
    app: AppHandle,
) -> Result<(), String> {
    // Guard as elsewhere: the id ends up in window_projects and as a CLI arg, so
    // reject anything outside [a-zA-Z0-9_-].
    types::validate_slug(&project_id, "Project ID")?;
    // 復元のときだけ「保持していたもの」を種として渡す（#264）。開いた側は
    // `project_held_for_window` で自分のぶんを読む。
    let held: Vec<String> = held
        .unwrap_or_default()
        .into_iter()
        .filter(|id| types::validate_slug(id, "Project ID").is_ok())
        .collect();
    // 既に見せている / 保持しているウィンドウがあればそちらへ（重複して開かない）。
    if focus_project_window_anywhere(&app, &project_id, None) {
        return Ok(());
    }
    let label = build_project_window(&app, &project_id, None);
    // 空なら何もしない（復元以外の経路は空で呼ぶ）。
    if let Some(state) = app.try_state::<project::ProjectState>() {
        project::seed_window_held(&state, &label, &held);
    }
    Ok(())
}

/// プロジェクトを、タブとターミナルを生かしたまま別のウィンドウへ移す（#469）。
///
/// `target` は移動先のウィンドウのラベルで、`None` なら新しいウィンドウを作る。`pty_ids` は
/// そのプロジェクトのターミナル、`payload` は移動先のフロントが受け取る荷物（タブと画面。
/// Rust は中身を読まない）。
///
/// **ここで動かすのは Rust が持ち主を決めているものだけ**: ターミナルの持ち主
/// （`pty::reassign_window`）と `window_projects`。タブを外すのは、これが成功したあとの
/// 移動元のフロント。順序がこうなのは、ターミナルの持ち主を先に移しておかないと、
/// 移動元が空になって閉じたときに `Destroyed` の後始末がシェルごと止めるため。
///
/// **`async` のままにすること**（新しいウィンドウを作る。理由は `build_window` の doc）。
#[tauri::command]
async fn project_move_to_window(
    project_id: String,
    target: Option<String>,
    pty_ids: Vec<String>,
    payload: serde_json::Value,
    window: Window,
    app: AppHandle,
) -> Result<(), String> {
    types::validate_slug(&project_id, "Project ID")?;
    let source = window.label().to_owned();
    let state = app.state::<project::ProjectState>();
    let pty_state = app.state::<pty::PtyState>();

    // 既にあるウィンドウへ移すときは、受け取れるウィンドウに限る（`project::accepts_moves`。
    // `project_window_list` が並べるものと同じ条件）。
    if let Some(label) = &target {
        let transient = app.state::<project::transient::TransientState>();
        let accepts = state
            .window_projects
            .lock()
            .map(|m| {
                m.get(label)
                    .is_some_and(|w| project::accepts_moves(w, &transient))
            })
            .unwrap_or(false);
        if *label == source || !accepts || app.get_window(label).is_none() {
            return Err("The destination window is no longer available".into());
        }
    }
    let existing = target.is_some();
    let label = target.unwrap_or_else(new_project_window_label);

    // 荷物は**ウィンドウより先に**積む。新しいウィンドウのフロントは `build_window` が
    // 戻る前に mount しうるので、あとから積むと最初の `project_take_moved` が空を返す。
    // 戻り値（移動元が見せていたか）は、作れなかったときに元へ戻すための控え。
    let Some(was_shown) =
        project::move_window_project(&state, &project_id, &source, &label, !existing)
    else {
        return Err("This window does not hold the project".into());
    };
    pty::reassign_window(&pty_state, &pty_ids, &label);
    project::push_pending_move(&state, &label, payload);

    if existing {
        let _ = app.emit_to(label.as_str(), "project_moved_in", ());
    } else {
        let _ = build_window(&app, &label, &project_id);
    }
    // **移動先がもう無ければ元へ戻す**（移動元はまだタブを外していない）。新しいウィンドウを
    // 作れなかったときと、既にあるウィンドウが上の確認のあとで閉じられたとき。後者は
    // そのウィンドウの `Destroyed` の後始末が、持ち主を付け替える前に走り終えているので、
    // 戻さないと誰のものでもないシェルが出力を預かられたまま残る。
    if app.get_window(&label).is_none() {
        project::take_pending_moves(&state, &label);
        pty::reassign_window(&pty_state, &pty_ids, &source);
        project::move_window_project(&state, &project_id, &label, &source, was_shown);
        log_open_windows_error(&state);
        return Err("The destination window is no longer available".into());
    }
    // **記録の書き込みの失敗を、移動の失敗として返さない。** ここまで来たら移動は済んで
    // いて、失敗と伝えるとフロントが預からせた出力を移動元へ戻し、同じターミナルを
    // 2 つのウィンドウが持つことになる。
    log_open_windows_error(&state);
    Ok(())
}

fn log_open_windows_error(state: &project::ProjectState) {
    if let Err(e) = project::write_open_windows(state) {
        log::warn!("Failed to rewrite the open window list: {e}");
    }
}

/// The project a window currently shows, plus the ones it holds (#264), from the
/// authoritative window_projects map (seeded at build for project windows). None
/// for main/global windows and any window not yet on a project. The frontend
/// calls this at startup to learn its project instead of parsing its (now
/// opaque) label.
///
/// **`held` を別のコマンドにしない。** 分けると、フロントが 2 回に分けて読むあいだに
/// 自分の `project_set_parked` がこの entry を上書きし、復元した保持一覧が黙って
/// 消える（実際に踏んだ）。1 回で返せばその順序の問題자体が無くなる。
#[tauri::command]
fn project_for_window(
    window: Window,
    state: State<'_, project::ProjectState>,
) -> Option<project::WindowSession> {
    state
        .window_projects
        .lock()
        .ok()
        .and_then(|m| m.get(window.label()).cloned())
        .filter(|w| !w.shown.is_empty())
        // 保持は見せているものを含めた並びのまま返す（#741。並びを保つため）。
        .map(|w| project::WindowSession {
            shown: w.shown.clone(),
            held: w.held.clone(),
        })
}

/// Focus the window already showing `project_id`, if any. Returns whether one
/// was found — never builds. Lets the project panel jump to an existing window
/// instead of switching the current window in place (the caller does that when
/// this returns false).
#[tauri::command]
fn focus_project_window(project_id: String, app: AppHandle) -> bool {
    focus_project_window_anywhere(&app, &project_id, None)
}

/// デスクトップ通知が押されたら、その知らせの出どころまで連れて行く（#334）。押された
/// ものだったら `true`。
///
/// **行き先は 3 段に落ちる。** タブが生きていればそこへ（フロントが必要なら別プロジェクトへ
/// 切り替える）、無ければそのプロジェクトのウィンドウを前へ、それも無ければプロジェクトを
/// 開く。**通知センターからは数時間後に押されうる**ので、タブが残っていないのはむしろ
/// 普通の側で、そこで諦めると「押しても何も起きない」が戻ってくる。
///
/// **プロジェクトを持たない知らせ**（グローバルウィンドウのターミナル）でタブも無ければ、
/// 開く先が無いので何もしない。それでも `true` を返すのは、これが CLI のアクションでは
/// ないから（呼び出し元がディスパッチへ流さないための返り値）。
fn try_handle_activation(app: &AppHandle, args: &[String]) -> bool {
    let Some(act) = toast::activation::from_args(args) else {
        return false;
    };
    log::debug!("[toast] activated: {act:?}");
    if reveal_terminal(app, &act.pty) {
        return true;
    }
    // **実在を確かめてから開く。** 消したプロジェクトや、破棄済みの一時プロジェクト
    // （#230。`pike .` で開いたディレクトリのタブでも通知は出る）の古いトーストを押すと、
    // `switchProject` が `findProject` で早期 return するので、**プロジェクトも切替 UI も
    // 無い空のウィンドウが 1 枚開く**。`project_root_for_id` は一時プロジェクトも見る。
    if let Some(id) = act.project {
        let projects = load_all_projects(app);
        if project_root_for_id(app, &projects, &id).is_some() {
            focus_or_build_project_window(app, &id);
        }
    }
    true
}

/// ターミナルを持つウィンドウを前に出し、そのタブを選ばせる。持つウィンドウが無ければ `false`。
///
/// **そのタブまで連れて行くのはフロントの仕事**（別プロジェクトのタブなら切り替えが要り、その
/// 手順は `stores/project.ts` にある）。ここは pty id をそのまま渡す（`useAgentNotice.ts`）。
fn reveal_terminal(app: &AppHandle, pty_id: &str) -> bool {
    let Some(w) = app
        .try_state::<pty::PtyState>()
        .and_then(|state| pty::window_for_pty(&state, pty_id))
        .and_then(|label| app.get_window(&label))
    else {
        return false;
    };
    restore_window(&w);
    let _ = w.emit("toast_activated", pty_id);
    true
}

/// バックグラウンドのセッションに画面をつないだターミナルが、どれかのウィンドウにあればそこへ
/// 移る（#809）。フロントは自分のウィンドウのタブしか知らないので、2 枚目をつなぐ前に聞く。
#[tauri::command]
fn reveal_attached_terminal(attach_id: String, app: AppHandle) -> bool {
    pty::attached_terminal(&app, Some(&attach_id)).is_some_and(|id| reveal_terminal(&app, &id))
}

/// Focus the project window for `id` if it's live, else build it. Shared by the
/// `open_project_window` command and the tray "recent project" menu.
fn focus_or_build_project_window(app: &AppHandle, id: &str) {
    if !focus_project_window_anywhere(app, id, None) {
        build_project_window(app, id, None);
    }
}

/// A cloned snapshot of label → the project that window shows.
/// Cloning lets callers drop the lock before touching window IPC in a loop.
fn window_projects_snapshot(app: &AppHandle) -> HashMap<String, String> {
    app.try_state::<project::ProjectState>()
        .and_then(|s| s.window_projects.lock().ok().map(|m| m.clone()))
        .map(|m| m.into_iter().map(|(label, w)| (label, w.shown)).collect())
        .unwrap_or_default()
}

/// `id` のウィンドウを前面に出す。**タブを保持しているだけのウィンドウも対象**（#264）で、
/// その場合は「そのプロジェクトへ切り替えろ」と伝える（保持しているタブがそのまま出る）。
///
/// これをしないと、保持中のプロジェクトをジャンプリストやトレイ、`pike <dir>` から開く
/// たびに新しいウィンドウができ、同じリポジトリでエージェントが二重に動く。
///
/// `action` を渡すと、見つけたウィンドウにそれをそのまま届ける（`--shell=` のような
/// 付随情報を落とさないため）。渡さなければ、保持しているウィンドウには「そのプロジェクトへ
/// 切り替えろ」だけを伝える。
fn focus_project_window_anywhere(
    app: &AppHandle,
    id: &str,
    action: Option<&cli::CliAction>,
) -> bool {
    let state = app.state::<project::ProjectState>();
    let Some((label, shown)) = project::window_holding(&state, id) else {
        return false;
    };
    let Some(w) = app.get_window(&label) else {
        return false;
    };
    // 見せているウィンドウに用が無ければ前面に出すだけ。保持しているだけなら、そちらへ
    // 切り替えるよう伝える（保持しているタブがそのまま出る）。
    match action {
        Some(a) => emit_action_to(app, &w, a),
        None if shown => restore_window(&w),
        None => emit_action_to(
            app,
            &w,
            &cli::CliAction::OpenProject {
                id: id.to_owned(),
                shell: None,
            },
        ),
    }
    true
}

/// Open a fresh global-mode (project-less) window with a terminal on the
/// frontend's configured global shell. Used by the project switcher's "Global
/// Mode" action when it can't reuse the current window (a project is active, or
/// the window is already global).
#[tauri::command]
async fn open_global_window(app: AppHandle) -> Result<(), String> {
    spawn_global_terminal_window(&app, None);
    Ok(())
}

/// Create a global-mode window and queue a terminal on `shell` — or, with None,
/// on the user's global shell (the frontend applies the globalShell setting).
/// Shared by the `open_global_window` command and the tray "New Terminal" menu,
/// whose per-shell submenu entries pass one (#240).
fn spawn_global_terminal_window(app: &AppHandle, shell: Option<types::ShellConfig>) {
    let label = create_global_window(app);
    store_pending(
        app,
        &label,
        cli::CliAction::OpenTerminal { cwd: None, shell },
    );
}

#[tauri::command]
fn save_all_window_state(app: AppHandle) -> Result<(), String> {
    window_geom::record_all(&app);
    app.save_window_state(StateFlags::all())
        .map_err(|e| e.to_string())
}

/// Rebuild the shell-integration menus — the taskbar jump list (#160) and the
/// system-tray menu (#161). Called by the frontend on startup and whenever the
/// project set / names / recency / UI locale change. Reads the project list
/// once here and feeds both menus, instead of each re-scanning the projects
/// dir; `lang` carries the UI locale so labels follow it. `shells` is the user's
/// visible shell list — both menus offer one terminal entry per shell (#240; see
/// `types::MenuShell` for why the frontend has to hand it over).
#[tauri::command]
async fn menus_refresh(
    app: AppHandle,
    lang: String,
    shells: Vec<types::MenuShell>,
    actions: Vec<types::MenuAction>,
) -> Result<(), String> {
    let projects = app
        .try_state::<project::ProjectState>()
        .map(|s| project::read_all_projects_sorted(&s.config_dir))
        .unwrap_or_default();
    jumplist::refresh(&lang, &projects, &shells);
    // jumplist と違い tray は同期のまま。muda のメニュー構築は main スレッドに
    // 載って返るだけでシェルの解決（AppResolver / UNC）を伴わないため、jumplist を
    // ハングさせた経路には該当しない。ここに重い処理を足すときは jumplist と同じく
    // 専用スレッドへ逃がすこと。
    tray::refresh(&app, &lang, &projects, &shells);
    // macOS のメニューバー（#254）。ラベルもアクセラレータもフロントの持ち物なので
    // `actions` で受け取る（`MenuShell` と同じ理由）。
    appmenu::refresh(&app, &lang, &actions);
    Ok(())
}

/// Update the tray tooltip (issue #161). The main window pushes its formatted
/// usage summary (e.g. "Claude 5h 42%") so it is visible at a glance while Pike
/// sits minimized in the tray; the app name in front of it comes from
/// `tray::set_tooltip`, which is also where the dev-build marker lives.
#[tauri::command]
async fn tray_set_tooltip(app: AppHandle, detail: String) -> Result<(), String> {
    tray::set_tooltip(&app, &detail);
    Ok(())
}

/// Sync the close-to-tray setting from the frontend (issue #161). When disabled,
/// closing the main window exits Pike instead of hiding it to the tray — or,
/// with other windows open, hides it as logically closed (#202). Turning the
/// setting back on clears that state: main is then tray-resident again, so an
/// earlier close must not still make the last window's close quit Pike.
#[tauri::command]
async fn tray_set_close_to_tray(enabled: bool) -> Result<(), String> {
    CLOSE_TO_TRAY.store(enabled, Ordering::Relaxed);
    if enabled {
        MAIN_CLOSED_HIDDEN.store(false, Ordering::Relaxed);
    }
    Ok(())
}

/// Parse the `"R G B"` form of a CSS `rgb()` component list (e.g. `"30 30 30"`,
/// as `--bg-primary-rgb` is written in theme.css). Commas are tolerated so the
/// legacy `"30, 30, 30"` spelling also works. Returns `None` on anything else.
fn parse_rgb_triplet(s: &str) -> Option<(u8, u8, u8)> {
    let mut parts = s
        .split_whitespace()
        .map(|v| v.trim_end_matches(',').parse::<u8>());
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(Ok(r)), Some(Ok(g)), Some(Ok(b)), None) => Some((r, g, b)),
        _ => None,
    }
}

/// Turn the window's per-pixel alpha on or off (issue #162).
///
/// Windows are always *created* transparent because tao's `transparent` flag
/// cannot be flipped afterwards, but the effect it produces can: the flag only
/// makes tao call `DwmEnableBlurBehindWindow` with an empty blur region, which
/// is the standard trick for a per-pixel-alpha window. Undoing it in the opaque
/// mode puts the window back on the plain composition path instead of leaving
/// every user on the transparent one.
#[cfg(windows)]
unsafe fn set_per_pixel_alpha(hwnd: windows::Win32::Foundation::HWND, enable: bool) {
    unsafe {
        use windows::Win32::Graphics::Dwm::{
            DWM_BB_BLURREGION, DWM_BB_ENABLE, DWM_BLURBEHIND, DwmEnableBlurBehindWindow,
        };
        use windows::Win32::Graphics::Gdi::{CreateRectRgn, DeleteObject, HRGN};

        // 空リージョン = 「どこもブラーしない」= ウィンドウ全体が per-pixel alpha。
        // tao の透過ウィンドウ生成と同じ指定にそろえてある。
        let region = if enable {
            CreateRectRgn(0, 0, -1, -1)
        } else {
            HRGN::default()
        };
        let bb = DWM_BLURBEHIND {
            dwFlags: if enable {
                DWM_BB_ENABLE | DWM_BB_BLURREGION
            } else {
                DWM_BB_ENABLE
            },
            fEnable: enable.into(),
            hRgnBlur: region,
            fTransitionOnMaximized: false.into(),
        };
        let _ = DwmEnableBlurBehindWindow(hwnd, &bb);
        if enable {
            let _ = DeleteObject(region.into());
        }
    }
}

/// Apply (or clear) the window backdrop effect for background transparency
/// (issue #162). The frontend calls this per-window on startup and whenever the
/// `windowBackdrop` setting or the light/dark theme changes; each window applies
/// the effect to itself. `base_rgb` is the theme's opaque surface color as
/// `"R G B"` (read from the `--bg-primary-rgb` CSS variable, so theme.css stays
/// the single source of truth).
///
/// `none` restores the fully opaque path: the webview gets an opaque default
/// background and the window's per-pixel alpha is switched off. Otherwise the
/// webview background is made transparent so the CSS surface alpha composites over the
/// desktop, and `acrylic` additionally asks for the Windows 11 frosted-glass
/// material (on older systems that call fails and the plain translucency
/// remains as a graceful fallback). Errors are best-effort.
///
/// The native calls change window attributes, which belongs on the thread that
/// owns the window, so they are dispatched to main instead of running on the
/// invoking tokio worker (they used to run there). Dispatching does not wait, so
/// the command returns before the backdrop lands — fine for a cosmetic effect.
#[tauri::command]
async fn window_set_backdrop(window: Window, kind: String, base_rgb: String) -> Result<(), String> {
    let opaque = kind == "none";
    // WebView2 は alpha 0 だけを透過として扱い、それ以外は不透明に丸める。
    // 不透明時にテーマ色を渡すのは、読み込み中・リサイズ中の地の色を合わせるため。
    let color = if opaque {
        // フォールバックは theme.css のダーク `--bg-primary-rgb` と同じ値。
        let (r, g, b) = parse_rgb_triplet(&base_rgb).unwrap_or(DARK_SURFACE_RGB);
        tauri::window::Color(r, g, b, 255)
    } else {
        tauri::window::Color(0, 0, 0, 0)
    };
    let _ = window.set_background_color(Some(color));

    #[cfg(windows)]
    {
        let w = window.clone();
        let acrylic = kind == "acrylic";
        ACRYLIC_BACKDROP.store(acrylic, Ordering::Relaxed);
        window
            .app_handle()
            .run_on_main_thread(move || {
                if let Some(hwnd) = win32_hwnd(&w, "backdrop") {
                    unsafe { set_per_pixel_alpha(hwnd, !opaque) };
                }
                if !acrylic {
                    // 旧ビルドが載せた mica の後始末。**効くのは Win11 22621 より前
                    // だけ**で、そこでは clear_acrylic とは別の属性を書く（22621 以降は
                    // どちらも DWMSBT_NONE なので、下の呼び出しと同じ書き込みになる）。
                    let _ = window_vibrancy::clear_mica(&w);
                }
                // 非アクティブのウィンドウには載せない（#277）。載せると DWM が
                // 不透明のフォールバックを塗り、透過そのものが効かなくなる。
                sync_acrylic_material(&w, w.is_focused().unwrap_or(true));
            })
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = kind;
    Ok(())
}

/// Show, unminimize and focus a window — the restore-from-tray/minimized triple.
/// Showing main again undoes its logical close (#202): it counts as a live
/// window from here on.
pub(crate) fn restore_window(w: &Window) {
    if w.label() == "main" {
        MAIN_CLOSED_HIDDEN.store(false, Ordering::Relaxed);
    }
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
}

/// Hide main — the only window Pike ever hides, since it cannot be destroyed.
/// `logically_closed` is the decision this pairs with `restore_window`: true
/// means the user closed it (close-to-tray off) and it must stop keeping Pike
/// alive; false means it is merely out of sight (tray) and still counts as an
/// open window (#202).
fn hide_main_window(app: &AppHandle, logically_closed: bool) {
    MAIN_CLOSED_HIDDEN.store(logically_closed, Ordering::Relaxed);
    if let Some(w) = app.get_window("main") {
        let _ = w.hide();
    }
}

/// Whether destroying `label` would leave nothing to keep Pike running. A main
/// hidden by its own close (close-to-tray off) does not count — it is logically
/// closed, so the app must not outlive the last real window because of it (#202).
fn close_would_quit(app: &AppHandle, label: &str) -> bool {
    let main_closed = MAIN_CLOSED_HIDDEN.load(Ordering::Relaxed);
    app.windows()
        .keys()
        .all(|l| l == label || (l == "main" && main_closed))
}

/// Whether closing this window would quit Pike, taking every window's PTYs with
/// it. The frontend asks before closing so it can confirm against the app-wide
/// count of running terminals instead of just its own tabs (#178).
#[tauri::command]
fn window_close_quits_app(window: Window) -> bool {
    close_would_quit(window.app_handle(), window.label())
}

/// このウィンドウを前に出す。**用途で持つ口**（呼び出し元はトレイのヒント通知と、
/// プロジェクトの切り替えをこのウィンドウが引き受けたとき #340）。
///
/// **フロントで `show()` を直に呼ばないこと。** 見た目は同じでも、`MAIN_CLOSED_HIDDEN` を
/// 落とすのは `restore_window` だけで、素の show では**論理的に閉じた main が見えている
/// のに「閉じた」ままになる**（#202）。その状態で他のウィンドウを閉じると、`close_would_quit`
/// が main を数えないので、表示中の main ごと `app.exit(0)` が走る。
///
/// この 1 本があるおかげで、`core:window:allow-show` / `allow-unminimize` も要らない
/// （`core:window:default` は読み取り系しか含まない）。
#[tauri::command]
fn window_restore(window: Window) {
    restore_window(&window);
}

/// タスクバーのボタンを点滅させて、このウィンドウに用があることを知らせる（#265）。
///
/// **デスクトップ通知は使わない。** Windows で押せるトーストを出すには AppUserModelID を
/// 書いたショートカットの登録が要り、それが無い（＝借り物の AUMID で出す）と、クリックが
/// 届かないうえバナーも出ずに通知センターへ直行する。**実機で確かめて、通知そのものを
/// やめた**（#265 の判断。詳細は `.claude/rules/agent.md`）。
///
/// `Critical` は「ユーザーが見るまで点滅し続ける」。入力待ちは答えるまで進まないので、
/// 1 回光るだけの `Informational` より合っている。止めるのは OS の仕事で、ウィンドウが
/// アクティブになった時点で消える。
#[tauri::command]
fn window_flash(window: Window) -> Result<(), String> {
    window
        .request_user_attention(Some(tauri::UserAttentionType::Critical))
        .map_err(|e| e.to_string())
}

/// Show and focus the main window, restoring it from the tray / a minimized
/// state.
pub(crate) fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_window("main") {
        restore_window(&w);
    }
}

/// Toggle main window visibility from a tray left-click: hide it when it is the
/// foreground window, otherwise bring it back. Hiding here (like close-to-tray)
/// never destroys main, so the session and PTYs stay alive — and it is not a
/// close either, so main keeps counting as an open window.
pub(crate) fn toggle_main_window(app: &AppHandle) {
    let Some(w) = app.get_window("main") else {
        return;
    };
    if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
        hide_main_window(app, false);
    } else {
        restore_window(&w);
    }
}

/// Quit Pike. The frontend calls this after confirming the close of a main
/// window whose `closeToTray` is off (#178) — the raw close is always prevented
/// so that confirmation can happen first.
#[tauri::command]
async fn app_exit(app: AppHandle) -> Result<(), String> {
    app.exit(0);
    Ok(())
}

/// トレイの「終了」。ターミナルで何か動いていれば、ウィンドウを閉じるときと同じ確認を出す（#178）。
///
/// **確認はフロントの `confirmAndExit` に任せ、出すのは main ウィンドウ**（`main-exit-requested`
/// の受け手）。トレイに畳んでいると main は隠れているので、**表示してから**頼む。隠れたままだと
/// ダイアログが誰にも見えず、終了が黙って止まる。何も動いていなければ、表示せずにそのまま終わる
/// （押しただけで一瞬ウィンドウが出るのを避ける）。
///
/// **数えた件数は payload に載せる**。フロントがもう一度数えると、WSL のターミナル 1 枚につき
/// `wsl.exe` の判定がもう 1 周走り、確認が出るまでの待ちが倍になる。
///
/// 代償として、フロントが応答しない（WebView が固まった）あいだは、何か動いていると「終了」が
/// 効かない。以前の `app.exit(0)` は無条件の逃げ道だった。
fn request_quit_from_tray(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // 数えられなかったら 0（確認を出さずに終了する。ウィンドウの close と同じ扱い）。
        let busy = pty::busy_count(&app.state::<pty::PtyState>())
            .await
            .unwrap_or(0);
        if busy == 0 {
            app.exit(0);
            return;
        }
        show_main_window(&app);
        let _ = app.emit_to("main", "main-exit-requested", busy);
    });
}

/// Dispatch a tray menu click (see `tray::build_menu` for the item ids).
pub(crate) fn tray_menu_action(app: &AppHandle, id: &str) {
    match id {
        "tray:show" => show_main_window(app),
        "tray:new-terminal" => spawn_global_terminal_window(app, None),
        "tray:switcher" => {
            show_main_window(app);
            // The main window listens for this and opens the project switcher.
            let _ = app.emit_to("main", "tray-open-switcher", ());
        }
        "tray:quit" => request_quit_from_tray(app),
        // Per-shell terminal entries (#240). An id that no longer parses (a stale
        // menu, a distro that was renamed) opens nothing rather than falling back
        // to another shell.
        _ if id.starts_with("tray:new-terminal:") => {
            if let Some(shell) = types::shell_from_id(&id["tray:new-terminal:".len()..]) {
                spawn_global_terminal_window(app, Some(shell));
            }
        }
        _ => {
            let Some(pid) = id.strip_prefix("tray:proj:") else {
                return;
            };
            // Same slug guard as the other project-window entry points: the id
            // becomes a window label.
            if types::validate_slug(pid, "project id").is_ok() {
                focus_or_build_project_window(app, pid);
            }
        }
    }
}

#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    // Allowlist: 任意のプロトコルハンドラを起動させないために、開けるスキームを絞る。
    // `mailto:` は既定のメールソフトを開くだけで、フロントも確認を挟む（#311 の続き）。
    // フロント側の対の述語は `lib/openUrl.ts` の `isExternalLink`。
    let allowed = ["http://", "https://", "mailto:"];
    if !allowed.iter().any(|p| url.starts_with(p)) {
        return Err("Only http/https/mailto URLs are allowed".to_owned());
    }
    tokio::task::spawn_blocking(move || types::os_open_url(&url))
        .await
        .map_err(|e| e.to_string())?
}

/// フォルダ / ファイル選択ダイアログ。OS ごとに丸ごと差し替える。
///
/// **コマンドの本体に cfg のピラミッドを 3 回書かないこと。** 以前は 3 つのコマンドが
/// それぞれ macOS / Windows / それ以外の 3 分岐を持ち、cfg 属性が 13 個あった。
/// プラットフォームを増やすときに 3 つの本体を全部直すことになる。
///
/// **キャンセルはどの OS でも `Ok(None)` に畳む**: Windows はシェルのダイアログの
/// `ERROR_CANCELLED`（`dialog_win`）、`osascript` は終了コード 1（`spawn`）。
///
/// `window` はダイアログを出したウィンドウ。Windows ではそれを owner にして前面に出す
/// （#638）。macOS の `osascript` は別プロセスなので使わない。
mod dialog {
    use tauri::Window;

    /// Windows はシェルのダイアログを Pike の中で直に出す（`dialog_win`、#638）。
    /// PowerShell + WinForms で出していたころは、表示まで 2 秒前後かかり前面にも出なかった。
    #[cfg(windows)]
    fn owner_of(window: &Window) -> crate::dialog_win::Owner {
        super::win32_hwnd(window, "dialog").map(|h| h.0 as isize)
    }

    /// `initial` はダイアログの初期位置（#271）。WSL プロジェクトでは
    /// `wsl.localhost` の UNC を渡すので、そのまま WSL の中から選べる。
    #[cfg(windows)]
    pub async fn folder(
        window: &Window,
        initial: Option<String>,
    ) -> Result<Option<String>, String> {
        crate::dialog_win::folder(owner_of(window), initial).await
    }

    /// `extensions` が空なら絞らない（#410 の「ファイルを開く」）。`initial` は初期位置。
    #[cfg(windows)]
    pub async fn open(
        window: &Window,
        extensions: Vec<String>,
        initial: Option<String>,
    ) -> Result<Option<String>, String> {
        crate::dialog_win::open(owner_of(window), extensions, initial).await
    }

    #[cfg(windows)]
    pub async fn save(
        window: &Window,
        default_name: Option<String>,
    ) -> Result<Option<String>, String> {
        crate::dialog_win::save(owner_of(window), default_name).await
    }

    /// ダイアログを外部プログラムで出し、選ばれたパスを返す。
    #[cfg(target_os = "macos")]
    async fn spawn(program: String, args: Vec<String>) -> Result<Option<String>, String> {
        tokio::task::spawn_blocking(move || {
            let output = crate::types::silent_command(&program)
                .args(&args)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .output()
                .map_err(|e| e.to_string())?;
            if !output.status.success() {
                return Ok(None);
            }
            // osascript は UTF-8 で書く。
            let path = String::from_utf8_lossy(&output.stdout).trim().to_owned();
            Ok(if path.is_empty() { None } else { Some(path) })
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// `osascript` の `choose ...` は AppleScript のエイリアスを返すので、スクリプト側で
    /// `POSIX path of` を通して普通のパスにする。
    #[cfg(target_os = "macos")]
    async fn osascript(script: String) -> Result<Option<String>, String> {
        spawn("osascript".into(), vec!["-e".into(), script]).await
    }

    /// AppleScript の文字列リテラルへ埋め込む。特別扱いが要るのは 2 文字だけ。
    #[cfg(target_os = "macos")]
    fn applescript_quote(s: &str) -> String {
        s.replace('\\', "\\\\").replace('"', "\\\"")
    }

    /// ダイアログの初期位置（#271 / #410）を `choose ...` に付ける句。無ければ空文字列。
    ///
    /// **渡す前に実在を確かめる。** `POSIX file` はパスを参照に変えるだけで存在確認を
    /// しないので、消えたディレクトリを渡すと `choose ...` がエラーで終わる。
    /// それは終了コードでしか分からず、`spawn` はキャンセルと同じ `None` に畳むため、
    /// 「ダイアログが一瞬で閉じた」ようにしか見えない。
    #[cfg(target_os = "macos")]
    fn default_location(initial: Option<String>) -> String {
        initial
            .filter(|p| std::path::Path::new(p).is_dir())
            .map(|p| {
                format!(
                    " default location (POSIX file \"{}\")",
                    applescript_quote(&p)
                )
            })
            .unwrap_or_default()
    }

    #[cfg(target_os = "macos")]
    pub async fn folder(
        _window: &Window,
        initial: Option<String>,
    ) -> Result<Option<String>, String> {
        let at = default_location(initial);
        osascript(format!("POSIX path of (choose folder{at})")).await
    }

    /// `extensions` が空なら絞らない（#410）。
    #[cfg(target_os = "macos")]
    pub async fn open(
        _window: &Window,
        extensions: Vec<String>,
        initial: Option<String>,
    ) -> Result<Option<String>, String> {
        // `choose file of type` は拡張子と UTI のどちらも受ける。呼び出し側で英数字だけに
        // 絞ってあるので、AppleScript のリテラルとしてそのまま並べられる。
        let of_type = if extensions.is_empty() {
            String::new()
        } else {
            let types = extensions
                .iter()
                .map(|e| format!("\"{e}\""))
                .collect::<Vec<_>>()
                .join(", ");
            format!(" of type {{{types}}}")
        };
        let at = default_location(initial);
        osascript(format!("POSIX path of (choose file{of_type}{at})")).await
    }

    #[cfg(target_os = "macos")]
    pub async fn save(
        _window: &Window,
        default_name: Option<String>,
    ) -> Result<Option<String>, String> {
        let name = applescript_quote(&default_name.unwrap_or_default());
        osascript(format!(
            "POSIX path of (choose file name default name \"{name}\")"
        ))
        .await
    }

    /// Windows でも macOS でもないホスト（Linux）。ネイティブのピッカーは実装していない。
    ///
    /// **`powershell` へ落とさないこと。** cfg を「macOS かそれ以外か」で切っていたころは
    /// Linux が `powershell.exe` を起動しに行き、終了コード判定に当たって意味の分からない
    /// エラーになっていた（`powershell` という名前の別物が PATH にあれば、黙って
    /// 「キャンセルされた」ことになる）。実装が無いことを言う。
    #[cfg(not(any(windows, target_os = "macos")))]
    fn unsupported() -> Result<Option<String>, String> {
        Err("file dialogs are not implemented on this platform".into())
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    pub async fn folder(
        _window: &Window,
        _initial: Option<String>,
    ) -> Result<Option<String>, String> {
        unsupported()
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    pub async fn open(
        _window: &Window,
        _extensions: Vec<String>,
        _initial: Option<String>,
    ) -> Result<Option<String>, String> {
        unsupported()
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    pub async fn save(
        _window: &Window,
        _default_name: Option<String>,
    ) -> Result<Option<String>, String> {
        unsupported()
    }
}

/// `window` は呼んだウィンドウ（Tauri が渡す）。Windows ではダイアログの owner になる（#638）。
#[tauri::command]
async fn pick_folder(window: Window, initial: Option<String>) -> Result<Option<String>, String> {
    dialog::folder(&window, initial).await
}

/// Open-file dialog restricted to the given extensions (#241). An empty list
/// means any file (#410); `initial` is the directory it starts in.
///
/// The extensions end up inside an AppleScript command line on macOS (and in
/// the dialog's filter pattern on Windows), so they are checked here rather
/// than trusted: the front end decides which formats to offer, but this is
/// what builds the arguments. A non-empty list that
/// filters down to nothing is still an error — widening it to "any file"
/// would silently drop the caller's restriction.
#[tauri::command]
async fn pick_open_file(
    window: Window,
    extensions: Vec<String>,
    initial: Option<String>,
) -> Result<Option<String>, String> {
    let usable: Vec<String> = extensions
        .iter()
        .filter(|e| !e.is_empty() && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .map(|e| e.to_ascii_lowercase())
        .collect();
    if usable.is_empty() && !extensions.is_empty() {
        return Err("no usable extensions".into());
    }
    dialog::open(&window, usable, initial).await
}

#[tauri::command]
async fn pick_save_file(
    window: Window,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    dialog::save(&window, default_name).await
}

/// 起動を続けられない理由を出して終わる。**Tauri が立ち上がる前**なので、ウィンドウも
/// ログも無い（ログの置き場そのものを作れなかった場合に呼ばれる）。リリースビルドは
/// コンソールを持たないので、Windows ではメッセージボックスで出す。
fn fatal_startup_error(message: &str) -> ! {
    eprintln!("{message}");
    show_startup_error(message);
    std::process::exit(1);
}

/// 起動に失敗した理由をダイアログで出す（Windows だけ。他の OS は標準エラー出力で足りる）。
fn show_startup_error(message: &str) {
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
        use windows::core::HSTRING;
        // SAFETY: 引数はどちらも呼び出しのあいだ生きている HSTRING。
        unsafe {
            MessageBoxW(
                None,
                &HSTRING::from(message),
                &HSTRING::from("Pike"),
                MB_OK | MB_ICONERROR,
            );
        }
    }
    #[cfg(not(windows))]
    let _ = message;
}

/// 起動を終えたか（`RunEvent::Ready` で立てる）。立つまでの panic は `report_startup_panics` が
/// ダイアログで出す。
static STARTUP_DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 起動を終えるまでに main スレッドで起きた panic を、ダイアログで出す（#691）。**設定の
/// ウィンドウ（main）は `build` ではなく `run` の中で作られ**（Tauri の `setup` が
/// `RunEvent::Ready` で呼ばれる）、その失敗は `Failed to setup app` の panic になる。ログは
/// その後の `setup` の closure で開くので、ここで拾わないとインストール版では何も残らずに消える。
/// 既定の hook（標準エラー出力）は先に呼ぶ。`app_log::init` はこの hook の上にログの hook を重ねる。
fn report_startup_panics() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        default_hook(info);
        if !STARTUP_DONE.load(std::sync::atomic::Ordering::Relaxed)
            && std::thread::current().name() == Some("main")
        {
            show_startup_error(&format!("Pike failed to start.\n\n{info}"));
        }
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Elevated relaunch (open_elevated_terminal) passes `--new-instance`: skip
    // single-instance so the admin process runs as its own window instead of
    // forwarding its terminal request to the existing non-elevated instance
    // (WM_COPYDATA from elevated → non-elevated would open the shell unelevated).
    let standalone = std::env::args().any(|a| a == "--new-instance");
    report_startup_panics();

    // Typed explicitly: bound to a variable, the runtime can no longer be inferred
    // from the `build()` call at the end.
    let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    // ポータブル版（#451）は identifier とデータの置き場を差し替える。**下の 2 つより前**:
    // `prune_plugin_state` も single-instance のプラグインも、差し替えたあとの値を読む。
    if let Err(e) = portable::apply(&mut context) {
        fatal_startup_error(&format!(
            "Pike (portable) cannot write its data folder.\n\n{e}\n\n\
             Move the Pike folder to a writable location."
        ));
    }
    // 管理者として動くなら WebView2 のフォルダを分ける（#691）。ポータブル版の置き場を土台にするので後。
    elevate::separate_webview_data(&mut context, standalone);
    // Before the window-state plugin loads its file into memory (#200): it writes
    // the whole cache back on every save, so pruning later would be undone.
    window_geom::prune_plugin_state(&context.config().identifier);

    let mut builder = tauri::Builder::default();

    // WebDriver E2E 用プラグイン (issue #142)。embedded provider が WebView 内で
    // WebDriver サーバを立てる。`e2e` feature のときだけ有効で本番には含めない。
    #[cfg(feature = "e2e")]
    {
        builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    }

    if !standalone {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            // Defer via run_on_main_thread to escape the WM_COPYDATA
            // input-synchronous context.  COM cross-apartment calls
            // (IVirtualDesktopManager) fail with RPC_E_CANTCALLOUT_ININPUTSYNCCALL
            // while inside SendMessage.
            // `args` と `cwd` はプラグインが所有権ごと渡してくる（#382）。
            // 写し直さず、そのままスレッドへ移す。
            let app_handle = app.clone();
            std::thread::spawn(move || {
                let app2 = app_handle.clone();
                let _ = app_handle.run_on_main_thread(move || {
                    handle_second_instance(&app2, &args, &cwd);
                });
            });
        }));
    }

    // ポータブル版（#451）は updater を載せない。更新はインストーラを落として走らせる仕組み
    // なので、適用するとインストール版がホストに入る。入口はフロントも畳んでいる
    // （`useUpdater` の `supported`）が、あちらの判定は IPC の答えに依るので、ここでも断つ。
    if !portable::is_portable() {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        // Only `main` has a stable label; project / global windows get a fresh
        // uuid per launch, so tracking them here can never restore anything and
        // only grows the state file with dead entries. Their geometry is keyed by
        // project in `window_geom` instead (#200).
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_filter(|label| label == window_geom::TRACKED_LABEL)
                .build(),
        )
        .manage(cli::CliState {
            initial_action: std::sync::Mutex::new(None),
            pending: std::sync::Mutex::new(HashMap::new()),
        })
        // HTML のプレビュー（#399）。ハンドラはアプリ全体に効くので、返してよいかは
        // 要求した webview のラベルで決める（`html_preview.rs` のモジュール doc）。
        .register_asynchronous_uri_scheme_protocol(html_preview::SCHEME, html_preview::handle)
        .manage(html_preview::PreviewState::default())
        .manage(vue_preview::VuePreviewState::default())
        .manage(fs::large::LargeFileState::default())
        .manage(wait::WaitState {
            active: std::sync::Mutex::new(HashMap::new()),
        })
        .manage(run::RunState::default())
        .manage(pty::PtyState {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        })
        .manage(watcher::WatcherState {
            handles: Arc::new(Mutex::new(HashMap::new())),
        })
        .manage(docker::DockerState {
            log_streams: Arc::new(Mutex::new(HashMap::new())),
            client: tokio::sync::OnceCell::new(),
            instance_id: std::sync::OnceLock::new(),
            tunnels_created: std::sync::atomic::AtomicBool::new(false),
        })
        // macOS のメニューバーのクリック（#254）。トレイのメニュー項目も同じ
        // リスナに届くので、`appmenu` 側が自分の id 接頭辞だけを拾う。
        .on_menu_event(appmenu::on_menu_event)
        .setup(move |app| {
            // ログはインストール版でも書く（#415）。先頭に置くのは、この後の `log::warn!`
            // （トレイの作成失敗など）も拾うため。失敗しても起動は続ける（理由は `app_log::init`）。
            app_log::init(app.handle(), standalone);
            wsl_health::init(app.handle());
            // 同梱の Claude Code の mod を書き出す（#437）。ターミナルを開くより前に要る。
            agent_mod::install(&app.config().identifier);
            if let Some(state) = app.try_state::<docker::DockerState>() {
                let _ = state.instance_id.set(app.config().identifier.clone());
            }

            // The main window comes from tauri.conf.json (not build_window),
            // so it needs its own drop-paths bridge attachment.
            // setup の時点ではブラウザのタブ（子 webview）がまだ無いので `WebviewWindow` で引ける。
            if let Some(main) = app.get_webview_window("main") {
                drop_paths::attach(&main);
                webview_focus::attach(&main);
                let main = main.as_ref().window();
                // 同じ理由で下地も静的な `backgroundColor`（ダーク）のままなので、ここで
                // OS のテーマに合わせる（#310）。setup はイベントループが回り出す前に
                // 走るので、最初の描画に間に合う。
                apply_startup_surface(&main);
            }

            // WebDriver E2E の capability を実行時に登録する (issue #142)。
            // wdio-webdriver:default はプラグイン同梱の permission で、静的な
            // capabilities/ に載せるとプラグイン非搭載の本番ビルドが壊れる。
            // dynamic-acl で `e2e` feature 時のみ登録し、本番を無傷に保つ。
            #[cfg(feature = "e2e")]
            {
                if let Err(e) = app
                    .handle()
                    .add_capability(include_str!("../capabilities-runtime/wdio.json"))
                {
                    log::warn!("failed to add wdio capability: {e}");
                }
            }

            let config_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
            std::fs::create_dir_all(config_dir.join("projects")).map_err(|e| e.to_string())?;
            app.manage(project::ProjectState {
                config_dir,
                window_projects: std::sync::Mutex::new(HashMap::new()),
                last_written_sessions: std::sync::Mutex::new(None),
                pending_moves: std::sync::Mutex::new(HashMap::new()),
            });
            // Directories opened without registering them (#230). Managed here
            // because the cold-start CLI routing below already needs it.
            app.manage(project::transient::TransientState::default());

            // Resolve bundled rg sidecar path (externalBin places it next to the executable)
            let rg_path = std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|d| d.to_path_buf()))
                .and_then(|dir| {
                    // externalBin はトリプルの接尾辞を外した名前で置く。拡張子が付くのは
                    // Windows だけなので、名前を決め打ちにすると macOS で見つからず、
                    // 検索が黙って grep に落ちる（エラーは出ない）。
                    let name = if cfg!(windows) { "rg.exe" } else { "rg" };
                    let p = dir.join(name);
                    p.exists().then(|| p.to_string_lossy().into_owned())
                });
            app.manage(search::SearchState {
                bundled_rg: rg_path,
                detected: std::sync::Arc::new(std::sync::Mutex::new(
                    std::collections::HashMap::new(),
                )),
            });
            app.manage(issues::IssuesState::default());
            app.manage(ci::CiState::default());

            // Parse initial CLI args and store for frontend to retrieve
            let args: Vec<String> = std::env::args().collect();
            let cwd = std::env::current_dir()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            // 通知からのコールドスタート（#334）。Pike が走っていなかったのだから
            // **pty はもう無い**ので、行けるのはプロジェクトまで。**行き先を伝えるだけで、
            // 開くのはフロント**（理由は `CliAction::FocusProject` の doc）。
            let mut action =
                match toast::activation::from_args(&args) {
                    Some(act) => act.project.map_or(cli::CliAction::None, |id| {
                        cli::CliAction::FocusProject { id }
                    }),
                    None => cli::parse_args(&args, &cwd),
                };
            // Cold start on a project root (`pike <dir>`, a jump list entry with
            // Pike closed): hand the main window that project before its webview
            // mounts, the same way a running instance routes those arguments to a
            // project window. The frontend reads `project_for_window`, switches to
            // it instead of restoring the last session, and clears the open list.
            // Only the path-carrying shapes can name a root, so a plain launch
            // still reads no project files here.
            if matches!(
                action,
                cli::CliAction::OpenFiles { .. } | cli::CliAction::OpenDirectory { .. }
            ) {
                let projects = load_all_projects(app.handle());
                action = as_project_dir(&projects, action);
                if let cli::CliAction::OpenDirectory {
                    ref path,
                    ref distro,
                } = action
                {
                    // Unregistered directories get a transient project (#230) here
                    // too, so a cold `pike <dir>` behaves like a warm one instead
                    // of falling through to the previous session.
                    let id = project_for_root(&projects, path)
                        .map(|p| p.id.clone())
                        .or_else(|| {
                            create_transient_project(
                                app.handle(),
                                &projects,
                                path,
                                distro.as_deref(),
                            )
                        });
                    if let (Some(id), Some(state)) = (id, app.try_state::<project::ProjectState>())
                    {
                        project::set_window_project(&state, "main", &id);
                        // 割り当てで用は済んだので、フロントには渡さない（#734。起動中の
                        // 経路と同じ）。渡すとターミナルがもう 1 枚増える。
                        action = cli::CliAction::None;
                    }
                }
            }
            if !matches!(action, cli::CliAction::None)
                && let Some(state) = app.try_state::<cli::CliState>()
            {
                *state.initial_action.lock().unwrap() = Some(action);
            }

            // main の仮想デスクトップ（#317）。矩形は window-state プラグインが label で
            // 戻すが、あれはデスクトップを知らない。
            //
            // **場所が 2 つの条件に挟まれている。** 上の CLI の解決より後でなければ、
            // `pike <dir>` で開くプロジェクトが `window_projects` に入る前に読むことになり、
            // 常に前回セッションのデスクトップへ移してしまう。そして setup の中、つまり
            // イベントループが回り出す前でなければ、一瞬だけ今のデスクトップに出てから飛ぶ。
            if let Some(main) = app.get_window("main") {
                window_geom::restore_desktop(app.handle(), &main_geom_key(app.handle()), &main);
            }

            // macOS のアプリケーションメニュー（#254）。これを設定しないと Tauri の
            // 既定メニューが付き、`Cmd+W` がタブではなくウィンドウを閉じる。
            // UI 言語が分かるのは mount 後なので、まず英語で置く。
            appmenu::refresh(app.handle(), "en", &[]);

            // System-tray icon (issue #161): quick-launch menu + close-to-tray
            // restore. Non-fatal if it can't be created.
            if let Err(e) = tray::build(app.handle()) {
                log::warn!("[tray] failed to create tray icon: {e}");
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Per-project geometry (#200). The debounced handler below covers moves
            // and resizes; a window closed inside its 500ms quiet window would
            // otherwise lose the last one.
            if matches!(event, WindowEvent::CloseRequested { .. }) {
                window_geom::record_all(window.app_handle());
            }
            match event {
                WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                    // Always prevent the raw close first: main owns the async
                    // runtime, so destroying it takes down every other window's
                    // async command with it.
                    api.prevent_close();
                    if CLOSE_TO_TRAY.load(Ordering::Relaxed) {
                        // Close-to-tray (issue #161): hide main and keep the
                        // session + PTYs + polling alive; the tray icon restores
                        // it, and the tray "Quit" item is the real exit.
                        hide_main_window(window.app_handle(), false);
                        let _ = window.emit("main-minimized-to-tray", ());
                    } else if !close_would_quit(window.app_handle(), window.label()) {
                        // Setting off, but other windows are open: closing main
                        // must not take them down with it (#21/#53/#202). Main
                        // cannot be destroyed, so hide it as logically closed —
                        // Pike then exits when the last real window goes.
                        hide_main_window(window.app_handle(), true);
                        let _ = window.emit("main-window-hidden", ());
                    } else {
                        // Setting off and main is the last window: closing it
                        // exits Pike, which kills every window's PTYs at once.
                        // Hand the decision to the frontend so a terminal still
                        // running something can be confirmed first (#178); it
                        // calls `app_exit` once the user agrees.
                        let _ = window.emit("main-exit-requested", ());
                    }
                }
                // アクリルは非アクティブのあいだ外す（#277。理由は ACRYLIC_BACKDROP
                // の doc）。ここは event loop（= main）の上なので DWM を直接叩いて
                // よいが、**アクリルでなければ何もしない**: 既定の不透明モードで
                // 全ウィンドウの focus / blur ごとに dwmapi を叩くことになるうえ、
                // 外す仕事は設定を変えた経路が既に済ませている。
                #[cfg(windows)]
                WindowEvent::Focused(focused) => {
                    if ACRYLIC_BACKDROP.load(Ordering::Relaxed) {
                        sync_acrylic_material(window, *focused);
                    }
                }
                WindowEvent::Destroyed => {
                    // Abort --wait processes hosted by THIS window (tab still
                    // open when the window died). Other windows' waits keep
                    // running — global terminal windows come and go freely.
                    if let Some(state) = window.try_state::<wait::WaitState>() {
                        wait::signal_abort_for_window(&state, window.label());
                    }
                    // `pike run`（#787）で待っている CLI も同じ。
                    if let Some(state) = window.try_state::<run::RunState>() {
                        run::drop_for_window(&state, window.label());
                    }

                    // Authoritative cleanup: JS beforeunload is best-effort only.
                    // window_projects (label → current project) is the source of
                    // truth; draining it also removes the entry so the map can't
                    // leak, and removes the project the window actually shows
                    // (not the one its opaque label was minted for).
                    if let Some(state) = window.try_state::<project::ProjectState>()
                        && let Some(pid) = project::take_window_project(&state, window.label())
                    {
                        // A transient project (#230) lives exactly as long as
                        // the window showing it, and was never in the open
                        // list, so dropping the entry is the whole cleanup.
                        let transient = window
                            .try_state::<project::transient::TransientState>()
                            .and_then(|t| t.remove(&pid));
                        if transient.is_none() {
                            // このウィンドウは既にマップから消えているので、
                            // 生きているぶんを書き直せば足りる（#264）。
                            if let Err(e) = project::write_open_windows(&state) {
                                log::warn!("Failed to rewrite the open window list: {e}");
                            }
                        }
                    }

                    // 受け取られないまま残った移動の荷物（#469）。ターミナルの持ち主は
                    // もうこのウィンドウなので、すぐ下の後始末が止める。
                    if let Some(state) = window.try_state::<project::ProjectState>() {
                        project::take_pending_moves(&state, window.label());
                    }

                    if let Some(state) = window.try_state::<pty::PtyState>() {
                        pty::cleanup_for_window(&state, window.label());
                    }

                    // Global cleanup only when the last window is closing. With
                    // close-to-tray (issue #161) main is only ever destroyed on
                    // an explicit tray Quit (app.exit), so a closing project
                    // window is never the last one and the app stays resident in
                    // the tray instead of auto-exiting. A main that was closed
                    // with the setting off is the exception: it is logically gone
                    // (#202), so this really is the last window and Pike quits
                    // below once the cleanup has run.
                    if !close_would_quit(window.app_handle(), window.label()) {
                        return;
                    }
                    if let Some(state) = window.try_state::<watcher::WatcherState>() {
                        watcher::stop_all(&state);
                    }
                    if let Some(state) = window.try_state::<docker::DockerState>()
                        && let Ok(mut streams) = state.log_streams.lock()
                    {
                        for (_, handle) in streams.drain() {
                            handle.abort();
                        }
                    }
                    // Only a hidden, logically closed main is left, and it cannot
                    // close itself: quit for real (#202). The `!= "main"` guard
                    // is not the same test as `close_would_quit` above — it says
                    // we are not already inside a teardown (tray Quit destroys
                    // main), which would otherwise exit a second time.
                    if window.label() != "main" && MAIN_CLOSED_HIDDEN.load(Ordering::Relaxed) {
                        window.app_handle().exit(0);
                    }
                }
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    // Trailing-edge debounce: save only after 500ms of quiet
                    static GENERATION: AtomicU64 = AtomicU64::new(0);
                    static TASK_RUNNING: AtomicBool = AtomicBool::new(false);
                    GENERATION.fetch_add(1, Ordering::Relaxed);
                    if !TASK_RUNNING.swap(true, Ordering::Relaxed) {
                        let app = window.app_handle().clone();
                        tauri::async_runtime::spawn(async move {
                            loop {
                                let seen = GENERATION.load(Ordering::Relaxed);
                                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                                if GENERATION.load(Ordering::Relaxed) == seen {
                                    let _ = app.save_window_state(StateFlags::all());
                                    window_geom::record_all(&app);
                                    TASK_RUNNING.store(false, Ordering::Relaxed);
                                    break;
                                }
                            }
                        });
                    }
                }
                _ => {}
            }
        })
        // 子 webview（ブラウザのタブ・HTML のプレビュー）のページには、どのコマンドも
        // 開かない（#539。理由は `browser::app_webviews_only`）。
        .invoke_handler(browser::app_webviews_only(tauri::generate_handler![
            app_log::log_frontend,
            app_log::log_open_dir,
            autostart::autostart_get,
            autostart::autostart_set,
            cli::cli_get_initial_action,
            cli::cli_set_pending_action,
            wait::wait_signal_by_path,
            wait::wait_paths_waiting,
            run::run_finish,
            open_project_window,
            project_move_to_window,
            project_for_window,
            focus_project_window,
            reveal_attached_terminal,
            open_global_window,
            menus_refresh,
            tray_set_tooltip,
            tray_set_close_to_tray,
            window_set_backdrop,
            bell::system_beep,
            wsl_health::wsl_check,
            wsl_health::wsl_restart,
            elevate::is_elevated,
            portable::portable_info,
            elevate::open_elevated_terminal,
            save_all_window_state,
            tasks::task_discover,
            diagnostics::diagnostics_run,
            open_url,
            page_title::page_title_fetch,
            remote_image::remote_image_fetch,
            pick_folder,
            pick_save_file,
            pick_open_file,
            pty::pty_spawn,
            pty::pty_spawn_tmux,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_hold,
            pty::pty_resume,
            pty::pty_is_busy,
            pty::pty_busy_count,
            pty::pty_busy_states,
            app_exit,
            window_close_quits_app,
            window_restore,
            window_flash,
            toast::toast_notify,
            pty::pty_get_cwd,
            project::detect_wsl_distros,
            project::project_get_last,
            project::project_add_open,
            project::project_set_parked,
            project::project_window_list,
            project::project_held_elsewhere,
            project::project_take_moved,
            project::transient::project_transient_create,
            project::transient::project_transient_get,
            project::transient::project_transient_bind,
            project::transient::project_transient_drop,
            project::project_list,
            project::project_get,
            project::project_create,
            project::project_update,
            project::project_rename,
            project::project_delete,
            project::project_groups_list,
            project::project_groups_save,
            fs::fs_list_dir,
            fs::fs_read_file,
            fs::fs_write_file,
            fs::fs_read_file_base64,
            fs::fs_rename,
            fs::fs_delete,
            fs::fs_copy,
            fs::fs_import_file,
            fs::fs_create_file,
            fs::fs_create_dir,
            fs::fs_write_file_base64,
            fs::fs_home_dir,
            fs::fs_resolve_first_existing,
            fs::fs_existing_paths,
            fs::fs_dirs_exist,
            fs::fs_open_in_explorer,
            fs::fs_reveal_in_explorer,
            fs::fs_read_file_chunk,
            fs::large::large_file_open,
            fs::large::large_file_status,
            fs::large::large_file_lines,
            fs::large::large_file_find,
            fs::large::large_file_count,
            fs::large::large_file_refresh,
            fs::large::large_file_close,
            fs::large::large_file_edit,
            fs::large::large_file_undo,
            fs::large::large_file_redo,
            fs::large::large_file_save,
            fs::large::large_file_set_encoding,
            fs::large::large_file_copy,
            fs::large::large_file_search_start,
            fs::large::large_file_search_poll,
            fs::large::large_file_search_stop,
            settings_sync::settings_sync_read,
            settings_sync::settings_sync_write,
            settings_gist::sync_gist_list,
            settings_gist::sync_gist_create,
            settings_gist::sync_gist_read,
            settings_gist::sync_gist_revision,
            settings_gist::sync_gist_write,
            watcher::fs_watch_start,
            watcher::fs_watch_stop,
            docker::docker_ping,
            docker::docker_compose_discover,
            docker::docker_list_containers,
            docker::docker_start,
            docker::docker_stop,
            docker::docker_restart,
            docker::docker_logs_start,
            docker::docker_logs_stop,
            docker::docker_detect_shell,
            docker::tunnel::docker_tunnel_create,
            docker::tunnel::docker_tunnel_stop,
            docker::tunnel::docker_container_ports,
            db::db_container_defaults,
            db::db_probe,
            db::db_schema,
            db::db_rows,
            db::db_update,
            db::db_dump,
            db::db_execute,
            db::redis::redis_container_defaults,
            db::redis::redis_probe,
            db::redis::redis_keys,
            db::redis::redis_value,
            search::search_detect_backend,
            search::search_execute,
            search::search_replace_apply,
            search::list_project_files,
            agents::agent_detect,
            pike_path::pike_path_check,
            agent_usage::agent_usage,
            agent_hook::agent_hook_declared,
            agent_hook::agent_hook_forget,
            issues::issues_cli_available,
            issues::issues_list,
            issues::issues_view,
            issues::issues_pr_statuses,
            issues::issues_merge_methods,
            issues::issues_act,
            ci::ci_configs,
            ci::ci_circleci_available,
            ci::ci_list,
            ci::ci_jobs,
            ci::ci_act,
            browser::browser_open,
            favicon::browser_favicon,
            browser::browser_place,
            browser::browser_apply_css,
            browser::browser_jira_colors,
            browser::browser_navigate,
            browser::browser_url,
            browser::browser_history,
            browser::browser_close,
            html_preview::preview_open,
            html_preview::preview_set_files,
            vue_preview::vue_preview_available,
            vue_preview::vue_preview_render,
            git::git_status,
            git::git_is_repo,
            git::git_init,
            git::git_log,
            git::git_diff,
            git::git_stage,
            git::git_unstage,
            git::git_discard_changes,
            git::git_commit,
            git::git_branch_list,
            git::git_worktree_list,
            git::worktree::git_worktree_add,
            git::worktree::git_worktree_remove,
            git::git_checkout,
            git::git_checkout_track,
            git::git_create_branch,
            git::git_remote_url,
            git::git_remote_urls,
            git::git_set_origin,
            git::git_fetch,
            git::git_push,
            git::git_pull,
            git::git_ssh_add,
            git::git_show_files,
            git::git_show_file,
            git::git_show_file_base64,
            git::git_log_file,
            git::git_log_file_lines,
            git::git_show_commit,
            git::blame::git_blame,
            git::file_link::git_file_link_info,
            git::git_diff_commit,
            git::git_unpushed_files,
            git::git_diff_range,
            git::git_commit_patch,
            git::git_working_patch,
            git::git_diff_lines,
            git::git_diff_working,
            font::font_list_monospace,
            font::font_list_all,
            agent_sessions::agent_sessions,
            agent_live::agent_live_sessions,
            agent_live::agent_live_session_resume_dir,
            agent_live::agent_live_session_stop,
        ]))
        .build(context)
        // ログはまだ開いていない。`expect` で panic すると、インストール版では何も残らずに
        // 消える（#691）。理由を出してから終わる。`run` の中の失敗は `report_startup_panics` が出す
        .unwrap_or_else(|e| fatal_startup_error(&format!("Pike failed to start.\n\n{e}")))
        .run(|app_handle, event| {
            if let tauri::RunEvent::Ready = event {
                STARTUP_DONE.store(true, std::sync::atomic::Ordering::Relaxed);
            }
            if let tauri::RunEvent::Exit = event {
                // Tray "Quit" destroys windows without a CloseRequested, so this is
                // the only chance to catch a resize made in the last 500ms (#200).
                window_geom::record_all(app_handle);
                // Pike が起こした ssh-agent を止める（#386）。起こしっぱなしにすると、
                // 開き直すたびに distro の中へ agent が 1 つずつ溜まる。他人が起こした
                // agent はそもそも表に入っていないので触らない。
                ssh_agent::shutdown_all();
                // Stop this instance's socat tunnel containers before the
                // process exits. Only when this session actually created a
                // tunnel (avoids stalling exit on a hung daemon); leftovers
                // from a hard kill are swept on next connect by label.
                if let Some(state) = app_handle.try_state::<docker::DockerState>() {
                    let created = state
                        .tunnels_created
                        .load(std::sync::atomic::Ordering::Relaxed);
                    if let (true, Some(docker)) = (created, state.client.get()) {
                        let owner = docker::instance_owner(&state);
                        let _ = tauri::async_runtime::block_on(tokio::time::timeout(
                            std::time::Duration::from_secs(3),
                            docker::tunnel::cleanup_all(docker, &owner),
                        ));
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{as_project_dir, parse_rgb_triplet, project_for_root};
    use crate::cli::{CliAction, CliFileTarget};
    use crate::project::ProjectConfig;
    use crate::types::ShellConfig;

    fn project(id: &str, root: &str) -> ProjectConfig {
        ProjectConfig {
            id: id.to_owned(),
            name: id.to_owned(),
            root: root.to_owned(),
            shell: ShellConfig::Powershell,
            pinned_tabs: vec![],
            last_opened: String::new(),
            last_session: None,
            group: None,
            color: None,
            icon: None,
            order: None,
            remote_url: None,
            golangci_command: None,
        }
    }

    fn open_file(path: &str, line: Option<u32>) -> CliAction {
        CliAction::OpenFiles {
            files: vec![CliFileTarget {
                path: path.to_owned(),
                line,
                distro: Some("Ubuntu".to_owned()),
            }],
        }
    }

    #[test]
    fn project_root_arg_is_read_as_a_directory() {
        // A project registered here but not cloned onto this machine (#212):
        // the path does not exist, so parse_args could only call it a file.
        let projects = vec![project("pike", "/home/kan/pike")];
        match as_project_dir(&projects, open_file("/home/kan/pike", None)) {
            CliAction::OpenDirectory { path, distro } => {
                assert_eq!(path, "/home/kan/pike");
                assert_eq!(distro.as_deref(), Some("Ubuntu"));
            }
            other => panic!("expected OpenDirectory, got: {other:?}"),
        }
    }

    #[test]
    fn other_file_args_are_left_alone() {
        let projects = vec![project("pike", "/home/kan/pike")];
        // Not a project root.
        assert!(matches!(
            as_project_dir(&projects, open_file("/home/kan/pike-notes.md", None)),
            CliAction::OpenFiles { .. }
        ));
        // A line number means a real file was asked for, root or not.
        assert!(matches!(
            as_project_dir(&projects, open_file("/home/kan/pike", Some(12))),
            CliAction::OpenFiles { .. }
        ));
        // Multiple paths are an "open these files" request (drag & drop).
        let many = CliAction::OpenFiles {
            files: vec![
                CliFileTarget {
                    path: "/home/kan/pike".to_owned(),
                    line: None,
                    distro: None,
                },
                CliFileTarget {
                    path: "/home/kan/a.rs".to_owned(),
                    line: None,
                    distro: None,
                },
            ],
        };
        assert!(matches!(
            as_project_dir(&projects, many),
            CliAction::OpenFiles { .. }
        ));
    }

    #[test]
    fn root_match_ignores_case_and_separators() {
        let projects = vec![project("app", r"C:\src\App")];
        assert!(project_for_root(&projects, r"c:/src/app/").is_some());
        assert!(project_for_root(&projects, r"C:\src\App\sub").is_none());
    }

    #[test]
    fn parses_css_component_list() {
        assert_eq!(parse_rgb_triplet("30 30 30"), Some((30, 30, 30)));
        // getComputedStyle may hand back the value with surrounding space.
        assert_eq!(parse_rgb_triplet("  255 255 255 "), Some((255, 255, 255)));
        assert_eq!(parse_rgb_triplet("37, 37, 38"), Some((37, 37, 38)));
    }

    #[test]
    fn rejects_malformed_input() {
        assert_eq!(parse_rgb_triplet(""), None);
        assert_eq!(parse_rgb_triplet("30 30"), None);
        assert_eq!(parse_rgb_triplet("30 30 30 30"), None);
        assert_eq!(parse_rgb_triplet("30 30 300"), None);
        assert_eq!(parse_rgb_triplet("#1e1e1e"), None);
    }
}
