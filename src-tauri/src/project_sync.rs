//! 「プロジェクト同期」（docs/project-sync.md）。既定オフの、ほかと切り離した区画。
//!
//! 同期エンジンは別プロジェクトの `vcc-git-sync`（同じ MPL-2.0）で、画面向けの入口
//! `vcc_git_sync::service::AppService` をここだけで持つ。オフの間は `AppService` を作らず、
//! スレッドも監視もネットワークも動かさない。オンにすると作り、オフにすると止めて捨てる。
//!
//! この段階ではサーバーとの登録（合言葉・接続の文字列）と、その状態の確認だけを扱う。
//! `AppService::start()` と `spawn_off_retry_loop` は呼ばない。呼ぶと、利用者のエンジン設定で
//! 既にオンのプロジェクトの自動同期が裏で始まるが、この段階には状態や衝突を見せる画面がない。
//!
//! エンジンの設定ファイルは、エンジンが決める場所（`registry_options(None, None)`）のまま使う。
//! 既存のデータ移行（`sync_export.rs` / `sync_meta.rs` / `remote_sync.rs`）とは別物で、混ぜない。
//! 合言葉・トークン・接続の文字列は、ログにもエラーの文にも出さない。

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde::Serialize;
use tauri::{Manager, State};
use vcc_git_sync::registry::registry_options;
use vcc_git_sync::service::{AppService, PairOutcome, TokenState};

use crate::AppState;
use crate::db;

/// `library.sqlite` の設定の行。端末ごとの設定で、データ移行には載せない
/// （`sync_meta::config_entries` に足さない）。
pub(crate) const ENABLED_KEY: &str = "project_sync_enabled";

const DISABLED: &str =
    "プロジェクト同期はオフです。設定の「Unity」→「プロジェクト同期」をオンにしてください";
const NOT_MAIN: &str = "この画面からは変更できません";

/// Git の有無を確かめるときに待つ長さ。`--version` は普通すぐ返る。
const TOOL_CHECK_TIMEOUT: Duration = Duration::from_secs(15);

/// オンの間だけ `AppService` を持つ。オフの間は `None` で、エンジンのものは何も残らない。
#[derive(Default)]
pub struct ProjectSyncState {
    service: Mutex<Option<Arc<AppService>>>,
    /// 設定の保存（または読み出し）と、作る・捨てるを 1 組にする。並んだ切り替えが入り混じって、
    /// 設定はオフなのに `AppService` が残る（または逆）ことを防ぐ。
    toggle: Mutex<()>,
}

impl ProjectSyncState {
    fn slot(&self) -> MutexGuard<'_, Option<Arc<AppService>>> {
        self.service
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// いまの `AppService`。ロックはすぐ離す（エンジンの処理中に持ち続けない）。
    fn current(&self) -> Option<Arc<AppService>> {
        self.slot().clone()
    }

    fn require(&self) -> Result<Arc<AppService>, String> {
        self.current().ok_or_else(|| DISABLED.to_string())
    }

    /// まだ無いときだけ `make` で作る。`AppService::new` は I/O もスレッドも伴わない。
    fn turn_on(&self, make: impl FnOnce() -> AppService) {
        let mut slot = self.slot();
        if slot.is_none() {
            *slot = Some(Arc::new(make()));
        }
    }

    /// `decide` で設定を保存（または読み出し）してから、その値に合わせて作るか捨てる。
    /// ほかの切り替えとは順に行う。`decide` の中で取った DB のロックは、`decide` を抜けるときに離す。
    fn transition(
        &self,
        decide: impl FnOnce() -> Result<bool, String>,
        make: impl FnOnce() -> AppService,
    ) -> Result<bool, String> {
        let _order = self
            .toggle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let on = decide()?;
        apply(self, on, make);
        Ok(on)
    }

    /// 止めて捨てる。処理中のコマンドが持つ `Arc` は、その処理が終わると消える。
    fn turn_off(&self) {
        let taken = self.slot().take();
        if let Some(service) = taken {
            // ハブは起動していないので何もしないが、念のため止める。
            service.stop();
        }
    }
}

fn new_service() -> AppService {
    AppService::new(
        registry_options(None, None),
        std::env::current_exe().unwrap_or_default(),
    )
}

/// プロセスの始め（スレッドを作る前）に呼ぶ。エンジンが起動する子プロセスだけに効く
/// フラグ（Windows でコンソール窓を出さない）を立てる。このアプリ自身の子プロセスは変わらない。
///
/// `vcc_git_sync::process::add_standard_tool_dirs`（macOS で `PATH` に Homebrew などのフォルダを
/// 足す）は呼ばない。`std::env::set_var` を使うので、スレッドが既に動いている切り替えの時点では
/// 安全でなく、ここで呼ぶとオフのままの人の `PATH` まで変わる。そのため macOS で Finder やログイン
/// から起動したときは、Homebrew の `git-lfs` が見つからず「環境の確認」で Git LFS が「なし」と
/// 出ることがある。エンジンが子プロセスごとにツールの場所を渡せるようになったら、それを使う。
pub fn process_start() {
    vcc_git_sync::process::hide_child_consoles();
}

pub(crate) fn enabled(connection: &Connection) -> Result<bool, String> {
    Ok(db::setting(connection, ENABLED_KEY)?.as_deref() == Some("1"))
}

pub(crate) fn save_enabled(connection: &Connection, on: bool) -> Result<(), String> {
    db::set_setting(connection, ENABLED_KEY, if on { "1" } else { "0" })
}

/// 設定の値に合わせて作るか捨てる。
fn apply(state: &ProjectSyncState, on: bool, make: impl FnOnce() -> AppService) {
    if on {
        state.turn_on(make);
    } else {
        state.turn_off();
    }
}

/// 起動時。設定がオンのときだけ `AppService` を作る（作るだけで、同期は始めない）。
/// 設定の画面からの切り替えと同じ順番待ちを通る。
pub(crate) fn setup(app: &tauri::App) {
    app.manage(ProjectSyncState::default());
    let _ = app.state::<ProjectSyncState>().transition(
        || {
            Ok(app
                .try_state::<AppState>()
                .and_then(|state| {
                    state
                        .db
                        .lock()
                        .ok()
                        .map(|connection| enabled(&connection).unwrap_or(false))
                })
                .unwrap_or(false))
        },
        new_service,
    );
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSyncStatus {
    pub enabled: bool,
}

/// Git と Git LFS が見つかるか。見つかったときは `--version` の 1 行目。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSyncEnvironment {
    pub git: Option<String>,
    pub git_lfs: Option<String>,
}

fn database(state: &AppState) -> Result<MutexGuard<'_, Connection>, String> {
    state
        .db
        .lock()
        .map_err(|_| "データベースをロックできません".to_string())
}

/// ディスク・Git・資格情報ヘルパー・ネットワークを使う処理は UI スレッドの外で行う。
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| "プロジェクト同期の処理を最後まで行えませんでした".to_string())?
}

#[tauri::command(async)]
pub fn project_sync_status(state: State<'_, AppState>) -> Result<ProjectSyncStatus, String> {
    let connection = database(&state)?;
    Ok(ProjectSyncStatus {
        enabled: enabled(&connection)?,
    })
}

/// 設定画面の切り替え。再起動なしで `AppService` を作るか捨てる。メイン画面からだけ受け付ける。
#[tauri::command(async)]
pub fn project_sync_set_enabled(
    view: tauri::Webview,
    state: State<'_, AppState>,
    sync: State<'_, ProjectSyncState>,
    enabled: bool,
) -> Result<ProjectSyncStatus, String> {
    if view.label() != "main" {
        return Err(NOT_MAIN.into());
    }
    let enabled = sync.transition(
        || {
            let connection = database(&state)?;
            save_enabled(&connection, enabled)?;
            Ok(enabled)
        },
        new_service,
    )?;
    Ok(ProjectSyncStatus { enabled })
}

fn tool_version(args: &[&str]) -> Option<String> {
    let mut command = vcc_git_sync::process::command("git");
    command.args(args).env("GIT_TERMINAL_PROMPT", "0");
    let started = Instant::now();
    let output = vcc_git_sync::process::output_with_stop(
        &mut command,
        Duration::from_millis(50),
        &mut || started.elapsed() > TOOL_CHECK_TIMEOUT,
    )
    .ok()
    .flatten()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().next().unwrap_or("").trim();
    (!line.is_empty()).then(|| line.to_string())
}

#[tauri::command]
pub async fn project_sync_environment(
    sync: State<'_, ProjectSyncState>,
) -> Result<ProjectSyncEnvironment, String> {
    sync.require()?;
    blocking(|| {
        let git = tool_version(&["--version"]);
        // git が無ければ git lfs も動かない。
        let git_lfs = git.as_ref().and_then(|_| tool_version(&["lfs", "version"]));
        Ok(ProjectSyncEnvironment { git, git_lfs })
    })
    .await
}

#[tauri::command]
pub async fn project_sync_token_state(
    sync: State<'_, ProjectSyncState>,
) -> Result<TokenState, String> {
    let service = sync.require()?;
    blocking(move || Ok(service.token_state())).await
}

/// サーバーのアドレスと、サーバーの `setup.sh pair` が表示した 1 回だけの合言葉で登録する。
/// この PC 専用のトークンを OS の資格情報ストアに入れる。合言葉は保存せず、使い終わったら捨てる。
#[tauri::command]
pub async fn project_sync_pair(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    server_url: String,
    username: Option<String>,
    passphrase: String,
    allow_plain_http: Option<bool>,
) -> Result<PairOutcome, String> {
    if view.label() != "main" {
        return Err(NOT_MAIN.into());
    }
    let service = sync.require()?;
    blocking(move || {
        service
            .pair(
                &server_url,
                username.as_deref(),
                &passphrase,
                allow_plain_http.unwrap_or(false),
            )
            .map_err(|err| err.to_string())
    })
    .await
}

/// 貼り付けた接続の文字列（`vccsync1:…`）で登録する。文字列は使い終わったら捨てる。
#[tauri::command]
pub async fn project_sync_connect(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    connection: String,
    allow_plain_http: Option<bool>,
) -> Result<TokenState, String> {
    if view.label() != "main" {
        return Err(NOT_MAIN.into());
    }
    let service = sync.require()?;
    blocking(move || {
        service
            .connect_with(&connection, allow_plain_http.unwrap_or(false))
            .map_err(|err| err.to_string())
    })
    .await
}

#[tauri::command]
pub async fn project_sync_token_forget(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
) -> Result<TokenState, String> {
    if view.label() != "main" {
        return Err(NOT_MAIN.into());
    }
    let service = sync.require()?;
    blocking(move || service.token_forget().map_err(|err| err.to_string())).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// 利用者のエンジン設定にも VCC のフォルダにも触れない `AppService`。作るだけで呼ばない。
    fn isolated_service(dir: &std::path::Path) -> AppService {
        AppService::new(
            registry_options(Some(&dir.join("config.toml")), Some(&dir.join("vcc"))),
            dir.join("app.exe"),
        )
    }

    #[test]
    fn disabled_state_holds_no_service_and_commands_refuse() {
        let state = ProjectSyncState::default();
        assert!(state.current().is_none());
        let err = state.require().err().unwrap();
        assert_eq!(err, DISABLED);
        assert!(err.contains("オフ"));
    }

    #[test]
    fn turning_on_builds_once_and_turning_off_drops_it() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        let built = AtomicUsize::new(0);
        let make = || {
            built.fetch_add(1, Ordering::SeqCst);
            isolated_service(dir.path())
        };
        state.turn_on(make);
        state.turn_on(|| {
            built.fetch_add(1, Ordering::SeqCst);
            isolated_service(dir.path())
        });
        assert_eq!(
            built.load(Ordering::SeqCst),
            1,
            "a second switch-on reuses it"
        );
        let service = state.require().unwrap();
        assert!(!service.is_running(), "the sync hub is not started");
        drop(service);

        state.turn_off();
        assert!(state.current().is_none());
        assert_eq!(state.require().err().unwrap(), DISABLED);
        // A second switch-off is harmless.
        state.turn_off();
        // Nothing was written next to the isolated config.
        assert!(!dir.path().join("config.toml").exists());
    }

    #[test]
    fn a_running_call_keeps_its_service_after_switch_off() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        state.turn_on(|| isolated_service(dir.path()));
        let in_flight = state.require().unwrap();
        state.turn_off();
        assert!(state.current().is_none());
        assert_eq!(
            Arc::strong_count(&in_flight),
            1,
            "only the running call holds it"
        );
    }

    #[test]
    fn the_setting_defaults_off_and_is_saved_without_a_schema_change() {
        let connection = db::open_memory().unwrap();
        assert!(!enabled(&connection).unwrap());
        save_enabled(&connection, true).unwrap();
        assert!(enabled(&connection).unwrap());
        assert_eq!(
            db::setting(&connection, ENABLED_KEY).unwrap().as_deref(),
            Some("1")
        );
        save_enabled(&connection, false).unwrap();
        assert!(!enabled(&connection).unwrap());
    }

    #[test]
    fn the_setting_stays_on_this_device() {
        let connection = db::open_memory().unwrap();
        save_enabled(&connection, true).unwrap();
        let settings = db::settings(&connection).unwrap();
        assert!(
            crate::sync_meta::config_entries(&settings)
                .iter()
                .all(|(key, _, _)| *key != ENABLED_KEY),
            "not carried by the data migration export"
        );
    }

    #[test]
    fn apply_off_never_builds_the_service() {
        let state = ProjectSyncState::default();
        apply(&state, false, || panic!("built while off"));
        assert!(state.current().is_none());
    }

    #[test]
    fn apply_follows_the_switch() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        apply(&state, true, || isolated_service(dir.path()));
        assert!(state.current().is_some());
        apply(&state, false, || panic!("not built when switching off"));
        assert!(state.current().is_none());
    }

    #[test]
    fn switches_saved_at_the_same_time_leave_the_service_matching_the_setting() {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(ProjectSyncState::default());
        // Stands in for the `project_sync_enabled` row.
        let saved = Arc::new(Mutex::new(false));
        let (entered, wait_entered) = std::sync::mpsc::channel();
        let on = {
            let (state, saved) = (state.clone(), saved.clone());
            let config = dir.path().to_path_buf();
            std::thread::spawn(move || {
                state.transition(
                    || {
                        *saved.lock().unwrap() = true;
                        entered.send(()).unwrap();
                        // A switch-off arriving now must wait until this one has built the service.
                        std::thread::sleep(Duration::from_millis(200));
                        Ok(true)
                    },
                    || isolated_service(&config),
                )
            })
        };
        wait_entered.recv().unwrap();
        let off = state.transition(
            || {
                *saved.lock().unwrap() = false;
                Ok(false)
            },
            || panic!("not built when switching off"),
        );
        assert_eq!(off, Ok(false));
        assert_eq!(on.join().unwrap(), Ok(true));
        assert!(
            !*saved.lock().unwrap(),
            "the later switch-off is saved last"
        );
        assert!(state.current().is_none(), "and the service follows it");
    }

    #[test]
    fn a_failed_save_changes_nothing() {
        let state = ProjectSyncState::default();
        let result = state.transition(
            || Err("データベースをロックできません".to_string()),
            || panic!("not built when the setting was not saved"),
        );
        assert!(result.is_err());
        assert!(state.current().is_none());
    }

    #[test]
    fn the_shared_path_is_not_changed_after_threads_start() {
        let source = include_str!("project_sync.rs").replace("\r\n", "\n");
        let code = source[..source.find("#[cfg(test)]").unwrap()]
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        for needle in [
            concat!("add_standard_", "tool_dirs"),
            concat!("set_", "var("),
        ] {
            assert!(!code.contains(needle), "{needle} is not called");
        }
    }

    #[test]
    fn this_stage_does_not_start_background_sync() {
        let source = include_str!("project_sync.rs").replace("\r\n", "\n");
        let code = source[..source.find("#[cfg(test)]").unwrap()]
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        for needle in [concat!(".st", "art("), concat!("spawn_off_", "retry_loop")] {
            assert!(
                !code.contains(needle),
                "{needle} is not called in this stage"
            );
        }
        // Calls into the engine run off the async executor.
        for name in [
            "pub async fn project_sync_token_state(",
            "pub async fn project_sync_pair(",
            "pub async fn project_sync_connect(",
            "pub async fn project_sync_token_forget(",
            "pub async fn project_sync_environment(",
        ] {
            let at = code.find(name).unwrap();
            let body = &code[at..];
            let body = &body[..body.find("\n}\n").unwrap()];
            assert!(body.contains("blocking("), "{name} uses spawn_blocking");
            assert!(body.contains("sync.require()?"), "{name} refuses while off");
        }
    }
}
