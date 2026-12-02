//! 「プロジェクト同期」（docs/project-sync.md）。既定オフの、ほかと切り離した区画。
//!
//! 同期エンジンは別プロジェクトの `vcc-git-sync`（同じ MPL-2.0）で、画面向けの入口
//! `vcc_git_sync::service::AppService` をここだけで持つ。オフの間は `AppService` を作らず、
//! スレッドも監視もネットワークも動かさない。オンにすると作って同期を始め（`AppService::start()`）、
//! オフにすると止めて（`stop()`）捨てる。
//!
//! サーバーとの登録（合言葉・接続の文字列）はこのファイル、プロジェクトの一覧・同期・受け取りは
//! `project_sync/projects.rs`、競合の解決・復帰・履歴から戻す操作は `project_sync/resolve.rs`、
//! OS の通知は `project_sync/notify.rs`、閉じたとき・終了・トレイのヒントは `project_sync/background.rs`。
//! 同期はアプリのプロセスが動いている間だけ行う（バックグラウンド動作がオンなら、窓を閉じても続く）。
//! エンジンの `spawn_off_retry_loop` は止める手段が無く、オン・オフのたびにスレッドが残るので使わない。
//! 代わりに、同じ公開の `AppService::retry_off_releases` を、オフで止まる自前の小さなループで呼ぶ。
//!
//! エンジンの設定ファイルは、エンジンが決める場所（`registry_options(None, None)`）のまま使う。
//! 既存のデータ移行（`sync_export.rs` / `sync_meta.rs` / `remote_sync.rs`）とは別物で、混ぜない。
//! 合言葉・トークン・接続の文字列は、ログにもエラーの文にも出さない。

pub(crate) mod background;
pub(crate) mod notify;
pub(crate) mod projects;
pub(crate) mod resolve;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard, Once, Weak};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use vcc_git_sync::autosync::SyncNotice;
use vcc_git_sync::registry::registry_options;
use vcc_git_sync::service::{AppService, PairOutcome, TokenState};

use crate::AppState;
use crate::db;

/// 同期の知らせ（競合・ロック・オフライン・エラー）が届いたときにメイン画面へ送るイベント。
/// 中身はエンジンの `SyncNotice` のまま。画面は一覧を読み直す。OS の通知は `notify.rs` が選んで出す。
pub(crate) const NOTICE_EVENT: &str = "project-sync-notice";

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
    /// いまの `AppService` の、オフにしたプロジェクトのロック解放をやり直すループ。送り手を捨てると止まる。
    /// ロックの順は `service` → `retry` → `start_error` → `tray` → `notify`。
    retry: Mutex<Option<mpsc::Sender<()>>>,
    /// 同期を始められなかったときのエンジンの文。画面にそのまま出す。
    start_error: Mutex<Option<String>>,
    /// トレイのヒントを更新するループ（Windows・macOS）。送り手を捨てると元のヒントに戻して止まる。
    tray: Mutex<Option<mpsc::Sender<()>>>,
    /// OS の通知を出した知らせと、押したときの行き先（`notify.rs`）。オフにすると空に戻す。
    notify: Mutex<notify::Ledger>,
    /// 初めて閉じたときの案内を出したか（`background.rs`）。オンにしたときに設定から読む。
    close_told: AtomicBool,
}

fn unpoisoned<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl ProjectSyncState {
    fn slot(&self) -> MutexGuard<'_, Option<Arc<AppService>>> {
        unpoisoned(&self.service)
    }

    /// いまの `AppService`。ロックはすぐ離す（エンジンの処理中に持ち続けない）。
    fn current(&self) -> Option<Arc<AppService>> {
        self.slot().clone()
    }

    fn require(&self) -> Result<Arc<AppService>, String> {
        self.current().ok_or_else(|| DISABLED.to_string())
    }

    /// 同期を始められなかった理由（始められたか、オフなら None）。
    fn start_error(&self) -> Option<String> {
        unpoisoned(&self.start_error).clone()
    }

    /// まだ無いときだけ `make` で作り、作ったものを返す（呼んだ側が同期を始める）。
    /// `AppService::new` は I/O もスレッドも伴わない。
    fn turn_on(&self, make: impl FnOnce() -> AppService) -> Option<Arc<AppService>> {
        let mut slot = self.slot();
        if slot.is_some() {
            return None;
        }
        let service = Arc::new(make());
        *slot = Some(service.clone());
        Some(service)
    }

    /// 同期を始めたあと、まだその `AppService` がオンのままなら、結果とやり直しのループを記録する。
    /// その間にオフにされていたら（別の `AppService` か None）、始めたハブを止める。
    fn started(&self, service: &Arc<AppService>, result: Result<(), String>) -> bool {
        let slot = self.slot();
        let current = slot.as_ref().is_some_and(|now| Arc::ptr_eq(now, service));
        if current {
            *unpoisoned(&self.start_error) = result.err();
            let mut retry = unpoisoned(&self.retry);
            if retry.is_none() {
                *retry = Some(spawn_retry_loop(Arc::downgrade(service)).0);
            }
            return true;
        }
        drop(slot);
        service.stop();
        false
    }

    /// 止めて捨てる。処理中のコマンドが持つ `Arc` は、その処理が終わると消える。
    /// `stop()` は動いている同期の 1 周が終わるのを待つことがあるので、ロックの外で呼ぶ。
    fn turn_off(&self) {
        let taken = {
            let mut slot = self.slot();
            // 送り手を捨てると、やり直しのループは待っている途中でも抜ける。
            unpoisoned(&self.retry).take();
            unpoisoned(&self.start_error).take();
            // トレイのヒントのループも同じく（元のヒントに戻して抜ける）。
            unpoisoned(&self.tray).take();
            *unpoisoned(&self.notify) = notify::Ledger::default();
            slot.take()
        };
        if let Some(service) = taken {
            service.stop();
        }
    }

    /// 終了するとき（`background::shutdown`）。オフにするのと同じく止めて捨てるが、`stop()` は別の
    /// スレッドで呼び、`limit` を過ぎたら待たずに戻る。止められたら true。
    fn shut_down_within(&self, limit: Duration) -> bool {
        if self.current().is_none() {
            return true;
        }
        let (done, finished) = mpsc::channel::<()>();
        // `turn_off` は `&self` を借りるので、スレッドへは `AppService` だけを渡す。
        let taken = {
            let mut slot = self.slot();
            unpoisoned(&self.retry).take();
            unpoisoned(&self.tray).take();
            slot.take()
        };
        let Some(service) = taken else {
            return true;
        };
        let spawned = std::thread::Builder::new()
            .name("project-sync-exit".into())
            .spawn(move || {
                service.stop();
                let _ = done.send(());
            });
        spawned.is_ok() && finished.recv_timeout(limit).is_ok()
    }
}

/// オフにしたプロジェクトのロックの解放がサーバーに届かなかったとき、エンジンの再試行の間隔ごとに
/// やり直す（エンジンの `spawn_off_retry_loop` と同じ呼び出し）。`AppService` は弱い参照で持ち、
/// 送り手が捨てられるか `AppService` が無くなったら抜ける。解放待ちの無いプロジェクトには何もしない。
fn spawn_retry_loop(
    service: Weak<AppService>,
) -> (mpsc::Sender<()>, Option<std::thread::JoinHandle<()>>) {
    let (stop, stopped) = mpsc::channel::<()>();
    let join = std::thread::Builder::new()
        .name("project-sync-off-retry".into())
        .spawn(move || {
            loop {
                let Some(wait) = service.upgrade().map(|service| service.settings().retry()) else {
                    return;
                };
                match stopped.recv_timeout(wait) {
                    Err(RecvTimeoutError::Timeout) => {}
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => return,
                }
                let Some(service) = service.upgrade() else {
                    return;
                };
                let _ = service.retry_off_releases();
            }
        })
        .ok();
    (stop, join)
}

/// 同期を始める（ディスクと Git を読むので UI スレッドの外で呼ぶ）。始められなかった理由は、
/// 握りつぶさずに画面へ出す。
fn start_engine(state: &ProjectSyncState, service: &Arc<AppService>) {
    let result = service.start().map_err(|err| err.to_string());
    state.started(service, result);
}

fn new_service(app: &AppHandle) -> AppService {
    let hook_app = app.clone();
    AppService::new(
        registry_options(None, None),
        std::env::current_exe().unwrap_or_default(),
    )
    .with_notice_hook(Arc::new(move |notice: SyncNotice| {
        // 窓が無い（常駐中・ログイン時の起動）ときは届く先が無いだけで、害は無い。
        let _ = hook_app.emit_to("main", NOTICE_EVENT, &notice);
        notify::queue(&hook_app, &notice);
    }))
}

/// プロセスの始め（スレッドを作る前）に呼ぶ。エンジンが起動する子プロセスだけに効く
/// フラグ（Windows でコンソール窓を出さない）を立てる。このアプリ自身の子プロセスは変わらない。
pub fn process_start() {
    vcc_git_sync::process::hide_child_consoles();
}

static TOOL_DIRS: Once = Once::new();

/// macOS だけ、Homebrew と cargo の既存のフォルダを `PATH` の末尾に足す（ほかの OS では何もしない）。
/// `PATH` はプロセス全体のもので、このアプリも `agent_setup::find_on_path` で `PATH` から
/// `claude` を探すので、オフのままの人の動きを変えないよう、オンにしたときに 1 回だけ行う。
fn prepare_tool_dirs() {
    TOOL_DIRS.call_once(|| {
        let _ = vcc_git_sync::process::add_standard_tool_dirs();
    });
}

pub(crate) fn enabled(connection: &Connection) -> Result<bool, String> {
    Ok(db::setting(connection, ENABLED_KEY)?.as_deref() == Some("1"))
}

pub(crate) fn save_enabled(connection: &Connection, on: bool) -> Result<(), String> {
    db::set_setting(connection, ENABLED_KEY, if on { "1" } else { "0" })
}

/// 保存された設定に合わせて作って同期を始めるか、止めて捨てる。オフのときは `make` を呼ばない。
fn apply(state: &ProjectSyncState, on: bool, make: impl FnOnce() -> AppService) {
    if on {
        if let Some(service) = state.turn_on(make) {
            start_engine(state, &service);
        }
    } else {
        state.turn_off();
    }
}

/// アプリの中での切り替え。オンのときだけ、先に `PATH` を整える。ディスク・Git を読み、
/// オフでは動いている同期の 1 周を待つことがあるので、UI スレッドの外で呼ぶ。
fn switch(app: &AppHandle, on: bool) {
    let state = app.state::<ProjectSyncState>();
    if on {
        prepare_tool_dirs();
        // 初めて閉じたときの案内を出したか（閉じるときに DB を読まないよう、ここで読んでおく）。
        let told = app
            .try_state::<AppState>()
            .and_then(|app_state| {
                let connection = app_state.db.lock().ok()?;
                background::close_told(&connection).ok()
            })
            .unwrap_or(false);
        state.close_told.store(told, Ordering::SeqCst);
    }
    apply(&state, on, || new_service(app));
    if on {
        // `turn_off` と同じ順（`service` → `tray`）でロックし、オフにされた後には作らない。
        let slot = state.slot();
        if let Some(service) = slot.as_ref() {
            let mut tray = unpoisoned(&state.tray);
            if tray.is_none() {
                *tray = background::spawn_tray_loop(app, Arc::downgrade(service));
            }
        }
    }
}

/// 起動時。設定がオンのときだけ `AppService` を作り、同期を裏で始める（起動を待たせない）。
pub(crate) fn setup(app: &tauri::App) {
    app.manage(ProjectSyncState::default());
    let on = app
        .try_state::<AppState>()
        .and_then(|state| {
            state
                .db
                .lock()
                .ok()
                .map(|connection| enabled(&connection).unwrap_or(false))
        })
        .unwrap_or(false);
    if on {
        let handle = app.handle().clone();
        tauri::async_runtime::spawn_blocking(move || switch(&handle, true));
    }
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

/// 設定画面の切り替え。再起動なしで `AppService` を作って同期を始めるか、止めて捨てる。
/// メイン画面からだけ受け付ける。始められなかった理由は「プロジェクト同期」の画面に出す。
#[tauri::command]
pub async fn project_sync_set_enabled(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<ProjectSyncStatus, String> {
    if view.label() != "main" {
        return Err(NOT_MAIN.into());
    }
    {
        let connection = database(&state)?;
        save_enabled(&connection, enabled)?;
    }
    blocking(move || {
        switch(&app, enabled);
        Ok(())
    })
    .await?;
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

    /// 利用者のエンジン設定にも VCC のフォルダにも触れない `AppService`。資格情報ストアとネットワークを
    /// 使う呼び出し（登録・サーバーの一覧）はしない。`start()` は空の一覧で動くだけ。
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

    /// Waits for a background thread to let go of its strong reference.
    fn wait_dropped(weak: &Weak<AppService>) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while weak.upgrade().is_some() {
            assert!(Instant::now() < deadline, "the service was not dropped");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn disabled_never_starts_the_hub_or_the_retry_loop() {
        let state = ProjectSyncState::default();
        apply(&state, false, || panic!("built while off"));
        assert!(state.current().is_none());
        assert!(unpoisoned(&state.retry).is_none());
        assert!(state.start_error().is_none());
    }

    #[test]
    fn enabling_starts_the_hub_and_disabling_stops_and_drops_it() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        apply(&state, true, || isolated_service(dir.path()));
        let service = state.require().unwrap();
        assert!(service.is_running(), "the sync hub runs while on");
        assert!(state.start_error().is_none(), "{:?}", state.start_error());
        assert!(unpoisoned(&state.retry).is_some(), "the retry loop runs");
        let weak = Arc::downgrade(&service);
        drop(service);
        // A second switch-on neither builds nor starts another one.
        apply(&state, true, || panic!("built twice"));

        apply(&state, false, || panic!("not built when switching off"));
        assert!(state.current().is_none());
        assert!(unpoisoned(&state.retry).is_none());
        assert_eq!(state.require().err().unwrap(), DISABLED);
        // The hub is stopped and the service (with its retry loop) is gone.
        wait_dropped(&weak);
    }

    #[test]
    fn exiting_stops_the_hub_within_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        assert!(
            state.shut_down_within(Duration::from_millis(10)),
            "off: nothing to stop"
        );
        apply(&state, true, || isolated_service(dir.path()));
        let weak = Arc::downgrade(&state.require().unwrap());
        assert!(state.shut_down_within(background::EXIT_WAIT));
        assert!(state.current().is_none());
        assert!(unpoisoned(&state.retry).is_none());
        wait_dropped(&weak);
    }

    #[test]
    fn switching_off_forgets_notified_notices_and_routes() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        apply(&state, true, || isolated_service(dir.path()));
        let token = unpoisoned(&state.notify).remember("#/project-sync".into());
        apply(&state, false, || panic!("not built when switching off"));
        assert!(!unpoisoned(&state.notify).open(token));
        assert!(unpoisoned(&state.tray).is_none());
    }

    /// `presence.rs` keeps its close and tray logic; this feature only adds two calls into
    /// `project_sync/background.rs`, and the tray keeps its menu.
    #[test]
    fn presence_is_only_extended_by_the_hooks() {
        let source = include_str!("presence.rs").replace("\r\n", "\n");
        let code = &source[..source.find("#[cfg(test)]").unwrap()];
        assert_eq!(
            code.matches("project_sync").count(),
            2,
            "only the two hooks"
        );
        assert!(code.contains(
            "            if crate::project_sync::background::hold_first_close(app) {\n                api.prevent_close();\n                return;\n            }\n"
        ));
        assert!(code.contains(
            "    if let tauri::RunEvent::Exit = event {\n        // 「プロジェクト同期」の同期を止める（オフなら何もしない。待つのは長くても数秒）。\n        crate::project_sync::background::shutdown(app);\n    }\n"
        ));
        // The hold sits only on the quitting side, not on the background side.
        let quit = &code[code.find("CloseDecision::Quit => {").unwrap()..];
        let keep = quit
            .find("CloseDecision::DestroyWindowKeepProcess => {")
            .unwrap();
        assert!(quit[..keep].contains("hold_first_close"));
        assert!(!quit[keep..].contains("hold_first_close"));
        // The tray menu is still 「開く」「終了」.
        assert!(code.contains(r#"MenuItem::with_id(app, "tray-open", "開く""#));
        assert!(code.contains(r#"MenuItem::with_id(app, "tray-quit", "終了""#));
        assert!(code.contains(".tooltip(TRAY_TOOLTIP)"));
        assert!(code.contains(r#"pub(crate) const TRAY_TOOLTIP: &str = "VRCLibMan";"#));
        // Linux's tray is untouched.
        let linux = include_str!("presence_linux.rs");
        assert!(!linux.contains("project_sync"));
    }

    #[test]
    fn a_start_that_finishes_after_switch_off_stops_its_hub() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        let service = state.turn_on(|| isolated_service(dir.path())).unwrap();
        state.turn_off();
        start_engine(&state, &service);
        assert!(!service.is_running(), "a late start does not keep running");
        assert!(
            unpoisoned(&state.retry).is_none(),
            "no loop for an old service"
        );
        assert!(state.start_error().is_none());
    }

    #[test]
    fn a_start_error_is_kept_for_the_tab_and_cleared_when_off() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        let service = state.turn_on(|| isolated_service(dir.path())).unwrap();
        assert!(state.started(&service, Err("設定ファイルを読めません".into())));
        assert_eq!(
            state.start_error().as_deref(),
            Some("設定ファイルを読めません")
        );
        state.turn_off();
        assert!(state.start_error().is_none());
    }

    #[test]
    fn the_retry_loop_ends_when_its_sender_is_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let service = Arc::new(isolated_service(dir.path()));
        let (stop, join) = spawn_retry_loop(Arc::downgrade(&service));
        drop(stop);
        let (done, finished) = mpsc::channel();
        std::thread::spawn(move || {
            if let Some(join) = join {
                let _ = join.join();
            }
            let _ = done.send(());
        });
        finished
            .recv_timeout(Duration::from_secs(10))
            .expect("the loop stops at once, not after the retry interval");
        // It only ever held a weak reference.
        assert_eq!(Arc::strong_count(&service), 1);
    }

    #[test]
    fn the_engines_unstoppable_retry_loop_is_not_used() {
        let source = include_str!("project_sync.rs").replace("\r\n", "\n");
        let code = source[..source.find("#[cfg(test)]").unwrap()]
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(!code.contains(concat!("spawn_off_", "retry_loop(")));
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
