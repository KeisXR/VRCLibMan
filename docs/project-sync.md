# プロジェクト同期

Unity プロジェクトを、利用者が自分で用意したサーバー（Forgejo）を通して PC のあいだで同期するための、**試験的で既定オフ**の機能である。同期の中身は別プロジェクトの同期エンジン [vcc-git-sync](https://github.com/KeisXR/vcc-git-sync)（MPL-2.0）が受け持ち、VRCLibMan はその画面向けの入口（`vcc_git_sync::service::AppService`）を `src-tauri/src/project_sync.rs` と `src-tauri/src/project_sync/` の `projects.rs`・`resolve.rs`・`notify.rs`・`background.rs` だけで使う。画面は `src/pages/ProjectSyncPage.tsx` と `src/components/projectSync/`（閉じたときの案内と通知の行き先は `src/projectSyncBackground.ts`）。

使うには、Git と Git LFS がインストールされていることと、自前のサーバーが要る。

既存の機能とは切り離してある。

- 設定の「データの書き出し」（データ移行、`sync_export.rs` / `sync_meta.rs`）と「リモートへ自動同期」（`remote_sync.rs`）は別の機能で、この機能とは関係しない。名前も `project_sync` / `ProjectSync…` に分けている。
- 「プロジェクト」画面、プロジェクトの詳細、「Unityで開く」、AI エージェント連携には手を入れていない。すべて「プロジェクト同期」のタブの中だけで扱う。常駐（`presence.rs`）・到着の通知（`arrival_notice.rs`）・`lib.rs` には、段階 5 の小さな呼び出しだけを足した（下の「常駐・閉じたとき・通知（段階 5）」）。オフの間は、どれも何もしない。
- **既存の「Unityで開く」は、開く前に同期しない。** 同期中のプロジェクトでも、Unity はそのときのフォルダの中身のまま開く。同期してから開くときは、このタブの行の「同期してから Unity を開く」を使う（タブにも書いてある）。
- 同期エンジンを動かすのは VRCLibMan だけという前提で作っている（同期エンジン単体のデスクトップアプリと同時に動かすことは考えていない）。

## オンとオフ

設定の「Unity」→「プロジェクト同期」のスイッチで切り替える。既定はオフで、値は `library.sqlite` の設定の行 `project_sync_enabled` に入る（スキーマの変更は無い）。端末ごとの設定なので、データ移行の書き出しには含めない。

- **オフの間**は、同期エンジンのものを何も作らない。`AppService` は無く、スレッド・フォルダの監視・ネットワーク通信も無い。サイドバーにも出ない。
- **オンにすると**、再起動なしでサイドバーに「プロジェクト同期」が 1 項目出て、`AppService` を作り、同期を始める（`AppService::start()`）。エンジンの設定で同期がオンのプロジェクトは、ここから自動で送り・取得する。起動時は、設定がオンのときだけ、起動を待たせないよう裏で始める。始められなかったときは、エンジンの文をタブの上に出す（握りつぶさない）。
- **オフにすると**、同期を止め（`stop()`。動いている 1 周は終わるまで待つ）、`AppService` を捨て、サイドバーから消える。その画面を開いていたときは最初の画面へ戻る。
- 同期は **VRCLibMan が動いている間だけ**行う。終了すると止まる。設定の「バックグラウンドで動作」がオンなら、ウィンドウを閉じてもプロセスが残るので同期も続く（段階 5）。
- オフにしたプロジェクトのロックの解放がサーバーに届かなかったときのやり直しは、エンジンの `spawn_off_retry_loop` を使わず、同じ公開の `AppService::retry_off_releases` を自前の小さなループ（`project-sync-off-retry` スレッド）で呼ぶ。エンジンのループは止める手段が無く、オン・オフのたびにスレッドが残るため。自前のループは `AppService` を弱い参照で持ち、機能をオフにするとすぐ抜ける。解放待ちの無いプロジェクトには何もしない。

同期エンジンの設定ファイルは、エンジンが決める場所（Windows は `%LOCALAPPDATA%\vcc-git-sync\config.toml`）のまま使い、アプリのデータフォルダへは移さない。

macOS では、オンにしたときに 1 回だけ、Homebrew と cargo の既存のフォルダを `PATH` の末尾に足す（Finder から起動したアプリは `git-lfs` を見つけられないことがあるため）。オフのままなら `PATH` は変えない。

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
- **知らせ**: エンジンが知らせ（競合・ロック・オフライン・エラー）を出すと、メイン画面へ `project-sync-notice` イベント（中身はエンジンの `SyncNotice`）を送り、タブはすぐ読み直す。知らせはタブの「通知」に新しいものから並び、1 件ずつ・すべて消せる。行が分かる知らせには「この行を表示」（`#/project-sync/item/<パス>`。競合の知らせは「この行を表示（競合の解決）」）を付ける。この行き先で開いた行が競合で止まっているときは、競合の画面も一度だけ開く。競合とエラーは OS の通知でも知らせ、押すとこの行き先で開く（段階 5）。
- **スイッチ**: オンはエンジンの `switch_on`（記録し、確かめ、取得してオフの間に履歴が分かれていないか比べてから同期を始める）。オフは確認のあとエンジンの `switch_off`。未送信の変更があるときは「送信してから止める（推奨）」「未送信のまま止める」「やめる」を選ぶ欄を出す（競合で止まっている間は送れない）。何も消さない。
- **フォルダを追加 / 設定から外す**: 追加は OS のフォルダ選択で選んだフォルダだけ（エンジンの `add_manual`。サンドボックスの印が要る。スイッチはオフのまま）。外すのは確認のあと（`remove_config`。フォルダ・.git・サーバーのデータは残る）。
- **取り込み**: 「取り込む…」「この場所で同期を始める…」「コピーを作って取り込む…」「続きから取り込む…」で、エンジンの確認の画面（`onboard_plan`。何も書かない）を出す。送るファイルの数と大きさ、書くもの、止める理由、送らないもの、前回の残りを見せ、名前が使われているときは別の名前か、サーバー側の clone を選べる。「初回送信」は確認のダイアログのあと 1 回だけ送る（`onboard_run` / `onboard_in_place` / `onboard_copy`）。途中で止まったときは、そのフォルダの続きとして開き直す。「取り込みをやめる」は確認のあと（`onboard_abandon`。何も消さない）。
- **新しい場所を指定**: フォルダが見つからない行に、OS のフォルダ選択で選んだフォルダを、確認のあと記録する（`relocate_project`。同じプロジェクトかはエンジンが確かめる。ファイルは動かさない）。
- **フォルダを開く**: 一覧にある行のフォルダだけを、Rust 側で一覧と突き合わせてから OS のファイル画面で開く（シンボリックリンクとファイルは開かない）。
- **同期してから Unity を開く**: エンジンの `launch_unity`。同期が済み、検査を通ったときだけ Unity を起動し、起動しなかったときは理由を出す。競合・復帰が要る・フォルダなし・Unity の異常終了の疑い・Unity 起動中の行には出さない。
- **サーバーにあるプロジェクト**: 「サーバーの一覧を読み込む」を押したときだけサーバーに問い合わせ（`server_projects`）、この PC に無いものを並べる。clone 先は既定のフォルダ（`clone_root`）の下で、書き換えるか選び直せる。「clone して同期を始める」（`clone_server`）は LFS と VPM の復元まで続けて行い、終わったときだけスイッチをオンにする。ALCOM に登録する手順はエンジンの文のまま出す。
- **同期の設定**: 変更を待つ時間・取得の間隔・失敗後の再試行・clone とコピー先の既定フォルダ・Unity の場所（エンジンの `settings()` / `save_settings`）。範囲外の数はエンジンの画面と同じ範囲に収め、サーバーとユーザー名は登録の欄だけが変える。保存すると動いている同期を始め直す。ログイン時の起動は、このアプリの「ログイン時に起動」をそのまま使う（段階 5）。

### 競合の解決・復帰・過去の状態に戻す（段階 4）

競合で止まっている行と、同期の途中で Unity が開かれて止まっている行は、隠さずに状態を出し、行のボタンから選ぶ画面を開く。選ぶまでは止めたままにする（両方の内容は残る）。画面は一度に 1 つ、一覧の上に開く（`src/components/projectSync/ProjectSyncConflict.tsx` / `ProjectSyncRecover.tsx` / `ProjectSyncHistory.tsx`、文の組み立ては `src/projectSyncResolve.ts`）。

- **競合を解決する**（エンジンの画面の競合の画面を写したもの）: `conflict_view` で、ファイルごとにこのPCと相手のPCで何が起きたか（PC・追加 / 変更 / 削除・大きさ・LFS・変更日時・コミット）を出す。片方だけの変更はエンジンが決めた側（`default_take`）で反映し、選ぶ欄は出さない。両方が変えたファイルは「このPC」か「相手」をすべて選ぶまで「この内容で確定」を押せない（「すべてこのPCを採用」「すべて相手を採用」もある）。確定は確認のダイアログのあと 1 回だけ `conflict_apply` に送り、送るのは利用者が選んだものだけ。採用しない側も退避ブランチと履歴に残り、ファイルの中身は混ぜない（画面とダイアログに書く）。終わらなかったとき（`locked` など）は画面を閉じず、選んだ内容を残してもう一度押せる。
- **復帰の操作を選ぶ**（エンジンの画面の復帰の画面を写したもの）: `recover_view` で、このPCの変更（「この状態を記録する」で記録されるもの。`git status --short` の行）を出し、「同期をやり直す」（`retry`）か「この状態を記録する」（`record`）を、確認のダイアログのあと `recover_open` に送る。Unity が開いている間はそう書き、どちらもエンジンが断る（ボタンは押せるままにして、断った理由をそのまま出す。Unity を閉じてから同じボタンを押せばよい）。終わらなかったとき（まだ `open-unsynced`）は画面を閉じない。
- **履歴・過去に戻す**（エンジンに画面は無く、言い方は CLI の `sync history` / `show` / `restore` に合わせた）: 同期がオンで動いている行に出す。
  - 履歴は `history` で新しい順に 20 件ずつ読み（「もっと読む」で続き）、`いまの状態`・`未送信`・`<id> に戻した`・`競合の解決` の印と、変わったファイル（5 件まで）を出す。この PC が取り込んだ記録だけで、サーバーには問い合わせない。
  - 「この時点といまを比べる」で `restore_view` を呼び、増える・減る・変わるファイルと件数、エンジンの注記（未記録の変更を先に記録して送る、Packages が変わる、Library は変えない）と戻せない理由（`.meta` が欠ける、追跡していないファイルを上書きする、など）を出す。何も書かない。
  - 一部だけ戻すときは、変わるファイルに印を付けるか、相対パス（1 行に 1 つ。フォルダも可）を書いて「選んだものだけで確かめる」を押す。エンジンが、ファイルと `.meta` を組で、フォルダは中身と `.meta` ごと範囲に入れ、その一覧（`selected`）を出す。選び直したら、確かめ直すまで戻せない。
  - 「この時点に戻す…」は、いま画面に出ている確認と同じ時点・同じ範囲だけを `restore_apply` に送る。その前の確認のダイアログに、プロジェクトの名前・時点（日時・id・PC）・範囲・増える / 減る / 変わる件数を出す。動いている間は、どの行の操作も押せない（行に「戻しています」と出る）。結果はエンジンの文のまま出し、戻したときは「元に戻すには、履歴の <id> の時点に戻してください。」を足して、履歴を読み直す（戻した記録が一番上に積まれる）。
  - 戻した結果は新しい記録として積み、履歴は書き換えない（戻す前の時点にもまた戻せる）。戻す前にエンジンがいつもの同期を行い、できないとき（オフライン、ほかの PC が使用中、競合、Unity が開いている）は戻さずに理由を返す。`Library` などの追跡していないフォルダは変えない。これらは画面の説明と確認のダイアログの両方に書く。
  - 行の状態から、エンジンが必ず断ると分かるとき（競合で止まっている、復帰待ち、Unity 起動中、Unity の異常終了の疑い、フォルダなし）は戻すボタンを出さず、その理由を出す。オフライン・ロック待ちは、いまはつながっているかもしれないのでエンジンに任せる。
  - 確認からダイアログまでの間に別の PC の変更が届いても、エンジンは戻す直前の状態でもう一度確かめ直してから戻す（件数がずれたときは結果の文で分かる）。

### 常駐・閉じたとき・通知（段階 5）

閉じたときの動きは変えない。設定の「起動と常駐」→「バックグラウンドで動作」が**オフ**なら、ウィンドウを閉じると今までどおりアプリが終了し、同期も止まる。**オン**なら、今までどおり窓（WebView）だけが消えてプロセスが残り、同期はそのまま続く。トレイの有無とメニュー（「開く」「終了」）も変えない。

- **タブの注意**: バックグラウンド動作がオフ（`project_sync_sync_status` の `backgroundMode` が false。トレイが出せないときもオフとして扱う、`presence::background_mode_enabled`）で、同期がオンのプロジェクトが 1 つでもあるあいだ、「プロジェクト」の欄に「閉じると同期も止まる」注意と「起動と常駐の設定を開く」（`SettingsLink`）を出す（`#project-sync-close-note`）。
- **初めて閉じたとき**: バックグラウンド動作がオフで、この機能がオンで、同期が動いているプロジェクトがあるときに**初めて**メイン画面を閉じると、1 回だけ閉じるのを止め（`presence::handle_main_close` の「終了する」側から `project_sync::background::hold_first_close`）、画面に案内のダイアログ（`#project-sync-close-notice`）を出す。「このまま閉じる」は Rust の `project_sync_close_window` でもう一度閉じ、今までどおり終了する。「設定を開く」は案内を閉じて設定の「起動と常駐」へ移る（閉じない）。案内を出したことは止めた時点でメモリに立て、設定の行 `project_sync_close_told` にも書く（端末ごと。データ移行には載せない）。だから 2 回目からは、画面が応えなくても必ず閉じる。閉じるときに DB は読まない（オンにしたときに読んでおく）。
- **OS の通知**: エンジンの知らせのうち、出すのは次の種類だけ（`project_sync/notify.rs` の `notifies`）。オフの間は `AppService` が無いので何も出ない。続けて届いたものは 2.5 秒まとめて 1 つにし（到着の通知と同じ長さ）、エンジンが振る知らせの番号で同じものを二度出さない。

  | 知らせの種類 | OS の通知 | 例（エンジンの見出し） |
  | --- | --- | --- |
  | 競合（`conflict`） | 出す | 競合しました |
  | エラー（`error`） | 出す | フォルダが見つかりません / Unity の異常終了が疑われます / 同期の途中で Unity が開かれました / 同期できませんでした（サインイン・リポジトリ・Git が無い など） / 送信しました（確認が必要です） |
  | ロック（`lock`） | 出さない（エンジンが再試行する） | ロックで送れません |
  | オフライン（`offline`） | 出さない（エンジンが再試行する） | サーバーに届きません |

  通知の見出しはエンジンの `notice_title`（`[競合] MyWorld` など）、本文はエンジンの見出しと、Git の詳しい文を除いた文（`failure_text::without_detail`）。複数のときは「プロジェクト同期：確認が必要な知らせが N 件あります」と、3 件までの見出し。出し方は到着の通知（`arrival_notice.rs`）と同じで、Windows はアプリの識別子のトースト（インストールしていないビルドは PowerShell の名前で出る）、ほかの OS は通知プラグイン。プロセス全体の AUMID は変えず、`notify-rust` も使わない。通知の履歴には、プロジェクトの名前（フォルダ名）が残る。
- **通知を押したとき**: VRCLibMan の窓を前に出し（常駐で窓が無いときは作り直す。`presence::show_main_later`）、「プロジェクト同期」のタブのその行を開く（`#/project-sync/item/<パス>`。競合なら競合の画面も開く）。エンジンの `SyncNotice` にはまだパスが無いので、行はプロジェクトの名前で引き、動いている同期の中で名前が 1 つだけ合うときに限る。合わない・2 つ以上あるとき、違う行の知らせをまとめたときは、タブだけを開く（`notify::row_for_notice`。後のエンジンの版で `SyncNotice` に `path` が足されたら、ここだけを替える）。Windows のトーストは `vrclibman://project-sync/notice/<番号>` を開き、`lib.rs` の `on_open_url` から `notify::open_urls` が、覚えている番号（直近 32 件）のときだけ行き先を置く。ほかの OS は通知プラグインが押された通知の番号を知らせる。知らない番号は無視するので、外のページが同じ URL を開いても行き先は選べない。行き先は画面が `project_sync_take_route` で 1 回だけ受け取り、`src/projectSyncBackground.ts` が形（タブかその行）を確かめてから移る。窓を作り直したときも、画面が作られた直後に受け取る。アプリが終了していた後に Windows の通知センターから押したときは、普通に起動するだけ（行き先は覚えていない）。
- **トレイのヒント**: Windows と macOS では、この機能がオンでトレイがある（バックグラウンド動作がオン）あいだ、トレイのヒントを「VRCLibMan（プロジェクト同期：同期済み 1 件）」のように、エンジンのまとめ（`tray()` の文）付きにする（5 秒ごとに読み直す）。オフにすると「VRCLibMan」に戻す。Linux のトレイ（`presence_linux.rs`）には手を入れていないので、ヒントは変わらない。
- **ログイン時の起動**: 「ログイン時に起動」で窓を出さずに起動したときも、`project_sync::setup` が設定どおりに同期を始める。窓が無いあいだの `project-sync-notice` は届く先が無いだけで害は無く、OS の通知は出る。窓を作り直すと、タブは状態と知らせを Rust から読み直す。
- **終了するとき**: 本当に終了するとき（トレイの「終了」、バックグラウンド動作がオフで閉じたとき、macOS の更新後の再起動）は、`presence::handle_run_event` の `RunEvent::Exit` から `project_sync::background::shutdown` が同期のハブを止める（`stop()`）。`stop()` は動いている 1 周（Git の送受信）が終わるまで待つので、別のスレッドで呼び、3 秒（`EXIT_WAIT`）を過ぎたら待たずに終了へ進む。そのときは 1 周がプロセスの終わりで打ち切られる（段階 4 までと同じで、エンジンは次の起動でやり直す）。Windows の更新の適用はインストーラーがアプリを終わらせるので、この処理は通らない（これも段階 4 までと同じ）。

### 長い処理の見せ方

取り込み・clone・オンにする・オフにする・同期してから Unity を開く・競合の確定・復帰・過去に戻すは、エンジンが途中経過（件数）を返さないため、`ProgressGuard` の件数付きの進捗は出せない。代わりに、その欄・行に「取り込んでいます」などの文を `role="status"` で出し、終わるまでほかの操作のボタンを押せなくする（`aria-busy`）。

### 確かめていること（Rust 側）

- どのコマンドも、オフの間は「プロジェクト同期はオフです」で断る。変更するコマンド（競合の確定・復帰・戻すを含む）はメイン画面からだけ受け付ける。
- 戻す時点は履歴の id（16 進の 4〜64 文字）だけを受け取る。戻すファイル・フォルダと競合で選んだファイルは、プロジェクトの中の相対パスだけを受け取り、絶対パス（`C:\…`、`/…`、`\…`）・`..` を含むもの・空のものはエンジンに渡す前に断る。エンジンも、`..`・`.`・空の区切り・先頭の `/` や `-`・NUL のパスとどちらの時点にも無いパスを戻す前に止め、時点が `main` の履歴に無いときも断る（Windows のドライブ付きのパスはエンジンが相対パスとして読むので、先にこちらで断る）。
- プロジェクトのパスを受け取るコマンドは、エンジンの一覧にある行のパスだけを扱う（正規化したキーか同じ場所かで突き合わせ、行に記録された書き方で渡す）。手動追加・移動先・コピー先・clone 先は絶対パスだけを受け取り、中身（空か、ほかと重ならないか、同じプロジェクトか）はエンジンが確かめる。
- エンジンを呼ぶ処理は `spawn_blocking` で UI スレッドの外で動かし、状態のロックも DB のロックも持ったまま待たない。エンジンのエラーの文はそのまま返す。

## まだ無いもの

- Unity エディタ拡張からの呼び出し（同梱のエディタ拡張から、同期の状態を見たり同期してから開いたりする入口。後の段階）。
- エンジンの `SyncNotice` にパスが入ったら、通知を押したときの行を名前ではなくパスで引く（`notify::row_for_notice` だけを替える）。
- Linux のトレイのヒント。
- 接続の文字列をほかの PC 用に写す操作（エンジンの画面にはあるが、クリップボードに秘密を置くため、この段階では入れていない）。

## コマンド

`src/api.ts` と `src-tauri/src/project_sync.rs`・`project_sync/projects.rs`・`project_sync/resolve.rs` の名前をそろえる。`project_sync_status`・`project_sync_set_enabled`・`project_sync_take_route`（null を返す）・`project_sync_close_window`（閉じるだけ）のほかは、オフの間は「プロジェクト同期はオフです」のエラーを返す。エンジンを呼ぶものは `spawn_blocking` で UI スレッドの外で動かし、状態のロックや DB のロックを持ったまま待たない。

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
| `project_sync_conflict_view` | `path` | エンジンの `ConflictView` のまま |
| `project_sync_conflict_apply` | `path`, `choices`（`[{ path, take: "local" \| "remote" }]`） | エンジンの `EngineReport` のまま |
| `project_sync_recover_view` | `path` | エンジンの `RecoverView` のまま |
| `project_sync_recover_open` | `path`, `choice`（`retry` / `record`） | エンジンの `EngineReport` のまま |
| `project_sync_history` | `path`, `skip`, `limit`（省略時 20、最大 200） | エンジンの `HistoryReport` のまま |
| `project_sync_restore_view` | `path`, `target`（履歴の id）, `paths`（空ならプロジェクト全体） | エンジンの `RestorePlan` のまま |
| `project_sync_restore_apply` | `path`, `target`, `paths` | エンジンの `RestoreReport` のまま |
| `project_sync_take_route` | なし | 押された OS の通知の行き先（`#/project-sync` かその行）。無いとき・オフの間・メイン画面以外は null。1 回だけ返す |
| `project_sync_close_window` | なし | なし（初めて閉じたときの案内の「このまま閉じる」。メイン画面を閉じ直す） |

イベント: `project-sync-notice`（エンジンの `SyncNotice`）、`project-sync-open-route`（行き先を取りに来させる。中身なし）、`project-sync-close-notice`（初めて閉じたときの案内を出させる。中身なし）。`project_sync_sync_status` の返す値には `backgroundMode`（バックグラウンド動作が効いているか）も入る。

`npm run dev` の見本（`src/preview/projectSync.ts`）は切り替えと表示だけを再現する（バックグラウンド動作はオフとして返すので、タブに閉じたときの注意が出る。OS の通知と閉じたときの案内は無い）。一覧・状態・知らせ・サーバーの一覧・競合の画面（1 件）・履歴と戻したときの差分は架空の決まった値（MyWorld、pc-a など）を返し、登録・同期・取り込み・clone・競合の確定・復帰・戻す操作はできない。
