use crate::db;
use crate::library_walk::{
    self, PageSnapshot, WalkMachine, WalkSection, WalkStop, final_counts_line, same_library_page,
    section_label, settled_stop, walk_block_reason,
};
use crate::model::ImportReport;
use crate::progress::ProgressGuard;
use crate::purchase_walk::{
    self, DetailApplied, DetailSnapshot, ListApplied, ListSnapshot, PlannedRead, PurchaseWalk,
    PurchaseWalkReport, purchase_block_reason, purchase_settled_stop, same_orders_page,
};
use serde::Serialize;
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tauri::webview::DownloadEvent;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

const LOG_NAME: &str = "booth-browser.log";

pub const WINDOW_LABEL: &str = "booth";
/// ログイン確認とセッション読み取りだけの隠した窓。ダウンロードでは見せない。
const PROBE_LABEL: &str = "booth-probe";
pub const LIBRARY_URL: &str = "https://accounts.booth.pm/library";
#[cfg(any(not(target_os = "macos"), test))]
const SESSION_DIR_NAME: &str = "booth-browser";
/// Fixed WKWebsiteDataStore id so the BOOTH window does not share cookies with the main window.
/// macOS 14 and later. Windows keeps using a separate WebView2 folder instead.
#[cfg(any(target_os = "macos", test))]
pub const BOOTH_DATA_STORE_ID: [u8; 16] = *b"vrclibman-booth!";

const EXTRACT_JS: &str = include_str!("../../extension/extract.js");
const PURCHASE_JS: &str = include_str!("../../extension/purchase-extract.js");
/// 購入完了のあと、その注文の詳細だけを読む隠した WebView。タブ一覧には入れない。
const ORDER_READER_LABEL: &str = "booth-order-reader";

#[cfg(any(not(target_os = "macos"), test))]
pub fn session_dir(local_data: &Path) -> PathBuf {
    local_data.join(SESSION_DIR_NAME)
}

#[cfg(any(not(target_os = "macos"), test))]
pub fn session_dir_is_safe(local_data: &Path, dir: &Path) -> bool {
    dir != local_data
        && dir.file_name().and_then(|name| name.to_str()) == Some(SESSION_DIR_NAME)
        && dir.starts_with(local_data)
}

pub fn library_page_for_import(href: &str) -> Result<(), String> {
    let url = Url::parse(href).map_err(|_| "ページのURLを読めません".to_string())?;
    if url.scheme() != "https" {
        return Err("https の BOOTH ライブラリだけインポートします".into());
    }
    // ライブラリは accounts.booth.pm だけにある。出品者のサブドメイン（`*.booth.pm`）は受け付けない。
    if !library_walk::is_library_host(&url) {
        return Err("BOOTH のライブラリを開いてからインポートしてください".into());
    }
    let path = url.path().to_ascii_lowercase();
    let query = url.query().unwrap_or("").to_ascii_lowercase();
    if is_age_gate(&path, &query) {
        return Err(
            "年齢確認は自動では通過しません。自分でページを開いてから、もう一度インポートしてください"
                .into(),
        );
    }
    if !is_library_path(&path) {
        return Err("今開いているライブラリのページだけインポートします".into());
    }
    Ok(())
}

/// パスの最初の区切りが `library` のときだけ（`/library`、`/library/gifts` など）。
/// `/items/library` や `/libraryx` のように途中や前方一致の文字列だけで受け付けない。
fn is_library_path(path: &str) -> bool {
    path == "/library" || path.starts_with("/library/")
}

/// 年齢確認のページか。`r18` / `r-18` は区切り文字に挟まれたときだけ見る（`hair18` などは対象外）。
fn is_age_gate(path: &str, query: &str) -> bool {
    library_walk::is_age_gate(path, query)
}

/// 内蔵ブラウザの「このページをインポート」で読めるページの種類。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImportPageKind {
    /// ライブラリ、ギフト、無料ダウンロード（`library_page_for_import`）。
    Library,
    /// BOOTH の商品ページ 1 件（`booth.pm/{lang}/items/{id}` か `{shop}.booth.pm/items/{id}`）。
    Item,
}

/// 商品ページとして読まない BOOTH のホスト。ログイン・購入・ショップ管理の画面。
const NOT_ITEM_HOSTS: [&str; 3] = ["accounts.booth.pm", "checkout.booth.pm", "manage.booth.pm"];

fn is_item_path(path: &str) -> bool {
    let path = path.strip_suffix('/').unwrap_or(path);
    let rest = path.strip_prefix('/').unwrap_or("");
    let mut parts: Vec<&str> = rest.split('/').collect();
    if parts.len() == 3 && ["ja", "en", "ko", "zh-cn", "zh-tw"].contains(&parts[0]) {
        parts.remove(0);
    }
    parts.len() == 2
        && parts[0] == "items"
        && (4..=12).contains(&parts[1].len())
        && parts[1].bytes().all(|byte| byte.is_ascii_digit())
}

/// 今開いているページをインポートできるか。ライブラリのページか、BOOTH の商品ページ 1 件だけ。
/// 年齢確認、http、ログイン・購入・管理の画面、BOOTH 以外は断る。
pub fn page_for_import(href: &str) -> Result<ImportPageKind, String> {
    if library_page_for_import(href).is_ok() {
        return Ok(ImportPageKind::Library);
    }
    let url = Url::parse(href).map_err(|_| "ページのURLを読めません".to_string())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err("https の BOOTH のページだけインポートします".into());
    }
    let path = url.path().to_ascii_lowercase();
    let query = url.query().unwrap_or("").to_ascii_lowercase();
    if is_age_gate(&path, &query) {
        return Err(
            "年齢確認は自動では通過しません。自分でページを開いてから、もう一度インポートしてください"
                .into(),
        );
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let booth = host == "booth.pm" || host.ends_with(".booth.pm");
    if !booth || NOT_ITEM_HOSTS.contains(&host.as_str()) || !is_item_path(&path) {
        return Err("BOOTH のライブラリか商品ページを開いてからインポートしてください".into());
    }
    Ok(ImportPageKind::Item)
}

pub fn page_script() -> String {
    let mut script = String::from("(function () {\n  try {\n");
    script.push_str(EXTRACT_JS);
    script.push_str(
        "\n    var href = String(location.href || \"\");\n    var products = globalThis.VrcLibManExtract.extractPage(document, href);\n    return { ok: true, href: href, products: products };\n  } catch (error) {\n    return { ok: false, error: String(error && error.message ? error.message : error) };\n  }\n})()",
    );
    script
}

/// ページの抽出が失敗を返したときの文言。ページが返した `error` は、ページ側が自由に決められる
/// 文字列なので、記録（`インポート失敗 …`）にも画面にも渡さない。
const PAGE_UNREADABLE: &str = "このページを読めませんでした";

pub fn parse_page_read(raw: &str) -> Result<(String, serde_json::Value), String> {
    let mut value: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| "ページの結果を読めません".to_string())?;
    if let serde_json::Value::String(inner) = value {
        value = serde_json::from_str(&inner).map_err(|_| "ページの結果を読めません".to_string())?;
    }
    let ok = value
        .get("ok")
        .and_then(|item| item.as_bool())
        .unwrap_or(false);
    if !ok {
        // ページが返した `error` の文字列は使わない。記録と画面には決まった文言だけを出す。
        return Err(PAGE_UNREADABLE.into());
    }
    let href = value
        .get("href")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string();
    let products = value
        .get("products")
        .cloned()
        .unwrap_or(serde_json::Value::Array(Vec::new()));
    Ok((href, products))
}

pub fn export_json(products: serde_json::Value) -> String {
    serde_json::json!({
        "format": "vrclibman.booth-export",
        "version": 1,
        "source": "browser",
        "products": products,
    })
    .to_string()
}

fn log_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("保存先を読めません: {err}"))?
        .join(LOG_NAME))
}

pub fn classification_done_line(
    processed: u32,
    booth_settled: u32,
    rule_filled: u32,
    cancelled: bool,
) -> String {
    let head = if cancelled {
        "分類中止"
    } else {
        "分類完了"
    };
    format!("{head} 処理{processed} カテゴリとタグ{booth_settled} タイトルと説明{rule_filled}")
}

/// One log line for a category whose id and name are both outside the rule table.
/// Category fields only: no product title, description, tags, or shop.
pub fn unknown_category_line(id: Option<i64>, name: &str, parent: &str) -> Option<String> {
    let name = category_log_field(name);
    let parent = category_log_field(parent);
    if id.is_none() && name.is_empty() {
        return None;
    }
    let id = id.map(|value| value.to_string()).unwrap_or_default();
    Some(format!(
        "未対応カテゴリ id={id} name={name} parent={parent}"
    ))
}

fn category_log_field(value: &str) -> String {
    let flat: String = value
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    flat.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect()
}

pub(crate) fn seed_unknown_category_lines(text: &str, seen: &mut HashSet<String>) {
    for line in text.lines() {
        if let Some(index) = line.find("未対応カテゴリ ") {
            seen.insert(line[index..].to_string());
        }
    }
}

pub(crate) fn claim_unique(seen: &mut HashSet<String>, line: &str) -> bool {
    seen.insert(line.to_string())
}

pub fn log_unknown_category_once(app: &AppHandle, id: Option<i64>, name: &str, parent: &str) {
    let Some(line) = unknown_category_line(id, name, parent) else {
        return;
    };
    if !claim_unknown_category_line(app, &line) {
        return;
    }
    browser_log(app, &line);
}

fn claim_unknown_category_line(app: &AppHandle, line: &str) -> bool {
    static SEEN: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    let mut guard = match SEEN.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if guard.is_none() {
        let mut seen = HashSet::new();
        if let Ok(path) = log_path(app)
            && let Ok(text) = std::fs::read_to_string(path)
        {
            seed_unknown_category_lines(&text, &mut seen);
        }
        *guard = Some(seen);
    }
    claim_unique(guard.as_mut().expect("seeded"), line)
}

pub(crate) fn browser_log(app: &AppHandle, message: &str) {
    let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    let line = format!("{stamp} {message}\n");
    eprintln!("VRCLibMan: {message}");
    let Ok(path) = log_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(meta) = std::fs::metadata(&path)
        && meta.len() > 200_000
        && let Ok(text) = std::fs::read_to_string(&path)
    {
        let lines: Vec<&str> = text.lines().collect();
        let start = lines.len().saturating_sub(200);
        let _ = std::fs::write(&path, format!("{}\n", lines[start..].join("\n")));
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = file.write_all(line.as_bytes());
    }
}

/// クエリや断片は記録しない。パスワードや戻り先のトークンを残さないため。
pub fn public_url(url: &Url) -> String {
    let host = url.host_str().unwrap_or("");
    format!("{}://{host}{}", url.scheme(), url.path())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserDiagnostic {
    pub path: String,
    pub text: String,
}

pub fn diagnostic(app: &AppHandle) -> Result<BrowserDiagnostic, String> {
    let path = log_path(app)?;
    let text = std::fs::read_to_string(&path).unwrap_or_else(|_| "まだ記録はありません".into());
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(40);
    Ok(BrowserDiagnostic {
        path: path.display().to_string(),
        text: if lines.is_empty() {
            "まだ記録はありません".into()
        } else {
            lines[start..].join("\n")
        },
    })
}

/// Every browser command checks this on the UI thread. The setting is kept in memory after the
/// first read (`db::cached_builtin_browser`), so a long import holding the database does not stall
/// tab changes, and the check reads one row rather than every setting.
pub(crate) fn browser_enabled(app: &AppHandle) -> Result<(), String> {
    let enabled = match db::cached_builtin_browser() {
        Some(enabled) => enabled,
        None => {
            let state = app.state::<crate::AppState>();
            let connection = state
                .db
                .lock()
                .map_err(|_| "データベースをロックできません".to_string())?;
            db::builtin_browser(&connection)?
        }
    };
    if !enabled {
        return Err("内蔵ブラウザは設定で有効にしてから使います".into());
    }
    Ok(())
}

#[cfg(any(not(target_os = "macos"), test))]
pub(crate) fn local_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map_err(|err| format!("保存先を読めません: {err}"))
}

/// Windows の WebView2 は再入できない。同期コマンドの中で
/// `WebviewWindowBuilder::build` すると、新しい窓だけが応答しなくなる
/// （メインの窓はメッセージを処理できるので生きたままに見える）。
/// IPC のコールバックが返ったあと、メインスレッドで作る。
/// https://github.com/tauri-apps/wry/issues/583
pub async fn dispatch_ui<T, F>(app: AppHandle, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let (sender, receiver) = std::sync::mpsc::channel();
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = sender.send(work(&handle));
        })
        .map_err(|err| format!("画面の処理を予約できません: {err}"))?;
        receiver
            .recv()
            .map_err(|_| "画面の処理を完了できませんでした。もう一度お試しください".to_string())?
    })
    .await
    .map_err(|err| format!("画面の処理を実行できません: {err}"))?
}

pub fn open_browser(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = crate::browser_surface::host_window(app) {
        let _ = window.show();
    }
    crate::browser_surface::open(app)
}

pub fn show_library(app: &AppHandle) -> Result<(), String> {
    crate::browser_surface::navigate(app, LIBRARY_URL)
}

pub fn browse_history(app: &AppHandle, forward: bool) -> Result<(), String> {
    crate::browser_surface::history(app, forward)
}

/// 「このページをインポート」の結果。`detail_ids` は、取り込んだ商品のうち公開情報（カテゴリとタグ）が
/// まだ無いもの。年齢制限の商品と除外中の商品は入らない。
pub struct PageImport {
    pub report: ImportReport,
    pub detail_ids: Vec<String>,
}

pub fn import_current_page(
    app: &AppHandle,
    caller: &str,
    tab_id: Option<String>,
) -> Result<PageImport, String> {
    // ページの結果を待つ間、UI スレッドを止めない。待ちはコマンド側の spawn_blocking に置く。
    let result = import_current_page_inner(app, caller, tab_id);
    match &result {
        Ok(PageImport { report, .. }) => browser_log(
            app,
            &format!(
                "インポート完了 追加 {} 更新 {} ダウンロード {}",
                report.inserted, report.updated, report.downloads
            ),
        ),
        Err(err) => browser_log(app, &format!("インポート失敗 {err}")),
    }
    result
}

fn import_current_page_inner(
    app: &AppHandle,
    caller: &str,
    tab_id: Option<String>,
) -> Result<PageImport, String> {
    browser_enabled(app)?;
    if library_walk_running() {
        return Err(walk_busy_message().into());
    }
    browser_log(app, "インポートを開始");
    let tab_id = crate::browser_surface::tab_for_caller(caller, tab_id, None)?;
    let window = app
        .get_webview(&tab_id)
        .ok_or_else(|| "選択中のタブが見つかりません".to_string())?;
    let current_url = crate::browser_url::current_url(&window)?;
    let kind = page_for_import(current_url.as_str())?;
    let (sender, receiver) = std::sync::mpsc::channel();
    window
        .eval_with_callback(page_script(), move |result| {
            let _ = sender.send(result);
        })
        .map_err(|err| format!("ページを読めません: {err}"))?;
    let raw = receiver.recv_timeout(Duration::from_secs(8)).map_err(|_| {
        "ページの読み取りがタイムアウトしました。もう一度お試しください".to_string()
    })?;
    let (href, products) = parse_page_read(&raw)?;
    if let Ok(url) = Url::parse(&href) {
        browser_log(app, &format!("インポート対象 {}", public_url(&url)));
    }
    if page_for_import(&href)? != kind {
        return Err("読み取り中にページが変わりました。もう一度インポートしてください".into());
    }
    if crate::browser_url::current_url(&window)?.as_str() != href {
        return Err("読み取り中にページが変わりました。もう一度インポートしてください".into());
    }
    let page_ids = page_product_ids(&products);
    let state = app.state::<crate::AppState>();
    let mut connection = state
        .db
        .lock()
        .map_err(|_| "データベースをロックできません".to_string())?;
    let report = db::import_export_json(&mut connection, &export_json(products))?;
    let _ = crate::integration::record_import(&connection, "browser", &report);
    // 公開情報が未取得の商品は、ロックを放したあとで 1 件ずつ確かめる（`fill_page_details_later`）。
    let detail_ids = db::products_needing_booth_detail(&connection)?
        .into_iter()
        .filter(|id| page_ids.contains(id))
        .collect();
    drop(connection);
    Ok(PageImport { report, detail_ids })
}

/// ページから読んだ商品の ID。数字だけのものに限る。
fn page_product_ids(products: &serde_json::Value) -> HashSet<String> {
    products
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|product| match product.get("boothId") {
            Some(serde_json::Value::String(id)) => Some(id.trim().to_string()),
            Some(serde_json::Value::Number(number)) => number.as_u64().map(|n| n.to_string()),
            _ => None,
        })
        .filter(|id| crate::library_files::valid_booth_id(id))
        .collect()
}

static PAGE_DETAIL_QUEUE: Mutex<Vec<String>> = Mutex::new(Vec::new());
static PAGE_DETAIL_RUNNING: AtomicBool = AtomicBool::new(false);
static PAGE_DETAIL_CLASSIFY: AtomicBool = AtomicBool::new(false);
/// 「このページをインポート」で取り込んだ商品の公開情報（カテゴリとタグ）を、裏で 1 件ずつ確かめる。
/// クッキーは送らず、年齢制限の商品は本文を残さない（`booth_detail`）。429 / 503 と通信の失敗では止め、
/// 読み残しは次の全取得で埋まる。全取得が始まったら、確認は全取得の側に任せる。
/// `classify` のときは、確認を終えたあとで未分類の分類を頼む。
pub(crate) fn fill_page_details_later(app: &AppHandle, ids: Vec<String>, classify: bool) {
    if classify {
        PAGE_DETAIL_CLASSIFY.store(true, Ordering::SeqCst);
    }
    if let Ok(mut queue) = PAGE_DETAIL_QUEUE.lock() {
        for id in ids {
            if !queue.contains(&id) {
                queue.push(id);
            }
        }
    }
    if PAGE_DETAIL_RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let completed_here = loop {
            drain_page_details(&app).await;
            PAGE_DETAIL_RUNNING.store(false, Ordering::SeqCst);
            let more = PAGE_DETAIL_QUEUE
                .lock()
                .map(|queue| !queue.is_empty())
                .unwrap_or(false);
            if !more {
                break true;
            }
            if PAGE_DETAIL_RUNNING.swap(true, Ordering::SeqCst) {
                break false;
            }
        };
        if completed_here && PAGE_DETAIL_CLASSIFY.swap(false, Ordering::SeqCst) {
            crate::auto_classify::request(&app);
        }
    });
}

fn clear_page_detail_queue() {
    if let Ok(mut queue) = PAGE_DETAIL_QUEUE.lock() {
        queue.clear();
    }
}

async fn drain_page_details(app: &AppHandle) {
    let pause = match with_db(app, |connection| {
        Ok(library_walk::detail_pause(Duration::from_millis(
            db::booth_page_interval_ms(connection)?,
        )))
    })
    .await
    {
        Ok(pause) => pause,
        Err(_) => {
            clear_page_detail_queue();
            return;
        }
    };
    loop {
        if library_walk_running() {
            clear_page_detail_queue();
            return;
        }
        let next = PAGE_DETAIL_QUEUE.lock().ok().and_then(|mut queue| {
            if queue.is_empty() {
                None
            } else {
                Some(queue.remove(0))
            }
        });
        let Some(booth_id) = next else {
            return;
        };
        let wanted = booth_id.clone();
        let needed = with_db(app, move |connection| {
            Ok(db::products_needing_booth_detail(connection)?.contains(&wanted))
        })
        .await
        .unwrap_or(false);
        if !needed {
            continue;
        }
        // 公開 JSON の間隔は `booth_detail::fetch_item_document` の共通の順番（PUBLIC_GATE）が守る。
        // 全取得の確認とも同じ順番を使うので、並べて送らない。
        if library_walk_running() {
            clear_page_detail_queue();
            return;
        }
        let interval_ms = pause.as_millis() as u64;
        let outcome = match crate::booth_detail::fetch_public_item(&booth_id).await {
            Ok(fetched) => {
                browser_log(
                    app,
                    &crate::booth_detail::detail_log_line(
                        &booth_id,
                        fetched.http_status,
                        &fetched.outcome,
                        interval_ms,
                    ),
                );
                fetched.outcome
            }
            Err(_) => {
                browser_log(app, "商品情報の確認を中断しました");
                clear_page_detail_queue();
                return;
            }
        };
        let stored_id = booth_id.clone();
        let stop = with_db(app, move |connection| {
            db::store_booth_detail(connection, &stored_id, &outcome)
        })
        .await;
        let _ = app.emit("library-changed", ());
        if !matches!(stop, Ok(false)) {
            browser_log(app, "商品情報の確認を中断しました");
            clear_page_detail_queue();
            return;
        }
    }
}

pub fn close_browser(app: &AppHandle) -> Result<(), String> {
    request_library_walk_cancel();
    crate::browser_surface::close(app)?;
    // With the feature off nothing asks for the account again, so the hidden check (kept alive
    // on macOS) is not left holding a BOOTH page.
    if browser_enabled(app).is_err()
        && let Some(probe) = app.get_webview_window(PROBE_LABEL)
    {
        let _ = probe.destroy();
    }
    Ok(())
}

/// WINDOW_LABEL が残っているあいだは、同じユーザーデータに二本目の WebView を作らない。
pub fn logout_may_build_webview(window_label_exists: bool) -> bool {
    !window_label_exists
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogoutOrder {
    /// 見えている窓を UI スレッドで壊してから、保存してあるプロファイルを消す。
    DestroyThenClear,
    /// 見えている窓が無いので、保存してあるプロファイルだけ消す。
    ClearOnly,
}

pub fn logout_order(window_label_exists: bool) -> LogoutOrder {
    if window_label_exists {
        LogoutOrder::DestroyThenClear
    } else {
        LogoutOrder::ClearOnly
    }
}

/// 見えている窓と、同じプロファイルの隠した窓を UI スレッドで捨てる。build は呼ばない。
fn destroy_session_windows(app: &AppHandle) -> bool {
    let mut closed = crate::browser_surface::host_window(app).is_some();
    request_library_walk_cancel();
    let _ = crate::browser_surface::close(app);
    if let Some(reader) = app.get_webview(ORDER_READER_LABEL) {
        let _ = reader.close();
        closed = true;
    }
    for label in [WINDOW_LABEL, PROBE_LABEL] {
        if let Some(window) = app.get_window(label) {
            let _ = window.destroy();
            closed = true;
        }
    }
    if closed {
        browser_log(app, "ログアウトのため窓を閉じます");
    }
    closed
}

struct SessionClearGuard;

impl Drop for SessionClearGuard {
    fn drop(&mut self) {
        SESSION_CLEARING.store(false, Ordering::SeqCst);
    }
}

/// 内蔵ブラウザ専用プロファイルの全サイトのセッションを消す。
/// 同じユーザーデータに WebView2 が残ったまま次の窓を作ると固まるので、
/// 先に確認を止めて UI スレッドで窓を壊してから、保存してあるプロファイルを消す。
/// 消去中は確認用 WebView を作り直さない。
pub async fn clear_session(app: &AppHandle) -> Result<(), String> {
    if SESSION_CLEARING.swap(true, Ordering::SeqCst) {
        return Err("ログアウト中です".into());
    }
    let _guard = SessionClearGuard;
    let _turn = ProbeTurn::acquire().await.map_err(|_| {
        "ログイン状態を消せません。しばらくしてからもう一度押してください".to_string()
    })?;
    browser_log(app, "セッションを消します");
    let (existed, closed) = dispatch_ui(app.clone(), |handle| {
        let existed = crate::browser_surface::host_window(handle).is_some();
        let closed = destroy_session_windows(handle);
        if existed && logout_may_build_webview(true) {
            return Err("表示中のブラウザがあるので、別の窓は作りません".into());
        }
        Ok((existed, closed))
    })
    .await?;
    if closed {
        let _ = tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(Duration::from_millis(300));
        })
        .await;
    }
    #[cfg(target_os = "linux")]
    crate::browser_linux::clear_profile_cache(app).await?;
    match logout_order(existed) {
        LogoutOrder::DestroyThenClear | LogoutOrder::ClearOnly => clear_stored_profile(app).await,
    }?;
    forget_visited_sites(app);
    Ok(())
}

/// The log names every site that was opened, so deleting the browsing data drops those lines too.
/// Only the unknown category notes stay: they hold category names, and are read back at startup
/// so each is written once.
fn forget_visited_sites(app: &AppHandle) {
    if let Ok(path) = log_path(app)
        && let Ok(text) = std::fs::read_to_string(&path)
    {
        let _ = std::fs::write(&path, log_without_visited_sites(&text));
    }
    browser_log(app, "閲覧データと、開いたサイトの記録を消しました");
}

fn log_without_visited_sites(text: &str) -> String {
    text.lines()
        .filter(|line| line.contains(" 未対応カテゴリ "))
        .map(|line| format!("{line}\n"))
        .collect()
}

/// Whether the built-in browser's profile is on this device. Its data can be deleted while the
/// feature is off, because turning the feature off keeps the login.
pub async fn session_stored(app: &AppHandle) -> bool {
    #[cfg(target_os = "macos")]
    {
        app.fetch_data_store_identifiers()
            .await
            .map(|ids| ids.iter().any(|id| id == &BOOTH_DATA_STORE_ID))
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "macos"))]
    {
        local_data_dir(app)
            .map(|root| session_dir(&root).exists())
            .unwrap_or(false)
    }
}

/// Creates the profile folder for the owner only. On Linux the cookies in it are plain text, and
/// a new folder would otherwise be readable by other users of the computer.
#[cfg(not(target_os = "macos"))]
pub(crate) fn create_session_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

async fn clear_stored_profile(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        clear_macos_data_store(app).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        clear_folder_session(app).await
    }
}

#[cfg(not(target_os = "macos"))]
async fn clear_folder_session(app: &AppHandle) -> Result<(), String> {
    let root = local_data_dir(app)?;
    let dir = session_dir(&root);
    if !session_dir_is_safe(&root, &dir) {
        return Err("セッションの場所が不正です".into());
    }
    for _ in 0..10 {
        if !dir.exists() {
            browser_log(app, "セッションを消しました");
            return Ok(());
        }
        if std::fs::remove_dir_all(&dir).is_ok() {
            browser_log(app, "セッションを消しました");
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    let message =
        "セッションのフォルダを消せませんでした。ブラウザを閉じてからもう一度押してください";
    browser_log(app, message);
    Err(message.into())
}

#[cfg(target_os = "macos")]
async fn clear_macos_data_store(app: &AppHandle) -> Result<(), String> {
    let ids = app
        .fetch_data_store_identifiers()
        .await
        .map_err(|err| format!("ログイン状態を確認できません: {err}"))?;
    if !ids.iter().any(|id| id == &BOOTH_DATA_STORE_ID) {
        return Ok(());
    }
    clear_macos_website_data(app).await?;
    for _ in 0..8 {
        match app.remove_data_store(BOOTH_DATA_STORE_ID).await {
            Ok(()) => return Ok(()),
            Err(err) => {
                if err.to_string().contains("currently opened") {
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
                return Err(format!("ログイン状態を消せません: {err}"));
            }
        }
    }
    Err("ログイン状態を消せませんでした。ブラウザを閉じてからもう一度押してください".into())
}

#[cfg(target_os = "macos")]
async fn clear_macos_website_data(app: &AppHandle) -> Result<(), String> {
    use objc2_foundation::{NSDate, NSUUID};
    use objc2_web_kit::WKWebsiteDataStore;

    let (sender, receiver) = std::sync::mpsc::channel();
    dispatch_ui(app.clone(), move |_| {
        let mtm =
            objc2::MainThreadMarker::new().ok_or_else(|| "ログイン状態を消せません".to_string())?;
        let finished = block2::RcBlock::new(move || {
            let _ = sender.send(());
        });
        unsafe {
            let store = WKWebsiteDataStore::dataStoreForIdentifier(
                &NSUUID::from_bytes(BOOTH_DATA_STORE_ID),
                mtm,
            );
            store.removeDataOfTypes_modifiedSince_completionHandler(
                &WKWebsiteDataStore::allWebsiteDataTypes(mtm),
                &NSDate::dateWithTimeIntervalSince1970(0.0),
                &finished,
            );
        }
        Ok(())
    })
    .await?;
    tauri::async_runtime::spawn_blocking(move || {
        receiver
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| "ログイン状態の削除が完了しませんでした".to_string())
    })
    .await
    .map_err(|_| "ログイン状態を消せませんでした".to_string())?
}

static SESSION_CLEARING: AtomicBool = AtomicBool::new(false);
static PROBE_PROCESS_DEAD: AtomicBool = AtomicBool::new(false);
static PROBE_LOAD_GEN: AtomicU64 = AtomicU64::new(0);
static PROBE_EPOCH: AtomicU64 = AtomicU64::new(0);
static PROBE_FINISHED_EPOCH: AtomicU64 = AtomicU64::new(0);
static PROBE_BUSY: AtomicBool = AtomicBool::new(false);

struct ProbeLoadHub {
    listeners: Vec<std::sync::mpsc::SyncSender<()>>,
}

static PROBE_LOADS: Mutex<ProbeLoadHub> = Mutex::new(ProbeLoadHub {
    listeners: Vec::new(),
});

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BoothFileStatus {
    booth_id: String,
    variation: String,
    filename: String,
    phase: String,
    message: String,
    /// 完了時だけ、ライブラリへ移した先の絶対パス。それ以外は null。
    path: Option<String>,
    /// 受け取り中だけ、書いたバイト数。
    received: Option<u64>,
    /// 受け取り中で、サーバーが大きさを知らせたときだけ、全体のバイト数。
    total: Option<u64>,
}

/// 同時に受け取るファイルの数。超えた分は押した順に「順番待ち」で待つ。
pub(crate) const PARALLEL_DOWNLOADS: usize = 3;

/// 受け取り中または順番待ちのファイル（商品・バリエーション・ファイル名）。
static ACTIVE_DOWNLOADS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static DOWNLOAD_SLOTS: tokio::sync::Semaphore =
    tokio::sync::Semaphore::const_new(PARALLEL_DOWNLOADS);

fn active_downloads() -> std::sync::MutexGuard<'static, Vec<String>> {
    ACTIVE_DOWNLOADS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

/// 1件でも受け取り中か順番待ちなら真。全取得、タブの変更、アプリ更新の適用を止める。
pub(crate) fn download_job_armed() -> bool {
    !active_downloads().is_empty()
}

fn download_key(booth_id: &str, variation: &str, filename: &str) -> String {
    format!("{}\u{1f}{}\u{1f}{}", booth_id.trim(), variation, filename)
}

/// 受け取り中の印。Drop で外す。
struct DownloadClaim(String);

impl Drop for DownloadClaim {
    fn drop(&mut self) {
        active_downloads().retain(|key| *key != self.0);
    }
}

/// 同じファイルの二重の受け取りだけを断る。別のファイルは並行してよい。
fn claim_download(key: String) -> Result<DownloadClaim, String> {
    let mut active = active_downloads();
    if active.contains(&key) {
        return Err(db::BROWSER_SAME_FILE_MESSAGE.into());
    }
    active.push(key.clone());
    Ok(DownloadClaim(key))
}

/// 受け取りは Rust の HTTP で行う。その間と全取得の間は、ページが始めたダウンロードを保存しない。
pub(crate) fn handle_booth_download(event: DownloadEvent<'_>) -> bool {
    match event {
        DownloadEvent::Requested { .. } => !(download_job_armed() || library_walk_running()),
        _ => true,
    }
}

/// 押した順に枠の列へ並び、並んだまま準備（DB とステージングフォルダ）を進める。
/// 列に並ぶのは最初の poll、つまり押した直後なので、準備の終わる順で後の押下に追い越されない。
/// 枠が空いていなければ `on_wait` を一度だけ呼ぶ。準備が失敗したら列から外れて、その失敗を返す。
async fn prepare_in_line<'a, T>(
    slots: &'a tokio::sync::Semaphore,
    prepare: impl Future<Output = Result<T, String>>,
    on_wait: impl FnOnce(),
) -> Result<(T, tokio::sync::SemaphorePermit<'a>), String> {
    let mut slot = std::pin::pin!(slots.acquire());
    let mut prepare = std::pin::pin!(prepare);
    let mut permit = None;
    let mut on_wait = Some(on_wait);
    let prepared = std::future::poll_fn(|cx| {
        if permit.is_none() {
            match slot.as_mut().poll(cx) {
                std::task::Poll::Ready(acquired) => permit = Some(acquired),
                std::task::Poll::Pending => {
                    if let Some(wait) = on_wait.take() {
                        wait();
                    }
                }
            }
        }
        prepare.as_mut().poll(cx)
    })
    .await?;
    let acquired = match permit {
        Some(acquired) => acquired,
        None => slot.await,
    };
    let permit = acquired.map_err(|_| db::BROWSER_DOWNLOAD_FAILED.to_string())?;
    Ok((prepared, permit))
}

pub fn downloadable_url(downloadable_id: &str) -> Result<Url, String> {
    if !crate::library_files::valid_booth_id(downloadable_id) {
        return Err(db::BROWSER_MISSING_ID_MESSAGE.into());
    }
    Url::parse(&format!("https://booth.pm/downloadables/{downloadable_id}"))
        .map_err(|_| "ダウンロードのURLを作れません".to_string())
}

pub fn receipt_log(booth_id: &str, downloadable_id: &str) -> Option<String> {
    if !crate::library_files::valid_booth_id(booth_id)
        || !crate::library_files::valid_booth_id(downloadable_id)
    {
        return None;
    }
    Some(format!(
        "ファイルのダウンロードを開始しました 商品 {booth_id} 番号 {downloadable_id}"
    ))
}

pub fn host_log(host: &str) -> String {
    let ok = !host.is_empty()
        && host.len() <= 253
        && host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'));
    if ok {
        format!("ダウンロード先ホスト {host}")
    } else {
        "ダウンロードを開始しました".to_string()
    }
}

const FILE_EVENT: &str = "booth-file-download";

/// 受け取り中の進捗を送る間隔。最後のバイトは間隔によらず送る。
const FILE_PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// 1件の受け取りの状態を `booth-file-download` で送る。
/// 画面はこのイベントでサイドバーのダウンロード一覧とファイルの行を更新する。
/// done / error を送らずに Drop されたら（途中の `?` や panic）、error を送る。
struct FileReport {
    app: AppHandle,
    booth_id: String,
    variation: String,
    filename: String,
    finished: AtomicBool,
}

impl FileReport {
    fn new(app: AppHandle, booth_id: &str, variation: &str, filename: &str) -> Self {
        Self {
            app,
            booth_id: booth_id.to_string(),
            variation: variation.to_string(),
            filename: filename.to_string(),
            finished: AtomicBool::new(false),
        }
    }

    fn running(&self, phase: &str, message: &str, bytes: Option<(u64, Option<u64>)>) {
        if self.finished.load(Ordering::SeqCst) {
            return;
        }
        let mut status = file_status(
            &self.booth_id,
            &self.variation,
            &self.filename,
            phase,
            message,
            None,
        );
        if let Some((received, total)) = bytes {
            status.received = Some(received);
            status.total = total;
        }
        let _ = self.app.emit(FILE_EVENT, status);
    }

    fn finish(&self, phase: &str, message: &str, path: Option<&std::path::Path>) {
        if self.finished.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.app.emit(
            FILE_EVENT,
            file_status(
                &self.booth_id,
                &self.variation,
                &self.filename,
                phase,
                message,
                path,
            ),
        );
    }
}

impl Drop for FileReport {
    fn drop(&mut self) {
        self.finish("error", crate::progress::INTERRUPTED_MESSAGE, None);
    }
}

fn file_status(
    booth_id: &str,
    variation: &str,
    filename: &str,
    phase: &str,
    message: &str,
    path: Option<&std::path::Path>,
) -> BoothFileStatus {
    BoothFileStatus {
        booth_id: booth_id.to_string(),
        variation: variation.to_string(),
        filename: filename.to_string(),
        phase: phase.to_string(),
        message: message.to_string(),
        path: path.map(|path| path.display().to_string()),
        received: None,
        total: None,
    }
}

struct ProbeTurn;

impl ProbeTurn {
    async fn acquire() -> Result<Self, ()> {
        let started = std::time::Instant::now();
        loop {
            if !PROBE_BUSY.swap(true, Ordering::SeqCst) {
                return Ok(Self);
            }
            if started.elapsed() > Duration::from_secs(20) {
                return Err(());
            }
            let _ = tauri::async_runtime::spawn_blocking(|| {
                std::thread::sleep(Duration::from_millis(40))
            })
            .await;
        }
    }
}

impl Drop for ProbeTurn {
    fn drop(&mut self) {
        PROBE_BUSY.store(false, Ordering::SeqCst);
    }
}

/// アカウント確認の開き方。macOS だけ表示タブと別に確認用を残す。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AccountProbePlan {
    /// 表示中のブラウザの BOOTH タブを読む。確認用は作らない。
    Visible,
    /// 確認用を新しく作る。
    Create,
    /// 残している確認用を、見ているページとは別に読み直す。
    Reuse,
    /// プロセス終了などで、同じデータストアの確認用を作り直す。
    Recreate,
    /// ログアウトの消去中。作らない。
    Blocked,
}

/// macOS では確認用を最大1つ保持する。他の OS は表示中に二本目を作らない。
fn account_probe_is_resident() -> bool {
    cfg!(target_os = "macos")
}

fn plan_account_probe(
    resident: bool,
    clearing: bool,
    host_open: bool,
    probe_present: bool,
    process_dead: bool,
) -> AccountProbePlan {
    if clearing {
        return AccountProbePlan::Blocked;
    }
    if !resident {
        return if host_open {
            AccountProbePlan::Visible
        } else if probe_present {
            AccountProbePlan::Recreate
        } else {
            AccountProbePlan::Create
        };
    }
    if process_dead && probe_present {
        AccountProbePlan::Recreate
    } else if probe_present {
        AccountProbePlan::Reuse
    } else {
        AccountProbePlan::Create
    }
}

fn account_probe_alongside_browser(resident: bool, host_open: bool) -> bool {
    resident || !host_open
}

fn drop_probe_before_visible_browser(resident: bool) -> bool {
    !resident
}

fn drop_probe_after_account_read(resident: bool) -> bool {
    !resident
}

fn probe_process_is_dead() -> bool {
    PROBE_PROCESS_DEAD.load(Ordering::SeqCst)
}

/// The global macOS termination hook replaces Tauri's default reload handler.
/// Only the probe waits for the next account check; every other view must reload.
pub fn recover_web_content_process(label: &str, reload: impl FnOnce()) {
    if label == PROBE_LABEL {
        PROBE_PROCESS_DEAD.store(true, Ordering::SeqCst);
    } else {
        reload();
    }
}

fn current_probe_load() -> u64 {
    PROBE_LOAD_GEN.load(Ordering::SeqCst)
}

#[derive(Clone, Copy)]
enum ProbeLoadWait {
    /// いまの確認用を読み直したあと。世代がこの値より新しい完了を待つ。
    NewerThan(u64),
    /// 新しく作った確認用。その世代の完了だけを待つ。
    Epoch(u64),
}

fn probe_load_arrived(wait: ProbeLoadWait) -> bool {
    match wait {
        ProbeLoadWait::NewerThan(after) => current_probe_load() > after,
        ProbeLoadWait::Epoch(epoch) => PROBE_FINISHED_EPOCH.load(Ordering::SeqCst) == epoch,
    }
}

fn publish_probe_load() {
    PROBE_LOAD_GEN.fetch_add(1, Ordering::SeqCst);
    let mut hub = PROBE_LOADS.lock().unwrap_or_else(|err| err.into_inner());
    hub.listeners.retain(|sender| sender.try_send(()).is_ok());
}

fn subscribe_probe_load() -> std::sync::mpsc::Receiver<()> {
    let (sender, receiver) = std::sync::mpsc::sync_channel(16);
    let mut hub = PROBE_LOADS.lock().unwrap_or_else(|err| err.into_inner());
    hub.listeners.push(sender);
    receiver
}

/// 表示用の窓を開く直前。macOS の確認用は残し、それ以外はデータフォルダのロックを避けるため捨てる。
pub fn release_probe_for_displayed_browser(app: &AppHandle) {
    if !drop_probe_before_visible_browser(account_probe_is_resident()) {
        return;
    }
    if let Some(probe) = app.get_webview_window(PROBE_LABEL) {
        let _ = probe.destroy();
    }
}

const PROBE_MARK_JS: &str = "(function(){var root=document.documentElement;if(!root){return false;}root.dataset.vrclibmanProbe='1';return true;})()";

fn probe_reload_script() -> String {
    format!(
        "location.replace({})",
        serde_json::to_string(LIBRARY_URL).unwrap_or_else(|_| "\"\"".to_string())
    )
}

fn probe_park_script() -> &'static str {
    "location.replace(\"about:blank\")"
}

fn probe_load_url_counts(url: &Url) -> bool {
    url.scheme() != "about"
}

/// 隠した窓。visible は false、タスクバーに出さない、フォーカスしない。タブ一覧には入れない。
/// macOS では既に生きている確認用を二本目として作り直さない。
/// 新しく作ったときは、その世代の読み込み完了だけを区別する番号を返す。
fn open_profile_probe(app: &AppHandle, url: Url) -> Result<Option<u64>, String> {
    if SESSION_CLEARING.load(Ordering::SeqCst) {
        return Err(ACCOUNT_UNCONFIRMED.into());
    }
    let host_open = crate::browser_surface::host_window(app).is_some();
    if !account_probe_alongside_browser(account_probe_is_resident(), host_open) {
        return Err("表示中のブラウザがあるので、別の窓は作りません".into());
    }
    if let Some(window) = app.get_webview_window(PROBE_LABEL) {
        let resident_live = account_probe_is_resident() && !probe_process_is_dead();
        if resident_live {
            return Ok(None);
        }
        let _ = window.destroy();
    }
    let epoch = PROBE_EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    let mut builder = WebviewWindowBuilder::new(app, PROBE_LABEL, WebviewUrl::External(url))
        .title("BOOTH")
        .inner_size(16.0, 16.0)
        .position(-20000.0, -20000.0)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .decorations(false)
        .always_on_bottom(true)
        // The hidden check only reads the account. It saves no file and opens no window.
        .on_download(|_, _| false)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_page_load(move |_window, payload| {
            if PROBE_EPOCH.load(Ordering::SeqCst) != epoch {
                return;
            }
            // 退避先の about:blank の完了は BOOTH 読み込み完了に数えない。
            // booth_cookie_header の Created で about:blank を開く経路は読み込み完了を待たないため影響がない。
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                && probe_load_url_counts(payload.url())
            {
                PROBE_FINISHED_EPOCH.store(epoch, Ordering::SeqCst);
                publish_probe_load();
            }
        });
    #[cfg(not(target_os = "macos"))]
    {
        let root = local_data_dir(app)?;
        let dir = session_dir(&root);
        if !session_dir_is_safe(&root, &dir) {
            return Err("セッションの場所が不正です".into());
        }
        create_session_dir(&dir).map_err(|_| "ログイン状態を確認できません".to_string())?;
        builder = builder.data_directory(dir);
    }
    #[cfg(target_os = "macos")]
    {
        // 隠した WebView は既定だと停止まで進むことがある。確認用だけ処理を絞り、完全には止めない。
        // https://developer.apple.com/documentation/webkit/wkpreferences/inactiveschedulingpolicy-swift.enum
        builder = builder
            .data_store_identifier(BOOTH_DATA_STORE_ID)
            .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Throttle);
    }
    let window = builder
        .build()
        .map_err(|_| "ログイン状態を確認できません".to_string())?;
    PROBE_PROCESS_DEAD.store(false, Ordering::SeqCst);
    #[cfg(target_os = "linux")]
    crate::browser_linux::remember_profile(window.as_ref())?;
    let _ = window.hide();
    Ok(Some(epoch))
}

async fn destroy_probe(app: &AppHandle) {
    let app = app.clone();
    let _ = dispatch_ui(app, |handle| {
        if let Some(window) = handle.get_webview_window(PROBE_LABEL) {
            let _ = window.destroy();
        }
        Ok(())
    })
    .await;
    // 同じデータフォルダをすぐ開き直すと、WebView2 がまだロックしていることがある。
    let _ = tauri::async_runtime::spawn_blocking(|| std::thread::sleep(Duration::from_millis(300)))
        .await;
}

#[derive(Clone, Copy)]
enum ProbeCookieWindow {
    Created,
    Existing,
    Visible,
}

/// 見えている窓があればそれを使い、無ければ隠した窓を作る。
/// macOS の確認用は読み取り後も残す。クッキーの読み取りは dispatch_ui の外、ワーカーで行う。
async fn booth_cookie_header(
    app: &AppHandle,
    url: Url,
) -> Result<String, crate::quiet::QuietError> {
    let _turn = ProbeTurn::acquire()
        .await
        .map_err(|_| crate::quiet::QuietError::Failed)?;
    if SESSION_CLEARING.load(Ordering::SeqCst) {
        return Err(crate::quiet::QuietError::Failed);
    }
    let kind = dispatch_ui(app.clone(), move |handle| {
        if SESSION_CLEARING.load(Ordering::SeqCst) {
            return Err(ACCOUNT_UNCONFIRMED.into());
        }
        if crate::browser_surface::host_window(handle).is_some() {
            return Ok(ProbeCookieWindow::Visible);
        }
        if account_probe_is_resident()
            && handle.get_webview(PROBE_LABEL).is_some()
            && !probe_process_is_dead()
        {
            return Ok(ProbeCookieWindow::Existing);
        }
        let blank =
            Url::parse("about:blank").map_err(|_| "ログイン状態を確認できません".to_string())?;
        let _ = open_profile_probe(handle, blank)?;
        Ok(ProbeCookieWindow::Created)
    })
    .await
    .map_err(|_| crate::quiet::QuietError::Failed)?;
    let app_for_cookies = app.clone();
    let url_for_cookies = url.clone();
    let header = tauri::async_runtime::spawn_blocking(move || {
        let window = match kind {
            ProbeCookieWindow::Created | ProbeCookieWindow::Existing => app_for_cookies
                .get_webview(PROBE_LABEL)
                .ok_or_else(|| "ログイン状態を確認できません".to_string())?,
            ProbeCookieWindow::Visible => crate::browser_surface::active_view(&app_for_cookies)?,
        };
        crate::quiet::session_header(&window, &url_for_cookies)
    })
    .await;
    if matches!(kind, ProbeCookieWindow::Created)
        && drop_probe_after_account_read(account_probe_is_resident())
    {
        destroy_probe(app).await;
    }
    header
        .map_err(|_| crate::quiet::QuietError::Failed)?
        .map_err(|_| crate::quiet::QuietError::Failed)
}

async fn receive_without_window<F: FnMut(u64, Option<u64>) + Send>(
    app: &AppHandle,
    download_url: Url,
    dir: PathBuf,
    row_filename: String,
    on_progress: F,
) -> Result<PathBuf, crate::quiet::QuietError> {
    let header = booth_cookie_header(app, download_url.clone()).await?;
    if header.is_empty() {
        return Err(crate::quiet::QuietError::Login);
    }
    let fetched =
        crate::quiet::fetch_staged_file(&header, &download_url, &dir, &row_filename, on_progress)
            .await?;
    drop(header);
    browser_log(app, &host_log(&fetched.host));
    Ok(fetched.path)
}

fn login_message(err: crate::quiet::QuietError) -> String {
    match err {
        crate::quiet::QuietError::Login => db::BROWSER_LOGIN_MESSAGE.to_string(),
        crate::quiet::QuietError::AgeGate => db::BROWSER_AGE_MESSAGE.to_string(),
        crate::quiet::QuietError::Gone => FILE_GONE_MESSAGE.to_string(),
        crate::quiet::QuietError::Failed => db::BROWSER_DOWNLOAD_FAILED.to_string(),
    }
}

/// 画面はこの文言で見分けて「このアセットを更新しますか？」を出す（`src/downloads.ts` の `FILE_GONE_MESSAGE`）。
pub(crate) const FILE_GONE_MESSAGE: &str =
    "BOOTH にこのファイルがありません。商品が更新されて、ファイルが差し替えられた可能性があります";

/// 受け取りでは、見えている窓を開いたり前面に出したりしない。
/// WebView2 は同じ data_directory の環境を二つ作るとロックするので、
/// ファイル自体は隠した窓のダウンロードではなく、セッションを別スレッドで読んで保存する。
/// ログインが必要なときだけ、既存のログイン窓を開く。
pub async fn download_one_file(
    app: AppHandle,
    booth_id: String,
    variation: String,
    filename: String,
) -> Result<String, String> {
    if library_walk_running() {
        return Err("ライブラリのインポート中です。終わってからダウンロードしてください".into());
    }
    // 別のファイルとは並行して受け取る。同じファイルの二重の押下だけを断る。
    let _claim = claim_download(download_key(&booth_id, &variation, &filename))?;
    let report = FileReport::new(app.clone(), &booth_id, &variation, &filename);
    let outcome: Result<PathBuf, String> = async {
        let app_for_plan = app.clone();
        let booth_for_plan = booth_id.clone();
        let variation_for_plan = variation.clone();
        let filename_for_plan = filename.clone();
        let prepare = async move {
            let (request, dir) = tauri::async_runtime::spawn_blocking(move || {
                let request = {
                    let state = app_for_plan.state::<crate::AppState>();
                    let connection = state
                        .db
                        .lock()
                        .map_err(|_| "データベースをロックできません".to_string())?;
                    db::plan_browser_download(
                        &connection,
                        &booth_for_plan,
                        &variation_for_plan,
                        &filename_for_plan,
                    )?
                };
                let downloads = crate::library_files::downloads_folder()?;
                let dir = crate::library_files::prepare_staging_dir(&downloads, &request.booth_id)?;
                Ok::<_, String>((request, dir))
            })
            .await
            .map_err(|err| format!("ダウンロードを準備できません: {err}"))??;
            let url = downloadable_url(&request.downloadable_id)?;
            Ok::<_, String>((request, dir, url))
        };
        let ((request, dir, url), slot) = prepare_in_line(&DOWNLOAD_SLOTS, prepare, || {
            report.running("queued", "順番待ち", None)
        })
        .await?;
        report.running("receiving", "ダウンロード中", Some((0, None)));
        if let Some(line) = receipt_log(&request.booth_id, &request.downloadable_id) {
            browser_log(&app, &line);
        }
        let mut last_sent: Option<std::time::Instant> = None;
        let received = receive_without_window(
            &app,
            url,
            dir,
            request.filename.clone(),
            |received, total| {
                let due = last_sent.is_none_or(|at| at.elapsed() >= FILE_PROGRESS_INTERVAL);
                if due || total == Some(received) {
                    last_sent = Some(std::time::Instant::now());
                    report.running("receiving", "ダウンロード中", Some((received, total)));
                }
            },
        )
        .await;
        // 受け取りが終わったら、ライブラリへ移す前に次のファイルへ枠を渡す。
        drop(slot);
        let source = match received {
            Ok(path) => path,
            Err(err) => {
                let message = login_message(err);
                if err == crate::quiet::QuietError::Login {
                    let _ = dispatch_ui(app.clone(), open_browser).await;
                    browser_log(&app, "ログインが必要です");
                } else if err == crate::quiet::QuietError::AgeGate {
                    browser_log(&app, "年齢確認は自動では通過しません");
                } else if err == crate::quiet::QuietError::Gone {
                    browser_log(&app, "BOOTH にファイルがありません");
                } else {
                    browser_log(&app, "ダウンロードに失敗しました");
                }
                return Err(message);
            }
        };
        report.running("moving", "ライブラリに移しています", None);
        let app_for_commit = app.clone();
        let committed = tauri::async_runtime::spawn_blocking(move || {
            let state = app_for_commit.state::<crate::AppState>();
            let mut connection = state
                .db
                .lock()
                .map_err(|_| "データベースをロックできません".to_string())?;
            db::commit_browser_download(&mut connection, &request, &source)
        })
        .await
        .map_err(|err| format!("ファイルを移動できません: {err}"))?;
        if let Err(err) = &committed {
            if err == db::BROWSER_LOGIN_MESSAGE {
                let _ = dispatch_ui(app.clone(), open_browser).await;
                browser_log(&app, "ログインが必要です");
            } else {
                browser_log(&app, "ダウンロードに失敗しました");
            }
        }
        committed
    }
    .await;
    match outcome {
        Ok(placed) => {
            report.finish("done", "ライブラリに移しました", Some(&placed));
            browser_log(&app, "ファイルをライブラリへ移しました");
            let _ = app.emit("library-changed", ());
            crate::unity_index_jobs::wake(&app);
            Ok(placed.display().to_string())
        }
        Err(err) => {
            report.finish("error", &err, None);
            Err(err)
        }
    }
}

const WALK_CANCELLED: &str = "ライブラリの取り込みを中止しました";
pub const WALK_LOGIN_NOTICE: &str = "ログインの期限が切れているか、ライブラリのページではありません。内蔵ブラウザでログインしてから、もう一度実行してください";

static WALK_CANCEL: AtomicBool = AtomicBool::new(false);
static WALK_RUNNING: AtomicBool = AtomicBool::new(false);
/// `WALK_RUNNING` を購入履歴の読み込みが持っている間だけ立てる。
static WALK_PURCHASES: AtomicBool = AtomicBool::new(false);
static ORDER_READER_BUSY: AtomicBool = AtomicBool::new(false);

pub fn library_walk_running() -> bool {
    WALK_RUNNING.load(Ordering::SeqCst)
}

pub fn purchase_walk_running() -> bool {
    WALK_RUNNING.load(Ordering::SeqCst) && WALK_PURCHASES.load(Ordering::SeqCst)
}

/// ライブラリ全取得と購入履歴の読み込みは同じタブを動かすので、同時には走らせない。
pub(crate) fn walk_busy_message() -> &'static str {
    if WALK_PURCHASES.load(Ordering::SeqCst) {
        "購入履歴の読み込み中です"
    } else {
        "ライブラリのインポート中です"
    }
}

pub fn request_library_walk_cancel() {
    WALK_CANCEL.store(true, Ordering::SeqCst);
}

/// 購入履歴の読み込みだけを止める。ライブラリ全取得の最中には何もしない。
pub fn request_purchase_walk_cancel() {
    if purchase_walk_running() {
        WALK_CANCEL.store(true, Ordering::SeqCst);
    }
}

fn walk_cancel_requested() -> bool {
    WALK_CANCEL.load(Ordering::SeqCst)
}

struct WalkRunningGuard;

impl Drop for WalkRunningGuard {
    fn drop(&mut self) {
        WALK_RUNNING.store(false, Ordering::SeqCst);
        clear_walk_tab();
    }
}

/// The page the library walk is reading. Later tab changes do not move the walk.
static WALK_TAB: Mutex<Option<String>> = Mutex::new(None);

pub(crate) fn walk_uses_tab(id: &str) -> bool {
    WALK_TAB
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .as_deref()
        == Some(id)
}

fn pinned_walk_tab(app: &AppHandle) -> Result<String, String> {
    let mut slot = WALK_TAB.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(id) = slot.clone()
        && app.get_webview(&id).is_some()
    {
        return Ok(id);
    }
    let view = crate::browser_surface::active_view(app)?;
    let id = view.label().to_string();
    *slot = Some(id.clone());
    Ok(id)
}

fn clear_walk_tab() {
    *WALK_TAB.lock().unwrap_or_else(|error| error.into_inner()) = None;
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryWalkReport {
    pub products: u32,
    pub files: u32,
    pub named_files: u32,
    pub unnamed_files: u32,
    pub pages: u32,
    pub cancelled: bool,
    pub notice: String,
    pub inserted: u32,
    pub updated: u32,
    pub unchanged: u32,
    /// 最後まで読めたので、続けて未分類の分類を始めた（`auto_classify`）。
    pub classifying: bool,
    /// 既知商品までで打ち切る新着確認モードで実行したか。
    pub incremental: bool,
    /// 既知かつファイル一覧が変わっていない商品に当たって途中で停止したか。
    pub stopped_early: bool,
    /// 新着確認のあとに続けてスキャンした手元ファイル件数。
    pub scanned_files: u32,
    /// 上のスキャンで新しく商品と結び付けた件数。
    pub linked_files: u32,
}

fn walk_page_script() -> String {
    let mut script = String::from("(function () {\n  try {\n");
    script.push_str(EXTRACT_JS);
    script.push_str(
        "\n    var href = String(location.href || \"\");\n    var products = globalThis.VrcLibManExtract.extractPage(document, href);\n    var info = globalThis.VrcLibManExtract.libraryLastPageInfo ? globalThis.VrcLibManExtract.libraryLastPageInfo(document, href) : { lastPage: globalThis.VrcLibManExtract.libraryLastPage(document, href), truncated: false };\n    return { ok: true, href: href, products: products, lastPage: info.lastPage, truncated: Boolean(info.truncated) };\n  } catch (error) {\n    return { ok: false, error: String(error && error.message ? error.message : error) };\n  }\n})()",
    );
    script
}

const PROBE_JS: &str = "(function () {\n  try {\n    return { ok: true, href: String(location.href || \"\"), ready: String(document.readyState || \"\"), stale: window.__vrclibmanWalkLeft === true };\n  } catch (error) {\n    return { ok: false, error: String(error && error.message ? error.message : error) };\n  }\n})()";

/// 移動を頼む前の文書に付ける印。印の残る文書は移動前のものなので、着いたページとして読まない。
const LEAVE_MARK_JS: &str = "(function () {\n  try {\n    window.__vrclibmanWalkLeft = true;\n    return { ok: true };\n  } catch (error) {\n    return { ok: false, error: String(error && error.message ? error.message : error) };\n  }\n})()";

fn unwrap_eval_json(raw: &str) -> Result<serde_json::Value, String> {
    let mut value: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| "ページの結果を読めません".to_string())?;
    if let serde_json::Value::String(inner) = value {
        value = serde_json::from_str(&inner).map_err(|_| "ページの結果を読めません".to_string())?;
    }
    Ok(value)
}

fn parse_walk_snapshot(raw: &str) -> Result<PageSnapshot, String> {
    let value = unwrap_eval_json(raw)?;
    let ok = value
        .get("ok")
        .and_then(|item| item.as_bool())
        .unwrap_or(false);
    if !ok {
        // ページが返した `error` の文字列は使わない。記録と画面には決まった文言だけを出す。
        return Err(PAGE_UNREADABLE.into());
    }
    let href = value
        .get("href")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string();
    let products = value
        .get("products")
        .and_then(|item| item.as_array())
        .cloned()
        .unwrap_or_default();
    let last_page = value
        .get("lastPage")
        .and_then(|item| item.as_u64())
        .unwrap_or(1)
        .min(u64::from(u32::MAX)) as u32;
    let truncated = value
        .get("truncated")
        .and_then(|item| item.as_bool())
        .unwrap_or(false);
    Ok(PageSnapshot {
        href,
        products,
        last_page,
        truncated,
    })
}

struct PageProbe {
    href: String,
    ready: String,
    /// 移動を頼む前の文書がまだ表示されている。
    stale: bool,
}

fn parse_probe(raw: &str) -> Result<PageProbe, String> {
    let value = unwrap_eval_json(raw)?;
    let href = value
        .get("href")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string();
    let ready = value
        .get("ready")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string();
    let stale = value
        .get("stale")
        .and_then(|item| item.as_bool())
        .unwrap_or(false);
    Ok(PageProbe { href, ready, stale })
}

/// 移動先の文書が読み終わっていて、目的のページか止めるべきページなら、その URL。
/// 移動前の文書は、URL が止めるべきページに見えても着いたことにしない。
fn arrived_href(
    probe: PageProbe,
    target: &url::Url,
    same: fn(&str, &url::Url) -> bool,
    stop: fn(&str) -> Option<WalkStop>,
) -> Option<String> {
    if probe.stale || probe.ready != "complete" {
        return None;
    }
    (same(&probe.href, target) || stop(&probe.href).is_some()).then_some(probe.href)
}

/// 移動を頼む直前に、今の文書へ印を付ける。読めないページなら印は付けずに進める。
async fn mark_walk_page_left(app: &AppHandle) {
    let Ok(label) = pinned_walk_tab(app) else {
        return;
    };
    let _ = eval_label_within(
        app,
        &label,
        LEAVE_MARK_JS.to_string(),
        Duration::from_secs(3),
    )
    .await;
}

fn emit_walk_progress(progress: &ProgressGuard, current: u32, total: u32, message: &str) {
    progress.update(current, total, message);
}

async fn pause_for(total: Duration) {
    let slice = Duration::from_millis(50);
    let mut waited = Duration::ZERO;
    while waited < total {
        if walk_cancel_requested() {
            return;
        }
        let step = slice.min(total - waited);
        let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(step)).await;
        waited += step;
    }
}

/// The page's own script reported `href`. A page on another site could report anything, so the
/// tab's real address is compared with the page that was asked for before the page is read.
/// When the address cannot be read (the native read has a short timeout) it is tried once more;
/// if it still cannot be read the page is not read: an unconfirmed page is never trusted.
async fn confirm_walk_page(
    app: &AppHandle,
    href: &str,
    target: &Url,
    same: fn(&str, &Url) -> bool,
) -> Result<(), String> {
    let label = pinned_walk_tab(app)?;
    confirm_native_page(app, label, href, target, same).await
}

const NATIVE_URL_UNREAD: &str =
    "BOOTH のページのアドレスを確認できませんでした。もう一度お試しください";
const NATIVE_URL_MISMATCH: &str = "BOOTH のページを確認できませんでした。もう一度お試しください";

/// The tab's (or the hidden reader's) real address, read on the UI thread. `None` when it could not
/// be read in time.
async fn native_url_of(app: &AppHandle, label: String) -> Result<Option<Url>, String> {
    dispatch_ui(app.clone(), move |handle| {
        let view = if label == WINDOW_LABEL {
            crate::browser_surface::active_view(handle)?
        } else {
            handle
                .get_webview(&label)
                .ok_or("ブラウザが開いていません")?
        };
        Ok(crate::browser_url::current_url(&view).ok())
    })
    .await
}

async fn confirm_native_page(
    app: &AppHandle,
    label: String,
    href: &str,
    target: &Url,
    same: fn(&str, &Url) -> bool,
) -> Result<(), String> {
    let mut native = native_url_of(app, label.clone()).await?;
    if native.is_none() {
        let _ =
            tauri::async_runtime::spawn_blocking(|| std::thread::sleep(Duration::from_millis(300)))
                .await;
        native = native_url_of(app, label).await?;
    }
    native_page_check(native.as_ref(), href, target, same)
}

/// The real address and the address the page reported must both be the page that was asked for
/// (same scheme, the exact host, path and page). A missing real address fails closed.
fn native_page_check(
    native: Option<&Url>,
    href: &str,
    target: &Url,
    same: fn(&str, &Url) -> bool,
) -> Result<(), String> {
    let Some(native) = native else {
        return Err(NATIVE_URL_UNREAD.into());
    };
    if native_page_matches(native, href, target, same) {
        Ok(())
    } else {
        Err(NATIVE_URL_MISMATCH.into())
    }
}

fn native_page_matches(
    native: &Url,
    href: &str,
    target: &Url,
    same: fn(&str, &Url) -> bool,
) -> bool {
    let Ok(reported) = Url::parse(href) else {
        return false;
    };
    native.scheme() == "https"
        && native.host_str() == target.host_str()
        && native.host_str() == reported.host_str()
        && same(native.as_str(), target)
        && same(href, target)
}

async fn eval_booth(app: &AppHandle, script: String) -> Result<String, String> {
    let label = pinned_walk_tab(app)?;
    eval_label(app, &label, script).await
}

async fn eval_label(app: &AppHandle, label: &str, script: String) -> Result<String, String> {
    eval_label_within(app, label, script, Duration::from_secs(15)).await
}

async fn eval_label_within(
    app: &AppHandle,
    label: &str,
    script: String,
    timeout: Duration,
) -> Result<String, String> {
    let label = label.to_string();
    let (sender, receiver) = std::sync::mpsc::channel();
    dispatch_ui(app.clone(), move |handle| {
        let window = if label == WINDOW_LABEL {
            crate::browser_surface::active_view(handle)?
        } else {
            handle
                .get_webview(&label)
                .ok_or("ブラウザが開いていません")?
        };
        window
            .eval_with_callback(script, move |result| {
                let _ = sender.send(result);
            })
            .map_err(|err| format!("ページを読めません: {err}"))
    })
    .await?;
    tauri::async_runtime::spawn_blocking(move || {
        receiver.recv_timeout(timeout).map_err(|_| {
            "ページの読み取りがタイムアウトしました。もう一度お試しください".to_string()
        })
    })
    .await
    .map_err(|err| format!("ページを読めません: {err}"))?
}

const ACCOUNT_UNCONFIRMED: &str = "ログイン状態を確認できません";
const ACCOUNT_READ_LIMIT: Duration = Duration::from_secs(12);

fn account_budget(started: std::time::Instant) -> Duration {
    ACCOUNT_READ_LIMIT.saturating_sub(started.elapsed())
}

/// 見えている BOOTH のタブがあれば、macOS 以外はその場で読む。
/// macOS は表示タブと別の確認用でライブラリを読む。見ているページは動かさない。
/// 新しく作った確認用は、読み込み完了のあとで DOM を見る。生成した直後の結果付きスクリプトは実行しない。
/// Wry の macOS 実装は初回ナビゲーション確定前のスクリプトを結果コールバックなしで保留する。
/// https://github.com/tauri-apps/wry/blob/wry-v0.57.0/src/wkwebview/mod.rs#L723
/// macOS 以外は読み終わったら隠した窓を捨てる。クッキーは読まない。
pub async fn read_booth_account(app: AppHandle) -> Result<crate::quiet::BoothAccount, String> {
    browser_enabled(&app)?;
    let _turn = ProbeTurn::acquire()
        .await
        .map_err(|_| ACCOUNT_UNCONFIRMED.to_string())?;
    if SESSION_CLEARING.load(Ordering::SeqCst) {
        return Err(ACCOUNT_UNCONFIRMED.into());
    }
    let started = std::time::Instant::now();
    let resident = account_probe_is_resident();
    let plan = dispatch_ui(app.clone(), move |handle| {
        Ok(plan_account_probe(
            resident,
            SESSION_CLEARING.load(Ordering::SeqCst),
            crate::browser_surface::host_window(handle).is_some(),
            handle.get_webview(PROBE_LABEL).is_some(),
            probe_process_is_dead(),
        ))
    })
    .await?;
    let result = match plan {
        AccountProbePlan::Blocked => Err(ACCOUNT_UNCONFIRMED.into()),
        AccountProbePlan::Visible => read_visible_account(&app, started).await,
        AccountProbePlan::Create => read_created_probe(&app, started).await,
        AccountProbePlan::Reuse => read_reused_probe(&app, started).await,
        AccountProbePlan::Recreate => rebuild_probe_and_read(&app, started).await,
    };
    if drop_probe_after_account_read(resident)
        && matches!(plan, AccountProbePlan::Create | AccountProbePlan::Recreate)
    {
        destroy_probe(&app).await;
    }
    if resident && !matches!(plan, AccountProbePlan::Blocked) {
        park_resident_probe(&app).await;
    }
    match &result {
        Ok(_) => browser_log(&app, "アカウントを確認しました"),
        Err(_) => browser_log(&app, "アカウントを確認できません"),
    }
    result
}

async fn read_visible_account(
    app: &AppHandle,
    started: std::time::Instant,
) -> Result<crate::quiet::BoothAccount, String> {
    let label = dispatch_ui(app.clone(), |handle| {
        crate::browser_surface::booth_view(handle)
            .map(|view| view.label().to_string())
            .ok_or_else(|| ACCOUNT_UNCONFIRMED.to_string())
    })
    .await?;
    read_settled_account(app, &label, started, false).await
}

async fn read_created_probe(
    app: &AppHandle,
    started: std::time::Instant,
) -> Result<crate::quiet::BoothAccount, String> {
    let result = open_and_read_once(app, started).await;
    if result.is_err() && account_probe_is_resident() && probe_process_is_dead() {
        browser_log(app, "確認用のプロセスが終了したので作り直します");
        return rebuild_probe_and_read(app, started).await;
    }
    result
}

async fn open_and_read_once(
    app: &AppHandle,
    started: std::time::Instant,
) -> Result<crate::quiet::BoothAccount, String> {
    if SESSION_CLEARING.load(Ordering::SeqCst) {
        return Err(ACCOUNT_UNCONFIRMED.into());
    }
    let library = Url::parse(LIBRARY_URL).map_err(|_| "ページのURLを読めません".to_string())?;
    let opened = dispatch_ui(app.clone(), move |handle| {
        open_profile_probe(handle, library)
    })
    .await?;
    let Some(epoch) = opened else {
        return Err(ACCOUNT_UNCONFIRMED.into());
    };
    wait_for_probe_load(ProbeLoadWait::Epoch(epoch), account_budget(started)).await?;
    read_settled_account(app, PROBE_LABEL, started, false).await
}

async fn read_reused_probe(
    app: &AppHandle,
    started: std::time::Instant,
) -> Result<crate::quiet::BoothAccount, String> {
    let result = reload_resident_probe(app, started).await;
    if result.is_err() && (probe_process_is_dead() || probe_window_is_gone(app).await) {
        browser_log(app, "確認用のプロセスが終了したので作り直します");
        return rebuild_probe_and_read(app, started).await;
    }
    result
}

async fn reload_resident_probe(
    app: &AppHandle,
    started: std::time::Instant,
) -> Result<crate::quiet::BoothAccount, String> {
    let budget = account_budget(started);
    let marked = eval_label_within(
        app,
        PROBE_LABEL,
        PROBE_MARK_JS.to_string(),
        budget.min(Duration::from_secs(3)),
    )
    .await;
    if !matches!(marked, Ok(ref value) if value.contains("true")) {
        return Err(ACCOUNT_UNCONFIRMED.into());
    }
    let after = current_probe_load();
    let script = probe_reload_script();
    dispatch_ui(app.clone(), move |handle| {
        let window = handle
            .get_webview(PROBE_LABEL)
            .ok_or_else(|| "ブラウザが開いていません".to_string())?;
        window
            .eval(script)
            .map_err(|err| format!("ページを開けません: {err}"))
    })
    .await?;
    wait_for_probe_load(ProbeLoadWait::NewerThan(after), account_budget(started)).await?;
    read_settled_account(app, PROBE_LABEL, started, true).await
}

async fn rebuild_probe_and_read(
    app: &AppHandle,
    started: std::time::Instant,
) -> Result<crate::quiet::BoothAccount, String> {
    destroy_probe(app).await;
    open_and_read_once(app, started).await
}

/// 読み終えた常駐 `booth-probe` を `about:blank` へ移し、ページ側のメモリを解放する。
/// 確認の成否は変えず、消去中やプロセス終了後は触らない。
async fn park_resident_probe(app: &AppHandle) {
    let _ = dispatch_ui(app.clone(), |handle| {
        if !SESSION_CLEARING.load(Ordering::SeqCst)
            && !probe_process_is_dead()
            && let Some(window) = handle.get_webview(PROBE_LABEL)
        {
            let _ = window.eval(probe_park_script());
        }
        Ok(())
    })
    .await;
}

async fn probe_window_is_gone(app: &AppHandle) -> bool {
    dispatch_ui(app.clone(), |handle| {
        Ok(handle.get_webview(PROBE_LABEL).is_none())
    })
    .await
    .unwrap_or(true)
}

/// 読み込み完了まで待つ。UI スレッドでは待たない。URL はログに残さない。
/// 新しく作った窓は、その世代の完了だけを見る。古い窓の完了ではスクリプトを走らせない。
async fn wait_for_probe_load(wait: ProbeLoadWait, timeout: Duration) -> Result<(), String> {
    if timeout.is_zero() {
        return Err(ACCOUNT_UNCONFIRMED.into());
    }
    if probe_load_arrived(wait) {
        return Ok(());
    }
    let receiver = subscribe_probe_load();
    if probe_load_arrived(wait) {
        return Ok(());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        loop {
            if probe_load_arrived(wait) {
                return Ok(());
            }
            let remaining = timeout.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return Err(ACCOUNT_UNCONFIRMED.to_string());
            }
            match receiver.recv_timeout(remaining) {
                Ok(()) => continue,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    if probe_load_arrived(wait) {
                        return Ok(());
                    }
                    return Err(ACCOUNT_UNCONFIRMED.to_string());
                }
            }
        }
    })
    .await
    .map_err(|_| ACCOUNT_UNCONFIRMED.to_string())?
}

/// 読み込み後の DOM を、期限まで確認する。未準備と失敗は未ログインにしない。
/// `require_fresh` のときは、読み直す前の印が残った文書を確定に使わない。
async fn read_settled_account(
    app: &AppHandle,
    label: &str,
    started: std::time::Instant,
    require_fresh: bool,
) -> Result<crate::quiet::BoothAccount, String> {
    let script = crate::quiet::account_script().to_string();
    let mut login_streak = 0u8;
    loop {
        let budget = account_budget(started);
        if budget < Duration::from_millis(50) {
            return Err(ACCOUNT_UNCONFIRMED.into());
        }
        let timeout = budget.min(Duration::from_secs(3));
        let reading = match eval_label_within(app, label, script.clone(), timeout).await {
            Ok(raw) if require_fresh && !crate::quiet::account_document_is_fresh(&raw) => {
                Ok(crate::quiet::AccountReading::Pending)
            }
            Ok(raw) => crate::quiet::classify_account_eval(&raw),
            Err(_) => Err(ACCOUNT_UNCONFIRMED.to_string()),
        };
        let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let limit = u64::try_from(ACCOUNT_READ_LIMIT.as_millis()).unwrap_or(u64::MAX);
        match crate::quiet::advance_account_poll(reading, &mut login_streak, elapsed, limit) {
            crate::quiet::AccountPoll::Ready(account) => return Ok(account),
            crate::quiet::AccountPoll::Stop => return Err(ACCOUNT_UNCONFIRMED.into()),
            crate::quiet::AccountPoll::Wait => {
                let pause = Duration::from_millis(200).min(account_budget(started));
                if pause.is_zero() {
                    return Err(ACCOUNT_UNCONFIRMED.into());
                }
                let _ =
                    tauri::async_runtime::spawn_blocking(move || std::thread::sleep(pause)).await;
            }
        }
    }
}

async fn navigate_booth(
    app: &AppHandle,
    url: url::Url,
    section: WalkSection,
    page: u32,
) -> Result<(), String> {
    let label = section_label(section);
    dispatch_ui(app.clone(), move |handle| {
        if crate::browser_surface::host_window(handle).is_none() {
            open_browser(handle)?;
        }
        browser_enabled(handle)?;
        let id = pinned_walk_tab(handle)?;
        let window = handle
            .get_webview(&id)
            .ok_or_else(|| "ブラウザが開いていません".to_string())?;
        browser_log(
            handle,
            &format!("{label} の {page} ページ目を開きます {}", public_url(&url)),
        );
        window
            .navigate(url)
            .map_err(|err| format!("ページを開けません: {err}"))
    })
    .await
}

async fn wait_until_settled(app: &AppHandle, target: &url::Url) -> Result<String, String> {
    wait_until_page(app, target, same_library_page, settled_stop).await
}

/// 移動先に着いて読み込みが終わるか、止めるべきページ（ログイン、年齢確認）に着くまで待つ。
async fn wait_until_page(
    app: &AppHandle,
    target: &url::Url,
    same: fn(&str, &url::Url) -> bool,
    stop: fn(&str) -> Option<WalkStop>,
) -> Result<String, String> {
    let started = std::time::Instant::now();
    loop {
        if walk_cancel_requested() {
            return Err(WALK_CANCELLED.into());
        }
        if started.elapsed() > Duration::from_secs(20) {
            return Err("ページの読み込みがタイムアウトしました。もう一度お試しください".into());
        }
        let raw = eval_booth(app, PROBE_JS.to_string()).await?;
        if let Some(href) = arrived_href(parse_probe(&raw)?, target, same, stop) {
            return Ok(href);
        }
        pause_for(Duration::from_millis(200)).await;
    }
}

async fn read_library_page(
    app: &AppHandle,
    planned: &library_walk::PlannedPage,
) -> Result<PageSnapshot, String> {
    if walk_cancel_requested() {
        return Err(WALK_CANCELLED.into());
    }
    mark_walk_page_left(app).await;
    navigate_booth(app, planned.url.clone(), planned.section, planned.page).await?;
    let href = wait_until_settled(app, &planned.url).await?;
    if walk_cancel_requested() {
        return Err(WALK_CANCELLED.into());
    }
    if walk_block_reason(&href).is_some() {
        return Ok(PageSnapshot {
            href,
            products: Vec::new(),
            last_page: 1,
            truncated: false,
        });
    }
    confirm_walk_page(app, &href, &planned.url, same_library_page).await?;
    let raw = eval_booth(app, walk_page_script()).await?;
    let mut snapshot = parse_walk_snapshot(&raw)?;
    if snapshot.href.is_empty() {
        snapshot.href = href;
    }
    if let Ok(url) = url::Url::parse(&snapshot.href) {
        browser_log(app, &format!("読み終わり {}", public_url(&url)));
    }
    Ok(snapshot)
}

/// ライブラリ、ギフト、無料ダウンロードを 1 ページずつ読む。移動と eval は IPC の外で行う。ファイルは受け取らない。
pub async fn import_library(app: AppHandle) -> Result<LibraryWalkReport, String> {
    import_library_with_mode(app, false).await
}

/// `incremental` が true のとき、登録済み商品かつファイル一覧に増分がない商品に当たった時点で各一覧を打ち切る。
pub async fn import_library_with_mode(
    app: AppHandle,
    incremental: bool,
) -> Result<LibraryWalkReport, String> {
    browser_enabled(&app)?;
    if download_job_armed() {
        return Err(db::BROWSER_BUSY_MESSAGE.into());
    }
    if WALK_RUNNING.swap(true, Ordering::SeqCst) {
        return Err(walk_busy_message().into());
    }
    let _guard = WalkRunningGuard;
    let progress = ProgressGuard::new(app.clone(), "browser-library");
    let page_delay = {
        let state = app.state::<crate::AppState>();
        let connection = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())?;
        Duration::from_millis(db::booth_page_interval_ms(&connection)?)
    };
    let known = if incremental {
        with_db(&app, |connection| db::known_library_files(connection)).await?
    } else {
        std::collections::HashMap::new()
    };
    let effective_incremental = incremental && !known.is_empty();
    let mode_label = if effective_incremental {
        "ライブラリの新着確認"
    } else {
        "ライブラリ全取得"
    };
    WALK_CANCEL.store(false, Ordering::SeqCst);
    browser_log(&app, &format!("{mode_label}を開始"));
    let mut machine = if effective_incremental {
        WalkMachine::new_incremental(known)
    } else {
        WalkMachine::new()
    };
    loop {
        if walk_cancel_requested() {
            machine.cancel();
            break;
        }
        let Some(planned) = machine.plan() else {
            break;
        };
        let line = machine.progress_line_for(&planned);
        emit_walk_progress(&progress, 0, 0, &line);
        if planned.pause {
            if walk_cancel_requested() {
                machine.cancel();
                break;
            }
            pause_for(page_delay).await;
            if walk_cancel_requested() {
                machine.cancel();
                break;
            }
        }
        if let Some(reason) = walk_block_reason(planned.url.as_str()) {
            machine.stop_for(reason);
            break;
        }
        match read_library_page(&app, &planned).await {
            Ok(snapshot) => machine.accept(snapshot),
            Err(err) if err == WALK_CANCELLED || walk_cancel_requested() => {
                machine.cancel();
                break;
            }
            Err(err) => {
                machine.fail(err);
                break;
            }
        }
        if machine.stopped() {
            break;
        }
    }
    let collected = machine.collected();
    let mut report = LibraryWalkReport {
        products: collected.product_count(),
        files: collected.files,
        named_files: collected.named_files,
        unnamed_files: collected.unnamed_files,
        pages: collected.pages,
        cancelled: collected.stop == WalkStop::Cancelled,
        notice: match collected.stop {
            WalkStop::Login => WALK_LOGIN_NOTICE.to_string(),
            WalkStop::AgeGate => db::BROWSER_AGE_MESSAGE.to_string(),
            WalkStop::Failed => collected.error,
            WalkStop::Finished if collected.truncated => library_walk::TRUNCATED_NOTICE.to_string(),
            WalkStop::Cancelled | WalkStop::Finished => String::new(),
        },
        inserted: 0,
        updated: 0,
        unchanged: 0,
        classifying: false,
        incremental: effective_incremental,
        stopped_early: collected.stopped_early,
        scanned_files: 0,
        linked_files: 0,
    };
    let authoritative =
        !effective_incremental && collected.stop == WalkStop::Finished && !collected.truncated;
    let finished_walk_stop = collected.stop.clone();
    if !collected.products.is_empty() {
        let json = export_json(serde_json::Value::Array(collected.products));
        let app_for_db = app.clone();
        let imported = tauri::async_runtime::spawn_blocking(move || {
            let state = app_for_db.state::<crate::AppState>();
            let mut connection = state
                .db
                .lock()
                .map_err(|_| "データベースをロックできません".to_string())?;
            let report = db::import_export_json_with_mode(&mut connection, &json, authoritative)?;
            let _ = crate::integration::record_import(&connection, "browser", &report);
            if authoritative {
                let _ = crate::integration::mark_library_complete(&connection);
            } else if finished_walk_stop != WalkStop::Finished {
                let _ = crate::integration::clear_library_complete(&connection);
            }
            Ok::<_, String>(report)
        })
        .await
        .map_err(|err| format!("インポートを実行できません: {err}"))??;
        report.inserted = imported.inserted;
        report.updated = imported.updated;
        report.unchanged = imported.unchanged;
    } else if effective_incremental && collected.stop == WalkStop::Finished {
        let _ = with_db(&app, |connection| {
            let empty = crate::model::ImportReport {
                inserted: 0,
                updated: 0,
                unchanged: 0,
                skipped: 0,
                variations: 0,
                downloads: 0,
                unnamed_downloads: 0,
                warnings: Vec::new(),
            };
            crate::integration::record_import(connection, "browser", &empty)
        })
        .await;
    }
    let summary = final_counts_line(
        report.products,
        report.files,
        report.named_files,
        report.unnamed_files,
    );
    browser_log(&app, &format!("{mode_label} {summary}"));
    if report.cancelled {
        browser_log(&app, &format!("{mode_label}を中止しました"));
    } else if report.notice == WALK_LOGIN_NOTICE {
        browser_log(
            &app,
            &format!("ログインが必要なので、{mode_label}を止めました"),
        );
    } else if report.notice == db::BROWSER_AGE_MESSAGE {
        browser_log(
            &app,
            &format!("年齢確認は自動では通過しないので、{mode_label}を止めました"),
        );
    } else if !report.notice.is_empty() {
        browser_log(&app, &format!("{mode_label}を止めました"));
    }
    let skip_detail = report.cancelled || report.notice == db::BROWSER_AGE_MESSAGE;
    if !skip_detail {
        match fill_public_details(&app, &progress).await? {
            DetailFill::Done => {}
            DetailFill::Cancelled => {
                browser_log(&app, &format!("{mode_label}を中止しました"));
                report.cancelled = true;
            }
            DetailFill::Stopped => {
                if report.notice.is_empty() {
                    report.notice = DETAIL_STOPPED_NOTICE.to_string();
                }
            }
        }
    }
    if report.cancelled {
        progress.cancel(summary);
    } else if !report.notice.is_empty() {
        progress.fail(summary);
    } else {
        progress.done_with(1, summary);
    }
    Ok(report)
}

struct PurchaseWalkGuard;

impl Drop for PurchaseWalkGuard {
    fn drop(&mut self) {
        WALK_PURCHASES.store(false, Ordering::SeqCst);
    }
}

/// DB の仕事を UI スレッドと非同期の実行器の外で行う。ロックは `.await` をまたがない。
async fn with_db<T, F>(app: &AppHandle, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&mut rusqlite::Connection) -> Result<T, String> + Send + 'static,
{
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::AppState>();
        let mut connection = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())?;
        work(&mut connection)
    })
    .await
    .map_err(|err| format!("データベースを読めません: {err}"))?
}

fn purchase_script(call: &str) -> String {
    let mut script = String::from("(function () {\n  try {\n    var module = { exports: {} };\n");
    script.push_str(PURCHASE_JS);
    script.push_str(
        "\n    var api = module.exports;\n    var href = String(location.href || \"\");\n",
    );
    script.push_str(call);
    script.push_str(
        "\n  } catch (error) {\n    return { ok: false, error: String(error && error.message ? error.message : error) };\n  }\n})()",
    );
    script
}

/// 購入履歴の一覧 1 ページを読むスクリプト。クッキーとストレージには触れない。
pub(crate) fn purchase_list_script() -> String {
    purchase_script(
        "    var result = api.orderList(document, href);\n    return { ok: true, href: href, orders: result.orders, lastPage: result.lastPage, truncated: Boolean(result.truncated), hasContainer: result.hasContainer !== false };",
    )
}

/// 注文 1 件の詳細を読むスクリプト。支払方法、住所、ギフト用 URL は返さない。
pub(crate) fn purchase_detail_script() -> String {
    purchase_script(
        "    var detail = api.orderDetail(document, href);\n    var hasContainer = Boolean(detail || document.querySelector(\".manage-page-body, .l-order-detail-by-shop, .order-state\"));\n    return { ok: true, href: href, detail: detail, hasContainer: hasContainer };",
    )
}

fn purchase_eval(raw: &str) -> Result<serde_json::Value, String> {
    let value = unwrap_eval_json(raw)?;
    if !value
        .get("ok")
        .and_then(|item| item.as_bool())
        .unwrap_or(false)
    {
        return Err(PAGE_UNREADABLE.into());
    }
    Ok(value)
}

fn purchase_href(value: &serde_json::Value) -> String {
    value
        .get("href")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string()
}

pub(crate) fn parse_purchase_list(raw: &str) -> Result<ListSnapshot, String> {
    let value = purchase_eval(raw)?;
    Ok(ListSnapshot {
        href: purchase_href(&value),
        orders: purchase_walk::parse_list_orders(
            value.get("orders").unwrap_or(&serde_json::Value::Null),
        ),
        last_page: value
            .get("lastPage")
            .and_then(|item| item.as_u64())
            .unwrap_or(1)
            .min(u64::from(u32::MAX)) as u32,
        truncated: value
            .get("truncated")
            .and_then(|item| item.as_bool())
            .unwrap_or(false),
        has_container: value
            .get("hasContainer")
            .and_then(|item| item.as_bool())
            .unwrap_or(true),
    })
}

pub(crate) fn parse_purchase_detail(raw: &str) -> Result<DetailSnapshot, String> {
    let value = purchase_eval(raw)?;
    Ok(DetailSnapshot {
        href: purchase_href(&value),
        detail: purchase_walk::parse_detail(
            value.get("detail").unwrap_or(&serde_json::Value::Null),
        ),
        has_container: value
            .get("hasContainer")
            .and_then(|item| item.as_bool())
            .unwrap_or(true),
    })
}

async fn navigate_walk_tab(app: &AppHandle, url: Url, label: String) -> Result<(), String> {
    dispatch_ui(app.clone(), move |handle| {
        if crate::browser_surface::host_window(handle).is_none() {
            open_browser(handle)?;
        }
        browser_enabled(handle)?;
        let id = pinned_walk_tab(handle)?;
        let window = handle
            .get_webview(&id)
            .ok_or_else(|| "ブラウザが開いていません".to_string())?;
        browser_log(handle, &format!("{label}を開きます {}", public_url(&url)));
        window
            .navigate(url)
            .map_err(|err| format!("ページを開けません: {err}"))
    })
    .await
}

/// 購入履歴か注文詳細へ移動して読む。止めるべきページに着いたら、読まずにその URL だけ返す。
async fn read_purchase_page(
    app: &AppHandle,
    url: &Url,
    label: String,
    script: String,
) -> Result<(String, Option<String>), String> {
    if walk_cancel_requested() {
        return Err(WALK_CANCELLED.into());
    }
    mark_walk_page_left(app).await;
    navigate_walk_tab(app, url.clone(), label).await?;
    let href = wait_until_page(app, url, same_orders_page, purchase_settled_stop).await?;
    if walk_cancel_requested() {
        return Err(WALK_CANCELLED.into());
    }
    if purchase_block_reason(&href).is_some() {
        return Ok((href, None));
    }
    confirm_walk_page(app, &href, url, same_orders_page).await?;
    let raw = eval_booth(app, script).await?;
    Ok((href, Some(raw)))
}

/// 購入履歴を 1 ページずつ読み、そのあと詳細が未取得の注文を 1 件ずつ読む。
/// ギフトの印は詳細にしか出ないことがあるので、詳細は全注文で一度ずつ読む。移動と eval は IPC の外で行う。
/// `force_full` のときは、前回最後まで読んだ印があっても一覧を最後のページまで読み直す。
pub async fn import_purchases(
    app: AppHandle,
    force_full: bool,
) -> Result<PurchaseWalkReport, String> {
    browser_enabled(&app)?;
    if download_job_armed() {
        return Err(db::BROWSER_BUSY_MESSAGE.into());
    }
    if WALK_RUNNING.swap(true, Ordering::SeqCst) {
        return Err(walk_busy_message().into());
    }
    WALK_PURCHASES.store(true, Ordering::SeqCst);
    let _purchases = PurchaseWalkGuard;
    let _guard = WalkRunningGuard;
    let progress = ProgressGuard::new(app.clone(), "browser-purchases");
    let (page_delay, known_complete) = with_db(&app, |connection| {
        Ok((
            Duration::from_millis(db::booth_page_interval_ms(connection)?),
            crate::purchases::history_complete(connection)?,
        ))
    })
    .await?;
    WALK_CANCEL.store(false, Ordering::SeqCst);
    browser_log(&app, "購入履歴の読み込みを開始");
    let mut walk = PurchaseWalk::new(known_complete && !force_full);
    loop {
        if walk_cancel_requested() {
            walk.cancel();
            break;
        }
        if walk.needs_detail_queue() {
            let queue = with_db(&app, |connection| {
                crate::purchases::pending_detail_ids(connection)
            })
            .await?;
            walk.start_details(queue);
            continue;
        }
        let Some(planned) = walk.plan() else {
            break;
        };
        let line = walk.progress_line(&planned);
        match &planned.read {
            PlannedRead::Detail { index, total, .. } => progress.update(*index, *total, line),
            PlannedRead::List { .. } => progress.update(0, 0, line),
        }
        if planned.pause {
            pause_for(page_delay).await;
            if walk_cancel_requested() {
                walk.cancel();
                break;
            }
        }
        match planned.read.clone() {
            PlannedRead::List { url, page, .. } => {
                let label = format!("購入履歴の {page} ページ目");
                match read_purchase_page(&app, &url, label, purchase_list_script()).await {
                    Ok((href, None)) => walk.accept_list(
                        &ListSnapshot {
                            href,
                            ..ListSnapshot::default()
                        },
                        ListApplied::default(),
                    ),
                    Ok((href, Some(raw))) => match parse_purchase_list(&raw) {
                        Ok(mut snapshot) => {
                            if snapshot.href.is_empty() {
                                snapshot.href = href;
                            }
                            let applied = if purchase_block_reason(&snapshot.href).is_some() {
                                ListApplied::default()
                            } else {
                                let orders = snapshot.orders.clone();
                                with_db(&app, move |connection| {
                                    crate::purchases::apply_list_page(connection, &orders)
                                })
                                .await?
                            };
                            walk.accept_list(&snapshot, applied);
                            let _ = app.emit("purchases-changed", ());
                        }
                        Err(err) => walk.fail(err),
                    },
                    Err(err) if err == WALK_CANCELLED || walk_cancel_requested() => walk.cancel(),
                    Err(err) => walk.fail(err),
                }
            }
            PlannedRead::Detail { url, order_id, .. } => {
                let label = "注文の詳細".to_string();
                match read_purchase_page(&app, &url, label, purchase_detail_script()).await {
                    Ok((href, None)) => walk.accept_detail(
                        &DetailSnapshot {
                            href,
                            detail: None,
                            ..DetailSnapshot::default()
                        },
                        DetailApplied::default(),
                    ),
                    Ok((href, Some(raw))) => match parse_purchase_detail(&raw) {
                        Ok(mut snapshot) => {
                            if snapshot.href.is_empty() {
                                snapshot.href = href;
                            }
                            match snapshot.detail.clone() {
                                Some(detail) if detail.order_id == order_id => {
                                    let applied = with_db(&app, move |connection| {
                                        crate::purchases::apply_detail(connection, &detail)
                                    })
                                    .await?;
                                    walk.accept_detail(&snapshot, applied);
                                    let _ = app.emit("purchases-changed", ());
                                }
                                _ if purchase_block_reason(&snapshot.href).is_some() => {
                                    walk.accept_detail(&snapshot, DetailApplied::default())
                                }
                                // 頼んだ注文のページに着き、かつ注文ページの枠があるのに読めないときだけ飛ばす。
                                // 429 / 503 やメンテナンス画面のように枠が無いページは飛ばさず止める。
                                _ if snapshot.has_container
                                    && same_orders_page(&snapshot.href, &url) =>
                                {
                                    browser_log(&app, "読めない注文の詳細を飛ばしました");
                                    walk.skip_detail();
                                }
                                _ => walk.fail(purchase_walk::DETAIL_UNREADABLE),
                            }
                        }
                        Err(err) => walk.fail(err),
                    },
                    Err(err) if err == WALK_CANCELLED || walk_cancel_requested() => walk.cancel(),
                    Err(err) => walk.fail(err),
                }
            }
        }
        if walk.stopped() {
            break;
        }
    }
    let report = walk.report(db::BROWSER_AGE_MESSAGE);
    let list_complete = walk.list_complete();
    if list_complete || report.pages > 0 || report.details > 0 {
        with_db(&app, move |connection| {
            crate::purchases::finish_walk(connection, list_complete)
        })
        .await?;
    }
    let summary = purchase_walk::summary_line(&report);
    browser_log(&app, &summary);
    if report.cancelled {
        browser_log(&app, "購入履歴の読み込みを中止しました");
        progress.cancel(summary);
    } else if !report.notice.is_empty() {
        browser_log(&app, "購入履歴の読み込みを止めました");
        progress.fail(summary);
    } else {
        progress.done_with(1, summary);
    }
    let _ = app.emit("purchases-changed", ());
    Ok(report)
}

struct OrderReaderTurn;

impl Drop for OrderReaderTurn {
    fn drop(&mut self) {
        ORDER_READER_BUSY.store(false, Ordering::SeqCst);
    }
}

/// 購入完了ページを見たあと、その注文の詳細を 1 回だけ読む。購入やダウンロードはしない。
/// 読めなかった注文は詳細が未取得のまま残り、次の購入履歴の読み込みで埋まる。
/// 続けて、この購入で登録した商品（`products`）のファイル一覧を BOOTH のライブラリから読む
/// （`read_purchased_files`）。購入完了ページにはファイルが無く、ファイル情報の無いカードには
/// 無料品向けの操作しか出ないため。
pub(crate) fn read_order_later(
    app: &AppHandle,
    source_label: &str,
    order_id: &str,
    products: Vec<String>,
) {
    let app = app.clone();
    let source = source_label.to_string();
    let order_id = order_id.to_string();
    tauri::async_runtime::spawn(async move {
        match read_order_in_background(&app, &source, &order_id).await {
            Ok(()) => browser_log(&app, "購入した注文の詳細を読みました"),
            Err(_) => browser_log(
                &app,
                "購入した注文の詳細は、次に購入履歴を読み込むときに取得します",
            ),
        }
        if products.is_empty() {
            return;
        }
        // 注文の詳細を読んだ直後にライブラリを開かない。ページの間と同じ設定の間隔をあける。
        let pause = order_then_library_pause(&app).await;
        let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(pause)).await;
        let read = match read_purchased_files(&app, &source, &products, PURCHASED_FILE_PAGES).await
        {
            Ok(found) => store_purchased_files(&app, found).await,
            Err(error) => Err(error),
        };
        match read {
            Ok(stored) => browser_log(
                &app,
                &format!(
                    "購入した商品のファイル一覧を読みました（{} / {} 件）",
                    stored,
                    products.len()
                ),
            ),
            Err(_) => browser_log(
                &app,
                "購入した商品のファイル一覧は、商品カードの「購入したファイルを読み込む」で読めます",
            ),
        }
    });
}

/// 注文の詳細とライブラリの 1 ページ目の間にあける時間。設定のページ間隔（読めなければ既定）。
/// DB のロックは読む間だけで、待ちの間は持たない。
async fn order_then_library_pause(app: &AppHandle) -> Duration {
    with_db(app, |connection| db::booth_page_interval_ms(connection))
        .await
        .map(Duration::from_millis)
        .unwrap_or(library_walk::PAGE_DELAY)
}

/// 購入したファイルを探すライブラリのページ数。ライブラリは購入の新しい順なので、
/// 買ったばかりの商品は 1 ページ目にある。見つからなければ「ライブラリ全取得」で読む。
pub(crate) const PURCHASED_FILE_PAGES: u32 = 3;

pub(crate) const PURCHASED_FILES_UNSUPPORTED: &str =
    "この OS では、インポート画面から BOOTH のライブラリを取り込んでください";

/// 購入した商品のファイル一覧を、隠した子 WebView で BOOTH のライブラリから読む。表示中のタブは動かさない。
/// ライブラリを 1 ページ目から順に、探す商品がそろうか `max_pages` まで読み、並列にしない。
/// 読むのは `extractPage` がライブラリの全取得と同じに返す商品のうち、探している商品だけ。
/// ダウンロード・購入はしない。ログイン切れと年齢確認では止まり、年齢確認は通過しない。
pub(crate) async fn read_purchased_files(
    app: &AppHandle,
    source_label: &str,
    wanted: &[String],
    max_pages: u32,
) -> Result<Vec<serde_json::Value>, String> {
    if !order_reader_supported() {
        return Err(PURCHASED_FILES_UNSUPPORTED.into());
    }
    if library_walk_running() || SESSION_CLEARING.load(Ordering::SeqCst) {
        return Err(walk_busy_message().into());
    }
    if ORDER_READER_BUSY.swap(true, Ordering::SeqCst) {
        return Err("購入した注文を読んでいます。少し待ってから、もう一度押してください".into());
    }
    let _turn = OrderReaderTurn;
    let pause = with_db(app, |connection| db::booth_page_interval_ms(connection))
        .await
        .map(Duration::from_millis)
        .unwrap_or(library_walk::PAGE_DELAY);
    let mut found: Vec<serde_json::Value> = Vec::new();
    let result = async {
        for page in 1..=max_pages.max(1) {
            if page > 1 {
                let _ =
                    tauri::async_runtime::spawn_blocking(move || std::thread::sleep(pause)).await;
            }
            // ページの間にログアウトが始まったら、次のページは開かない（`open_order_reader` も拒む）。
            if SESSION_CLEARING.load(Ordering::SeqCst) {
                return Err("ログアウト中です".to_string());
            }
            let url = library_walk::library_walk_url(WalkSection::Library, page)?;
            let (loaded, arrived) = std::sync::mpsc::channel::<()>();
            let source = source_label.to_string();
            let target = url.clone();
            dispatch_ui(app.clone(), move |handle| {
                open_order_reader(handle, &source, target, loaded)
            })
            .await?;
            let snapshot = read_library_reader_page(app, &url, arrived).await?;
            let fresh = purchased_products_on_page(snapshot.products, wanted, &found);
            found.extend(fresh);
            if found.len() >= wanted.len() || page >= snapshot.last_page {
                break;
            }
        }
        Ok::<(), String>(())
    }
    .await;
    let _ = dispatch_ui(app.clone(), |handle| {
        if let Some(view) = handle.get_webview(ORDER_READER_LABEL) {
            let _ = view.close();
        }
        Ok(())
    })
    .await;
    result.map(|()| found)
}

/// ライブラリ 1 ページの商品から、探している商品で、まだ見つけていないものだけ。
fn purchased_products_on_page(
    products: Vec<serde_json::Value>,
    wanted: &[String],
    found: &[serde_json::Value],
) -> Vec<serde_json::Value> {
    let id_of = |product: &serde_json::Value| {
        product
            .get("boothId")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut seen: HashSet<String> = found.iter().map(id_of).collect();
    let mut result = Vec::new();
    for product in products {
        let id = id_of(&product);
        if wanted.iter().any(|want| *want == id) && seen.insert(id) {
            result.push(product);
        }
    }
    result
}

/// 隠した読み取り用 WebView の本当のアドレスを、頼んだページ（`target`）と照らす。
/// 読み取り用の `on_navigation` は BOOTH / pixiv のログインへの転送のために https を通すので、
/// 読む内容を信じる前にここで確かめる。読めなければ一度だけ読み直し、それでも読めなければ止める。
async fn confirm_reader_page(
    app: &AppHandle,
    href: &str,
    target: &Url,
    same: fn(&str, &Url) -> bool,
) -> Result<(), String> {
    confirm_native_page(app, ORDER_READER_LABEL.to_string(), href, target, same).await
}

async fn read_library_reader_page(
    app: &AppHandle,
    url: &Url,
    arrived: std::sync::mpsc::Receiver<()>,
) -> Result<PageSnapshot, String> {
    let first =
        tauri::async_runtime::spawn_blocking(move || arrived.recv_timeout(Duration::from_secs(20)))
            .await
            .map_err(|_| "ページを読めません".to_string())?;
    if first.is_err() {
        return Err("ページの読み込みがタイムアウトしました".into());
    }
    let started = std::time::Instant::now();
    let href = loop {
        if started.elapsed() > Duration::from_secs(20) {
            return Err("ページの読み込みがタイムアウトしました".into());
        }
        let raw = eval_label_within(
            app,
            ORDER_READER_LABEL,
            PROBE_JS.to_string(),
            Duration::from_secs(3),
        )
        .await?;
        let PageProbe { href, ready, .. } = parse_probe(&raw)?;
        if ready == "complete" {
            match library_walk::settled_stop(&href) {
                Some(WalkStop::AgeGate) => return Err(db::BROWSER_AGE_MESSAGE.into()),
                Some(_) => return Err(WALK_LOGIN_NOTICE.into()),
                None => {}
            }
            if library_walk::same_library_page(&href, url) {
                break href;
            }
        }
        let _ =
            tauri::async_runtime::spawn_blocking(|| std::thread::sleep(Duration::from_millis(200)))
                .await;
    };
    // 隠した読み取り用の移動先はページが決められる。ページの申告（`PROBE_JS`）だけで信じず、
    // ネイティブの本当のアドレスが頼んだライブラリのページであることを、読む前と読んだあとに確かめる。
    confirm_reader_page(app, &href, url, library_walk::same_library_page).await?;
    let raw = eval_label_within(
        app,
        ORDER_READER_LABEL,
        walk_page_script(),
        Duration::from_secs(10),
    )
    .await?;
    let snapshot = parse_walk_snapshot(&raw)?;
    if !library_walk::same_library_page(&snapshot.href, url) {
        return Err(WALK_LOGIN_NOTICE.into());
    }
    confirm_reader_page(app, &snapshot.href, url, library_walk::same_library_page).await?;
    Ok(snapshot)
}

/// ライブラリから読んだ商品のファイル行とバリエーションだけを保存する。題・説明・分類は書かない。
/// 除外中の商品とライブラリに無い商品は飛ばす。保存できた商品の数を返す。
pub(crate) async fn store_purchased_files(
    app: &AppHandle,
    products: Vec<serde_json::Value>,
) -> Result<usize, String> {
    if products.is_empty() {
        return Ok(0);
    }
    let stored = with_db(app, move |connection| {
        let text = serde_json::Value::Array(products).to_string();
        let parsed = crate::import_data::parse_export(&text)?;
        let mut stored = 0;
        for product in &parsed.products {
            if db::store_purchased_files(connection, product).is_ok() {
                stored += 1;
            }
        }
        Ok(stored)
    })
    .await?;
    let _ = app.emit("library-changed", ());
    Ok(stored)
}

async fn read_order_in_background(
    app: &AppHandle,
    source_label: &str,
    order_id: &str,
) -> Result<(), String> {
    if !order_reader_supported() {
        return Err("この OS では裏で読みません".into());
    }
    if library_walk_running() || SESSION_CLEARING.load(Ordering::SeqCst) {
        return Err(walk_busy_message().into());
    }
    if ORDER_READER_BUSY.swap(true, Ordering::SeqCst) {
        return Err("別の注文を読んでいます".into());
    }
    let _turn = OrderReaderTurn;
    let url = purchase_walk::order_detail_url(order_id)?;
    let (loaded, arrived) = std::sync::mpsc::channel::<()>();
    let source = source_label.to_string();
    let target = url.clone();
    dispatch_ui(app.clone(), move |handle| {
        open_order_reader(handle, &source, target, loaded)
    })
    .await?;
    let result = read_order_reader(app, &url, order_id, arrived).await;
    let _ = dispatch_ui(app.clone(), |handle| {
        if let Some(view) = handle.get_webview(ORDER_READER_LABEL) {
            let _ = view.close();
        }
        Ok(())
    })
    .await;
    result
}

/// Linux の右パネルは GtkOverlay に重ねるので、見えない子 WebView を足さない。
const fn order_reader_supported() -> bool {
    !cfg!(target_os = "linux")
}

/// 購入完了ページと同じ窓に、1px の隠した子 WebView を作る。表示用のタブと同じログインを使う。
/// ダウンロード、新しい窓、http への移動は許さない。
fn open_order_reader(
    app: &AppHandle,
    source_label: &str,
    url: Url,
    loaded: std::sync::mpsc::Sender<()>,
) -> Result<(), String> {
    // ログアウトは UI スレッドで窓を壊してからプロファイルを消す。UI スレッドで確かめ、
    // 消している最中のプロファイルに WebView を作り直さない。
    if SESSION_CLEARING.load(Ordering::SeqCst) {
        return Err("ログアウト中です".into());
    }
    // 元のタブが閉じられていたら、メイン窓に置く。1px で隠すので見た目は変わらない。
    let window = match app.get_webview(source_label) {
        Some(source) => source.window(),
        None => app
            .get_window("main")
            .ok_or_else(|| "ブラウザが開いていません".to_string())?,
    };
    if let Some(old) = app.get_webview(ORDER_READER_LABEL) {
        let _ = old.close();
    }
    let loaded = Mutex::new(loaded);
    #[allow(unused_mut)]
    let mut builder =
        tauri::webview::WebviewBuilder::new(ORDER_READER_LABEL, WebviewUrl::External(url))
            .on_navigation(|url| url.scheme() == "https" || url.as_str() == "about:blank")
            .on_page_load(move |_view, payload| {
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                    && let Ok(sender) = loaded.lock()
                {
                    let _ = sender.send(());
                }
            })
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .on_download(|_, _| false);
    #[cfg(not(target_os = "macos"))]
    {
        let root = local_data_dir(app)?;
        let dir = session_dir(&root);
        if !session_dir_is_safe(&root, &dir) {
            return Err("セッションの場所が不正です".into());
        }
        builder = builder.data_directory(dir);
    }
    #[cfg(target_os = "macos")]
    {
        // 1px で隠した子 WebView も、見えない間に止められないよう、プローブと同じく抑制だけにする。
        builder = builder
            .data_store_identifier(BOOTH_DATA_STORE_ID)
            .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Throttle);
    }
    let view = window
        .add_child(
            builder,
            tauri::LogicalPosition::new(0.0, 0.0),
            tauri::LogicalSize::new(1.0, 1.0),
        )
        .map_err(|_| "注文を読む準備ができません".to_string())?;
    let _ = view.hide();
    Ok(())
}

async fn read_order_reader(
    app: &AppHandle,
    url: &Url,
    order_id: &str,
    arrived: std::sync::mpsc::Receiver<()>,
) -> Result<(), String> {
    let first =
        tauri::async_runtime::spawn_blocking(move || arrived.recv_timeout(Duration::from_secs(20)))
            .await
            .map_err(|_| "ページを読めません".to_string())?;
    if first.is_err() {
        return Err("ページの読み込みがタイムアウトしました".into());
    }
    let started = std::time::Instant::now();
    let href = loop {
        if started.elapsed() > Duration::from_secs(20) {
            return Err("ページの読み込みがタイムアウトしました".into());
        }
        let raw = eval_label_within(
            app,
            ORDER_READER_LABEL,
            PROBE_JS.to_string(),
            Duration::from_secs(3),
        )
        .await?;
        let PageProbe { href, ready, .. } = parse_probe(&raw)?;
        if ready == "complete" {
            if purchase_block_reason(&href).is_some() {
                return Err(purchase_walk::LOGIN_NOTICE.into());
            }
            if same_orders_page(&href, url) {
                break href;
            }
        }
        let _ =
            tauri::async_runtime::spawn_blocking(|| std::thread::sleep(Duration::from_millis(200)))
                .await;
    };
    confirm_reader_page(app, &href, url, same_orders_page).await?;
    let raw = eval_label_within(
        app,
        ORDER_READER_LABEL,
        purchase_detail_script(),
        Duration::from_secs(10),
    )
    .await?;
    let snapshot = parse_purchase_detail(&raw)?;
    confirm_reader_page(app, &href, url, same_orders_page).await?;
    let detail = snapshot
        .detail
        .filter(|detail| detail.order_id == order_id)
        .ok_or_else(|| purchase_walk::DETAIL_UNREADABLE.to_string())?;
    with_db(app, move |connection| {
        crate::purchases::apply_detail(connection, &detail)
    })
    .await?;
    let _ = app.emit("purchases-changed", ());
    Ok(())
}

/// 公開情報の確認を最後まで終えたか。読み残しがあると、続けての自動の分類はしない（`auto_classify::after_walk`）。
#[derive(Debug, PartialEq, Eq)]
enum DetailFill {
    Done,
    Cancelled,
    /// BOOTH の応答待ち（429 / 503）か通信の失敗で止めた。読み残しは次の全取得で続きから読む。
    Stopped,
}

pub const DETAIL_STOPPED_NOTICE: &str = "BOOTH の公開情報の確認を途中で止めました。次回の取り込みで続きから確認します。今すぐ分類するときはインポート画面の「まとめて分類」を押してください";

async fn fill_public_details(
    app: &AppHandle,
    progress: &ProgressGuard,
) -> Result<DetailFill, String> {
    if walk_cancel_requested() {
        return Ok(DetailFill::Cancelled);
    }
    let ids = {
        let state = app.state::<crate::AppState>();
        let connection = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())?;
        db::products_needing_booth_detail(&connection)?
    };
    let total = ids.len() as u32;
    if total == 0 {
        return Ok(DetailFill::Done);
    }
    let pause = {
        let state = app.state::<crate::AppState>();
        let connection = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())?;
        library_walk::detail_pause(Duration::from_millis(db::booth_page_interval_ms(
            &connection,
        )?))
    };
    for (index, booth_id) in ids.iter().enumerate() {
        if walk_cancel_requested() {
            return Ok(DetailFill::Cancelled);
        }
        pause_for(pause).await;
        if walk_cancel_requested() {
            return Ok(DetailFill::Cancelled);
        }
        let current = (index as u32) + 1;
        emit_walk_progress(
            progress,
            current,
            total,
            &library_walk::detail_progress_line(current, total, pause),
        );
        let interval_ms = pause.as_millis() as u64;
        let outcome = match crate::booth_detail::fetch_public_item(booth_id).await {
            Ok(fetched) => {
                browser_log(
                    app,
                    &crate::booth_detail::detail_log_line(
                        booth_id,
                        fetched.http_status,
                        &fetched.outcome,
                        interval_ms,
                    ),
                );
                fetched.outcome
            }
            Err(_) => {
                browser_log(
                    app,
                    &crate::booth_detail::detail_log_line(
                        booth_id,
                        None,
                        &crate::booth_detail::DetailOutcome::Again,
                        interval_ms,
                    ),
                );
                browser_log(app, "商品情報の確認を中断しました");
                return Ok(DetailFill::Stopped);
            }
        };
        let app_for_db = app.clone();
        let booth_id = booth_id.clone();
        let stop = tauri::async_runtime::spawn_blocking(move || {
            let state = app_for_db.state::<crate::AppState>();
            let mut connection = state
                .db
                .lock()
                .map_err(|_| "データベースをロックできません".to_string())?;
            db::store_booth_detail(&mut connection, &booth_id, &outcome)
        })
        .await
        .map_err(|_| "商品情報を保存できません".to_string())??;
        if stop {
            browser_log(app, "商品情報の確認を中断しました");
            return Ok(DetailFill::Stopped);
        }
    }
    Ok(DetailFill::Done)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn probe(href: &str, ready: &str, stale: bool) -> PageProbe {
        PageProbe {
            href: href.into(),
            ready: ready.into(),
            stale,
        }
    }

    #[test]
    fn the_page_left_behind_is_not_taken_for_the_destination() {
        let orders = url::Url::parse(purchase_walk::ORDERS_PAGE).unwrap();
        let library = url::Url::parse("https://accounts.booth.pm/library?page=1").unwrap();
        // 移動を頼んだ直前の BOOTH のトップは、読み終わっていてもログイン切れとして止めない。
        let left = || probe("https://booth.pm/ja", "complete", true);
        assert_eq!(
            arrived_href(left(), &orders, same_orders_page, purchase_settled_stop),
            None
        );
        assert_eq!(
            arrived_href(left(), &library, same_library_page, settled_stop),
            None
        );
        // 同じ URL を読み直すときも、前の文書は読まない。
        assert_eq!(
            arrived_href(
                probe(purchase_walk::ORDERS_PAGE, "complete", true),
                &orders,
                same_orders_page,
                purchase_settled_stop
            ),
            None
        );
        // 新しい文書なら、目的のページでも止めるべきページでも着いたことにする。
        assert_eq!(
            arrived_href(
                probe(purchase_walk::ORDERS_PAGE, "complete", false),
                &orders,
                same_orders_page,
                purchase_settled_stop
            )
            .as_deref(),
            Some(purchase_walk::ORDERS_PAGE)
        );
        assert_eq!(
            arrived_href(
                probe("https://accounts.booth.pm/users/sign_in", "complete", false),
                &orders,
                same_orders_page,
                purchase_settled_stop
            )
            .as_deref(),
            Some("https://accounts.booth.pm/users/sign_in")
        );
        assert_eq!(
            arrived_href(
                probe(purchase_walk::ORDERS_PAGE, "interactive", false),
                &orders,
                same_orders_page,
                purchase_settled_stop
            ),
            None
        );
    }

    #[test]
    fn walks_mark_the_current_page_before_moving() {
        let production = include_str!("browser.rs")
            .split("mod tests")
            .next()
            .unwrap();
        for reader in ["async fn read_library_page", "async fn read_purchase_page"] {
            let body = &production[production.find(reader).expect(reader)..];
            let mark = body.find("mark_walk_page_left(app).await").expect("mark");
            let navigate = body.find("navigate_").expect("navigate");
            assert!(
                mark < navigate,
                "{reader} must mark the old page before navigating"
            );
        }
        assert!(PROBE_JS.contains("__vrclibmanWalkLeft"));
        assert!(LEAVE_MARK_JS.contains("__vrclibmanWalkLeft = true"));
    }

    #[test]
    fn only_the_open_library_page_can_be_imported() {
        assert!(library_page_for_import("https://accounts.booth.pm/library").is_ok());
        assert!(library_page_for_import("https://accounts.booth.pm/library?page=2").is_ok());
        assert!(library_page_for_import("https://accounts.booth.pm/library/gifts").is_ok());
        assert!(library_page_for_import("https://accounts.booth.pm/library/gifts?page=2").is_ok());
        assert!(
            library_page_for_import("https://accounts.booth.pm/library/free_downloads").is_ok()
        );
        assert!(
            library_page_for_import("https://accounts.booth.pm/library/free_downloads?page=2")
                .is_ok()
        );
        assert!(library_page_for_import("https://booth.pm/ja/items/4876459").is_err());
        assert!(library_page_for_import("https://accounts.pixiv.net/login").is_err());
        assert!(library_page_for_import("http://accounts.booth.pm/library").is_err());
        assert!(library_page_for_import("https://evil.example/library").is_err());
        assert!(library_page_for_import("https://accounts.booth.pm/age_verification").is_err());
        assert!(library_page_for_import("https://www.pixiv.net/age_verification.php").is_err());
        assert!(library_page_for_import("https://accounts.booth.pm/library?r18=1").is_err());
        assert_eq!(LIBRARY_URL, "https://accounts.booth.pm/library");
        // 出品者のサブドメインと、パスの途中に library を含むだけのページは受け付けない。
        assert!(library_page_for_import("https://seller.booth.pm/library").is_err());
        assert!(library_page_for_import("https://seller.booth.pm/items/1/library").is_err());
        assert!(library_page_for_import("https://booth.pm/library").is_err());
        assert!(library_page_for_import("https://accounts.booth.pm/items/library").is_err());
        assert!(library_page_for_import("https://accounts.booth.pm/libraryx").is_err());
        assert!(library_page_for_import("https://accounts.booth.pm:8443/library").is_err());
        assert!(library_page_for_import("https://user@accounts.booth.pm/library").is_err());
    }

    #[test]
    fn a_library_page_or_one_product_page_can_be_imported() {
        assert_eq!(
            page_for_import("https://accounts.booth.pm/library?page=2"),
            Ok(ImportPageKind::Library)
        );
        for href in [
            "https://booth.pm/ja/items/1234",
            "https://booth.pm/en/items/1234",
            "https://booth.pm/zh-tw/items/4876459/",
            "https://booth.pm/items/4876459",
            "https://shop.booth.pm/items/1234/",
            "https://shop.booth.pm/items/1234?utm=x",
            "https://booth.pm/ja/items/4876459?q=hair18",
        ] {
            assert_eq!(page_for_import(href), Ok(ImportPageKind::Item), "{href}");
        }
        for href in [
            "https://manage.booth.pm/items/1234",
            "https://accounts.booth.pm/items/1234",
            "https://checkout.booth.pm/items/1234",
            "https://booth.pm/ja/items/1234?r18=1",
            "https://booth.pm/age_verification?next=/ja/items/1234",
            "https://booth.pm/r18/items/1234",
            "http://booth.pm/ja/items/1234",
            "https://user@booth.pm/ja/items/1234",
            "https://booth.pm:8443/ja/items/1234",
            "https://evil.example/ja/items/1234",
            "https://booth.pm.evil.example/ja/items/1234",
            "https://booth.pm/ja/items/123",
            "https://booth.pm/ja/items/1234567890123",
            "https://booth.pm/ja/items/1234/edit",
            "https://booth.pm/fr/items/1234",
            "https://booth.pm/ja/browse/3D",
            "https://shop.booth.pm/",
        ] {
            assert!(page_for_import(href).is_err(), "{href}");
        }
        // 商品ページは、ライブラリだけを受ける従来の判定では断られたまま。
        assert!(library_page_for_import("https://booth.pm/ja/items/4876459").is_err());
    }

    #[test]
    fn age_gate_is_not_matched_inside_other_words() {
        assert!(is_age_gate("/age_verification", ""));
        assert!(is_age_gate("/library", "r18=1"));
        assert!(is_age_gate("/r-18/", ""));
        assert!(!is_age_gate("/items/hair18", ""));
        assert!(!is_age_gate("/library", "q=ver18"));
        assert!(!is_age_gate("/library", "q=color18"));
    }

    #[test]
    fn walk_and_purchase_scripts_carry_the_page_cap() {
        let walk = walk_page_script();
        assert!(walk.contains("libraryLastPageInfo"));
        assert!(walk.contains("truncated"));
        let snapshot = parse_walk_snapshot(
            r#"{"ok":true,"href":"https://accounts.booth.pm/library","products":[],"lastPage":200,"truncated":true}"#,
        )
        .unwrap();
        assert!(snapshot.truncated);
        assert_eq!(snapshot.last_page, 200);
        let old = parse_walk_snapshot(
            r#"{"ok":true,"href":"https://accounts.booth.pm/library","products":[],"lastPage":3}"#,
        )
        .unwrap();
        assert!(!old.truncated);

        let list = purchase_list_script();
        assert!(list.contains("hasContainer"));
        assert!(list.contains("truncated"));
        let parsed = parse_purchase_list(
            r#"{"ok":true,"href":"https://accounts.booth.pm/orders","orders":[],"lastPage":1,"hasContainer":false,"truncated":true}"#,
        )
        .unwrap();
        assert!(!parsed.has_container);
        assert!(parsed.truncated);
        let older = parse_purchase_list(
            r#"{"ok":true,"href":"https://accounts.booth.pm/orders","orders":[],"lastPage":1}"#,
        )
        .unwrap();
        assert!(older.has_container);
        assert!(!older.truncated);
    }

    #[test]
    fn page_import_reads_public_details_without_holding_the_database() {
        let source = include_str!("browser.rs");
        let production = &source[..source.find("#[cfg(test)]").unwrap()];
        let inner = function_body(production, "fn import_current_page_inner");
        assert!(inner.contains("page_for_import(current_url.as_str())"));
        assert!(inner.contains("page_for_import(&href)"));
        assert!(inner.contains("products_needing_booth_detail"));
        assert!(!inner.contains("fetch_public_item"));
        let drain = function_body(production, "async fn drain_page_details");
        assert!(drain.contains("fetch_public_item"));
        assert!(drain.contains("with_db("));
        assert!(!drain.contains("state.db"));
        let ids = page_product_ids(&serde_json::json!([
            {"boothId": "4876459"}, {"boothId": 1234}, {"boothId": "../1"}, {"title": "x"}
        ]));
        assert_eq!(ids.len(), 2);
        assert!(ids.contains("4876459") && ids.contains("1234"));
    }

    #[test]
    fn page_script_reads_the_document_and_does_not_touch_cookies() {
        let script = page_script();
        let lower = script.to_ascii_lowercase();
        assert!(script.contains("extractPage"));
        assert!(!lower.contains("document.cookie"));
        assert!(!lower.contains("credentials"));
        assert!(!script.contains("fetch("));
    }

    #[test]
    fn booth_data_store_id_is_fixed_and_separate() {
        assert_eq!(BOOTH_DATA_STORE_ID.len(), 16);
        assert_ne!(BOOTH_DATA_STORE_ID, [0u8; 16]);
        assert_eq!(&BOOTH_DATA_STORE_ID, b"vrclibman-booth!");
    }

    #[test]
    fn booth_window_is_created_after_the_ipc_callback_returns() {
        let commands = include_str!("commands.rs");
        for name in [
            "open_booth_browser",
            "show_booth_library",
            "browse_booth_history",
            "close_booth_browser",
        ] {
            let marker = format!("async fn {name}");
            let start = commands
                .find(&marker)
                .unwrap_or_else(|| panic!("{name} は async のままにする"));
            let rest = &commands[start..];
            let end = rest[marker.len()..]
                .find("\n#[tauri::command]")
                .map(|index| marker.len() + index)
                .unwrap_or(rest.len());
            let body = &rest[..end];
            assert!(body.contains("dispatch_ui"), "{name} は IPC の外で窓を触る");
            assert!(
                !commands.contains(&format!("pub fn {name}")),
                "{name} を同期コマンドに戻さない"
            );
        }
        let browser = include_str!("browser.rs");
        assert!(browser.contains("fn dispatch_ui"));
        assert!(browser.contains("run_on_main_thread"));
        assert!(browser.contains("https://github.com/tauri-apps/wry/issues/583"));
    }

    #[test]
    fn booth_operation_logs_skip_url_secrets() {
        let login = Url::parse("https://accounts.pixiv.net/login?return_to=secret-token").unwrap();
        assert_eq!(public_url(&login), "https://accounts.pixiv.net/login");
        assert!(!public_url(&login).contains("secret"));
        let library = Url::parse("https://accounts.booth.pm/library?page=2").unwrap();
        assert_eq!(public_url(&library), "https://accounts.booth.pm/library");
        assert_eq!(
            classification_done_line(117, 89, 28, false),
            "分類完了 処理117 カテゴリとタグ89 タイトルと説明28"
        );
        assert_eq!(
            classification_done_line(3, 2, 1, true),
            "分類中止 処理3 カテゴリとタグ2 タイトルと説明1"
        );
    }

    #[test]
    fn unknown_category_lines_are_unique_and_omit_product_text() {
        let line = unknown_category_line(Some(157), "架空カテゴリ", "架空の親").unwrap();
        assert_eq!(
            line,
            "未対応カテゴリ id=157 name=架空カテゴリ parent=架空の親"
        );
        assert!(unknown_category_line(None, "  \n  ", "親だけ").is_none());
        let broken = unknown_category_line(Some(6), "架空\n改行", "親\t名").unwrap();
        assert!(!broken.contains('\n'));
        assert!(!broken.contains('\t'));
        assert!(broken.contains("name=架空 改行"));
        let mut seen = HashSet::new();
        let prior = "2026-10-29 12:00:00 未対応カテゴリ id=142 name=架空カテゴリ parent=架空の親\n分類完了 処理1 失敗0 カテゴリとタグ0 モデル1\n";
        seed_unknown_category_lines(prior, &mut seen);
        let again = unknown_category_line(Some(142), "架空カテゴリ", "架空の親").unwrap();
        assert!(!claim_unique(&mut seen, &again));
        let other = unknown_category_line(Some(142), "別の架空", "架空の親").unwrap();
        assert!(claim_unique(&mut seen, &other));
        assert!(!claim_unique(&mut seen, &other));
        assert!(!again.contains("商品"));
        assert!(!again.contains("タグ"));
    }

    #[test]
    fn session_directory_stays_beside_the_library_database() {
        let _linked: fn(&AppHandle) -> Result<PathBuf, String> = local_data_dir;
        let root = Path::new("/tmp/vrclibman-local");
        let dir = session_dir(root);
        assert!(session_dir_is_safe(root, &dir));
        assert!(!session_dir_is_safe(root, root));
        assert!(!session_dir_is_safe(root, &root.join("EBWebView")));
        let temp = std::env::temp_dir().join(format!("vrclibman-browser-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp);
        std::fs::create_dir_all(temp.join("booth-browser")).unwrap();
        std::fs::write(temp.join("library.sqlite"), b"db").unwrap();
        std::fs::write(temp.join("booth-browser").join("cookie"), b"secret").unwrap();
        assert!(session_dir_is_safe(&temp, &session_dir(&temp)));
        std::fs::remove_dir_all(session_dir(&temp)).unwrap();
        assert!(temp.join("library.sqlite").is_file());
        assert!(!session_dir(&temp).exists());
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_session_is_the_website_data_store_not_a_folder() {
        assert_eq!(BOOTH_DATA_STORE_ID.len(), 16);
        let root = Path::new("/tmp/vrclibman-local");
        assert!(session_dir_is_safe(root, &session_dir(root)));
    }

    #[test]
    fn parsed_page_uses_the_existing_export_shape() {
        let raw = r#"{"ok":true,"href":"https://accounts.booth.pm/library","products":[{"boothId":"4876459","title":"ライム","url":"https://booth.pm/ja/items/4876459"}]}"#;
        let (href, products) = parse_page_read(raw).unwrap();
        library_page_for_import(&href).unwrap();
        let exported = export_json(products);
        assert!(exported.contains("\"source\":\"browser\""));
        assert!(exported.contains("4876459"));
        let quoted = serde_json::to_string(&serde_json::json!(raw)).unwrap();
        let (href, _) = parse_page_read(&quoted).unwrap();
        assert_eq!(href, "https://accounts.booth.pm/library");
    }

    /// ページが返す `error` はページ側が決める文字列なので、記録にも画面にも出さない。
    #[test]
    fn page_reported_errors_become_fixed_wording() {
        let secret = "token=abc /Users/someone/secret R18本文";
        let failed = serde_json::json!({ "ok": false, "error": secret }).to_string();
        assert_eq!(parse_page_read(&failed).unwrap_err(), PAGE_UNREADABLE);
        assert_eq!(parse_walk_snapshot(&failed).unwrap_err(), PAGE_UNREADABLE);
        assert_eq!(parse_purchase_list(&failed).unwrap_err(), PAGE_UNREADABLE);
        assert_eq!(parse_purchase_detail(&failed).unwrap_err(), PAGE_UNREADABLE);
        let source = include_str!("browser.rs");
        let production = &source[..source.find("#[cfg(test)]").unwrap()];
        for name in [
            "pub fn parse_page_read",
            "fn parse_walk_snapshot",
            "fn purchase_eval",
        ] {
            let body = bounded_function(production, name);
            assert!(!body.contains("get(\"error\")"), "{name}");
        }
    }

    #[test]
    fn one_file_download_stays_inside_the_logged_in_window() {
        let url = downloadable_url("2336025").unwrap();
        assert_eq!(url.as_str(), "https://booth.pm/downloadables/2336025");
        assert!(url.query().is_none());
        assert!(downloadable_url("12").is_err());
        assert!(downloadable_url("../2336025").is_err());
        assert!(downloadable_url("2336025?token=secret").is_err());
        assert!(downloadable_url("https://booth.pm/downloadables/2336025").is_err());
        let line = receipt_log("424242", "2336025").unwrap();
        assert!(!line.contains('?'));
        assert!(!line.contains("http"));
        assert_eq!(
            host_log("cdn.example.test"),
            "ダウンロード先ホスト cdn.example.test"
        );
        assert!(!host_log("cdn.example.test?token=secret").contains("token"));
        assert!(!host_log("cdn.example.test?token=secret").contains('?'));

        let commands = include_str!("commands.rs");
        assert!(commands.contains("async fn download_booth_file"));
        assert!(!commands.contains("pub fn download_booth_file"));
        let source = include_str!("browser.rs");
        let production = source.split("mod tests").next().unwrap();
        assert!(production.contains("pub async fn download_one_file"));
        assert!(production.contains("downloadable_url"));
        assert!(production.contains(".navigate(url)"));
        assert!(production.contains("dispatch_ui"));
        assert!(production.contains("on_download"));
        assert!(!production.contains("cookies_for_url"));
        assert!(!production.contains("reqwest"));
        assert!(!production.contains("document.cookie"));
    }

    #[test]
    fn parallel_downloads_refuse_only_the_same_file() {
        let first = claim_download(download_key("424242", "", "body.unitypackage")).unwrap();
        let other = claim_download(download_key("424242", "", "hair.unitypackage")).unwrap();
        assert!(download_job_armed());
        assert_eq!(
            claim_download(download_key(" 424242 ", "", "body.unitypackage"))
                .err()
                .as_deref(),
            Some(db::BROWSER_SAME_FILE_MESSAGE)
        );
        let quest = claim_download(download_key("424242", "Quest", "body.unitypackage")).unwrap();
        drop(first);
        let again = claim_download(download_key("424242", "", "body.unitypackage")).unwrap();
        drop(again);
        drop(quest);
        drop(other);
        assert_eq!(DOWNLOAD_SLOTS.available_permits(), PARALLEL_DOWNLOADS);
    }

    #[test]
    fn queued_downloads_keep_the_order_they_were_pressed() {
        tauri::async_runtime::block_on(async {
            let slots = tokio::sync::Semaphore::new(1);
            let busy = slots.try_acquire().unwrap();
            let (finish_first, first_ready) = tokio::sync::oneshot::channel::<()>();
            let order = Mutex::new(Vec::new());
            let waited = Mutex::new(Vec::new());
            // 先に押した方の準備が遅く、後の方はすぐ終わる。それでも先に押した方が枠を得る。
            let first = std::pin::pin!(async {
                let (_, permit) = prepare_in_line(
                    &slots,
                    async {
                        let _ = first_ready.await;
                        Ok::<_, String>(())
                    },
                    || waited.lock().unwrap().push("first"),
                )
                .await
                .unwrap();
                order.lock().unwrap().push("first");
                drop(permit);
            });
            let second = std::pin::pin!(async {
                let (_, permit) = prepare_in_line(&slots, async { Ok::<_, String>(()) }, || {
                    waited.lock().unwrap().push("second")
                })
                .await
                .unwrap();
                order.lock().unwrap().push("second");
                drop(permit);
            });
            let failed = std::pin::pin!(async {
                let result = prepare_in_line(
                    &slots,
                    async { Err::<(), _>("準備できません".to_string()) },
                    || {},
                )
                .await;
                assert_eq!(result.err().as_deref(), Some("準備できません"));
            });
            type Task<'t> = Option<std::pin::Pin<&'t mut dyn Future<Output = ()>>>;
            let mut first: Task = Some(first);
            let mut second: Task = Some(second);
            let mut failed: Task = Some(failed);
            let mut busy = Some(busy);
            let mut finish_first = Some(finish_first);
            std::future::poll_fn(|cx| {
                for task in [&mut first, &mut second, &mut failed] {
                    if let Some(future) = task {
                        if future.as_mut().poll(cx).is_ready() {
                            *task = None;
                        }
                    }
                }
                // 3件とも列に並んだあとで枠を空け、遅い準備を終わらせる。
                if busy.take().is_some() {
                    cx.waker().wake_by_ref();
                } else if let Some(send) = finish_first.take() {
                    let _ = send.send(());
                    cx.waker().wake_by_ref();
                }
                if first.is_none() && second.is_none() && failed.is_none() {
                    std::task::Poll::Ready(())
                } else {
                    std::task::Poll::Pending
                }
            })
            .await;
            assert_eq!(*order.lock().unwrap(), vec!["first", "second"]);
            assert_eq!(*waited.lock().unwrap(), vec!["first", "second"]);
            assert_eq!(slots.available_permits(), 1);
        });
    }

    #[test]
    fn library_walk_command_is_async_and_does_not_fetch_booth() {
        let commands = include_str!("commands.rs");
        assert!(commands.contains("async fn import_booth_library"));
        assert!(!commands.contains("pub fn import_booth_library"));
        let browser = include_str!("browser.rs");
        let start = browser.find("async fn eval_booth").expect("eval_booth");
        let rest = &browser[start..];
        let end = rest.find("\n#[cfg(test)]").unwrap_or(rest.len());
        let body = &rest[..end];
        assert!(body.contains("pub async fn import_library"));
        assert!(body.contains("dispatch_ui"));
        assert!(body.contains(".navigate("));
        assert!(body.contains("eval_with_callback"));
        assert!(body.contains("page_delay"));
        assert!(body.contains("import_export_json"));
        assert!(body.contains("fill_public_details"));
        assert!(body.contains("detail_pause"));
        assert!(!body.contains("cookies_for_url"));
        assert!(!body.contains(".cookies("));
        assert!(!body.contains("reqwest"));
        assert!(!body.contains("downloadables"));
        assert!(!body.contains("download_one_file"));
        let production = browser.split("mod tests").next().unwrap();
        assert!(!production.contains("cookies_for_url"));
        assert!(!production.contains("reqwest"));
        let walk = include_str!("library_walk.rs");
        let walk_production = walk.split("mod tests").next().unwrap();
        assert!(!walk_production.contains("cookies_for_url"));
        assert!(!walk_production.contains("reqwest"));
        assert!(!walk_production.contains("downloadables"));
        assert_eq!(library_walk::PAGE_DELAY_MS, 1000);
    }

    #[test]
    fn a_walk_reads_a_page_only_when_the_tab_is_really_on_booth() {
        let library = "https://accounts.booth.pm/library?page=2";
        let target = library_walk::library_walk_url(WalkSection::Library, 2).unwrap();
        let same = same_library_page as fn(&str, &Url) -> bool;
        let on_booth = Url::parse("https://accounts.booth.pm/library?page=2").unwrap();
        assert!(native_page_check(Some(&on_booth), library, &target, same).is_ok());
        // The page says BOOTH, the tab is somewhere else.
        let elsewhere = Url::parse("https://example.test/library?page=2").unwrap();
        assert!(native_page_check(Some(&elsewhere), library, &target, same).is_err());
        let lookalike = Url::parse("https://accounts.booth.pm.example.test/library").unwrap();
        assert!(
            native_page_check(
                Some(&lookalike),
                "https://accounts.booth.pm.example.test/library",
                &target,
                same
            )
            .is_err()
        );
        let other_booth = Url::parse("https://booth.pm/ja").unwrap();
        assert!(native_page_check(Some(&other_booth), library, &target, same).is_err());
        // A seller subdomain with the same path and a page that claims to be the library.
        let seller = Url::parse("https://seller.booth.pm/library?page=2").unwrap();
        assert!(native_page_check(Some(&seller), library, &target, same).is_err());
        assert!(
            native_page_check(
                Some(&seller),
                "https://seller.booth.pm/library?page=2",
                &target,
                same
            )
            .is_err()
        );
        // The right host on another page (or another page number) is not the page asked for.
        let other_page = Url::parse("https://accounts.booth.pm/library?page=3").unwrap();
        assert!(native_page_check(Some(&other_page), library, &target, same).is_err());
        let settings = Url::parse("https://accounts.booth.pm/settings").unwrap();
        assert!(native_page_check(Some(&settings), library, &target, same).is_err());
        let plain = Url::parse("http://accounts.booth.pm/library").unwrap();
        assert!(
            native_page_check(
                Some(&plain),
                "http://accounts.booth.pm/library",
                &target,
                same
            )
            .is_err()
        );
        assert!(native_page_check(Some(&on_booth), "not a url", &target, same).is_err());
        // An address that cannot be read is not confirmed (fail closed), with its own message.
        assert_eq!(
            native_page_check(None, library, &target, same).unwrap_err(),
            NATIVE_URL_UNREAD
        );
        // Order details: the exact order asked for, on accounts.booth.pm.
        let order = purchase_walk::order_detail_url("90221765").unwrap();
        let orders = same_orders_page as fn(&str, &Url) -> bool;
        let detail = "https://accounts.booth.pm/orders/90221765";
        let on_order = Url::parse(detail).unwrap();
        assert!(native_page_check(Some(&on_order), detail, &order, orders).is_ok());
        let other_order = Url::parse("https://accounts.booth.pm/orders/11111111").unwrap();
        assert!(native_page_check(Some(&other_order), detail, &order, orders).is_err());
        let seller_order = Url::parse("https://seller.booth.pm/orders/90221765").unwrap();
        assert!(native_page_check(Some(&seller_order), detail, &order, orders).is_err());
    }

    /// The hidden reader is judged by its real address, not only by what its page script reports.
    #[test]
    fn the_order_reader_confirms_the_native_address_before_trusting_the_page() {
        let source = include_str!("browser.rs");
        let production = &source[..source.find("#[cfg(test)]").unwrap()];
        for (name, script) in [
            ("async fn read_library_reader_page", "walk_page_script()"),
            ("async fn read_order_reader", "purchase_detail_script()"),
        ] {
            let body = bounded_function(production, name);
            let confirm = body
                .find("confirm_reader_page(")
                .unwrap_or_else(|| panic!("{name} confirms the native address"));
            assert!(confirm < body.find(script).unwrap(), "{name}");
            // Confirmed again after the read, before anything is stored or returned.
            assert!(body.rfind("confirm_reader_page(").unwrap() > body.find(script).unwrap());
        }
        let order = bounded_function(production, "async fn read_order_reader");
        assert!(order.rfind("confirm_reader_page(").unwrap() < order.find("apply_detail").unwrap());
        let confirm = bounded_function(production, "async fn confirm_native_page");
        assert!(confirm.contains("native_page_check"));
        let check = bounded_function(production, "fn native_page_check");
        assert!(check.contains("NATIVE_URL_UNREAD"));
        assert!(!check.contains("return Ok(())"));
    }

    #[test]
    fn deleting_browsing_data_drops_the_visited_sites_from_the_log() {
        let log = "2026-11-20 10:00:00 読み始め https://example.test\n\
                   2026-11-20 10:00:01 未対応カテゴリ id=999 name=架空 parent=3D\n\
                   2026-11-20 10:00:02 読み終わり https://accounts.booth.pm\n\
                   2026-11-20 10:00:03 ダウンロード先ホスト cdn.example.test\n";
        let kept = log_without_visited_sites(log);
        assert_eq!(
            kept,
            "2026-11-20 10:00:01 未対応カテゴリ id=999 name=架空 parent=3D\n"
        );
        assert_eq!(log_without_visited_sites(""), "");
        let mut seen = HashSet::new();
        seed_unknown_category_lines(&kept, &mut seen);
        assert_eq!(seen.len(), 1, "the kept note is still read back at startup");
    }

    // macOS keeps the profile in a WebKit data store, not in a folder.
    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn the_profile_folder_is_private_to_its_owner() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let dir = session_dir(root.path());
        create_session_dir(&dir).unwrap();
        assert_eq!(
            std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        // An existing folder made by an older version is tightened as well.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        create_session_dir(&dir).unwrap();
        assert_eq!(
            std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    #[test]
    fn open_log_keeps_the_path_and_drops_the_query() {
        let url = library_walk::library_walk_url(library_walk::WalkSection::Gifts, 2).unwrap();
        let line = format!("ギフト の 2 ページ目を開きます {}", public_url(&url));
        assert!(line.contains("https://accounts.booth.pm/library/gifts"));
        assert!(!line.contains('?'));
        assert!(!line.contains("サンプル"));
        let free = library_walk::library_walk_url(library_walk::WalkSection::Free, 1).unwrap();
        let free_line = format!("無料ダウンロードを開きます {}", public_url(&free));
        assert!(free_line.contains("https://accounts.booth.pm/library/free_downloads"));
        assert!(!free_line.contains('?'));
        let summary = library_walk::final_counts_line(2, 4, 3, 1);
        assert_eq!(summary, "商品 2 件、ファイル 4 件");
        assert!(!summary.contains('?'));
    }

    #[test]
    fn a_named_file_is_kept_when_the_walk_imports_an_id() {
        let dir = std::env::temp_dir().join(format!("vrclibman-walk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut connection = db::open(&dir.join("library.sqlite")).unwrap();
        let named = serde_json::json!([{
            "boothId": "424242",
            "title": "サンプル商品",
            "downloads": [
                {"filename": "sample_body.unitypackage", "downloadableId": "2336025", "variation": ""},
                {"filename": "2336028", "downloadableId": "2336028", "variation": ""}
            ]
        }]);
        db::import_export_json(&mut connection, &export_json(named)).unwrap();
        let id_only = serde_json::json!([{
            "boothId": "424242",
            "title": "サンプル商品",
            "downloads": [
                {"filename": "2336025", "downloadableId": "2336025", "variation": ""},
                {"filename": "2336028", "downloadableId": "2336028", "variation": ""}
            ]
        }]);
        db::import_export_json(&mut connection, &export_json(id_only)).unwrap();
        let filename: String = connection
            .query_row(
                "SELECT filename FROM product_files WHERE booth_id = '424242' AND downloadable_id = '2336025'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(filename, "sample_body.unitypackage");
        let unnamed: String = connection
            .query_row(
                "SELECT filename FROM product_files WHERE booth_id = '424242' AND downloadable_id = '2336028'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(unnamed, "2336028");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn finished_download_status_carries_the_library_path() {
        let placed = std::path::Path::new("/lib/4242/pack.zip");
        let done = serde_json::to_value(file_status(
            "4242",
            "",
            "pack.zip",
            "done",
            "ライブラリに移しました",
            Some(placed),
        ))
        .unwrap();
        assert_eq!(done["phase"], "done");
        assert_eq!(done["boothId"], "4242");
        assert_eq!(done["path"], placed.display().to_string());
        let receiving = serde_json::to_value(file_status(
            "4242",
            "",
            "pack.zip",
            "receiving",
            "ダウンロード中",
            None,
        ))
        .unwrap();
        assert!(receiving["path"].is_null());
        let production = include_str!("browser.rs")
            .split("mod tests")
            .next()
            .unwrap();
        let download = function_body(production, "fn download_one_file");
        assert!(download.contains("Ok(placed) =>"));
        assert!(download.contains("Some(&placed)"));
        assert!(!download.contains("Ok(_) =>"));
    }

    #[test]
    fn quiet_download_does_not_show_or_focus_a_window() {
        let browser = include_str!("browser.rs");
        let production = browser.split("mod tests").next().unwrap();
        let download = function_body(production, "fn download_one_file");
        let receive = function_body(production, "fn receive_without_window");
        let cookies = function_body(production, "fn booth_cookie_header");
        let probe = function_body(production, "fn open_profile_probe");
        for body in [download, receive, cookies, probe] {
            assert!(!body.contains(".show("), "{body}");
            assert!(!body.contains("set_focus"), "{body}");
            assert!(!body.contains("unminimize"), "{body}");
        }
        assert!(!download.contains(".navigate("));
        assert!(!receive.contains(".navigate("));
        assert!(download.contains("receive_without_window"));
        assert!(download.contains("open_browser"));
        assert!(cookies.contains("spawn_blocking"));
        assert!(cookies.contains("session_header"));
        assert!(cookies.contains("dispatch_ui"));
        assert!(!cookies.contains("cookies_for_url"));
        let session = function_body(include_str!("quiet.rs"), "fn session_header");
        assert!(session.contains("cookies_for_url"));
        assert!(!session.contains("dispatch_ui"));
        assert!(!session.contains(".build("));
        assert!(probe.contains("visible(false)"));
        assert!(probe.contains("skip_taskbar(true)"));
        assert!(probe.contains("focused(false)"));
        assert!(probe.contains(".build("));
        assert!(production.contains("fn open_browser"));
        let open = function_body(production, "fn open_browser");
        assert!(open.contains(".show()"));
        let commands = include_str!("commands.rs");
        assert!(commands.contains("async fn booth_account"));
        assert!(commands.contains("async fn download_booth_file"));
        assert!(!commands.contains("pub fn download_booth_file"));
        assert!(!commands.contains("pub fn booth_account"));
    }

    #[test]
    fn logout_refuses_a_second_webview_while_the_booth_window_exists() {
        assert!(!logout_may_build_webview(true));
        assert!(logout_may_build_webview(false));
        assert_eq!(logout_order(true), LogoutOrder::DestroyThenClear);
        assert_eq!(logout_order(false), LogoutOrder::ClearOnly);

        let browser = include_str!("browser.rs");
        let production = browser.split("mod tests").next().unwrap();
        let start = production
            .find("pub fn logout_may_build_webview")
            .expect("logout plan");
        let end = production[start..]
            .find("static PROBE_BUSY")
            .expect("logout region");
        let logout = &production[start..start + end];
        let clear = function_body(logout, "fn clear_session");
        let destroy_call = clear
            .find("destroy_session_windows")
            .expect("destroy on the UI thread");
        let profile = clear
            .find("clear_stored_profile")
            .expect("clear after destroy");
        assert!(destroy_call < profile);
        assert!(clear.contains("dispatch_ui"));
        assert!(clear.find("dispatch_ui").unwrap() < profile);
        assert!(!clear.contains(".build("));
        assert!(!clear.contains("WebviewWindowBuilder"));
        assert!(!logout.contains(".build("));
        assert!(!logout.contains("WebviewWindowBuilder"));
        assert!(!logout.contains(".cookies("));
        assert!(!logout.contains("cookies_for_url"));
        assert!(!logout.contains("\"main\""));

        let destroy = function_body(logout, "fn destroy_session_windows");
        assert!(destroy.contains(".destroy()"));
        assert!(destroy.contains("WINDOW_LABEL"));
        assert!(destroy.contains("PROBE_LABEL"));
        assert!(destroy.find(".build(").is_none());

        let folder = function_body(logout, "fn clear_folder_session");
        assert!(folder.contains("session_dir"));
        assert!(folder.contains("session_dir_is_safe"));
        assert!(folder.contains("remove_dir_all"));
        assert!(!folder.contains(".build("));
        assert!(!folder.contains(".destroy()"));
        assert!(!folder.contains("dispatch_ui"));

        let macos = function_body(logout, "fn clear_macos_data_store");
        let clear_website = macos
            .find("clear_macos_website_data")
            .expect("clear website data before removing store");
        let remove_store = macos.find("remove_data_store").expect("remove data store");
        assert!(clear_website < remove_store);
        assert!(macos.contains("BOOTH_DATA_STORE_ID"));
        assert!(!macos.contains(".build("));
        assert!(!macos.contains(".destroy()"));
        assert!(!macos.contains(".cookies("));

        let macos_website = function_body(logout, "fn clear_macos_website_data");
        assert!(macos_website.contains("removeDataOfTypes_modifiedSince_completionHandler"));
        assert!(macos_website.contains("allWebsiteDataTypes"));
        assert!(macos_website.contains("recv_timeout"));
        assert!(!macos_website.contains(".build("));
        assert!(!macos_website.contains(".destroy()"));
        assert!(!macos_website.contains(".cookies("));

        let commands = include_str!("commands.rs");
        let command = function_body(commands, "fn clear_booth_session");
        assert!(command.contains("clear_session"));
        assert!(!command.contains(".build("));
        assert!(!command.contains(".cookies("));
    }

    #[test]
    fn account_probe_waits_for_load_before_a_script_with_a_result() {
        let production = include_str!("browser.rs")
            .split("mod tests")
            .next()
            .unwrap();
        let created = bounded_function(production, "fn open_and_read_once");
        let wait = created.find("wait_for_probe_load").expect("load event");
        let settled = created.find("read_settled_account").expect("dom read");
        assert!(wait < settled, "DOM は読み込み完了のあとで見る");
        assert!(created.contains("open_profile_probe"));
        assert!(!created.contains("eval_with_callback"));
        assert!(!created.contains("account_script"));
        assert!(!created.contains("thread::sleep"));
        let read = bounded_function(production, "fn read_booth_account");
        assert!(read.contains("open_and_read_once") || read.contains("read_created_probe"));
        assert!(!read.contains("wait_for_account_markup"));
        assert!(!read.contains("thread::sleep"));
        assert!(read.find("SESSION_CLEARING").unwrap() < read.find("plan_account_probe").unwrap());
        let probe = bounded_function(production, "fn open_profile_probe");
        assert!(probe.contains("PageLoadEvent::Finished"));
        assert!(probe.contains("on_page_load"));
        assert!(!probe.contains("eval_with_callback"));
        assert!(!probe.contains("account_script"));
        assert!(!probe.contains("thread::sleep"));
        assert!(probe.contains("focused(false)"));
        assert!(probe.contains("visible(false)"));
        assert!(!probe.contains("set_focus"));
        assert!(!probe.contains("session.add"));
        assert!(probe.contains("SESSION_CLEARING"));
        assert!(probe.contains("BackgroundThrottlingPolicy::Throttle"));
        assert_eq!(probe.matches("background_throttling").count(), 1);
        let settled_body = bounded_function(production, "fn read_settled_account");
        assert!(settled_body.contains("advance_account_poll"));
        assert!(settled_body.contains("account_document_is_fresh"));
        assert!(settled_body.contains("spawn_blocking"));
        assert!(!settled_body.contains("logged_in: false"));
        let wait_body = bounded_function(production, "fn wait_for_probe_load");
        assert!(wait_body.contains("spawn_blocking"));
        assert!(wait_body.contains("recv_timeout"));
        assert!(!wait_body.contains("eval_with_callback"));
        assert!(!wait_body.contains("thread::sleep"));
    }

    #[test]
    fn macos_reuses_one_hidden_probe_and_other_platforms_keep_the_old_window_rule() {
        assert_eq!(account_probe_is_resident(), cfg!(target_os = "macos"));
        assert_eq!(
            plan_account_probe(true, false, true, false, false),
            AccountProbePlan::Create
        );
        assert_eq!(
            plan_account_probe(true, false, true, true, false),
            AccountProbePlan::Reuse
        );
        assert_eq!(
            plan_account_probe(true, false, false, true, true),
            AccountProbePlan::Recreate
        );
        assert_eq!(
            plan_account_probe(true, true, false, true, false),
            AccountProbePlan::Blocked
        );
        assert_eq!(
            plan_account_probe(false, true, false, false, false),
            AccountProbePlan::Blocked
        );
        assert_eq!(
            plan_account_probe(false, false, true, true, true),
            AccountProbePlan::Visible
        );
        assert_eq!(
            plan_account_probe(false, false, false, false, false),
            AccountProbePlan::Create
        );
        assert_eq!(
            plan_account_probe(false, false, false, true, false),
            AccountProbePlan::Recreate
        );
        assert!(account_probe_alongside_browser(true, true));
        assert!(!account_probe_alongside_browser(false, true));
        assert!(account_probe_alongside_browser(false, false));
        assert!(!drop_probe_before_visible_browser(true));
        assert!(drop_probe_before_visible_browser(false));
        assert!(!drop_probe_after_account_read(true));
        assert!(drop_probe_after_account_read(false));

        let production = include_str!("browser.rs")
            .split("mod tests")
            .next()
            .unwrap();
        let reused = bounded_function(production, "fn reload_resident_probe");
        assert!(reused.contains("PROBE_LABEL"));
        assert!(reused.contains("probe_reload_script"));
        assert!(reused.contains("wait_for_probe_load"));
        assert!(reused.contains("read_settled_account"));
        let reload_at = reused.find("probe_reload_script").unwrap();
        let wait_at = reused.find("wait_for_probe_load").unwrap();
        let read_at = reused.find("read_settled_account").unwrap();
        assert!(reload_at < wait_at && wait_at < read_at);
        assert!(!reused.contains("booth_view"));
        assert!(!reused.contains("active_view"));
        assert!(!reused.contains("set_focus"));
        assert!(!reused.contains(".show("));
        assert_eq!(
            probe_reload_script(),
            "location.replace(\"https://accounts.booth.pm/library\")"
        );

        let release = bounded_function(production, "fn release_probe_for_displayed_browser");
        assert!(release.find("return").unwrap() < release.find("destroy()").unwrap());
        assert!(release.contains("drop_probe_before_visible_browser"));
        let surface = include_str!("browser_surface.rs");
        assert!(surface.contains("release_probe_for_displayed_browser"));
        assert!(!surface.contains("background_throttling"));
        let opened = bounded_function(surface, "fn build_browser_window");
        assert!(opened.contains("release_probe_for_displayed_browser"));
        assert!(!opened.contains("booth-probe"));
        let panel = bounded_function(surface, "fn open_panel");
        assert!(panel.contains("release_probe_for_displayed_browser"));
        let close = bounded_function(surface, "pub fn close");
        assert!(!close.contains("booth-probe"));
        assert!(!close.contains("PROBE_LABEL"));
        assert!(!close.contains("release_probe_for_displayed_browser"));
        let lib = include_str!("lib.rs");
        assert!(lib.contains("on_web_content_process_terminate"));
        assert!(lib.contains("recover_web_content_process"));
        let hook = lib.find("on_web_content_process_terminate").unwrap();
        let macos = lib[..hook].rfind("target_os = \"macos\"").unwrap();
        assert!(macos < hook);
    }

    #[test]
    fn terminated_views_reload_but_the_probe_waits_for_an_account_check() {
        let mut reloads = Vec::new();
        for label in [
            "main",
            "booth-toolbar-1",
            "booth-tab-1",
            "booth-probe-other",
        ] {
            recover_web_content_process(label, || reloads.push(label));
            assert!(!probe_process_is_dead());
        }
        assert_eq!(
            reloads,
            [
                "main",
                "booth-toolbar-1",
                "booth-tab-1",
                "booth-probe-other"
            ]
        );

        recover_web_content_process(PROBE_LABEL, || {
            panic!("the probe must be recreated, not reloaded")
        });
        assert!(probe_process_is_dead());
        assert_eq!(
            plan_account_probe(true, false, true, true, probe_process_is_dead()),
            AccountProbePlan::Recreate
        );
        recover_web_content_process("main", || reloads.push("main"));
        assert_eq!(reloads.last(), Some(&"main"));
        assert!(probe_process_is_dead());
        PROBE_PROCESS_DEAD.store(false, Ordering::SeqCst);
    }

    #[test]
    fn resident_probe_parks_on_about_blank_after_account_read_and_ignores_about_loads() {
        assert!(!probe_load_url_counts(
            &Url::parse("about:blank").expect("about:blank parses")
        ));
        assert!(probe_load_url_counts(
            &Url::parse(LIBRARY_URL).expect("library URL parses")
        ));
        assert_eq!(probe_park_script(), "location.replace(\"about:blank\")");

        let production = include_str!("browser.rs")
            .split("mod tests")
            .next()
            .unwrap();
        let probe = bounded_function(production, "fn open_profile_probe");
        assert!(probe.contains("probe_load_url_counts(payload.url())"));

        let park = bounded_function(production, "async fn park_resident_probe");
        assert!(park.contains("dispatch_ui"));
        assert!(park.contains("SESSION_CLEARING"));
        assert!(park.contains("probe_process_is_dead"));
        assert!(park.contains("PROBE_LABEL"));
        assert!(park.contains("probe_park_script"));
        assert!(park.contains("window.eval("));
        for forbidden in [
            ".show(",
            "set_focus",
            "booth_view",
            "active_view",
            ".build(",
            ".destroy()",
            "eval_with_callback",
        ] {
            assert!(!park.contains(forbidden), "{forbidden} in {park}");
        }

        let read = bounded_function(production, "pub async fn read_booth_account");
        let result_at = read.find("let result = match plan").expect("result");
        let drop_at = read
            .find("drop_probe_after_account_read")
            .expect("non-resident drop");
        let park_at = read.find("park_resident_probe(&app).await").expect("park");
        assert!(result_at < park_at);
        assert!(drop_at < park_at);
        assert!(read.contains("resident && !matches!(plan, AccountProbePlan::Blocked)"));
    }

    fn bounded_function<'a>(source: &'a str, name: &str) -> &'a str {
        let start = source
            .find(name)
            .unwrap_or_else(|| panic!("missing {name}"));
        let rest = &source[start..];
        let after = rest.find('\n').unwrap() + 1;
        let tail = &rest[after..];
        let end = [
            "\nfn ",
            "\npub fn ",
            "\npub(crate) fn ",
            "\npub async fn ",
            "\nasync fn ",
            "\nstruct ",
            "\nenum ",
            "\nimpl ",
        ]
        .iter()
        .filter_map(|marker| tail.find(marker))
        .min()
        .unwrap_or(tail.len());
        &rest[..after + end]
    }

    fn function_body<'a>(source: &'a str, name: &str) -> &'a str {
        let start = source
            .find(name)
            .unwrap_or_else(|| panic!("missing {name}"));
        let rest = &source[start..];
        let after = rest.find('\n').unwrap() + 1;
        let tail = &rest[after..];
        let end = tail
            .find("\nfn ")
            .or_else(|| tail.find("\npub fn "))
            .or_else(|| tail.find("\npub async fn "))
            .or_else(|| tail.find("\nasync fn "))
            .or_else(|| tail.find("\nstruct "))
            .or_else(|| tail.find("\nenum "))
            .or_else(|| tail.find("\nimpl "))
            .unwrap_or(tail.len());
        &rest[..after + end]
    }

    #[test]
    fn purchase_scripts_read_the_document_and_parse_the_extractor_result() {
        for script in [purchase_list_script(), purchase_detail_script()] {
            assert!(script.contains("VrcLibManPurchases") || script.contains("module.exports"));
            assert!(!script.contains("document.cookie"));
            assert!(!script.contains("localStorage"));
            assert!(!script.contains("fetch("));
        }
        // eval_with_callback は JSON を文字列として二重に包んで返すことがある。
        let list = serde_json::to_string(
            &serde_json::json!({
                "ok": true,
                "href": "https://accounts.booth.pm/orders?page=2",
                "orders": [{ "orderId": "90221765", "state": "confirmed", "orderedAt": "2026-11-02T09:30:20+09:00", "title": "見本" }],
                "lastPage": 7
            })
            .to_string(),
        )
        .unwrap();
        let snapshot = parse_purchase_list(&list).unwrap();
        assert_eq!(snapshot.last_page, 7);
        assert_eq!(snapshot.orders[0].order_id, "90221765");
        let detail = serde_json::json!({
            "ok": true,
            "href": "https://accounts.booth.pm/orders/90221765",
            "detail": {
                "orderId": "90221765", "state": "confirmed", "orderedAt": "2026-11-02T09:30:20+09:00",
                "totalYen": 350, "gift": false,
                "items": [{ "boothId": "9081346", "name": "見本", "shop": "見本ショップ", "priceYen": 350, "boostYen": 0, "quantity": 1 }]
            }
        })
        .to_string();
        let snapshot = parse_purchase_detail(&detail).unwrap();
        let parsed = snapshot.detail.unwrap();
        assert_eq!(parsed.total_yen, Some(350));
        assert_eq!(parsed.items[0].booth_id, "9081346");
        let failed = serde_json::json!({ "ok": false, "error": "読めません" }).to_string();
        assert_eq!(parse_purchase_detail(&failed).unwrap_err(), PAGE_UNREADABLE);
        let missing = serde_json::json!({ "ok": true, "href": "https://accounts.booth.pm/orders/1", "detail": null, "hasContainer": false }).to_string();
        let missing_snapshot = parse_purchase_detail(&missing).unwrap();
        assert!(missing_snapshot.detail.is_none());
        assert!(!missing_snapshot.has_container);
    }

    #[test]
    fn purchased_files_keep_only_the_wanted_products_once() {
        let page = vec![
            serde_json::json!({ "boothId": "5512345", "downloads": [] }),
            serde_json::json!({ "boothId": "6600001", "downloads": [] }),
            serde_json::json!({ "boothId": "5512345", "downloads": [] }),
        ];
        let wanted = vec!["5512345".to_string(), "5512346".to_string()];
        let first = purchased_products_on_page(page.clone(), &wanted, &[]);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0]["boothId"], "5512345");
        // 前のページで見つけた商品は、次のページで重ねない。
        assert!(purchased_products_on_page(page, &wanted, &first).is_empty());
    }

    #[test]
    fn purchased_files_are_read_after_the_checkout_is_registered_and_never_download() {
        let source = include_str!("browser.rs");
        let production = &source[..source.find("#[cfg(test)]").unwrap()];
        let read = function_body(production, "pub(crate) async fn read_purchased_files");
        assert!(read.contains("ORDER_READER_BUSY.swap(true"));
        assert!(read.contains("library_walk_running()"));
        assert!(read.contains("WalkSection::Library"));
        assert!(read.contains("open_order_reader("));
        // ページの間のログアウトでは次のページを開かない。
        let loop_start = read.find("for page in").unwrap();
        assert!(
            read[loop_start..].find("SESSION_CLEARING").unwrap()
                < read[loop_start..].find("open_order_reader(").unwrap()
        );
        let opener = function_body(production, "fn open_order_reader");
        assert!(opener.find("SESSION_CLEARING").unwrap() < opener.find("add_child").unwrap());
        let page = function_body(production, "async fn read_library_reader_page");
        assert!(page.contains("settled_stop"));
        assert!(page.contains("BROWSER_AGE_MESSAGE"));
        let auto = include_str!("browser_auto.rs");
        let register = auto
            .find("db::browser_auto_register(&mut c, product)")
            .unwrap();
        let read_later = auto.find("browser::read_order_later(").unwrap();
        assert!(
            register < read_later,
            "ファイル一覧は商品を登録してから読む"
        );
    }

    /// 注文の詳細を読んだあと、間隔をあけずにライブラリを開かない。
    #[test]
    fn the_library_is_read_an_interval_after_the_order_detail() {
        let source = include_str!("browser.rs");
        let production = &source[..source.find("#[cfg(test)]").unwrap()];
        let later = function_body(production, "pub(crate) fn read_order_later");
        let detail = later.find("read_order_in_background(").unwrap();
        let pause = later.find("order_then_library_pause(").unwrap();
        let sleep = later.find("std::thread::sleep(pause)").unwrap();
        let library = later.find("read_purchased_files(").unwrap();
        assert!(detail < pause && pause < sleep && sleep < library);
        let interval = bounded_function(production, "async fn order_then_library_pause");
        assert!(interval.contains("booth_page_interval_ms"));
        assert!(interval.contains("with_db("));
    }

    #[test]
    fn the_order_reader_never_downloads_or_opens_windows() {
        let source = include_str!("browser.rs");
        let production = &source[..source.find("#[cfg(test)]").unwrap()];
        let reader = function_body(production, "fn open_order_reader");
        assert!(reader.contains(".on_download(|_, _| false)"));
        assert!(reader.contains("NewWindowResponse::Deny"));
        assert!(reader.contains(".hide()"));
        assert!(reader.contains("BackgroundThrottlingPolicy::Throttle"));
        let walk = function_body(production, "pub async fn import_purchases");
        assert!(walk.contains("WALK_RUNNING.swap(true"));
        assert!(walk.contains("download_job_armed()"));
        assert!(walk.contains("known_complete && !force_full"));
        assert!(walk.contains("walk.skip_detail()"));
    }
}
