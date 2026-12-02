//! 「プロジェクト同期」のプロジェクトの一覧と操作（docs/project-sync.md）。
//!
//! 同期エンジンのデスクトップ画面（vcc-git-sync の `apps/desktop/src/main.rs`）のコマンドを、
//! このアプリの決まりに合わせて写したもの。業務の判断はすべてエンジン（`AppService` と
//! `registry`）が行い、ここは呼び分けと、次の確かめだけを足す。
//!
//! - どのコマンドも、オフの間は「プロジェクト同期はオフです」で断る（`sync.require()?`）。
//! - 変更するコマンドはメイン画面からだけ受け付ける。
//! - プロジェクトのパスを受け取るコマンドは、エンジンの一覧にある行のパスだけを扱う（[`listed`]）。
//!   手動追加・移動先・コピー先・clone 先は、利用者が選んだ（入れた）絶対パスだけを受け取り、
//!   中身の確かめ（空か、ほかのプロジェクトと重ならないか、同じプロジェクトか）はエンジンが行う。
//! - エンジンを呼ぶ処理は `spawn_blocking` で UI スレッドの外で動かし、状態のロックも DB のロックも
//!   持ったまま待たない。一覧の読み書き（`config.toml`）はエンジンの `registry_lock` の中で行い、
//!   それを取るエンジンの関数（取り込み・切り替え・移動・clone）を呼ぶ間は持たない。
//! - エンジンのエラーの文は、そのまま画面へ返す。

use std::path::{Path, PathBuf};
use std::sync::MutexGuard;

use serde::Serialize;
use tauri::State;
use vcc_git_sync::autosync::{AutoSettings, ProjectStatus};
use vcc_git_sync::onboard::OnboardReport;
use vcc_git_sync::pathsafe::{path_key, same_path};
use vcc_git_sync::registry::{
    MutationReport, RegistryReport, add_manual, list_registry, remove_config,
};
use vcc_git_sync::service::{
    AppService, CloneOutcome, LaunchOutcome, PlanView, ServerView, StoredNotice, SwitchOffReport,
    SwitchOnReport, TokenState,
};

use super::{NOT_MAIN, ProjectSyncState, blocking};

/// エンジンの `row_for` と同じ言い方。
const NOT_LISTED: &str = "一覧にないフォルダです";
const NO_PATH: &str = "フォルダのパスを入力してください。";
const NOT_ABSOLUTE: &str = "フォルダは絶対パスで指定してください。";
const NOT_FOLDER: &str = "フォルダではありません。";
const LIST_BUSY: &str = "プロジェクトの一覧を読み書きできませんでした。もう一度試してください。";

/// 同期の状態（エンジンの画面の `sync_status` と同じ中身に、始められたかを足したもの）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSyncSnapshot {
    pub projects: Vec<ProjectStatus>,
    pub notices: Vec<StoredNotice>,
    pub label: String,
    pub detail: String,
    /// 同期のハブが動いている。
    pub running: bool,
    /// 同期を始められなかったときのエンジンの文。
    pub start_error: Option<String>,
    /// バックグラウンド動作が効いている（窓を閉じても同期が続く）。オフなら、タブに
    /// 「閉じると同期も止まる」を出す。
    pub background_mode: bool,
}

/// 切り替え・移動の結果と、そのあとの一覧。
#[derive(Debug, Clone, Serialize)]
pub struct Switched<T: Serialize> {
    pub result: T,
    pub registry: RegistryReport,
}

pub(super) fn main_only(view: &tauri::Webview) -> Result<(), String> {
    if view.label() == "main" {
        Ok(())
    } else {
        Err(NOT_MAIN.into())
    }
}

pub(super) fn text(err: impl std::fmt::Display) -> String {
    err.to_string()
}

fn registry_guard(service: &AppService) -> Result<MutexGuard<'_, ()>, String> {
    service
        .registry_lock()
        .lock()
        .map_err(|_| LIST_BUSY.to_string())
}

/// 一覧を読む。`config.toml` の読み書きと重ならないよう、エンジンの `registry_lock` の中で。
fn list(service: &AppService) -> Result<RegistryReport, String> {
    let _guard = registry_guard(service)?;
    list_registry(service.registry_options()).map_err(text)
}

/// 書き換えたあとの一覧と、同期のハブへの反映（エンジンの画面の `relist` + `publish`）。
fn relist(service: &AppService) -> Result<RegistryReport, String> {
    let report = list(service)?;
    let _ = service.refresh();
    Ok(report)
}

fn require_path(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(NO_PATH.into());
    }
    Ok(PathBuf::from(trimmed))
}

/// 利用者が選んだ（入れた）フォルダ。絶対パスだけ。中身はエンジンが確かめる。
fn picked(path: &str) -> Result<PathBuf, String> {
    let path = require_path(path)?;
    if !path.is_absolute() {
        return Err(NOT_ABSOLUTE.into());
    }
    Ok(path)
}

/// エンジンの一覧にある行のパス（行に記録された書き方）。一覧に無ければ断る。
pub(super) fn listed(service: &AppService, path: &str) -> Result<PathBuf, String> {
    let path = require_path(path)?;
    let report = list(service)?;
    row_path(&report, &path).ok_or_else(|| NOT_LISTED.to_string())
}

/// エンジンの `registry::find_row` と同じ突き合わせ（正規化したキーか、同じ場所か）。
fn row_path(report: &RegistryReport, path: &Path) -> Option<PathBuf> {
    let key = path_key(path).ok();
    report
        .projects
        .iter()
        .find(|row| {
            key.as_deref() == Some(row.normalized_path.as_str())
                || same_path(path, Path::new(&row.path)).unwrap_or(false)
        })
        .map(|row| PathBuf::from(&row.path))
}

fn snapshot(service: &AppService, start_error: Option<String>) -> ProjectSyncSnapshot {
    let projects = service.statuses();
    let tray = service.tray(projects.len());
    ProjectSyncSnapshot {
        projects,
        notices: service.notices(),
        label: tray.label,
        detail: tray.detail,
        running: service.is_running(),
        start_error,
        background_mode: false,
    }
}

/// エンジンの画面の設定の保存と同じ範囲に収める。サーバーとユーザー名は登録の欄が持つので、
/// ここでは変えない。
fn checked_settings(current: AutoSettings, next: AutoSettings) -> Result<AutoSettings, String> {
    let mut next = next;
    next.debounce_seconds = next.debounce_seconds.clamp(5, 3600);
    next.pull_interval_seconds = next.pull_interval_seconds.clamp(30, 86_400);
    next.retry_seconds = next.retry_seconds.clamp(10, 3600);
    next.server_url = current.server_url;
    next.username = current.username;
    next.plain_http_allowed = current.plain_http_allowed;
    next.clone_root = next.clone_root.trim().to_string();
    if !next.clone_root.is_empty() && !Path::new(&next.clone_root).is_absolute() {
        return Err("clone 先の既定フォルダは絶対パスで入力してください。".to_string());
    }
    next.unity_path = next.unity_path.trim().to_string();
    if !next.unity_path.is_empty() && !Path::new(&next.unity_path).is_absolute() {
        return Err("Unity の場所は絶対パスで入力してください。".to_string());
    }
    Ok(next)
}

/// 一覧（ALCOM / VCC の一覧と、手動で足したフォルダ）。書き換えない。
#[tauri::command]
pub async fn project_sync_projects(
    sync: State<'_, ProjectSyncState>,
) -> Result<RegistryReport, String> {
    let service = sync.require()?;
    blocking(move || list(&service)).await
}

/// 同期の状態と知らせ。画面が数秒ごとに読む（Git もネットワークも使わない）。
#[tauri::command]
pub async fn project_sync_sync_status(
    app: tauri::AppHandle,
    sync: State<'_, ProjectSyncState>,
) -> Result<ProjectSyncSnapshot, String> {
    let service = sync.require()?;
    let start_error = sync.start_error();
    let background_mode = crate::presence::background_mode_enabled(&app);
    blocking(move || {
        Ok(ProjectSyncSnapshot {
            background_mode,
            ..snapshot(&service, start_error)
        })
    })
    .await
}

/// 知らせを消す。`id` が無いときはすべて。
#[tauri::command]
pub async fn project_sync_dismiss(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    id: Option<u64>,
) -> Result<(), String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        service.dismiss(id);
        Ok(())
    })
    .await
}

/// フォルダを手動で足す（利用者が選んだフォルダ）。スイッチはオフのまま。
#[tauri::command]
pub async fn project_sync_add(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<MutationReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = picked(&path)?;
        let report = {
            let _guard = registry_guard(&service)?;
            add_manual(service.registry_options(), &path).map_err(text)?
        };
        let _ = service.refresh();
        Ok(report)
    })
    .await
}

/// 一覧の設定から外す。フォルダ・.git・サーバーのデータは消さない。
#[tauri::command]
pub async fn project_sync_remove(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<MutationReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        let report = {
            let _guard = registry_guard(&service)?;
            remove_config(service.registry_options(), &path).map_err(text)?
        };
        let _ = service.refresh();
        Ok(report)
    })
    .await
}

/// 同期をオンにする（記録し、確かめ、取得して比べてから同期を始める）。
#[tauri::command]
pub async fn project_sync_switch_on(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<Switched<SwitchOnReport>, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        let result = service.switch_on(&path).map_err(text)?;
        let registry = relist(&service)?;
        Ok(Switched { result, registry })
    })
    .await
}

/// 同期をオフにする。`mode` は `ask`（未送信があれば聞く）、`push`（送ってから止める）、
/// `keep`（未送信のまま止める）。何も消さない。
#[tauri::command]
pub async fn project_sync_switch_off(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    mode: String,
) -> Result<Switched<SwitchOffReport>, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        let result = service.switch_off(&path, &mode).map_err(text)?;
        let registry = relist(&service)?;
        Ok(Switched { result, registry })
    })
    .await
}

/// フォルダが見つからない行に、新しい場所（利用者が選んだフォルダ）を記録する。
/// 同じプロジェクトかどうかはエンジンが確かめる。
#[tauri::command]
pub async fn project_sync_relocate(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    new_path: String,
) -> Result<Switched<MutationReport>, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        let new_path = picked(&new_path)?;
        let result = service.relocate_project(&path, &new_path).map_err(text)?;
        let registry = relist(&service)?;
        Ok(Switched { result, registry })
    })
    .await
}

/// 取り込みの確認の画面。何も書かない（サーバーには問い合わせる）。
#[tauri::command]
pub async fn project_sync_onboard_plan(
    sync: State<'_, ProjectSyncState>,
    path: String,
    repo_name: Option<String>,
    in_place: Option<bool>,
) -> Result<PlanView, String> {
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        let name = repo_name.filter(|name| !name.trim().is_empty());
        service
            .onboard_plan_for(&path, name.as_deref(), in_place.unwrap_or(false))
            .map_err(text)
    })
    .await
}

/// 「初回送信」: サンドボックスの取り込み（または止まった取り込みの続き）。
#[tauri::command]
pub async fn project_sync_onboard_run(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    repo_name: String,
) -> Result<OnboardReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.onboard_run(&path, &repo_name).map_err(text)
    })
    .await
}

/// 「この場所で同期を始める」: ALCOM の実フォルダに同期の準備を足して取り込む。
#[tauri::command]
pub async fn project_sync_onboard_in_place(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    repo_name: String,
) -> Result<OnboardReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.onboard_in_place(&path, &repo_name).map_err(text)
    })
    .await
}

/// 「コピーを作って取り込む」: 一覧にある実フォルダを、利用者が決めたコピー先へ写して取り込む。
#[tauri::command]
pub async fn project_sync_onboard_copy(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    source: String,
    dest: String,
    repo_name: String,
) -> Result<OnboardReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let source = listed(&service, &source)?;
        let dest = picked(&dest)?;
        service
            .onboard_copy(&source, &dest, &repo_name)
            .map_err(text)
    })
    .await
}

/// 「取り込みをやめる」。何も消さない。
#[tauri::command]
pub async fn project_sync_onboard_abandon(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<OnboardReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.onboard_abandon(&path).map_err(text)
    })
    .await
}

/// サーバーにあって、この PC に無いプロジェクト。
#[tauri::command]
pub async fn project_sync_server_projects(
    sync: State<'_, ProjectSyncState>,
) -> Result<ServerView, String> {
    let service = sync.require()?;
    blocking(move || service.server_projects().map_err(text)).await
}

/// サーバーのプロジェクトを clone する。`dest` が空なら既定のフォルダ（`clone_root`）の下。
#[tauri::command]
pub async fn project_sync_clone(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    repo_name: String,
    dest: Option<String>,
) -> Result<CloneOutcome, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let dest = match dest.as_deref().map(str::trim) {
            Some(dest) if !dest.is_empty() => Some(picked(dest)?),
            _ => None,
        };
        service
            .clone_server(&repo_name, dest.as_deref())
            .map_err(text)
    })
    .await
}

/// トークンなしでサーバーの URL とユーザー名だけを保存する（ブラウザでサインインした PC 向け）。
#[tauri::command]
pub async fn project_sync_set_server(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    server_url: String,
    username: String,
    allow_plain_http: Option<bool>,
) -> Result<TokenState, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        service
            .set_server_with(&server_url, &username, allow_plain_http.unwrap_or(false))
            .map_err(text)
    })
    .await
}

/// エンジンの設定（間隔、clone 先の既定、Unity の場所）。
#[tauri::command]
pub async fn project_sync_settings(
    sync: State<'_, ProjectSyncState>,
) -> Result<AutoSettings, String> {
    let service = sync.require()?;
    blocking(move || Ok(service.settings())).await
}

/// 保存すると、動いている同期のハブを新しい設定で始め直す（エンジンの `save_settings`）。
#[tauri::command]
pub async fn project_sync_save_settings(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    settings: AutoSettings,
) -> Result<AutoSettings, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let next = checked_settings(service.settings(), settings)?;
        service.save_settings(&next).map_err(text)?;
        Ok(service.settings())
    })
    .await
}

/// 「同期してから Unity を開く」。同期が済んで検査を通ったときだけ Unity を起動する。
/// 起動しなかったときは理由を返す。既存の「Unityで開く」とは別で、そちらは同期しない。
#[tauri::command]
pub async fn project_sync_launch_unity(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<LaunchOutcome, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.launch_unity(&path).map_err(text)
    })
    .await
}

/// 一覧にあるプロジェクトのフォルダを、OS のファイル画面で開く。シンボリックリンクは開かない。
#[tauri::command]
pub async fn project_sync_open_folder(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<(), String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        open_folder(&path)
    })
    .await
}

fn open_folder(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(NOT_ABSOLUTE.into());
    }
    let meta =
        std::fs::symlink_metadata(path).map_err(|_| "フォルダが見つかりません。".to_string())?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err(NOT_FOLDER.into());
    }
    tauri_plugin_opener::open_path(path, None::<&str>)
        .map_err(|_| "フォルダを開けませんでした。".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use vcc_git_sync::registry::registry_options;

    /// 利用者のエンジン設定・VCC のフォルダ・資格情報ストア・ネットワークに触れない。
    fn isolated(dir: &Path) -> Arc<AppService> {
        Arc::new(AppService::new(
            registry_options(Some(&dir.join("config.toml")), Some(&dir.join("vcc"))),
            dir.join("app.exe"),
        ))
    }

    #[test]
    fn a_path_not_in_the_list_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let service = isolated(dir.path());
        let elsewhere = dir.path().join("MyWorld");
        std::fs::create_dir_all(&elsewhere).unwrap();
        assert_eq!(
            listed(&service, &elsewhere.display().to_string()).unwrap_err(),
            NOT_LISTED
        );
        assert_eq!(listed(&service, "   ").unwrap_err(), NO_PATH);
        // Nothing was written next to the isolated config.
        assert!(!dir.path().join("config.toml").exists());
        assert!(!dir.path().join("settings.json").exists());
    }

    #[test]
    fn rows_match_by_key_or_by_the_same_place() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("MyWorld");
        std::fs::create_dir_all(&folder).unwrap();
        let mut report = list(&isolated(dir.path())).unwrap();
        assert!(report.projects.is_empty());
        report.projects.push(fake_row(&folder));
        assert_eq!(row_path(&report, &folder), Some(folder.clone()));
        assert_eq!(row_path(&report, &dir.path().join("Other")), None);
    }

    fn fake_row(path: &Path) -> vcc_git_sync::registry::ProjectRow {
        vcc_git_sync::registry::ProjectRow {
            path: path.display().to_string(),
            normalized_path: path_key(path).unwrap(),
            name: "MyWorld".into(),
            source: "manual".into(),
            source_label: String::new(),
            registration: "unmanaged".into(),
            list_label: String::new(),
            enabled: false,
            stored: true,
            stored_enabled: false,
            switch_enabled: false,
            switch_reason: String::new(),
            can_disable: false,
            can_remove: true,
            sandbox: false,
            real_project: false,
            in_place: false,
            repo_ready: false,
            folder_exists: true,
            record_only: false,
            remote: None,
            project_id: None,
            onboard: String::new(),
            unpushed: 0,
            release_pending: false,
            can_relocate: false,
        }
    }

    #[test]
    fn picked_folders_must_be_absolute() {
        assert_eq!(picked("MyWorld").unwrap_err(), NOT_ABSOLUTE);
        assert_eq!(picked("").unwrap_err(), NO_PATH);
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            picked(&dir.path().display().to_string()).unwrap(),
            dir.path()
        );
    }

    #[test]
    fn opening_refuses_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("note.txt");
        std::fs::write(&file, "x").unwrap();
        assert_eq!(open_folder(&file).unwrap_err(), NOT_FOLDER);
        assert_eq!(open_folder(Path::new("MyWorld")).unwrap_err(), NOT_ABSOLUTE);
        assert!(open_folder(&dir.path().join("gone")).is_err());
    }

    #[test]
    fn settings_are_clamped_and_keep_the_server_from_the_registration() {
        let current = AutoSettings {
            server_url: "http://forgejo.example.test:3000/".into(),
            username: "alice".into(),
            plain_http_allowed: vec!["http://forgejo.example.test:3000/".into()],
            ..AutoSettings::default()
        };
        let dir = tempfile::tempdir().unwrap();
        let next = AutoSettings {
            debounce_seconds: 1,
            pull_interval_seconds: 10_000_000,
            retry_seconds: 0,
            server_url: "http://other.example.test/".into(),
            username: "mallory".into(),
            clone_root: format!("  {}  ", dir.path().display()),
            ..AutoSettings::default()
        };
        let saved = checked_settings(current.clone(), next).unwrap();
        assert_eq!(saved.debounce_seconds, 5);
        assert_eq!(saved.pull_interval_seconds, 86_400);
        assert_eq!(saved.retry_seconds, 10);
        assert_eq!(saved.server_url, current.server_url);
        assert_eq!(saved.username, "alice");
        assert_eq!(saved.plain_http_allowed, current.plain_http_allowed);
        assert_eq!(saved.clone_root, dir.path().display().to_string());
        let relative = AutoSettings {
            clone_root: "projects".into(),
            ..AutoSettings::default()
        };
        assert!(
            checked_settings(current.clone(), relative)
                .unwrap_err()
                .contains("絶対パス")
        );
        let unity = AutoSettings {
            unity_path: "Unity".into(),
            ..AutoSettings::default()
        };
        assert!(
            checked_settings(current, unity)
                .unwrap_err()
                .contains("Unity の場所")
        );
    }

    #[test]
    fn the_snapshot_of_a_stopped_service_is_empty_and_says_why() {
        let dir = tempfile::tempdir().unwrap();
        let service = isolated(dir.path());
        let snap = snapshot(&service, Some("始められませんでした".into()));
        assert!(snap.projects.is_empty());
        assert!(snap.notices.is_empty());
        assert!(!snap.running);
        assert_eq!(snap.label, "停止中");
        assert_eq!(snap.start_error.as_deref(), Some("始められませんでした"));
        let json = serde_json::to_value(&snap).unwrap();
        assert!(
            json.get("startError").is_some(),
            "camelCase for this app's own shape"
        );
    }

    #[test]
    fn every_command_refuses_while_off_runs_off_the_ui_thread_and_checks_paths() {
        let source = include_str!("projects.rs").replace("\r\n", "\n");
        let code = &source[..source.find("#[cfg(test)]").unwrap()];
        let mut commands = 0;
        for (at, _) in code.match_indices("#[tauri::command]") {
            let body = &code[at..];
            let body = &body[..body.find("\n}\n").unwrap()];
            let name = body
                .split("pub async fn ")
                .nth(1)
                .and_then(|rest| rest.split('(').next())
                .expect("commands are async");
            commands += 1;
            assert!(body.contains("sync.require()?"), "{name} refuses while off");
            assert!(body.contains("blocking("), "{name} uses spawn_blocking");
            // Every project path goes through the list; picked folders through `picked`.
            if name == "project_sync_add" {
                assert!(
                    body.contains("picked(&path)"),
                    "{name} takes only absolute folders"
                );
                assert!(body.contains("main_only(&view)?"));
                continue;
            }
            for arg in ["path: String", "source: String"] {
                if body.contains(arg) {
                    let var = arg.split(':').next().unwrap();
                    assert!(
                        body.contains(&format!("listed(&service, &{var})")),
                        "{name} checks {var} against the list"
                    );
                }
            }
            for arg in ["new_path: String", "dest: String"] {
                if body.contains(arg) {
                    assert!(
                        body.contains("picked("),
                        "{name} takes only absolute folders"
                    );
                }
            }
            let reads = [
                "project_sync_projects",
                "project_sync_sync_status",
                "project_sync_onboard_plan",
                "project_sync_server_projects",
                "project_sync_settings",
            ];
            if !reads.contains(&name) {
                assert!(
                    body.contains("main_only(&view)?"),
                    "{name} is main-window only"
                );
            }
        }
        assert!(commands >= 20, "{commands}");
    }
}
