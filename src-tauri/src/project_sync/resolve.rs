//! 「プロジェクト同期」の競合の解決・同期の途中で Unity が開かれたときの復帰・履歴から過去に戻す
//! （docs/project-sync.md の段階 4）。
//!
//! 競合と復帰は、同期エンジンのデスクトップ画面（vcc-git-sync の `apps/desktop/src/main.rs` の
//! `conflict_view` / `conflict_apply` / `recover_view` / `recover_apply`）を写したもの。履歴と戻す操作は
//! エンジンの `AppService::history` / `restore_view` / `restore_apply`（画面はエンジンに無い）を呼ぶ。
//! 判断はすべてエンジンが行い、ここは [`super::projects`] と同じ確かめだけを足す。
//!
//! - どのコマンドも、オフの間は「プロジェクト同期はオフです」で断る（`sync.require()?`）。
//! - 書き換えるコマンド（解決の確定・復帰・戻す）はメイン画面からだけ受け付ける。
//! - プロジェクトのパスは、エンジンの一覧にある行のパスだけを扱う（`listed`）。
//! - 戻す時点は、履歴の id（16 進の 4〜64 文字）だけを受け取る（[`commit_id`]）。
//! - 戻すファイル・フォルダと、競合で選んだファイルは、プロジェクトの中の相対パスだけを受け取る
//!   （[`relative_paths`]。空・絶対パス・`:` を含むもの・先頭の `-`・NUL・`..`・`.`・空の区切り（末尾の
//!   1 つを除く）は断る。画面の `relativePathProblem` も同じものを断る）。エンジンも `..`・`.`・空の区切り・
//!   先頭の `/` や `-`・NUL を「パスが不正です」として止め、どちらの時点にも無いパスも止めるが、エンジンは
//!   先頭の `./` を落としてから確かめ、ドライブ（`C:`）や `:` は確かめないので、`.\C:\…` のような書き方も
//!   含めてここで先に断る。
//! - エンジンを呼ぶ処理は `spawn_blocking` で UI スレッドの外で動かす。エンジンのエラーの文はそのまま返す。

use std::path::Path;

use tauri::State;
use vcc_git_sync::conflict::{Choice, ConflictView};
use vcc_git_sync::engine::{
    EngineReport, HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT, HistoryReport, RestorePlan,
    RestoreReport,
};
use vcc_git_sync::service::RecoverView;

use super::projects::{listed, main_only, text};
use super::{ProjectSyncState, blocking};

const EMPTY_PATH: &str = "ファイル・フォルダのパスが空です。";
const BAD_TARGET: &str = "戻す時点が分かりません。履歴から選び直してください。";

fn not_relative(path: &str) -> String {
    format!("プロジェクトのフォルダの中の相対パスで指定してください: {path}")
}

fn parent_dir(path: &str) -> String {
    format!("「..」を含むパスは使えません: {path}")
}

fn dot_or_empty(path: &str) -> String {
    format!("「.」や空の区切りを含むパスは使えません: {path}")
}

fn leading_dash(path: &str) -> String {
    format!("「-」で始まるパスは使えません: {path}")
}

/// 履歴の id。16 進の 4〜64 文字だけ（エンジンの `resolve_commit` と同じ範囲）。
fn commit_id(target: &str) -> Result<String, String> {
    let target = target.trim();
    if (4..=64).contains(&target.len()) && target.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(target.to_string())
    } else {
        Err(BAD_TARGET.into())
    }
}

/// Windows のドライブ（`C:`）か、区切りで始まるパス。どの OS で動いていても断る。
fn looks_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    Path::new(path).is_absolute()
        || path.starts_with(['/', '\\'])
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

/// プロジェクトの中の相対パス 1 つ。書き方（`\` 区切りなど）の正規化はエンジンが行う。
/// 画面の `relativePathProblem`（src/projectSyncResolve.ts）と同じものを、同じ順で断る。
fn relative_path(raw: &str) -> Result<String, String> {
    let path = raw.trim();
    if path.is_empty() {
        return Err(EMPTY_PATH.into());
    }
    // `:` はドライブ（`.\C:\…` のように前に何か付いても）と NTFS の代替データストリーム。
    if path.contains('\0') || path.contains(':') || looks_absolute(path) {
        return Err(not_relative(path));
    }
    if path.starts_with('-') {
        return Err(leading_dash(path));
    }
    // フォルダを表す末尾の区切りは 1 つだけ認める。
    let body = path.strip_suffix(['/', '\\']).unwrap_or(path);
    if body.split(['/', '\\']).any(|part| part.trim() == "..") {
        return Err(parent_dir(path));
    }
    if body
        .split(['/', '\\'])
        .any(|part| matches!(part.trim(), "" | "."))
    {
        return Err(dot_or_empty(path));
    }
    Ok(path.to_string())
}

/// 戻すファイル・フォルダ。空の一覧はプロジェクト全体。
fn relative_paths(paths: Vec<String>) -> Result<Vec<String>, String> {
    paths.iter().map(|path| relative_path(path)).collect()
}

/// 競合で選んだファイル。パスは競合の画面（エンジンの `conflict_view`）が出したもの。
fn conflict_choices(choices: Vec<Choice>) -> Result<Vec<Choice>, String> {
    choices
        .into_iter()
        .map(|choice| {
            Ok(Choice {
                path: relative_path(&choice.path)?,
                take: choice.take,
            })
        })
        .collect()
}

/// 履歴の 1 ページの件数。既定はエンジンの既定（20 件）、上限はエンジンの上限。
fn page_limit(limit: Option<u32>) -> u32 {
    limit
        .unwrap_or(HISTORY_DEFAULT_LIMIT)
        .clamp(1, HISTORY_MAX_LIMIT)
}

/// 競合の画面。ファイルごとに両方の側で何が起きたかと、片側だけの変更の既定の採用。書き換えない。
#[tauri::command]
pub async fn project_sync_conflict_view(
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<ConflictView, String> {
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.conflict_view(&path).map_err(text)
    })
    .await
}

/// 選んだ内容で競合を確定する。採用しない側も退避ブランチと履歴に残る（エンジンの `conflict_apply`）。
#[tauri::command]
pub async fn project_sync_conflict_apply(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    choices: Vec<Choice>,
) -> Result<EngineReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let choices = conflict_choices(choices)?;
        let path = listed(&service, &path)?;
        service.conflict_apply(&path, &choices).map_err(text)
    })
    .await
}

/// 同期の途中で Unity が開かれたときの復帰の画面。作業フォルダは変えない。
#[tauri::command]
pub async fn project_sync_recover_view(
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<RecoverView, String> {
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.recover_view(&path).map_err(text)
    })
    .await
}

/// `choice` は `retry`（同期をやり直す）か `record`（この状態を記録する）。Unity が開いている間は
/// エンジンが断る。
#[tauri::command]
pub async fn project_sync_recover_open(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    choice: String,
) -> Result<EngineReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.recover_open(&path, &choice).map_err(text)
    })
    .await
}

/// `main` の履歴（新しい順）。この PC が取り込んだものだけを読む（サーバーには問い合わせない）。
/// `skip` は前のページの `next_skip`。
#[tauri::command]
pub async fn project_sync_history(
    sync: State<'_, ProjectSyncState>,
    path: String,
    skip: Option<u32>,
    limit: Option<u32>,
) -> Result<HistoryReport, String> {
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service
            .history(&path, skip.unwrap_or(0), page_limit(limit))
            .map_err(text)
    })
    .await
}

/// ある時点に戻すと、いまと比べて何が増え・減り・変わるか。`paths` が空ならプロジェクト全体。書き換えない。
#[tauri::command]
pub async fn project_sync_restore_view(
    sync: State<'_, ProjectSyncState>,
    path: String,
    target: String,
    paths: Vec<String>,
) -> Result<RestorePlan, String> {
    let service = sync.require()?;
    blocking(move || {
        let target = commit_id(&target)?;
        let paths = relative_paths(paths)?;
        let path = listed(&service, &path)?;
        service.restore_view(&path, &target, &paths).map_err(text)
    })
    .await
}

/// ある時点（の一部）に戻す。エンジンは先にいつもの同期を行い、できないときは戻さずに理由を返す。
/// 戻した結果は新しい記録として積み、履歴は書き換えない。
#[tauri::command]
pub async fn project_sync_restore_apply(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    target: String,
    paths: Vec<String>,
) -> Result<RestoreReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let target = commit_id(&target)?;
        let paths = relative_paths(paths)?;
        let path = listed(&service, &path)?;
        service.restore_apply(&path, &target, &paths).map_err(text)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use vcc_git_sync::conflict::Take;
    use vcc_git_sync::registry::registry_options;
    use vcc_git_sync::service::AppService;

    /// 利用者のエンジン設定・VCC のフォルダ・資格情報ストア・ネットワークに触れない。
    fn isolated(dir: &Path) -> Arc<AppService> {
        Arc::new(AppService::new(
            registry_options(Some(&dir.join("config.toml")), Some(&dir.join("vcc"))),
            dir.join("app.exe"),
        ))
    }

    #[test]
    fn restore_paths_must_be_relative_inside_the_project() {
        for bad in [
            "C:\\Example\\MyWorld\\Assets",
            "C:/Example/x",
            "c:x",
            "/Assets/x",
            "\\Assets\\x",
        ] {
            assert_eq!(relative_path(bad).unwrap_err(), not_relative(bad), "{bad}");
        }
        for bad in [
            "..",
            "../MyWorld",
            "Assets/../../x",
            "Assets\\..\\x",
            "Assets/ .. /x",
        ] {
            assert!(relative_path(bad).unwrap_err().contains(".."), "{bad}");
        }
        for bad in ["", "   ", "\t"] {
            assert_eq!(relative_path(bad).unwrap_err(), EMPTY_PATH, "{bad:?}");
        }
        assert_eq!(
            relative_path("Assets/a\0b").unwrap_err(),
            not_relative("Assets/a\0b")
        );
        // What the engine normalizes itself is passed on as typed (trimmed).
        assert_eq!(relative_path(" Assets/Prefabs ").unwrap(), "Assets/Prefabs");
        assert_eq!(
            relative_path("Assets\\note.txt").unwrap(),
            "Assets\\note.txt"
        );
        assert_eq!(relative_path("Assets/a..b.txt").unwrap(), "Assets/a..b.txt");
        assert_eq!(relative_path("Assets/Prefabs/").unwrap(), "Assets/Prefabs/");
        assert_eq!(
            relative_path("Assets\\Prefabs\\").unwrap(),
            "Assets\\Prefabs\\"
        );
        // Names with Japanese characters, spaces, and dots or dashes inside stay usable.
        for good in [
            "Assets/アバター/衣装 A.prefab",
            "Assets/My World/Scene 1.unity",
            "Assets/.hidden/x.txt",
            "Assets/-dash.txt",
            "Assets/x.prefab.meta",
            "Packages/vpm-manifest.json",
        ] {
            assert_eq!(relative_path(good).unwrap(), good, "{good}");
        }
        // A drive behind `./` or `.\` (the engine strips a leading `./` before its own check and
        // does not look for drives), any `:`, a leading `-`, and `.` or empty segments are refused
        // before the engine is asked.
        for bad in [
            "./C:\\Windows",
            ".\\C:\\Windows\\System32",
            ".\\C:foo",
            "./C:foo",
            "Assets/a:b",
            "Assets/x.txt:stream",
        ] {
            assert_eq!(relative_path(bad).unwrap_err(), not_relative(bad), "{bad}");
        }
        for bad in ["-foo", "--all", " -foo"] {
            assert_eq!(
                relative_path(bad).unwrap_err(),
                leading_dash(bad.trim()),
                "{bad}"
            );
        }
        for bad in [
            ".",
            "./",
            "./Assets",
            "Assets/./x",
            "Assets\\.\\x",
            "Assets//x",
            "Assets\\\\x",
            "Assets/x//",
            "Assets/ /x",
        ] {
            assert_eq!(relative_path(bad).unwrap_err(), dot_or_empty(bad), "{bad}");
        }
        // One bad path refuses the whole list; an empty list is the whole project.
        assert!(relative_paths(vec!["Assets/note.txt".into(), "../x".into()]).is_err());
        assert_eq!(relative_paths(Vec::new()).unwrap(), Vec::<String>::new());
    }

    #[test]
    fn a_point_in_time_is_a_history_id_only() {
        let full = "ca6f5e6aa1b2c3d4e5f60718293a4b5c6d7e8f90";
        assert_eq!(commit_id(full).unwrap(), full);
        assert_eq!(commit_id(" ca6f5e6 ").unwrap(), "ca6f5e6");
        for bad in [
            "",
            "abc",
            "HEAD",
            "HEAD~1",
            "--all",
            "main",
            "ca6f5e6^",
            &"a".repeat(65),
        ] {
            assert_eq!(commit_id(bad).unwrap_err(), BAD_TARGET, "{bad}");
        }
    }

    #[test]
    fn conflict_choices_take_only_relative_paths() {
        let ok = conflict_choices(vec![Choice {
            path: "Assets/note.txt".into(),
            take: Take::Remote,
        }])
        .unwrap();
        assert_eq!(ok[0].path, "Assets/note.txt");
        assert_eq!(ok[0].take, Take::Remote);
        // Paths as the engine's conflict view reports them (git paths: `/`-separated, relative,
        // without `.`, `..` or empty segments) pass unchanged.
        for good in [
            "Assets/Scenes/Main.unity",
            "Assets/アバター/衣装 A.prefab",
            "Assets/My World/.gitkeep",
            "Packages/manifest.json",
            ".gitattributes",
        ] {
            let ok = conflict_choices(vec![Choice {
                path: good.into(),
                take: Take::Local,
            }])
            .unwrap();
            assert_eq!(ok[0].path, good);
        }
        for bad in [
            "C:\\Example\\note.txt",
            "../note.txt",
            "",
            "./C:\\Windows",
            "Assets/./note.txt",
            "Assets/a:b",
        ] {
            assert!(
                conflict_choices(vec![Choice {
                    path: bad.into(),
                    take: Take::Local,
                }])
                .is_err(),
                "{bad}"
            );
        }
        // The screen sends `{ path, take: "local" | "remote" }`.
        let parsed: Vec<Choice> =
            serde_json::from_str(r#"[{"path":"Assets/a.txt","take":"local"}]"#).unwrap();
        assert_eq!(parsed[0].take, Take::Local);
        assert!(serde_json::from_str::<Vec<Choice>>(r#"[{"path":"a","take":"both"}]"#).is_err());
    }

    #[test]
    fn history_pages_default_to_the_engine_default_and_stay_in_range() {
        assert_eq!(page_limit(None), HISTORY_DEFAULT_LIMIT);
        assert_eq!(HISTORY_DEFAULT_LIMIT, 20);
        assert_eq!(page_limit(Some(0)), 1);
        assert_eq!(page_limit(Some(100_000)), HISTORY_MAX_LIMIT);
    }

    #[test]
    fn an_unlisted_project_is_refused_before_the_engine_is_asked() {
        let dir = tempfile::tempdir().unwrap();
        let service = isolated(dir.path());
        let elsewhere = dir.path().join("MyWorld");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let err = listed(&service, &elsewhere.display().to_string()).unwrap_err();
        assert_eq!(err, "一覧にないフォルダです");
        // Nothing was written next to the isolated config.
        assert!(!dir.path().join("config.toml").exists());
    }

    #[test]
    fn every_command_refuses_while_off_runs_off_the_ui_thread_and_checks_its_input() {
        let source = include_str!("resolve.rs").replace("\r\n", "\n");
        let code = &source[..source.find("#[cfg(test)]").unwrap()];
        let mutating = [
            "project_sync_conflict_apply",
            "project_sync_recover_open",
            "project_sync_restore_apply",
        ];
        let mut names = Vec::new();
        for (at, _) in code.match_indices("#[tauri::command]") {
            let body = &code[at..];
            let body = &body[..body.find("\n}\n").unwrap()];
            let name = body
                .split("pub async fn ")
                .nth(1)
                .and_then(|rest| rest.split('(').next())
                .expect("commands are async");
            names.push(name);
            assert!(body.contains("sync.require()?"), "{name} refuses while off");
            assert!(body.contains("blocking("), "{name} uses spawn_blocking");
            assert!(
                body.contains("listed(&service, &path)?"),
                "{name} checks the project against the list"
            );
            assert!(
                body.contains(".map_err(text)"),
                "{name} keeps the engine's text"
            );
            if mutating.contains(&name) {
                assert!(
                    body.contains("main_only(&view)?"),
                    "{name} is main-window only"
                );
            } else {
                assert!(!body.contains("view: tauri::Webview"), "{name} only reads");
            }
            if body.contains("paths: Vec<String>") {
                assert!(
                    body.contains("relative_paths(paths)?"),
                    "{name} checks paths"
                );
                assert!(
                    body.contains("commit_id(&target)?"),
                    "{name} checks the point"
                );
            }
            if body.contains("choices: Vec<Choice>") {
                assert!(
                    body.contains("conflict_choices(choices)?"),
                    "{name} checks paths"
                );
            }
        }
        assert_eq!(
            names,
            [
                "project_sync_conflict_view",
                "project_sync_conflict_apply",
                "project_sync_recover_view",
                "project_sync_recover_open",
                "project_sync_history",
                "project_sync_restore_view",
                "project_sync_restore_apply",
            ]
        );
        // Every command is registered.
        let lib = include_str!("../lib.rs");
        for name in names {
            assert!(
                lib.contains(&format!("project_sync::resolve::{name},")),
                "{name} is registered"
            );
        }
    }
}
