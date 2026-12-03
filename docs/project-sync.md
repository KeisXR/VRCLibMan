# プロジェクト同期

Unity プロジェクトを、利用者が自分で用意したサーバー（Forgejo）を通して PC のあいだで同期するための、**試験的で既定オフ**の機能である。同期の中身は別プロジェクトの同期エンジン [vcc-git-sync](https://github.com/KeisXR/vcc-git-sync)（MPL-2.0）が受け持ち、VRCLibMan はその画面向けの入口（`vcc_git_sync::service::AppService`）を `src-tauri/src/project_sync.rs` だけで使う。

使うには、Git と Git LFS がインストールされていることと、自前のサーバーが要る。

既存の機能とは切り離してある。

- 設定の「データの書き出し」（データ移行、`sync_export.rs` / `sync_meta.rs`）と「リモートへ自動同期」（`remote_sync.rs`）は別の機能で、この機能とは関係しない。名前も `project_sync` / `ProjectSync…` に分けている。
- 「プロジェクト」画面、プロジェクトの詳細、「Unityで開く」、AI エージェント連携、常駐・自動起動には手を入れていない。
- **既存の「Unityで開く」は、開く前に同期しない。** 同期中のプロジェクトでも、Unity はそのときのフォルダの中身のまま開く。

## オンとオフ

設定の「Unity」→「プロジェクト同期」のスイッチで切り替える。既定はオフで、値は `library.sqlite` の設定の行 `project_sync_enabled` に入る（スキーマの変更は無い）。端末ごとの設定なので、データ移行の書き出しには含めない。

- **オフの間**は、同期エンジンのものを何も作らない。`AppService` は無く、スレッド・フォルダの監視・ネットワーク通信も無い。サイドバーにも出ない。
- **オンにすると**、再起動なしでサイドバーに「プロジェクト同期」が 1 項目出て、`AppService` を作る。起動時は、設定がオンのときだけ作る。
- **オフにすると**、`AppService` を止めて捨て、サイドバーから消える。その画面を開いていたときは最初の画面へ戻る。

同期エンジンの設定ファイルは、エンジンが決める場所（Windows は `%LOCALAPPDATA%\vcc-git-sync\config.toml`）のまま使い、アプリのデータフォルダへは移さない。

アプリの `PATH` は変えない（エンジンの `add_standard_tool_dirs` は呼ばない）。`PATH` はプロセス全体のもので、スレッドが動いたあとに書き換えるのは安全でなく、起動の最初に書き換えるとオフのままの人の動きまで変わるため。そのため macOS で Finder やログインから起動したときは、Homebrew で入れた `git-lfs` が見つからず、「環境の確認」で Git LFS が「なし」と出ることがある。エンジンが子プロセスごとにツールの場所を渡せるようになったら（エンジン側で予定）、その版に上げて使う。

設定の保存と `AppService` を作る・捨てるは 1 組で順に行う（起動時の読み出しも同じ）。続けて切り替えても、設定と `AppService` の有無が食い違わない。

## いまの段階でできること

1. **環境の確認**: Git と Git LFS が見つかるかを表示する。Git の認証情報ヘルパーに問題があるときは、エンジンの文のまま表示する。
2. **アドレスと合言葉で登録**: サーバーで `setup.sh pair`（Windows のサーバーは `setup.ps1 pair`）を実行すると表示されるアドレスと合言葉で、この PC 専用のトークンを作り、OS の資格情報ストアに入れる。合言葉は保存もログ出力もせず、送ったら入力欄から消す。
3. **接続の文字列で登録**: `vccsync1:` で始まる接続の文字列を貼って登録する。これも送ったら入力欄から消す。
4. **登録の状態**: サーバー、ユーザー名、登録済みか、接続の方式（暗号化されていない http のときは注意の文）を表示する。「登録を消す」は確認のあと、この PC の資格情報ストアからトークンを消す（サーバーに作られたトークンは残る）。

暗号化されていない `http://` のサーバーは、LAN・VPN の中のアドレスや名前のほかは、「このサーバーに限って許可する」に印を付けたときだけ使える。判断はエンジンが行う。

登録の結果とエラーの文は、エンジンが返した日本語をそのまま表示する。

## まだ無いもの

- プロジェクトの一覧、同期のオン・オフ、取り込み、受け取り、衝突の解決、履歴からの復元。
- 裏での自動同期。この段階では `AppService::start()` と `spawn_off_retry_loop` を呼ばない。呼ぶと、エンジンの設定で既にオンのプロジェクトの自動同期が裏で始まるが、状態や衝突を見せる画面がまだ無いため。
- 同期の通知、トレイの表示。

## コマンド

`src/api.ts` と `src-tauri/src/project_sync.rs` の名前をそろえる。`project_sync_status` と `project_sync_set_enabled` のほかは、オフの間は「プロジェクト同期はオフです」のエラーを返す。エンジンを呼ぶものは `spawn_blocking` で UI スレッドの外で動かし、状態のロックや DB のロックを持ったまま待たない。

| コマンド | 引数 | 返すもの |
| --- | --- | --- |
| `project_sync_status` | なし | `{ enabled }` |
| `project_sync_set_enabled` | `enabled` | `{ enabled }` |
| `project_sync_environment` | なし | `{ git, gitLfs }`（見つかれば `--version` の 1 行目、無ければ null） |
| `project_sync_token_state` | なし | エンジンの `TokenState` のまま |
| `project_sync_pair` | `serverUrl`, `username`（省略可）, `passphrase`, `allowPlainHttp` | エンジンの `PairOutcome` のまま |
| `project_sync_connect` | `connection`, `allowPlainHttp` | エンジンの `TokenState` のまま |
| `project_sync_token_forget` | なし | エンジンの `TokenState` のまま |

`npm run dev` の見本（`src/preview/projectSync.ts`）は切り替えと表示だけを再現し、登録はできない。
