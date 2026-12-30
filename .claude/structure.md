# ディレクトリ構成

Pike のファイル単位の構成。CLAUDE.md の「ディレクトリ構成」から切り出したもので、起動時には
読み込まない。**`src/` と `src-tauri/src/` にファイルを足したら、ここにも 1 行足す**
（`just check-docs` がファイル名で照合する。`mod.rs` は親ディレクトリ名で照合する）。

```
pike/
├── CLAUDE.md                  # AI 開発向け: 全体像・規約・運用
├── README.md                  # ユーザー向け概要・インストール・マニュアルへの導線
├── justfile                   # 開発タスクの入口（#231。CI の各ステップもここを呼ぶ）
├── docs/
│   └── manual/                # ユーザーマニュアル（日本語・フォルダ分割）
│       ├── README.md          # マニュアル索引
│       ├── *.md               # 機能別ページ（getting-started, editor, git 等）
│       └── img/               # スクリーンショット（README のヒーロー画像もここ。#279）
├── scripts/
│   ├── download-rg.sh         # rg サイドカーバイナリのダウンロード
│   ├── check-docs.mjs         # ドキュメント整合チェック（just check-docs が呼ぶ）
│   ├── check-shortcuts.ts     # マニュアルの早見表と実装の割り当ての照合（just check-shortcuts、#280）
│   ├── gen-credits.mjs        # 依存のライセンス一覧を src/assets/credits.json に作る（just credits / check-credits、#420）
│   ├── make-icons.sh          # アイコン一式を icon.svg から作り直す（#256）
│   ├── package-portable.sh    # ポータブル版の zip を作る（just package-portable、#451）
│   ├── release-prepare.mjs    # リリース PR の中身（CHANGELOG・lockfile・クレジット）をそろえる（tagpr の postVersionCommand、#529）
│   ├── release-notes.mjs      # CHANGELOG の節からリリースノートの本文を作る（Release の draft ジョブ、#505）
│   ├── release-assets.mjs     # リリースのアセットの名前と性質の表。bundle・attest・upload・updater-json が引く（#585）
│   ├── updater-json.mjs       # ドラフトから latest.json を組み立て、署名を検証する（Release の updater-json ジョブ、#505）
│   └── tagpr/                 # kan/tagpr-scripts の subtree。CHANGELOG と lockfile の書き換え（#562 / #565。中は編集しない）
├── tests/                     # フロントの純粋なロジックのテスト（*.test.ts。just test-ts、#403）
├── src-tauri/
│   ├── Cargo.toml
│   ├── rustfmt.toml       # Rust の整形設定（#313。max_width = 100）
│   ├── tauri.conf.json
│   ├── Info.plist         # macOS の TCC 許可ダイアログの説明文（#296。tauri がマージする）
│   ├── entitlements.plist # macOS の hardened runtime のリソースアクセス（#296。XML コメント不可）
│   └── src/
│       ├── main.rs            # Tauri エントリポイント
│       ├── lib.rs             # Tauri Builder 設定・コマンド登録
│       ├── types.rs           # ShellConfig・WSL_EXTRA_PATH・bash_quote 等の共通型/ヘルパー
│       ├── agents.rs          # PATH にあるエージェントの検出（#275。一覧はフロントの表）
│       ├── agent_hook.rs      # mod からの申告と知らせを受ける口（#299。`pike agent-hook`）
│       ├── agent_mod.rs       # 同梱の Claude Code の mod の配置と、読み込ませる環境変数（#437。本体は src-tauri/claude-mod/）
│       ├── app_log.rs         # ログファイル（インストール版でも書く・フロントのエラーの受け口・フォルダを開く、#415）
│       ├── autostart.rs       # ログイン時の起動（HKCU の Run キー、Windows のみ、#419）
│       ├── bell.rs            # ターミナルの BEL で鳴らす OS のシステム音（MessageBeep / NSBeep、#481）
│       ├── agent_sessions.rs  # 再開できる過去セッションの一覧（#267。出所は 4 つとも違う）
│       ├── agent_live.rs      # 今動いているセッションの一覧を、環境とアカウントごとに集める口（#633）
│       ├── agent_usage/
│       │   ├── mod.rs         # 使用量を種別に依らない形で返す（#263。id でアダプタへ振り分け）
│       │   ├── copilot.rs     # Copilot の premium request（~/.copilot の events.jsonl）
│       │   └── opencode.rs    # opencode のトークンと費用（`opencode db … --format json`）
│       ├── font.rs            # フォント列挙（font-kit でモノスペース検出）
│       ├── cli.rs             # CLI 引数パース・CliState・single-instance 連携
│       ├── wait.rs            # `pike --wait`（GIT_EDITOR 連携）・WM_COPYDATA 待機管理
│       ├── run.rs             # `pike run`（端末の要るコマンドを Pike のタブで走らせ、終了コードを返す。名前付きパイプ、#787）
│       ├── elevate.rs         # 管理者ターミナル（--new-instance で昇格起動、#138）
│       ├── browser.rs         # ブラウザのタブの子 webview（#368。`unstable` の `add_child`）
│       ├── browser_nav.rs     # 子 webview の移動を WebView2 のイベントで見分ける（ユーザーの操作か・ページの中の移動か、#416。Windows のみ）
│       ├── html_preview.rs    # HTML のプレビューの配信（#399。`pike-preview` のスキームと仮想ファイル）
│       ├── vue_preview.rs     # Vue SFC のプレビュー（#397。外部コマンド `vue-preview` の検出と描画）
│       ├── site_rules.rs      # ドメインごとの JS と CSS を差し込むスクリプトの組み立て（#368）
│       ├── jira/              # Jira の拡張機能の JS（#380。jirapp から写した正本。site_rules.rs が include_str! で埋め込む）
│       ├── http.rs            # 外部ホストへの取得の共通部（クライアント使い回し・上限付き読み）
│       ├── page_title.rs      # 貼り付けた URL のページタイトル取得（Markdown リンク、#241）
│       ├── pike_path.rs       # ターミナルのシェルから pike.exe が見つかるかの検査（#717）
│       ├── wsl_health.rs      # WSL が固まったことの検出と `wsl --shutdown` での再起動（#769）
│       ├── portable.rs        # ポータブル版の判定・データの置き場・identifier・パスの相対化（#451）
│       ├── favicon.rs         # ブラウザのタブに出すサイトのアイコンの取得（#400）
│       ├── remote_image.rs    # 承認済みホストの画像取得（Markdown プレビュー、#239）
│       ├── cache.rs           # mtime キャッシュと、キーごとの probe レジストリ（#315）と、実行中の呼び出しの合流（#795）
│       ├── service_cli.rs     # issue / CI の CLI を走らせる入口（読み取りは時間切れのやり直しと実行中の取得の共有、#795）
│       ├── shell_probe.rs     # シェルに PATH と環境変数を 1 回で聞く共有部（#275）
│       ├── ssh_agent.rs       # 鍵を ssh-agent に預ける（#386。パスフレーズは子の stdin 経由）
│       ├── settings_sync.rs   # 設定・プロジェクト一覧の同期ファイル読み書き（#164）
│       ├── settings_gist.rs   # 設定の同期の同期先としての GitHub Gist（#403。`gh api` 経由、本文は標準入力）
│       ├── window_geom.rs     # プロジェクト単位のウィンドウ geometry（#200）と仮想デスクトップ（#317）
│       ├── drop_paths.rs      # タブバーへの OS ファイルドロップの実パス解決（WebView2 COM）
│       ├── webview_focus.rs   # ウィンドウが得たフォーカスを本体の webview へ渡す（#439、WebView2 COM）
│       ├── dialog_win.rs      # ファイル / フォルダ選択のダイアログ（#638、Windows 専用 COM。入口は lib.rs の `mod dialog`）
│       ├── vdesk/mod.rs       # 仮想デスクトップ（#317、Windows 専用 COM。他 OS は stub）
│       ├── jumplist/mod.rs    # タスクバーのジャンプリスト（#160、Windows 専用 COM）
│       ├── appmenu/mod.rs     # macOS のアプリケーションメニュー（#254、macOS 専用）
│       ├── tray/mod.rs        # システムトレイ（#161）
│       ├── toast/
│       │   ├── mod.rs         # デスクトップ通知（#318、Windows 専用。押すとウィンドウが前に出る）
│       │   └── activation.rs  # 押されたことを受ける `pike://` の組み立てと読み取り（#334）
│       ├── diagnostics/mod.rs # 外部リンタ実行 → Problems パネル
│       ├── codex_usage/
│       │   ├── mod.rs         # 間接 Codex（CLI）のトークン使用量集計（~/.codex 解析）
│       │   └── live.rs        # 今動いている Codex のセッション（#633。rollout の mtime とターンの印から推す）
│       ├── claude_usage/
│       │   ├── mod.rs         # Claude Code のトークン使用量集計（~/.claude ログ解析）
│       │   ├── config.rs      # CLAUDE_CONFIG_DIR の解決とアカウント読み出し（#225）
│       │   ├── job.rs         # 裏で動いているセッションの途中経過と PR（#814。`jobs/<jobId>/state.json`）
│       │   ├── live.rs        # 今動いている Claude のセッション（#625。`sessions/<pid>.json` と生存の照合）
│       │   ├── rate.rs        # `claude -p "/usage"` のレート制限パース（#117）
│       │   └── sessions.rs    # 再開できる過去セッションの Claude ぶんの収集（#220。口は agent_sessions.rs）
│       ├── pty/
│       │   ├── mod.rs         # PTY 管理（WSL/cmd/PowerShell/PowerShell 7/Git Bash 対応）
│       │   └── busy.rs        # シェル以外のプロセスが動いているかの判定（#178）
│       ├── watcher/
│       │   └── mod.rs         # ファイル監視（notify + WSL inotifywait）
│       ├── project/
│       │   ├── mod.rs         # プロジェクト CRUD・WSL ディストロ検出・グループ永続化
│       │   └── transient.rs   # 登録せずに開いたディレクトリのメモリ内プロジェクト（#230）
│       ├── fs/
│       │   ├── mod.rs         # WSL/Windows 両対応ファイル操作・IGNORED_DIRS
│       │   ├── large.rs       # 大きなファイルビューアの読み取り経路と保存（行の疎な索引・範囲読み・全体の検索、#630）
│       │   └── pieces.rs      # 大きなファイルビューアの編集（行単位のピーステーブルと取り消しの履歴、#630）
│       ├── git/
│       │   ├── mod.rs         # git CLI ブリッジ（status/log/diff/commit/push/pull 等）
│       │   ├── blame.rs       # エディタの blame（`git blame --incremental` の読み取り、#510）
│       │   ├── file_link.rs   # 行をホスティングサービスで開くための git の情報（ファイルのディレクトリで 1 回、#540）
│       │   └── worktree.rs    # worktree の作成（gitignore 済みファイルのコピー込み）と削除（#478）
│       ├── docker/
│       │   ├── mod.rs         # bollard クライアント・compose パース・ログストリーム
│       │   └── tunnel.rs      # 未公開ポートへの socat ポートフォワード（#120）
│       ├── db/
│       │   ├── mod.rs         # 簡易 DB ビューワ（#632）。mysql / psql をコンテナ（bollard の exec）かシェルで起こす。入力した SQL の実行（`db_execute`、#646）
│       │   ├── redis.rs       # Redis ビューワ（#647）。redis-cli --json でキーの一覧（SCAN）と型ごとの値を読む（書き込まない）
│       │   └── sql.rs         # 発行する固定の SQL・識別子と文字列の引用・入力した SQL の流し方の判定・クライアントの出力の読み方・書き出しの整形
│       ├── issues/
│       │   └── mod.rs         # gh 経由の GitHub issue 一覧（#278）
│       ├── ci/
│       │   └── mod.rs         # gh / circleci 経由の CI の実行の一覧・再実行・中止（#457）
│       ├── search/
│       │   └── mod.rs         # rg/grep バックエンド判定・検索・list_project_files
│       ├── tasks.rs           # package.json/Makefile/deno.json/Cargo.toml のタスク再帰検出
│       └── bin/               # 検証バイナリ（verify_pty / verify_tmux / verify_bollard / verify_busy / verify_toast）
├── src/                       # Vue/TypeScript フロント
│   ├── App.vue                # ルート（PTY ルーター初期化・プロジェクト復元）
│   ├── main.ts
│   ├── i18n/                  # 国際化（日英）: index.ts（useI18n/locale）+ en.ts / ja.ts
│   ├── types/
│   │   ├── tab.ts             # Tab Union type・ShellType・SidebarPanel・共通ヘルパー
│   │   ├── project.ts         # ProjectConfig・PinnedTabDef
│   │   ├── agentUsage.ts      # 使用量の共通の形（#263。種別ごとの型を持たない）
│   │   ├── agentSession.ts    # 再開できるセッション 1 件（#267）
│   │   ├── liveSession.ts     # 今動いている Claude Code のセッション 1 件（#625）
│   │   ├── js-beautify.d.ts   # js-beautify の型（同梱されないので使う 3 関数だけ宣言、#366）
│   │   ├── markdown-it-emoji.d.ts  # 絵文字の対応表（`lib/data/full.mjs`）の型（#482）
│   │   ├── diagnostics.ts  docker.ts
│   │   ├── db.ts              # DB ビューワの接続先と結果（#632。Rust の `db` と同じ形）
│   │   ├── git.ts  search.ts  tasks.ts  issues.ts  ci.ts
│   ├── components/
│   │   ├── ProjectSwitcher.vue  # fzf 風プロジェクト切替 + 新規作成モーダル
│   │   ├── QuickOpen.vue        # Ctrl+P コマンドパレット（ファイル/>タスク/@タブ/:行/!ブランチ/?ヘルプ）
│   │   ├── ConfirmDialog.vue    # カスタム確認ダイアログ（Teleport、prompt 入力対応）
│   │   ├── KeyboardShortcuts.vue # ショートカット一覧モーダル
│   │   ├── AboutDialog.vue      # About（バージョンと依存のライセンス。StatusBar のバージョンから開く、#420）
│   │   ├── HelpButton.vue       # 各 UI からマニュアル該当ページを開く「?」ボタン
│   │   ├── RateMeters.vue       # 利用率の帯グラフ（StatusBar と状態タブで共有、#226）
│   │   ├── ColorDot.vue         # プロジェクトカラーのドット（#121）
│   │   ├── IgnoreSpaceToggle.vue  # 差分の空白の違いを無視するボタン（diff / 履歴 / コミットタブで共有、#453）
│   │   ├── RenameNote.vue       # 「名前が変わった」見出し（diff タブと履歴タブで共有、#306）
│   │   ├── DiffPreview.vue      # diff タブのプレビュー比較（変更前後を左右に描く、#524）
│   │   ├── PatchSplit.vue       # 一覧と 1 ファイルの差分の 3 分割（コミットタブと作業中の変更のタブで共有、#526）
│   │   ├── PatchLines.vue       # 統合形式の差分の表 1 枚（PatchSplit の右のペイン、#526）
│   │   ├── PatchFileRow.vue     # 変更されたファイルの一覧の 1 行（コミットタブと作業中の変更のタブ、#526）
│   │   ├── AgentSessionsMenu.vue # 「最近のセッション」の行とサブメニュー（起動メニューの 2 か所で共有、#267）
│   │   ├── LiveSessionMenu.vue  # 今動いているセッションの右クリックメニュー（パネルと詳細のタブで共有、#625）
│   │   ├── LiveAccountHeading.vue  # セッションの一覧のアカウントの見出し（エージェントと環境をアイコンで、#633）
│   │   ├── LiveProgress.vue  # セッションが待っているものか途中経過の 1 行（#814）
│   │   ├── LiveSessionPrs.vue  # セッションが作った PR の番号（#814）
│   │   ├── LiveStateMark.vue  # セッションの状態の印（対応待ちの PR は PR の形、#814。長く動いていないアイドルは雪の結晶、#748）
│   │   ├── LiveStatusMarks.vue  # 畳んだアカウント・プロジェクトに並べる状態の印（8 個まで、+N、#748）
│   │   ├── LiveViewToggle.vue  # セッションの一覧の表示の切り替え（状態ごと／プロジェクトごと、長く動いていないアイドルを隠す、#748）
│   │   ├── LiveManageButton.vue # 裏のセッションを操作する画面（`claude agents`）を新しいターミナルで開くボタン（#809）
│   │   ├── LiveLaunchMenu.vue  # セッションの一覧のプロジェクトの行の「+」から出す起動メニュー（#748）
│   │   ├── TerminalPeekPopup.vue # ターミナルのチラ見のポップアップ（プロジェクトのプルダウンとセッションの一覧で共有、#319 / #631）
│   │   ├── TerminalPeekMark.vue  # ホバーでチラ見する印（セッションのパネルと詳細のタブで共有、#631）
│   │   ├── ProjectIcon.vue      # プロジェクトの絵文字アイコン（#203）
│   │   ├── MoveProjectMenu.vue  # プロジェクトを別のウィンドウへ移すときの行き先のメニュー（#469）
│   │   ├── CreateWorktreeDialog.vue # worktree の作成ダイアログ（名前・ベースブランチ・作成先、#478）
│   │   ├── DbConnectDialog.vue # DB ビューワの接続のダイアログ（接続のフォームはここ 1 つ、#632）
│   │   ├── WatcherNotice.vue    # ファイル監視の知らせの帯（ツリーと設定画面で共有、#385）
│   │   ├── ListErrorStrip.vue   # 一覧の取得の失敗と、残している一覧の時刻（issue と CI のパネルで共有、#795）
│   │   ├── ToolNotice.vue       # 足りないツールの帯の見た目（ファイル監視と ripgrep で共有）
│   │   ├── layout/
│   │   │   ├── ProjectSelect.vue # プロジェクトの表示と切替（サイドバー上部 / タブバー左、#298）
│   │   │   ├── SideBar.vue    # アイコンナビ + パネル
│   │   │   ├── TabPane.vue    # 作業領域（1〜2 ペイン）とタブの中身の配置（#308）
│   │   │   ├── TabBar.vue     # 1 ペインぶんのタブバー（+ / シェル選択 / 各種メニュー、#308）
│   │   │   ├── TabItem.vue    # タブバーの 1 枚（固定タブの列と通常の列で共有、#305）
│   │   │   ├── TabIcon.vue    # タブの種別のアイコン（タブバーと溢れた一覧で共有、#400）
│   │   │   ├── StatusBar.vue  # ブランチ/worktree セレクタ/ahead-behind/トークン使用量/エンコード/改行/repo リンク
│   │   │   ├── StatusClock.vue # ステータスバーの右端の日付と時刻（設定で出す。1 分ごとの更新を StatusBar から切り離す）
│   │   │   └── StatusPower.vue # ステータスバーの右端の電源とバッテリー残量（設定で出す。`navigator.getBattery`、#467）
│   │   ├── panels/
│   │   │   ├── FileTreePanel.vue  # ファイルツリー
│   │   │   ├── ProjectPanel.vue   # プロジェクト一覧・登録・編集・削除（GroupComboBox/ProjectListItem に分割）
│   │   │   ├── GroupComboBox.vue  ProjectListItem.vue  ColorSelect.vue  IconSelect.vue
│   │   │   ├── AllowedHostList.vue # 承認済みホストの一覧（設定画面。画像 #239 とリンク #311 で共有）
│   │   │   ├── ProfileRow.vue     # 並べ替え + 表示/非表示の 1 行（シェル #129 とエージェント #275 で共有）
│   │   │   ├── ProjectPlatformFields.vue # プラットフォーム/distro/シェルの選択欄（#373 以降は編集フォームだけ）
│   │   │   ├── GitPanel.vue  SearchPanel.vue  DockerPanel.vue  TasksPanel.vue
│   │   │   ├── DbPanel.vue        # DB ビューワの接続先の候補（コンテナ・保存した接続・.env、#632）
│   │   │   ├── GitErrorBlock.vue  # Git パネル上部のエラー表示（閉じる・コピー・エージェントへの依頼、#436）
│   │   │   ├── DiagnosticsPanel.vue # Problems（外部リンタの結果・🤖 で修正依頼を注入）
│   │   │   ├── IssuesPanel.vue    # GitHub issue の一覧（gh 経由、#278）
│   │   │   ├── CiPanel.vue        # CI の実行の一覧（GitHub Actions / CircleCI、#457）
│   │   │   ├── AgentSessionsPanel.vue # 今動いている Claude Code のセッションを状態ごとに並べ、押すと飛ぶ（#625）
│   │   │   ├── BrowserPanel.vue   # ブラウザのタブの新しいタブ・ブックマーク・閲覧履歴（#368）
│   │   │   ├── SiteRuleList.vue   # ドメインごとの JS と CSS のルールの一覧（設定画面、#368）
│   │   │   ├── UpdateControls.vue # 更新の確認と適用のボタン（設定画面のバージョン情報と About で共有、#420）
│   │   │   ├── OutlinePanel.vue   # シンボルアウトライン
│   │   │   └── outline/           # OutlineTreeView.vue / OutlineHistoryView.vue
│   │   ├── editor/
│   │   │   ├── BlameToggle.vue      # 行頭の blame の出し入れ（タブ単位、#510）
│   │   │   ├── FindBar.vue          # タブ右上に浮く検索バー（diff タブ #176 とプレビュー #360 で共有）
│   │   │   ├── HtmlPreview.vue      # HTML のプレビュー（#399。子 webview を Preview / Split の枠に重ねる）
│   │   │   ├── LargeFileViewer.vue  # 大きなファイルビューア（上限を超えたファイルを読み取り専用で全体まで、#630）
│   │   │   ├── MacroButtons.vue     # キーボードマクロの記録・再生ボタン（#180）
│   │   │   ├── MarkdownToolbar.vue  # Markdown 入力支援のボタン列（#241）
│   │   │   ├── MinimapToggle.vue    # ミニマップの表示切り替え（タブ単位、#282）
│   │   │   ├── PreviewFrame.vue     # 子 webview のプレビューの器（枠・スマートフォンの画面・案内。HTML と Vue で共有）
│   │   │   ├── VuePreview.vue       # Vue SFC のプレビュー（#397。vue-preview の出力を HTML のプレビューと同じ子 webview に置く）
│   │   │   ├── VuePreviewForm.vue   # Vue SFC のプレビューで、マウント時の値を仮に入れるフォーム（表示だけ）
│   │   │   ├── VuePreviewInstall.vue # vue-preview が無いシェルで Preview の欄に出す、入れ方の案内とボタン（表示だけ）
│   │   │   └── WrapToggle.vue       # 折り返しの切り替え（タブ単位、#241）
│   │   ├── settings/          # 設定画面の器（#314。節・小見出し・1 項目・一致の強調）
│   │   │   ├── SettingSection.vue  # 1 セクション（左ナビの飛び先）
│   │   │   ├── SettingGroup.vue    # セクションの中の小見出し
│   │   │   ├── SettingItem.vue     # 1 項目（名前と説明を i18n キーで受けて描く）
│   │   │   ├── SettingToggle.vue   # 並んだボタンから 1 つ選ぶ（ON/OFF・3 択）
│   │   │   ├── SettingTagList.vue  # 文字列を 1 つずつタグとして足し外しする欄（#531。issue パネルで隠すラベル）
│   │   │   ├── ForgeHostList.vue   # 自前ホストの対応付けの欄（ホスト・サービス・web の URL・表示名を 1 行ずつ、#541）
│   │   │   └── HighlightText.vue   # 絞り込みに一致した部分の強調
│   │   └── tabs/
│   │       ├── TerminalTab.vue    # xterm.js + PTY（autoStart 対応）
│   │       ├── EditorTab.vue      # CodeMirror 6 + Edit/Split/Preview（md/csv/json/svg/mermaid）
│   │       ├── PreviewTab.vue     # 画像ビューワ（ズーム/回転/反転/パン/fit、表示専用）
│   │       ├── PdfTab.vue         # PDF プレビュー（iframe）
│   │       ├── DiffTab.vue        # 左右分割 diff
│   │       ├── HistoryTab.vue     # ファイル別 git log（git log -L 行範囲対応）
│   │       ├── DockerLogsTab.vue  # コンテナログ（xterm 読み取り専用）
│   │       ├── DbTab.vue          # 簡易 DB ビューワ（つなげた接続先のテーブル → レコード / スキーマと入力した SQL の実行、表は CSV プレビューの部品、#632 / #646）
│   │       ├── RedisTab.vue       # Redis ビューワ（キーの一覧 → 型に合わせた値。DB のタブの接続先が Redis のときに TabPane が描く、#647）
│   │       ├── ManualTab.vue      # アプリ内マニュアル（docs/manual を F1 / ? ボタンで表示）
│   │       ├── IssueTab.vue       # GitHub issue 1 件の読み取り専用表示（gh 経由、#278）
│   │       ├── CommitTab.vue      # コミット 1 つのメッセージと全ファイルの差分（グラフ表示のクリック、#374）
│   │       ├── ChangesTab.vue     # コミットされていない変更をコミットタブと同じ配置で見る（#526）
│   │       ├── BrowserTab.vue     # 外部のページ（子 webview をタブの領域に重ねる、#368。試作）
│   │       ├── AgentStatusTab.vue # エージェント状態（/status 相当。アカウント・レート・トークン、#226）
│   │       ├── AgentSessionsTab.vue # 今動いている Claude Code のセッションの詳細の表（#625）
│   │       ├── SyncConflictsTab.vue # 設定の同期の衝突を項目ごとに選ぶ（#403）
│   │       └── SettingsTab.vue    # 設定画面（8 セクションの中身と左ナビ・絞り込みの入力欄、#314）
│   ├── stores/
│   │   ├── tabs.ts            # タブ状態管理 (Pinia)
│   │   ├── sidebar.ts  settings.ts  project.ts
│   │   ├── fileTree.ts  git.ts  search.ts  docker.ts  tasks.ts  worktree.ts
│   │   ├── db.ts              # DB ビューワの接続先の候補・自動接続・接続のダイアログ・保存した接続（#632）
│   │   ├── diagnostics.ts  issues.ts
│   │   ├── ci.ts              # CI の実行の一覧と、実行中だけのポーリング（#457）
│   │   ├── browser.ts         # ブラウザのタブの閲覧履歴（#368。マシンごと。ブックマークは settings.ts）
│   │   ├── sync.ts            # 設定の同期の調停役（#403。同期するのは main だけ、衝突は保留して選ばせる）
│   │   ├── agents.ts          # 使えるエージェントの検出（シェル単位、#275）
│   │   ├── pikePath.ts        # pike.exe が見つからないシェルの知らせ（#717）
│   │   ├── agentUsage.ts      # エージェントごとの使用量ストア（表 1 行につき 1 本、#263）
│   │   ├── liveSessions.ts    # 今動いている Claude Code のセッションのポーリングと、セッションへ飛ぶ段取り（#625）
│   │   ├── shellProbe.ts      # 「シェルごとに 1 回だけ聞いて覚える」の共通部（#275）
│   │   ├── usageStore.ts      # createUsageStore ファクトリ（ポーリング基盤）
│   │   ├── vuePreview.ts      # vue-preview の検出（シェル単位、#397）
│   │   └── statusMessage.ts   # StatusBar 汎用メッセージ（jumpTo 進捗等）
│   ├── composables/
│   │   ├── useAgentMenu.ts    # エージェントの起動メニューの構成と再開一覧（#375。ターミナルの起動ボタンとタブバーの ▾ で共有）
│   │   ├── useAgentNotice.ts  # エージェントの入力待ちを受けて通知する（#265）
│   │   ├── useAgentRun.ts  # ターミナルで動くエージェントの状態を受けてタブへ写す（#437）
│   │   ├── useProgramStatus.ts  # OSC 7501 の報告を受けてタブの印と知らせに使う（ターミナルごと、#711）
│   │   ├── usePikeRun.ts   # `pike run` の依頼を受けて呼び出し元の横で走らせ、結果を返す（#787）
│   │   ├── useKeyboardShortcuts.ts  useShortcutsModal.ts  useAboutModal.ts
│   │   ├── useAppActions.ts  # ショートカットと macOS メニューが共有する動作の実体（#254）
│   │   ├── useAppMenu.ts     # macOS のメニューバーからの操作を受ける（#254）
│   │   ├── useBusyExit.ts    # Pike ごと終了する前の確認（#178。close と ⌘Q が共有）
│   │   ├── useConfirmDialog.ts  usePtyRouter.ts  useFsWatcher.ts  useCliOpen.ts  useAnchoredPopup.ts
│   │   ├── useCopyOnSelect.ts # 選択した文字列をクリップボードへ（#342。#408 で常に / 毎回確認 / OFF の 3 値。値の定義は lib/copyOnSelect.ts）
│   │   ├── useCsvSelection.ts # CSV プレビューの列・行の選択とタブ区切りのコピー（Excel 風）
│   │   ├── useCsvTable.ts     # CSV の表のページ・並べ替え・選択・キー（エディタの CSV プレビューと DB ビューワが共有、#632）
│   │   ├── useTerminalUrlLinks.ts # 出力の URL のリンク化を設定で付け外しする（#343）
│   │   ├── useDiffWrap.ts  # 差分の行を折り返すか（履歴タブとコミットタブ、#453）
│   │   ├── useDragResize.ts  # 横幅を変えるドラッグの配線（サイドバーの幅・diff の分割線、#297）
│   │   ├── useTabDrag.ts     # タブを掴んでいるあいだの状態（2 本のタブバーで共有、#308）
│   │   ├── useProjectAccent.ts # プロジェクトカラーを面として塗るための色の組（#298）
│   │   ├── useActiveFile.ts  # いま見ているファイル（ツリーと Git パネルの強調、#274）
│   │   ├── useGitFileActions.ts # 変更の行のファイル操作（破棄・アンステージ。Git パネルと作業中の変更のタブ、#526）
│   │   ├── useFocusPolling.ts # アクティブなあいだだけポーリングする共通部（#277）
│   │   ├── usePanelAvailability.ts # サイドバーのパネルが使えるかの唯一の出典（#278）
│   │   ├── useSettingsSearch.ts # 設定画面の絞り込み（#314。登録・一致・強調の切り分け）
│   │   ├── usePowerStatus.ts # 電源とバッテリーの状態（#467。`navigator.getBattery` をイベントで受ける。状態はモジュールに 1 つ）
│   │   ├── useDockerLogRouter.ts  useAgentUsage.ts
│   │   ├── useBrowserRouter.ts # ブラウザのタブへの通知をラベルで振り分ける（#368。usePtyRouter と同じ形）
│   │   ├── useChildWebview.ts # 子 webview の位置合わせ・隠す・閉じる（#399。ブラウザのタブと HTML / Vue のプレビューで共有）
│   │   ├── usePreviewRefresh.ts # 子 webview のプレビューをディスクの変化で描き直す段取り（HTML #399 と Vue #397 で共有）
│   │   ├── useDragAndDrop.ts  useEditorInfo.ts  useImagePaste.ts
│   │   ├── useWslRecovery.ts  # WSL が固まったときの再起動の確認と、そのあとの画面の取り直し（#769）
│   │   ├── useOutlineSource.ts  useUpdater.ts  useTerminalInject.ts
│   │   ├── usePreviewFind.ts # プレビューの検索（#360。数え直しと移動の契機）
│   │   ├── useTerminalPeek.ts # 別プロジェクトのターミナルを外から覗く口（#319）
│   │   ├── useMoveProjectMenu.ts # 「別のウィンドウへ移動」の行き先のメニューの開閉（#469。状態はモジュールに 1 つ）
│   │   ├── useMarkdownImages.ts  # Markdown への画像挿入（選択/貼り付け/ドロップ、#241）
│   │   ├── useMarkdownLinkPaste.ts # 貼り付けた URL をタイトル付きリンクにする（#241）
│   ├── lib/
│   │   ├── fileIcons.ts  tabIcons.ts  fontDetection.ts  tauri.ts  window.ts  paths.ts  storage.ts  format.ts  notify.ts
│   │   ├── errorLog.ts        # フロントの例外をログファイルへ流す受け口と間引き（#415）
│   │   ├── largeFile.ts       # 大きなファイルビューアの行のキャッシュとスクロールの計算（#630）
│   │   ├── bell.ts            # ターミナルの BEL の音の間引き（ウィンドウの中のタブをまたいで 1 つ、#481）
│   │   ├── programStatus.ts   # OSC 7501（Program Status Protocol）の解析とレコードの管理（純粋な関数、#711）
│   │   ├── autoStartLine.ts   # 開いたシェルに打ち込む行の組み立て（終了コードの引き継ぎと Ctrl+C、純粋な関数、#787）
│   │   ├── pikeRun.ts         # `pike run` のコマンド行と、返す出力の組み立て（純粋な関数、#787）
│   │   ├── pikeDir.ts        # .pike/ の作成と .gitignore の設置（アップロードの置き場）
│   │   ├── jsonc.ts          # コメント付き JSON の最小パーサ（tsconfig と .vscode/settings.json）
│   │   ├── worktreeCreate.ts # worktree の作成先の解決と、持っていくファイルのパターンの読み取り（#478）
│   │   ├── portable.ts       # ポータブル版かどうかと base（Rust の答えの写し。mount の前に 1 回聞く、#451）
│   │   ├── projectStorage.ts # プロジェクト id を鍵に持つ localStorage の項目の表と、id の付け替えでの移し替え（#463）
│   │   ├── terminalHandoff.ts # ターミナルを別のウィンドウへ引き継ぐ受け渡し口（#469。画面の書き出し・渡した印・受け取った画面）
│   │   ├── reorder.ts        # ドラッグでの並べ替え（プロジェクト一覧とサイドバーのアイコン列、#364）
│   │   ├── scrollFollow.ts   # 分割表示のスクロール同期の向き（跳ね返りを写し返さない、#465）
│   │   ├── syncMerge.ts      # 設定の同期の 3-way マージ（#403。種別を知らない純粋な計算）
│   │   ├── syncFormat.ts     # 同期ファイルとマージの項目の行き来・同期の種類（#403）
│   │   ├── browserIcons.ts   # ブラウザのタブのサイトのアイコン（#400。オリジンごとに覚える）
│   │   ├── browserHandoff.ts # 別プロジェクトの同じ URL のタブへ子 webview を譲る（#402）
│   │   ├── browserVisits.ts   # 閲覧履歴に載せる時点（リダイレクトを落とす。Windows は移動の知らせ・macOS は 3 秒の近似、#412 / #416）
│   │   ├── overlay.ts        # 手前に浮いているものの数（#396。ブラウザのタブの子 webview を隠す判断）
│   │   ├── fileType.ts       # ファイル名 → 種別のキー（#347。ハイライト/アウトライン/ジャンプ/アイコンが共有）
│   │   ├── codeHighlight.ts  # プレビューのコードブロックの色付け（#359。4 つのプレビューで共有）
│   │   ├── csvPreview.ts     # CSV プレビューの表（読み込み・並べ替え・ページ送りの HTML）
│   │   ├── dbViewer.ts       # DB ビューワの純粋な部分（イメージ名で種類を当てる・結果を表と CSV / TSV にする・接続先の候補と保存する形、#632）
│   │   ├── copyOnSelect.ts   # ターミナルの「選択時にコピー」の 3 値と、古い版の真偽値との読み替え（#408）
│   │   ├── domFind.ts        # 描画済み DOM の文字検索と CSS Custom Highlight の登録（#360）
│   │   ├── host.ts           # ホスト OS の判定とホスト依存の既定値（出し分けの唯一の出典）
│   │   ├── idleRelease.ts    # 保持しているプロジェクトの一括解除で、外してよいものの判定（#741）
│   │   ├── keys.ts           # ショートカットの修飾キー判定（mac は Cmd / 他は Ctrl、#254）
│   │   ├── agents.ts        # Pike が知っているエージェントの表（#275。id・起動コマンドの正本）
│   │   ├── shortcuts.ts     # ショートカットの割り当て表（#254。キーの正本）
│   │   ├── usageFormat.ts    # レート枠の表示整形と `Meter` 型（StatusBar と状態タブで共有、#226）
│   │   ├── loginExpiry.ts    # Claude Code のサインインの期限の幅・残り日数・警告の判定（#604。i18n を読まない）
│   │   ├── liveSessions.ts   # 動いているセッションの状態ごとの並べ方と、cwd からプロジェクトを引く規則（#625）
│   │   ├── liveSessionIcons.ts # 動いているセッションの状態のアイコン（#625。パネルと詳細のタブで共有）
│   │   ├── agentIcons.ts      # エージェント → アイコン（#633。`shellIcons.ts` と同じ形）
│   │   ├── brandIcons.ts      # 各社のロゴ（Simple Icons の CC0 のものから path を写した）と Windows の四角（#633）
│   │   ├── listCache.ts      # 外部の CLI で取る一覧を鍵ごとに残す入れ物（issue と CI のストアで共有、#795）
│   │   ├── issueTree.ts      # issue の親子を `parent` だけで組んで平らに落とす（#278）
│   │   ├── issueLabels.ts    # issue パネルで隠すラベルの検証と判定（#531。設定画面の欄は SettingTagList.vue）
│   │   ├── issueRefs.ts      # 本文の `#123` を別 issue タブへのリンクにする（marked 拡張、#278。エディタのプレビューも使う、#482）
│   │   ├── issuePrompt.ts    # エージェントに渡す issue の指示文（#336。注入とコピーで共有）
│   │   ├── issueActions.ts   # issue パネルから PR のマージとクローズ・issue のクローズ（確認 → gh → 取り直し、#450）
│   │   ├── ciPrompt.ts       # エージェントに渡す CI の失敗の調査の指示文（#457。注入とコピーで共有）
│   │   ├── ciActions.ts      # CI パネルから run の再実行と中止（確認 → CLI → 取り直し、#457）
│   │   ├── ciConfigs.ts      # 監視の変更から、CI の設定の有無を聞き直すかを決める述語
│   │   ├── commitPatch.ts    # コミット全体の差分をファイルごとの統合形式の行に落とす（#374）
│   │   ├── changeTree.ts     # Git パネルの変更ファイルの一覧をディレクトリのツリーに組んで平らに落とす（#747）
│   │   ├── gitErrors.ts      # git のエラー文からよくある原因を見分ける（#436。案内の文言は i18n）
│   │   ├── fileLink.ts       # エディタの行を GitHub などで開く / リンクをコピーする段取り（未 push の確認込み、#540。URL は forge.ts）
│   │   ├── forge.ts          # ホスティングサービスの表（URL の形・アイコン・issue パネルを持つか）と parseForge（#541）。origin の分解は gitRemote.ts
│   │   ├── gitGraph.ts  gitRemote.ts  gitignore.ts  diffParser.ts  diffExpand.ts  diffSearch.ts  languages.ts  mermaid.ts  popupPosition.ts
│   │   ├── csvMode.ts         # CSV / TSV の列ごとの色分け（Rainbow CSV と同じ見せ方、#461）
│   │   ├── templateModes.ts   # テンプレートエンジンのハイライト（HTML に区切りの内側だけ別モードを差し込む、#409）
│   │   ├── proofModes.ts      # Lean 4 / Rattle / AnTT のハイライト（#771 / #772）
│   │   ├── frontmatter.ts  frontmatterParse.ts  # Markdown フロントマターの範囲検出 / 値のパース（#229）
│   │   ├── markdownFootnotes.ts  # プレビューの脚注（marked 拡張、#241）
│   │   ├── markdownGfm.ts     # プレビューの marked を組む（要る block 拡張ごとにインスタンス。3 つのプレビューで共有、#482）
│   │   ├── markdownAlerts.ts  markdownMath.ts  markdownEmoji.ts  markdownColors.ts  # GitHub の alert・数式（KaTeX は遅延読み込み）・絵文字・色見本（#482）
│   │   ├── rstPreview.ts      # reStructuredText のプレビュー（自前の変換、#284）
│   │   ├── previewRender.ts   # 本文から描くプレビューの部品（エディタと diff のプレビュー比較が共有、#524）
│   │   ├── diffSource.ts      # diff タブの左右がどの版か（省略行の展開とプレビュー比較が共有、#524）
│   │   ├── vuePreview.ts      # Vue SFC のプレビューの純粋な部分（描き直す契機・案内のページ、#397）
│   │   ├── displayWidth.ts    # 等幅フォントでの表示幅（diff の横幅と rst の表が共有、#284）
│   │   ├── text.ts            # HTML 組み立ての共有部（Html 型・エスケープ・CSV 分割、#284）と文字列の一致位置（`findRanges`）
│   │   ├── sanitizeHtml.ts    # DOMPurify に渡す URI スキームの許可（4 つのプレビューで共有、#311）
│   │   ├── externalImages.ts  # プレビューの外部画像のホスト判定と取得キャッシュ（#239）
│   │   ├── terminalLinks.ts  shellIcons.ts  projectColors.ts  projectIcons.ts  projectPaths.ts
│   │   ├── statusClock.ts     # ステータスバーの日付と時刻の表記（選択肢・整形・検証。言語を見るのは曜日だけ）
│   │   ├── statusPower.ts     # ステータスバーの電源の見せ方（種別・残量の帯・色の境目。値を取るのは部品の側、#467）
│   │   ├── themeModes.ts      # テーマのモードのアイコンと文言（設定画面とステータスバーで共有、#407）
│   │   ├── openFile.ts        # 拡張子でタブ種別を振り分ける唯一の入口（editor/preview/pdf）
│   │   ├── openUrl.ts         # 外部ブラウザで URL を開く唯一の入口（確認とホストの許可、#311）
│   │   ├── tabTitle.ts        # タブの表示名（シングルトンタブは kind から i18n を引く）
│   │   ├── manual.ts  slug.ts # アプリ内マニュアルの読み込みと見出しスラッグ
│   │   ├── dropPaths.ts       # WebView2 経由でドロップされたファイルの実パス取得
│   │   ├── imeFocusPark.ts    # ウィンドウが非アクティブのあいだ、DOM のフォーカスを置いておく入力欄（IME が切れたままになるのを防ぐ）
│   │   ├── editorGitGutter.ts  editorMinimap.ts  editorThemes.ts  editorSearch.ts
│   │   ├── editorBlame.ts    # blame の行末とガターの表示、保存後の編集で行を追いかける（#510）
│   │   ├── editorFormat.ts   # クイック整形（#366。JSON / js-beautify / 行の整形）
│   │   ├── editorLoadMore.ts # 部分読み込みの「続きを読む」を本文の末尾に出す（#362）
│   │   ├── searchResults.ts  # 検索結果をファイルごとにまとめる・書き出しの書式とその読み戻し（#440）
│   │   ├── editorPathJump.ts # 本文の `パス:行` を Ctrl+Click / F12 で開く（#376。検索結果の書き出しのタグジャンプ）
│   │   ├── editorMacro.ts    # キーボードマクロの記録と再生（#180。サクラエディタ風）
│   │   ├── editorJumpTo.ts  editorConflict.ts  editorDiagnostics.ts  editorMarkdown.ts
│   │   ├── editorPresetKeys.ts # ショートカットのプリセットで変わる CodeMirror のキー（#261）
│   │   ├── jumpTo/            # 定義ジャンプ（findInFile/parseImports/resolveImport/vueComponent/xslateInclude）
│   │   └── outline/           # アウトライン抽出（index.ts + extractors/ 19 言語）
│   └── assets/
│       ├── theme.css          # CSS Variables テーマ定義（ダーク/ライト）
│       ├── preview.css        # 本文から描くプレビューの見た目（lib/previewRender.ts が読み込む、#524）
│       ├── csvTable.css       # CSV の表の見た目（composables/useCsvTable.ts が読み込む。CSV プレビューと DB ビューワ、#632）
│       └── credits.json       # 依存のライセンス一覧（生成物。scripts/gen-credits.mjs、#420）
└── .claude/
    ├── structure.md       # このファイル
    ├── rules/             # 領域別の実装ルール（paths: で必要なときだけ読み込む。索引は CLAUDE.md）
    └── skills/
        └── release/SKILL.md  # リリース手順
```
