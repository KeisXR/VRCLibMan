import { useEffect, useMemo, useState } from "react";
import type { ExistingImportPreview } from "../api";
import {
  api,
  chooseFolder,
  isTauri,
  listenProgress,
  saveLibraryAndScan,
} from "../api";
import { useShell } from "../App";
import { activeJob } from "../progress";
import type {
  ExtractReport,
  ImportReport,
  StagedDownload,
  IntegrationStatus,
  JobProgress,
} from "../types";
import { ProgressTrack, errorText } from "../ui";
import { formatBytes } from "../media";
import { NOTICE_DURATION_MS } from "../notice";
import { selectMatchedExisting } from "../existingImport";
import { SettingRow } from "../components/SettingRow";
import { SettingsLink } from "../components/SettingsLink";
import { ProductExclusions, type ManagedProductFilter } from "../components/ProductExclusions";
import { scrollToAnchor } from "../anchorScroll";
import { UnlinkedFiles } from "../components/UnlinkedFiles";
import { ExtensionInstructions } from "../components/BoothImportSettings";
import { BuiltinBrowserImport } from "../components/BuiltinBrowserControls";
import { confirmAction } from "../confirm";

function extractNotice(result: ExtractReport): string {
  const head = result.cancelled ? "分類を中止しました" : `${result.processed} 件を分類しました`;
  return `${head}。カテゴリとタグで ${result.boothSettled} 件、タイトルと説明で ${result.ruleFilled} 件`;
}

function StaleReclassifyRow({ busy, onExtract }: { busy: boolean; onExtract: () => void }) {
  const { revision } = useShell();
  const [count, setCount] = useState(0);
  useEffect(() => {
    void api.classificationStatus().then((status) => setCount(status.staleCount)).catch(() => setCount(0));
  }, [revision]);
  if (count === 0) return null;
  return (
    <SettingRow
      label={`古い分類 ${count} 件`}
      help="分類ルールの更新後、過去の分類結果を見直すときに使います。"
    >
      <button className="button primary" type="button" disabled={busy} onClick={onExtract}>
        古い分類を再分類（{count}件）
      </button>
    </SettingRow>
  );
}

type ExistingStatusFilter = "all" | "matched" | "review" | "unmatched" | "registered";

const EXISTING_STATUS_FILTERS: readonly { value: ExistingStatusFilter; label: string }[] = [
  { value: "all", label: "すべて" },
  { value: "matched", label: "一致" },
  { value: "review", label: "要確認" },
  { value: "unmatched", label: "候補なし" },
  { value: "registered", label: "登録済み" },
];

export function ImportPage({
  focusBoothId,
  focusRequest = 0,
}: {
  focusBoothId?: string;
  /** 同じ `focusBoothId` でもう一度開くよう頼まれるたびに変わる値（拡張の「アプリで開く」の押し直し）。 */
  focusRequest?: number;
} = {}) {
  const { revision, refresh, notify, fail, builtinBrowser, progressBoard } = useShell();
  const [libraryFolder, setLibraryFolder] = useState("");
  const [existingRoot, setExistingRoot] = useState("");
  const [existingPreview, setExistingPreview] = useState<ExistingImportPreview | null>(null);
  const [selectedExisting, setSelectedExisting] = useState<Record<string, number>>({});
  const [existingCopy, setExistingCopy] = useState(false);
  const [existingFilter, setExistingFilter] = useState<ExistingStatusFilter>("all");
  const [existingLimit, setExistingLimit] = useState(50);
  const [over, setOver] = useState(false);
  const [extractAfter, setExtractAfter] = useState(isTauri());
  const [report, setReport] = useState<ImportReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [freeUrl, setFreeUrl] = useState("");
  const [integration, setIntegration] = useState<IntegrationStatus | null>(
    null,
  );
  const [unextracted, setUnextracted] = useState<number | null>(null);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [extractStats, setExtractStats] = useState<{ boothSettled: number; ruleFilled: number } | null>(null);
  const [receiverStatus, setReceiverStatus] = useState("確認中");
  const [pairingCode, setPairingCode] = useState("");
  const [codeCopied, setCodeCopied] = useState(0);
  const [manageOpen, setManageOpen] = useState(false);

  useEffect(() => {
    if (!codeCopied) return;
    const timer = window.setTimeout(() => setCodeCopied(0), NOTICE_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [codeCopied]);
  const [manageFilter, setManageFilter] = useState<ManagedProductFilter>("all");

  /** 「2. 分類」から、商品の管理を未分類の商品だけにして開く。 */
  function showUnclassified() {
    setManageFilter("uncategorized");
    setManageOpen(true);
    scrollToAnchor("import-exclusions", { smooth: true });
  }

  useEffect(() => {
    if (!focusBoothId) return;
    setManageFilter("all");
    setManageOpen(true);
    scrollToAnchor("import-exclusions", { smooth: true });
  }, [focusBoothId, focusRequest]);
  const [staged, setStaged] = useState<StagedDownload[]>([]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.integrationStatus(),
      api.stats(),
      api.extensionLink(),
    ]).then(
      ([next, stats, link]) => {
        if (cancelled) return;
        setIntegration(next);
        setUnextracted(stats.unextracted);
        setPairingCode(link.token);
        setReceiverStatus(
          !link.listening
            ? link.error || "受信できません"
            : next.paired
              ? "ペアリング済み"
              : "ペアリングすると、拡張機能から商品情報を送れます",
        );
      },
      (err: unknown) => {
        if (!cancelled) fail(errorText(err));
      },
    );
    api.settings().then(
      (value) => {
        if (!cancelled) {
          setLibraryFolder(value.libraryFolder);
        }
      },
      () => undefined,
    );
    api.stagedDownloads().then(
      (value) => {
        if (!cancelled) setStaged(value);
      },
      () => {
        if (!cancelled) setStaged([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [revision]);

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void listenProgress((next) => {
      if (alive && next.job === "extract") setProgress(next);
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);

  async function importText(json: string) {
    setBusy(true);
    try {
      const result = await api.importExport(json);
      setReport(result);
      notify(`${result.inserted} 件追加、${result.updated} 件更新しました`);
      refresh();
      if (extractAfter && result.inserted + result.updated > 0) {
        setExtracting(true);
        const extracted = await api.extractProducts("unclassified");
        notify(extractNotice(extracted));
        setExtractStats({ boothSettled: extracted.boothSettled, ruleFilled: extracted.ruleFilled });
        refresh();
      }
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
      setExtracting(false);
      setProgress(null);
    }
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    try {
      await importText(await file.text());
    } catch (err) {
      fail(errorText(err));
    }
  }

  async function findExisting() {
    try {
      const path = isTauri() ? await chooseFolder() : "/見本/Downloads";
      if (!path) return;
      setBusy(true);
      setExistingPreview(null);
      const result = await api.previewExistingImport(path);
      setExistingRoot(path);
      setExistingPreview(result);
      const chosen: Record<string, number> = {};
      const targets = new Set<string>();
      for (const e of result.entries) {
        const c = e.choices[0];
        if (e.status !== "matched" || !c) continue;
        const key = JSON.stringify([c.boothId, c.variation, c.filename]);
        if (!targets.has(key)) { chosen[e.path] = 0; targets.add(key); }
      }
      setSelectedExisting(chosen);
      setExistingFilter("all");
      setExistingLimit(50);
    } catch (err) { fail(errorText(err)); } finally { setBusy(false); }
  }

  const existingCounts = useMemo(() => {
    const counts: Record<ExistingStatusFilter, number> = {
      all: 0,
      matched: 0,
      review: 0,
      unmatched: 0,
      registered: 0,
    };
    if (!existingPreview) return counts;
    counts.all = existingPreview.entries.length;
    for (const entry of existingPreview.entries) {
      if (entry.status === "matched") counts.matched += 1;
      else if (entry.status === "review") counts.review += 1;
      else if (entry.status === "registered") counts.registered += 1;
      else counts.unmatched += 1;
    }
    return counts;
  }, [existingPreview]);

  const filteredExisting = useMemo(() => {
    if (!existingPreview) return [];
    if (existingFilter === "all") return existingPreview.entries;
    return existingPreview.entries.filter((entry) => {
      if (existingFilter === "unmatched") {
        return entry.status !== "matched" && entry.status !== "review" && entry.status !== "registered";
      }
      return entry.status === existingFilter;
    });
  }, [existingPreview, existingFilter]);

  // 一括選択は照合で一致した行だけが対象（要確認の行は利用者が候補を選ぶ）。描画していない行にも効くので件数を出す。
  const bulkSelectedExisting = useMemo(
    () => selectMatchedExisting(existingPreview?.entries ?? [], filteredExisting, selectedExisting),
    [existingPreview, filteredExisting, selectedExisting],
  );
  const bulkSelectCount = Object.keys(bulkSelectedExisting).length - Object.keys(selectedExisting).length;
  const filteredSelectedCount = filteredExisting.filter((entry) => selectedExisting[entry.path] != null).length;

  function selectAllFilteredExisting() {
    if (!existingPreview) return;
    setSelectedExisting((prev) => selectMatchedExisting(existingPreview.entries, filteredExisting, prev));
  }

  function clearFilteredExisting() {
    setSelectedExisting((prev) => {
      const next = { ...prev };
      for (const entry of filteredExisting) delete next[entry.path];
      return next;
    });
  }

  async function registerExisting() {
    if (!existingPreview) return;
    const selections = existingPreview.entries.flatMap((e) => {
      const c = e.choices[selectedExisting[e.path]];
      return c ? [{ path: e.path, boothId: c.boothId, variation: c.variation, filename: c.filename, size: e.size }] : [];
    });
    try {
      setBusy(true);
      const result = await api.registerExistingImport(existingRoot, selections, existingCopy);
      notify(`${result.registered} 件を登録しました${result.errors.length ? `（${result.errors.length} 件失敗）` : ""}`, undefined, { persist: result.errors.length > 0 });
      setExistingPreview(null);
      refresh();
      if (result.errors.length) fail(result.errors.join("\n"));
    } catch (err) { fail(errorText(err)); } finally { setBusy(false); }
  }

  async function scan(forcePick = false) {
    try {
      const path = (!forcePick && libraryFolder) || (await chooseFolder());
      if (!path) return;
      setBusy(true);
      const result = await saveLibraryAndScan(path);
      setLibraryFolder(path);
      notify(
        `${result.indexed} 件を調べ、${result.linked} 件を商品と結び付けました${result.truncated ? "。上限に達したため途中です" : ""}`,
        undefined,
        { persist: result.truncated },
      );
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  // 全取得や拡張からの受信のあとに Rust が始めた分類や、別画面から戻った進行中の分類も中断できるようにする。
  const boardExtract = activeJob(progressBoard, "extract");
  const extractRunning =
    extracting || boardExtract !== null || (progress !== null && (progress.state ?? "running") === "running");
  const activeExtractProgress = boardExtract ?? progress;

  async function extract(target: "unclassified" | "stale" | "all") {
    if (
      target === "all" &&
      !await confirmAction(
        "すべて再分類すると、既存の分類結果を上書きすることがあります。手動で固定した情報は維持します。続けますか？",
      )
    )
      return;
    if (target === "stale") {
      const status = await api.classificationStatus();
      if (
        !await confirmAction(
          `古い分類ルールで分類された ${status.staleCount} 件を再分類します。手動で固定したカテゴリや対応アバターは維持します。続けますか？`,
        )
      )
        return;
    }
    setBusy(true);
    setExtracting(true);
    setExtractStats(null);
    setProgress(null);
    try {
      const result = await api.extractProducts(target);
      notify(extractNotice(result));
      setExtractStats({ boothSettled: result.boothSettled, ruleFilled: result.ruleFilled });
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
      setExtracting(false);
      setProgress(null);
    }
  }

  async function routeStaged(path: string) {
    setBusy(true);
    try {
      await api.routeStagedDownload(path);
      notify("ファイルをライブラリへ移しました");
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function cache() {
    setBusy(true);
    try {
      const saved = await api.cacheThumbnails();
      notify(`${saved} 件のサムネイルを保存しました`);
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="import-page">
      <div className="page-head">
        <div>
          <h1>インポート</h1>
          <p>
            BOOTH から読み込む → 分類 →
            手元のファイルと結び付ける、の順に進めます。
          </p>
        </div>
      </div>
      {!isTauri() && (
        <p className="note">
          見本データを表示しています。実際の分類やファイル操作はデスクトップアプリで利用できます。
        </p>
      )}
      <div className="settings-sections">
        <p className="import-group-head">初回・取り込みの手順</p>
        <section className="settings-section">
          <header>
            <h2 id="import-booth">1. BOOTH から読み込む</h2>
            <p>
              拡張か内蔵ブラウザで商品情報を送ります。受け取った商品は、次の「分類」で整理できます。
            </p>
          </header>
          {integration?.mode !== "browser" && <><SettingRow label="拡張機能" help={receiverStatus}>
            <SettingsLink section="settings-booth">
              読み込み方とペアリングの設定
            </SettingsLink>
          </SettingRow>
          {pairingCode && (
            <SettingRow id="import-pairing-code" label="ペアリングコード" help="拡張機能のボタン（ツールバーのパズル型アイコンの中）を押し、ポップアップの「ペアリングコード」に貼って「接続する」を押します。">
              <div className="inline-control">
                <code className="pairing-code">{pairingCode}</code>
                <button
                  className="button secondary"
                  type="button"
                  onClick={() =>
                    void navigator.clipboard.writeText(pairingCode).then(
                      () => setCodeCopied((count) => count + 1),
                      (err: unknown) => fail(errorText(err)),
                    )
                  }
                >
                  {codeCopied > 0 ? "コピーしました" : "コードをコピー"}
                </button>
              </div>
            </SettingRow>
          )}
          <details className="settings-details" id="import-extension-help">
            <summary>拡張機能の使い方・受信履歴</summary>
            <ExtensionInstructions />
          {integration?.extensionLastSeenAt && (
            <p className="section-note">
              最後の通信:{" "}
              {new Date(integration.extensionLastSeenAt).toLocaleString(
                "ja-JP",
              )}
            </p>
          )}
          {integration?.extensionImport && (
            <p className="section-note">
              最後の受信:{" "}
              {new Date(integration.extensionImport.at).toLocaleString("ja-JP")}{" "}
              ・{integration.extensionImport.products} 件（追加{" "}
              {integration.extensionImport.inserted} / 更新{" "}
              {integration.extensionImport.updated} / 変化なし{" "}
              {integration.extensionImport.unchanged}）
            </p>
          )}
          </details></>}
          {integration?.mode !== "extension" && <>
          {builtinBrowser ? (
            <BuiltinBrowserImport />
          ) : (
            <SettingRow label="内蔵ブラウザ" help="無効です。設定で読み込み方を変更できます。">
              <SettingsLink section="settings-booth">読み込み方を選ぶ</SettingsLink>
            </SettingRow>
          )}
          {integration?.browserImport && (
            <details className="settings-details"><summary>内蔵ブラウザの受信履歴</summary><p className="section-note">
              内蔵ブラウザの最終読み込み:{" "}
              {new Date(integration.browserImport.at).toLocaleString("ja-JP")}{" "}
              ・{integration.browserImport.products} 件
            </p></details>
          )}
          </>}
        </section>
        <section className="settings-section">
          <header>
            <h2 id="import-classification">2. 分類</h2>
            <p>BOOTHのカテゴリとタグで分類し、決まらない商品はタイトルと説明から分類します。対応アバターは説明の対応欄とタイトル、ダウンロードファイルの名前から決めます。</p>
          </header>
          <SettingRow
            label={
              unextracted == null
                ? "未分類の件数を確認中"
                : `未分類 ${unextracted} 件`
            }
            help="分類結果は商品カードの「分類を編集」で直せます。カードの無い未分類の商品は、下の「商品の管理」で直せます。"
          >
            <div className="row-actions">
              {(unextracted ?? 0) > 0 && (
                <button className="button secondary" type="button" onClick={showUnclassified}>
                  未分類の商品を見る
                </button>
              )}
              <button
                className="button primary"
                type="button"
                disabled={busy || extractRunning || unextracted === 0}
                onClick={() => void extract("unclassified")}
              >
                未分類を分類
              </button>
              <button
                className="button secondary"
                type="button"
                disabled={!extractRunning}
                onClick={() =>
                  void api
                    .cancelExtract()
                    .catch((err: unknown) => fail(errorText(err)))
                }
              >
                中止
              </button>
            </div>
          </SettingRow>
          {extractRunning && (
            <div className="section-body inline-progress" role="status">
              <p className="meta">
                {activeExtractProgress
                  ? `${activeExtractProgress.message}${activeExtractProgress.total > 0 ? `（${activeExtractProgress.current} / ${activeExtractProgress.total}）` : ""}`
                  : "分類を実行しています…"}
              </p>
              <ProgressTrack
                current={activeExtractProgress?.current ?? 0}
                total={activeExtractProgress?.total ?? 0}
                state={activeExtractProgress?.state}
                label={activeExtractProgress?.message ?? "分類中"}
              />
            </div>
          )}
          {extractStats && (
            <p className="meta">
              カテゴリとタグで {extractStats.boothSettled} 件、タイトルと説明で {extractStats.ruleFilled} 件
            </p>
          )}
          <StaleReclassifyRow busy={busy || extractRunning} onExtract={() => void extract("stale")} />
          <details className="settings-details" id="import-reclassify-all">
            <summary>すべて再分類</summary>
            <p className="note-strong">
              既存の分類結果を上書きすることがあります。手動で固定した情報は維持します。
            </p>
            <button
              className="button secondary"
              type="button"
              disabled={busy || extractRunning}
              onClick={() => void extract("all")}
            >
              すべて再分類
            </button>
          </details>
        </section>
        <section className="settings-section">
          <header>
            <h2 id="import-existing-files">3. 手元のファイル</h2>
            <p>
              ライブラリのフォルダを調べ、ダウンロード済みのファイルを商品と結び付けます。
            </p>
          </header>
          <SettingRow
            label="ライブラリのフォルダ"
            help={
              libraryFolder ||
              "ファイルを保存しているフォルダを選んでください。"
            }
          >
            <div className="row-actions">
              <button
                className="button secondary"
                type="button"
                disabled={busy}
                onClick={() => void scan(false)}
              >
                フォルダを調べる
              </button>
              {libraryFolder && (
                <button
                  className="button"
                  type="button"
                  disabled={busy}
                  onClick={() => void scan(true)}
                >
                  ライブラリのフォルダを変える
                </button>
              )}
            </div>
          </SettingRow>
          <SettingRow id="import-register-existing" label="ダウンロード済みファイルを登録" help="Downloads や別のフォルダを選び、ZIP・Unitypackage を BOOTH の配布ファイル名と照合します。取り込むときに、元の場所のまま登録するか、ライブラリへコピーするかを選べます。" note="選んだだけではファイルは移動しません。">
            <button className="button secondary" type="button" disabled={busy} onClick={() => void findExisting()}>取り込み元を選ぶ</button>
          </SettingRow>
          {existingPreview && <div className="import-subpanel existing-preview-panel">
            <div className="import-preview-head">
              <h3>照合結果</h3>
              <button className="button secondary" type="button" disabled={busy} onClick={() => setExistingPreview(null)}>
                閉じる
              </button>
            </div>
            <p className="meta">{existingRoot} ・{existingPreview.entries.length} 件 {existingPreview.truncated && "（上限に達したため途中です）"}</p>
            <p>配布ファイル名・サイズで照合しました。要確認のファイルは商品を選択してください。バージョン表記は保持し、ブラウザの連番だけを補助的に除いています。</p>
            {existingPreview.entries.length === 0 ? (
              <p>対象ファイルはありません。商品・ファイル情報を先にBOOTHから読み込んでください。</p>
            ) : (
              <>
                <div className="existing-preview-toolbar">
                  <div className="existing-status-filters" role="group" aria-label="照合結果で絞り込む">
                    {EXISTING_STATUS_FILTERS.map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        className={existingFilter === item.value ? "tab active" : "tab"}
                        aria-pressed={existingFilter === item.value}
                        onClick={() => {
                          setExistingFilter(item.value);
                          setExistingLimit(50);
                        }}
                      >
                        {item.label} <span className="tab-count">{existingCounts[item.value]}</span>
                      </button>
                    ))}
                  </div>
                  <div className="row-actions existing-bulk-actions">
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy || bulkSelectCount === 0}
                      onClick={selectAllFilteredExisting}
                    >
                      一致したファイルを選択（{bulkSelectCount}件）
                    </button>
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy || filteredSelectedCount === 0}
                      onClick={clearFilteredExisting}
                    >
                      {existingFilter === "all" ? "選択を解除" : "絞り込んだファイルの選択を解除"}（{filteredSelectedCount}件）
                    </button>
                  </div>
                </div>
                {filteredExisting.length === 0 && <p className="meta">該当するファイルはありません。</p>}
                <ul className="file-list">{filteredExisting.slice(0, existingLimit).map((entry) => <li key={entry.path}>
                  <div>
                    <strong>{entry.filename}</strong> — {entry.status === "matched" ? "一致" : entry.status === "registered" ? "登録済み" : entry.status === "review" ? "要確認" : "候補なし"}
                    <p className="meta">{entry.path} ・<span title={`${entry.size.toLocaleString()} バイト`}>{formatBytes(entry.size)}</span></p>
                    {entry.choices.length > 0 && <select className="select-control" aria-label={`${entry.filename} の商品`} disabled={busy} value={selectedExisting[entry.path] ?? -1} onChange={(event) => setSelectedExisting((prev) => {
                      const next = { ...prev }; const value = Number(event.target.value);
                      if (value < 0) delete next[entry.path]; else next[entry.path] = value;
                      return next;
                    })}>
                      <option value={-1}>取り込まない</option>
                      {entry.choices.map((c, i) => <option key={i} value={i} disabled={c.registered || (c.sizeBytes != null && c.sizeBytes !== entry.size)}>
                        {c.title} / {c.variation || "通常"} / {c.filename}{c.registered ? "（登録済み）" : c.sizeBytes != null && c.sizeBytes !== entry.size ? "（サイズ不一致）" : ""}
                      </option>)}
                    </select>}
                  </div>
                </li>)}</ul>
                {existingLimit < filteredExisting.length && (
                  <div className="exclusion-more">
                    <button className="button secondary" type="button" onClick={() => setExistingLimit((n) => n + 50)}>
                      さらに表示（残り {filteredExisting.length - existingLimit} 件）
                    </button>
                  </div>
                )}
              </>
            )}
            <label className="field"><span>取り込み方法</span><select value={existingCopy ? "copy" : "register"} disabled={busy} onChange={(e) => setExistingCopy(e.target.value === "copy")}>
              <option value="register">元の場所のまま登録</option><option value="copy" disabled={!libraryFolder}>ライブラリへコピー（元のファイルを残す）</option>
            </select></label>
            {!libraryFolder && (
              <p className="meta">「ライブラリへコピー」を選ぶには、上の「ライブラリのフォルダ」を設定してください。</p>
            )}
            {existingCopy && <p className="note-strong">コピー先: {libraryFolder}。同名ファイルは上書きしません。</p>}
            <div className="row-actions">
              <button className="button primary" type="button" disabled={busy || Object.keys(selectedExisting).length === 0} onClick={() => void registerExisting()}>{busy ? "取り込み中…" : `選択した ${Object.keys(selectedExisting).length} 件を取り込む`}</button>
              <button className="button secondary" type="button" disabled={busy} onClick={() => setExistingPreview(null)}>閉じる</button>
            </div>
          </div>}
          {staged.length > 0 && (
            <div className="import-subpanel">
              <h2>ダウンロードフォルダに残っているファイル</h2>
              <p className="meta">
                ダウンロード後に自動整理されなかったファイルです。自動整理と保存先を設定すると、ライブラリへ移動できます。
              </p>
              <ul className="file-list">
                {staged.map((item) => (
                  <li key={item.path}>
                    <span>
                      {item.boothId} / {item.filename}
                      <span className="meta"> {item.reason}</span>
                    </span>
                    <button
                      className="button secondary"
                      type="button"
                      disabled={busy}
                      onClick={() => void routeStaged(item.path)}
                    >
                      このファイルを移す
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <UnlinkedFiles />
        </section>
        <p className="import-group-head">日常の管理・メンテナンス</p>
        <section className="settings-section">
          <header>
            <h2 id="import-manage">商品の管理</h2>
            <p>管理対象から外す（除外）・元に戻す操作と、カードの無い未分類の商品の分類の編集です。</p>
          </header>
          <details
            className="settings-details"
            id="import-exclusions"
            open={manageOpen}
            onToggle={(event) => setManageOpen(event.currentTarget.open)}
          >
            <summary>商品を管理・除外</summary>
            <ProductExclusions filter={manageFilter} onFilterChange={setManageFilter} focusBoothId={focusBoothId} focusRequest={focusRequest} active={manageOpen || Boolean(focusBoothId)} />
          </details>
        </section>
        <section className="settings-section">
          <header>
            <h2 id="import-other">その他</h2>
          </header>
          <details className="settings-details" id="import-json">
            <summary>JSON ファイルから読み込む</summary>
                        <div
              className={over ? "drop over" : "drop"}
              onDragOver={(event) => {
                event.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={(event) => {
                event.preventDefault();
                setOver(false);
                if (!busy) void onFile(event.dataTransfer.files[0]);
              }}
            >
              <p>書き出した JSON をここにドロップ</p>
              <label className="button secondary">
                ファイルを選ぶ
                <input
                  type="file"
                  disabled={busy}
                  accept="application/json,.json"
                  hidden
                  onChange={(event) => void onFile(event.target.files?.[0])}
                />
              </label>
            </div>
            <label className="check-row" style={{ marginTop: 12 }}>
              <input
                type="checkbox"
                checked={extractAfter}
                disabled={busy}
                onChange={(event) => setExtractAfter(event.target.checked)}
              />
              <span>読み込み後に未分類の商品を分類する</span>
            </label>
            {report && (
              <div className="section-body">
                <strong>直前の JSON インポート結果</strong>
                <p>{report.inserted} 件追加、{report.updated} 件更新しました。</p>
                {report.warnings.length > 0 && <p className="warn-text">{report.warnings.slice(0, 3).join(" ")}</p>}
                <details className="settings-details"><summary>読み込み結果の詳細</summary><p
                  className={
                    report.variations === 0 && report.downloads === 0
                      ? "meta warn-text"
                      : "meta"
                  }
                >
                  追加 {report.inserted} / 更新 {report.updated} / 変化なし{" "}
                  {report.unchanged} / スキップ {report.skipped}
                  {" / "}バリエーション {report.variations} / ファイル情報{" "}
                  {report.downloads}
                  {report.unnamedDownloads > 0
                    ? `（名前なし ${report.unnamedDownloads}）`
                    : ""}
                </p></details>
              </div>
            )}
          </details>
          <details className="settings-details" id="import-free-product">
            <summary>ライブラリにない無料商品を追加</summary>{" "}
            <form
              className="import-subpanel"
              onSubmit={(event) => {
                event.preventDefault();
                const url = freeUrl.trim();
                if (!url) return;
                setBusy(true);
                void api
                  .addFreeProduct(url)
                  .then(
                    (id) => {
                      notify(
                        `商品 ${id} を無料商品として登録しました。「未分類を分類」で分類できます`,
                      );
                      setFreeUrl("");
                      refresh();
                    },
                    (err: unknown) => fail(errorText(err)),
                  )
                  .finally(() => setBusy(false));
              }}
            >
                            <p className="meta">
                商品 URL を登録します。商品情報は自動取得しません。商品名や説明を読み込むには、拡張機能から商品ページを送ってください。
              </p>
              <label className="field">
                <span>商品 URL</span>
                <input
                  value={freeUrl}
                  placeholder="https://booth.pm/ja/items/1234567"
                  onChange={(event) => setFreeUrl(event.target.value)}
                />
              </label>
              <button
                className="button secondary"
                type="submit"
                disabled={busy || freeUrl.trim() === ""}
              >
                無料商品を登録
              </button>
            </form>
          </details>
          <SettingRow
            id="import-thumbnails"
            label="サムネイル"
            help="登録済み商品のサムネイルを手元に保存します。"
          >
            <button
              className="button secondary"
              type="button"
              disabled={busy}
              onClick={() => void cache()}
            >
              サムネイルを保存
            </button>
          </SettingRow>
        </section>
      </div>
    </section>
  );
}
