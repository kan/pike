---
paths:
  - "src-tauri/src/git/**"
  - "src-tauri/src/ssh_agent.rs"
  - "src/stores/git.ts"
  - "src/stores/worktree.ts"
  - "src/lib/worktreeCreate.ts"
  - "src/components/CreateWorktreeDialog.vue"
  - "src/types/git.ts"
  - "src/components/panels/GitPanel.vue"
  - "src/components/panels/GitErrorBlock.vue"
  - "src/lib/git*.ts"
  - "src/lib/editorConflict.ts"
  - "src/lib/editorGitGutter.ts"
  - "src/lib/popupPosition.ts"
  - "src/composables/useAnchoredPopup.ts"
---

# Git 実装ルール

`git` CLI ブリッジ（`git2` クレートは使わない）と worktree 連動。
実体は `src-tauri/src/git/mod.rs`、`src/stores/git.ts`、`src/stores/worktree.ts`、`src/components/panels/GitPanel.vue`、`src/lib/editorConflict.ts`。
diff タブは `git-diff.md`、ブランチグラフとコミットタブは `git-graph.md`。

## Git 統合
- `git` CLI 経由（WSL / Windows / macOS のいずれでも動く）。`git2` クレートは使わない
- Rust 側は `types.rs` の `git_args` が引数（`-c core.quotePath=false` と `-C <root>`）を組み、`ShellConfig::run*` が ShellConfig に応じて `wsl.exe git` / `git` を起動する（`git/mod.rs` の `run_git` / `run_git_network` / `run_git_raw_stdout` がその入口）。WSL で複数の git 呼び出しを 1 回の spawn にまとめる経路だけ、argv ではなく bash 行を組む `git_bash_prefix` を使う
- ステータスバーにブランチ名+ダーティ表示、クリックでブランチ切替
- ブランチ切替ドロップダウンのリモートブランチ対応（#197）: `git_branch_list` は `for-each-ref --format=%(refname) refs/heads refs/remotes` で `GitBranches { local, remote }` を返す（`<remote>/HEAD` は symbolic ref なので除外）。リモートは**ローカルに同名が無いものだけ**を「リモートブランチ」見出し配下に出し、選択で `git_checkout_track`（`git checkout --track origin/foo`）で追跡ローカルブランチを作って切替。ローカル名は git に決めさせる（`localBranchName` は表示判定専用のヘルパーで、リモート名にスラッシュを含む稀なケースでも checkout 側は壊れない）。既にローカルがある場合は `--track` が失敗するので `gitCheckout` にフォールバック。ドロップダウンを開くと `refreshRemoteBranches` が**既存の throttled `fetchInBackground`（60 秒間隔・focus 必須）**を再利用して fetch → 一覧再読込（開くたびに通信しない）。一覧は cached refs で即表示し、fetch は待たない。QuickOpen の `!` モードはローカルのみ
- **ブランチと worktree のメニューは、一覧の取得を待たずに開く（#794）**。取得を待ってから開くと、参照の多いリポジトリや WSL で「押せたか分からない」時間ができる。前に取得した一覧があればそれを出し、取得が終わったら差し替える
  - **一覧が今のリポジトリのものかを、ストアが鍵で確かめて出す**（`gitStore.branches` / `branchesLoaded` はプロジェクトの id と `activeRoot`、`worktreeStore.listed` はプロジェクトの id と root）。「取得中」と「ブランチが無い」はこれで見分ける。`branchesLoaded` が偽のときに `branches` の空を「無い」と読まないこと
  - 描く行はローカルとリモートそれぞれ `MAX_BRANCH_ROWS`（`StatusBar.vue`）まで。超えたぶんは件数だけ出し、絞り込みは全件に効く
  - 開いたままプロジェクトや worktree が替わったら閉じる（一覧を取り直す者がいない）
- **ブランチの切り替えの入口は `gitStore.checkoutBranch` の 1 つ（#483）**。ステータスバーのセレクターと QuickOpen の `!` が通る。**入口を足すときも `gitCheckout` を直に呼ばない**（下の worktree の判定と失敗の知らせが抜ける）
  - **別の worktree が使っているブランチなら checkout せず、その worktree へ移る**（`worktreeStore.worktreeUsingBranch` → `setActiveWorktree`）。git は同じブランチを 2 つの worktree で checkout させず `is already used by worktree at '…'` で失敗する。セレクターはその行に worktree の名前を出す。セレクターを開くときと QuickOpen の `!` に入るときに worktree の一覧を読み直す（判定は一覧を見るので、古いと移らずに checkout が失敗する。**待たない**: `git worktree list` は WSL で遅い）。**別のプロジェクトの一覧では答えない**（`listedFor`。切り替え直後は前の一覧が残る）。要修復の worktree では `setActiveWorktree` が修復を案内するだけで `false` を返すので、「切り替えました」は出さない
  - **失敗はステータスバーにも出す**（`notifyCheckoutFailed`。原文は出さず、`classifyGitError` で見分けた概要と Git パネルへの案内だけ。知らせは 1 行で 480px を超えると切れるので、案内を先に置く。全文はツールチップ）。帯（`setFailure`）にも積む。セレクターを使う人はパネルを閉じていることが多く、帯だけだと「数秒後に元のブランチのまま」にしか見えない。通知は `runAction` の `onFail` で足す（`runAction` の後始末を写さない）
  - 一覧が古いと checkout まで進んで失敗するので、`gitErrors.ts` にも `branchInWorktree` を置いてある（新旧 2 つの文面）
- Git パネル: ステージング/アンステージ、コミット、push/pull/refresh、コミットツリー展開
- **porcelain v2 の `2 ` 行（リネーム / コピー）はフィールドが 1 つ多い（#306）**。`1 ` が
  `<XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>` の 9 個なのに対し、`2 ` はそのあいだに
  スコア（`R100` / `C75`）が入って 10 個で、最後が `<path><TAB><origPath>`（**新しい名前が先**）。
  `splitn(9)` で分けると 9 個目に「スコア + 空白 + パス」がまるごと残り、`R100 new.md` がファイル名になる
  - 誤ると**静かに壊れる**: 存在しない名前がパネルに並び、`git diff -- "R100 new.md"` が exit 0 の
    無出力を返すので空の diff タブが黙って開く。アンステージも exit 0 で何もしない
  - **アンステージは両方の名前を渡す。** 新しい名前だけを `git reset` すると、元の名前が
    「削除」としてステージに残り、新しいほうが untracked になる（実測）
  - `git show --pretty= --name-status` 側（`git_show_files`）は別の形（`R100\told\tnew`）で、
    **元の名前が先**（porcelain v2 の `2 ` 行とは逆）。`u ` 行はリネームを伴わないので 11 個で固定
- **リネームした差分は、片側だけの pathspec では出ない（#306）**。`git diff -- <新しい名前>` の
  ように絞ると git はリネーム検出を諦め、**名前を変えただけのファイルが「新規追加」として
  全行出る**。持っている情報が違うので、経路ごとに違う手を使う
  - 作業ツリー / index（`git_diff`）: `GitFileChange.origPath`（`parse_status` が拾う元の名前）を
    **pathspec にもう 1 つ足す**。作業ツリー側に元の名前はもう無いが、一致しない pathspec は
    無視されるだけなので、staged かどうかで分けない
  - コミット（`git_diff_commit`）: 元の名前を知らない呼び出し元（履歴タブ）があるので
    `git log --follow -p` で追う。親を持たない最初のコミットもそのまま扱える
    - **`--format=%H` を付けて、要求したコミットのものか確かめる**（`commit_patch`）。`git log` は
      pathspec に一致しないコミットを飛ばして遡るので、「そのコミットはこのパスを触っていない」
      場合に**祖先の差分**が返る（実測）
    - **`--no-show-signature` は `git log` を叩く 4 箇所すべてに要る**（`NO_SHOW_SIGNATURE`）。
      `log.showSignature=true` を設定していると、`git log` は検証結果を**標準出力の
      `--format` より前**に出すので、位置で読む側（`parse_log` / `parse_log_simple` /
      `commit_patch`）が丸ごと外れ、履歴もコミットの差分も空になる。`git diff` は影響を
      受けないぶん気付きにくい
    - **マージコミットだけは第 1 親との差分**。パスを絞った `git log` はマージを
      素通りして祖先へ遡るので、上の確認で弾かれて空になる。リネーム検出は効かない
      - **代償は、マージのファイルを開いたときだけ spawn が 2 回になること**（1 回目が作った
        祖先のパッチは丸ごと捨てる）。呼び出し元が親の数を知っていれば先に振り分けられるが、
        3 つのうち 2 つ（履歴タブ・アウトラインの履歴）が読む `git_log_file` の書式に `%P` が
        無く、そこへ通す配線のほうが高くつくので採っていない
      - **失敗を空に潰さないこと。** 「変更なし」と出して終わると「静かに壊れる」形になる。
        `~1` を持たない最初のコミットだけ `--root` で拾う
  - リネームが hunk を持たない場合の表示は `git-diff.md`
- 非 git リポジトリ対応（#156）: `git status` がエラーの時、`git_is_repo`（`git rev-parse --is-inside-work-tree`、非 repo でも Err にせず `false` を返す）で「リポジトリじゃない」を切り分け、`gitStore.isRepo=false` にして生の git エラーを出さない。GitPanel は専用ビュー（メッセージ + 「リポジトリを初期化」ボタン → `git_init`）を表示（VSCode 風）。init 後は status/log/remote を再読込
- コンフリクト（unmerged）表示: `parse_status` が porcelain v2 の `u ` 行をパースし `GitStatusResult.conflicted`（status は XY コード `UU`/`AA` 等）に格納。GitPanel 最上部の専用「Conflicts」セクションでパスを赤字（`--danger`）表示、クリックで作業ツリーのファイルをエディタで開く。SideBar の Git バッジ件数に conflicted を加算し、コンフリクト時は danger（赤）バッジ。エディタは `lib/editorConflict.ts`（CodeMirror ViewPlugin）でマーカー行（`<<<<<<<`/`|||||||`/`=======`/`>>>>>>>`）と各セクション本文を色分けハイライト（半透明オーバーレイで両テーマ対応）
- **エディタ上のコンフリクト解消（#223）**: 同じ `editorConflict.ts` に、各領域の上へブロック widget のボタン列（ours / theirs / 両方）と、`showPanel` の上部バー（件数＋ファイル全体の一括適用）がある
  - **パースは `StateField<Conflict[]>` に 1 回だけ**（`editorGitGutter.ts` の `diffField` と同じ形）。decoration・パネルの出し入れ・パネルの中身・widget が全部これを読む。この拡張は**全エディタタブに常時入っている**ので、素朴に書くと打鍵ごとに全行走査が 4 周する（コンフリクトの無いファイルでも）。走査は `doc.iterLines()` の 1 パスで、行ごとの `doc.line(i)`（木を毎回降りる）は使わない
  - `Conflict.lines` が領域内の全行と色分け種別を持つので、**decoration の構築はドキュメント全行ではなくコンフリクト行数に比例する**
  - **ボタンのラベルはマーカー行から取る**（`<<<<<<< HEAD` → 「HEAD を採用」）。無ければ「現在の変更を採用」に落とす
  - **diff3（`|||||||` あり）では ours の終端が `=======` ではなく base マーカー**。base セクションはどちらの側でもない
  - 置換は 1 トランザクションにまとめる（一括適用も `Ctrl+Z` 一回で戻る）。片側が空のときは直前の改行ごと消す（残すと空行が残る）
  - **保存もステージもしない**。`Ctrl+S` と Git パネルの担当のままにして、解消 → 保存 → ステージ → #222 の「続行」という既存の流れに乗せる
  - **ステージの導線は Conflicts セクションにある**（各行の Check ボタンと見出しの「すべて解決済みに」）。porcelain v2 の `u ` 行は `conflicted` にしか入らず、コンフリクト中のファイルは Unstaged 一覧に出ないため、ここが無いと Pike からステージできない（作業ツリーのマーカーを消しても index は unmerged のままで、`git add` するまで一覧に残り続ける）。マーカーが残っているファイルは `fs_read_file` で見て名前を挙げて確認する（そのままステージするとマーカーごとコミットされる）
  - 未完成の領域（`<<<<<<<` はあるが `>>>>>>>` がまだ無い＝編集中）は色分けだけして**ボタンを出さない**。丸ごと書き換えられる領域だけが対象
  - **読み取り専用の判定は `EditorState.readOnly`**。`EditorView.editable` は Pike が一度も設定しない別 facet（既定 true）なので、あれを見てもガードにならない
  - `WidgetType.eq` はオフセットを比較しない（上を編集するたびに全部の行がずれて、下の widget が毎打鍵で作り直される）。index とラベルだけを見て、クリック時に `conflictField` から現在の領域を読み直す
  - **ラベルは DOM 構築時に焼き込まれる**ので、UI 言語の切替に追随させるため `EditorTab.vue` が `conflictCompartment` で再登録する（他の設定と同じ compartment の流儀）
- **ファイルの右クリックメニュー（#309）**: 1 枚のメニューを CHANGES の staged / unstaged、
  Conflicts、コミット配下の 4 か所で共有し、`fileCtx.section` で出し分ける。**出せない項目は
  無効化ではなく出さない**（他のメニューと同じ流儀）
  - **操作の実体は行のホバーボタンと同じ関数を呼ぶ**（`discardFile` / `unstageFile` /
    `markResolved`）。untracked の破棄が `git checkout` ではなくファイル削除になること、
    ステージ済みの新規追加を外すときの確認、リネームの両方の名前を外すこと（#306）は、どれも
    そちらが持っている分岐で、メニュー側で書き直すと同じ分岐が 2 か所に散る
  - **コンフリクト中の行では「差分を開く」を出さない**。unmerged なパスに `git diff` を撃つと
    combined diff が返り、`diffParser.ts` が読めない。解消はエディタでやるもの（#223）なので、
    開く先は作業ツリーのファイルだけにする
  - **`.gitignore` に追加は untracked の行だけ**。追跡済みのファイルを書いても git は追跡を
    やめないので、出すと「押しても何も起きない項目」になる。`.git/info/exclude` を採らないのは、
    あれが手元だけの除外で、コミットして共有する側とは用途が違うため
    - **書く先は `activeRoot` 直下で、「リポジトリルート」ではない**。リポジトリのサブ
      ディレクトリをプロジェクトとして開いていれば、そのディレクトリの `.gitignore` に書く。
      git が返すパスも `-C <activeRoot>` からの相対なので、これで揃う（`git -C subdir status
      --porcelain=v2` が `deep/z.txt` を返すことを実測で確認）。worktree を切り替えている
      あいだはその worktree が基準
    - **1 行の作り方（ルート固定の `/` 前置・glob のエスケープ）と重複の判定は
      `lib/gitignore.ts` が正本**。あそこは純粋な計算だけで、IPC と再読込は
      `ctxAddToGitignore` の担当（`diffExpand.ts` と `DiffTab.vue` と同じ分け方）。
      理由はあのファイルの doc コメントを読むこと
  - パスの組み立ては `workingPath`（git は常に `/` を返すので `joinPath` でシェルの区切りへ
    揃える）。**素の文字列連結に戻さないこと**: 混ざった区切りのパスは fs watcher のイベント
    （完全一致で比べる）と噛み合わない
- **CHANGES のツリー表示（#747）**: ステージ済みと未ステージの一覧は、`lib/changeTree.ts` がパスから組んだツリーで描く（既定）。見出しのボタンでパスの一覧と切り替え、2 つの区画で 1 つの切り替えを共有する。覚えるのは `pike:git-changes-view`（マシンローカル。履歴の表示と同じ扱いで同期しない）
  - **フラット表示も同じ行の形（`ChangeTreeRow`）にそろえる**（`changeRows`）。ファイルの行のテンプレートを 1 つにしておき、操作の関数（#309）を 2 か所に写さない
  - **区切りは `/` だけ**（git は Windows のシェルでも `/` で返す）。リネームは新しい名前（`path`）の側に置く。子がディレクトリ 1 つだけのディレクトリは 1 行に畳み、開閉の鍵は畳んだ先のパス
  - **ディレクトリの行の操作は、見出しの「すべてステージ / アンステージ」と同じ関数を配下のファイルに撃つ**（`stageFiles` / `unstageFiles`）。ファイルの行の `unstageFile` は通さない: ステージ済みの新規ファイルを外すときにディスクから消す確認を出す関数で、まとめて撃つと確認が配下のファイルの数だけ並ぶ
  - **ディレクトリの行に破棄と右クリックメニューは置かない**（初版の判断）。配下の追跡されていないファイルの削除と追跡済みの checkout が混ざり、確認 1 回で済ませるには重い
  - **開閉の状態は区画ごとにメモリだけで持つ**（`collapsedDirs`）。同じディレクトリが両方の区画に出るので、鍵をパスだけにすると片方を閉じたらもう片方も閉じる。変更の顔ぶれは入れ替わるので覚えない
  - 対象は Staged / Unstaged と、下の未 push の区画（#758）。Conflicts とコミット配下のファイル一覧はパスの一覧のまま
- **未 push の区画（#758）**: 比べる先（上流、無ければ `origin/HEAD`）と範囲（分岐点 → HEAD）の決め方は Rust の `git_unpushed_files` の doc が正本。取り直す契機は `stores/git.ts` の `unpushedKey` の doc
  - **差分は分岐点と、取った時点の HEAD の sha で開く**（`git_diff_range`。`DiffTab.baseRev` と `commitHash` の組）。開いたあとに HEAD が動いても中身は変えない（コミットの差分と同じで、fs watcher の追従の対象外）。リネームは `origPath` も pathspec に足す（#306）
  - **行は表示と差分を開くだけ。** index を動かす操作は出さない（コミット済みのもの）。右クリックの「ファイルを開く」は作業ツリーのファイルで、削除した行には出さない
  - **fetch はしない**。最後に取った remote-tracking ブランチと比べる（ツールチップにそう書いてある）
- **途中停止した操作の検出と再開（#222）**: `GitStatusResult.operation`（`GitOperation { kind, branch, step, total, stop, stoppedSha, stoppedSubject }`）を `git_status` の中で埋め、GitPanel 最上部にバナー＋続行 / 中止ボタンを出す。別コマンドにしないのは、10 秒ポーリング・StatusBar・worktree ストアが既に `git_status` を通っているため（2 つに分けると「競合あり」と「操作なし」が食い違いうる）。探索の失敗は握り潰す（`operation` のせいで status が Err になってはいけない）
  - **検出を条件で間引かない**: 「HEAD が detached、または競合あり」のときだけ探索する案は**素の `git pull`（マージ）の停止を丸ごと取りこぼす**。実測で、マージ競合停止は `# branch.head` が `main` のままで、署名失敗のマージに至っては競合 0・detached でない・`MERGE_HEAD` だけが痕跡という状態になる。代わりに探索を `git status` と同じ 1 往復に畳んである（WSL は `remote_urls_wsl` と同じ「`bash -c` で複数の git 呼び出しを 1 回の `wsl.exe` にまとめる」手口。定常コストは 1 spawn）
  - 状態ファイルは gitdir 配下にあるので、`git rev-parse --absolute-git-dir` 1 回で `.git` がファイルの linked worktree も通る。ただし **Windows 側は `<root>/.git` がディレクトリなら rev-parse を省く**（通常のリポジトリはこれで当たり、プロセス起動が 1 回で済む。WSL 側は既に同じ spawn の中なので分岐しない）。**パスのキャッシュは持たない**（ステートレス方針）
  - **存在判定に `fs::batch_read_files` を使わない**: あれは中身を trim して空を `None` に潰すため、`message` が「空」なのか「無い」のか区別できない。`commit-failed` の判定はそこに乗っている。WSL 側は `exists FS content` のレコードを `OP_STATE_FILES` の順で返す（`remote_urls_wsl` と同じ位置対応。名前は流さない）
  - `OP_STATE_FILES` は `(パス, 内容を読むか)` の表。ほとんどは「git が書いたか」だけが信号なので `cat` しない。とくに `BISECT_LOG` は bisect の 1 ステップごとに増えるため、読むと 10 秒ごとに全文がパイプを渡る
  - **どの種別にボタンを出すかは Rust が `can_continue` で返す**（`am` はメールボックス、`bisect` は good/bad が要るので対象外）。フロントの定数にすると、種別を増やしたときに更新漏れが型エラーにならず無言でボタンが消える
  - **`rebase-merge/interactive` は `-i` の判別に使えない**（素の `git rebase` でも作られる。実測）。rebase / am の区別は `rebase-apply/applying` の有無
  - `stop` の分類: 競合あり → `conflict`（`.git` から再導出せず、パース済みの `conflicted` を使う）/ rebase かつ競合なしかつ `message` も `stopped-sha` も無い → `commit-failed` / それ以外 → `stopped`。**マージ系に `commit-failed` の特別扱いは要らない**（`git merge --continue` が `MERGE_MSG` でコミットし直すので、署名失敗でも通常の続行で復帰する。実測）
  - **復帰コマンドはターミナルタブで走らせる**（`runCommandTab`、`cwd=activeRoot`・`keepOnError: true`・`onExit` で status/log 再取得）。`git rebase --continue` は `$EDITOR` を開き、署名は 1Password の承認ダイアログを伴い、バックエンドの git 呼び出しは TTY 無し・stdout 破棄・30 秒タイムアウトでどれも通らない。`--abort` も同じ経路（失敗しうるものをバックエンドに回すと、生の stderr がパネルを潰す）
  - **コンフリクトが残っている間は「続行」を押せない**（`conflicted` が非空なら disable ＋ ツールチップ、store 側にも同じガード）。どの `--continue` も未 merge のパスがあると `You must edit all merge conflicts and then mark them as resolved using git add` で即座に拒否するので、押せるようにしておくとユーザーをそのエラーに突き当てるだけになる
  - **コマンドの連結は `types/tab.ts` の `chainOnSuccess` を通す**: **Windows PowerShell 5 には `&&` が無く**（パースエラー。pwsh 7 / cmd / bash 系にはある）、`;` は失敗しても次を走らせてしまうので、あのシェルだけ `; if ($LASTEXITCODE -eq 0) { … }` に落とす。復帰は「コミットし直してから続行」の 2 段なので、コミットが再び失敗したら続行してはいけない
  - **`git commit -C <SHA>` の誤爆ガード**: SHA は `rebase-merge/done` の**末尾行**から取る（競合停止では todo が空になるため、todo の先頭行は当てにできない。両方の停止で実測）。`done` は追記書き込みなので末尾行が不完全なことがあり、`pick`/`reword`/`edit`/`squash`/`fixup` で始まり SHA が hex であることを確認する。`exec` / `break` の停止ではコミットは既に成功しているので**ボタンを出さない**（出すと他コミットの author・日時・メッセージを被せた偽コミットを黙って作る）。押下時は確認ダイアログに SHA・件名・実行コマンドを出す
- `git_pull` だけ失敗時に stdout も返す（`CONFLICT (content): …` は stdout 側で、共通の `stdout_on_success` は stderr しか残さない）。`stdout_on_success` 自体は触らない（全 git コマンドのエラー文が変わる）
- **`gitStore.error` はパネル全体を置き換えない**: `status` があるときはパネル上部のブロック（`GitErrorBlock.vue`）として出す。パネル本体ごと差し替えると、pull が止まった瞬間に競合一覧もコミット欄も消える。`pull()` は失敗時も `refreshStatus` / `refreshLog` を呼ぶ（呼ばないとバナーと競合一覧が次のポーリングまで 10 秒出ない）。エラーの代入は refresh の後に置いたままにする（`pull` の `finally` の外。#386 のやり直しが `pulling` を見るため）
- **エラーの表示は勝手に消さない（#436）**。以前は 10 秒ごとの `git status` が通るたびに下ろしていたので、コミットやチェックアウトの失敗は読む前に消えた。判断の実体は `stores/git.ts` の `failure` と、その下の 2 つの関数の doc が正本
  - **下ろす契機は 4 つ**: × を押す、利用者が次の操作を始める、止まっていた操作が終わる（`doRefreshStatus` が `operation` の消えたことを見る。ターミナルで `git merge --abort` した場合など、Pike の操作を通らない終わり方があるため）、別のリポジトリへ移る。2 つ目と 3 つ目は `clearUnlessAuthPending`（資格情報待ちは残す）、4 つ目は `clearTransientError`
  - **ポーリングが触れるのは、ポーリング自身が立てた失敗と別のリポジトリの失敗だけ**（`failure.fromPoll`。判定は `clearTransientError` の 1 か所で、成功時も失敗時もそこを通る）。成功で操作の失敗を下ろさず、失敗で操作の失敗を上書きしない。差し替わると元のエラーへ戻る手が無い
  - **ローカルの操作は `runAction` を通す**（ステージ・コミット・チェックアウト）。「始めた時点で前の失敗を下ろす」がそこにあるので、操作を足すときに書き忘れない。#222 の続行 / 中止（`runRecovery`）はガードの後ろで自分で下ろす。pull / push は通さない（資格情報待ちも下ろす別の形）
  - **原文を地の文に出さない**（`GitErrorBlock.vue`）。出すのは「エラーが発生しました」と、原因を見分けられたときの概要・直し方だけで、原文はコピーとエージェントへの依頼（`injectToAgent`）で渡す。**依頼しても表示は下ろさない**
  - **原因の見分けは `lib/gitErrors.ts` の表が正本**（`classifyGitError`。文言は i18n の `git.err.*` / `git.errFix.*`）。当たらなければ案内を出さないだけなので、無理に当てに行かない。**表の並びが優先順位**で、理由はあのファイルの doc
- SideBar の git マーカー（ahead/behind のドット）は、操作が止まっているときは赤い `!` を優先表示する。署名失敗の pull は競合 0・変更件数 0 なので、パネルを閉じているとバッジにもドットにも出ない
  - **ahead/behind は文字ではなくドット**（`MarkerInfo.kind`）。`↑↓` は 11px で見分けにくい。向きと件数はツールチップ（`title`）で読む
- ahead/behind: `git status --porcelain=v2 --branch` の `# branch.ab` 行をパース。GitPanel コミットボタン下にテキスト表示、SideBar の pull ボタンを behind で primary スタイルにする（push ボタンは次の項目の `needsPush`）
- **上流の無いブランチ（#692。SourceTree の既定に寄せた）**: `# branch.upstream` 行の有無を `GitStatusResult.hasUpstream` で返す。上流が無いと `# branch.ab` も出ず `ahead` は常に 0 なので、**push ボタンの強調は `ahead` ではなく `gitStore.needsPush` を見る**（上流が無ければ、detached でなく、コミットが 1 つでもあり、origin がある（`remoteUrl`）とき真。remote が無いと押しても必ず失敗し、強調が消えなくなる）
  - **押したときは `gitStore.push` が `auto-upstream` を足す**（`git push --set-upstream <remote> HEAD`）。**足すのはオプションを渡さない呼び出し（push ボタンとパレット）だけ**で、右クリックのメニューは表記どおりに走らせる（「`git push`」の項目は空の配列を渡して素の push にする）。detached HEAD には足さない（`HEAD` をブランチ名に解けない）。パスフレーズを聞いたあとのやり直しは元の引数で決め直す
  - **上流が無いかは Rust の `auto_upstream_remote` が push の直前に確かめ直す**（`branch.<名前>.merge` の有無。`# branch.upstream` と同じ根拠）。上流があるか detached なら素の `git push` にする。フロントの `status` はポーリングの値なので、ターミナルで追跡済みのブランチへ切り替えた直後に押すと、それを信じて `-u` を付け、既存の上流を書き換えてしまう
  - **`<remote>` は `branch.<名前>.pushRemote` → `remote.pushDefault` → `branch.<名前>.remote` → `origin` の順で決める**（`choose_push_remote`。素の `git push` と同じ順）。`origin` に固定すると、fork へ push する設定の人のブランチが書き込めない元のリポジトリへ向かう。メニューの「`-u origin HEAD`」（`set-upstream`）は表記どおり `origin` に固定のまま
  - 強調の判定を `ahead` に戻さないこと。`ahead` は他にも未 push の印（`unpushedHashes`）や件数の表示が読んでいて、上流が無いときに 0 なのはそちらでは正しい
- **履歴の初期表示（#692）**: 設定 `gitLogView`（`list` / `graph` / `remember`、既定 `remember`）。`remember` の最後の表示は `pike:git-log-view`（マシンローカル。グラフの幅と同じ扱い）で、設定が `remember` でなくても切り替えのたびに書く。まだ書いていなければリスト（設定ができる前の表示）で開く。**パネルを開いたときの `refreshLog` に表示を渡す**（取得の範囲はストアの `logAllMode` が覚えているので、渡さないとグラフに一覧の範囲の履歴が並ぶ）
- コミットログは `%B`（全文）取得、一覧は1行目のみ表示、ホバーで全文ツールチップ
- **日時は committer date（`%cI`、#396）。author date ではない。** git に「push した時刻」は
  無く、持っているのは変更を書いた時刻（author date）と、コミットオブジェクトを作った時刻
  （committer date）の 2 つだけ。rebase / cherry-pick / amend で更新されるのは後者なので、
  **その履歴に載った時刻**としてはこちらが近く、SourceTree の既定の Date 列とも揃う。
  `--date-order` の並びも committer date 基準なので、グラフの並びと表示が食い違わない。
  **戻すなら全部戻すこと**（`git_log` / `git_log_file` / `git_log_file_lines` / `git_show_commit`
  と、blame の `committer-time`）。片方だけだと、同じコミットが Git パネルとファイル履歴と
  blame で違う時刻に見える
- ツールチップ・コンテキストメニューの位置決め（#204）: 高さが中身次第で決まるので、**hidden で描画 → 実測 → 配置**の順に置く。配線は `composables/useAnchoredPopup.ts`（`useTemplateRef` で受けた要素を `nextTick` 後に計測し、`style` に位置と `visibility` を返す）、幾何は `lib/popupPosition.ts`（`placeNearAnchor` = 上優先・入らなければ下、`clampToViewport` = カーソル位置を画面内へ）。測るまで hidden なのは仮位置に 1 フレーム出てから飛ぶのを防ぐため（`display: none` は測れず、`opacity: 0` はクリックを拾う）。ウィンドウより高いメッセージは CSS の `max-height` で頭を残して切る（`pointer-events: none` なのでスクロールできない）。**CSS の anchor positioning は採らない**: Chromium 125+ が要るが Tauri は WebView2 のバージョンを固定できず、失敗しても例外ではなく「変な位置に出る」だけで気付けない。カーソル位置に開くメニューは**全部この composable を通す**（GitPanel のコミット/ファイル、FileTreePanel、TabPane のタブ/管理者、SideBar の pull-push、EditorTab）。**新しいメニューを足すときも同じ**（生の `clientX/clientY` を `style` に流すと画面端で見切れる）。**`.ui-zoom` の内側に置いたポップアップ（サイドバーとそのパネルのメニュー）は、`left` / `top` に倍率が掛かる**ので、composable が `currentCSSZoom` で割り戻す（`toStyleSpace`。#749 で右のサイドバーのメニューが潰れて見つかった）。`body` へ Teleport したもの（`TerminalPeekPopup.vue` など）は倍率が 1 なので素通し
- git log フォーマット区切り: ASCII Unit Separator (`%x1f`) + Record Separator (`%x1e`) を使用（NUL だと `%D` が空のコミットでレコード区切りと衝突するため）

## リモートに触る 3 つ（fetch / pull / push、#384）

**バックエンドの git には TTY が無い。** だから鍵にパスフレーズが付いていると、ssh が
入力を待ったまま 30 秒のタイムアウトで殺される。通るのは `run_git_network` の 1 本で、
そこだけが次の 3 つを足す。**残りの git 呼び出しには足さない**（ローカルの操作に ssh は
要らないし、`git status` は 10 秒ごとに走る）。

- **`SSH_AUTH_SOCK` を運ぶ**（`shell_probe::ssh_auth_sock`）。非対話の `bash -c` は rc の
  export を継がないので、**ターミナルでは打てるのにバックエンドでは agent に届かない**。
  `agent-hook.md` が `CLAUDE_CONFIG_DIR` について書いているのと同じ形で、同じ `-lic` の probe に
  相乗りしている。**WSL では `Command::env` が distro の中へ届かない**ので、`WSLENV` に
  名前を並べる（`types::wslenv_with` / `command_env`）。**運ぶのは POSIX のシェルだけ**
  （`env_names`）: Windows のシェルは Pike のプロセス環境をそのまま継ぐ。Git Bash で
  `.bashrc` から agent を起こしている人には届かないが、そこは probe が cmd 構文なので
  別の話になる
- **`BatchMode=yes` を足す**（`ssh_config_arg`）。ssh を「聞かずに失敗する」に倒すと、
  待ち込みが即座の失敗に変わり、失敗の文字列で資格情報待ちを見分けられる
  （`AUTH_MARKERS`）。**利用者の `core.sshCommand` は潰さない**: 読んでから末尾に足す
  （`compose_ssh_command`）。Windows の `ssh.exe` を指している構成が実在する。
  **覚えるのは確かめられた答えだけ**（終了コード 0 か 1）: 冷えた WSL のタイムアウトを
  覚えると、利用者の設定を 5 分のあいだ素の `ssh` に落とし、それ自体が認証を失敗させる。
  **`core.sshCommand` が無く、ssh の起動を env で決めている構成には手を出さない**
  （`ssh_set_by_env`）: `GIT_SSH_COMMAND` があれば `-c` は読まれず、`GIT_SSH` は `-c` に
  負けるので、渡すと PuTTY / plink の転送を素の `ssh` に差し替えてしまう
- **`GIT_TERMINAL_PROMPT=0`**。https のリモートでも git 自身が聞きに行かないよう揃える。
  資格情報ヘルパー（GCM など）はこれでは止まらないので、Windows の利用者はそちらが聞く

**待ち込む形は環境依存なので、塞ぎ方も環境に依らないものを選んである。** 実測した 2 つ:
`wsl.exe` 越しでは stdio を 3 つとも繋ぎ替えても `/dev/tty` が開ける（＝`spawn_piped` の
stdin を閉じるだけでは止まらない）が、`ssh-keygen` は askpass を選んで即座に失敗する。
どちらに落ちるかはシェルの起こし方と `ssh-askpass` の有無で変わる。

**代償**: GUI の askpass でパスフレーズを出せていた構成では、そこが出なくなる。代わりに
下の「ターミナルで実行」で入力する形に揃う。

**`SSH_ASKPASS=<存在しないパス>` ＋ `SSH_ASKPASS_REQUIRE=force` に置き換える案は採らない。**
`core.sshCommand` を読まずに済む（＝上の読みとキャッシュが丸ごと消える）ぶん魅力はあるが、
(1) `SSH_ASKPASS_REQUIRE` は OpenSSH 8.4 以降にしか無い、(2) 存在しない askpass を指すのは
同じ代償を回りくどく払う形、(3) plink（`GIT_SSH`）はどちらの手も無視するので、あちらの
待ち込みはどのみち塞げない。`BatchMode` は古い ssh にもあり、実測してある。

### 利用者が頼む fetch とメニュー（#438）

- **fetch の入口は 3 つで、走らせる git は 1 つ**（`git_fetch`＝`git fetch --prune`）。背景の取得（`fetchInBackground`。黙って失敗する）、利用者が頼む `fetchRemote`（`push` と同じ形で失敗を帯に出し、パスフレーズを聞く）、エージェントへの依頼の前の `fetchForAgent`（`failure` に触れない）。違いは失敗の扱いだけで、理由は `stores/git.ts` のそれぞれの doc が正本
  - **3 つとも `runFetch` を通す**（Pike の fetch どうしを 1 本ずつ走らせる。理由はあの関数の doc）。**`lastFetchTime` を「取得済み」の根拠にしないこと**
- **変種は `FetchOption`**（`--all` / `--tags`）。`PullOption` と同じく enum で受け、フロントから任意の引数を git に渡させない
- **「≡」は pull / push の右クリックと同じメニューを使う**（`SideBar.vue` の `SYNC_MENUS`。組を並べて区切り線を入れるだけ）。項目を足すときは組に 1 行足す。**右クリックのメニューは残す**（#179 から案内している入口）
- **エージェントへ依頼する前に Pike が fetch し、取れたかどうかを依頼文に添える**（`GitErrorBlock.vue` の `askAgent`。理由は `fetchForAgent` の doc）。**取れなかったときも書く**

### 入力する場所はターミナルタブ

失敗が資格情報待ちだったときだけ、Git パネルのエラーの帯に「ターミナルで実行」を出す
（`GitNetworkResult.command` を `gitStore.runAuthCommand` が走らせる）。`runRecovery`
（#222）と同じ理由でバックエンドへ戻さない。

- **失敗を `Err` ではなく値で返す**（`FileReadResult.too_large` と同じ形）。エラー文字列の
  綴りを Rust と TS で取り決める形は採らない。**3 つとも同じ形**にしてあり、「背景の取得だから
  黙る」は呼び出し側（`fetchInBackground`）の方針として持つ
- **「資格情報が要る」の真偽値は持たない**（`command` の有無がそれ）。2 つ持つと「真なのに
  ボタンが出ない」という説明できない状態を作れる
- **走らせる 1 行は Rust が組む**（`terminal_command`）。オプション → git のフラグの対応は
  `PullOption` / `PushOption` が持っているので、TS 側で組み直すと必ずずれる
- **鍵が拒否されたときは `ssh-add` を前に置く**（agent に届いていると分かっているときだけ）。
  **パスフレーズを保持するのは agent**: Pike はパスフレーズを受け取らないし、どこにも書かない。
  素の `git pull` だけを走らせると ssh がその 1 回のために聞いて捨てるので、次の pull でまた聞かれる
- **`error` を直に `null` にしないこと**（`stores/git.ts` の `clearError`）。ボタンはその失敗に
  紐づくので、片方だけ残ると押せる嘘のボタンになる
- **ポーリングの成功では下ろさない**（`clearTransientError`）。10 秒ごとの `git status` が
  通っても pull が失敗した事実は変わらないのに、素の `clearError` を置くと**入力する唯一の
  入口が押される前に消える**。下りるのは次の pull / push を始めた時点か、ボタンを押した時点。
  **ステージやコミットでも下ろさない**（`clearUnlessAuthPending` が `command` を見る。#436）
- **ステータスバーの知らせからも入口へ導く**（`git.runInTerminalHint`）。知らせはアプリ全体
  （パレットやサイドバーから pull できる）なのに、押せるのは Git パネルの中だけなので、
  そこまで書かないと開けば拾えることに気付けない。**`statusMessage` にボタンを持たせるのは
  採らない**（あの器は今のところ文言だけで、入口を 1 つ増やすために作りを変えることになる）
- **root に紐づく状態のスタンプが、このストアで 3 つ目**（`remoteResolvedFor` #353、
  `logScope` #374 に続く）。本筋は `activeRoot` の watcher を 1 本置いて root 依存の状態を
  まとめて捨てることだが、「root が変わった」の入口が App.vue の watcher と
  `setActiveWorktree` に割れているので、そこを 1 つにするところから。**次にスタンプを
  足したくなったら、先にそちらを畳む**

### パスフレーズは Pike のダイアログで受け取る（#386）

鍵が agent に入っていないときは、**帯を出す前に伏せ字の入力欄を開く**。受け取った値を
`ssh-add` へ中継し、失敗した操作をやり直す。実体は `src-tauri/src/ssh_agent.rs`
（**判断の正本はあのファイルの doc**）で、ここには規範だけ置く。

- **聞くのが先、帯は断られてから**（`handleNetworkFailure`）。利用者がしたいのは
  「pull を通すこと」で、要るものはパスフレーズ 1 つと分かっている。先に帯を出すと、
  エラーを読んでボタンを探す手間を挟むことになる
- **聞くのは利用者が押した 1 回につき最大 1 度**（`keyAsked`。やり直しの側が真を渡す）。
  無いと、鍵は入るのに（`identity_for` が別の鍵を当てたので）pull が通らない構成で
  **入力欄が延々と出続ける**
- **保持するのは引き続き agent で、Pike ではない。** 受け取った値は子プロセスの標準入力へ
  一度流すだけで、ディスクにも設定にも書かない。器（`inputValue`）にも残さない
  （`secretDialog`）。**秘密を運ぶ経路は `types::run_posix_line_stdin` の 1 本**で、
  **行そのものは argv に出る**のでそこへ埋めないこと
- **対象は POSIX のシェルだけ。** Windows のシェルのプロジェクトは 1Password や Windows の
  agent が鍵を持つので、`ssh-add` を走らせる話にならない
- **ターミナルで実行する道は残す。** ホスト鍵の確認など、パスフレーズ以外を聞かれる
  ことがある。**2 つのボタンは同じ結末に揃える**（`failure.addKeyRetry`）: あちらは
  `ssh-add; git pull` を走らせる＝やり直しまで含むので、ダイアログ側だけ「鍵は入ったが
  何も起きない」で終わると、隣り合ったボタンで結果が違うことになる
- **`can_add_key` は `command` の言い換えではない。** あちらは「資格情報が要るか」、
  こちらは「**どの**資格情報か」。ホスト鍵の確認や https の利用者名でパスフレーズを
  聞いても何も進まない
- **利用者が起こした agent には手を出さない。** Pike が起こすのは 1 つも届かないときだけで、
  止めるのも自分で起こしたものだけ（`shutdown_all`）
- **Pike が起こした agent の登録は、止まっていたら捨てる（#596）。** Pike を起動した
  まま distro が落ちると agent は消え、登録だけが残る。確かめる場所は 2 つ: `ensure`
  （パスフレーズを受けたとき）と、`run_git_network` が鍵の拒否で失敗したとき（登録を捨てて
  1 回やり直す）。`network_env` は確かめない（背景の fetch ごとに spawn が増える）
  - **捨てるのは `ssh-add -l` が 2（繋げない）と答えたときだけ**（`Reach::Dead`）。確かめる
    処理自体の失敗（タイムアウト、`cd` の失敗）で捨てると、生きた agent が `shutdown_all` の
    対象から外れ、復号した鍵を抱えたまま残る
  - **捨てるときに `ssh-agent -k` を打たない**（起き直した distro では同じ pid が別の
    プロセスのものになっていることがある）。代償として、ソケットのファイルだけが消えて
    プロセスが生きている場合（`/tmp` の掃除）は、その agent が残る

## Git worktree 連動
- `git_worktree_list` コマンド（`git worktree list --porcelain` をパース）が `{ path, branch, head, isBare, isDetached, isMain, needsRepair }[]` を返す。bare クローン構成では bare エントリを main 扱いせず**最初の「bare でも要修復でもない」もの**を `isMain` とする
- **`prunable` は「消えた」とは限らない（#454）。** git は worktree の場所を絶対パスで記録するので、WSL と Windows の片方で作った worktree は、もう片方の git から辿れずに `prunable` になる（Windows から見た `/mnt/c/…`。`git worktree list` には出るので、利用者には「一覧にあるのにセレクタに無い」と見える）。**落とすか残すかを決めるのは `git/mod.rs` の `settle_worktrees` の 1 か所**で、フロントは `needsRepair` を表示するだけ
  - 別の環境のパスに読み替えられて（`foreign_worktree_path`）、**読み替えた先が実在する**ものは、`needs_repair` を立てて残す。セレクタには「要修復」で並ぶ。それ以外の `prunable` は本当に消えたものなので落とす。**形だけで決めない**: 作った環境で消されただけの worktree も同じ形をしている
  - **判定は `prunable` より先にパスの形で行う。** WSL から見た Windows 製は `<gitdir>/worktrees/x/C:/…` という繋がれたパスになり、lock されている（Claude Code のエージェントの worktree）と `prunable` が付かない（実測）
  - **読み替えるのは `/mnt/<ドライブ>` と `X:/` の対だけ。** UNC（`\\wsl.localhost\…`）で開いた WSL のプロジェクトや、automount の root を変えた distro は拾わず、従来どおり落ちる
  - **選んでも切り替えない**（`setActiveWorktree` が `repairWorktree` へ回す）。そのパスで git を呼んでも、worktree 側の `.git` ファイルが相手の環境のパスを指していて「リポジトリではない」になる
  - **修復は `git worktree repair --relative-paths <パス>` を確認のうえターミナルで流す**（`stores/worktree.ts` の `repairWorktree` が `runCommandTab` へ渡す）。**相対パスにする**のは、絶対パスのまま直すと今度は相手の環境から辿れなくなるため。相対にすれば両方から一覧も status も通る（git 2.55 の WSL / Windows で実測）。**自動では流さない**: `extensions.relativeWorktrees` が立ち、2.48 より古い git がそのリポジトリの worktree を扱えなくなる
- **参照ルートの単一の真実**: `stores/project.ts` の `activeRoot`（非 null computed = `activeWorktreeRoot ?? currentProject.root ?? ''`）。file tree / git / search / tasks / docker、およびエディタの git 操作（diff ガター・History・定義ジャンプ・MD リンク解決）はすべて `project.root` ではなく `activeRoot` を参照する。root 相対操作で残る `project.root` 直参照は worktree 追従漏れのサイン
- **「これから開くもの」も追従する（#269）**: 新規ターミナルの cwd（`useAppActions.openTerminal` / `useCliOpen` / セッション復元）・アップロード先（`.pike/uploads`）・usage の集計 root。**プロジェクトに固定しない**: どれも受け手はターミナルやエージェントの cwd で、そちらが worktree に居るなら基準が食い違う。固定すると (1) 貼り付いた `.pike/uploads/…` の相対パスがエージェントに届かない、(2) usage は cwd と root の一致で集計するので、worktree で作業しているあいだ数字が 0 になる
- **走っているターミナルの基準は動かさない**: ドロップの相対パスはそのタブを開いた cwd を基準にする。ここで `activeRoot` を読み直すと、あとから worktree を切り替えたときに、走っているシェルへ届かないパスを送る
  - **`saveUploadFile` の置き場も同じ理由で呼び出し側が決める**（`root` 引数）。ターミナルはそのタブを開いた cwd。ここだけ `activeRoot` にすると、切り替え前から開いているタブに貼ったファイルが、そのタブからは見えない場所に置かれる。**ターミナルはシェルの現在地（OSC 7）を使わない**: `cd` するたびにその先へ `.pike/` を作ることになり、置き場がリポジトリ内に散らばる
  - `.pike/` を作る側は **`lib/pikeDir.ts` の `ensurePikeDir`** を通す（`.gitignore` の設置込み）。手順を呼び出し側ごとに持つと複製になる
  - **usage の追従は `createUsageStore` が持つ**。工場側で `activeRoot` を watch し、取得中に root が変わったら結果を捨てて取り直す（`refreshGuard` は取得のあいだ立ちっぱなしなので、切り替え側から叩いても弾かれる）。**切り替え側から名指しで叩かないこと**: 「どの usage が root に依存するか」の知識が 2 箇所に分かれ、store を増やしたときに片方だけ漏れる。レートも同じ経路で追従する（取り直しても Rust のキャッシュが返す）
- **追従させないもの**: worktree 一覧の取得（`gitWorktreeList` は main から引く）と `git.ts` の remoteUrl 記録（main のときだけ書く、が仕様）
- `stores/worktree.ts`: worktree 一覧・`setActiveWorktree(w)`（`isMain` フラグで null/パスを決定。文字列一致に依存しない）・focus 連動ポーリング（`gitStore.status` が非 null の git リポジトリか、main 以外を参照しているときのみ。同一ウィンドウ内ターミナルでの `git worktree add` を反映、古い load 結果はプロジェクトの id と root（`listKey`）で stale ガード）
- ステータスバーの worktree セレクタ（`FolderGit2`、`showSelector`＝worktree が 2 つ以上か、main 以外を参照しているときに表示）。選択で 5 パネル + エディタを再読込
- **参照中の worktree が消えたら main へ戻す（#570）**。判断は `loadWorktrees` が一覧を読んだあとの `returnToMainIfGone`。**読み始めてから参照先が変わっていたら判断しない**（作った直後に切り替えたのに、作る前に読み始めた一覧が後から返ると、作ったばかりの worktree から main へ戻してしまう）
  - **一覧に残っていても消えていることがある**: lock された worktree（Claude Code のエージェントのもの）は、ディレクトリを消しても `prunable` が付かず一覧に残る。そこで `gitStore.isRepo` が偽のときだけ `fsDirsExist` でディレクトリを確かめる（普段は確かめない。WSL では `wsl.exe` を起こす）
  - **ポーリング（`poll`）は main 以外を参照しているあいだ、`gitStore.status` が null でも一覧を読む**。消えた worktree では `git status` が失敗して status が null になるので、「git リポジトリのときだけ読む」の条件のままだと戻す判断が永久に走らない
  - **`isRepo` が偽になったら、ポーリングを待たずに一覧を読み直す**（ストアの `watch`）。git の status（10 秒ごと）が先に失敗し、そのあいだ Git パネルが消えた場所への `git init` を勧め続ける
  - **戻す処理は一覧の読み込みの try の外で行う**。中に置くと、パネルの読み直しの失敗が catch に落ちて、読めた一覧を空にする
  - 一覧の取得そのものが失敗したときは戻さず、**前の一覧を残す**（main から引くので、失敗は一時的なものとみなす。空にすると main の行が消えて手で戻れない）。そのあいだも `showSelector` がセレクタを出す
- fs watcher は App.vue の `watch(activeRoot)` 単一所有で再ポイント（worktree 切替・プロジェクト切替の両方をカバー。リポジトリ外の worktree でも更新を取得）
- 切替単位はウィンドウ（プロジェクト）ごとに 1 つ。起動時は常に main worktree（`activeWorktreeRoot=null`）から開始、セッション非永続。タブ切替による自動追従は未実装（agent を root で起動し内部で worktree を選ぶ運用では cwd ベース検出が効かないため手動セレクタを主軸とする。将来 agent タブ常用時に再検討）

## worktree の作成（#478）

ダイアログで名前とベースブランチを聞き、作って切り替え、そのルートでターミナルを開く。段取りは
`stores/worktree.ts` の `createWorktree`、git の操作は `git/worktree.rs` の `git_worktree_add`
（**判断の正本はあのファイルのモジュール doc**）、置き場所の解決とパターンの読み取りは
`lib/worktreeCreate.ts`、ダイアログは `components/CreateWorktreeDialog.vue`。

- **入口はステータスバーのメニューとパレット（`createWorktree`）。** worktree のセレクタが出ている
  （2 つ以上ある）ときはそのプルダウンの下、出ていないときはブランチのプルダウンの下に置く。
  ダイアログは `App.vue` に 1 つで、開閉は `worktreeStore.createDialogOpen`
- **名前がそのままブランチ名**、ディレクトリ名は `/` を `-` に置き換えたもの（VS Code と同じ、
  `worktreeDirName`）。**ブランチもディレクトリも、既にあればエラーにする**（利用者の判断。VS Code の
  ように `-1` を付けて逃がさない）。Rust は `branch-exists` / `path-exists` の綴りで返し、文言は
  ダイアログが i18n で出す
- **ベースの既定は今いるブランチ**（worktree を切り替えているあいだはその worktree のもの。
  porcelain v2 の `(detached)` なら HEAD の commit）。**リモートのブランチは検索したときだけ並べる**
  （利用者の判断）。作るときは `--no-track` を付ける: リモートのブランチをベースにすると、git の既定は
  名前の違う新しいブランチにそれを追跡させ、`git push` が `push.default=simple` で断られる
- **基準は main の worktree**（`plannedPath` が作成先と一緒に返す）。**一覧がそのプロジェクトのものか
  確かめてから引く**（`listedFor`）: 切り替えた直後は前のプロジェクトの一覧が残っていて、そのまま
  引くと別のリポジトリに作る。ダイアログも、開いたままプロジェクトを切り替えたら閉じる。
  別の worktree を選んでいるあいだに作っても、相対の置き場所の起点とコピーの元は main のまま
- **置き場所は設定 `worktreeLocation` の 1 文字列**（Windows 用と WSL 用の 2 欄。macOS はホストの欄）。
  絶対パスなら固定、相対なら repo のルートから、`~` はホーム、`${repoName}` は repo のディレクトリ名。
  既定は VS Code と同じ `../${repoName}.worktrees`（`DEFAULT_WORKTREE_LOCATION`）
  - **マシンローカル**（`pike:worktree-location`。同期しない）で、ウィンドウ同士は broadcast で揃える
    （`pike://worktree-location-changed`）。設定画面の欄は `change` で書く（打鍵ごとに流さない）
  - **`~` の展開だけは Rust**（`expand_home`）。WSL の `$HOME` は distro に聞かないと分からない
  - **欄を分けた理由**: パスの書き方が違ううえ、WSL の worktree を `/mnt/c` 越しに Windows の
    ディスクへ置くと遅い（利用者の判断。1 つの欄を読み替える案は採らなかった）
- **repo の中に作ったら `.git/info/exclude` に置き場所のディレクトリを足す**（利用者の判断）。
  `.gitignore` は触らない。判定は作ったあとの `git status` に**そのディレクトリ自身が `?? <rel>/` で
  並ぶか**（まだ無いディレクトリは `check-ignore` で「ディレクトリにだけ効くパターン」と照合されない。
  何か出たかで決めると、置き場所が追跡済みのディレクトリのとき中の変更に反応してそこごと exclude する）
- **持っていくファイルは `.vscode/settings.json` の `git.worktreeIncludeFiles` と `.worktreeinclude`
  の両方**（利用者の判断。前者が VS Code、後者が Claude Code・Conductor の作法で、どちらも
  `.gitignore` 構文）。対象は「パターンに一致し、かつ git に無視されている untracked のファイル」
  - **列挙は git に任せる**（`git ls-files --others --ignored`。パターンは `-x` で渡す。
    `--exclude-from` はファイルが要り、WSL へ一時ファイルを渡す経路を持たない）
  - **丸ごと無視されたディレクトリは、中身が全部選ばれていれば 1 単位でコピーする**（`plan_copy`。
    VS Code と同じ）。`node_modules` を 1 ファイルずつ写すと、WSL では数万回の `cp` になる
  - **宛先に既にあるものは触らない**: main では無視されていても、ベースのブランチでは追跡されている
    ファイルがある。**ディレクトリの単位が宛先にあるときは失敗として返す**（混ぜてはコピーしない。
    黙って飛ばすと、中の `.env` が来なかった理由が分からない）。途中で失敗したら作りかけを消す
  - **置き場所が repo の中なら、その下は持っていかない**（exclude に足したあとは無視された
    ディレクトリとして並び、`*` のような広いパターンでほかの worktree を丸ごと写す）
  - **symlink は辿らずに symlink のまま写す**（`copy_tree`）。Windows の junction（pnpm）も
    std では symlink に数えられ、辿ると祖先を指すもので再帰が止まらない。**単位の中を指す絶対パスの
    リンクはコピー先へ付け替える**（junction は必ず絶対パスで、付け替えないと main の `.pnpm` を使い
    続ける）。Windows で作れない（権限が無い）ときは失敗として返す
  - **ファイルツリーの「コピー」（`fs_copy`）とは別物**にしてある。あちらは利用者が手で選んだものを
    写すので、リンクを辿る従来の挙動のまま（寄せると開発者モードでない Windows で、junction を含む
    フォルダのコピーが丸ごと失敗する）
  - **コピーは best effort**。失敗は名前を返してステータスバーで知らせ、作成は失敗にしない
  - **WSL は distro の中で `cp -a`**（1 回の `wsl.exe`）、他は `copy_tree` でコピーする
  - **パターン側の `ls-files` は `--directory` で畳まない**。畳むと一部だけ選んだ無視された
    ディレクトリの中身が列挙から消える（実測）。畳んだ一覧とパターンの一覧は並べて取り、**畳まない
    全件の列挙は選ばれたファイルを持つディレクトリに絞る**（pathspec。絞らないと `.env` だけを持って
    いくときも `target/` の全ファイルを並べる）
  - `git.worktreeSymlinkFolders` と `runOn: worktreeCreated` のタスクは対象外（利用者の判断）
- **作ったあとは一覧を読み直してから `setActiveWorktree` で切り替え、ターミナルを開く**。新規ターミナルの
  cwd は `activeRoot` に追従する（#269）ので、切り替えたあとに `openTerminal` を呼べば worktree の
  ルートで開く。作っているあいだにプロジェクトが替わっていたら切り替えず、ターミナルも開かない
  （`createWorktree` が `switched` を返し、ダイアログがそれを見る。開くと別のプロジェクトのタブ列に出る）
- 作成・コピー・削除の待ち時間は 10 分（`LONG_TIMEOUT`）。30 秒では大きいリポジトリのチェックアウトや
  `node_modules` のコピーと削除が終わらない

### 削除

worktree セレクタの行のゴミ箱から消す。段取りは `stores/worktree.ts` の `removeWorktree`、git の操作は
`git/worktree.rs` の `git_worktree_remove`。

- **main・参照中・要修復の行にはゴミ箱を出さない**（参照中を消させないのは利用者の判断。先に切り替えて
  もらう）。ストア側でも同じ条件で断る
- **必ず確認を挟み、失うものを文面に書く**: 未コミットの変更と未追跡のファイルの数（その worktree の
  `git status` をパスで数える。ステージと作業ツリーの両方に出る `MM` を二重に数えない）と、lock の理由
  （`GitWorktree.locked`。`git worktree list` の `locked` 行）。gitignore 済みのファイルは git が確認
  なしで消すので、そのことも書く
- **`--force` はフロントが決める**: 変更があれば 1 回、lock されていれば 2 回（git は lock を 1 回では越えない。
  実測）。変更を数えられなかったときは、変更のぶんの `--force` は付けない（git が断る）。**ただし lock の
  `--force` はそれを越えるので、数えられなかったことを確認の文面に書く**（黙って消させない）
- **ブランチは確認ダイアログのチェックボックスで選ばせる**（利用者の判断。既定は残す）。消すときは
  `git branch -d`（`-D` にしない）で、取り込まれていないコミットがあれば残して `branchKept` で知らせる。
  **文言に「マージ済み」と書かない**: `-d` が見るのは「コミットが main の worktree の HEAD から辿れるか」で、
  コミットを足していないブランチも消える。「マージ済みのときだけ」と書くと、マージしていないのに消えたと
  読める
