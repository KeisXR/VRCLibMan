# プロジェクト同期

Unity プロジェクトを、利用者が自分で用意したサーバー（Forgejo）を通して PC のあいだで同期するための、**試験的で既定オフ**の機能である。同期の中身は別プロジェクトの同期エンジン [vcc-git-sync](https://github.com/KeisXR/vcc-git-sync)（MPL-2.0）が受け持ち、VRCLibMan はその画面向けの入口（`vcc_git_sync::service::AppService`）を `src-tauri/src/project_sync.rs` と `src-tauri/src/project_sync/projects.rs` だけで使う。画面は `src/pages/ProjectSyncPage.tsx` と `src/components/projectSync/`。

使うには、Git と Git LFS がインストールされていることと、自前のサーバーが要る。

既存の機能とは切り離してある。

- 設定の「データの書き出し」（データ移行、`sync_export.rs` / `sync_meta.rs`）と「リモートへ自動同期」（`remote_sync.rs`）は別の機能で、この機能とは関係しない。名前も `project_sync` / `ProjectSync…` に分けている。
- 「プロジェクト」画面、プロジェクトの詳細、「Unityで開く」、AI エージェント連携、常駐・自動起動には手を入れていない。すべて「プロジェクト同期」のタブの中だけで扱う。
- **既存の「Unityで開く」は、開く前に同期しない。** 同期中のプロジェクトでも、Unity はそのときのフォルダの中身のまま開く。同期してから開くときは、このタブの行の「同期してから Unity を開く」を使う（タブにも書いてある）。
- 同期エンジンを動かすのは VRCLibMan だけという前提で作っている（同期エンジン単体のデスクトップアプリと同時に動かすことは考えていない）。

## オンとオフ

設定の「Unity」→「プロジェクト同期」のスイッチで切り替える。既定はオフで、値は `library.sqlite` の設定の行 `project_sync_enabled` に入る（スキーマの変更は無い）。端末ごとの設定なので、データ移行の書き出しには含めない。

- **オフの間**は、同期エンジンのものを何も作らない。`AppService` は無く、スレッド・フォルダの監視・ネットワーク通信も無い。サイドバーにも出ない。
- **オンにすると**、再起動なしでサイドバーに「プロジェクト同期」が 1 項目出て、`AppService` を作り、同期を始める（`AppService::start()`）。エンジンの設定で同期がオンのプロジェクトは、ここから自動で送り・取得する。起動時は、設定がオンのときだけ、起動を待たせないよう裏で始める。始められなかったときは、エンジンの文をタブの上に出す（握りつぶさない）。
- **オフにすると**、同期を止め（`stop()`。動いている 1 周は終わるまで待つ）、`AppService` を捨て、サイドバーから消える。その画面を開いていたときは最初の画面へ戻る。
- 同期は **VRCLibMan が動いている間だけ**行う。終了すると止まる（常駐・トレイ・自動起動は後の段階）。
- オフにしたプロジェクトのロックの解放がサーバーに届かなかったときのやり直しは、エンジンの `spawn_off_retry_loop` を使わず、同じ公開の `AppService::retry_off_releases` を自前の小さなループ（`project-sync-off-retry` スレッド）で呼ぶ。エンジンのループは止める手段が無く、オン・オフのたびにスレッドが残るため。自前のループは `AppService` を弱い参照で持ち、機能をオフにするとすぐ抜ける。解放待ちの無いプロジェクトには何もしない。

同期エンジンの設定ファイルは、エンジンが決める場所（Windows は `%LOCALAPPDATA%\vcc-git-sync\config.toml`）のまま使い、アプリのデータフォルダへは移さない。

アプリの `PATH` は変えない（エンジンの `add_standard_tool_dirs` は呼ばない）。`PATH` はプロセス全体のもので、スレッドが動いたあとに書き換えるのは安全でなく、起動の最初に書き換えるとオフのままの人の動きまで変わるため。そのため macOS で Finder やログインから起動したときは、Homebrew で入れた `git-lfs` が見つからず、「環境の確認」で Git LFS が「なし」と出ることがある。エンジンが子プロセスごとにツールの場所を渡せるようになったら（エンジン側で予定）、その版に上げて使う。

設定の保存と `AppService` を作る・捨てるは 1 組で順に行う（起動時の読み出しも同じ）。続けて切り替えても、設定と `AppService` の有無が食い違わない。

## いまの段階でできること

### 登録

1. **環境の確認**: Git と Git LFS が見つかるかを表示する。Git の認証情報ヘルパーに問題があるときは、エンジンの文のまま表示する。
2. **アドレスと合言葉で登録**: サーバーで `setup.sh pair`（Windows のサーバーは `setup.ps1 pair`）を実行すると表示されるアドレスと合言葉で、この PC 専用のトークンを作り、OS の資格情報ストアに入れる。合言葉は保存もログ出力もせず、送ったら入力欄から消す。
3. **接続の文字列で登録**: `vccsync1:` で始まる接続の文字列を貼って登録する。これも送ったら入力欄から消す。
4. **URL とユーザー名だけ保存**: ブラウザでサインインする PC 向けに、トークンなしでサーバーの URL とユーザー名を保存する（`set_server`）。
5. **登録の状態**: サーバー、ユーザー名、登録済みか、接続の方式（暗号化されていない http のときは注意の文）を表示する。「登録を消す」は確認のあと、この PC の資格情報ストアからトークンを消す（サーバーに作られたトークンは残る）。

暗号化されていない `http://` のサーバーは、LAN・VPN の中のアドレスや名前のほかは、「このサーバーに限って許可する」に印を付けたときだけ使える。判断はエンジンが行う。

### プロジェクト（同期エンジンの画面から写したもの）

- **一覧**: ALCOM / VCC の一覧と、手動で足したフォルダを、エンジンの `registry::list_registry` で読む（エンジンの `registry_lock` の中で）。行ごとに、エンジンが決めた見出し（同期オン・未取り込みなど）、理由の文、同期のスイッチ、動いている同期の状態（同期済み・待機中・Unity 起動中・オフライン・ロック待ち・エラーなど）を出す。
- **状態の読み直し**: タブを開いている間だけ、3 秒ごとに状態と知らせ（`statuses()` / `notices()`）を読む。ウィンドウが隠れている間と、ほかの画面にいる間は読まない。状態がスイッチを使えるかに関わる変わり方（確認中・Unity 起動中・フォルダなし）をしたときと、起動時の Git のロックなどで途中だった行が落ち着いたときは、一覧も読み直す（エンジンの画面と同じ判断）。
- **知らせ**: エンジンが知らせ（競合・ロック・オフライン・エラー）を出すと、メイン画面へ `project-sync-notice` イベント（中身はエンジンの `SyncNotice`）を送り、タブはすぐ読み直す。知らせはタブの「通知」に新しいものから並び、1 件ずつ・すべて消せる。行が分かる知らせには「この行を表示」（`#/project-sync/item/<パス>`）を付ける。OS の通知はまだ出さないが、のちに OS の通知を押したときも、この行き先でその行を開ける。
- **スイッチ**: オンはエンジンの `switch_on`（記録し、確かめ、取得してオフの間に履歴が分かれていないか比べてから同期を始める）。オフは確認のあとエンジンの `switch_off`。未送信の変更があるときは「送信してから止める（推奨）」「未送信のまま止める」「やめる」を選ぶ欄を出す（競合で止まっている間は送れない）。何も消さない。
- **フォルダを追加 / 設定から外す**: 追加は OS のフォルダ選択で選んだフォルダだけ（エンジンの `add_manual`。サンドボックスの印が要る。スイッチはオフのまま）。外すのは確認のあと（`remove_config`。フォルダ・.git・サーバーのデータは残る）。
- **取り込み**: 「取り込む…」「この場所で同期を始める…」「コピーを作って取り込む…」「続きから取り込む…」で、エンジンの確認の画面（`onboard_plan`。何も書かない）を出す。送るファイルの数と大きさ、書くもの、止める理由、送らないもの、前回の残りを見せ、名前が使われているときは別の名前か、サーバー側の clone を選べる。「初回送信」は確認のダイアログのあと 1 回だけ送る（`onboard_run` / `onboard_in_place` / `onboard_copy`）。途中で止まったときは、そのフォルダの続きとして開き直す。「取り込みをやめる」は確認のあと（`onboard_abandon`。何も消さない）。
- **新しい場所を指定**: フォルダが見つからない行に、OS のフォルダ選択で選んだフォルダを、確認のあと記録する（`relocate_project`。同じプロジェクトかはエンジンが確かめる。ファイルは動かさない）。
- **フォルダを開く**: 一覧にある行のフォルダだけを、Rust 側で一覧と突き合わせてから OS のファイル画面で開く（シンボリックリンクとファイルは開かない）。
- **同期してから Unity を開く**: エンジンの `launch_unity`。同期が済み、検査を通ったときだけ Unity を起動し、起動しなかったときは理由を出す。競合・復帰が要る・フォルダなし・Unity の異常終了の疑い・Unity 起動中の行には出さない。
- **サーバーにあるプロジェクト**: 「サーバーの一覧を読み込む」を押したときだけサーバーに問い合わせ（`server_projects`）、この PC に無いものを並べる。clone 先は既定のフォルダ（`clone_root`）の下で、書き換えるか選び直せる。「clone して同期を始める」（`clone_server`）は LFS と VPM の復元まで続けて行い、終わったときだけスイッチをオンにする。ALCOM に登録する手順はエンジンの文のまま出す。
- **同期の設定**: 変更を待つ時間・取得の間隔・失敗後の再試行・clone とコピー先の既定フォルダ・Unity の場所（エンジンの `settings()` / `save_settings`）。範囲外の数はエンジンの画面と同じ範囲に収め、サーバーとユーザー名は登録の欄だけが変える。保存すると動いている同期を始め直す。自動起動は後の段階。

競合で止まっている行と、同期の途中で Unity が開かれて止まっている行は、隠さずに状態を出し、「解決する画面は次の段階でこのタブに追加する」と書く。それまでは止めたままにする（両方の内容は残る）。

### 長い処理の見せ方

取り込み・clone・オンにする・オフにする・同期してから Unity を開くは、エンジンが途中経過（件数）を返さないため、`ProgressGuard` の件数付きの進捗は出せない。代わりに、その欄・行に「取り込んでいます」などの文を `role="status"` で出し、終わるまでほかの操作のボタンを押せなくする（`aria-busy`）。

### 確かめていること（Rust 側）

- どのコマンドも、オフの間は「プロジェクト同期はオフです」で断る。変更するコマンドはメイン画面からだけ受け付ける。
- プロジェクトのパスを受け取るコマンドは、エンジンの一覧にある行のパスだけを扱う（正規化したキーか同じ場所かで突き合わせ、行に記録された書き方で渡す）。手動追加・移動先・コピー先・clone 先は絶対パスだけを受け取り、中身（空か、ほかと重ならないか、同じプロジェクトか）はエンジンが確かめる。
- エンジンを呼ぶ処理は `spawn_blocking` で UI スレッドの外で動かし、状態のロックも DB のロックも持ったまま待たない。エンジンのエラーの文はそのまま返す。

## まだ無いもの

- 競合の解決（`conflict_view` / `conflict_apply`）、同期の途中で Unity が開かれたときの復帰（`recover_view` / `recover_open`）、履歴からの復元（段階 4）。
- 常駐・トレイ・閉じたときの動き・自動起動・OS の通知（段階 5）。それまでは同期はアプリが動いている間だけで、知らせはタブの中だけ。
- Unity エディタ拡張からの呼び出し（後の段階）。
- 接続の文字列をほかの PC 用に写す操作（エンジンの画面にはあるが、クリップボードに秘密を置くため、この段階では入れていない）。

## コマンド

`src/api.ts` と `src-tauri/src/project_sync.rs`・`project_sync/projects.rs` の名前をそろえる。`project_sync_status` と `project_sync_set_enabled` のほかは、オフの間は「プロジェクト同期はオフです」のエラーを返す。エンジンを呼ぶものは `spawn_blocking` で UI スレッドの外で動かし、状態のロックや DB のロックを持ったまま待たない。

| コマンド | 引数 | 返すもの |
| --- | --- | --- |
| `project_sync_status` | なし | `{ enabled }` |
| `project_sync_set_enabled` | `enabled` | `{ enabled }` |
| `project_sync_environment` | なし | `{ git, gitLfs }`（見つかれば `--version` の 1 行目、無ければ null） |
| `project_sync_token_state` | なし | エンジンの `TokenState` のまま |
| `project_sync_pair` | `serverUrl`, `username`（省略可）, `passphrase`, `allowPlainHttp` | エンジンの `PairOutcome` のまま |
| `project_sync_connect` | `connection`, `allowPlainHttp` | エンジンの `TokenState` のまま |
| `project_sync_token_forget` | なし | エンジンの `TokenState` のまま |
| `project_sync_projects` | なし | エンジンの `RegistryReport` のまま |
| `project_sync_sync_status` | なし | `{ projects, notices, label, detail, running, startError }` |
| `project_sync_dismiss` | `id`（null ならすべて） | なし |
| `project_sync_add` / `project_sync_remove` | `path` | エンジンの `MutationReport` のまま |
| `project_sync_switch_on` | `path` | `{ result: SwitchOnReport, registry }` |
| `project_sync_switch_off` | `path`, `mode`（`ask` / `push` / `keep`） | `{ result: SwitchOffReport, registry }` |
| `project_sync_relocate` | `path`, `newPath` | `{ result: MutationReport, registry }` |
| `project_sync_onboard_plan` | `path`, `repoName`（省略可）, `inPlace` | エンジンの `PlanView` のまま |
| `project_sync_onboard_run` / `project_sync_onboard_in_place` | `path`, `repoName` | エンジンの `OnboardReport` のまま |
| `project_sync_onboard_copy` | `source`, `dest`, `repoName` | エンジンの `OnboardReport` のまま |
| `project_sync_onboard_abandon` | `path` | エンジンの `OnboardReport` のまま |
| `project_sync_server_projects` | なし | エンジンの `ServerView` のまま |
| `project_sync_clone` | `repoName`, `dest`（null なら既定のフォルダ） | エンジンの `CloneOutcome` のまま |
| `project_sync_set_server` | `serverUrl`, `username`, `allowPlainHttp` | エンジンの `TokenState` のまま |
| `project_sync_settings` / `project_sync_save_settings` | なし / `settings` | エンジンの `AutoSettings` のまま |
| `project_sync_launch_unity` | `path` | エンジンの `LaunchOutcome` のまま |
| `project_sync_open_folder` | `path` | なし |

`npm run dev` の見本（`src/preview/projectSync.ts`）は切り替えと表示だけを再現する。一覧・状態・知らせ・サーバーの一覧は架空の決まった値（MyWorld など）を返し、登録・同期・取り込み・clone はできない。
