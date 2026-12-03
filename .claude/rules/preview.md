---
paths:
  - "src/components/tabs/EditorTab.vue"
  - "src/components/tabs/PreviewTab.vue"
  - "src/components/tabs/PdfTab.vue"
  - "src/components/tabs/ManualTab.vue"
  - "src/components/editor/MarkdownToolbar.vue"
  - "src/components/editor/HtmlPreview.vue"
  - "src/components/editor/VuePreview.vue"
  - "src/components/editor/VuePreviewForm.vue"
  - "src/components/editor/PreviewFrame.vue"
  - "src/components/editor/FindBar.vue"
  - "src/lib/editorMarkdown.ts"
  - "src/lib/codeHighlight.ts"
  - "src/lib/csvPreview.ts"
  - "src/lib/rstPreview.ts"
  - "src/lib/markdown*.ts"
  - "src/lib/issueRefs.ts"
  - "src/lib/frontmatter*.ts"
  - "src/lib/mermaid.ts"
  - "src/lib/domFind.ts"
  - "src/lib/displayWidth.ts"
  - "src/lib/text.ts"
  - "src/lib/sanitizeHtml.ts"
  - "src/lib/scrollFollow.ts"
  - "src/lib/previewRender.ts"
  - "src/assets/preview.css"
  - "src/components/DiffPreview.vue"
  - "src/lib/externalImages.ts"
  - "src/lib/vuePreview.ts"
  - "src/stores/vuePreview.ts"
  - "src/composables/useMarkdown*.ts"
  - "src/composables/useCsvSelection.ts"
  - "src/composables/usePreviewFind.ts"
  - "src/composables/useChildWebview.ts"
  - "src/composables/usePreviewRefresh.ts"
  - "src-tauri/src/http.rs"
  - "src-tauri/src/page_title.rs"
  - "src-tauri/src/remote_image.rs"
  - "src-tauri/src/html_preview.rs"
  - "src-tauri/src/vue_preview.rs"
---

# プレビューと Markdown の入力支援

エディタタブの Edit/Split/Preview（Markdown・CSV・rst・JSON・SVG・Mermaid・HTML・Vue）、
Markdown の入力支援、画像ビューワと PDF、外部ホストへの取得（画像とページタイトル）。
エディタ本体の規則は `editor.md`。

## Markdown の入力支援（#241）
- コマンドは `lib/editorMarkdown.ts`、ボタン列は `components/editor/MarkdownToolbar.vue`。ツールバーは **Edit/Split/Preview と同じ行**に入れる（専用の行を足すとエディタの高さが約 28px 減る）。出す条件は `markdownAssistOn && showEditor`（名前が Markdown で、Markdown として読んでいて、読み取り専用でない。**`isMarkdown` だけでは決めない**: あちらは StatusBar で選んだファイルタイプに従うプレビューの判定で、入力支援はファイルへ書き込むので、名前が Markdown であることを必ず求める。#460）
- **UI は `MarkdownAction` を emit するだけ**にして、`EditorView` は EditorTab が持ったままにする。ショートカットとボタンが同じ関数を通るので、片方だけ壊れることがない
- **リスト継続・番号の自動インクリメント・URL 貼り付けのリンク化は書かない**。`@codemirror/lang-markdown` の `markdown()` が既定（`addKeymap` / `pasteURLAsLink`）で `Prec.high` の Enter / Backspace と paste ハンドラを入れており、自前で書くと同じキーを取り合う。**足りないのはトグル**（既存行を箇条書きにする / 外す）だけ
- **`Mod-k` は binding の `stopPropagation: true` で解決する**。`useKeyboardShortcuts` の window リスナーはバブル段階なので、CodeMirror がそこで止めればグローバル側は無改造で済む（`defaultPrevented` ガードを足すと、他のキーの取り合いまで一括で変わる）。`runHandlers` は **コマンドが true を返したときだけ** `stopPropagation` するので、read-only タブや非 Markdown では `⌘K` はショートカット一覧に届く。**取り合いが残っているのは macOS だけ**で、Windows / Linux の一覧は `Ctrl+Shift+/`（#369。理由は `lib/shortcuts.ts` の行の隣）
- 行単位のトグル（見出し・箇条書き・引用）は **選択全体で 1 つの判定**にする（`markerOf` が全行で一致したら外す）。行ごとに決めると、半分に付いた選択で押したとき付け外しが入り混じる
- 空行は複数行選択のときだけ飛ばす（段落の区切りに `- ` を足さない）。1 行だけの選択ではリストの開始なので飛ばさない
- テンプレートのプレースホルダは選択状態で入れる（最初の打鍵で置き換わる）。コードブロックだけは**言語の位置**にカーソルを置く（フェンスは書けても言語は書き手しか知らない）
- 「Markdown か」の判定は **`paths.ts` の `isMarkdownPath`** を通す。拡張子ごとの言語は `languages.ts` の `EXT_MAP` が正本で、`.markdown` もそこに足してある（構造が違うので述語には畳めない。片方だけが `.markdown` を知っていると「ツールバーは出るのに Enter の継続が効かない」になる）。`lib/outline/index.ts` の `EXTRACTORS` は種別のキーで引く別の形なので通していない
- **画像は `composables/useMarkdownImages.ts`**。`.pike/uploads`（チャットとターミナルの置き場）には入れない。あそこは `.gitignore` に `*` があり、ドキュメントが指す画像はドキュメントと一緒にコミットされる必要がある。基準は `project.root` ではなく**そのファイルのディレクトリ**（`tab.path`）と `shellForIO`。無題タブでは挿入できない（置き場所が決まらないので statusMessage で保存を促す）
  - **プロジェクト内の画像はコピーせず相対パスで参照する**（`../` を含む。`paths.ts` の `relativeFromDir`）。コピーするとリポジトリに同じ画像が 2 つ残る。「プロジェクト内か」は `projectPaths.ts` の `relativeToBase`（区切りを正規化してから比べる。素の前方一致だと `C:/src/pike` と `C:\src\pike` が別物になる）。プロジェクトが無いウィンドウでは「内」の範囲がドキュメントのディレクトリになる
  - **バイトをフロントに通すのはクリップボードだけ**。ディスク上のファイルは `fs_import_file` で運ぶ。Windows のファイルを WSL プロジェクトへ入れるときも、**宛先を UNC 形で書けば Windows 側の 1 回のコピーで済む**（`wslNativeToUnc`）。`fs_read_file_base64` → `fs_write_file_base64` の往復にすると、画像が base64 で IPC を 2 回渡るうえ、read 側の 10MB 上限が write 側の 50MB と食い違う
  - **`fs_copy` は使わない**。あれは `std::fs::copy`＝`CopyFileExW` で、**NTFS の代替データストリームまで運ぶ**。ダウンロードした画像には `Zone.Identifier` が付いているので、それを WSL 側へコピーすると 9p にストリームの置き場が無く、隣に `name.png:Zone.Identifier` という**見える実ファイル**ができる。`fs_import_file` は名前でファイルを開いて本文だけを写す。ツリーのコピー（`fs_copy`）は Windows 内で完結し、ストリームは見えないままなのでそれでよい
  - **ドロップされたファイルは `resolveDroppedPaths` で実パスに戻してから**扱う（タブバーのドロップと同じ仕組み）。戻せなければ持っているバイトで書く。実パスが取れれば上の「プロジェクト内ならリンクだけ」もそのまま効く
  - ファイル選択ダイアログは Windows のものなので、WSL プロジェクトの中のファイルは UNC 形で返る。`wslUncToNative` で native に直すが、**distro が一致するときだけ**採用する
  - **書き込みは `useImagePaste` の `saveFileTo` を通す**。あれが `MAX_UPLOAD_SIZE` の番人で、素の `fsWriteFileBase64` を直接呼ぶと上限なしのファイルが base64 で IPC を渡る
  - `pick_open_file` の拡張子は **Rust 側で英数字だけに絞ってから** ダイアログのフィルタ（Windows）と AppleScript のコマンドライン（macOS）に埋める（引数を組み立てる側が検証する）。ダイアログ 3 種の入口は `lib.rs` の `dialog` モジュールで、Windows の実体は `dialog_win.rs`（#638）、macOS は `dialog::osascript`。仕組みは `platform.md` の「ダイアログ」
  - 貼り付けとドロップは `EditorView.domEventHandlers` を **markdown の compartment に載せる**ので、read-only タブと非 Markdown では素通りする。画像以外は `false` を返して CodeMirror の既定に任せる（`pasteURLAsLink` を潰さない）。ドロップ位置は `posAtCoords` でカーソルを移してから挿入する
  - **複数枚は 1 トランザクションで書く**。1 枚ずつ dispatch すると、直前の挿入が alt テキストを選択したままなので次がその中に入る（`![![b](b.png)](a.png)` になる）
  - **ファイルツリーからのドロップは `text/plain` を読む**が、パスに見えるか（`isAbsolutePath`）を確かめてから信じる。あのスロットは 4 つのパネルが別々の語彙で使っていて、他アプリから `foo.png` という文字列をドラッグしただけでも届く
- **表は形を先に聞く**（行数・列数）ので、固定テンプレートの `block` ではなく独立した action kind。UI はブロックメニューの中身をフォームに差し替える形で、メニューを閉じると `picker` を戻す。**見出し行は必ず入れる**: GFM に見出しの無い表は無く（区切り行はそもそも見出しの下にしか置けない）、セルを空にすると本文の上に空の帯が出るだけなので、見出しの有無を選ばせる余地がない。指定する行数は見出しを除いた本文の行数
- **貼り付けた URL のタイトル取得（#241）は `composables/useMarkdownLinkPaste.ts`**。受け持つのは「カーソルだけの位置に裸の URL を貼った」場合のみで、**選択範囲があるときは触らない**（`pasteURLAsLink` の担当で、作者が自分で書いた文字のほうが取得したタイトルより良い）
  - **URL を先に入れて、タイトルは後から差し替える**。取得を待ってから挿入すると、貼ったのに数秒何も起きない見た目になる。失敗しても「ただの URL が貼られた」で終わり、undo 1 回で素の URL に戻る
  - **差し替え位置は `StateField` で追跡する**（`editorGitGutter.ts` の `diffField` と同じ形）。取得の最中に作者が上の行を編集しても位置がずれない。素朴に from/to を覚えると別の場所を壊す。差し替え前に `sliceDoc` で中身が URL のままかを確かめる
  - **`mapPos` の assoc は `from` に +1、`to` に -1**（既定の向きの逆）。境界に入った文字を範囲の**外**へ置くための指定で、既定のままだと両端が貪欲になる。貼った直後のカーソルは `to` にあるので、取得を待つあいだに書き続けるという最も自然な操作で打った文字が範囲に入り、`sliceDoc` の確認に引っかかってタイトルが黙って入らない
  - **カーソルが複数あるときは見送る**。`replaceSelection` は全部の位置に入れるので、main から求めた 1 つの範囲では差し替え先が決まらない
  - **「聞いた」の記録はダイアログの答えが返ってから**。先に書くと、続けて 2 本目を貼ったときに「もう聞いた」と誤認し、Escape で閉じた場合は二度と提案されなくなる。同時に貼られたぶんは 1 つのダイアログを共有する
  - 取得中の表示は**件数を数える**（StatusBar は 1 つしかないので、先に終わったぶんが hide すると、まだ動いている取得の最中に「何もしていない」表示になる）
  - **既定は OFF で、最初の 1 回だけ有効化を提案する**。これは Pike が作者の代わりに任意のホストへ通信する唯一の機能なので、黙って有効にしない。聞いたかどうかは `pike:link-title-asked`（マシンローカル）に持ち、設定そのもの（`markdownFetchLinkTitle`）は同期対象にする（どのマシンでも同じ判断でよいため）
  - **無効なときは貼り付けに触らない**。OFF（かつ提案済み）なら `false` を返して CodeMirror の既定に任せる。常に横取りして自前で挿入する形だと、既定 OFF の常用パスが素の貼り付けの再実装になる。提案がまだのときも横取りせず、素の貼り付けをさせてから聞き、承諾されたら既に入っている URL をそのまま追跡対象にする
  - **`extension` はハンドラと同じ markdown の compartment に入れる**。基本の拡張リストに置くと、Markdown でないタブや読み取り専用タブ（pending が入りようのないタブ）でも打鍵のたびに `update` が走る。`update` 自身も、何も待っていなければ即座に戻す（空配列を毎回 map しない）
  - **paste ハンドラの順は画像が先**。ファイルを伴う貼り付けはあちらの担当で、URL の判定まで行かせない。返り値の規約（受け持たなければ `false`）は `useMarkdownImages` と同じ
  - リンクの文字列は `editorMarkdown.ts` の **`markdownLink`**（`markdownImage` の対）で作る。宛先のエスケープの判断は `toLinkTarget` にあり、呼び出し側で組み立てるとそれが効かない。URL の判定は同ファイルの **`isHttpUrl`** に寄せてある（ツールバーの `clipboardUrl` と貼り付けで許容する文字が割れると、通る URL が食い違う）
  - **一行に畳むのは Rust の責務**（`collapse_whitespace`）。フロント側は角括弧のエスケープだけを持つ
  - **外部ホストへの取得は `http.rs` に集約**。呼び出し元は 2 つ（画像 #239 / タイトル #241）で方針は本当に違う（リダイレクト・スキーム・不完全な本文の扱い）が、仕組み（TLS プロバイダ・クライアントの使い回し・`Content-Type` の分解・上限付き読み）は同じ
    - **クライアントを毎回組み直さないこと**: rustls の設定とトラストアンカーを読み直すので、同じホストへの 2 回目も TLS ハンドシェイクからやり直しになる（`docker/mod.rs` が `OnceCell` を持つのと同じ理由）。ただし**失敗はキャッシュしない**（`.ok()` を `get_or_init` に入れると、最初の 1 回の失敗がプロセスの寿命ぶん残り、再起動するまで直らない）
    - **途中で切れた本文を握り潰さないこと**。`Partial::Fail` の側（画像）は上限超過も通信断も失敗にする。`Ok` で返すと呼び出し元が完全な本文と区別できず、欠けた画像が data URL として `externalImages` のキャッシュに載る。再試行のチップは null のエントリしか消さないので、壊れた画像が残り続ける
  - Rust 側は `page_title.rs`。**charset は BOM → ヘッダ → `<meta>` → UTF-8 の順**（UTF-16 のページは `<meta>` すら ASCII として読めないので BOM が最初でないと後ろ 2 つが効かない。Shift_JIS や EUC-JP のページを UTF-8 で読むと化けたタイトルが文書に書き込まれる）。**数値実体参照（`&#8211;` / `&#x2019;`）を必ず戻す**: CMS の `<title>` に普通に入っていて、残すと `[Post Title &#8211; Site]` がそのまま文書に書き込まれる。**`<meta charset>` は最初の `charset` という語で打ち切らない**（コメントや `data-charset` 属性が先に来ると宣言を見落とす）
  - `remote_image` と違い**リダイレクトを追い、http も許す**（承認ホストの一覧が無いので不追従にする意味が無く、短縮 URL が普通に来る）。守るのは timeout / 512KB / `text/html` / 5 ホップまで
  - 失敗は全部 `Ok(None)`。URL は既に文書にあるので、呼び出し側が区別する意味が無い
- 脚注は本文に `[^n]`、**ファイル末尾**に定義行を足してカーソルを定義側へ移す。`n` は既存の `[^数字]` の最大値 + 1
- **プレビューの脚注は `lib/markdownFootnotes.ts`（marked 拡張）**。marked は GFM 脚注を持たず、しかも素通しにならない: `[^1]` は**注釈本文を href に持つリンク**になり、定義行はリンク定義として消える。プレビューは自前の `Marked` のインスタンス（`lib/markdownGfm.ts` の `previewParser`）に入れ、脚注を使うのは EditorTab だけ（グローバルの `marked.use` にすると他の描画にも入る）
  - 定義は**書かれた場所にそのまま描く**（末尾に集めない）。ツールバーもユーザーもファイル末尾に足すので位置は同じで、トークンをまたぐ集計が要らない
  - **block の `start` は「行頭の定義」だけを返す**。marked は `start` に**先頭 1 文字を除いた src** を渡し、`index + 1` で段落を切る。`/^\[\^/m` にすると行の途中のオフセットを返してしまい、段落が 2 つに割れて再結合のときに改行が紛れ込む
  - 番号は**登場順**に振り、`hooks.preprocess` でパースごとにリセットする（プレビューは打鍵のたびに作り直される）。`id` を持つのは最初の参照だけ（同じ id を 2 回出さないため）
- **プレビューの marked インスタンスは、本文が要る block 拡張の組み合わせごとに作る**（`lib/markdownGfm.ts` の `previewParser`。脚注の `[^` と行頭の `$$` を見る）。block 拡張を 1 つでも登録すると marked は `startBlock` の経路に入り、**段落ごとに残り全文をコピーする**（文書サイズに対して二次オーダー。390KB の文書で +136%）。プレビューは打鍵のたびに作り直されるので、使わない文書にこれを払わせない。**新しい記法を足すときも、block 拡張にせずに済むならそうする**（alert は組み込みの `blockquote` の tokenizer の差し替えで、この経路に入らない）

## GitHub の拡張書式（#482）
- alert（`lib/markdownAlerts.ts`）・数式（`lib/markdownMath.ts`）・絵文字（`lib/markdownEmoji.ts`）・カラーコード（`lib/markdownColors.ts`）を、**Markdown プレビュー・issue タブ・マニュアルの 3 つ**に同じ `previewParser` で入れる。見た目は `theme.css`（`v-html` の要素なので scoped にしない）、alert の色はテーマの `--alert-*`。判断の実体は各ファイルの doc が正本
- **既存の marked 拡張は採っていない**（`marked-alert` は種類名の大文字小文字を区別する、`marked-katex-extension` は KaTeX を静的に import するので遅延読み込みにできず `` $`…`$ `` と ```` ```math ```` も扱わない、`marked-emoji` は対応表を持たない）
- **数式は 2 段で描く**: marked は `.math` の印にソースを包んで出すだけで、DOM に入ったあとで `renderMath` が KaTeX を当てる（プレビューの watcher・issue タブの watcher・マニュアルの `postProcess`）。KaTeX は数式があるときだけ動的 import し、結果はキャッシュする
  - **KaTeX の出力は DOMPurify に通さない。** DOMPurify は MathML の `semantics` / `annotation` を禁止リストに持っていて崩れる。`trust: false`（既定）の KaTeX は外へ出る命令を描かないので、そのまま入れてよい
  - **`katex` は `0.18.10` に固定してある**: 0.18.11 は「誤って破壊的変更を含めて出した」として非推奨。固定の理由はこれだけで、他の依存と系列を揃える必要は無い。0.19 へ上げるときは数式の描画を確かめる
  - **`marked` は 18.1.3 に留めてある**（#620）。18.2.0 と 18.2.1 は、`previewParser` を通すと `'$a*' + '<!--x>'.repeat(n) + '$'` のような閉じていない HTML コメントの並びで処理時間が二次的に増える（n = 8000 で 18.1.3 は 4ms、18.2.0 は 226ms。n = 32000 で 3.5 秒以上）。プレビューは同期で描くので WebView が固まり、issue タブは他人の書いた本文をこのパーサで描く。**上げる前に、tsx で `previewParser({ theme: () => 'dark' })` にこの入力を通して測り、n を倍にして時間が倍程度で済むことを確かめる**（素の `marked.parse` ではどの版も二次的に増えるので、比べる相手にならない）
  - フォントは CSS の参照から `vite.config.ts` の `katexWoff2Only` が woff / ttf を落とし、**woff2 だけを同梱する**（`font-src 'self' data:` のまま。CDN は使わない）
  - プレビューの検索は KaTeX の読み上げ用の `.katex-mathml` を飛ばす（`lib/domFind.ts` の `SKIP_SELECTOR`。見えない文字に一致が付く）
- **絵文字の対応表は `markdown-it-emoji` のデータ（`lib/data/full.mjs`）だけを使う**。中身は GitHub の gemoji と同じ名前の集合で、gemoji の npm 版より小さい。使うときだけ読み込み（`loadEmojiFor`）、読み終えたら読み込みを始めた computed が組み直される（表を `shallowRef` に持つ。マニュアルは待ってから描く）
- **`#123` はエディタのプレビューでは issue タブを開けるとき（`issuesStore.visible`）の、プロジェクトの中のファイル（と無題のバッファ）だけリンクにする**（`EditorTab.vue` の `issueRefsOn`。外の README の `#12` から今のプロジェクトの #12 を開かない）。 マニュアルではリンクにしない（今のプロジェクトのリポジトリではない）。リンクの文字の中では拾わない（`lexer.state.inLink`）

## プレビュー拡張
- CSV/TSV・Mermaid・JSON/JSONL・SVG・Markdown は専用タブではなく **`EditorTab` の Edit/Split/Preview トグル**で描画する（タブ種別は `editor`。`isCsv` / `isMermaid` / `isSvg` / `isJson` 等の computed で分岐）。Markdown は 3 モード、スクロール同期、250ms デバウンス
- **Markdown・rst・SVG・Mermaid の描き方は `lib/previewRender.ts` に 1 つだけ置く（#524）。** エディタのプレビューと diff タブのプレビュー比較（`components/DiffPreview.vue`、`git-diff.md`）が同じものを呼ぶ。中身は「文字列 → 無害化した HTML」（`renderMarkdownHtml` / `renderRstHtml` / `renderSvgHtml`）と、描いた DOM の後処理（`renderMarkdownExtras`＝数式と図、`renderMermaidInto`、`resolvePreviewImages`、`assignHeadingIds`）。どのファイルを開いているか・いつ描き直すかの段取りは呼び出し側に残す。**例外は diff タブの SVG のファイル**で、左右の id が重ならないよう `<img>` で描く（`git-diff.md`）
  - **見た目も共有する**: `.md-preview` / `.rst-preview` / `.svg-preview` / `.mermaid-preview` は `assets/preview.css`（`EditorTab.vue` の scoped CSS には置かない）。2 つで描き方か見た目が違うと、diff の左右が「差分が無いのに違って見える」
    - **読み込むのは `previewRender.ts`**（`theme.css` には置かない）。描き方と一緒に来るので、プレビューを使う画面を開くまで起動時の CSS に載らない
    - **共有の CSS には置き場の寸法（`flex` / `overflow`）を書かない。** エディタではペインそのものがスクロールし（`EditorTab.vue` の scoped CSS が足す）、diff では外側の箱がスクロールする。寸法を共有側に書くと、もう片方が打ち消すことになる
  - **描けるかの判定は `lib/fileType.ts` の `previewKindOfKey`**（エディタの `isMarkdown` などと diff タブの `previewKindOf` が同じ表を引く）。`previewRender.ts` に置かないのは、描けるかを知りたいだけの diff タブにも描き方の束を読ませないため（diff タブは `DiffPreview.vue` をプレビューを出すときに遅延で読み込む）
  - **Markdown のパーサは `previewRender.ts` がモジュールに 1 つ持つ**（脚注の拡張をエージェントのチャットの Markdown へ漏らさないため、自前のインスタンス）。`#123` をリンクにするかは `renderMarkdownHtml` の引数（決めるのは呼び出し側）
  - **外部画像のチップの判定（`imageChipAt`）は同期で返す。** 呼び出し側はチップでなければ続けてリンクの `preventDefault` をするので、判定を `await` すると `preventDefault` がイベントの配送のあとになり、webview がリンク先へ遷移する（アプリが丸ごと置き換わる）。承認の本体（`approveImageChip`）だけが非同期
- **分割表示のスクロール同期は、写した相手を「追従中」にして写し返さない（#465。`lib/scrollFollow.ts`）。** 相手へ書いた結果の scroll を利用者のスクロールとして写し返すと、操作中のペインが引き戻される。判断の実体はあのファイルの doc が正本
  - **「書いた直後の 1 フレームだけ無視する」形に戻さないこと。** 相手の scroll が届くのは次のフレームで、フラグはその前に下りる（無視が 1 回も効かないことを Edge で実測）。`EditorTab.vue` の `suppressSyncFrame` が残っているのはアウトラインからのジャンプ用で、同期の跳ね返りは止めていない
  - **跳ね返りは「書いた位置のまま届いた」と「追従中」の 2 つで見分ける。片方に減らさないこと**: 時間だけだと、メインスレッドが塞がって遅れた跳ね返りと、入力で追従を解いた直後の跳ね返りが通る。位置だけだと、CodeMirror が高さを測り直して自分でずらした scroll が通る
  - **追従中のペインへの入力（ホイール・`pointerdown`・キー・タッチ）で追従を解く。** 受けるのは両ペインのテンプレートの `@….capture.passive` で、エディタ側は `scrollDOM` ではなく容器（`.editor-container`）で受ける（ミニマップがスクローラの外にある）
- Markdown プレビュー内リンク: 外部 URL は confirm 付きで `open_url` 経由の外部ブラウザ起動、ローカルファイルはプロジェクトルート内に限定して EditorTab で開く（`lib/previewRender.ts` の `resolvePreviewPath` でディレクトリトラバーサル防止 + `decodeURIComponent` 対応。画像の解決も同じ関数を通る）
- **プレビューのコードブロックはエディタと同じ解析で色を付ける（#359）。** 実体は `lib/codeHighlight.ts` の `highlightCodeBlock` で、Markdown プレビュー・rst の `code-block`・issue タブ・マニュアルの 4 つが共有する（marked の 3 つは `markedCodeHighlight`、rst は `buildRstPreview` の引数）。**依存は増やしていない**（highlight.js / shiki は入れない）。判断の実体（配色をエディタのテーマに合わせる理由、class ではなくインラインの `style` で塗る理由、キャッシュ）はあのファイルの doc が正本
  - **テーマの配色は `EditorThemeDef.highlightStyle` から取る。** テーマを足すときはこの欄も要る（`makeTheme` が返す）
  - **テーマ名は関数で受けて描画のたびに読む。** marked のインスタンスは先に作るので、値で渡すと作った時点のテーマに固まる。computed の中で読めばテーマへの依存が張られる。**マニュアルだけは `html` を `render` で代入している**ので、テーマの watcher で**コードブロックだけを DOM の上で塗り直す**（`rehighlightCodeBlocks`）。`render` を呼び直すと、作り直した画像が読み込むまで高さ 0 になって読んでいた位置がずれ、遷移中の取得とも競合する
  - **長いコードブロックは HTML のキャッシュに載せない**（件数の上限だけだと、大きな ```` ```json ```` を編集し続けるあいだ本文とその数倍の HTML が溜まる）
  - **rst は `inherited` に混ぜない。** あの引数の有無でルートかどうかを見ている（`.. meta::` はルートだけ）ので、色付けの関数は別の引数で受けて文脈（`RstContext.highlight`）に載せ、入れ子へ引き継ぐ
  - `mermaid` は当てるモードが無いので色付けを通らず、図への差し替えがそのまま効く
- CSV/TSV: `lib/csvPreview.ts` でテーブル化（RFC 4180 準拠の引用符対応パーサ、sticky ヘッダ）。**ページ送り・表示件数（設定 `csvPageSize`）・並べ替え**を持つ
  - **行はセルに分けないまま持つ**（`CsvRow.line`、分けるのは `cellsOf`）。本文は打鍵が止まるたびに読み直すので、全行をセルに分けると数 MB の CSV で編集が重くなる。分けるのは描くページの行・並べ替えの列・全体や列のコピーのときだけ
  - 表示件数は全タブ共通の設定なので、変わったら**どのタブもページを先頭に戻す**（同じページ番号が別の行を指すため）
  - **列の番号は `#` 列を数えない 0 始まりで統一する**（並べ替え・選択・右クリックのメニュー）。DOM のセルの位置（`#` 列が 0）から直すのは `useCsvSelection` の `domCol` だけ。表示件数の選択肢と既定値は `lib/csvPreview.ts` が持ち、設定ストアはそれを読んで検証する（`SHORTCUT_PRESETS` と同じ向き）
  - **読み込み（`parseCsv`）・並べ替え（`sortCsvRows`）・1 ページの HTML（`renderCsvPage`）を分けてある**。EditorTab の computed も `csvData` → `useCsvTable` の `rows` → `previewHtml` の 3 段で、ページを動かしても本文を読み直さない
  - **ページ・並べ替え・選択・キーの状態と操作は `composables/useCsvTable.ts` に置き、DB ビューワ（#632、`db.md`）と共有する。** 見た目は `assets/csvTable.css`（表の器に `csv-preview` の class を付ける。寸法は置いた側が決める）。EditorTab が持つのは本文から表を読む `csvData`・部分読み込みの案内・右クリックのメニューだけ
  - ページ送り・並べ替えのボタンは `v-html` の中に描き、`data-csv-*` の印で受ける（`useCsvTable` の `handleControls` / `handleChange`）。**見出しのクリックは列の選択**なので、並べ替えはその中の小さなボタンと右クリックのメニュー。向きの記号は CSS の `::after`（文字にすると見出しのセルのコピーに混ざる）
  - 並べ替えは空のセルを向きに関係なく末尾、数として読めるセルは数として比べる。並べ替えはタブごとで保存しない
  - **選択のコピーは描いた表ではなく読み込んだデータから組み立てる**（`useCsvSelection` の `source`）。全体と列は全ページぶん、行はページの中の位置。ページ・並べ方・件数が変わったら選択を捨てる。**全ページぶんをコピーすることはページの帯に書いてある**（`csv.copyAllPagesHint`）。見えている範囲とコピーされる範囲が食い違うため
  - **列・行の選択は `composables/useCsvSelection.ts` が自前で持つ**（ブラウザの文字選択は文書の並びに沿った 1 本の範囲で、1 列だけを選べない）。印は class で付け、`v-html` で作り直されたら `paint` で付け直す。コピーは `lib/text.ts` の `joinTsv`
  - **セルの編集（#672）は `useCsvTable` の `CsvCellEdit`**（DB ビューワと共有）。ダブルクリックでセルの上に入力欄を重ね、
    **欄は `body` に置く**（表の器は `v-html` で描き直すたびに中身ごと差し替わる）。表がスクロールしたら・描き直したら確定して閉じる。
    開いているあいだは `useOverlay` で数える（`frontend.md` の「手前に浮くものの数」）
    - CSV は確定したら本文のその行を書き換える（`EditorTab.vue` の `csvCellEdit`）。保存・未保存の印・undo はエディタのもの。
      **書き換えるのはそのセルだけで、ほかのセルの綴りは残す**（`replaceDelimitedCell`。分けて組み直すと要らない引用符が外れて差分に出る）。
      書き戻す行は `CsvRow.at`（本文の行番号）で引き、表を読んだあとに本文が変わっていたら書かない（ただし自分が書いたばかりの
      行は `csvWrittenLines` の中身とも比べる。表の読み直しは打鍵が止まるのを待つので、同じ行の別のセルを続けて書くと表が古い）。
      行が空になるとき（1 列の表のセルを空にした）は `""` と書く（空の行は表を読むときに飛ばすので、レコードごと消えて見える）
    - **表にフォーカスがあるあいだも `Ctrl+S` / `Ctrl+Z` / `Ctrl+Shift+Z`（`Ctrl+Y`）を本文へ回す**（`onPreviewKeydown`）。
      CodeMirror のキーマップは本文にフォーカスがあるときしか効かず、確定するとフォーカスは表に戻る
    - **改行は入れさせない**（表は本文を 1 行ずつ読むので、引用符の中の改行は次に読んだときに行を割る）。見出しの行・読み取り専用
      （部分読み込みを含む）のタブも編集させない
  - **表の上の右クリックは自前のメニュー**（`onPreviewContextMenu`。全体・行・列の選択とコピー）。WebView の既定のメニュー（戻る・再読み込み・検証）は Pike では意味を持たない。行・列は右クリックしたセルのもの（`locate`）
- **`Ctrl+A` はフォーカスのあるペインの中だけを選ぶ**（`useKeyboardShortcuts` の `selectAllInPane`）。素のままだと、フォーカスを持たない面（プレビュー・diff・マニュアル・サイドバーのパネル）で押したときに WebView の文書全体（サイドバーやタブバーまで）が選ばれる。入力欄・CodeMirror・xterm は自分の全選択を持つので既定に譲る。**プレビューだけを直す形にしないこと**: 同じ穴はフォーカスを持たない面すべてにある
  - **エディタが見えているペインでは、DOM を選ばず CodeMirror に全選択させる。** CodeMirror は見えている範囲の行しか DOM に持たないので、ペインの DOM を全選択してコピーすると、画面に出ている数十行しかクリップボードに入らない（「全選択してコピーしたのに先頭の 70 行ほどしか入らない」という報告の原因）。フォーカスがエディタの外にあるとき（ファイルツリーから開いた直後、ツールバーのボタンを押した直後）に起きる。見えているエディタは `useOutlineSource` の登録から引き、フォーカスもエディタへ移す（続く `Ctrl+C` を CodeMirror が受ける）
  - **プレビューにフォーカスがあるときは、そのプレビュー（`.preview-pane`）だけを選ぶ。** 分割表示でペインごと選ぶと、隣のエディタの描画済みの行が混ざる
- **プレビューは `tabindex="-1"`**（クリックでフォーカスを持つ）。CSV の列・行の選択のキー（`Ctrl+A` で表全体・`Ctrl+C`・`Esc`）はペインの `@keydown`（`onPreviewKeydown`）で受け、`preventDefault` した `Ctrl+A` はグローバル側が素通しする。「フォーカスは body だから多分プレビュー」と推測する形は、フォーカスを取らない面が増えるたびに条件が要る
- **reStructuredText（#284）**: ハイライトは `codemirror-lang-rst`（CM6 に公式のものが無いので入れた外部パッケージ。依存は `@lezer/highlight` だけで、壊れてもハイライトが崩れるにとどまる）。プレビューは `lib/rstPreview.ts` の `buildRstPreview` で**自前**。判断の実体はあのファイルの doc コメントが正本だが、要点は次のとおり:
  - **変換器は入れていない。** `rst-compiler`（純 TypeScript・MIT・現役）は実用水準にあるが、`shiki` と `katex` を抱えるので見送っている。**運用して不具合が続くようなら依存が太るのを許容して載せ替える**。Rust 側（`rust_parser` / `rst_renderer`）は「Rust は I/O ブリッジに徹する」に反して打鍵のたびに IPC を往復するので採らない。詳細は `lib/rstPreview.ts` の冒頭が正本
  - **解釈できなかったものは捨てずに字面のまま出す**（セル結合のある表、`toctree` / `math` のような未対応ディレクティブ、扱えなかった置換定義）。**本文から消してよいのは真のコメント・リンク定義・差し替えられた置換定義だけ**で、`..` の分岐はそれ以外の明示マークアップ全部の受け皿でもある（脚注・引用・置換をここで捨てると本文が消える）。見た目は `md-preview` を共有し、rst 固有の要素（アドモニション・フィールドリスト）だけ `rst-preview` 側で足す
  - **置換記法（#302）は `replace` と `image` だけ差し替える。** 扱える種別の出典は
    `SUBSTITUTION_RENDERERS` の表 1 つで、定義行を本文から消してよいかの判定もそこを引く
    （2 箇所に分けると、片方だけ増やしたときに定義が差し替えも字面も無いまま消える）。
    半端に解けた値を採用しない理由と、循環の止め方は `collectContext` の `resolveSub` の
    doc コメントが正本
  - **`.. meta::` は本文ではなく文書のメタデータ**（docutils は `<meta>` タグにする）なので、折り畳みの表にして先頭へ出す（#302）。集める先を持てるのはルートの呼び出しだけなので、入れ子（アドモニションの中など）では拾わず字面で出る
    - **Markdown のフロントマター（#229）と同じ `details.frontmatter` を使う**ので、CSS も開閉状態の復元（`trackFrontmatterToggle`）もそのまま効く。**あの watcher を Markdown 限定に戻さないこと**（打鍵のたびに開いた状態が閉じる）。CSS は `assets/preview.css` の `.md-preview .frontmatter > …` という子結合子なので、**Markdown 側でこのマークアップの入れ子を変えると rst のメタデータが黙って素の `<details>` に戻る**
  - **脚注と引用は Markdown プレビューの脚注（#241）と同じ HTML 構造で出す。** `md-preview` の CSS がそのまま当たるので、rst 側に見た目を書かずに済む。定義は**書かれた場所に描く**（`buildRstPreview` は入れ子でも呼ばれるので、末尾に集める先を決められない）
  - **エスケープ済みかどうかは `lib/text.ts` の `Html` 型で持つ。** 生の文字列を属性へ差し込む経路がコンパイルエラーになる。引用符を戻した文字列が属性から抜ける穴は、散文のコメントでは守れなかった
  - **表は 4 種（grid / simple / `list-table` / `csv-table`）に対応する。** 桁の切り出しは `lib/displayWidth.ts` の `sliceByWidth`（rst の表は**表示幅**で桁を合わせるので、`slice` を code unit で行うと全角を含む表が崩れる）。同ファイルの `displayWidth` は diff タブの横幅の見積もり（#272）と共有する。**セルの結合には対応しない**: grid の途中の罫線で境界の桁が埋まっていたら結合とみなし、`null` を返して字面のまま出す側へ落とす
- Mermaid (`.mermaid`/`.mmd`): `renderStandaloneMermaid` が `lib/mermaid.ts` の `renderMermaid` で SVG 描画（ズーム対応）
- Markdown 内 mermaid: previewHtml 更新時に `code.language-mermaid` ブロックを検出し、同じ `renderMermaid` で SVG に差し替え
- **描画器は Pele（`pele`）1 つ（#508）**。Obsidian の Mermaid 互換の描画器で、Mermaid 12.1.0 の組み込みの全図種を描く。理由・渡すオプション・効かなくなった本家の機能・無害化は `lib/mermaid.ts` の doc が正本
  - **本家の mermaid への後退は持たない。** 以前（#417）の振り分け・読み違いの検出・`<style>` の絞り込み・キャッシュ・テーマの切り替えでの描き直しは、どれも外した。前提は `tests/mermaid.test.ts` が見張る。**Pele の版を上げてこのテストが落ちたら、回避策を戻す前に Pele 側の退行を疑う**
  - 配色は `theme.css` の `.pele` が `--pele-*` を Pike のテーマの変数につなぐ。**書体だけは CSS で渡さない**（理由は `lib/mermaid.ts`）ので、UI の書体を変えたら描き直す。Markdown の図は元のソースを `data-mermaid-source` に持ち、`renderMarkdownExtras`（エディタからは `renderPreviewExtras`）がそこから描き直す。**`previewHtml` に書体を読ませる形にしないこと**: 図だけの文書では HTML が書体で変わらないので computed が同じ値を返し、watcher が動かない
  - 系列の色（`--pele-series-1..8`）はつないでいない（Pele の既定の色のまま）。円グラフの割合のラベルは下地の色（`--pele-bg`）で描かれる
  - 図の CSS は外側の svg だけに当てる（`.mermaid-inline > svg`）。architecture の図の印は入れ子の svg で、`height: auto` が当たると図全体の大きさに広がる
  - 大きさ：Pele の図種ごとのチャンクは全部で約 0.7MB。以前の mermaid と beautiful-mermaid は合わせて約 6.4MB だった（どちらも `vite build` の `dist/assets` で測った値）
  - レイアウトは Pele 独自で、本家の dagre / ELK とは配置が違う
  - ラベルの `$$…$$` を KaTeX で組むなら、Pele の `math` に寸法つきの組版結果を返す関数を渡す（今は渡していない）
- JSON/JSONL: キー/文字列/数値/bool/null を色分け、JSONL は 1000 件 truncate、`\n`/`\r` を含む文字列値クリックでデコード済みポップアップ
- SVG: `DOMPurify.sanitize` + `SVG_PURIFY_OPTS`（どちらも `lib/previewRender.ts` の `renderSvgHtml` の中）。`IMAGE_EXTS` から除外し EditorTab で開く
- **プレビューの検索（#360）**: `Ctrl+F` でプレビューの右上に `components/editor/FindBar.vue`（diff タブと共有）を出す。一致の求め方と強調は `lib/domFind.ts`、数え直しの契機は `composables/usePreviewFind.ts`。判断の実体はその 2 ファイルの doc が正本
  - **相手は描画済みの DOM**。`v-html` のあとに mermaid・画像のチップが非同期に書き足されるので、`previewHtml` ではなく DOM の変化の監視（MutationObserver）で数え直す。**数え直しでは動かさない**（分割表示で打鍵のたびにプレビューが飛び、スクロールの同期でエディタまで動く）
  - **強調は CSS Custom Highlight API**（`::highlight(pike-find)` は `theme.css`）。`<mark>` で DOM を書き換えない。登録表は文書に 1 つなので、タブごとの範囲を `domFind.ts` のモジュールに集めて登録し直す。API の無い WebView では強調が出ないだけで、件数と移動は効く
  - **分割表示ではエディタにフォーカスがあれば CodeMirror の検索に譲る**（判定は `EditorTab.vue` の `onGlobalKeyDown`）
  - **`scrollIntoView` を使わない**（`overflow: hidden` の祖先まで動かす）。`revealRange` がコンテナまでのスクロール要素だけを動かす
- **HTML のプレビュー（#399）**: `components/editor/HtmlPreview.vue` がブラウザのタブ（#368）と同じ子 webview を Preview / Split の枠に重ね、Rust の `html_preview.rs` が `pike-preview` のスキームで配信する。判断の実体は 2 つのファイルの doc が正本
  - **WSL のファイルは distro の中で読む**（`realpath`・範囲の確認・`cat` を 1 本の `wsl.exe` に束ねる。`fs::read_raw_bytes` は stat と cat で 2 本起こすので、資源の多いページで遅い）。`file://`（module と `fetch` が CORS で通らない）と asset protocol（WSL を UNC 越しの `std::fs` で読む）を採らなかった理由はそれ
  - **ページは任意の JS を動かす**ので、ルートの下でも `.` で始まる名前（`.git` / `.env`）と、実体がルートの外にあるもの（symlink を解決してから確かめる）は返さない。**CSP は付けていない**（外の CDN を読むページを壊さないため）ので、読めたものを外へ送ることは止めていない。守りは「読めるものを絞る」側にある
  - **返してよいかは要求した webview のラベルで決める**（`PreviewState`）。ハンドラはアプリ全体に効くので、ブラウザのタブで開いた外部のページも `http://pike-preview.localhost/` を要求できる。**URL にルートやプロジェクト id を載せないこと**（当てれば読める形になる）
  - **ラベルは `browser-preview-{uuid}`**。`browser-` の下に置いたので、位置合わせ・再読み込み・閉じるはブラウザのタブのコマンドを使う。**capability に足さない**（ブラウザのタブと同じく対象外に置く。`browser.rs` のモジュール doc）
  - **capability の対象外にしただけではアプリのコマンドは守れない（#539）。** tauri はアプリが登録した独自スキームをローカルのオリジンとして扱い、Pike はアプリの ACL マニフェストを持たないので、ローカルからの独自コマンドは capability を見ずに通る。守りが無ければ、ページの JS（`__TAURI_INTERNALS__` は子 webview にも注入される）から `fs_read_file` や `pty_spawn` を呼べる。**`lib.rs` の `invoke_handler` を包む `browser::app_webviews_only` が、Pike 本体のラベル（`main` / `project-*` / `global-*`）にだけ通している**。外さないこと。Pike 本体のウィンドウのラベルの接頭辞を変えたら、capability の `webviews` とあの関数の並びを一緒に直す
  - **仮想ファイル（`__pike/` の下）**: フロントが作った中身をディスクより先に同じ origin で返し、相対パスの CSS や画像はディスクへ落とす。Vue SFC のプレビュー（#397）が vue-preview の出力を置く場所。置き直すのは `preview_set_files` → `browser_history(reload)`
  - **重ねる・隠す・閉じるは `composables/useChildWebview.ts`**（ブラウザのタブ・HTML・Vue のプレビューで共有）。位置合わせの直列化、変わらなければ送らない、隠すときはフレームを待たない、手前に浮くものがあるあいだ隠す（Git パネルのツールチップはページが見えているあいだ出さない側で扱う、#569）、の 4 つがあそこにある。**子 webview を使うものを足すときも書き写さない**
  - **描くのは保存したファイル**。描き直しの契機は配信ルートの下の `fs_changed` で、`isRecentlySaved` は読まない（印を消費するのは App.vue だけ）。**いつ描き直すかは `composables/usePreviewRefresh.ts`**（HTML と Vue で共有）。呼び出し側が持つのは「何をするか」と「どのファイルが効くか」だけ
    - HTML で拾うのは**ページが読みうる拡張子**だけ（エージェントが `.ts` を書くたびに描き直し続けない）。`node_modules` などは監視の側（`IGNORED_DIRS`）が最初から捨てているので、ここで写しを持たない
    - **監視は今の `activeRoot` しか見ない**。配信ルートがその範囲に入っていない（プロジェクトの外の HTML、別プロジェクトで保持中のタブ、worktree の切り替え）ときだけ、`EditorTab.save()` の直後に描き直し、範囲から外れていたら戻ったときに 1 回描き直す。**範囲の中では保存の側から描き直さない**: Rust の監視は最長 1 秒まとめてから送るので、畳めずに 2 回描き直す
    - Save As で `path` が変わったら子 webview を作り直す（配信のルートと入口は作った時点で固定）
    - **`useChildWebview` の `recreate()` はどの状態から呼んでも効く**（作っている途中なら作り終えてから作り直し、まだ無ければ作るだけ）。開く中身が変わったと伝える側は状態を見ずに呼ぶ。以前は作り終える前の要求を捨てていたので、作成中に Save As すると元のファイルを描き続けた
  - ページのスクリプトがリンクを連打してもタブが溢れないよう、ブラウザのタブへ逃がすのは 1 秒に 1 回まで。**Rust の側で間引く**（押されたかどうかが分からないことを知っているのはあちらで、振り替えの唯一の出口でもある）
  - **配信の登録の後始末はブラウザのタブの側に持ち込まない**。次の `preview_open` が、もう無い webview のぶんを落とす（閉じた知らせを受ける口を持たない）。`browser_close` からプレビューを知る形にすると、依存が循環する
  - DOM のプレビューに要る処理（`previewHtml`・検索・先頭へ戻るボタン）を外す判定は `EditorTab.vue` の `webviewPreview` 1 つ（`isHtmlPreview` と `isVuePreview` の和）
  - プレビューの中のリンクは Rust の `on_navigation` で止め、`browser_new_tab` でブラウザのタブへ逃がす
- **器（枠・スマートフォンの画面の大きさ・案内）は `components/editor/PreviewFrame.vue`**、ラベル（`browser-preview-{uuid}`）とリンクの振り替えは `useChildWebview.ts` の `previewWebviewOptions`（どちらも HTML と Vue で共有）
- **Vue SFC のプレビュー（#397）**: 外部コマンド `vue-preview`（kan/vue-preview）が描いた 1 枚の HTML を、HTML のプレビューと同じ子 webview の仮想ファイル（`lib/vuePreview.ts` の `VUE_PREVIEW_ENTRY`）として出す（`components/editor/VuePreview.vue`）。判断の実体は `src-tauri/src/vue_preview.rs` のモジュール doc が正本
  - **HTML は Rust が直接置く**（`html_preview::put_virtual`）。数百 KB の HTML をフロントへ返して `preview_set_files` で送り直させない。フロントへ返すのは `deps` と警告だけ
  - **Pike は SFC をコンパイルしない**（コンパイラとランタイムを抱えない）。Vite の開発サーバーに描かせる方式は試して見送った（必須の props と `main.ts` の初期化を再現できない。経緯は issue #397 のコメント）
  - **`gh` と同じ「入っていれば使える」形**。検出は `vue_preview_available`（探し方は `ShellConfig::probe_command`＝`has_command` の三値版、Rust での覚え方は `cache::ProbeEntry::found`。どちらも `issues_cli_available` と共有）とストアの `stores/vuePreview.ts`。**描くのは見つかったシェルの .vue だけ**（`isVuePreview`）。検出は .vue のタブを開いたとき（`EditorTab` の watch）で、起動時には聞かない
    - **確かに無いシェルでは、トグルを出して Preview の欄に入れ方の案内を出す**（`isVueInstall` → `components/editor/VuePreviewInstall.vue`）。検出の答えは `found` / `missing` / `unknown` の三値（`types::CommandProbe`）で、**`missing` はシェルが「コマンドが見つからない」と答えたときだけ**（POSIX は 127 だけ。Windows のシェルは `cmd /C` の非 0 で、見つからないときは 1。判定は `probe_command` の doc が正本）。時間切れ（冷えた WSL）で「無い」と言うと、入っている人に入れ直しを勧めて上書きさせる。聞いている途中はどちらにも入れない（トグルが一瞬出て消えるのを避ける）。DOM のプレビューの処理を外す判定は `ownPanePreview`（子 webview と案内の和）
    - **描画に失敗したら `force` で探し直す**（`VuePreview.vue` の `renderOnce`）。Rust は「見つかった」をプロセスの寿命ぶん覚えるので、Pike を動かしたまま vue-preview を消すと、そのままでは「コマンドが見つかりません」の失敗ページが出続ける。失敗の文面はシェルと言語で変わるので見分けず、失敗した回にだけ探し直す
    - 「入れる」は `stores/vuePreview.ts` の `install` がターミナルのタブで 1 行を流し、終わったら `force` で探し直す（ripgrep の `installRipgrep` と同じ形）。1 行は `lib/vuePreview.ts` の `vuePreviewInstallCommand`。GitHub の `releases/latest/download/<名前>` から取り、sha256 を照合してから置く。**置き場は sudo の要らない `~/.local/bin`（Windows のシェルは `%USERPROFILE%\.local\bin`）**で、Pike は起動時にそこを実在しなくても PATH に足す（`platform.md` の PATH の節）。ripgrep と違って `/usr/local/bin` にしなくてよいのは、vue-preview の検出と実行が `has_command` / `run_shell_line`（WSL は `WSL_EXTRA_PATH` を前置する）を通るため
    - **Windows のシェルは cmd・PowerShell・Git Bash のどれでも `powershell -EncodedCommand` の 1 行**（引用を持たないので打ち込む先を選ばない。`-Command "..."` だと、打ち込んだ先の PowerShell が `$` を先に展開する）。**スクリプトの中では cmdlet を使わず .NET を直に呼ぶ**: pwsh から `powershell.exe` を起こすと 7 の `PSModulePath` を継ぎ、`Get-FileHash` が読めずに落ちた（実測）
    - **ストアは「見つからない」も 60 秒覚える**（`gh` は覚えない）。検出が .vue を開くたびに撃たれるので、覚えないと入れていない大半の人が開くたびに `wsl.exe` を起こす
  - パスはシェルの行に埋めるので、引用は `ShellConfig::line_arg`（振り分けの隣。cmd では `%` と `"` を断る）
  - **プロジェクトのシェルで、SFC からいちばん近い `package.json` のディレクトリを cwd にして走らせる**（vue-preview の `--root`。探索は定義ジャンプの `findNearestUpward` で、今のプロジェクトのルートまで）。**プロジェクトのルートを使わないこと**: `app/` の下に Vue を置くリポジトリ（業務の sitter がそう）では、ルートに package.json が無くて描けない。node_modules がコンテナの中にしか無いプロジェクトでも、vue-preview がロックファイルから依存を自前のキャッシュへ入れて描く（vue-preview の REPORT V7）ので、**Pike は Docker を知らない**。その初回は 10〜30 秒かかるので、描画の時間切れは `RENDER_TIMEOUT`（300 秒）と長い
  - 描き直す契機は、前回の結果の `deps` と、SFC 自身・**まだ無い fixture（`<name>.preview.json`）と art ファイル（`<name>.art.vue`）と `vue-preview.config.json`**（無いファイルは `deps` に載らないので、作ったときに描き直せない。`affectsVuePreview`）
  - **variant と値の組（vue-preview 0.7、#628）は帯の select で選び、`--variant` / `--preset` で渡す。** 一覧は前回の結果の `variants`（Rust は `inputs` と同じく解釈せずに中継）と `inputs.presets`
    - **一覧が前回の出力に無ければ select を出さず、引数も渡さない。** 0.6 以前は知らない引数として描画ごと失敗する。タブが覚えていた選択を作り直した直後に渡して失敗したとき（一覧をまだ知らない）は、選択を捨てて描き直す（`renderOnce`。捨てないと一覧が届かず select も出ないので、外す手段が無くなる）
    - 値の組は「入力フォームの欄に入れる」形ではなく `--preset` にした（利用者の判断）。フォームの値（`--fixture`）は残り、その上に重なる
    - **選択（`VueChoice`）は `EditorTab` が持つ**（`vueChoice`。`previewMobile` と同じ寿命で、Edit に切り替えて `VuePreview` が外れても残す）。HTML のプレビューには渡さない（`vuePreviewModel` が空を返す）。Save As で `path` が変わったら `EditorTab` が捨てる（Edit のあいだの Save As も拾うため）
    - **`vueChoice` は `shallowRef`**（`ref` だと代入したオブジェクトが proxy に包まれて戻り、下の `picked` の同一性の比較が常に外れる）
    - **`VuePreview` の中では v-model の `choice` を読まず、`picked` を読む。** v-model は書いてもその場では値が変わらない（親が描き直して prop が届いてから）ので、選んだ直後の描画が前の選択で走る。書くのは `setChoice` で両方へ
    - **一覧から消えた名前は描いたあとで「選ばない」に戻す**（`reconcileChoice`）。vue-preview は無い名前を warning にして選ばないときと同じに描くので、描き直さない。warning の文面では見分けない。描いているあいだに選び直していたら直さない（そちらの描き直しが後に来る）
    - フォームの `options`（リテラルの union）のある props の欄は select にする。値は JSON の文字列で持ち（`InputField.options`）、今の値が一覧に無ければ末尾に足す（選び直すまで消さない）。型の表示は `tsType` を `types` より優先する
  - **描いているあいだの要求は 1 回に畳み、終わってから描き直す**（重ねると古い結果が後から届いて勝つ）。描いているあいだは前の結果を残し、帯に「描画中…」を出す。失敗は理由を子 webview の案内ページに出す（DOM の文言は子 webview の下に隠れる）
  - 案内のページの配色は `prefers-color-scheme` に合わせる（Pike のテーマの変数は別の文書に届かない）
  - **値を仮に入れるフォーム**：欄は vue-preview の `--json` の `inputs`（props と、描画中にテンプレートが参照した値）。Rust は `inputs` を**解釈せずに**中継する（`serde_json::Value`。欄の形を Rust に写すと、増えるたびに 2 か所を直すことになる）。欄の組み立てと入力の読み取りは `lib/vuePreview.ts` の `inputFields` / `fixtureFromFields`
    - 入れた値は `.pike/preview/<相対パスを 1 段にした名前>.json`（`pikeFixtureName`。置くのは `ensurePikeDir` 経由で、`.gitignore` も付く）。**リポジトリに入れない**のは、手で試す仮の値だから（共有したい値は SFC の隣の `<name>.preview.json` に書く）。置いてあるあいだは `--fixture` で渡し、隣の fixture より優先する
    - 欄の初期値は、入れた値、無ければ隣の fixture（`inputs.fixture`）。**今回参照されなかった値も欄に残す**（`v-if` で隠れた部分の値を入れ直させない）
    - 入力は JSON として読み、読めなければ文字列として扱う（引用符なしの `山田 太郎` を通すため）
    - **composable から受け取った値（`origin: "call"`）は畳んだ群に分ける**（`InputField.kind` の `call`）。`t` やストアや composable の関数は JSON で意味のある値を与えにくく、普通の値と並べると雑音になる（pike 自身の `ProjectSwitcher.vue` で `t` / `projectStore` / `onOpenDirectory` が並んだ。`useI18n()` の名前は vue-preview 0.5 から訳して返され、`inputs` に出なくなった）
    - 静的な初期値は `初期値 ""` の添え書きと入力欄のプレースホルダで出す（`= ""` の形は項目名の一部に見えた）
    - **一覧が届かなくてもフォームは開く**（入れた値だけの欄で）。入れた値のせいで描画が失敗し続けると `inputs` が届かないので、開けないと値を消す手段が無くなる
    - 全部の欄を空にして適用したら「消す」と同じ扱い（空の fixture を残すと、隣の fixture が使われなくなる）。消すのに失敗したら理由を出して状態は変えない（消えたように見せると、次に開いたとき黙って戻ってくる）
    - 表示は `VuePreviewForm.vue`、保存と描き直しは `VuePreview.vue`。`.pike/preview/` のパスは `lib/pikeDir.ts` の `pikeDirPath`（`ensurePikeDir` と共有）
- **Markdown フロントマター（#229）**: `lib/frontmatter.ts` の `detectFrontmatter` が範囲を返し、`lib/frontmatterParse.ts` の `parseFrontmatter` が `yaml` / `smol-toml` / `JSON.parse` で key/value に落とす。プレビュー（`buildMarkdownPreview` が `marked.parse` の前に本文を切り出して `<details>` の表を前置）とアウトライン（`extractors/markdown.ts` が `bodyFrom` より前の見出しを捨てる）で**範囲検出だけ**を共有する（描画経路がテキストと Lezer 構文木で別のため）
  - **ファイルを 2 つに割っているのはバンドルの都合**。`lib/outline/index.ts` が 18 個の extractor を静的 import で 1 チャンクに束ねるので、パーサを同居させると YAML/TOML パーサ（合わせて約 106KB）が Go や Rust のアウトラインにも載る。`frontmatter.ts` は依存ゼロを保つこと
  - **パース失敗は理由（`reason`）で返し、文言はプレビュー側で当てる**。`t()` をパーサに置くと、`not-mapping` だけ日本語で `yaml` クレート由来のメッセージは英語のまま、という食い違いになる
  - **切り離さないとフロントマターが `<h2>` に化ける**。CommonMark では水平線と setext 見出しが両方成立するとき setext が勝つので、開きの `---` が見出し本文、閉じの `---` がその下線になる。marked のバグではない。アウトラインでも Lezer が同じ判定で `SetextHeading2` を作る
  - **判定はファイル 1 行目のデリミタだけ**。フロントマターに仕様は無く（Jekyll 発祥の慣習で、CommonMark にも GFM にも規定がない）実装ごとに差があるので、文書の途中の `---` を拾わない線引きに寄せる。YAML `---` / TOML `+++` / JSON `{`（Hugo。フェンスが無いので波括弧の釣り合いで終端を決める）の 3 つ
  - 閉じデリミタが無ければフロントマター無しとして扱う。BOM は不可視のまま全オフセットをずらすので先に長さを測る
  - **パース失敗は握り潰さず生テキストを `<pre>` で出す**（黙って消すと本文が消えたようにしか見えない）。この場合だけ `<details>` を開いた状態で出す
  - 開閉状態は `frontmatterOpen`（**ref ではなく素の変数**）に持ち、`trackFrontmatterToggle` が描画のたびに DOM へ復元する。`previewHtml` は編集のたびに HTML を作り直すので DOM 側だけに置くと打鍵で閉じるが、reactive にすると開閉のクリックごとに `previewHtml` が無効化され、mermaid の再描画とローカル画像 1 枚につき 1 回の IPC 読みが走る
- **外部ドメインの画像（#239）**: README のバッジを出せるようにするためのドメイン単位のオプトイン。**CSP は広げない**（`img-src` は `'self' data: blob:` ＋マニュアル用の raw.githubusercontent.com のまま）。承認済みホストの画像だけ `remote_image_fetch` で取ってきて `data:` URL にする。承認は `settings` の `allowedImageHosts`（`pike:settings` に載るので同期・クロスウィンドウ broadcast の対象）
  - **CSP を `https:` まで広げる案は採らない**。CSP は文書単位なので、プレビューのために緩めると**SVG プレビューとマニュアル**まで一緒に壁を失う。代わりに `resolvePreviewImages` が**ローカル画像で既に使っている `data:` URL 化**に相乗りする（`fs_read_file_base64` の隣に `remote_image_fetch` を置いた形）
  - この分担だと**実際に遮断しているのは CSP で、フロントの処理は見た目だけ**になる。取りこぼした経路があっても壊れた画像が出るだけで、黙って通信が飛ぶことはない
  - **画像の解決はすべて `resolvePreviewImages` の 1 パス**（エディタと diff タブのプレビュー比較が共有）。ローカルと外部を分けると、同じ `<img>` を 2 回走査したうえに「どちらが後に src を書いたか」に依存する。読み込みは `Promise.all` で並列（遅いホストが隣の画像を待たせない）
  - **`srcset` と `<picture><source>` は落とす**。ブラウザは `src` より先にそちらを見るので、残すと解決した `src` が使われない。挿入後に落として構わない（CSP が既にリクエストを止めている）
  - 対象は `https:` だけ。`http:` はバックエンドが弾くので承認する意味がなく、チップも出さない
  - **ローカル画像の解決は `resolveLocalImage` の 3 つのガードで決まる（#241）**: 拡張子の判定の前に `?` / `#` 以降を落とす、`paths.ts` の `isEmbeddableImage`（＝`isImageFile` + svg）で見る、`/` で始まる src はプロジェクトルート起点にする。**`IMAGE_EXTS` に svg を足さないこと**（あれはタブの振り分け用で、`.svg` は EditorTab で開く仕様）。`<img>` の中の SVG はスクリプトも外部参照も走らない（secure static mode）ので、`.svg` タブ側のサニタイズは要らない
  - **取得結果はモジュールレベルでキャッシュする**（`lib/externalImages.ts`）。プレビューは打鍵のたびに作り直すので、無いとバッジを打鍵ごとに取りに行く。**失敗も覚える**（死んだ URL を同じ頻度で叩かないため）。チップのクリックが `retryRemoteImage` でその 1 件だけ忘れる
  - チップの文言は DOM に焼き込まれるので、再適用の watcher は許可リストと `locale` の 2 つ。**`previewHtml` は許可リストに依存させない**（依存させると承認のたびに mermaid の再描画とローカル画像 1 枚につき 1 回の IPC 読みが走る）
  - **許可は同期対象にしてある**: バッジのホストを信用したという判断はマシンに依存しない（`globalShell` 等のマシンローカル扱いとは別）
  - Rust 側のガードは https / **リダイレクト不追従** / `image/*` / 15 秒 / 8MB の 5 つ。**どのホストを許すかは持たない**（承認リストとダイアログはフロントの持ち物）。リダイレクトを追わないのはフロントの判定を意味あるものに保つため（追うと `img.shields.io` を許可したつもりが 302 で任意のホストへ飛べる＝承認したホストと応答するホストがずれる）。解決先アドレスの制限（loopback / RFC1918 / link-local）は**入れていない**: 社内の画像サーバーを指す README は実在するうえ、ホスト名を出したダイアログで承認させている。入れるなら解決したアドレスを接続に固定するところまでやらないと、リテラル IP を弾くだけで rebinding は通る。TLS プロバイダは updater と同じ ring を明示的に入れる（updater は自分がクライアントを組むときにしか入れないので、更新確認より先に画像を取ると provider 無しで落ちる）

## 画像ビューワと PDF
- 画像: `PreviewTab.vue`（base64 dataUrl を `<img>` 表示）。上部ツールバーで**表示専用**（ファイルは無変更）のビューワ操作を提供:
  - 拡大 / 縮小 / 100% / ウィンドウに合わせる（fit）、左右 90° 回転・左右反転
  - スクロールコンテナは flex 中央寄せを使わず**ステージ側 `margin: auto`** で中央寄せ（`align-items: center` だと画像がビューポートより大きいとき上端がスクロール領域外に押し出され到達不能になる）。スクロール領域は**回転後のバウンディングボックス**（`stageW`/`stageH` computed）が駆動
  - ズームは transform scale ではなく img の width/height で表現し、回転・反転は `translate(-50%,-50%) rotate() scaleX()` の transform で適用
  - `applyZoom` がズーム前後のスクロール比から `scrollLeft/Top` を補正し、カーソル（または中央）位置を固定。Ctrl+ホイールズーム / ドラッグでパン（`canPan` 時のみ、グローバル mousemove/mouseup は `onUnmounted` でも除去）/ ダブルクリックで fit⇔100%
  - キーボード（canvas に `tabindex="0"`）: `+`/`-` ズーム、`0`=100%、`f`=fit、`r`/`Shift+R`=回転。透過グリッド（チェッカーボード）背景の切替、画像実寸（W×H）表示。ツールバー文言は `preview.*` i18n（日英）
- PDF: `PdfTab.vue`（`<iframe src="data:application/pdf;base64,...">` による WebView2 内蔵レンダリング）
- ファイルツリー `openFile()` が拡張子で画像→PreviewTab / PDF→PdfTab / その他→EditorTab を振り分ける
