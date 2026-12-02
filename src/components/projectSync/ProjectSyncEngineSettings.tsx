import { useEffect, useState, type FormEvent } from "react";
import { api } from "../../api";
import type { ProjectSyncEngineSettings as Settings } from "../../projectSyncProjects";
import { errorText } from "../../ui";

interface Draft {
  debounce: string;
  pull: string;
  retry: string;
  cloneRoot: string;
  unityPath: string;
}

function draftOf(settings: Settings): Draft {
  return {
    debounce: String(settings.debounce_seconds),
    pull: String(settings.pull_interval_seconds),
    retry: String(settings.retry_seconds),
    cloneRoot: settings.clone_root || "",
    unityPath: settings.unity_path || "",
  };
}

/**
 * 同期エンジンの設定（同期エンジンの画面の「設定」から、自動起動を除いたもの）。値はエンジンの設定ファイルに入る。
 * 保存すると、動いている同期は新しい設定で始め直す。範囲外の数はエンジンの画面と同じ範囲に収める。
 */
export function ProjectSyncEngineSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let live = true;
    api.projectSyncSettings().then(
      (next) => { if (live) { setSettings(next); setDraft(draftOf(next)); } },
      (err: unknown) => { if (live) setResult({ ok: false, text: errorText(err) }); },
    );
    return () => { live = false; };
  }, []);

  const update = (key: keyof Draft, value: string) => setDraft((current) => (current ? { ...current, [key]: value } : current));

  async function choose(key: "cloneRoot" | "unityPath") {
    try {
      const picked = key === "cloneRoot"
        ? await api.projectSyncChooseFolder("clone・コピー先の既定フォルダを選ぶ")
        : await api.projectSyncChooseUnity();
      if (picked) update(key, picked);
    } catch (err) {
      setResult({ ok: false, text: errorText(err) });
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings || !draft) return;
    setBusy(true);
    setResult(null);
    try {
      const saved = await api.projectSyncSaveSettings({
        ...settings,
        debounce_seconds: Number(draft.debounce),
        pull_interval_seconds: Number(draft.pull),
        retry_seconds: Number(draft.retry),
        clone_root: draft.cloneRoot.trim(),
        unity_path: draft.unityPath.trim(),
      });
      setSettings(saved);
      setDraft(draftOf(saved));
      setResult({ ok: true, text: "設定を保存しました。" });
    } catch (err) {
      setResult({ ok: false, text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-section" aria-labelledby="project-sync-settings-title" aria-busy={busy || undefined}>
      <header>
        <h2 id="project-sync-settings-title">同期の設定</h2>
        <p>同期エンジンの設定です。保存すると、動いている同期を新しい設定で始め直します。</p>
      </header>
      <div role="status" aria-live="polite">
        {result && <p className={result.ok ? "note-strong" : "note-strong error-text"}>{result.text}</p>}
      </div>
      {draft && (
        <form className="import-subpanel" id="project-sync-settings" onSubmit={(event) => void save(event)}>
          <label className="field">
            <span>変更を待つ時間（秒・5〜3600）</span>
            <input id="project-sync-set-debounce" type="number" min={5} max={3600} value={draft.debounce} disabled={busy} onChange={(event) => update("debounce", event.target.value)} />
          </label>
          <label className="field">
            <span>取得の間隔（秒・30〜86400）</span>
            <input id="project-sync-set-pull" type="number" min={30} max={86400} value={draft.pull} disabled={busy} onChange={(event) => update("pull", event.target.value)} />
          </label>
          <label className="field">
            <span>失敗後の再試行（秒・10〜3600）</span>
            <input id="project-sync-set-retry" type="number" min={10} max={3600} value={draft.retry} disabled={busy} onChange={(event) => update("retry", event.target.value)} />
          </label>
          <label className="field" htmlFor="project-sync-set-clone-root">
            <span>clone・コピー先の既定フォルダ（空なら ~/vcc-git-sync-projects）</span>
          </label>
          <div className="row-actions project-sync-inline">
            <input id="project-sync-set-clone-root" type="text" spellCheck={false} value={draft.cloneRoot} disabled={busy} onChange={(event) => update("cloneRoot", event.target.value)} />
            <button className="button secondary" type="button" disabled={busy} onClick={() => void choose("cloneRoot")}>選ぶ…</button>
          </div>
          <label className="field" htmlFor="project-sync-set-unity-path">
            <span>Unity の場所（「同期してから Unity を開く」で使う。空なら Unity Hub の標準の場所で、プロジェクトのバージョンを探す）</span>
          </label>
          <div className="row-actions project-sync-inline">
            <input
              id="project-sync-set-unity-path"
              type="text"
              spellCheck={false}
              placeholder="Unity の実行ファイル、Unity.app、または Unity Hub のエディタのフォルダ"
              value={draft.unityPath}
              disabled={busy}
              onChange={(event) => update("unityPath", event.target.value)}
            />
            <button className="button secondary" type="button" disabled={busy} onClick={() => void choose("unityPath")}>選ぶ…</button>
          </div>
          <div>
            <button className="button primary" type="submit" id="project-sync-settings-save" disabled={busy}>設定を保存</button>
          </div>
        </form>
      )}
    </section>
  );
}
