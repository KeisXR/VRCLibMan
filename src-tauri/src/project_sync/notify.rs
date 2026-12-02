//! 「プロジェクト同期」の OS の通知（docs/project-sync.md の段階 5）。
//!
//! - 出すのは、利用者が選ぶまで止まる知らせ（競合）と、手を入れるまで同期が進まない知らせ（エラー）
//!   だけ（[`notifies`]）。ロック待ちとオフラインはエンジンが自分でやり直すので、タブの「通知」だけに出す。
//! - エンジンの知らせのフック（`project_sync.rs` の `new_service`）は [`queue`] を呼ぶだけで、
//!   少し待ってから（[`GATHER`]）まとめて 1 回だけ出す。どの知らせを出したかは、エンジンが知らせに振る
//!   番号（`StoredNotice::id`）で覚え、同じ番号は二度出さない（[`Ledger`]）。
//! - オフの間は `AppService` が無いので、フックも呼ばれず、[`flush`] も何も出さない。
//! - 出し方は `arrival_notice.rs` と同じ（Windows はアプリの識別子のトースト、ほかは通知プラグイン）。
//!   プロセス全体の AUMID は変えない。
//! - 押したときの行き先は、このモジュールが覚えた番号（[`Ledger::remember`]）から引く。Windows は
//!   トーストが `vrclibman://project-sync/notice/<番号>` を開き（`lib.rs` の `on_open_url` から
//!   [`open_urls`]）、ほかの OS は通知プラグインが押されたことを知らせる（[`on_action`]）。
//!   知らない番号は無視する（外のページが同じ URL を開いても、行き先は選べない）。
//!   行き先は画面が [`project_sync_take_route`] で 1 回だけ受け取る（常駐中に窓が無いときも、
//!   作り直した画面が起動時に受け取る）。

use std::collections::VecDeque;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};
use vcc_git_sync::autosync::{NoticeKind, ProjectStatus, SyncNotice};
use vcc_git_sync::service::{StoredNotice, notice_title};

use super::{ProjectSyncState, unpoisoned};

/// 続けて届いた知らせを 1 回の通知にまとめるまでの待ち（`arrival_notice.rs` と同じ長さ）。
pub(crate) const GATHER: Duration = Duration::from_millis(2500);
/// 通知を押したときに覚えておく行き先の数。古いものから捨てる。
const KEEP_TARGETS: usize = 32;
/// 複数の知らせをまとめたとき、本文に名前を並べる数。
const LIST_LINES: usize = 3;
/// 通知の番号の始まり（ほかの OS で、到着の通知の番号と重なりにくくするため）。
const TOKEN_BASE: u32 = 0x5053_0000;

/// 画面に行き先を取りに来させるイベント。
pub(crate) const ROUTE_EVENT: &str = "project-sync-open-route";
/// タブだけを開く行き先。
pub(crate) const TAB_ROUTE: &str = "#/project-sync";
/// Windows のトーストが押されたときに開く URL の頭。後ろに番号が付く。
pub(crate) const NOTICE_URL_PREFIX: &str = "vrclibman://project-sync/notice/";

const CLICK_LINE: &str = "クリックすると「プロジェクト同期」を開きます";

/// OS の通知を出す知らせか。競合（選ぶまで止まる）とエラー（フォルダが無い・Unity の異常終了の疑い・
/// 同期の途中で Unity が開かれた・サインインやリポジトリの問題・Git が無い など、手を入れるまで進まない）
/// だけ。ロック（ほかの PC が使用中）とオフライン（サーバーに届かない）は、エンジンが再試行するので出さない。
pub(crate) fn notifies(kind: NoticeKind) -> bool {
    match kind {
        NoticeKind::Conflict | NoticeKind::Error => true,
        NoticeKind::Lock | NoticeKind::Offline => false,
    }
}

/// 出した知らせと、押したときの行き先の帳面。`ProjectSyncState` が持ち、オフにすると空に戻す。
#[derive(Debug, Default)]
pub(crate) struct Ledger {
    /// ここまでの番号の知らせは見た（出したか、出さない種類だった）。
    seen: u64,
    /// まとめて出すのを待っている。
    scheduled: bool,
    next_token: u32,
    targets: VecDeque<(u32, String)>,
    /// 画面がまだ受け取っていない行き先。
    pending: Option<String>,
}

impl Ledger {
    /// まだ見ていない知らせのうち、OS の通知を出すもの。見たものはすべて「見た」にする
    /// （出さない種類も、あとで出し直さない）。
    pub(crate) fn take_new<'a>(&mut self, notices: &'a [StoredNotice]) -> Vec<&'a StoredNotice> {
        let fresh: Vec<&StoredNotice> = notices.iter().filter(|item| item.id > self.seen).collect();
        if let Some(last) = fresh.iter().map(|item| item.id).max() {
            self.seen = last;
        }
        fresh
            .into_iter()
            .filter(|item| notifies(item.notice.kind))
            .collect()
    }

    /// 押したときの行き先を覚え、その番号を返す。
    pub(crate) fn remember(&mut self, route: String) -> u32 {
        self.next_token = self.next_token.wrapping_add(1);
        let token = TOKEN_BASE.wrapping_add(self.next_token);
        self.targets.push_back((token, route));
        while self.targets.len() > KEEP_TARGETS {
            self.targets.pop_front();
        }
        token
    }

    pub(crate) fn route_for(&self, token: u32) -> Option<&str> {
        self.targets
            .iter()
            .find(|(known, _)| *known == token)
            .map(|(_, route)| route.as_str())
    }

    /// 押された通知の行き先を、画面が受け取るまで置いておく。知らない番号なら何もしない。
    pub(crate) fn open(&mut self, token: u32) -> bool {
        match self.route_for(token).map(str::to_string) {
            Some(route) => {
                self.pending = Some(route);
                true
            }
            None => false,
        }
    }

    pub(crate) fn take_pending(&mut self) -> Option<String> {
        self.pending.take()
    }
}

/// 知らせのプロジェクト名から、その行のパスを引く。いまのエンジンの `SyncNotice` にはパスが無く、
/// 名前（フォルダ名）だけなので、動いている同期の状態の中で名前が 1 つだけ合うときに限る
/// （段階 3 の画面の `noticeRowPath` と同じ考え方。同じ名前が 2 つ以上なら決めない）。
/// 後のエンジンの版で `SyncNotice` に `path` が足されるので、そのときはここだけをそれに替える。
pub(crate) fn row_for_notice(notice: &SyncNotice, statuses: &[ProjectStatus]) -> Option<String> {
    if let Some(exact) = statuses.iter().find(|status| status.path == notice.project) {
        return Some(exact.path.clone());
    }
    let mut named = statuses
        .iter()
        .filter(|status| status.name == notice.project);
    match (named.next(), named.next()) {
        (Some(only), None) => Some(only.path.clone()),
        _ => None,
    }
}

/// `encodeURIComponent` と同じ符号化（画面の `projectSyncRowHref` と同じ形にする）。
pub(crate) fn encode_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// 押したときの行き先。どの知らせも同じ 1 行を指すときはその行（競合ならタブが競合の画面も開く）、
/// 行が決まらないか、違う行が混ざるときはタブだけ。
pub(crate) fn click_route(selected: &[&StoredNotice], statuses: &[ProjectStatus]) -> String {
    let mut rows = selected
        .iter()
        .map(|item| row_for_notice(&item.notice, statuses));
    let Some(Some(first)) = rows.next() else {
        return TAB_ROUTE.to_string();
    };
    if rows.all(|row| row.as_deref() == Some(first.as_str())) {
        format!("{TAB_ROUTE}/item/{}", encode_component(&first))
    } else {
        TAB_ROUTE.to_string()
    }
}

/// 通知の見出しと本文。1 件はエンジンの見出し（`[競合] MyWorld` など）と、Git の詳しい文を除いた文。
/// 複数はまとめて 1 つにする。
pub(crate) fn message(selected: &[&StoredNotice]) -> Option<(String, String)> {
    match selected {
        [] => None,
        [one] => {
            let notice = &one.notice;
            let text = vcc_git_sync::failure_text::without_detail(&notice.message).trim();
            let lines = [notice.title.as_str(), text, CLICK_LINE]
                .into_iter()
                .filter(|line| !line.is_empty())
                .collect::<Vec<_>>();
            Some((notice_title(notice), lines.join("\n")))
        }
        many => {
            let mut lines: Vec<String> = many
                .iter()
                .take(LIST_LINES)
                .map(|item| format!("{}：{}", notice_title(&item.notice), item.notice.title))
                .collect();
            if many.len() > LIST_LINES {
                lines.push(format!("ほか {} 件", many.len() - LIST_LINES));
            }
            lines.push(CLICK_LINE.to_string());
            Some((
                format!(
                    "プロジェクト同期：確認が必要な知らせが {} 件あります",
                    many.len()
                ),
                lines.join("\n"),
            ))
        }
    }
}

/// エンジンの知らせのフックから呼ぶ。出す種類のときだけ、少し待ってからまとめて出す。
pub(crate) fn queue(app: &AppHandle, notice: &SyncNotice) {
    if !notifies(notice.kind) {
        return;
    }
    let Some(state) = app.try_state::<ProjectSyncState>() else {
        return;
    };
    {
        let mut ledger = unpoisoned(&state.notify);
        if ledger.scheduled {
            return;
        }
        ledger.scheduled = true;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("project-sync-notify".into())
        .spawn(move || {
            std::thread::sleep(GATHER);
            flush(&app);
        });
}

/// まだ出していない知らせをまとめて 1 つの通知にする。オフになっていたら何もしない。
fn flush(app: &AppHandle) {
    let Some(state) = app.try_state::<ProjectSyncState>() else {
        return;
    };
    // 先に「待っていない」に戻す。このあとに届いたものは次のまとまりになる。
    unpoisoned(&state.notify).scheduled = false;
    let Some(service) = state.current() else {
        return;
    };
    let notices = service.notices();
    let statuses = service.statuses();
    drop(service);
    let (title, body, token) = {
        let mut ledger = unpoisoned(&state.notify);
        let selected = ledger.take_new(&notices);
        let Some((title, body)) = message(&selected) else {
            return;
        };
        let token = ledger.remember(click_route(&selected, &statuses));
        (title, body, token)
    };
    if let Err(error) = show(app, &title, &body, token) {
        eprintln!("プロジェクト同期の通知を出せません: {error}");
    }
}

#[cfg(windows)]
fn show(app: &AppHandle, title: &str, body: &str, token: u32) -> Result<(), String> {
    let url = format!("{NOTICE_URL_PREFIX}{token}");
    crate::arrival_notice::show_toast(
        app,
        &crate::arrival_notice::toast_xml_launching(title, body, &url),
    )
}

#[cfg(not(windows))]
fn show(app: &AppHandle, title: &str, body: &str, token: u32) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    listen_actions(app);
    app.notification()
        .builder()
        .id(token as i32)
        .title(title)
        .body(body)
        .show()
        .map_err(|error| error.to_string())
}

/// ほかの OS では、通知プラグインが押された通知の番号を知らせる。初めて通知を出すときに 1 回だけ登録する
/// （オフのままの人には登録しない）。到着の通知（`arrival_notice.rs`）の受け手は窓を出すだけで、
/// こちらは知っている番号のときだけ行き先を置く。
#[cfg(not(windows))]
fn listen_actions(app: &AppHandle) {
    use tauri_plugin_notification::NotificationExt;
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let handle = app.clone();
        let _ = app.notification().on_action(move |performed| {
            if let Some(id) = performed.notification().map(|item| item.id()) {
                on_action(&handle, id as u32);
            }
        });
    });
}

#[cfg(not(windows))]
fn on_action(app: &AppHandle, token: u32) {
    open_token(app, token);
}

/// `vrclibman://project-sync/notice/<番号>` の番号。ほかの形は None。
pub(crate) fn token_of(url: &str) -> Option<u32> {
    let lower = url.to_ascii_lowercase();
    let rest = lower.strip_prefix(NOTICE_URL_PREFIX)?;
    let rest = rest.trim_end_matches('/');
    if rest.is_empty() || !rest.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    rest.parse().ok()
}

/// `lib.rs` の `on_open_url` から。プロジェクト同期の通知の URL で、覚えている番号のときだけ、
/// 行き先を置いて画面に知らせる（窓を前に出すのは `lib.rs` の既存の処理）。オフの間は何もしない。
pub(crate) fn open_urls<'a>(app: &AppHandle, urls: impl IntoIterator<Item = &'a str>) {
    for token in urls.into_iter().filter_map(token_of) {
        open_token(app, token);
    }
}

fn open_token(app: &AppHandle, token: u32) {
    let Some(state) = app.try_state::<ProjectSyncState>() else {
        return;
    };
    if state.current().is_none() {
        return;
    }
    if !unpoisoned(&state.notify).open(token) {
        return;
    }
    let _ = app.emit_to("main", ROUTE_EVENT, ());
    crate::presence::show_main_later(app);
}

/// 押された通知の行き先を 1 回だけ返す。メイン画面からだけ。オフの間は無い。
#[tauri::command]
pub fn project_sync_take_route(
    view: tauri::Webview,
    sync: tauri::State<'_, ProjectSyncState>,
) -> Option<String> {
    if view.label() != "main" {
        return None;
    }
    sync.current()?;
    unpoisoned(&sync.notify).take_pending()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notice(id: u64, project: &str, kind: NoticeKind, title: &str) -> StoredNotice {
        StoredNotice {
            id,
            notice: SyncNotice {
                project: project.into(),
                kind,
                title: title.into(),
                message: "両方が変更しました。".into(),
                at: "2026-12-01T10:00:00+09:00".into(),
            },
        }
    }

    fn status(path: &str, name: &str) -> ProjectStatus {
        ProjectStatus {
            path: path.into(),
            name: name.into(),
            state: "idle".into(),
            phase: String::new(),
            message: String::new(),
            dirty: false,
            unity_running: false,
            unity_source: String::new(),
            unity_process_check: "ok".into(),
            last_run: None,
            last_ok: None,
        }
    }

    #[test]
    fn only_conflicts_and_errors_become_os_notifications() {
        assert!(notifies(NoticeKind::Conflict));
        assert!(notifies(NoticeKind::Error));
        assert!(!notifies(NoticeKind::Lock), "the engine retries a lock");
        assert!(!notifies(NoticeKind::Offline), "the engine retries offline");
    }

    #[test]
    fn each_notice_id_is_notified_once_and_quiet_kinds_are_skipped() {
        let mut ledger = Ledger::default();
        let first = vec![
            notice(1, "MyWorld", NoticeKind::Offline, "サーバーに届きません"),
            notice(2, "MyWorld", NoticeKind::Conflict, "競合しました"),
        ];
        let picked: Vec<u64> = ledger.take_new(&first).iter().map(|n| n.id).collect();
        assert_eq!(picked, [2]);
        assert!(ledger.take_new(&first).is_empty(), "never twice");
        let mut more = first.clone();
        more.push(notice(3, "MyWorld", NoticeKind::Lock, "ロックで送れません"));
        more.push(notice(
            4,
            "MyAvatar",
            NoticeKind::Error,
            "同期できませんでした",
        ));
        let picked: Vec<u64> = ledger.take_new(&more).iter().map(|n| n.id).collect();
        assert_eq!(picked, [4]);
        // A dismissed (gone) notice does not make an old one come back.
        let after_dismiss = vec![more[3].clone()];
        assert!(ledger.take_new(&after_dismiss).is_empty());
    }

    #[test]
    fn several_notices_become_one_notification() {
        let items = [
            notice(1, "MyWorld", NoticeKind::Conflict, "競合しました"),
            notice(2, "MyAvatar", NoticeKind::Error, "フォルダが見つかりません"),
            notice(3, "Room", NoticeKind::Error, "同期できませんでした"),
            notice(4, "Stage", NoticeKind::Error, "同期できませんでした"),
        ];
        let selected: Vec<&StoredNotice> = items.iter().collect();
        let (title, body) = message(&selected).unwrap();
        assert_eq!(title, "プロジェクト同期：確認が必要な知らせが 4 件あります");
        assert_eq!(
            body,
            "[競合] MyWorld：競合しました\n[エラー] MyAvatar：フォルダが見つかりません\n[エラー] Room：同期できませんでした\nほか 1 件\nクリックすると「プロジェクト同期」を開きます"
        );
        let one = [&items[0]];
        let (title, body) = message(&one).unwrap();
        assert_eq!(title, "[競合] MyWorld");
        assert_eq!(
            body,
            "競合しました\n両方が変更しました。\nクリックすると「プロジェクト同期」を開きます"
        );
        assert_eq!(message(&[]), None);
    }

    #[test]
    fn a_click_opens_the_row_found_by_name_or_only_the_tab() {
        let statuses = vec![
            status("X:\\Sync\\MyWorld", "MyWorld"),
            status("X:\\Sync\\Twin", "Twin"),
            status("Y:\\Sync\\Twin", "Twin"),
        ];
        let world = notice(1, "MyWorld", NoticeKind::Conflict, "競合しました");
        assert_eq!(
            click_route(&[&world], &statuses),
            "#/project-sync/item/X%3A%5CSync%5CMyWorld"
        );
        let twin = notice(2, "Twin", NoticeKind::Error, "同期できませんでした");
        assert_eq!(
            click_route(&[&twin], &statuses),
            TAB_ROUTE,
            "ambiguous name"
        );
        let gone = notice(3, "Gone", NoticeKind::Error, "フォルダが見つかりません");
        assert_eq!(click_route(&[&gone], &statuses), TAB_ROUTE);
        let again = notice(4, "MyWorld", NoticeKind::Error, "同期できませんでした");
        assert_eq!(
            click_route(&[&world, &again], &statuses),
            "#/project-sync/item/X%3A%5CSync%5CMyWorld",
            "the same row twice"
        );
        assert_eq!(click_route(&[&world, &twin], &statuses), TAB_ROUTE);
        assert_eq!(
            encode_component("/home/alice/My World (1)"),
            "%2Fhome%2Falice%2FMy%20World%20(1)"
        );
        assert_eq!(
            encode_component("ワールド"),
            "%E3%83%AF%E3%83%BC%E3%83%AB%E3%83%89"
        );
    }

    #[test]
    fn only_remembered_tokens_route_and_each_route_is_taken_once() {
        let mut ledger = Ledger::default();
        let token = ledger.remember("#/project-sync/item/MyWorld".into());
        assert!(!ledger.open(token + 1), "unknown token");
        assert_eq!(ledger.take_pending(), None);
        assert!(ledger.open(token));
        assert_eq!(
            ledger.take_pending().as_deref(),
            Some("#/project-sync/item/MyWorld")
        );
        assert_eq!(ledger.take_pending(), None);
        for index in 0..KEEP_TARGETS {
            ledger.remember(format!("#/project-sync/item/{index}"));
        }
        assert!(!ledger.open(token), "old targets are dropped");
    }

    #[test]
    fn the_toast_url_carries_only_a_number() {
        assert_eq!(
            token_of("vrclibman://project-sync/notice/1347616769"),
            Some(1347616769)
        );
        assert_eq!(token_of("VRCLIBMAN://project-sync/notice/7/"), Some(7));
        assert_eq!(token_of("vrclibman://open"), None);
        assert_eq!(token_of("vrclibman://project-sync/notice/"), None);
        assert_eq!(token_of("vrclibman://project-sync/notice/1?x=2"), None);
        assert_eq!(token_of("vrclibman://project-sync/notice/../open"), None);
        assert_eq!(
            token_of("https://forgejo.example.test/project-sync/notice/1"),
            None
        );
    }

    #[test]
    fn nothing_is_notified_or_routed_while_off() {
        let state = ProjectSyncState::default();
        assert!(state.current().is_none());
        // `flush` and `open_token` return before touching the ledger while off.
        let source = include_str!("notify.rs").replace("\r\n", "\n");
        let flush_body = &source[source.find("fn flush(").unwrap()..];
        let flush_body = &flush_body[..flush_body.find("\n}\n").unwrap()];
        assert!(flush_body.contains("let Some(service) = state.current() else"));
        let open_body = &source[source.find("fn open_token(").unwrap()..];
        let open_body = &open_body[..open_body.find("\n}\n").unwrap()];
        assert!(open_body.contains("state.current().is_none()"));
    }
}
