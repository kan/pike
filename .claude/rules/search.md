---
paths:
  - "src-tauri/src/search/**"
  - "src/stores/search.ts"
  - "src/components/panels/SearchPanel.vue"
  - "src/components/ToolNotice.vue"
  - "src/lib/editorPathJump.ts"
---

# 検索（rg / grep）実装ルール

検索パネル・置換・結果の書き出し・rg の検出と導入。実体は `src-tauri/src/search/`、
`src/stores/search.ts`、`src/components/panels/SearchPanel.vue`。エディタ側の規則は `editor.md`。

## パネルの開き方
- **`Ctrl+Shift+F` だけはトグルしない（#307）**。8 つのパネルアクションのうち**キーを持つのはこれだけ**で、「検索したい」という意思表示に対して閉じるのは答えになっていない。残り 7 つはパレット専用で、**キーボードからパネルを閉じる唯一の手段**なのでトグルのまま。アイコンのクリックもトグル
  - 遅延マウントのパネルへ意思を届ける形（ストアの合図）と、その受け取り方は `stores/search.ts` の `pendingOpen` の doc コメントが正本
  - **「開いたら常にフォーカス」にしないこと。** 開いているパネル（`stores/sidebar.ts` の `open`）は localStorage に残るので、検索を開いたまま終了すると次の起動でパネルが最初からマウントされる。そこでフォーカスを奪うとターミナルに打てない
  - **選択文字列は `useOutlineSource` の登録から取る**（専用のレジストリを足さない）。あそこに入っているのが「今見えているエディタ」であることは `OutlineSource.view` の doc が約束する。**ターミナルの選択は拾わない**（`terminal.getSelection()` はタブの中にしか無く、外から引く口が無い）
- **フォルダに絞る（#376）**: ファイルツリーの右クリック「このフォルダ内を検索」が `setScope` で範囲を置いてから `requestOpen` でパネルを開き、検索の起点（rg / grep に渡すパス）をそのフォルダにする。**`scope` は今の `activeRoot` の配下にあるときだけ効く**（`scopeRel`）ので、プロジェクトや worktree を切り替える経路ごとに消す約束が要らない。`clear()` では消さない（検索語を消したときにも呼ばれる）
  - **除外ディレクトリには出さない**。rg は `.gitignore` の判定で、起点に渡した `node_modules/vue` の中身を落とすことがある（その下の `dist` なら当たる）
  - **帯（「対象: …」）自体がファイルツリーへの入口（#407）**: 絞り込みも解除もあちらの右クリックにしか無いので、ツールチップで教えるだけにしない。**✕ は別のボタンのまま**（`<button>` は入れ子にできない）
    - **`revealFile` を直に呼ばないこと。** `openPanel('files')` のあとに呼ぶと、そのあとマウントされる `FileTreePanel` の `onMounted` が結果を潰す（`ensureInit()` が初回は `initTree` に落ちて展開と選択を捨て、続く `revealActiveFile()` が選択を今のエディタのファイルで上書きする）。依頼は `fileTree` ストアの `requestReveal` に置き、パネル側の `onMounted` が消化する（このパネルの `pendingOpen` と同じ作り）
- 結果クリックでエディタタブを開き、`initialLine` で該当行にジャンプ
- **配置は VSCode に寄せてある（#396）**: オプションのトグルは入力欄の**中**（右端）、含む /
  除外は「⋯」で開く 1 行ずつの欄、書き出しのボタンは件数の**隣**
  - **枠は入力欄ではなく `.search-field` が持つ。** `padding-right` を空けてトグルを絶対配置
    する形は採れない: PCRE2 のボタンは正規表現のときだけ出るので、空ける量が固定にならない
  - **「⋯」の開閉は覚えない。** パネルは `v-if` でマウントされるので、含む / 除外の値そのものが
    他のパネルへ移った時点で消える。開閉だけ覚えると、次に開いたときに空の欄が開きっぱなしに
    なるだけになる。畳んでいても指定が効いていることは「⋯」の色で示す
- **結果はファイルごとにまとめて出す（#440）**。設定の `searchResultView`（`grouped` が既定 / `list` は 1 件 1 行の grep の形）で、切り替えは件数の行の右端のボタン。設定画面に行は持たない
  - **rg には何も頼まない**（バックエンドは変えていない）。まとめるのは `lib/searchResults.ts` の `groupByFile` で、理由はあのファイルの doc が正本
  - **2 つの並べ方は同じテンプレートを通す**（`SearchPanel.vue` の `groups`）。行のマークアップ（置換のプレビューとボタン）を 2 通り持たない
  - 畳んだ状態は覚えない（捨てる契機は `SearchPanel.vue` の `collapsed` の doc）
- **rg / grep の表示はパネルの見出しのバッジだけ**（#376）。版はバッジのツールチップ
- 最大 500 件で打ち切り（`MAX_MATCHES`）、デバウンス 300ms

## バックエンドの検出と導入
- 初回利用時に `rg --version` で backend 判定、以降シェルごとにキャッシュして固定（入れ直したあとだけ `search_detect_backend` の `refresh` で捨てる）
- rg: `rg --json -F/-e --glob` でパース容易な出力。grep: `grep -rn --include/--exclude` でフォールバック
- rg サイドカーバンドル: `src-tauri/binaries/rg-{target}.exe` を `externalBin` でアプリに同梱
  - Windows プロジェクト: システム rg → バンドル版 rg → grep の順でフォールバック
  - WSL プロジェクト: WSL の rg → WSL の grep（バンドル版は Windows バイナリのため使用不可）
  - `scripts/download-rg.sh` でビルド前にダウンロード（バイナリは .gitignore）
- **rg の機能は版で決め打ちにせず、実物に聞く（#304）**: `parse_rg_version` が `rg --version` の出力から `RgCaps { version, semver, pcre2 }` を作り、`search_detect_backend` が**機能ごとの真偽値**にしてフロントへ返す。Windows は同梱のサイドカーなのでこのリポジトリが版を決めているが、**WSL では distro に入っているものが使われる**ので、14 系や pcre2 無しのビルドが普通にありうる
  - **版を見ての判定はフロントに持たせない。** パネルが受け取るのは「そのトグルを出してよいか」だけ。版を配って向こうで比べると、同じ知識が 2 箇所に散る。`version` は表示（バッジ）専用で、比較には `semver` を使う
  - 存在確認も `--version` が兼ねる（`which` / `where` を別に叩かない）。無ければ spawn が失敗するか、シェル越しなら非 0 で返る
  - **`+pcre2` を含むかで見る**（`features:` の行の位置ではなく）。機能の行を持たない版があるうえ、`-pcre2` を含む否定形にも当たらない
  - 同梱の rg と環境の rg は `SearchBackend::Rg { program, caps }` の**同じ腕**（分けると、機能を足すたびに 2 つの variant を同じように扱う `match` が増える）。呼び出し側は `as_rg() -> Option<(&str, &RgCaps)>` で 1 回だけ分解する。理由は `as_rg` の doc コメントが正本
  - **どちらを使うかは版で決める**（`prefer_newer`）。PATH 上のものと同梱のものを両方 probe して**新しいほう**を採り、同値なら利用者が入れたほうを残す。「入っているものを優先」だと古い rg を入れっぱなしのマシンで機能が減り、「同梱を優先」だと `brew upgrade` で新しくした人の意思と gitignore の修正を捨てる。代償は非 WSL での spawn が 2 回になることだが、シェル単位でキャッシュされるうえ起動時ではなく初回利用まで遅延する。**2 本は並べて走らせる**（#356。形と理由は `detect_backend` の doc が正本）
  - **フロントの検出もべき等**（`stores/shellProbe.ts` の `createShellProbe`）。検出済みのシェルなら何もしないので、呼ぶ側に「無効化」を持たせない（シェルを差し替える経路を足した人が無効化を忘れると、別の distro の rg の機能でトグルが出たままになる）
- **WSL の ripgrep の導入・更新の導線**（inotify-tools の #385 と同じ形。`stores/search.ts` の `ripgrepNotice` / `offerRipgrep` / `installRipgrep`）。無い（grep に落ちた）か 13 以前（`RgCaps::outdated`）なら、シェルの導入単位ごとに 1 度だけ聞き、以後はパネルの帯にボタンを残す。**WSL だけ**（Windows と macOS は同梱の rg と比べて新しいほうを使う）
  - **apt を使わない**。Ubuntu 22.04 の apt は 13 を入れるので、入れた直後に「古い」側へ回る。公式リリースの musl の tar.gz を sha256 で照合し、`/usr/local/bin` に `sudo install` する（`INSTALL_RIPGREP`）。**置き場を `~/.local/bin` にしないこと**: 検出と検索は `wsl.exe -e rg` で起こすので distro の既定の PATH しか見ず、`~/.local/bin` は入らない。`/usr/local/bin` はそこで `/usr/bin` より前にある
  - **勧めるのは rg が確かに無いときだけ**（`SearchBackendInfo.rg_missing`。Rust の `Probe` が「起こせたが無い」と「時間切れ・起こせない」を分ける）。冷えた WSL の時間切れでも grep に落ちるので、`backend === 'grep'` で見ると入っている人に sudo の導入を持ちかける。**分からなかった grep は `UNCERTAIN_TTL`（60 秒）だけ覚える**（`SearchBackend::expired`）。ずっと覚えると冷えた起動の 1 回がプロセスの寿命ぶん残り、覚えないと WSL が遅いあいだ検索のたびに探し直す
  - **「一度だけ聞く」の段取りは `useConfirmDialog.ts` の `askOnce`**（inotify-tools と共有）。他のダイアログへの譲り方、置き換えられたとき（`displaced`、#342）に記録しないこと、記録を答えのあとに書くことはあそこが持つ。**写さないこと**（写すと、どれかの写しで `displaced` の扱いが抜ける）
  - **帯が出ているあいだは、パネルを開くたびに検出をやり直す**（`detectBackend` が `force` で聞く＝Rust の `refresh` で覚えた答えを捨てる）。Pike の導線を通さずに入れた rg を再起動せずに拾うため。**正常な環境では聞き直さない**
  - 帯の見た目は `components/ToolNotice.vue`（ファイル監視の帯と共有）。文面とボタンの文言はストア（`ripgrepNoticeText` / `ripgrepActionLabel`）
  - 13 を境にしたのは、14 は 24.04 の apt が配る版で、置換も動く（`attach_replacements`）ため
- **rg はインデックスを持たない（#356）。だから「起動時に作らせておく」対象が無い。**
  `--help` にキャッシュ／インデックスのフラグも無い純粋なストリーミング検索器で、毎回
  ディレクトリを歩いてファイルを読む
  - **2 回目の検索が速いのは OS のファイルキャッシュ**（Windows の NTFS でも 1 桁以上縮む）
  - **温めるには本文まで読む必要があり、それは検索 1 回ぶんの費用そのもの。** ディレクトリを
    歩くだけでは足りない（`rg --files` で歩いた**あと**でも最初の全文検索は遅いままだった）。
    **だから起動時のバックグラウンド温めは入れていない**: 検索しない人にも全リポジトリ読みを
    払わせることになり、「軽さ最優先」と「起動時に外部プロセスを足さない」（`os-integration.md`）の両方に反する
  - **Pike の検索は素の rg より軽いことがある。** `MAX_MATCHES`=500 で `spawn_capped_lines` が
    子を止める（#257）ので、よく当たる語では全部は読まない。キャッシュの差が効くのは**ヒットの少ない
    語**（そこは最後まで読む）
  - **macOS の初回 exec（Gatekeeper）の上乗せは検出の `rg --version` が先に払う**。詳細は
    `detect_backend` の doc

## 検索の指定
- **検索の指定は `SearchOptions` の 1 引数**（#304）。位置引数に戻すと、トグルを足すたびに Rust・IPC ラッパー・ストア・パネルの 4 箇所で位置を合わせることになる
- **大文字小文字の既定は「区別しない」**（`-i`）。VS Code の検索と同じで、`Aa` を押したときだけ区別する
- `-w`（単語単位）は rg と grep の両方にある。**`-P`（PCRE2）は rg だけ**: grep の `-P` は GNU 限定で macOS の BSD grep に無い
- **`-P` は正規表現のときだけ渡す。** `-F` と併せてもエラーにはならないが、メタ文字を持たない検索に別のエンジンを使わせるだけになる
- **プロセスの実行が `run` 系を通らない唯一の経路（#257）**: `types.rs` の `spawn_capped_lines` が stdout を 1 行ずつ読み、上限に達したらパイプを閉じて子を止める。`run` 系は出力を全部メモリに溜めてから返すので、「大量に出るが先頭しか要らない」検索では作らせたものの大半を捨てることになる（よく当たる語で約 10 倍の差）。rg には**全体**の件数上限にあたるフラグが無い（`--max-count` はファイルごと）ので、受け取る側で止めるしかない
  - **止め方はパイプを閉じること**。`kill` も撃つが、WSL では `wsl.exe` を殺してもディストロの中の rg には届かない
  - **stderr は別スレッドで吸う**。読まずに置くと、エラーを大量に出すコマンドがパイプを埋めたところで止まる
  - `search/mod.rs` に残るのは引数の組み立てと 1 行ごとのパーサ（`parse_rg_line` / `parse_grep_line`）。**打ち切ったかは件数から導く**（上限で止まるので `items.len() >= cap` と同値）
  - `list_project_files`（`--files` / `find`、`MAX_FILES`=10,000。QuickOpen 用）も同じ経路

## 置換（#401）
- **置換はプレビューと適用の両方を持つ。** rg なら版を問わず出し、grep では開閉のボタン（▸）ごと出さない
- **rg 14 以前は `-r` を `--json` で黙って無視する**（ripgrep #1872。`RgCaps::json_replacement`）。WSL の distro に apt で入る rg は 14 系が普通なので、切り捨てると WSL では実質使えない。そこでは `-o --column -r` をもう 1 本並べて走らせ、同じ行の一致へ出てきた順に対応付ける（`attach_replacements`）。**あちらの列番号は置換後の行での位置**なので、ずれを足して検算し、合わない行は置換の対象から外す。`--crlf` を付けると素の出力の改行も CRLF になる（`parse_plain_replacement` が落とす）
- **置換後の行は rg に作らせる**（`SearchOptions.replacement` → `-r`）。`submatches[]` の `replacement` と位置から `build_replace` が行を組み、プレビュー用の位置を **UTF-16** に直して返す（`LineReplace`）。フロントで JS の正規表現を使って組み立てると、`$1` の展開もエスケープも別の言語の規則になるので、プレビューと実際にマッチしたものがずれる。**`lines.text` は置換前のまま**（rg 15.2.0 と 16.0.0 で確認）
- **正規表現でない検索では `$` を `$$` にして渡す**（`rg_replacement`）。rg は `-F` でも置換文字列の `$` を展開する
- **rg には常に `--crlf` を渡す**（検索も含む）。無いと rg は `\r` を普通の文字として扱い、`foo$` が CRLF の行に当たらず、`(bar.*)` の置換はキャプチャに `\r` を持ち込んで行の途中に書く。`\s` や否定の文字クラスは `--crlf` でも `\r` に当たるので、`build_replace` は位置を本文の長さで切る。改行の分け方は `split_eol` の 1 つで、プレビューと適用が共有する
- **書くのは `search_replace_apply`**（Rust）。rg のバイト位置で直に書かず、**行が検索したときのままか（`from`＝`content`）を比べてから行ごと差し替える**（`apply_line_edits`）。検索から押すまでのあいだにエージェントが書いた行は飛ばして件数だけ返す。改行（LF / CRLF）と UTF-8 の BOM はファイルのものを残す（rg は BOM を落として返すので、1 行目は外して比べる）
- **UTF-8 として読めないファイルは触らない**（`NotUtf8`）。rg は UTF-16 を変換して読むので一致はするが、書き戻す手段が無い
- **エディタで未保存のファイルはフロントが除く**（`dirtyPathKeys`。判定は `types/tab.ts` の `isUnsavedEditor`。保持中の別プロジェクトのタブも見るので `tabs` を読む）。書くと外部変更の警告が出るだけで、そのまま保存すれば置換が消える
- **「すべて置換」はパネルの結果を使わない**（ファイルごと 20 件・全体 500 件で切ってある）。書き出しと同じ上限（`EXTRACT_MAX_MATCHES`）で検索し直してから件数を見せて確かめ、書いたあとも検索し直す。**条件はパネルが今の入力から渡す**（`replaceAll(options)`）: `lastOptions` はデバウンスの最中だと 1 つ前の置換文字列のまま
- 行ごとの置換は検索し直さず、その行を一覧から外すだけ（押していくたびにプロジェクト全体の rg を回さない）
- **WSL では 1 ファイルにつき `wsl.exe` を 3 本起こす**（`read_raw_bytes` の stat と cat、書き込み）。`REPLACE_WORKERS` 本で並べているが、数百ファイルの置換では数十秒かかる。重さが問題になったら、読みを 1 本のスクリプトに束ねる
- **ファイル単位の差分プレビュー（VS Code の diff エディタ）は作っていない**: diff タブは git の差分を取り直す仕組み（`staleAt` / `refreshFromDisk`）と結び付いているので、合成した差分を載せると fs watcher の取り直しで中身が git の差分に化ける

## 結果をタブで開く（#376）
- `extractToTab` が同じ指定で `extract: true` を付けて検索し直し（上限 `EXTRACT_MAX_MATCHES`=10,000・ファイルごとの制限なし）、無題のエディタタブに書く（パスはルート相対）。**書式はパネルの並べ方に従う**（#440。`formatExtractBody`）: grep の形（`パス:行: 内容`）か、パスの行の下に字下げした `行: 内容` を並べる形。パネルの結果をそのまま使わないのは、パネルの上限（500 件・ファイルごと 20 件）が「目で追える量」のためのもので、書き出しは grep の代わりだから
- タブの `パス:行` は `lib/editorPathJump.ts` が `Ctrl+Click` / F12 で開く（タグジャンプ）。**判定はターミナルと同じ `findPathLinks`**（規則が 2 つあると、片方でだけ押せる）。**定義ジャンプより先に置き**、押した位置にパスが無ければ譲る。ファイルを持たないタブ（無題）にも入れる
  - **まとめた形は `lib/searchResults.ts` の `headingTargetAt` が読む**（#440。当たる条件はあの関数の doc）。`formatExtractBody` と対なので、書式を変えるときは両方直す
  - **拾うのは行頭の、行番号付きの `パス:行` だけ**（grep の形）。行の途中まで拾うと `import Foo from './Foo.vue'` を定義ジャンプから横取りし、しかもファイルの場所ではなくルート基準で開く
