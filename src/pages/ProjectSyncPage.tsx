import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../api";
import { confirmAction } from "../confirm";
import { SettingRow } from "../components/SettingRow";
import { SettingsLink } from "../components/SettingsLink";
import {
  checkLines,
  connectedText,
  pairedText,
  tokenStateText,
  transportText,
  type ProjectSyncEnvironment,
  type ProjectSyncTokenState,
} from "../projectSync";
import { errorText } from "../ui";

interface Result {
  ok: boolean;
  text: string;
  lines: string[];
}

function withNote(text: string, note: string | null | undefined): string {
  return note ? `${text} ${note}` : text;
}

/**
 * 「プロジェクト同期」（docs/project-sync.md）。設定でオンにしたときだけサイドバーに出る。
 * この段階では、環境の確認と、サーバーへの登録（合言葉・接続の文字列）と、その状態の確認だけを行う。
 * 合言葉と接続の文字列は送ったらすぐ入力欄から消し、保存もログもしない。結果の文はエンジンの文のまま出す。
 */
export function ProjectSyncPage() {
  const [environment, setEnvironment] = useState<ProjectSyncEnvironment | null>(null);
  const [environmentError, setEnvironmentError] = useState<string | null>(null);
  const [token, setToken] = useState<ProjectSyncTokenState | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [serverUrl, setServerUrl] = useState("");
  const [username, setUsername] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [connection, setConnection] = useState("");
  const [allowPlainHttp, setAllowPlainHttp] = useState(false);
  // 登録・登録を消すを始めるたびに進める。最初の読み込みの答えが後から届いても、新しい状態を戻さない。
  const generation = useRef(0);
  // 最初の読み込みは、利用者がまだ触っていない欄だけを埋める。
  const serverUrlEdited = useRef(false);
  const allowPlainHttpEdited = useRef(false);
  const forgetting = useRef(false);

  const showToken = useCallback((state: ProjectSyncTokenState, initial = false) => {
    setToken(state);
    setTokenError(null);
    if (state.server_url && !(initial && serverUrlEdited.current)) setServerUrl(state.server_url);
    if (!(initial && allowPlainHttpEdited.current)) setAllowPlainHttp(Boolean(state.plain_http_allowed));
  }, []);

  useEffect(() => {
    let live = true;
    const started = generation.current;
    api.projectSyncEnvironment().then(
      (next) => { if (live) setEnvironment(next); },
      (err: unknown) => { if (live) setEnvironmentError(errorText(err)); },
    );
    api.projectSyncTokenState().then(
      (next) => { if (live && generation.current === started) showToken(next, true); },
      (err: unknown) => { if (live && generation.current === started) setTokenError(errorText(err)); },
    );
    return () => { live = false; };
  }, [showToken]);

  async function pair(event: FormEvent) {
    event.preventDefault();
    const secret = passphrase;
    // 送ったら、うまくいってもいかなくても入力欄から消す。
    setPassphrase("");
    generation.current += 1;
    setBusy(true);
    setResult(null);
    try {
      const outcome = await api.projectSyncPair(serverUrl.trim(), username.trim() || null, secret, allowPlainHttp);
      showToken(outcome);
      setResult({ ok: true, text: withNote(pairedText(outcome), outcome.unencrypted_note), lines: checkLines(outcome.check) });
    } catch (err) {
      setResult({ ok: false, text: errorText(err), lines: [] });
    } finally {
      setBusy(false);
    }
  }

  async function connect(event: FormEvent) {
    event.preventDefault();
    const secret = connection;
    setConnection("");
    generation.current += 1;
    setBusy(true);
    setResult(null);
    try {
      const state = await api.projectSyncConnect(secret, allowPlainHttp);
      showToken(state);
      setResult({ ok: true, text: withNote(connectedText(state), state.unencrypted_note), lines: checkLines(state.check) });
    } catch (err) {
      setResult({ ok: false, text: errorText(err), lines: [] });
    } finally {
      setBusy(false);
    }
  }

  async function forget() {
    // 確認の答えから画面が「処理中」になるまでの間に、もう 1 回押されても 2 回は走らせない。
    if (forgetting.current) return;
    forgetting.current = true;
    try {
      if (!await confirmAction("この PC に登録したトークンを、OS の資格情報ストアから消します。サーバーに作られたトークンは残ります（サーバーの設定 → アプリケーション から消せます）。")) return;
      generation.current += 1;
      setBusy(true);
      setResult(null);
      showToken(await api.projectSyncTokenForget());
      setResult({ ok: true, text: "登録を消しました。", lines: [] });
    } catch (err) {
      setResult({ ok: false, text: errorText(err), lines: [] });
    } finally {
      forgetting.current = false;
      setBusy(false);
    }
  }

  // 確認に失敗したときは「確認中」のままにしない。
  const checking = environmentError ? "確認失敗" : "確認中";

  const transport = token ? transportText(token.transport) : null;
  const stateLines = token ? checkLines(token.check) : [];

  return (
    <section className="import-page project-sync-page" aria-busy={busy || undefined}>
      <div className="page-head">
        <div>
          <h1>プロジェクト同期</h1>
          <p>
            Unity プロジェクトを、自分で用意したサーバー（Forgejo）を通して PC の間で同期するための試験的な機能です。
            いまは、この PC をサーバーに登録するところまでです。
          </p>
        </div>
      </div>
      <div className="settings-sections">
        <section className="settings-section" aria-labelledby="project-sync-environment">
          <header>
            <h2 id="project-sync-environment">環境の確認</h2>
            <p>同期には Git と Git LFS が要ります。</p>
          </header>
          {environmentError && <p className="note-strong error-text" role="alert">{environmentError}</p>}
          <SettingRow
            id="project-sync-git"
            label="Git"
            note={environment === null ? (environmentError ? undefined : "確認中…") : environment.git ?? "見つかりません。Git をインストールしてください。"}
          >
            <span className={environment?.git ? "badge" : "badge attention"}>{environment === null ? checking : environment.git ? "あり" : "なし"}</span>
          </SettingRow>
          <SettingRow
            id="project-sync-git-lfs"
            label="Git LFS"
            note={environment === null ? (environmentError ? undefined : "確認中…") : environment.gitLfs ?? "見つかりません。Git LFS をインストールしてください。"}
          >
            <span className={environment?.gitLfs ? "badge" : "badge attention"}>{environment === null ? checking : environment.gitLfs ? "あり" : "なし"}</span>
          </SettingRow>
          {token?.helper_problem && (
            <p className="note-strong error-text" id="project-sync-helper-problem">{token.helper_problem}</p>
          )}
        </section>

        <section className="settings-section" aria-labelledby="project-sync-register">
          <header>
            <h2 id="project-sync-register">サーバーに登録</h2>
            <p>
              サーバーで setup.sh pair（Windows のサーバーは setup.ps1 pair）を実行すると、アドレスと合言葉が表示されます。合言葉は1回だけ、10 分だけ使えます。
              登録すると、この PC 専用のトークンが OS の資格情報ストアに入り、合言葉はもう要りません。合言葉はこのアプリに保存しません。
            </p>
          </header>
          <div className="project-sync-result" role="status" aria-live="polite">
            {result && (
              <>
                <p className={result.ok ? "note-strong" : "note-strong error-text"}>{result.text}</p>
                {result.lines.map((line) => <p key={line} className="meta">{line}</p>)}
              </>
            )}
          </div>
          <form className="import-subpanel" id="project-sync-pair" onSubmit={(event) => void pair(event)}>
            <h3>アドレスと合言葉で登録</h3>
            <label className="field">
              <span>サーバーのアドレス</span>
              <input
                type="text"
                spellCheck={false}
                autoComplete="off"
                placeholder="http://forgejo.example.test:3000/"
                value={serverUrl}
                disabled={busy}
                onChange={(event) => {
                  serverUrlEdited.current = true;
                  setServerUrl(event.target.value);
                }}
              />
            </label>
            <label className="field">
              <span>合言葉</span>
              <input
                type="password"
                spellCheck={false}
                autoComplete="off"
                placeholder="ABCDE-FGHJK"
                value={passphrase}
                disabled={busy}
                onChange={(event) => setPassphrase(event.target.value)}
              />
            </label>
            <label className="field">
              <span>ユーザー名（サーバーが表示したときだけ。空なら vcc）</span>
              <input
                type="text"
                spellCheck={false}
                autoComplete="off"
                placeholder="vcc"
                value={username}
                disabled={busy}
                onChange={(event) => setUsername(event.target.value)}
              />
            </label>
            <div>
              <button className="button primary" type="submit" disabled={busy || serverUrl.trim() === "" || passphrase === ""}>
                合言葉で登録
              </button>
            </div>
          </form>
          <details className="settings-details" id="project-sync-connect">
            <summary>接続の文字列で登録</summary>
            <form className="import-subpanel" onSubmit={(event) => void connect(event)}>
              <label className="field">
                <span>接続の文字列（サーバーの初回起動のログ、または登録済みの PC で得られる vccsync1: で始まる1行）</span>
                <input
                  type="password"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="vccsync1:…"
                  value={connection}
                  disabled={busy}
                  onChange={(event) => setConnection(event.target.value)}
                />
              </label>
              <p className="meta">接続の文字列はトークンを含むので、パスワードと同じく秘密です。</p>
              <div>
                <button className="button secondary" type="submit" disabled={busy || connection.trim() === ""}>
                  接続の文字列で登録
                </button>
              </div>
            </form>
          </details>
          <label className="check-row" id="project-sync-allow-http">
            <input
              type="checkbox"
              checked={allowPlainHttp}
              disabled={busy}
              onChange={(event) => {
                allowPlainHttpEdited.current = true;
                setAllowPlainHttp(event.target.checked);
              }}
            />
            <span>このサーバーに限って、暗号化されていない http:// で合言葉やトークンを送ることを許可する（LAN・VPN の中のアドレスや名前なら不要）</span>
          </label>
        </section>

        <section className="settings-section" aria-labelledby="project-sync-state">
          <header>
            <h2 id="project-sync-state">登録の状態</h2>
            <p>トークン自体は表示しません。</p>
          </header>
          {tokenError && <p className="note-strong error-text" role="alert">{tokenError}</p>}
          {token === null && !tokenError && <p className="meta" role="status">読み込み中…</p>}
          {token && (
            <>
              <SettingRow id="project-sync-server" label="サーバー">
                <span className="meta">{token.server_url || "まだありません"}</span>
              </SettingRow>
              <SettingRow id="project-sync-user" label="ユーザー名">
                <span className="meta">{token.username || "まだありません"}</span>
              </SettingRow>
              <SettingRow
                id="project-sync-registered"
                label="登録"
                help={transport ? `接続：${transport}` : undefined}
                note={withNote(tokenStateText(token), token.unencrypted_note)}
              >
                <button className="button secondary" type="button" disabled={busy || !token.registered} onClick={() => void forget()}>
                  登録を消す
                </button>
              </SettingRow>
              {stateLines.map((line) => <p key={line} className="meta">{line}</p>)}
            </>
          )}
        </section>

        <section className="settings-section" aria-labelledby="project-sync-projects">
          <header>
            <h2 id="project-sync-projects">プロジェクト</h2>
            <p>プロジェクトの一覧と同期は、次の段階で追加します。この画面からは、まだプロジェクトを操作しません。</p>
          </header>
          <SettingRow
            id="project-sync-switch"
            label="この機能を止める"
            help="既存の「Unityで開く」は、開く前に同期しません。この機能は設定の「Unity」→「プロジェクト同期」でオフにできます。"
          >
            <SettingsLink section="settings-unity">設定を開く</SettingsLink>
          </SettingRow>
        </section>
      </div>
    </section>
  );
}
