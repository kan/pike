# E2E スクリーンショット自動化（issue #142・Phase 0）

WebdriverIO と Tauri 向け WebDriver 連携で、Pike の画面を自動操作して撮影する仕組み。
現状は **Phase 0（実現性スパイク）** まで。起動・WebView 操作・撮影・invoke モックが
動くことを確認済み。

## 構成

- **`@wdio/tauri-service`**：WebdriverIO サービス。`driverProvider: 'embedded'` で
  アプリ内 WebDriver サーバに接続する。Windows では外部 `tauri-driver` プロセス不要。
- **`tauri-plugin-wdio-webdriver`**（Rust）：WebView2 内に W3C WebDriver サーバを立てる。
  `e2e` feature でのみ組み込む。
- **`@wdio/tauri-plugin`**（フロント guest）：`window.__TAURI__.core.invoke` をラップして
  invoke モックを可能にする。撮影ビルドでのみ `main.ts` が読み込む。
- **`wdio.conf.ts` / `specs/`**：撮影シナリオ。
- **`stubs/cheerio/`**：`webdriverio` が連れてくる `cheerio` を差し替える、中身の無いパッケージ。
  理由と戻し方は `stubs/cheerio/index.js`。

## 本番ビルドを汚さない仕組み

撮影用コードは通常ビルド・リリースビルドに一切含めない。

- **Rust**：`e2e` Cargo feature（既定 OFF）でプラグインと `tauri/dynamic-acl` を切り替える。
  `#[cfg(feature = "e2e")]` でプラグイン登録と `add_capability` を囲む。
  `cfg(debug_assertions)` の target 依存はプロファイルを追従せず release に混入するため使わない。
- **capability**：`wdio-webdriver:default` は静的な `capabilities/` に置かず、
  `capabilities-runtime/wdio.json` を実行時に `add_capability` で登録する
  （静的に置くとプラグイン非搭載の本番ビルドが未知 permission で壊れる）。
- **フロント**：vite define `__PIKE_E2E__`（`PIKE_E2E=1` のときだけ true）で guest 読み込みを
  分岐する。通常ビルドでは定数 false になり Rollup が分岐ごと除去する。
- **identifier**：`tauri.e2e.conf.json` で `com.pike.e2e` に上書きする。既存 Pike との
  single-instance 衝突を避け、撮影対象ウィンドウを確実に制御する。

## 実行

Node.js は 22.23.4 以上の 22 系、24.22.1 以上の 24 系、26.12.1 以上の 26 系のどれかが要る
（WebdriverIO 10 と `@wdio/tauri-service` 2 の要件。23 系と 25 系は対象外）。

```bash
# 1. 撮影用バイナリをビルド（e2e feature + PIKE_E2E=1 + com.pike.e2e identifier）
just e2e-build

# 2. 撮影シナリオを実行
just e2e
```

出力は `artifacts/screenshots/` に保存する（git 管理外）。

## 撮影環境の前提

マニュアルの画像は次の環境で撮ってある（#466 で実測）。**どれも撮影機の側で決まる**ので、
`support/prepare.ts` の `assertCaptureEnvironment` が `prepare()` のたびに確かめ、食い違って
いたら撮る前に落とす（ウィンドウは大きさを変えると倍率の違うモニタへ移りうるので、最初の
1 回だけにしない）。値の正本は同ファイルの `CAPTURE_ENV`。

**リリース前の撮影は CI の Windows ランナーで行う**（#506。`.github/workflows/screenshots.yml`、
手順は `release` スキルの手順 4）。ランナーは英語版の Windows で拡大率 100% なので、次で前提に揃える。

| 項目 | CI での揃え方 |
|---|---|
| 表示倍率 | 撮影用の設定（`src-tauri/tauri.e2e.conf.json`）で WebView2 に `--force-device-scale-factor=1.5` を渡す。OS の拡大率は 100% のままなので、`prepare()` の `fitInnerSize` がウィンドウの外形を合わせ直す |
| UI のフォント | 撮影用ビルドは `system-ui` の代わりに Yu Gothic UI を名指しする（`src/lib/fontDetection.ts` の `SYSTEM_UI_FONT`）。フォームの部品は撮影用の CSS で揃える。本体はランナーに最初から入っている |
| 等幅のフォント | ワークフローが PlemolJP Console NF を入れる |
| タイムゾーン | 日本時間にする（相対日時の「昨日」が日付の境目で変わる） |

- **総称の `monospace` で描く箇所だけは、手元と字形が違う**（許容している。`.claude/rules/build.md`）
- 撮影のたびに、撮影機と先の撮影から持ち込まれる状態を消す（`src/main.ts` の `resetState`：
  設定・「管理者」の表示・Git の状態・エージェントの使用量）
- 手元で撮るのは、spec を書いている途中と CI が使えないときだけ。下の表の前提（日本語の Windows・
  拡大率 150%）を満たすマシンで撮る

| 項目 | 前提 | 食い違うとどうなるか |
|---|---|---|
| 表示倍率（`devicePixelRatio`） | 1.5（Windows の拡大率 150%） | 画像の大きさが変わる。倍率の違うモニタにウィンドウが出たときも同じ |
| UI のフォント（`system-ui`） | Yu Gothic UI（日本語の Windows） | 字形と字幅が変わる。漢字が中国語のフォントで描かれると、実際の画面と違う絵になる |
| エディタとターミナルのフォント | PlemolJP Console NF（設定の既定の先頭） | Pike は同梱しないので、入っていなければ次の候補（Cascadia Code と別の日本語フォント）で描かれる |
| UI の拡大率（`--ui-zoom`） | 1（UI の文字サイズが既定の 13px） | 文字の大きさごと変わる。撮影用のプロファイルに設定が残っていると起きる |

- **フォントは幅の比較で確かめる**（「どのフォントで描かれたか」を読む API が無い）。半角と
  全角を混ぜた同じ文を、Pike の指定と、フォントを 1 つだけ名指しした指定で測り、幅が一致するかを
  見る。**入っているかは、後ろに並べる総称フォント（`monospace` / `serif`）を変えても幅が
  変わらないことで見分ける**（入っていなければ総称フォントに落ちるので変わる）
- **プレビューのコードブロックの日本語は確かめていない**（指定は `'Cascadia Code', 'Fira Code',
  monospace`）。全角幅のフォントはどれも同じ幅になるので、この方法では見分けられない。
  #466 の時点では BIZ UDGothic だった（同じマシンの Edge で `CSS.getPlatformFontsForNode` を読んだ値）
- **利用者の画面と同じとは限らない。** PlemolJP Console NF を入れていない人のエディタと
  ターミナルは、画像と違うフォントで出る
- 別の環境で spec の動作だけ確かめたいときは `PIKE_E2E_ANY_ENV=1` を付ける（警告だけ出して
  進む）。**その画像は同期しないこと**

## 撮影済み画面（Phase 1）

`e2e/specs/screenshots.ts` が ja/en × light/dark の 4 バリアントで撮る。
命名規則は `{画面}-{lang}-{theme}.png`。

- `project-switcher`：プロジェクト切替モーダル
- `settings`：設定画面（外観セクション）
- `settings-shells`：設定のシェル一覧
- `shell-dropdown`：ターミナル追加の ▾ プルダウン（globalMode 文脈で撮影）

固定・切替の要点:

- **出力寸法はサイズクラスごとに固定**：`prepare()` が `setWindowSize()` で外形を固定するため、
  `saveScreenshot()` が撮る WebView 内は同一クラス内で同寸になる（`magick identify` で検証済み）。
  内寸は CSS ピクセル、画像はそれに表示倍率（1.5。上の「撮影環境の前提」）を掛けた大きさ。
  - **クローズアップ（既定）**：外形 1280×832 → 内寸 **1266×796**（画像は 1899×1194 px）。
    パネル・ダイアログなど被写体が画面の一部の撮影。小さめのウィンドウで被写体を相対的に大きく写す
  - **全体レイアウト（`layout.ts` の `FULL`）**：外形 1600×1000 → 内寸 **1586×964**（画像は 2379×1446 px）。
    screen-layout / global-* など、実使用時の画面比率を見せる撮影。`panels.ts` の
    `COMMIT_SIZE`（commit-tab）も同寸で、被写体が 3 分割のタブなのでこちら側に入れてある
  - **外枠付きヒーロー（`layout.ts` の `HERO` = `FULL` の 2 倍）**：外形 3200×2000 →
    内寸 **3186×1964**（画像は 4779×2946 px）。overview / hero-editor / hero-git。掲載時は
    幅に合わせて縮小されるので高精細な素材になり、split プレビューのような縦に長い被写体も見切れない
    - 画面（手元の 3413×1440、CI の 1024×768）より大きいが、WebView2 の撮影は画面外に
      はみ出した分も含めて撮れる。以前 DPR を 2 に上げようとしたとき
      （`--force-device-scale-factor=2`）は効かなかったが、どの経路で渡したかは残っていない。
      今は撮影用の設定（`tauri.e2e.conf.json`）で 1.5 を渡していて、CI で効くことを確かめてある（#506）
    - 論理サイズが 2 倍＝表示内容が増えるので、フィクスチャが短いと下半分が空く。
      `HERO` の spec のダミーデータはこの寸法で埋まる量にしてある（README は 60 行超、
      コミット履歴は 8 件）。寸法を変えたら埋まり方も見直す
- 言語・テーマ・ウィンドウサイズは `support/prepare.ts` の `prepare()` で固定。
- 言語・テーマの切替は e2e ビルド限定の `window.__pikeE2E`（`setLanguage` /
  `setDarkMode`）でリロードなしに行う。
- 画面遷移は data-testid（`project-switcher` / `settings-screen` /
  `settings-shells` / `tab-add` / `shell-menu`）と、`__pikeE2E` の
  `openSwitcher` / `closeSwitcher` / `openSettings` / `enterGlobalMode` で行う。
- **プロジェクトの登録は撮らない**（#373）。聞くのが OS のフォルダ選択ダイアログだけに
  なったので、Pike 側に撮る画面が無い。以前の `new-project` の spec と画像は落とした。
- タブを開くメニューは「+」（`tab-add`）から出す（#396。▾ は設定で「直接開く」に
  したときだけ出るので、撮影では使わない）。中のシェルの行は globalMode（または
  Windows プロジェクト）のときだけ出るため、`enterGlobalMode`（WSL 検出でシェル
  プロファイルを揃えてから globalMode に入る）で撮る。

## invoke 駆動パネルの撮影（invoke モック）

Git / Docker / ファイルツリー等は Rust への invoke でデータを得る。決定的な
ダミーデータを与えて撮るには invoke モックを使う。

- **モックの適用先**: **`src/lib/tauri.ts`（唯一の invoke チョークポイント）** が e2e
  ビルドで `window.__wdio_mocks__` を参照し、モックがあればそれを返す（`__PIKE_E2E__`
  分岐なので本番はツリーシェイクで除去）。`@wdio/tauri-service` 1.x のモックがアプリ自身の
  invoke に効かなかったために足した分岐で、2.0 からはサービスの側でも効く（#494）。
  `__wdio_mocks__` はサービスの内部の名前なので、上げたら `just e2e` で確かめる。
- **手順**: `mockInvoke(command, value)` でコマンド別に値を設定 → `setFakeProject()`
  で擬似プロジェクトを差して `activeRoot` を確定 → `openPanel('git')` 等でパネルを
  開く。パネルは開いた時に invoke でフェッチするので、モックは開く前に設定する。
- 実装例は `e2e/specs/panels.ts`。同ファイルで撮影する invoke モックパネル:
  - `git-panel`：`git_status` / `git_log` / `git_branch_list` / `git_remote_url` / `git_worktree_list`
  - `docker-panel`：`docker_ping` / `docker_compose_discover` / `docker_list_containers`
    （`composeProject` は root 名由来の `demoapp` に揃える）
  - `files-panel`：`fs_list_dir`（path 引数によらず同値を返すためルート直下のみ展開）
  - `tasks-panel`：`task_discover`（npm / cargo / just グループ）
  - `search-panel`：`search_detect_backend` / `search_execute`。検索はユーザー入力駆動
    なので `data-testid="search-input"` に打鍵し Enter で実行する
  - `project-panel`：`project_list` / `project_groups_list` / `fs_dirs_exist` /
    `git_remote_urls` / `detect_wsl_distros`。`setFakeProject()` と同じ id を一覧の
    先頭に置くと、その行が「開いているプロジェクト」の塗りで写る（#203）
- パネルは `activePanel` の watch でロードされる（tasks / docker / files）か、開いた時に
  フェッチするので、モックは `openPanel` の前に設定する。データ描画の完了は代表要素
  （`.container-item` / `.tree-item` / `.task-item` / `.result-item`）の表示待ちで確認する。
- 擬似 root では実ファイル監視の起動が失敗し FileTreePanel に警告バナーが出るため、
  `prepare()` が `fs_watch_start` をモックして初回起動から成功扱いにしている。

## エディタ / プレビュー / アウトラインの撮影

エディタ系は invoke モックすら不要。`addEditorTab({ initialContent })` を渡すと
EditorTab は `fs_read_file` を読まずその内容で描画するため、決定的な内容を直接与えられる。

- `__pikeE2E.openEditor({ path, content, viewMode })`（`support/prepare.ts` の
  `openEditor()` から呼ぶ）で、既存エディタタブを閉じてから 1 枚開く。`viewMode`
  （`edit` / `split` / `preview`）は markdown 等プレビュー可能な拡張子でのみ効く。
- **アウトライン**は EditorTab が登録する CodeMirror View（`useOutlineSource`）から
  抽出するため、`edit` モード（View が生きている）で開いてから `openPanel('outline')`
  する。プレビュー専用モードでは View が無く抽出できない。
- 描画完了は `.cm-editor`（エディタ）/ `.preview-pane`（プレビュー）/
  `[data-testid="outline-panel"] .tree-item`（アウトライン）の表示待ちで確認する。
- 実装例は `e2e/specs/editor.ts`（`markdown-preview` / `outline-panel` / `editor-conflict`）。
- **プレビュー派生**：`viewMode:'preview'` で拡張子ごとの描画に分岐する。CSV/TSV は表、
  JSON/JSONL は色分け、SVG はサニタイズ描画、Mermaid はライブラリ遅延 import + 非同期
  render。待機は `.csv-preview table` / `.json-preview` / `.svg-preview svg` /
  `.mermaid-preview svg`（mermaid は render 完了まで長めに待つ）。実装例は
  `e2e/specs/preview.ts`（`csv-preview` / `json-preview` / `mermaid-preview` / `svg-preview`）。
- **子 webview（Vue / HTML のプレビュー、ブラウザのタブ）はスクリーンショットに写らない**（#418）。
  撮影は WebDriver が Pike 本体の webview の DOM を撮るもので、`Window::add_child` の子 webview は
  別のネイティブの webview なので入らない。子 webview を作る・置くコマンド（`preview_open` /
  `preview_set_files` / `browser_place` / `browser_history` / `browser_close`）をモックで空振りさせ、
  枠（`.preview-frame-host`）に見立ての HTML を iframe で置いて撮る。実装例は
  `e2e/specs/vue-preview.ts`（`vue-preview` / `vue-preview-form` / `vue-preview-install`）
  - vue-preview の有無の答えは 60 秒覚えるので、`vue_preview_available` のモックを差し替えたら
    `__pikeE2E.redetectVuePreview()` で聞き直す。**エディタを開く前に聞く**（開いた時点で答えが
    無いと、Split の右がプレビューにならない）
  - **撮る前にサイドバーのパネルを閉じる**（`__pikeE2E.closePanel()`）。開いているパネルは永続化
    されるので、先に走った spec が開いた Git パネルが残る。Git パネルが開いていると子 webview を
    作らない（#396）ので、全体を撮ったときだけ帯が出ずに時間切れになる

## 画像 / 差分 / ファイル履歴

`e2e/specs/media.ts`。ファイル系タブは store の add メソッドに直接データを渡せるため、
画像と差分は invoke モックすら不要。

- **画像ビューワ（PreviewTab）**：`addPreviewTab({ path, dataUrl })` に data URL を直接渡す
  （`fs_read_file_base64` 不要）。`openImage()` から呼ぶ。待機は `.preview-tab img`。
- **差分タブ（DiffTab）**：`addDiffTab({ filePath, diff })` に unified diff 文字列を直接渡す
  （invoke 不要。`parseDiff` が解釈）。`openDiff()` から呼ぶ。待機は `.diff-row`。
- **ファイル履歴（HistoryTab）**：`onMounted` で `git_log_file` を叩くのでモックする。
  `openHistory({ filePath })` から呼ぶ。待機は `.commit-row`。
- **PDF（PdfTab）**：`onMounted` で `fs_read_file_base64` を叩き `data:application/pdf` を
  iframe に流す。`openPdf({ path })` から呼び、`fs_read_file_base64` を最小 PDF の base64
  （`support/pdfFixture.ts`）でモックする。待機は `.pdf-frame` + 撮った画像の判定
  （`waitForPdfViewer`。ツールバーが描かれ、続けて撮った 2 枚が同じになるまで）。
  **WebView2 内蔵 PDF ビューワの描画は `saveScreenshot` に写る**（ネイティブ面で空白になる懸念は
  杞憂だった）。
- これらの media ヘルパーは開く前に `closeContentTabs()`（editor/preview/diff/history/pdf）で
  既存のファイル系タブを閉じ、タブバーを 1 枚に保つ。

## worktree セレクタ / QuickOpen

`e2e/specs/navigation.ts`。いずれも簡単な invoke モック + `__pikeE2E` ヘルパーで撮る。

- **worktree セレクタ**：`git_worktree_list` を 2 件以上でモック → `loadWorktrees()`
  （`worktreeStore.loadWorktrees`）で一覧を入れると `showSelector=true` になり StatusBar に
  セレクタ（`data-testid="worktree-selector"`）が出る。クリックで `.branch-dropdown` を開く。
- **QuickOpen**：`list_project_files` をモック → `openQuickOpen()`（`showQuickOpen=true`）。
  `data-testid="quickopen"` のモーダルに `.quickopen-item` が並ぶ。
- **overlay の後始末**：`prepare()` は毎回 `closeOverlays()`（ProjectSwitcher / QuickOpen を
  閉じ、window mousedown で worktree ドロップダウン等の popover を畳む）を呼び、前の it の
  開いた overlay が次の撮影へ写り込むのを防ぐ。

## Phase 2: 実プロセス依存画面（ターミナル）

ターミナルは実 PTY を起動し `pty_output` の emit イベントで xterm に描画するため、
invoke モックだけでは再現できない。実プロセスなしに決定的に撮るため次の方式を使う。

- `pty_spawn` をモックして実シェルを起動させない（`mockPtySpawnUniqueIds()`。
  呼ぶたびユニークな id を返す。id 固定だと閉じたタブの unregister が新タブの
  ハンドラを消すため）。`pty_resize` / `pty_write` / `pty_kill` も no-op モック。
- `ptyRouter.feed(ptyId, data)` で `pty_output` と同じ経路に合成出力（ANSI 付き）を
  流す。`__pikeE2E.openTerminal()`（既存ターミナルを閉じて 1 枚開く）と
  `feedActiveTerminal(data)`（アクティブタブの ptyId へ feed）で操作する。
- 実装例は `e2e/specs/terminal.ts`（npm run dev 相当の擬似セッションを描画）。

## シナリオの追加

`e2e/specs/*.ts` に mocha の `describe` / `it` で書く。要素は `data-testid` で特定し、
`browser.saveScreenshot()` で撮影する。invoke 駆動パネルは `browser.tauri.mock()` で
決定的データを与える。

```ts
describe('settings', () => {
  it('captures the settings screen', async () => {
    await $('[data-testid="open-settings"]').click()
    await $('[data-testid="settings-screen"]').waitForDisplayed()
    await browser.saveScreenshot('./artifacts/screenshots/settings.png')
  })
})
```

## ウィンドウ枠の合成（外枠合成）

`saveScreenshot()` は WebView 内しか撮れず、ネイティブのタイトルバー・角丸・影は写らない。
Store やサイトのヒーロー画像はウィンドウ枠込みを求められるため、撮影済み PNG に後処理で
Windows 11 風の枠を合成する。

- `scripts/frame-screenshot.sh <input.png> [output.png]`（単体）/ `--all`
  （`artifacts/screenshots/*.png` を一括 → `artifacts/framed/`）。
- タイトルバー（アイコン + "Pike" + 最小化/最大化/閉じるのキャプションボタン）を上に足し、
  四隅を角丸にマスクし、ヘアラインとドロップシャドウを重ねる。テーマはファイル名の
  `-dark` / `-light` サフィックスから判定（`THEME=` で明示指定も可）。
- **枠の寸法は素材の幅から倍率を決める**（`s = round(w / 1600)`）。タイトルバー高・角丸半径・
  キャプションボタン幅・アイコン・文字サイズ・影・余白のすべてに掛かるので、`HERO`（2 倍）の
  素材でも枠の見た目の比率が変わらない。掛けないとタイトルバーと影が髪の毛のように細くなる。
- 既定は透過背景（任意の下地に載せられる）。`BG='#c8ccd2'` で単色背景に flatten。
- 依存は ImageMagick 7（`magick`）と Windows の Segoe UI フォント。`artifacts/` は
  `.gitignore` 済みだが、**ヒーロー画像はコミット対象**（`docs/manual/img/` 配下）。

配置は `scripts/sync-hero-images.sh` が行う（合成 → 配置）。通常は内枠とまとめた
`just e2e-sync` から呼ばれる。

- `scripts/sync-hero-images.sh --check`：ドライラン（更新予定 / ソース欠落を表示）。
- 引数なしで実行すると合成して `docs/manual/img/` へ配置。`LANG_=` で言語を変更可。
- 対応表はスクリプト内の `MAP`（配置先の幹 ← E2E ベース名）。撮影を増やしたらここに足す。
- **配置先は `docs/manual/img/` に揃える**（`docs/` 直下に png を置くと `check-docs` が落ちる）。
  README 用とマニュアル用で置き場が分かれていたころ、未参照チェックが片方しか見ていなかった（#279）。

現在のヒーローは 3 枚:

- `docs/manual/img/screenshot-editor.png`（README とマニュアル「コード編集」← `hero-editor`）
- `docs/manual/img/screenshot-git.png`（README とマニュアル「ステータスバー表示」← `hero-git`）
- `docs/manual/img/overview.png`（マニュアル TOP ← `overview`）

いずれも dark（`{名}.png`）と light（`{名}-light.png`）を対で持つ。

> 以前この 3 枚は本 README に書いた手打ちコマンドで合成していた。再撮影のたびに
> 実行を忘れ、内容が数リリース分古いまま残ったため、スクリプトに寄せた。

## マニュアル画像への同期

E2E は `{画面}-{lang}-{theme}.png` で撮る（`artifacts/` は gitignore）。マニュアルは
`docs/manual/img/{別名}.png` を参照し、両者は名前が違う。`scripts/sync-manual-images.sh` が
対応表（マニュアル名 ← E2E ベース名）に沿って ja の dark/light をコピーする。

- 各画面を `{別名}.png`（dark・`<img>` フォールバック）と `{別名}-light.png`（light 上書き）の
  2 枚で出力する（light/dark 切替のため。後述）。
- `scripts/sync-manual-images.sh --check`：ドライラン（更新予定 / ソース欠落を表示）。
- 引数なしで実行すると `docs/manual/img` へ実コピー。`LANG_=` / `OUTDIR=` で変更可。
- 外枠付きヒーロー（`overview` / README の `screenshot-*`）は加工も出力先も違うため、この
  MAP ではなく `scripts/sync-hero-images.sh` が扱う。両方を続けて実行する
  `just e2e-sync` を使えば取り残しは起きない。

## light/dark 切替（`<picture>`）とテーマ

README とマニュアルは、閲覧テーマに追従して画像を切り替える。

- **Markdown 側**：画像は `<picture>` で持つ。dark を `<img>` フォールバック、light を
  `prefers-color-scheme: light` の `<source srcset>` で上書きする。

  ```html
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="img/docker-light.png">
    <img alt="Docker パネル" src="img/docker.png">
  </picture>
  ```

- **撮影側**：`prepare({ theme })` の light 撮影では、エディタ（`Default Light`）とターミナル
  （`Solarized Light`）のテーマも light に揃え、画面全体を light 系で統一する（`__pikeE2E`
  の `setDarkMode` が editor/terminal のテーマも app モードに合わせる。撮影限定で、Pike 本体の
  既定挙動は未変更）。
- **GitHub 表示**：`<picture>` + `prefers-color-scheme` は GitHub 公式サポートで、閲覧者の
  GitHub テーマに追従する。
- **Pike 内プレビュー**：`ManualTab` は WebView の `prefers-color-scheme` に依らず、右上トグルの
  `manualDark` で `<picture>` を dark/light の `<img>` に畳んで選び、コンテナの `data-theme` で
  chrome も切り替える（マニュアル表示のみに効く）。加えて `settings` の `applyDarkMode` が
  `setWebviewTheme` で WebView の `prefers-color-scheme` とタイトルバーを app テーマへ同期する。

## 撮影〜合成〜差し替えの手順

画面変更後にマニュアル画像を更新する一連の流れ。**通常は CI に任せる**: `gh workflow run screenshots.yml`
で起動すると、下の 1〜3 をランナーで行い、差分があれば PR を作る（「撮影環境の前提」の CI の節）。
手元で回すときは次のとおり。

```bash
# 1. 撮影バイナリをビルド（フロント変更時のみ必要。spec だけの変更なら不要）
just e2e-build

# 2. 全シナリオを撮影（ja/en × light/dark を artifacts/screenshots へ）
just e2e
#    セッション teardown が稀に ECONNREFUSED で落ちるが撮影は完了している。
#    その spec だけ npx wdio run e2e/wdio.conf.ts --spec e2e/specs/<name>.ts で撮り直す。

# 3. 撮影結果を docs へ同期（内枠 + 外枠ヒーロー、dark + light）
just e2e-sync-check   # まず差分確認
just e2e-sync         # docs/manual/img へ反映（内枠とヒーローの両方）
```

`e2e-sync` は内枠の `sync-manual-images.sh` と外枠の `sync-hero-images.sh` を続けて実行する。
個別に動かすこともできるが、通常はこのコマンドを使う（片方だけ実行して取り残す事故を防ぐ）。

新しい画面をマニュアルに載せるときは、(a) E2E に撮影シナリオを追加、(b) `sync-manual-images.sh`
の MAP に「マニュアル名 ← E2E ベース名」を追加、(c) 対象ページの Markdown を `<picture>` で
記述（dark/light 両参照）する。参照はマニュアルからの相対で `img/{名}.png` と書く
（`docs/manual/` の外を指さない。#279）。

**校正**：マニュアル（`docs/manual/`）・README を変更したら、コミット前に textlint
（ai-writing 指摘 0）と `japanese-tech-writing` スキルで点検し、見出しアンカーの整合も確認する
（プロジェクト CLAUDE.md の「ドキュメント校正ルール」に従う）。

## 制約（Pike 固有）

- `saveScreenshot()` は WebView 内のみ。ネイティブのウィンドウ枠は写らないため、枠込みが
  要るショットは上記の外枠合成で後付けする（実ウィンドウのネイティブキャプチャは別手段）。
- ターミナルは実プロセス依存で invoke モックだけでは再現できないため、Phase 2 の
  合成出力注入で撮る。
- WebDriver セッションは 1 WebView 単位。複数ウィンドウ制御は追加工数。
