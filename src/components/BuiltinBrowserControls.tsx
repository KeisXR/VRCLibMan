import { useEffect, useState } from "react";
import { api, listenProgress } from "../api";
import { useShell } from "../App";
import { activeJob } from "../progress";
import type { LibraryWalkReport } from "../types";
import { ProgressTrack, errorText } from "../ui";
import { SettingRow } from "./SettingRow";
import { confirmAction } from "../confirm";

/**
 * 「ライブラリ全取得」の説明。かかる時間の目安は Rust の `library_walk::DETAIL_DELAY_MS`（1 件 3 秒以上）から。
 * 公開情報は読んでいない商品だけを読み、中止しても次回は続きから読む。
 */
export const WALK_HELP =
  "ライブラリ、ギフト、無料ダウンロードを1ページずつ読み、最後まで読めたら続けて未分類の商品を分類します。" +
  "公開情報（カテゴリとタグ）をまだ読んでいない商品は1件ずつ約3秒おきに確認するので、初回は100件でおよそ5分かかります。" +
  "中止しても、公開情報は次回続きから確認します。";

/** Import page actions for the built-in browser: open, import the current page, and walk the library. */
export function BuiltinBrowserImport() {
  const { refresh, notify, fail, refreshAccount, progressBoard } = useShell();
  const [busy, setBusy] = useState(false);
  const [walking, setWalking] = useState(false);
  const [walkMessage, setWalkMessage] = useState("");
  const [walkReport, setWalkReport] = useState<LibraryWalkReport | null>(null);
  const boardWalk = activeJob(progressBoard, "browser-library");
  const walkingNow = walking || boardWalk !== null;
  const shownWalkMessage = boardWalk?.message || walkMessage;

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void listenProgress((progress) => {
      if (alive && progress.job === "browser-library") setWalkMessage(progress.message);
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function walk() {
    setWalking(true);
    setBusy(true);
    setWalkReport(null);
    try {
      const result = await api.importBoothLibrary();
      setWalkReport(result);
      const counts = `追加 ${result.inserted} 件、更新 ${result.updated} 件`;
      if (result.notice) fail(`${counts}。${result.notice}`);
      else if (result.cancelled) notify(`中止しました。${counts}`);
      else if (result.classifying) notify(`${counts}。続けて未分類の商品を分類しています`);
      else notify(counts);
      refresh();
      refreshAccount();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
      setWalking(false);
    }
  }

  return (
    <>
      <SettingRow id="import-builtin-browser" label="内蔵ブラウザ" note="BOOTH へのログインと年齢確認は、開いたブラウザで行います。">
        <div className="row-actions">
          <button className="button secondary" type="button" disabled={busy} onClick={() => void run(() => api.openBoothBrowser())}>
            ブラウザを開く
          </button>
          <button className="button secondary" type="button" disabled={busy} onClick={() => void run(() => api.showBoothLibrary())}>
            ライブラリを開く
          </button>
        </div>
      </SettingRow>
      <SettingRow
        id="import-library-walk"
        label="商品情報を取得"
        help={WALK_HELP}
        note="ファイルはダウンロードしません。"
      >
        <div className="row-actions">
        <button className="button primary" type="button" disabled={busy || walkingNow} onClick={() => void walk()}>
          ライブラリ全取得
        </button>
        <button
          className="button secondary"
          type="button"
          disabled={!walkingNow}
          onClick={() => void api.cancelBoothLibrary().catch((err) => fail(errorText(err)))}
        >
          中止
        </button>
        </div>
      </SettingRow>
      {((walkingNow && (shownWalkMessage || boardWalk)) || walkReport) && <div className="section-body">
      {walkingNow && (
        <div className="inline-progress" role="status">
          <p className="meta">{shownWalkMessage || "ライブラリを読み込んでいます"}</p>
          <ProgressTrack
            current={boardWalk?.current ?? 0}
            total={boardWalk?.total ?? 0}
            state={boardWalk?.state}
            label={shownWalkMessage || "ライブラリを読み込んでいます"}
          />
        </div>
      )}
      {walkReport && (
        <>
          <p className="meta">
            追加 {walkReport.inserted} 件、更新 {walkReport.updated} 件
            {walkReport.cancelled ? "。中止しました" : ""}
            {walkReport.notice ? `。${walkReport.notice}` : ""}
            {walkReport.classifying ? "。続けて未分類の商品を分類しています" : ""}
          </p>
          <details className="settings-details">
            <summary>読み込み結果の詳細</summary>
            <p className="meta">
              商品情報 {walkReport.products} 件、変更なし {walkReport.unchanged} 件、
              ファイル情報 {walkReport.files} 件（ファイル名あり {walkReport.namedFiles} 件、未取得 {walkReport.unnamedFiles} 件）
            </p>
          </details>
        </>
      )}
      </div>}
    </>
  );
}

/** Settings for the built-in browser's library walk: access interval and diagnostics. */
export function BuiltinBrowserAccessSettings() {
  const { notify, fail } = useShell();
  const [intervalMs, setIntervalMs] = useState(1000);
  const [intervalReady, setIntervalReady] = useState(false);
  const [logPath, setLogPath] = useState("");
  const [logText, setLogText] = useState("");

  async function refreshLog() {
    try {
      const diagnostic = await api.boothBrowserLog();
      setLogPath(diagnostic.path);
      setLogText(diagnostic.text);
    } catch (err) {
      setLogText(errorText(err));
    }
  }

  useEffect(() => {
    let alive = true;
    void api.boothPageInterval().then(
      (value) => {
        if (alive) {
          setIntervalMs(value);
          setIntervalReady(true);
        }
      },
      (err: unknown) => {
        if (alive) fail(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  async function changeInterval(value: number) {
    if (!intervalReady || value === intervalMs) return;
    if (value === 250 && intervalMs !== 250 &&
        !await confirmAction("0.25秒間隔はBOOTHのアクセス制限やアカウントへの影響が発生し得る高リスク設定です。規約上の安全性は保証されません。変更しますか？")) {
      return;
    }
    try {
      await api.setBoothPageInterval(value);
      setIntervalMs(value);
      notify(`内蔵ブラウザのアクセス間隔を ${value / 1000} 秒に変更しました`);
    } catch (err) {
      fail(errorText(err));
    }
  }

  return (
    <>
      <SettingRow
        id="settings-booth-interval"
        label="BOOTHへのアクセス間隔"
        help="ライブラリ全取得・購入履歴の読み込み間隔です。短い間隔はアクセス制限やアカウントへの影響の可能性があります。"
      >
        <select
          aria-label="BOOTHへのアクセス間隔（ライブラリ全取得・購入履歴）"
          value={intervalMs}
          disabled={!intervalReady}
          onChange={(event) => void changeInterval(Number(event.target.value))}
        >
          <option value={1000}>1.0秒（推奨）</option>
          <option value={500}>0.5秒（やや速い）</option>
          <option value={250}>0.25秒（高リスク）</option>
        </select>
      </SettingRow>
      <details className="settings-details" id="settings-booth-interval-about">
        <summary>読み込みの仕組みについて</summary>
        <p>高速設定でもアクセス制限を回避するものではありません。ログインと年齢確認は開いたブラウザで行います。</p>
        <p>インポート画面の「ライブラリ全取得」は商品情報だけを読み込み、ファイルはダウンロードしません。公開の商品情報は1件ずつ3秒以上あけて確認します。年齢制限の商品は確認しません。</p>
      </details>
      <details className="settings-details" id="settings-browser-troubleshooting" onToggle={(event) => { if (event.currentTarget.open) void refreshLog(); }}>
        <summary>内蔵ブラウザのトラブルシューティング</summary>
        <div className="row-actions" style={{ marginTop: 12 }}>
          <button className="button secondary" type="button" onClick={() => void refreshLog()}>
            診断情報を更新
          </button>
        </div>
        <p className="meta">
          記録にパスワードやページのクエリは入れません。
          {logPath ? ` ファイルは ${logPath} です。` : ""}
        </p>
        <pre className="browser-log">{logText || "まだ記録はありません"}</pre>
      </details>
    </>
  );
}

