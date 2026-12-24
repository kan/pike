//! issue / PR / CI のサービスの CLI（`gh` / `circleci`）を走らせる共通の入口（#795）。
//! 読み取りは [`read`]、状態を変える操作は [`act`]。
//!
//! 読み取りは、素の `ShellConfig::run_shell_line` に 2 つ足す。
//!
//! - **時間切れのときだけ、1 回やり直す。** 詰まった接続は待ち続けても返らず、つなぎ直すと
//!   すぐ返ることがある
//! - **同じ取得が走っていれば、その結果を共有する。** Pinia のストアはウィンドウごとなので、
//!   同じプロジェクトを複数のウィンドウで見ていると、フロントだけでは重なりを防げない
//!
//! **操作（マージ・クローズ・再実行・中止）はどちらもしない。** 時間切れでもサービスの側では
//! 済んでいることがあり、やり直すと 2 回実行しうる。

use crate::cache::InFlight;
use crate::types::{ShellConfig, is_timeout};
use std::sync::LazyLock;
use std::time::Duration;

/// 1 回目の時間切れ。いちばん重い PR の一覧が実測で約 4.4 秒なので、その 2 倍より長く取る。
const FIRST_TIMEOUT: Duration = Duration::from_secs(12);

/// やり直しの時間切れ。回線が遅いだけなら終わるように、1 回目より長くする。
const RETRY_TIMEOUT: Duration = Duration::from_secs(20);

/// 操作の時間切れ。**読み取りより長く取る**: 切れた時点でサービスの側では済んでいることがあり、
/// そのとき出るのは「失敗した」という嘘になる。
const ACTION_TIMEOUT: Duration = Duration::from_secs(60);

/// `run_shell_line` の戻り値（終了コード・stdout・stderr）。終了コードは見ずに返す
/// （失敗の読み方は呼び出し側ごとに違う）。
type Output = Result<(i32, String, String), String>;

#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
    shell: ShellConfig,
    root: String,
    line: String,
}

static RUNNING: LazyLock<InFlight<Key, Output>> = LazyLock::new(InFlight::new);

/// 読み取りの行を走らせる。
pub fn read(shell: &ShellConfig, root: &str, line: &str) -> Output {
    let key = Key {
        shell: shell.clone(),
        root: root.to_owned(),
        line: line.to_owned(),
    };
    RUNNING.run(key, || {
        retry_on_timeout(|timeout| shell.run_shell_line(root, line, timeout))
    })
}

fn retry_on_timeout(mut attempt: impl FnMut(Duration) -> Output) -> Output {
    match attempt(FIRST_TIMEOUT) {
        Err(e) if is_timeout(&e) => attempt(RETRY_TIMEOUT),
        other => other,
    }
}

/// 状態を変える行を 1 回だけ走らせる。
///
/// **成否を問わず、走っている読み取りにこれ以降の読み取りを合流させない。** 操作の前に始まった
/// 取得に合流すると、取り直しが操作の前の一覧を受け取る。root で絞らないのは、同じリポジトリの
/// 別の worktree で走っている取得も同じ一覧だから（余分に外れても、共有されない取得が 1 回増えるだけ）。
pub fn act(shell: &ShellConfig, root: &str, line: &str) -> Output {
    let result = shell.run_shell_line(root, line, ACTION_TIMEOUT);
    RUNNING.detach(|k| k.shell == *shell);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `attempts` を順に返したときの、呼んだ時間切れの並びと結果。
    fn run_with(attempts: Vec<Output>) -> (Vec<Duration>, Output) {
        let mut used = Vec::new();
        let mut attempts = attempts.into_iter();
        let result = retry_on_timeout(|timeout| {
            used.push(timeout);
            attempts.next().expect("too many attempts")
        });
        (used, result)
    }

    #[test]
    fn retries_only_once_and_only_on_timeout() {
        let ok = || Ok((0, "[]".to_owned(), String::new()));
        let timeout = || Err("shell timed out after 12s".to_owned());

        let (used, result) = run_with(vec![timeout(), ok()]);
        assert_eq!(used, vec![FIRST_TIMEOUT, RETRY_TIMEOUT]);
        assert!(result.is_ok());

        let (used, result) = run_with(vec![timeout(), timeout()]);
        assert_eq!(used.len(), 2);
        assert!(result.is_err());

        // 終了コードが非 0 の失敗（未認証など）と、起動の失敗はやり直さない。
        let (used, _) = run_with(vec![Ok((1, String::new(), "auth".to_owned()))]);
        assert_eq!(used.len(), 1);
        let (used, _) = run_with(vec![Err("Failed to run shell: not found".to_owned())]);
        assert_eq!(used.len(), 1);
    }
}
