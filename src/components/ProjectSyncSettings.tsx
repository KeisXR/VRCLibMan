import { useEffect, useState } from "react";
import { api } from "../api";
import type { ProjectSyncStatus } from "../projectSync";
import { errorText } from "../ui";
import { SettingRow } from "./SettingRow";

/**
 * 設定の「Unity」節の「プロジェクト同期」（docs/project-sync.md）。既定オフ。
 * オンにするとサイドバーに「プロジェクト同期」が出る。切り替えは再起動なしで効く。
 */
export function ProjectSyncSettings({ onFail, onChanged }: { onFail: (message: string) => void; onChanged: () => void }) {
  const [status, setStatus] = useState<ProjectSyncStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api.projectSyncStatus().then((next) => { if (live) setStatus(next); }, (err) => { if (live) onFail(errorText(err)); });
    return () => { live = false; };
  }, [onFail]);

  async function toggle(enabled: boolean) {
    setBusy(true);
    try {
      setStatus(await api.setProjectSyncEnabled(enabled));
      // サイドバーの項目を出し入れする。
      onChanged();
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingRow
      id="settings-unity-project-sync"
      label="プロジェクト同期"
      badge={<span className="badge">試験的</span>}
      help="Unity プロジェクトを、自分で用意したサーバー（Forgejo）を通して PC の間で同期するための試験的な機能です。Git と Git LFS のインストールと、自前のサーバーが要ります。オンの間は、同期をオンにしたプロジェクトを、このアプリが動いている間だけ同期します。オフの間は何も動きません。"
      note={status?.enabled ? "サイドバーの「プロジェクト同期」から使います。" : undefined}
    >
      <label className="switch-label">
        <input
          aria-label="プロジェクト同期"
          role="switch"
          type="checkbox"
          disabled={busy || status == null}
          checked={status?.enabled ?? false}
          onChange={(e) => void toggle(e.target.checked)}
        />
      </label>
    </SettingRow>
  );
}
