//! One public `items/{id}.json` read per product.
//! No session header, no age-gate bypass, and nothing from an adult or age response is kept.

use crate::library_walk;
use crate::model::UNAVAILABLE_DESCRIPTION;
use reqwest::StatusCode;
use reqwest::header::{ACCEPT, CONTENT_TYPE, LOCATION, USER_AGENT};
use serde_json::Value;
use std::time::{Duration, Instant};
use url::Url;

pub const BODY_LIMIT: usize = 1_000_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicItem {
    pub description: String,
    pub shop: String,
    pub category_id: Option<i64>,
    pub category_name: String,
    pub category_parent: String,
    pub tags: Vec<String>,
    pub is_free: Option<bool>,
    pub is_adult: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DetailOutcome {
    Public(PublicItem),
    /// `is_adult` was true. The rest of the payload is discarded.
    Adult,
    /// Age check, login wall, or a non-JSON page. Nothing from the body is kept.
    AgeGate,
    Missing,
    /// 429 / 503 / transport. Leave the product unchecked and stop the batch.
    RetryLater,
    /// This item did not yield a usable document. Try it again next time.
    Again,
}

pub fn should_request_detail(is_adult: Option<bool>, already_checked: bool) -> bool {
    !already_checked && is_adult != Some(true)
}

pub fn item_json_url(booth_id: &str) -> Result<Url, String> {
    if !(4..=12).contains(&booth_id.len()) || !booth_id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("商品IDを特定できません".into());
    }
    let url = Url::parse(&format!("https://booth.pm/ja/items/{booth_id}.json"))
        .map_err(|_| "商品情報のURLを作れません".to_string())?;
    if !is_item_json_url(&url) || age_gate_url(&url) {
        return Err("このURLへは移動しません".into());
    }
    Ok(url)
}

pub fn age_gate_url(url: &Url) -> bool {
    if url.scheme() != "https" {
        return true;
    }
    let path = url.path().to_ascii_lowercase();
    let query = url.query().unwrap_or("").to_ascii_lowercase();
    let haystack = format!("{path}?{query}");
    [
        "age_verification",
        "age-verification",
        "age_check",
        "r18",
        "r-18",
    ]
    .iter()
    .any(|token| haystack.contains(token))
}

pub fn is_item_json_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("booth.pm")
        && url
            .path()
            .trim_end_matches('/')
            .to_ascii_lowercase()
            .ends_with(".json")
        && url.path().contains("/items/")
}

pub fn classify_http(
    status: u16,
    final_url: &str,
    content_type: &str,
    body: &str,
) -> DetailOutcome {
    gate_http(status, final_url, content_type, body).unwrap_or_else(|| interpret_json(body))
}

/// Everything except the JSON body itself: age gates, login walls, 404, rate limits, HTML.
/// `None` means the body is an item document and may be read.
pub(crate) fn gate_http(
    status: u16,
    final_url: &str,
    content_type: &str,
    body: &str,
) -> Option<DetailOutcome> {
    let url = Url::parse(final_url).ok();
    if url.as_ref().is_none_or(age_gate_url) {
        return Some(DetailOutcome::AgeGate);
    }
    if status == 404 {
        return Some(DetailOutcome::Missing);
    }
    if status == 401 || status == 403 {
        return Some(DetailOutcome::AgeGate);
    }
    if status == 429 || status == 503 || !(200..300).contains(&status) {
        return Some(if status == 429 || status == 503 {
            DetailOutcome::RetryLater
        } else {
            DetailOutcome::Again
        });
    }
    let url = url.expect("url");
    if !is_item_json_url(&url) {
        return Some(DetailOutcome::Again);
    }
    let ctype = content_type.to_ascii_lowercase();
    let trimmed = body.trim_start();
    if ctype.contains("html") || trimmed.starts_with('<') {
        return Some(DetailOutcome::AgeGate);
    }
    if body.len() > BODY_LIMIT {
        return Some(DetailOutcome::Again);
    }
    None
}

pub fn interpret_json(body: &str) -> DetailOutcome {
    let value: Value = match serde_json::from_str(body) {
        Ok(value) => value,
        Err(_) => return DetailOutcome::Again,
    };
    let Some(map) = value.as_object() else {
        return DetailOutcome::Again;
    };
    if flag(map, &["is_adult", "isAdult"]) == Some(true) {
        return DetailOutcome::Adult;
    }
    let category = map.get("category").and_then(Value::as_object);
    let (category_id, category_name, category_parent) = if let Some(category) = category {
        let id = category.get("id").and_then(json_i64);
        let name = clip(&raw_text(category.get("name")), 80);
        let parent = match category.get("parent") {
            Some(Value::String(text)) => clip(text.trim(), 80),
            Some(Value::Object(parent)) => clip(&raw_text(parent.get("name")), 80),
            _ => String::new(),
        };
        (id, name, parent)
    } else {
        (None, String::new(), String::new())
    };
    DetailOutcome::Public(PublicItem {
        description: clip(&raw_text(map.get("description")), 8000),
        shop: shop_name(map.get("shop")),
        category_id,
        category_name,
        category_parent,
        tags: tag_names(map.get("tags")),
        is_free: price_is_free(map.get("price")),
        is_adult: flag(map, &["is_adult", "isAdult"]),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchReport {
    pub http_status: Option<u16>,
    pub outcome: DetailOutcome,
}

/// One public item document, without a session. The redirect walk refuses age gates.
pub(crate) enum ItemDocument {
    Body {
        status: u16,
        final_url: String,
        content_type: String,
        body: String,
    },
    AgeGate,
    Again,
}

/// The client for public item documents. It keeps no cookies and follows no redirect by itself.
fn public_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| "商品情報を確認できません".to_string())
}

/// The one request this module sends, also for the free file list, the asset update check and
/// gift prices. It says what it wants and which app asks; nothing in it identifies the user.
/// A test sends it to a local server and reads the headers that arrive.
fn public_request(client: &reqwest::Client, url: Url) -> reqwest::RequestBuilder {
    client
        .get(url)
        .header(ACCEPT, "application/json")
        .header(USER_AGENT, "VRCLibMan")
}

/// Every public `items/{id}.json` read in the app (the walk's detail fill, the asset update check,
/// the free file list, gift prices) takes this one turn, so two features never send overlapping
/// streams to BOOTH. A turn starts only `PUBLIC_GAP` after the previous one ended.
static PUBLIC_GATE: tokio::sync::Mutex<Option<Instant>> = tokio::sync::Mutex::const_new(None);

/// The shortest time between two public item reads, whoever asks. The setting's page interval is
/// at most one second and the detail fill never goes faster than `DETAIL_DELAY`, so this is the
/// configured spacing for item JSON (`library_walk::detail_pause`).
pub const PUBLIC_GAP: Duration = library_walk::DETAIL_DELAY;

/// How long to wait before the next turn may start.
fn gate_wait(last_end: Option<Instant>, now: Instant, gap: Duration) -> Duration {
    match last_end {
        Some(end) => (end + gap).saturating_duration_since(now),
        None => Duration::ZERO,
    }
}

/// One turn at the public item gate. The end of the turn is recorded when it is dropped, after the
/// response body has been read (or the request failed). No database lock is held while waiting.
pub(crate) struct PublicTurn {
    guard: tokio::sync::MutexGuard<'static, Option<Instant>>,
}

impl Drop for PublicTurn {
    fn drop(&mut self) {
        *self.guard = Some(Instant::now());
    }
}

async fn take_turn(
    gate: &'static tokio::sync::Mutex<Option<Instant>>,
    gap: Duration,
) -> PublicTurn {
    let guard = gate.lock().await;
    let wait = gate_wait(*guard, Instant::now(), gap);
    if !wait.is_zero() {
        tokio::time::sleep(wait).await;
    }
    PublicTurn { guard }
}

pub(crate) async fn public_turn() -> PublicTurn {
    take_turn(&PUBLIC_GATE, PUBLIC_GAP).await
}

pub(crate) async fn fetch_item_document(
    booth_id: &str,
) -> Result<(Option<u16>, ItemDocument), String> {
    let mut current = item_json_url(booth_id)?;
    let client = public_client()?;
    let _turn = public_turn().await;
    let mut last_status = None;
    for _ in 0..3 {
        if age_gate_url(&current) || !is_item_json_url(&current) {
            return Ok((last_status, ItemDocument::AgeGate));
        }
        let response = public_request(&client, current.clone())
            .send()
            .await
            .map_err(|_| "商品情報を確認できません".to_string())?;
        let status = response.status();
        last_status = Some(status.as_u16());
        if is_redirect(status) {
            let Some(location) = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
            else {
                return Ok((last_status, ItemDocument::Again));
            };
            let Ok(joined) = current.join(location) else {
                return Ok((last_status, ItemDocument::Again));
            };
            if age_gate_url(&joined) {
                return Ok((last_status, ItemDocument::AgeGate));
            }
            if !is_item_json_url(&joined) {
                return Ok((last_status, ItemDocument::Again));
            }
            current = joined;
            continue;
        }
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string();
        let final_url = response.url().to_string();
        let Some(body) = read_capped_body(response, BODY_LIMIT).await? else {
            return Ok((last_status, ItemDocument::Again));
        };
        return Ok((
            last_status,
            ItemDocument::Body {
                status: status.as_u16(),
                final_url,
                content_type,
                body,
            },
        ));
    }
    Ok((last_status, ItemDocument::Again))
}

/// The body as text, read chunk by chunk and abandoned as soon as it passes `limit` bytes
/// (or when `Content-Length` already says it will). `None` for a body that is too large.
async fn read_capped_body(
    mut response: reqwest::Response,
    limit: usize,
) -> Result<Option<String>, String> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Ok(None);
    }
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "商品情報を確認できません".to_string())?
    {
        if bytes.len() + chunk.len() > limit {
            return Ok(None);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

pub async fn fetch_public_item(booth_id: &str) -> Result<FetchReport, String> {
    let (http_status, document) = fetch_item_document(booth_id).await?;
    let outcome = match document {
        ItemDocument::Body {
            status,
            final_url,
            content_type,
            body,
        } => classify_http(status, &final_url, &content_type, &body),
        ItemDocument::AgeGate => DetailOutcome::AgeGate,
        ItemDocument::Again => DetailOutcome::Again,
    };
    Ok(FetchReport {
        http_status,
        outcome,
    })
}

/// Last four digits only. The line never includes the title, description, tags, or shop.
/// Counted in characters, so an id that is not ASCII digits can never split a character (a panic
/// aborts a release build).
pub fn id_tail(booth_id: &str) -> &str {
    let start = booth_id
        .char_indices()
        .rev()
        .nth(3)
        .map_or(0, |(index, _)| index);
    &booth_id[start..]
}

pub fn detail_log_line(
    booth_id: &str,
    http_status: Option<u16>,
    outcome: &DetailOutcome,
    interval_ms: u64,
) -> String {
    let status = http_status
        .map(|code| code.to_string())
        .unwrap_or_else(|| "-".into());
    let kind = match outcome {
        DetailOutcome::Public(_) => "成功",
        DetailOutcome::Adult | DetailOutcome::AgeGate => "年齢制限",
        DetailOutcome::Missing => "公開終了",
        DetailOutcome::RetryLater => "再試行",
        DetailOutcome::Again => "失敗",
    };
    format!(
        "商品情報 {} HTTP{status} {kind} 間隔{interval_ms}ms",
        id_tail(booth_id)
    )
}

pub fn unavailable_description() -> &'static str {
    UNAVAILABLE_DESCRIPTION
}

fn is_redirect(status: StatusCode) -> bool {
    matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308)
}

fn shop_name(value: Option<&Value>) -> String {
    match value {
        Some(Value::Object(shop)) => clip(&raw_text(shop.get("name")), 120),
        Some(Value::String(text)) => clip(text.trim(), 120),
        _ => String::new(),
    }
}

fn tag_names(value: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(items)) = value else {
        return Vec::new();
    };
    let mut tags = Vec::new();
    for item in items {
        let name = match item {
            Value::String(text) => clip(text.trim(), 40),
            Value::Object(map) => clip(&raw_text(map.get("name")), 40),
            _ => continue,
        };
        if name.is_empty() || tags.iter().any(|existing| existing == &name) {
            continue;
        }
        tags.push(name);
        if tags.len() == 40 {
            break;
        }
    }
    tags
}

pub(crate) fn flag(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<bool> {
    for key in keys {
        if let Some(value) = map.get(*key) {
            return match value {
                Value::Bool(bit) => Some(*bit),
                Value::Number(number) => number.as_u64().map(|number| number != 0),
                _ => None,
            };
        }
    }
    None
}

pub(crate) fn price_is_free(value: Option<&Value>) -> Option<bool> {
    match value {
        Some(Value::Number(number)) => number.as_f64().map(|price| price == 0.0),
        Some(Value::String(text)) if text.contains("無料") => Some(true),
        Some(Value::String(text)) => {
            let digits: String = text.chars().filter(|ch| ch.is_ascii_digit()).collect();
            if digits.is_empty() {
                None
            } else {
                digits.parse::<u64>().ok().map(|price| price == 0)
            }
        }
        _ => None,
    }
}

fn raw_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.trim().to_string(),
        _ => String::new(),
    }
}

fn json_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
    .filter(|id| (1..1_000_000).contains(id))
}

fn clip(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

pub fn detail_pause_ms(page_delay_ms: u64) -> u64 {
    library_walk::detail_pause(Duration::from_millis(page_delay_ms)).as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adult_json_keeps_nothing() {
        let body = r#"{"id":424242,"is_adult":true,"name":"ダミー","description":"残してはいけない説明","category":{"id":209,"name":"3D衣装","parent":{"name":"3Dモデル"}},"tags":[{"name":"ダミー"}]}"#;
        assert_eq!(interpret_json(body), DetailOutcome::Adult);
        let html = classify_http(
            200,
            "https://booth.pm/age_verification",
            "text/html",
            "<html>年齢確認</html>",
        );
        assert_eq!(html, DetailOutcome::AgeGate);
        assert_eq!(
            classify_http(
                401,
                "https://booth.pm/ja/items/424242.json",
                "text/html",
                ""
            ),
            DetailOutcome::AgeGate
        );
        assert_eq!(
            classify_http(
                404,
                "https://booth.pm/ja/items/424242.json",
                "application/json",
                ""
            ),
            DetailOutcome::Missing
        );
        assert_eq!(
            classify_http(
                429,
                "https://booth.pm/ja/items/424242.json",
                "application/json",
                ""
            ),
            DetailOutcome::RetryLater
        );
    }

    #[test]
    fn public_json_keeps_category_and_tags() {
        let body = r#"{"id":424242,"is_adult":false,"name":"ダミー衣装","description":"説明です","price":0,"shop":{"name":"ダミー工房"},"category":{"id":209,"name":"3D衣装","parent":{"name":"3Dモデル"}},"tags":[{"name":"VRChat"},"ダミー"]}"#;
        match interpret_json(body) {
            DetailOutcome::Public(item) => {
                assert_eq!(item.category_id, Some(209));
                assert_eq!(item.category_name, "3D衣装");
                assert_eq!(item.category_parent, "3Dモデル");
                assert_eq!(item.tags, vec!["VRChat".to_string(), "ダミー".to_string()]);
                assert_eq!(item.description, "説明です");
                assert_eq!(item.shop, "ダミー工房");
                assert_eq!(item.is_free, Some(true));
                assert_eq!(item.is_adult, Some(false));
            }
            other => panic!("expected public item, got {other:?}"),
        }
    }

    #[test]
    fn html_and_age_redirects_are_not_parsed_as_items() {
        assert_eq!(
            classify_http(
                200,
                "https://booth.pm/ja/items/424242.json",
                "text/html",
                "<html><title>年齢確認</title></html>"
            ),
            DetailOutcome::AgeGate
        );
        assert!(age_gate_url(
            &Url::parse("https://www.pixiv.net/age_verification.php").unwrap()
        ));
        assert!(!should_request_detail(Some(true), false));
        assert!(!should_request_detail(Some(false), true));
        assert!(should_request_detail(None, false));
        assert!(item_json_url("424242").unwrap().path().ends_with(".json"));
        assert!(item_json_url("../secret").is_err());
        assert_eq!(detail_pause_ms(250), 3000);
        assert_eq!(detail_pause_ms(1000), 3000);
    }

    #[test]
    fn detail_log_lines_keep_only_the_tail_status_and_kind() {
        let public = DetailOutcome::Public(PublicItem {
            description: "残してはいけない説明".to_string(),
            shop: "架空工房".to_string(),
            category_id: Some(209),
            category_name: "3D衣装".into(),
            category_parent: "3Dモデル".into(),
            tags: vec!["衣装".into()],
            is_free: Some(false),
            is_adult: Some(false),
        });
        let line = detail_log_line("42424299", Some(200), &public, 3000);
        assert_eq!(line, "商品情報 4299 HTTP200 成功 間隔3000ms");
        assert!(!line.contains("42424299"));
        assert!(!line.contains("残してはいけない"));
        assert!(!line.contains("架空工房"));
        assert!(!line.contains("衣装"));
        assert_eq!(
            detail_log_line("8800881", Some(200), &DetailOutcome::Adult, 3000),
            "商品情報 0881 HTTP200 年齢制限 間隔3000ms"
        );
        assert_eq!(
            detail_log_line("8800881", Some(404), &DetailOutcome::Missing, 1000),
            "商品情報 0881 HTTP404 公開終了 間隔1000ms"
        );
        assert_eq!(
            detail_log_line("12", None, &DetailOutcome::Again, 3000),
            "商品情報 12 HTTP- 失敗 間隔3000ms"
        );
    }

    #[test]
    fn id_tail_counts_characters_and_never_splits_one() {
        assert_eq!(id_tail("42424299"), "4299");
        assert_eq!(id_tail("12"), "12");
        assert_eq!(id_tail(""), "");
        assert_eq!(id_tail("1234"), "1234");
        // Not a real id, but a log line must not abort the app.
        assert_eq!(id_tail("商品番号１２３４５"), "２３４５");
        assert_eq!(id_tail("aé"), "aé");
        assert_eq!(id_tail("xxé€𝄞1"), "é€𝄞1");
    }

    #[test]
    fn the_public_gate_spaces_turns_from_the_end_of_the_last_one() {
        let now = Instant::now();
        let gap = Duration::from_secs(3);
        assert_eq!(gate_wait(None, now, gap), Duration::ZERO);
        assert_eq!(gate_wait(Some(now), now, gap), gap);
        let long_ago = now - Duration::from_secs(10);
        assert_eq!(gate_wait(Some(long_ago), now, gap), Duration::ZERO);
        assert_eq!(PUBLIC_GAP, library_walk::DETAIL_DELAY);
    }

    /// Two features asking at once take turns: the second starts only after the first ended
    /// and the gap passed, and the two never overlap.
    #[test]
    fn concurrent_public_reads_never_overlap() {
        static GATE: tokio::sync::Mutex<Option<Instant>> = tokio::sync::Mutex::const_new(None);
        static INSIDE: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let gap = Duration::from_millis(150);
        let spans = tauri::async_runtime::block_on(async move {
            let one = move || async move {
                let turn = take_turn(&GATE, gap).await;
                let start = Instant::now();
                assert_eq!(INSIDE.fetch_add(1, std::sync::atomic::Ordering::SeqCst), 0);
                tokio::time::sleep(Duration::from_millis(50)).await;
                INSIDE.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                let end = Instant::now();
                drop(turn);
                (start, end)
            };
            let a = tauri::async_runtime::spawn(one());
            let b = tauri::async_runtime::spawn(one());
            vec![a.await.unwrap(), b.await.unwrap()]
        });
        let mut spans = spans;
        spans.sort();
        assert!(spans[1].0 >= spans[0].1 + gap, "{spans:?}");
    }

    #[test]
    fn the_fetcher_gives_up_on_a_body_past_the_limit_without_reading_it_all() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let served = std::thread::spawn(move || {
            // With Content-Length larger than the limit.
            let request = server.recv().unwrap();
            let _ = request.respond(tiny_http::Response::from_data(vec![b' '; 4096]));
            // Without Content-Length (chunked), larger than the limit.
            let request = server.recv().unwrap();
            let body = std::io::Cursor::new(vec![b' '; 4096]);
            let _ = request.respond(tiny_http::Response::new(
                tiny_http::StatusCode(200),
                Vec::new(),
                body,
                None,
                None,
            ));
            // A small body within the limit.
            let request = server.recv().unwrap();
            let _ = request.respond(tiny_http::Response::from_string("{\"id\":1}"));
        });
        let url = Url::parse(&format!("http://127.0.0.1:{port}/ja/items/1234.json")).unwrap();
        tauri::async_runtime::block_on(async {
            let client = public_client().unwrap();
            for _ in 0..2 {
                let response = public_request(&client, url.clone()).send().await.unwrap();
                assert_eq!(read_capped_body(response, 1024).await.unwrap(), None);
            }
            let response = public_request(&client, url.clone()).send().await.unwrap();
            assert_eq!(
                read_capped_body(response, 1024).await.unwrap().as_deref(),
                Some("{\"id\":1}")
            );
        });
        served.join().unwrap();
    }

    #[test]
    fn every_public_item_read_takes_the_shared_turn_and_reads_a_capped_body() {
        let source = include_str!("booth_detail.rs");
        let production = &source[..source.find("#[cfg(test)]").unwrap()];
        let start = production
            .find("pub(crate) async fn fetch_item_document")
            .unwrap();
        let body = &production[start..];
        let body = &body[..body.find("\npub ").unwrap_or(body.len())];
        assert!(body.find("public_turn().await").unwrap() < body.find(".send()").unwrap());
        assert!(body.contains("read_capped_body("));
        assert!(!body.contains(".text()"));
        // The only place a public request is sent.
        assert_eq!(production.matches("public_request(&client").count(), 1);
    }

    /// What a real server receives. The first answer sets a cookie and redirects; the client
    /// must not follow it by itself, and the next request must not carry the cookie back.
    #[test]
    fn the_fetcher_sends_no_cookie_even_after_a_response_sets_one() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let seen = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for _ in 0..2 {
                let request = server.recv().unwrap();
                seen.push((
                    request.url().to_string(),
                    request
                        .headers()
                        .iter()
                        .map(|header| header.field.to_string().to_ascii_lowercase())
                        .collect::<Vec<_>>(),
                ));
                let header = |text: &str| text.parse::<tiny_http::Header>().unwrap();
                let response = tiny_http::Response::from_string("{}")
                    .with_status_code(302)
                    .with_header(header("Set-Cookie: _plaza_session_nktz7u=secret; Path=/"))
                    .with_header(header("Location: /somewhere-else"));
                request.respond(response).unwrap();
            }
            seen
        });
        let url = Url::parse(&format!("http://127.0.0.1:{port}/ja/items/1234.json")).unwrap();
        tauri::async_runtime::block_on(async {
            let client = public_client().unwrap();
            for _ in 0..2 {
                let response = public_request(&client, url.clone()).send().await.unwrap();
                assert_eq!(
                    response.status().as_u16(),
                    302,
                    "the redirect is not followed"
                );
                assert!(response.headers().contains_key("set-cookie"));
            }
        });
        let seen = seen.join().unwrap();
        assert_eq!(seen.len(), 2);
        for (path, headers) in &seen {
            assert_eq!(path, "/ja/items/1234.json");
            for forbidden in ["cookie", "authorization", "referer", "origin"] {
                assert!(
                    !headers.iter().any(|name| name == forbidden),
                    "{forbidden} was sent: {headers:?}"
                );
            }
            assert!(headers.iter().any(|name| name == "user-agent"));
        }
    }
}
