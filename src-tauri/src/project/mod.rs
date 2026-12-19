pub mod transient;

use crate::types::{ShellConfig, silent_command};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{Emitter, Manager, State, Window};

/// 1 つのウィンドウが持っているプロジェクト（#264）。
///
/// **`held` は `shown` を含む。** タブは切り替えても消えないので、ウィンドウは複数の
/// プロジェクトを抱えうる。「見せている」は「持っている」の部分集合という関係を型に
///出しておかないと、2 つのマップに割れて掃除の抜けが出る。
#[derive(Default, Clone)]
pub struct WindowProjects {
    /// 今見せているプロジェクト。
    pub shown: String,
    /// タブを持っているプロジェクト（見せているものを含む）。フロントが押してくる
    /// （タブはフロントのものなので Rust からは導出できない）。
    ///
    /// **並びはフロントのプルダウンの並び**（#741。利用者がドラッグで入れ替える）。
    /// 見せているものも、その位置のまま入っている。並べ替えずに書き出し、そのまま返す。
    pub held: Vec<String>,
}

impl WindowProjects {
    /// このウィンドウが `id` を持っているか（見せているものは `held` に入っている）。
    pub fn holds(&self, id: &str) -> bool {
        self.held.iter().any(|h| h == id)
    }

    /// プロジェクトを見せているか（#469。移動先になれるウィンドウの条件）。グローバルモードと、
    /// まだ何も開いていない main は偽。
    pub fn shows_project(&self) -> bool {
        !self.shown.is_empty()
    }

    /// 保持しているうち、今見せていないもの。復元したウィンドウが起動時に引く。
    pub fn parked(&self) -> Vec<String> {
        self.held
            .iter()
            .filter(|id| *id != &self.shown)
            .cloned()
            .collect()
    }
}

pub struct ProjectState {
    pub config_dir: PathBuf,
    /// Maps window label → the projects that window holds, for routing and for
    /// cleanup when the window is destroyed.
    pub window_projects: Mutex<HashMap<String, WindowProjects>>,
    /// `last_project.txt` に最後に書いた内容。同じものを書き直さないための控え。
    pub last_written_sessions: Mutex<Option<String>>,
    /// 別のウィンドウから移ってきたプロジェクトの荷物（#469）。ウィンドウのラベル →
    /// 受け取り待ちのぶん。**中身は読まない**（タブと画面はフロントのもの）。
    ///
    /// **イベントの payload にせず、受け取る側に取りに来させる。** 新しいウィンドウへ
    /// 移すときは、相手の webview がまだ listen していない。既にあるウィンドウも同じ口で
    /// 取るので、届け方が 1 つで済む。
    pub pending_moves: Mutex<HashMap<String, Vec<serde_json::Value>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedTabDef {
    pub id: String,
    pub kind: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_start: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTabDef {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub pinned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_start: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// **Rust が読まない欄の受け皿**（ペインの置き場 `pane`、ブラウザのタブの `url`、#368）。
    /// セッションの中身はフロントが決めて `project_update` がそのまま書き戻すので、ここで
    /// 型に無い欄を落とすと保存の時点で黙って消える。#308 の `pane` / `panes` が実際に
    /// そうなっていた（分割しても再起動で 1 ペインに戻る）。
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastSession {
    pub tabs: Vec<SessionTabDef>,
    pub active_tab_id: Option<String>,
    /// `SessionTabDef::extra` と同じ理由の受け皿（#308 の `panes`）。
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectConfig {
    pub id: String,
    pub name: String,
    pub root: String,
    pub shell: ShellConfig,
    pub pinned_tabs: Vec<PinnedTabDef>,
    pub last_opened: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_session: Option<LastSession>,
    /// Optional free-text group label for organizing projects in the panel.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    /// Optional preset accent color name for identifying windows/projects.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Optional emoji shown in front of the name in the project panel (#203).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// Manual position within the project's group, set by drag & drop in the
    /// panel (#203). The backend only carries it; ordering happens in the panel.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<u32>,
    /// git remote `origin` URL, refreshed by the front end whenever the git
    /// panel resolves one. Kept here so a project whose root is not on this
    /// machine can still be cloned back into place (#164). `None` for
    /// non-repositories and repositories without an origin.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_url: Option<String>,
    /// Command the Problems panel runs instead of the golangci-lint line it
    /// would derive from go.mod (#213). Projects whose toolchain lives in a
    /// container set something like `docker compose exec -T golang make lint`.
    /// Runs in the Go module's directory like the built-in one, so the paths in
    /// its output still resolve.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub golangci_command: Option<String>,
}

impl ProjectConfig {
    /// パスを持つ欄へ `f` を当て、`Some` が返った欄を書き換える。**パスの欄の一覧はここ
    /// 1 か所**で、ポータブル版（#451）が base からの相対へ書き換えるのに使う
    /// （`portable::to_disk` / `from_disk`）。
    ///
    /// **パスを持つ欄を足したら、ここにも足す。** セッションの中身はフロントが決めて Rust は
    /// `extra` で素通しするので、フロントの型（`src/types/project.ts` の `SessionTabDef`）に
    /// 欄を足しても Rust は変えずに動く。足し忘れた欄は絶対パスのまま残り、フォルダを移した
    /// あとで初めて古いパスを指す。
    ///
    /// いまの欄は root、エディタのタブのパス、エージェントを再開できる場所
    /// （`agentSession.dir`。型に無い欄なので `extra` の中）。ターミナルの cwd は保存して
    /// いない（復元は root から）。
    pub fn map_paths(&mut self, f: impl Fn(&str) -> Option<String>) {
        if let Some(next) = f(&self.root) {
            self.root = next;
        }
        let Some(session) = self.last_session.as_mut() else {
            return;
        };
        for tab in &mut session.tabs {
            if let Some(next) = tab.path.as_deref().and_then(&f) {
                tab.path = Some(next);
            }
            let dir = tab
                .extra
                .get_mut("agentSession")
                .and_then(|session| session.get_mut("dir"));
            if let Some(dir) = dir
                && let Some(next) = dir.as_str().and_then(&f)
            {
                *dir = serde_json::Value::String(next);
            }
        }
    }
}

fn projects_dir(state: &ProjectState) -> PathBuf {
    state.config_dir.join("projects")
}

fn project_file(state: &ProjectState, id: &str) -> PathBuf {
    projects_dir(state).join(id).join("project.json")
}

fn last_project_file(state: &ProjectState) -> PathBuf {
    state.config_dir.join("last_project.txt")
}

fn groups_file(state: &ProjectState) -> PathBuf {
    state.config_dir.join("groups.json")
}

#[tauri::command]
pub async fn project_groups_list(state: State<'_, ProjectState>) -> Result<Vec<String>, String> {
    match fs::read_to_string(groups_file(&state)) {
        Ok(content) => serde_json::from_str::<Vec<String>>(&content).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(e.to_string()),
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GroupsUpdatedPayload {
    source_label: String,
    groups: Vec<String>,
}

#[tauri::command]
pub async fn project_groups_save(
    groups: Vec<String>,
    window: Window,
    state: State<'_, ProjectState>,
) -> Result<(), String> {
    let path = groups_file(&state);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let content = serde_json::to_string_pretty(&groups).map_err(|e| e.to_string())?;
    fs::write(path, content).map_err(|e| e.to_string())?;

    // Broadcast like `project_update` does: the other windows hold their own
    // copy of this list, and the one that publishes the project list to the
    // sync file (#164) is not necessarily the one that made the change — it
    // would otherwise share a group list it loaded at startup.
    let _ = window.app_handle().emit(
        "project_groups_updated",
        GroupsUpdatedPayload {
            source_label: window.label().to_owned(),
            groups,
        },
    );
    Ok(())
}

use crate::types::validate_slug;

#[tauri::command]
pub async fn detect_wsl_distros() -> Result<Vec<String>, String> {
    let child = silent_command("wsl.exe")
        .args(["--list", "--quiet"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let pid = child.id();
    let output = crate::types::wait_with_timeout(
        Some(None),
        pid,
        std::time::Duration::from_secs(10),
        "wsl --list",
        move || child.wait_with_output(),
    )?;

    let raw = &output.stdout;
    let distros = if raw.len() >= 2 && raw.len() % 2 == 0 {
        let u16s: Vec<u16> = raw
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else {
        String::from_utf8_lossy(raw).into_owned()
    };

    Ok(distros
        .lines()
        .map(|l| l.trim().trim_start_matches('\u{feff}').to_owned())
        .filter(|l| !l.is_empty())
        .collect())
}

/// 前回の 1 ウィンドウぶん（#264）。`shown` を開き、`held` は「保持していた」ものとして
/// 覚えるだけ（タブは切り替えたときに作る）。
///
/// **`held` は並びを持ち、`shown` もその位置で入っている**（#741）。古い形式の行と
/// `parked` から作ったもの（移動先の一覧）には `shown` が入っていない。受け取る側
/// （`setHeldProjects`）は、入っていなければ先頭に置く。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSession {
    pub shown: String,
    pub held: Vec<String>,
}

#[tauri::command]
pub async fn project_get_last(
    state: State<'_, ProjectState>,
) -> Result<Vec<WindowSession>, String> {
    let path = last_project_file(&state);
    if !path.exists() {
        return Ok(vec![]);
    }
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    // 1 行 1 ウィンドウで `見せていたid <TAB> 保持していたid...`。保持していたほうには
    // 見せていたものもその位置で入る（#741。並びを保つため）。それより前の形式（見せて
    // いたものが保持のほうに無い）と、タブを持たない古い形式（1 行 1 id）も、そのまま読める
    // （位置が無いものは `setHeldProjects` が先頭に置く）。
    let sessions: Vec<WindowSession> = content
        .lines()
        .map(|line| {
            line.split('\t')
                .map(|s| s.trim())
                .filter(|s| !s.is_empty() && project_file(&state, s).exists())
                .map(|s| s.to_owned())
                .collect::<Vec<String>>()
        })
        .filter(|ids| !ids.is_empty())
        .map(|mut ids| WindowSession {
            shown: ids.remove(0),
            held: ids,
        })
        .collect();
    Ok(sessions)
}

/// トレイを持つウィンドウ。`last_project.txt` の 1 行目に置き、次の起動で
/// `restoreLastProject` がこのウィンドウとして開く（`stores/project.ts` の `sessions[0]`）。
const MAIN_WINDOW_LABEL: &str = "main";

/// 次の起動で main が開くプロジェクト（`last_project.txt` の 1 行目の「見せていた id」）。
///
/// **setup から呼ぶ**（#317）。フロントが `restoreLastProject` で同じ行を読んで
/// `adoptProject` するより前に、main の仮想デスクトップを決めるために要る。
///
/// **実在するものだけを返す**（`project_get_last` と同じ濾し方）。あちらは読めない id を
/// 落とし、全滅した行ごと捨てるので、削除済みのプロジェクトが 1 行目にあると
/// **フロントは 2 行目を main で開く**。濾さないと、消したプロジェクトの残っている
/// geometry（`project_delete` は `window-geometry.json` まで消さない）のデスクトップへ
/// main を飛ばすことになる。
pub(crate) fn first_shown(state: &ProjectState) -> Option<String> {
    let content = fs::read_to_string(last_project_file(state)).ok()?;
    content.lines().find_map(|line| {
        line.split('\t')
            .map(str::trim)
            .find(|s| !s.is_empty() && project_file(state, s).exists())
            .map(str::to_owned)
    })
}

/// `last_project.txt` の 1 行（1 ウィンドウぶん）。`見せているid <TAB> 保持しているid...` で、
/// 保持しているほうは `held` の並びのまま書く（#741）。見せているものはそこにも入るので、
/// 1 行に 2 回出る。
///
/// **見せているものを先頭の欄から外さないこと。** 先頭は「次の起動でそのウィンドウが開く
/// もの」で、`first_shown` と古い版の Pike がそこだけを読む。並びを保持の欄に持たせれば、
/// 先頭の意味を変えずに済む（古い版は重複を `setHeldProjects` の `Set` で畳む）。
fn open_window_line(w: &WindowProjects) -> Option<String> {
    let ids: Vec<&str> = std::iter::once(w.shown.as_str())
        .chain(w.held.iter().map(String::as_str))
        .filter(|id| !id.is_empty())
        .collect();
    (!ids.is_empty()).then(|| ids.join("\t"))
}

/// 開いているウィンドウの状態を `last_project.txt` へ丸ごと書き直す（#264）。
///
/// 1 行の形は `open_window_line`。存在しないプロジェクト
/// （削除済み・一時プロジェクト）は読む側が落とすので、ここでは触らない。
///
/// **追記と個別削除をやめて全量書き直しにした。** 以前は `project_add_open` が追記する
/// 一方、削除はウィンドウを閉じたときの「今見せているもの」だけだったので、1 つの
/// ウィンドウで A → B と切り替えると A の記録が残り、次の起動で A と B が別々の
/// ウィンドウで開いていた。ウィンドウの状態そのものを写せば、その手のずれが起きない。
pub(crate) fn write_open_windows(state: &ProjectState) -> Result<(), String> {
    // **ロックはここで手放す**。この先はファイルへの書き込みで、握ったままだと
    // `project_for_window`（UI スレッドで走る同期コマンド）を待たせる。
    let lines = {
        let Ok(map) = state.window_projects.lock() else {
            return Ok(());
        };
        // **並びを決めておく**。1 行目が次の起動で main（トレイを持つウィンドウ）が開くもの
        // なので、`HashMap` の順のままだと再起動のたびに入れ替わる。今の main を先頭に、
        // 残りはラベル順。
        let mut entries: Vec<(&String, &WindowProjects)> = map.iter().collect();
        entries.sort_by_key(|(label, _)| (label.as_str() != MAIN_WINDOW_LABEL, label.as_str()));
        entries
            .into_iter()
            .filter_map(|(_, w)| open_window_line(w))
            .collect::<Vec<String>>()
    };

    let content = lines.join("\n");
    // 中身が変わらないなら書かない。1 回の切り替えで `project_add_open` と保持一覧の
    // 通知が続けて来るので、そのままだと同じ内容を 2〜3 回書くことになる。
    if let Ok(mut last) = state.last_written_sessions.lock() {
        if last.as_deref() == Some(content.as_str()) {
            return Ok(());
        }
        *last = Some(content.clone());
    }
    fs::write(last_project_file(state), content).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn project_add_open(
    id: String,
    window: Window,
    state: State<'_, ProjectState>,
) -> Result<(), String> {
    // Track window → project mapping for cleanup on window destroy
    set_window_project(&state, window.label(), &id);
    write_open_windows(&state)
}

/// Point a window label at a project. The map is the single source of truth for
/// which project a window shows, so callers that build (or adopt) a window must
/// set it before the webview mounts and asks `project_for_window`.
/// `held ⊇ {shown}` を保つ唯一の足し場（重複させない）。
fn push_held(entry: &mut WindowProjects, id: &str) {
    if !id.is_empty() && !entry.held.iter().any(|h| h == id) {
        entry.held.push(id.to_owned());
    }
}

pub fn set_window_project(state: &ProjectState, window_label: &str, id: &str) {
    if let Ok(mut map) = state.window_projects.lock() {
        let entry = map.entry(window_label.to_owned()).or_default();
        entry.shown = id.to_owned();
        push_held(entry, id);
    }
}

/// Remove and return the project a window was showing.
pub fn take_window_project(state: &ProjectState, window_label: &str) -> Option<String> {
    let entry = state
        .window_projects
        .lock()
        .ok()
        .and_then(|mut map| map.remove(window_label))?;
    Some(entry.shown)
}

/// このウィンドウがタブを持っているプロジェクトを差し替える（#264）。見せているものは
/// `project_add_open` が入れるので、ここで消さない。
#[tauri::command]
pub async fn project_set_parked(
    window: tauri::Window,
    ids: Vec<String>,
    state: State<'_, ProjectState>,
) -> Result<(), String> {
    if let Ok(mut map) = state.window_projects.lock() {
        let entry = map.entry(window.label().to_owned()).or_default();
        entry.held = ids;
        let shown = entry.shown.clone();
        push_held(entry, &shown);
    }
    // 次の起動で戻せるように記録する（#264）。
    write_open_windows(&state)
}

/// 新しいウィンドウに「保持していたもの」を種として渡す（復元用）。
///
/// **渡された並びを保つ**（#741）。ウィンドウを作った時点で見せるものが先に入っているので、
/// 後ろへ足すと、見せていたものが記録の位置にかかわらず先頭に来る。記録の並びで入れ直し、
/// 記録に無ければ見せているものを先頭に置く（古い形式の行）。
pub fn seed_window_held(state: &ProjectState, window_label: &str, held: &[String]) {
    if held.is_empty() {
        return;
    }
    if let Ok(mut map) = state.window_projects.lock() {
        let entry = map.entry(window_label.to_owned()).or_default();
        let before = std::mem::take(&mut entry.held);
        let shown = entry.shown.clone();
        if !held.contains(&shown) {
            push_held(entry, &shown);
        }
        for id in held.iter().chain(&before) {
            push_held(entry, id);
        }
    }
}

/// プロジェクトを持っているウィンドウ 1 つ（#469 の移動先の一覧）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowEntry {
    pub label: String,
    pub shown: String,
    /// 保持しているうち、今見せていないもの。
    pub held: Vec<String>,
}

/// 別のウィンドウからプロジェクトを受け取れるウィンドウか（#469）。**登録済みの
/// プロジェクトを見せているもの**に限る。
///
/// - プロジェクトを見せていないウィンドウ（グローバルモードと、まだ何も開いていない main）は
///   外す。前者はプロジェクトの入れ物になれず、後者は名乗るものが無いので一覧に並べても選べない
/// - 一時プロジェクト（#230）を見せているウィンドウも外す。受け取ったプロジェクトへ
///   切り替えると一時プロジェクトから離れることになり、そのウィンドウのタブを全部閉じる
///   確認が、移した側の操作で相手のウィンドウに出る
pub fn accepts_moves(w: &WindowProjects, transient: &transient::TransientState) -> bool {
    w.shows_project() && transient.get(&w.shown).is_none()
}

/// 呼んだウィンドウ以外の、プロジェクトを受け取れるウィンドウ（#469）。移動先の候補。
///
/// 条件は `accepts_moves`（受ける側の `project_move_to_window` も同じものを見る）。
#[tauri::command]
pub fn project_window_list(
    window: Window,
    state: State<'_, ProjectState>,
    transient: State<'_, transient::TransientState>,
) -> Vec<WindowEntry> {
    let Ok(map) = state.window_projects.lock() else {
        return Vec::new();
    };
    let mut entries: Vec<WindowEntry> = map
        .iter()
        .filter(|(label, w)| label.as_str() != window.label() && accepts_moves(w, &transient))
        .map(|(label, w)| WindowEntry {
            label: label.clone(),
            shown: w.shown.clone(),
            held: w.parked(),
        })
        .collect();
    // `write_open_windows` と同じ並び（main が先頭、残りはラベル順）。`HashMap` の順の
    // ままだと、開くたびに行が入れ替わる。
    entries.sort_by(|a, b| {
        (a.label != MAIN_WINDOW_LABEL, &a.label).cmp(&(b.label != MAIN_WINDOW_LABEL, &b.label))
    });
    entries
}

/// `window_projects` の上でプロジェクトを `from` から `to` へ移す（#469）。`from` が
/// 持っていなければ何もせず `None`。移したら、`from` がそれを見せていたかを返す
/// （呼び出し側が元へ戻すときに `show` として渡す。**別に読ませない**: 読みと変更の
/// あいだに `project_add_open` が入ると、戻すときに誤った `shown` を書く）。
///
/// **移動元が見せていたものなら `shown` を空にする。** 次に何を見せるかは移動元のフロントが
/// 決めて `project_add_open` で入れ直す。何も残らなければエントリごと消す（空の `shown` を
/// 残すと、`write_open_windows` が保持の先頭を「見せていたもの」として書く）。
///
/// `show` は移動先が新しいウィンドウのとき（そのプロジェクトを見せて開く）。既にある
/// ウィンドウへは保持として足し、切り替えるのは移動先のフロント。
pub fn move_window_project(
    state: &ProjectState,
    id: &str,
    from: &str,
    to: &str,
    show: bool,
) -> Option<bool> {
    let mut map = state.window_projects.lock().ok()?;
    let source = map.get_mut(from).filter(|w| w.holds(id))?;
    source.held.retain(|h| h != id);
    let was_shown = source.shown == id;
    if was_shown {
        source.shown.clear();
    }
    if source.held.is_empty() {
        map.remove(from);
    }
    let target = map.entry(to.to_owned()).or_default();
    if show {
        target.shown = id.to_owned();
    }
    push_held(target, id);
    Some(was_shown)
}

/// 移ってきたプロジェクトの荷物を、受け取り待ちに積む（#469）。
pub fn push_pending_move(state: &ProjectState, label: &str, payload: serde_json::Value) {
    if let Ok(mut pending) = state.pending_moves.lock() {
        pending.entry(label.to_owned()).or_default().push(payload);
    }
}

/// 受け取り待ちの荷物を取り出す（#469）。ウィンドウが消えたときの後始末も兼ねる。
pub fn take_pending_moves(state: &ProjectState, label: &str) -> Vec<serde_json::Value> {
    state
        .pending_moves
        .lock()
        .ok()
        .and_then(|mut pending| pending.remove(label))
        .unwrap_or_default()
}

/// このウィンドウへ移ってきたプロジェクトの荷物を受け取る（#469）。届いた順。
#[tauri::command]
pub fn project_take_moved(
    window: Window,
    state: State<'_, ProjectState>,
) -> Vec<serde_json::Value> {
    take_pending_moves(&state, window.label())
}

/// `id` を持っているウィンドウのラベルと、それを今見せているか。
pub fn window_holding(state: &ProjectState, id: &str) -> Option<(String, bool)> {
    let map = state.window_projects.lock().ok()?;
    map.iter()
        .find(|(_, w)| w.holds(id))
        .map(|(label, w)| (label.clone(), w.shown == id))
}

/// `ids` のうち、呼んだウィンドウ以外のウィンドウが持っている（見せているか保持している）もの（#752）。
///
/// 保持から外したものを「元に戻す」前に聞く。戻すまでのあいだに別のウィンドウで開かれていれば、
/// 戻すと同じプロジェクトを 2 つのウィンドウが持つことになる（`window_holding` が片方しか
/// 答えず、切り替えると両方でセッションが動く）。
#[tauri::command]
pub fn project_held_elsewhere(
    window: Window,
    state: State<'_, ProjectState>,
    ids: Vec<String>,
) -> Vec<String> {
    let Ok(map) = state.window_projects.lock() else {
        return Vec::new();
    };
    ids.into_iter()
        .filter(|id| {
            map.iter()
                .any(|(label, w)| label.as_str() != window.label() && w.holds(id))
        })
        .collect()
}

/// `project.json` の中身を読む。**読むのはここ 1 か所**: ポータブル版（#451）は base からの
/// 相対でパスを書いているので、ここを通さずに読むと相対のままの root が出て行く。
fn parse_config(content: &str) -> Result<ProjectConfig, String> {
    let mut config: ProjectConfig = serde_json::from_str(content).map_err(|e| e.to_string())?;
    crate::portable::from_disk(&mut config);
    Ok(config)
}

/// `project.json` に書く中身を作る（`parse_config` の対）。
///
/// **ポータブル版では base の外の root を断る**（#451）。フロントも登録の入口で止めているが、
/// 編集フォームの root の書き換えや取り込みなど経路が多いので、書く 1 か所でも見る。
fn serialize_config(config: &ProjectConfig) -> Result<String, String> {
    if !crate::portable::can_register(&config.root) {
        return Err(format!(
            "'{}' is outside the portable folder and cannot be registered",
            config.root
        ));
    }
    // 写しを作るのはポータブル版だけ。セッションの書き出しは打鍵のあいだ毎秒来るうえ、
    // 無題のタブの本文も抱えているので、書き換えるものが無いインストール版では写さない。
    if !crate::portable::is_portable() {
        return serde_json::to_string_pretty(config).map_err(|e| e.to_string());
    }
    let mut on_disk = config.clone();
    crate::portable::to_disk(&mut on_disk);
    serde_json::to_string_pretty(&on_disk).map_err(|e| e.to_string())
}

/// Read all project configs from the projects directory.
pub fn read_all_projects(config_dir: &std::path::Path) -> Vec<ProjectConfig> {
    let dir = config_dir.join("projects");
    let Ok(entries) = fs::read_dir(&dir) else {
        return vec![];
    };
    let mut projects = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path().join("project.json");
        if let Ok(content) = fs::read_to_string(&path)
            && let Ok(config) = parse_config(&content)
        {
            projects.push(config);
        }
    }
    projects
}

/// `read_all_projects` を最近開いた順（`last_opened` 降順）で返す。`project_list`
/// と jumplist が共有する「最近のプロジェクト順」の単一定義。
pub fn read_all_projects_sorted(config_dir: &std::path::Path) -> Vec<ProjectConfig> {
    let mut projects = read_all_projects(config_dir);
    projects.sort_by(|a, b| b.last_opened.cmp(&a.last_opened));
    projects
}

#[tauri::command]
pub async fn project_list(state: State<'_, ProjectState>) -> Result<Vec<ProjectConfig>, String> {
    Ok(read_all_projects_sorted(&state.config_dir))
}

#[tauri::command]
pub async fn project_get(
    id: String,
    state: State<'_, ProjectState>,
) -> Result<ProjectConfig, String> {
    validate_slug(&id, "Project ID")?;
    let path = project_file(&state, &id);
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    parse_config(&content)
}

#[tauri::command]
pub async fn project_create(
    config: ProjectConfig,
    window: Window,
    state: State<'_, ProjectState>,
) -> Result<ProjectConfig, String> {
    validate_slug(&config.id, "Project ID")?;
    // フォルダを作る前に組む（断るときに空のフォルダを残さない）。
    let content = serialize_config(&config)?;
    let dir = projects_dir(&state).join(&config.id);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(project_file(&state, &config.id), content).map_err(|e| e.to_string())?;
    // 作ったことも `project_update` と同じ口で知らせる（#403）。同期するのは main だけなので、
    // 他のウィンドウで登録・取り込んだプロジェクトが main の一覧に入らないと、同期先へ出ない。
    emit_project_updated(&window, config.clone());
    Ok(config)
}

/// 他のウィンドウにメモリ上の写しを差し替えさせる（受け側は `applyExternalUpdate`）。
fn emit_project_updated(window: &Window, config: ProjectConfig) {
    let _ = window.app_handle().emit(
        "project_updated",
        ProjectUpdatedPayload {
            source_label: window.label().to_owned(),
            config,
        },
    );
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectUpdatedPayload {
    source_label: String,
    config: ProjectConfig,
}

#[tauri::command]
pub async fn project_update(
    config: ProjectConfig,
    window: Window,
    state: State<'_, ProjectState>,
) -> Result<(), String> {
    validate_slug(&config.id, "Project ID")?;
    let path = project_file(&state, &config.id);
    if !path.exists() {
        return Err(format!("Project '{}' not found", config.id));
    }
    let content = serialize_config(&config)?;
    fs::write(path, content).map_err(|e| e.to_string())?;

    // Broadcast so other windows refresh their in-memory copy; without this,
    // their full-object writes (session flush / project switch) would revert
    // the edit with stale data.
    emit_project_updated(&window, config);
    Ok(())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectRenamedPayload {
    source_label: String,
    old_id: String,
    config: ProjectConfig,
}

/// プロジェクトの id を付け替える（#463）。`config` は付け替えたあとの中身（`id` が新しい id）。
///
/// 同期から外れたプロジェクト（同じ id の共有エントリが別のプラットフォームを指している）を
/// 同期に戻すための操作で、ディレクトリ名・`project.json` の `id`・ウィンドウ位置の鍵を移す。
/// 削除して登録し直す形にしないのは、削除が記録を残し（フロントの `removeProject`）、その記録が
/// 同じリポジトリの作り直しを止めるため。
///
/// **どれかのウィンドウが持っているあいだは付け替えない**（`Ok(false)`）。持っている
/// ウィンドウでは、タブの持ち主・セッションの書き出し・id を見ている監視がすべて古い id を
/// 握っていて、開いたまま差し替えると「別のプロジェクトへ切り替わった」として一斉に動く。
/// 新しい id の側も見るのは、登録せずに開いたディレクトリ（#230）の id が同じ slug に
/// なりうるため。**断る理由は文字列ではなく戻り値で返す**（文言はフロントが当てる）。
#[tauri::command]
pub async fn project_rename(
    old_id: String,
    config: ProjectConfig,
    window: Window,
    state: State<'_, ProjectState>,
) -> Result<bool, String> {
    validate_slug(&old_id, "Project ID")?;
    validate_slug(&config.id, "Project ID")?;
    let from = projects_dir(&state).join(&old_id);
    let to = projects_dir(&state).join(&config.id);
    if !project_file(&state, &old_id).exists() {
        return Err(format!("Project '{old_id}' not found"));
    }
    // 大小だけが違う id も、Windows では同じディレクトリなのでここで止まる。
    if to.exists() {
        return Err(format!("Project '{}' already exists", config.id));
    }
    let content = serialize_config(&config)?;
    {
        // **確かめてから改名し終えるまで `window_projects` を握る。** あいだで手放すと、
        // 確かめた直後に別のウィンドウが古い id を開き（ジャンプリスト・`pike <dir>`）、
        // 持たれている id を付け替えることになる。握るのは改名 1 回のあいだだけ
        // （`write_open_windows` が避けているのは、ファイルの書き込みのあいだ握り続けること）。
        let map = state.window_projects.lock().map_err(|e| e.to_string())?;
        if map
            .values()
            .any(|w| w.holds(&old_id) || w.holds(&config.id))
        {
            return Ok(false);
        }
        fs::rename(&from, &to).map_err(|e| e.to_string())?;
    }
    if let Err(e) = fs::write(project_file(&state, &config.id), content) {
        // 中の `id` が古いままのディレクトリを新しい名前で残さない（`read_all_projects` は
        // 中の `id` を信じるので、一覧には古い id で出て、開くと見つからない）。
        let _ = fs::rename(&to, &from);
        return Err(e.to_string());
    }
    crate::window_geom::rename_key(window.app_handle(), &old_id, &config.id);
    let _ = window.app_handle().emit(
        "project_renamed",
        ProjectRenamedPayload {
            source_label: window.label().to_owned(),
            old_id,
            config,
        },
    );
    Ok(true)
}

#[tauri::command]
pub async fn project_delete(id: String, state: State<'_, ProjectState>) -> Result<(), String> {
    validate_slug(&id, "Project ID")?;
    let dir = projects_dir(&state).join(&id);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(shown: &str, held: &[&str]) -> WindowProjects {
        WindowProjects {
            shown: shown.to_owned(),
            held: held.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    fn held_of(state: &ProjectState, label: &str) -> Vec<String> {
        state.window_projects.lock().unwrap()[label].held.clone()
    }

    fn empty_state() -> ProjectState {
        ProjectState {
            config_dir: PathBuf::new(),
            window_projects: Mutex::new(HashMap::new()),
            last_written_sessions: Mutex::new(None),
            pending_moves: Mutex::new(HashMap::new()),
        }
    }

    /// 保持の並びをそのまま書き、見せているものは先頭にも置く（#741）。
    #[test]
    fn open_window_line_keeps_held_order() {
        assert_eq!(
            open_window_line(&window("b", &["a", "b", "c"])).as_deref(),
            Some("b\ta\tb\tc")
        );
        // グローバルモード（見せているものが無い）は保持だけを書く。
        assert_eq!(open_window_line(&window("", &["a"])).as_deref(), Some("a"));
        assert_eq!(open_window_line(&window("", &[])), None);
    }

    /// 復元で作ったウィンドウは、見せているものが先に入っていても記録の並びに直す（#741）。
    #[test]
    fn seed_window_held_restores_recorded_order() {
        let state = empty_state();
        set_window_project(&state, "w", "b");
        seed_window_held(&state, "w", &["a".into(), "b".into(), "c".into()]);
        assert_eq!(held_of(&state, "w"), ["a", "b", "c"]);
    }

    /// 古い形式の記録（見せているものが入っていない）は、見せているものを先頭に置く。
    #[test]
    fn seed_window_held_puts_shown_first_for_old_records() {
        let state = empty_state();
        set_window_project(&state, "w", "b");
        seed_window_held(&state, "w", &["a".into(), "c".into()]);
        assert_eq!(held_of(&state, "w"), ["b", "a", "c"]);
    }

    /// フロントが足した欄（#308 の `pane` / `panes`、#368 の `url`）が、Rust を通っても
    /// 消えないこと。
    #[test]
    fn session_keeps_fields_rust_does_not_know() {
        let json = r#"{
            "tabs": [
                { "id": "a", "kind": "browser", "title": "Jira", "pinned": false,
                  "url": "https://example.atlassian.net/", "pane": "right" }
            ],
            "activeTabId": "a",
            "panes": { "focused": "right", "active": { "left": null, "right": "a" } }
        }"#;
        let session: LastSession = serde_json::from_str(json).unwrap();
        let back = serde_json::to_value(&session).unwrap();
        assert_eq!(back["tabs"][0]["url"], "https://example.atlassian.net/");
        assert_eq!(back["tabs"][0]["pane"], "right");
        assert_eq!(back["panes"]["focused"], "right");
        assert_eq!(back["activeTabId"], "a");
    }
}
