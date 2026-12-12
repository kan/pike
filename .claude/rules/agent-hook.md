---
paths:
  - "src-tauri/src/agent_hook.rs"
  - "src-tauri/src/agent_mod.rs"
  - "src-tauri/claude-mod/**"
  - "src-tauri/src/toast/**"
  - "src-tauri/src/claude_usage/config.rs"
  - "src/lib/notify.ts"
  - "src/composables/useAgentNotice.ts"
  - "src/composables/useAgentHookCleanup.ts"
  - "src/composables/useAgentRun.ts"
  - "src/components/layout/ProjectSelect.vue"
---

# エージェントの hook とアカウントの解決

同梱の mod から Pike へ届く 2 つのもの（入力待ちの知らせ #265 と、アカウントの申告 #299）と、
`CLAUDE_CONFIG_DIR` の解決（#225）。エージェントの一覧は `agent.md`、使用量は `agent-usage.md`。

## 同梱の mod（#437）

Pike は Claude Code の mod（プロセス内で動くイベントハンドラ）を同梱し、Pike のターミナルで
起動した claude に読み込ませる。**受け取るのは、アカウントの申告・入力待ちと完了の知らせ・
レート制限・ターミナルごとの状態。** 実体は `src-tauri/claude-mod/pike/`（mod 本体）、
`src-tauri/src/agent_mod.rs`（配置と環境変数）、`agent_hook.rs`（受け口）。

**判断の正本は `agent_mod.rs` のモジュール doc**（置き場をデータフォルダにする理由、古い
Claude Code と mod を止めている環境、届かないもの）。ここには規範だけ置く。

- **mod は `pike agent-hook` を起こすだけ**（`--via=mod` を付ける）。申告の置き場も配送も
  Rust の側に 1 つで、mod と、`settings.json` に残っている hook が同じ受け口を通る。**mod の側に仕事を
  増やさないこと**: mod の API は early access でリリースごとに変わりうるので、触れる面を
  小さく保つ
- **二重に知らせない仕組みは mod が立てる環境変数**（`agent_hook::MOD_ENV`。理由はあの
  定数の doc）。**Pike が PTY の環境に立てる形にしないこと**。WSL へ渡すには `WSLENV` にも
  並べる（`agent_mod::WSLENV_NAMES`）
- **mod の `classic.*` だけが飛ばされる環境がある**（#527。Claude Code の組み込みの
  `cc-plugin-sec-default`。扱いの正本は `agent_mod.rs` の doc の同名の節）。**新しく取るものを
  `classic.*` だけに頼らないこと**（#718）。`classic.*` を残してあるのは、`session.state` を
  持たない版（2.1.333 より前）のため
- **最低の版（2.1.287）に無いイベントの名前を `on(...)` に書かないこと。** 知らない名前が
  1 つ書いてあるだけで mod 全体の読み込みが断られ、何も届かなくなる（`try` で囲んでも同じ。
  2.1.330 で実測）。`session.state` と `session.load` は `on('session.*')` で受けて、
  `next.event` で分ける
- **目印（`MOD_ENV`）は、待ちを知らせられると分かってから立てる**（`register.ts` の
  `markCarrying`）。先に立てると、残っている hook まで黙り、待ちが何も届かない環境ができる
- **`settings.json` へ hook を登録しない（#718）。** 以前の版が登録した行は下の「以前の版が
  登録した hook の削除」。**mod が動かない環境には代わりの道が無い**（古い Claude Code、
  `disableAllHooks`、Pike の外で起動した claude）。これは承知のうえで、登録を戻して補わない
- **ターミナルごとの状態は、通知と同じ配送に載せる**（`--state=`。`agent_hook.rs` の
  `StateKind` の doc が正本）。受けるのは `composables/useAgentRun.ts` で、タブの `agentRun` へ
  写す。タブバーの実行中の印（`TabItem.vue`）とエージェント状態タブの一覧がそれを読む
  - `--event=` は「知らせるか」、`--state=` は「いまどうなっているか」。**許可待ちは両方に
    現れる**: タブの `awaitingInput` は「まだ見ていない」印で見れば下り、`agentRun.phase` の
    `waiting` は答えるまで続く。表示は 2 つを合わせて読む（`types/tab.ts` の
    `isAgentWaiting`）
  - **状態の報告は mod が 1 本ずつ、起きた順に送る**（`register.ts` の `enqueue`）。報告は
    1 件ごとに別のプロセスなので、並べて起こすと届く順が入れ替わり、終わったセッションの
    行や実行中の印が残る。**受け側（`useAgentRun`）は順序を疑わない**
  - **開始の報告は、申告と状態を 1 回で渡す**（`--state=session` に stdin の申告を添える）。
    プロセスを 2 つ起こさない。開始に当たるイベントは版と環境で違うので、どれからも
    `reportSession` を呼び、同じセッション id なら送らない
  - **ターンの終わりは `turn.complete` で取る**（`session.measure` ではない）。あちらは値が
    動いたときにしか来ないので、応答の前に中断したターンではタブが「実行中」のまま残る。
    コンテキストの埋まり具合もそこで `$.session.usage()` から読んで添える
  - **待ちは `session.state` の `waiting` で取る**（状態と知らせを 1 プロセスで渡す）。
    `waitingFor` が `dialog open` のものは利用者が自分で開いた画面（`/config` など）なので
    数えない。**`busy` を「ターンが始まった」と読まないこと**: サブエージェントだけが動いて
    いるあいだも `busy` なので、待ちが明けたときだけ「実行中」へ戻す
    - 60 秒の放置の知らせ（`idle`）は mod が自分で計る（`IDLE_NOTICE_MS`）。ターンの終わりに
      つき 1 回だけ
    - `session.state` を持たない版では `classic.PermissionRequest` と `classic.Notification` で
      取り、答えが出たことは `PostToolUse` / `PostToolUseFailure` / `PermissionDenied` で取る
  - **セッション id は固定タブの復元に使う**（`TerminalTab.agentSession`。`project.md` の
    「セッション永続化」）。`session.end` には「利用者が自分で抜けたか」を添える（`--left`、
    `AgentState::left`）: Pike を閉じて PTY が kill されたときの終わりで id を忘れると、
    次の起動で再開する相手を自分で消すことになる
  - **配送の無い OS では、知らせと状態のために `pike` を起こさない**。Pike が PTY の環境に
    `PIKE_HOOK_LIVE` を立てるのは配送があるときだけ（`agent_mod.rs` の `LIVE_ENV`、
    `wait::DELIVERS_NOTICES`）で、mod はそれを見る（`register.ts` の `liveOf`）。**申告と
    レートの報告はこの変数に依らず送る**（ファイルに書くものなので、macOS でも要る）
  - **状態の報告に載せるパスは、配送の区切り `|` を含むと落ちる**（`safe_value`）。
    single-instance の payload が `|` で argv を繋ぐため
  - **`agentRun` はセッションの保存に載せない**（`snapshotSession` は欄を選んで写す）。
    シェルが終われば下ろす（`tabStore.reportExit`。kill された claude からは `session.end` が
    届かないことがある）
- **mod を使うかの設定（`agentMod`）は spawn のたびにフロントが渡す**（`pty_spawn` の
  `agent_mod`）。効くのは次に開くターミナルから
- **mod を変えたら 3 つを通す**: `claude plugin validate src-tauri/claude-mod/pike`、型検査
  （型定義は Claude Code が書き出す `claude-code.d.ts`。`just check` には入っていない）、
  Pike のターミナルの対話セッションでの確認。**`claude -p` では `session.measure` も
  `classic.Notification` も発火しない**（実測）ので、対話でしか確かめられない
- **mod のファイルを足したら `agent_mod.rs` の `FILES` にも足す**（バイナリへの埋め込みなので、
  漏れると配られない）
- レートの報告の扱い（CLI との重ね方）は `agent-usage.md`

## 入力待ちの知らせ（#265）

同梱の mod が知らせる入力待ちと完了を、**そのターミナルを持つウィンドウへ届けて**
タスクバーを点滅させ、タブとプロジェクトにドットを出す。デスクトップ通知（#318）も並べて出す。
実体は `src-tauri/src/agent_hook.rs`、`src/composables/useAgentNotice.ts`、
`src/components/layout/ProjectSelect.vue`。

**判断の実体は 2 つの doc コメントが正本**（`agent_hook.rs` のモジュール doc ＝経路、
`useAgentNotice.ts` ＝受け取ったあとの扱い）。ここに写しを置くと必ず片方が古くなるので、
方針だけ残す。

- **受け口は #299 と同じ 1 つ**（`pike agent-hook`）。違いは `--event=` が付くかどうかで、
  付いていれば通知、無ければアカウントの申告
  - **「答えないと進まない」（`waiting`）と「待たせているだけ」（`idle`）を分ける**（#338）。
    後者は既定で鳴らさない（設定は `agentNotifyIdle`。判断の実体は `stores/settings.ts` の
    宣言の隣が正本）
- **配送は WM_COPYDATA**（`wait::send_notice_to_first_instance`）。#299 がこれを避けた理由
  （受け側がメインスレッドで、解決のロックを待つあいだ UI が止まりうる）は、ロックを取らない
  配送には当てはまらない。**WSL の中からでも届く**（interop で起動された `pike.exe` は
  Windows プロセス）。**非 Windows には配送手段が無いので、mod はそこでは通知を送らない**
  （上の `PIKE_HOOK_LIVE`）
  - **宛先は開発版とインストール版の両方を探す**（`types::app_identifiers`、#333）。
    `settings.json` に残っている hook は、そのターミナルを持つ Pike とは別のビルドの exe を
    指していることがある
  - **誤配は起きない**（届け先は pty id の uuid なので、そのタブを持たないインスタンスは
    黙って捨てる）。**CLI の転送（`send_to_first_instance`）は自分のビルドだけ**: あちらは
    二重起動した自分の argv を本体へ渡す経路で、相手へ渡すと頼んでいない側でファイルが開く
- **hook の本文（`message` / `last_assistant_message`）は運ばない。** payload が `|` 区切り
  なのと、文言は UI 言語に従うべきものだという 2 つの理由（`AgentNotice` の doc）
- **どのエージェントかも送り側が名乗る**（`--agent=`）。
  受け側で定数を差し込むと、2 つ目のエージェントが知らせを持った日や、利用者が別の
  ラッパーからこのサブコマンドを呼んだ日に、**黙って「Claude Code」という嘘の表示名**を
  出す。型は `AgentId`（`agent.md` の「Rust との継ぎ目」）
- **通知の設定（`agentNotify`）は受け側で見る。** mod は設定に依らず送る
- **印はタブが持ち（`awaitingInput`）、プロジェクト単位のドットはその集約**
  （`tabStore.awaitingProjectIds`）。消す処理を別に持たないので、消え残りが出ない。タブの印は
  そのタブを選んだ時点で下りる（`hasActivity` と同じ契機）
- **`hasActivity` に相乗りさせない。** あちらはベル由来の「何か出力があった」で、こちらは
  「答えるまで進まない」。意味が違うので色も分ける（`--success` の緑）
- **見えているものには何もしない。** ウィンドウがアクティブ（`windowFocused`）で、かつタブが
  描かれている（`isTabVisible`）なら、プロンプトは既に目の前にある

### デスクトップ通知（#318）

- **タスクバーの点滅と並べる。排他にしない**: トーストを見逃してもタスクバーには残っていて
  ほしい。通知だけ設定で切れる（`desktopNotify`。何を知らせるかの `agentNotify` とは別の軸）
- **判断の実体は `src-tauri/src/toast/mod.rs` の doc が正本**（AUMID とショートカット、
  プロセス AUMID を触らない理由、通知を保持しない理由）。ここに写しを置かない
  - トーストが出るにはスタートメニューのショートカットに AppUserModelID が要る（無いと
    バナーも出ず通知センターへ直行し、クリックも返らない）。Pike 自身がショートカットを用意する
  - **ショートカットに明示 AUMID を書いても、タスクバーのグループ化とジャンプリストは
    変わらない**（#318 で実機確認）。プロセス側の AUMID（`SetCurrentProcessExplicitAppUserModelID`）
    を設定していないためで、`os-integration.md` の「AUMID は明示設定しない」はそのまま保たれる
  - **開発版のショートカット（`Pike (dev).lnk`）は押しても使えない。** AUMID の登録専用で、
    デバッグビルドは `devUrl`（Vite）を読み、コンソールを隠す `windows_subsystem` も
    release にしか付かない
- **押されたことはプロトコルで受ける**（#334。`toast/activation.rs` の doc が正本）。
  通知センターへ移ったあとのクリックはインプロセスの `Activated` を通らないので、
  **経路をプロトコルに一本化する**（ショートカットに CLSID を書いた時点で、画面上の
  トーストもそちら側になる）。スキームはビルドで分ける（`pike:` / `pike-dev:`）
  - **行き先は 3 段に落ちる**（`lib.rs` の `try_handle_activation`）。タブが生きて
    いればそこへ、無ければそのプロジェクトのウィンドウを前へ、それも無ければ
    プロジェクトを開く。**通知は数時間後に押されうる**ので、タブが残っていないのは
    むしろ普通の側。だから通知そのものに pty とプロジェクトの両方を載せる
  - **Pike が走っていないときのクリックも同じ形**（Windows が `pike://` で起こす）。
    そのときは pty が無いので `CliAction::FocusProject` を積むだけにして、**前回の
    セッションを普通に復元してから**そのプロジェクトへ行く（App.vue）。
    **`window_projects` に seed しないこと**: フロントが復元を飛ばし、
    `project_add_open` の全量書き直しで前回開いていた他のウィンドウの記録が消える。
    `pike <dir>` では許されるが、通知のクリックは受け身の操作
  - **「同じ形」だが調停者は別**（#340）。走行中は Rust（`try_handle_activation` →
    `focus_or_build_project_window`）、コールドスタートはフロント（`restoreLastProject` の
    `focus`）で、**順序を持つのは後者だけ**（復元で開く子ウィンドウが出そろってから前に
    出す）。**通知の行き先を増やすときは 2 つとも見ること**
- **公式プラグインではクリックを受けられない**（`tauri-plugin-notification` の desktop 実装は
  `notify_rust` へ投げっぱなしで、クリックを受ける口が無い。`onAction` はモバイル専用。
  WebView2 の Web Notification も `granted` のままクリックがページへ返らない）
- `lib/notify.ts` は**押させない知らせ専用のまま**（トレイのヒントが使う）。**トレイの
  ヒント通知（#161）のクリックはいまも効いていない**が、これは同じ経路に載せ替えれば直る

## Claude のアカウントの解決（`CLAUDE_CONFIG_DIR`、#225）

Claude Code はこの環境変数で `~/.claude` の位置ごと差し替える（`projects/` も `sessions/` も
`.claude.json` もそこへ移る）ので、**集計・セッション一覧・レート取得の 3 つとも**
`claude_usage/config.rs` の `resolve` を通す（今動いているセッションの一覧は、今のプロジェクトの
アカウントをこれで解決したうえで、申告とホーム直下の候補からほかのアカウントも読む。`agent.md` の #633）。検出の順と `.envrc` を評価しない理由はそのファイルの
doc コメントが正本。issue の表題にある `CLAUDE_CONFIG_PATH` という変数は存在しない。

- **解決の順は「mod の申告 → `.envrc` → シェルの環境変数 → 既定」**（#299）。先頭だけが**実際に
  走った claude が見ていた場所**で、残りは起動前の予測。予測では取りこぼす構成が実在する
  （`claude` の起動ラッパーがシェル関数で `CLAUDE_CONFIG_DIR` を被せる運用では、`.envrc` にも
  シェルの環境変数にも現れない）
- **実在を確認できたディレクトリだけ採用する**。読めない値を `native_override` に残すと、
  `claude` を起動する側がそれを export して別の場所を作らせてしまう。確認できなければ検出
  そのものを無かったことにして既定へ落ちる
- Windows シェルは Pike のプロセス環境を見る（cmd / Git Bash は起動時に継承するので同じ値）。
  **PowerShell のプロファイルの中だけで設定した場合は拾えない**
- **検出に失敗しても黙って既定に落ちる**（`.bashrc` が `exec tmux` する、`.envrc` が `$(…)` を
  使う等）。プロジェクト単位の設定欄は作っていないので、気付ける場所は StatusBar のアカウント
  行（思っていたのと違うメールアドレスが出る）
- **`.claude.json` の場所は 2 通り**。`CLAUDE_CONFIG_DIR` を設定していればその中、**既定では
  `~/.claude` の中ではなく隣**の `~/.claude.json`（Windows・WSL の実機で確認）。上書きの有無で
  場所を決め、フォールバックしない（`read_account` の doc）
- **申告された dir が既定の `<ホーム>/.claude` なら上書きとして扱わない**（#710。`config.rs` の
  `classify` と `is_default_dir`）。申告は transcript の場所から取るので、既定の dir で
  動くセッションも `~/.claude` を申告する。上書き扱いにすると `~/.claude/.claude.json`（過去に
  `CLAUDE_CONFIG_DIR=$HOME/.claude` で起動した名残で、別のアカウントのまま残っていることがある）を
  読み、`claude` を起動する側もその値を `CLAUDE_CONFIG_DIR` に渡して、そのログインで動く
  - **`.envrc` かシェルの環境変数が `$HOME/.claude` を明示していれば上書きのまま**（そのときの
    claude は実際に中の `.claude.json` を読む）。申告だけからはこの 2 つを区別できない
  - mod の報告を引く鍵は `native_override` ではなく `ClaudeConfig::config_dir`（検出した dir。
    上書きにしなかった既定の dir の申告でも入り、何も検出していなければ `None`）。分けないと
    既定の dir のプロジェクトで報告を引けない。**検出が無いときに既定の dir で引かないこと**:
    起動ラッパーが別の dir を被せている構成で、別のアカウントの報告を重ねる
- アカウント（`.claude.json` の `oauthAccount`）は **`resolve` の中で一緒に読む**。あのファイルは
  Claude Code のカウンタ置き場でもあって数十 KB あり、稼働中は数十秒ごとに mtime が変わるので、
  mtime キーのキャッシュだと 30 秒ポーリングのたびに UNC 越しに全文を読む。中身が変わるのは
  ログインし直したときだけなので TTL に相乗りさせる
- 問い方とキャッシュは `shell_probe.rs`（エージェント検出と同じ `-lic` に相乗りする。`agent.md` の
  「同じシェルへの 2 つの問いは 1 本にまとめる」）。プロジェクトごとに違う入力は `.envrc` だけで、
  UNC 越しにただのファイルとして読めるので spawn が要らない
- コマンドは 3 つとも **`spawn_blocking` に逃がす**（`rust.md`）。`resolve` は WSL では対話
  ログインシェルを起こし（最長 10 秒、しかもロックを握ったまま）、候補の列挙は UNC 越しの
  `read_dir`、hook の削除はファイル I/O

### 申告（#299）

- **申告の仕組みは `src-tauri/src/agent_hook.rs` の doc が正本**（受け口の形）。要点だけ: mod が
  セッションの開始で `pike agent-hook` を起動し、stdin の JSON の `transcript_path` から設定
  ディレクトリが確定する。記録の場所が取れないときは、mod が組み立てた `config_dir` を使う
  （`WherePayload`。transcript を優先する）
- **走っている Pike へ知らせる経路は持たない。** 申告はファイルに書くだけで、反映は `resolve` の
  キャッシュが**そのファイルの mtime を見る**ことで起きる（`declarations_mtime`）。IPC で
  「捨てろ」と伝える形は、受け側がメインスレッドなので解決のロック（プローブ中も保持、最長
  30 秒）を待つあいだ UI が止まりうるうえ、WM_COPYDATA が Windows にしか無いぶん非 Windows
  だけ遅れ、申告 1 件で全プロジェクトの解決を捨てることになる。**入力の更新時刻を見れば
  3 つとも起きない**
- **申告の置き場はビルドで分けない**（`STORE_IDENTIFIER`）。申告は Pike のアプリ状態ではなく
  「この cwd はこの設定ディレクトリを使っている」という**利用者の環境についての観測**なので、
  開発版とインストール版で 1 本を共有する
- **申告のキーには `install_key` も入れる**（`Declaration::install`）。cwd だけだと、distro を
  2 つ持っていて両方に同じパスがあるときに片方の申告がもう片方へ返る。呼ばれたプロセスは自分が
  どの distro から呼ばれたかを知らない（`WSL_DISTRO_NAME` は `WSLENV` に載らない）ので、
  **ターミナルを開く側が環境変数で渡し、mod が `--install-key=` に写す**
- **`transcript_path` の分解に `Path` を使わない**。区切りの解釈はターゲット依存で、macOS では
  `\` がただの文字になる。Windows で走る Pike には WSL の `/home/...` と Windows の
  `C:\Users\...` の両方が届くので、両方を区切りとして扱う
- **捨てる口が要る**（`forget_declarations`）。申告は `.envrc` とシェルの環境変数より優先される
  ので、mod を止めたり、mod の届かない起動へ切り替えたりすると、**古い申告がそのプロジェクトを
  恒久的に古いアカウントへ縛る**。設定画面のゴミ箱がここを通る。hook の削除では捨てない
  （mod が動いていれば申告は生きている）

### 以前の版が登録した hook の削除（#718）

v0.78 までの Pike は `settings.json` に hook を登録していた。**登録する口は無く、残っている行を
消す口だけを持つ。** `pike agent-hook` の受け口の形は、残っている行が動き続けるように変えない。
消す口と `MOD_ENV` をなくすのは別の時期。

- **シェルごとに 1 度だけ聞いて、まとめて消す**（`useAgentHookCleanup.ts`。聞く条件の正本は
  あのファイルの doc）。**「マシンに 1 つ」の判断にしないこと**: `settings.json` の置き場はシェルで
  変わる。設定画面のボタンは、断った人と、今のシェル以外の distro のため
- **消す候補は、ホーム直下の設定ディレクトリらしいもの全部**（`candidate_dirs`）で、プロジェクトの
  シェルに絞らない（`shells_for_targets`）。hook はアカウントごとに登録していた。distro の一覧は
  フロントが渡す（設定タブが既に検出しているものを使い回し、Rust 側で `wsl.exe` を増やさない）
  - **一覧と削除の照合は同じ列挙を通す**（`target_dirs`）。ホームの外を指す `CLAUDE_CONFIG_DIR` を
    片方だけが足すと、承諾を得た宛先が消すところで断られる
- **`settings.json` は Claude Code 自身も書き戻すファイル**なので、Pike の行だけを消す。
  `serde_json` の `preserve_order` を有効にしてあるのは、触っていないキーまで並び替えて返さないため
- **`settings.json` は symlink でありうる**（dotfiles から配る構成、#320）。ここを踏むと**利用者の
  設定が消える**ので、読み書きは次を守る:
  - **UNC 越しに触らない。** `\\wsl.localhost` から見た WSL の symlink はリパースポイントで、
    Windows API は追従できず `NotFound` を返す。**読みも書きも distro の中で行う**
    （`fs::read_text` と `fs::write_bytes_atomic`。対になるので両方 `fs` に置く）。候補の列挙
    （`read_dir`）だけは UNC のままなので、リンクを辿る述語を使わない: 中身の有無は `exists()`
    ではなく `symlink_metadata()`、ディレクトリかの判定は `DirEntry::file_type()`（辿らない）
    ではなく `metadata()`（辿る）で見る。**後者が効くのはホスト側だけ**で、`~/.claude` ごと
    symlink にした WSL の構成は UNC の限界でどのみち中を読めない
  - **存在の判定に `-e` だけを使わない。** あれもリンクを辿るので、リンク先がまだ無い symlink
    （dotfiles を展開していないマシン）を「無い」と言う。`[ -e p ] || [ -L p ]` で「リンクはある」ほうへ落とし、
    `cat` の失敗として `Err` にする
  - **書き込みは元のモードを引き継ぐ**（`chmod --reference` / `set_permissions`）。tmp + `mv` は
    新しい inode を被せるので、0600 の設定が umask 次第で 0644 に緩む（`env` に鍵を置く人が
    いる）うえ、リンク先が dotfiles なら mode の差分が出る。一時ファイルの後始末も
    `mv` の失敗だけでなく `trap ... EXIT` で見る（`cat` が途中で落ちると `.tmp` が残る）
  - **「読めなかった」を「無い」と混ぜない。** 無ければ `None`（消すものが無い）、読めなければ
    `Err`（**書かない**）。混ぜると、読めないファイルを空とみなして丸ごと上書きする
  - **`rename` の前にリンクを辿る**（`fs::write_bytes_atomic`）。素朴な「一時ファイル ＋
    `rename`」は symlink そのものを置き換える。同じ理由で `agent_hook::write_atomic`（申告の
    置き場専用）を利用者のファイルに使わない
  - `agent_hook_uninstall` は「1 つでも消せれば成功」なので、承諾したあとに残った行は
    **フロントが知らせる**（`useAgentHookCleanup`）
  - **同じ盲点が `claude_usage::config` の読みに残っている**（既知の制約）。`.claude.json`
    （アカウント）と `CLAUDE_CONFIG_DIR` の実在確認（`is_dir`）は UNC 越しの `std::fs` のままなので、
    そこを symlink で配っている構成ではアカウントが空になるか、既定の `~/.claude` に落ちる。
    `.claude.json` は Claude Code が数十秒ごとに書き換えるカウンタ置き場なので symlink で配る
    動機が薄く、直すなら `resolve` ごと distro の中へ移すことになる
- **Pike の行かは、サブコマンドが語として一致するかで見る**（`is_pike_command`）。実行ファイルの
  綴りは見ない（開発版が書いた `target/debug` の絶対パスにも当てる）。**部分一致にしないこと**:
  `my-agent-hook.sh` のような利用者の hook まで消える
- **見せる行と消える行は同じ述語で決める**（`registered_commands` と `remove_from_event`）
- **足す前の形に戻す**（`remove_hook`）。空になった入れ物（`"SessionStart": []` / `"hooks": {}`）は
  畳む。元から空だったものは残す
  - **空にしたグループだけを落とす**（`retain_mut` の中で判定）。「1 つでも消したなら空の
    グループを全部落とす」だと、元から `"hooks": []` だった利用者のグループまで消える
  - **`Map::remove` を使わないこと。** `preserve_order` の下では `swap_remove` で、末尾のキーが
    削除位置へ動く＝あの feature を入れた理由を自分で壊す。`shift_remove` を使う
    （`preserve_order` を外すとコンパイルエラーになるので、意図が型で守られる）
