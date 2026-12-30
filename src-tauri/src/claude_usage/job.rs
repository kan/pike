//! 裏で動いている Claude Code のセッション（`claude --bg`）の途中経過と PR（#814）。
//!
//! **出所は `<設定ディレクトリ>/jobs/<jobId>/state.json`。** `claude agents` の画面が行に出している
//! ものと同じで、公式のドキュメントは安定したインターフェースではないとしている。`claude agents
//! --json` には途中経過も PR も無い（2.1.358 で確認）のでこれを読むが、**どの項目も無くてよい**
//! ように受け、読めないときは何も出さない。`--json` に入ったらそちらへ切り替える。
//!
//! | 項目 | 中身（2.1.358 で実測） |
//! |---|---|
//! | `detail` | 途中経過の 1 行。終わったセッションでは結果の要約 |
//! | `tempo` | `blocked` なら返事を待っている |
//! | `needs` | 待っている内容（`answer: Which color …? (Red · Blue)` や、本文で聞いた質問の文） |
//! | `children` | セッションが作った PR（`[{"id":"173","href":"https://…/pull/173","kind":"pr"}]`）か null |
//!
//! `tempo` は `sessions/<pid>.json` の `status` と別に決まる。本文で質問して止まったセッションは
//! `status` が `idle` のまま `tempo` が `blocked` になる（一覧では返答待ちにする。`live.rs` の `waiting_on`）。

use crate::cache::{Evict, MtimeCache};
use crate::issues::is_pr_url;
use crate::page_title::collapse_whitespace;
use crate::types::truncate_chars;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

/// 1 行に出す長さの上限（文字）。画面は幅で省略し、全文はツールチップに出るので、異常に長い
/// 文をポーリングのたびに運ばないための歯止め。
const TEXT_MAX: usize = 500;

/// 一覧に載せる途中経過と PR。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobProgress {
    /// 途中経過（終わったセッションでは結果の要約）。
    pub detail: Option<String>,
    /// 待っている内容。返事を待っているときだけ入る。**フロントへは渡さない**: `live.rs` の `waiting_on` が
    /// `LiveSession` の `status` と `waiting_for` に混ぜる（返答待ちかを 2 か所で決めないため）。
    #[serde(skip)]
    pub needs: Option<String>,
    /// セッションが作った PR の URL（`is_pr_url` を通ったものだけ）。
    pub prs: Vec<String>,
}

#[derive(Deserialize)]
struct JobState {
    detail: Option<String>,
    tempo: Option<String>,
    needs: Option<String>,
    children: Option<Vec<JobChild>>,
}

#[derive(Deserialize)]
struct JobChild {
    kind: Option<String>,
    href: Option<String>,
}

/// 1 行に畳む。空なら無いものとして扱う。
fn one_line(text: Option<String>) -> Option<String> {
    let line = collapse_whitespace(&text?);
    (!line.is_empty()).then(|| truncate_chars(&line, TEXT_MAX))
}

fn parse(json: &str) -> Option<JobProgress> {
    let state: JobState = serde_json::from_str(json).ok()?;
    let mut prs: Vec<String> = Vec::new();
    for child in state.children.unwrap_or_default() {
        if child.kind.as_deref() == Some("pr")
            && let Some(url) = child.href
            && is_pr_url(&url)
            && !prs.contains(&url)
        {
            prs.push(url);
        }
    }
    let blocked = state.tempo.as_deref() == Some("blocked");
    Some(JobProgress {
        detail: one_line(state.detail),
        needs: one_line(state.needs).filter(|_| blocked),
        prs,
    })
}

/// そのセッションの途中経過と PR。`job_id` は形を確かめたもの（`SessionRecord::attach_id`）を渡すこと
/// （パスに埋まる）。
///
/// 頻繁に書き換わるファイルなので mtime で覚え、変わったときだけ読む。**書き換えの途中を読んで
/// 解析できなかったら、前の値を返す**（`get_or_try_read`）。
pub(super) fn progress(claude_dir: &Path, job_id: &str) -> JobProgress {
    static CACHE: OnceLock<MtimeCache<JobProgress>> = OnceLock::new();
    let path = claude_dir.join("jobs").join(job_id).join("state.json");
    let modified = fs::metadata(&path).and_then(|m| m.modified()).ok();
    CACHE
        .get_or_init(|| MtimeCache::new(Evict::ClearOver(256)))
        .get_or_try_read(&path, modified, || {
            fs::read_to_string(&path).ok().and_then(|s| parse(&s))
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_progress_and_pull_requests() {
        let got = parse(
            r#"{"state":"working","tempo":"active","detail":"tag pushed;\n waiting for CI",
                "needs":"old question","children":[
                {"id":"173","href":"https://github.com/kan/x/pull/173","kind":"pr"},
                {"id":"173","href":"https://github.com/kan/x/pull/173","kind":"pr"},
                {"id":"9","href":"https://github.com/kan/x/issues/9","kind":"pr"},
                {"id":"1","href":"javascript:alert(1)","kind":"pr"},
                {"id":"b","kind":"shell"}]}"#,
        )
        .unwrap();
        assert_eq!(got.detail.as_deref(), Some("tag pushed; waiting for CI"));
        // 待っていないときの `needs` は、答え終わった質問の残り。
        assert_eq!(got.needs, None);
        assert_eq!(got.prs, vec!["https://github.com/kan/x/pull/173"]);
    }

    #[test]
    fn shows_the_question_only_while_blocked() {
        let got = parse(
            r#"{"state":"blocked","tempo":"blocked","detail":"starting…",
                "needs":"answer: Which color? (Red · Blue)","children":null}"#,
        )
        .unwrap();
        assert_eq!(
            got.needs.as_deref(),
            Some("answer: Which color? (Red · Blue)")
        );
        assert!(got.prs.is_empty());
        assert_eq!(parse("{}"), Some(JobProgress::default()));
    }

    #[test]
    fn keeps_the_last_value_while_the_file_is_half_written() {
        let dir = std::env::temp_dir().join(format!("pike-job-{}", std::process::id()));
        let job = dir.join("jobs").join("abc");
        fs::create_dir_all(&job).unwrap();
        let file = job.join("state.json");
        let write = |body: &str, secs: u64| {
            fs::write(&file, body).unwrap();
            let at = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(secs);
            fs::File::options()
                .write(true)
                .open(&file)
                .unwrap()
                .set_modified(at)
                .unwrap();
        };
        let detail = || progress(&dir, "abc").detail;

        write(r#"{"detail":"one"}"#, 1000);
        assert_eq!(detail().as_deref(), Some("one"));
        write(r#"{"detail":"tw"#, 2000);
        assert_eq!(detail().as_deref(), Some("one"));
        write(r#"{"detail":"two"}"#, 3000);
        assert_eq!(detail().as_deref(), Some("two"));
        // 差し替えの途中で、一瞬ファイルが無い。
        fs::remove_file(&file).unwrap();
        assert_eq!(detail().as_deref(), Some("two"));
        assert_eq!(progress(&dir, "missing"), JobProgress::default());
        fs::remove_dir_all(&dir).unwrap();
    }
}
