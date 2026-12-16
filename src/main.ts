import { createPinia } from 'pinia'
import { createApp } from 'vue'
import App from './App.vue'
import './assets/theme.css'
import { installErrorLogging } from './lib/errorLog'
import { initPortable } from './lib/portable'
import { logFrontend } from './lib/tauri'

async function bootstrap() {
  // E2E 撮影ビルド (issue #142) でのみ wdio guest を初期化し、Tauri invoke を
  // モック可能にする。Pike が最初の invoke を呼ぶ前にラップを仕込むため mount 前に
  // await する。通常ビルドでは __PIKE_E2E__ が false 定数となり、この分岐ごと
  // Rollup が除去する（guest は本番バンドルに含まれない）。
  if (__PIKE_E2E__) {
    // e2e セットアップは撮影専用の補助であり、失敗しても本体の起動を止めない。
    // invoke モックの経路は lib/tauri.ts 側（唯一の invoke チョークポイント）に持つ。
    try {
      const { init } = await import('@wdio/tauri-plugin')
      await init()
    } catch (e) {
      console.error('[e2e] setup failed (continuing to mount):', e)
    }
  }

  // ストアを作る前に要る（理由は `lib/portable.ts`）。
  await initPortable()

  const app = createApp(App)
  // mount より前に張る。起動直後の描画で出たエラーも残すため（#415）。
  installErrorLogging(app, logFrontend)
  app.use(createPinia())
  app.mount('#app')

  // E2E 撮影の再現性固定用に、テーマ・言語をリロードなしで切り替える制御 API を
  // 露出する（issue #142）。localStorage + reload 方式だと wdio プラグインの
  // runtime capability が reload 後に失効し、フォーカス補助の警告が氾濫するため、
  // store の reactive ref を直接更新して即時反映させる。本番では分岐ごと除去される。
  if (__PIKE_E2E__) {
    const { useSettingsStore, defaults: defaultSettings } = await import('./stores/settings')
    const { AGENTS } = await import('./lib/agents')
    const { useTabStore } = await import('./stores/tabs')
    const { useProjectStore } = await import('./stores/project')
    const { useSidebarStore } = await import('./stores/sidebar')
    const { useWorktreeStore } = await import('./stores/worktree')
    const { useGitStore } = await import('./stores/git')
    const { useAgentUsageStore } = await import('./stores/agentUsage')
    const { useEditorInfo } = await import('./composables/useEditorInfo')
    const { ptyRouter } = await import('./composables/usePtyRouter')
    const { dialogOpen, useConfirmDialog } = await import('./composables/useConfirmDialog')
    const { elevated, globalMode } = await import('./lib/window')
    const settings = useSettingsStore()
    const tabs = useTabStore()
    const project = useProjectStore()
    const sidebar = useSidebarStore()
    const worktree = useWorktreeStore()
    // 撮影を 1 タブに保つため、ファイル系コンテンツタブを閉じる補助（media 系ヘルパー用）。
    const closeContentTabs = () => {
      for (const t of [...tabs.tabs]) {
        if (
          t.kind === 'editor' ||
          t.kind === 'preview' ||
          t.kind === 'diff' ||
          t.kind === 'history' ||
          t.kind === 'pdf'
        ) {
          void tabs.closeTab(t.id)
        }
      }
    }
    ;(window as unknown as { __pikeE2E?: Record<string, unknown> }).__pikeE2E = {
      // 撮影機と、先に走った撮影から持ち込まれる状態を消す（#506）。どれも手元と CI で
      // 画像が食い違った元: 撮影用プロファイルに残った設定（トレイに残す等）、管理者として
      // 動く CI のランナーの「管理者」表示、前の spec が差した Git の状態、撮影機の実際の
      // Claude の使用量。使用量は `prepare()` が取得を先に失敗させてあるので、空にすれば
      // ポーリングで戻らない。**言語とテーマより前に呼ぶ**（設定を既定に戻すので）。
      resetState: () => {
        settings.applySyncedSettings({ ...defaultSettings() })
        elevated.value = false
        useGitStore().status = null
        for (const agent of AGENTS) useAgentUsageStore(agent.id).usage = null
      },
      setLanguage: (lang: string) => {
        settings.language = lang
      },
      setDarkMode: (dark: boolean) => {
        // `darkMode` は解決結果の computed なので、書くのはモードのほう（#310）。
        // 撮影は明暗を明示するので、システム追従は使わない。
        settings.themeMode = dark ? 'dark' : 'light'
        // 撮影の light/dark を画面全体で統一するため、エディタ・ターミナルのテーマも
        // app モードに合わせる（既定では両者は darkMode と独立の設定だが、スクショでは揃える）。
        settings.editorThemeName = dark ? 'One Dark' : 'Default Light'
        settings.colorSchemeName = dark ? 'Default Dark' : 'Solarized Light'
      },
      openSwitcher: () => {
        project.showSwitcher = true
      },
      closeSwitcher: () => {
        project.showSwitcher = false
      },
      openSettings: () => {
        project.showSwitcher = false
        tabs.addSettingsTab()
      },
      // エージェント状態タブ。集計は 30 秒ポーリング + 外部 CLI 依存なので、invoke を
      // 待たずにストアへ直接差す。
      // 引数は id → `AgentUsage`（#263 で 3 つのストアが 1 本に畳まれた）。
      openAgentStatus: (agents: Record<string, unknown>) => {
        project.showSwitcher = false
        for (const [id, usage] of Object.entries(agents)) {
          useAgentUsageStore(id as never).usage = usage as never
        }
        tabs.addAgentStatusTab()
      },
      // エージェントが動いているターミナル（#437）。実際は同梱の mod が知らせる状態を、
      // タブへ直接差す。**状態タブを開いたあとに呼ぶこと**: 入力待ちの印はタブを選ぶと
      // 下りるので、ターミナルを足している最中（足したものが選ばれる）に立てると消える。
      addTerminals: (titles: string[]) => {
        for (const title of titles) tabs.addTerminalTab({ shell: { kind: 'powershell' }, title })
      },
      setAgentRuns: (runs: Array<{ run: unknown; awaiting?: boolean }>) => {
        const terminals = tabs.tabs.filter((t) => t.kind === 'terminal')
        runs.forEach(({ run, awaiting }, i) => {
          const tab = terminals[i]
          if (!tab) return
          tabs.setAgentRun(tab.id, run as never)
          tabs.markTabAwaiting(tab.id, awaiting === true)
        })
      },
      // シェル一覧ドロップダウン(▾)は globalMode か Windows プロジェクトでのみ出る。
      // WSL 検出でシェルプロファイルを揃えてから globalMode を立てる。
      enterGlobalMode: () => {
        project.showSwitcher = false
        // global モードはプロジェクトレス。currentProject を残すと git のバックグラウンド
        // 更新が擬似 root で走りブランチが再表示されるため null にし、git ステータスと
        // エディタ情報（行/列/エンコード/言語）もクリアして StatusBar を素にする。
        project.currentProject = null
        useGitStore().status = null
        useEditorInfo().clear()
        void (async () => {
          try {
            const { detectWslDistros } = await import('./lib/tauri')
            settings.syncShellProfiles(await detectWslDistros())
          } catch {
            // 検出失敗時はデフォルトのプロファイルのまま globalMode に入る
          }
          globalMode.value = true
        })()
      },
      // invoke モックでパネルを撮るための擬似プロジェクト。root を持つ
      // currentProject を差すと activeRoot が定まり、Git/Docker/ファイルツリー等の
      // invoke 駆動パネルが有効になる。データ自体はテスト側の invoke モックが返す。
      // `remoteUrl` は既定で持たせない。付けると StatusBar にリポジトリリンクが増えて
      // 既存の撮影が変わるので、要る spec（issue パネル）だけが渡す。
      // `root` を変えられるのは、root ごとに覚える検出（CI パネルの設定の有無、#457）を
      // 撮影のモックで取り直させるため。全 spec が 1 つのアプリを共有するので、既定の root は
      // 先行する spec がモック無しで聞いた答えを覚えている。
      setFakeProject: (opts?: { remoteUrl?: string; root?: string }) => {
        project.showSwitcher = false
        project.currentProject = {
          id: 'e2e-demo',
          name: 'demo-app',
          root: opts?.root ?? 'C:/Users/dev/demo-app',
          shell: { kind: 'powershell' },
          pinnedTabs: [],
          lastOpened: '2026-01-01T00:00:00Z',
          remoteUrl: opts?.remoteUrl,
        }
        // Git の状態を今のモックで取り直す。ルートが前の撮影と同じだと取り直しが起きず、
        // `resetState` が空にした状態のまま（ステータスバーのブランチが消える）になる。
        // **終わるまで待たせる**: 待たないと、後から `setGitStatus` で差した状態を取り直しの
        // 答えが上書きする。
        return useGitStore().refreshStatus()
      },
      openPanel: (name: string) => {
        sidebar.openPanel(name as Parameters<typeof sidebar.openPanel>[0])
      },
      // パネルを左右のどちらのサイドバーに置くか（#749 / #761）。設定の `sidebarIcons` を書くので、
      // 次の撮影では `resetState` が既定（全部左）へ戻す。**`openPanel` より前に呼ぶ**（開く側が変わる）。
      setPanelSide: (name: string, side: 'left' | 'right') => {
        settings.setSidebarIconSide(name as Parameters<typeof sidebar.openPanel>[0], side)
      },
      // パネルを閉じる（左右とも）。開いているパネルは永続化されるので、前の spec が開いたものが残る
      // （Git パネルが開いていると子 webview を作らない。#396 / #418）。
      closePanel: () => {
        sidebar.closeAll()
      },
      // ファイルツリーの git ステータス色を撮るため、gitStore.status を直接セットする。
      // 通常 git status はフェッチ駆動だが、files パネルだけ開くと発火しないため。
      setGitStatus: (status: unknown) => {
        useGitStore().status = status as ReturnType<typeof useGitStore>['status']
      },
      // E2E は @wdio/tauri-service が 1 つのアプリを全 spec で共有するため、先行 spec が
      // 開いたタブ（media.ts の spec.pdf 等）やサイドバーパネルが後続の撮影に残る。各撮影を
      // 素の状態から始めるため、prepare() でこれを await して全タブを閉じ、サイドバーも畳み、
      // グローバルモードも解除する（global 系 spec の設定が後続に残らないよう）。globalMode を
      // 先に false へ戻してから閉じることで「global で全タブを閉じるとウィンドウ close」を避ける。
      // パネル系 spec は prepare の後に openPanel、global 系は enterGlobalMode で開き直す。
      resetTabs: () => {
        globalMode.value = false
        sidebar.closeAll()
        // **作業領域の分割も戻す（#308）。** タブを閉じても `split` と `focusedPane` は
        // 残るので、分割を撮った次の it は空の左ペインから始まり、そこで開いたタブが
        // 右へ入る（分割の撮影を足したときに、後続の撮影が丸ごとそうなった）。
        tabs.split = false
        tabs.focusedPane = 'left'
        return tabs.clearAllTabs()
      },
      // グローバルモードのエディタ撮影用に、複数ファイルを 1 ファイル 1 タブで開く
      // （openEditor は 1 枚に絞るが、こちらは複数タブを残す）。
      openEditors: (files: { path: string; content: string }[]) => {
        project.showSwitcher = false
        for (const t of [...tabs.tabs]) {
          if (t.kind === 'editor') void tabs.closeTab(t.id)
        }
        for (const f of files) tabs.addEditorTab({ path: f.path, initialContent: f.content })
      },
      // QuickOpen（Ctrl+P）を開く。開いた時に list_project_files 等をフェッチするので
      // モックは呼ぶ前に設定する。
      openQuickOpen: () => {
        project.showSwitcher = false
        project.showQuickOpen = true
      },
      // 各撮影を素の状態から始めるため、前の spec で開いたままの overlay を閉じる。
      // ProjectSwitcher / QuickOpen は store、StatusBar の worktree ドロップダウン等は
      // window mousedown で閉じる popover なので合成 mousedown で畳む。
      closeOverlays: () => {
        project.showSwitcher = false
        project.showQuickOpen = false
        window.dispatchEvent(new MouseEvent('mousedown'))
        // 確認ダイアログも閉じる（terminal-path-confirm は開いたまま撮って終わる）。残すと
        // 次の撮影に写り込み、子 webview を使う画面（Vue のプレビュー）は「手前に浮くものが
        // あるあいだは隠す」に当たって描かれない。
        if (dialogOpen()) useConfirmDialog().respond(false)
        // worktree の作成ダイアログも閉じる（worktree-create は開いたまま撮って終わる）。残すと
        // 後の撮影（設定画面、Mermaid のプレビューなど）の上に重なって写る。
        worktree.createDialogOpen = false
      },
      // worktree セレクタは worktrees が 2 件以上の時だけ表示される。git_worktree_list を
      // モックした上でこれを呼ぶと一覧が入り StatusBar にセレクタが出る。
      loadWorktrees: () => {
        void worktree.loadWorktrees()
      },
      // エディタ/プレビュー/アウトライン撮影用に、決定的な内容でエディタタブを開く。
      // initialContent を渡すと EditorTab は fs_read_file を読まずその内容で描画するため
      // invoke モック不要。initialViewMode は markdown 等プレビュー可能な拡張子でのみ効く。
      // 既存エディタタブは data-testid/セレクタ競合を避けるため閉じてから開く。
      // 本文を渡さずにエディタタブを開く（読み込みを `fs_read_file` の invoke モックに任せる）。
      // 読み込み結果で出し分ける画面（大きすぎるファイル #362 など）を撮るため。
      openEditorFromDisk: (path: string) => {
        project.showSwitcher = false
        for (const t of [...tabs.tabs]) {
          if (t.kind === 'editor') void tabs.closeTab(t.id)
        }
        tabs.addEditorTab({ path })
      },
      // いま見ているエディタの blame の表示を切り替える（#510。パレットの切り替えと同じ経路）。
      toggleBlame: async (kind: 'inline' | 'gutter') => {
        const { useOutlineSource } = await import('./composables/useOutlineSource')
        useOutlineSource().current.value?.toggleBlame(kind)
      },
      openEditor: (opts: { path: string; content: string; viewMode?: 'edit' | 'split' | 'preview' }) => {
        project.showSwitcher = false
        for (const t of [...tabs.tabs]) {
          if (t.kind === 'editor') void tabs.closeTab(t.id)
        }
        tabs.addEditorTab({ path: opts.path, initialContent: opts.content, initialViewMode: opts.viewMode })
      },
      // vue-preview の有無を聞き直す（#418）。答えは `ASK_TTL`（60 秒）のあいだ覚えるので、
      // `vue_preview_available` のモックを差し替えた spec は、これで取り直さないと前の答えで描く。
      redetectVuePreview: async () => {
        const { useVuePreviewStore } = await import('./stores/vuePreview')
        await useVuePreviewStore().detect(project.shellForIO, project.activeRoot ?? '', true)
      },
      // 画像ビューワ（PreviewTab）を dataUrl 直指定で開く（fs_read_file_base64 不要）。
      openImage: (opts: { path: string; dataUrl: string }) => {
        project.showSwitcher = false
        closeContentTabs()
        tabs.addPreviewTab({ path: opts.path, dataUrl: opts.dataUrl })
      },
      // 差分タブ（DiffTab）を unified diff 文字列直指定で開く（invoke 不要）。
      openDiff: (opts: { filePath: string; diff: string }) => {
        project.showSwitcher = false
        closeContentTabs()
        tabs.addDiffTab({ filePath: opts.filePath, root: project.activeRoot, diff: opts.diff })
      },
      // ファイル履歴タブ（HistoryTab）を開く。onMounted で git_log_file を叩くのでモック前提。
      openHistory: (opts: { filePath: string }) => {
        project.showSwitcher = false
        closeContentTabs()
        tabs.addHistoryTab({ filePath: opts.filePath, root: project.activeRoot })
      },
      // PDF タブ（PdfTab）を開く。onMounted で fs_read_file_base64 を叩くのでモック前提。
      openPdf: (opts: { path: string }) => {
        project.showSwitcher = false
        closeContentTabs()
        tabs.addPdfTab({ path: opts.path })
      },
      // ターミナルを 1 枚開く（pty_spawn はモックして実プロセスは起動しない）。
      // 複数あると data-testid が競合するので、既存ターミナルは閉じてから開く。
      openTerminal: () => {
        project.showSwitcher = false
        for (const t of [...tabs.tabs]) {
          if (t.kind === 'terminal') void tabs.closeTab(t.id)
        }
        tabs.addTerminalTab({ shell: { kind: 'powershell' } })
      },
      // 作業領域の分割（#308）の撮影用。いま見ているタブを右のペインへ送る
      // （`moveTabToPane` がそこで split を立てる）。キーの経路（`Ctrl+\`）を叩かないのは、
      // ショートカットのプリセット（#261）に依存しない撮影にするため。
      moveActiveTabRight: () => {
        if (tabs.activeTabId) tabs.moveTabToPane(tabs.activeTabId, 'right')
      },
      // pty_output と同じ経路で合成出力を xterm に流す（実 PTY 非依存の撮影用）。
      feedTerminal: (id: string, data: string) => {
        ptyRouter.feed(id, data)
      },
      // アクティブなターミナルタブの ptyId を解決して合成出力を流す。
      // id はタブごとにフロントが決める（#459）ので、閉じたタブの unregister と競合しない。
      feedActiveTerminal: (data: string) => {
        const active = tabs.tabs.find((t) => t.id === tabs.activeTabId)
        if (active?.kind === 'terminal' && active.ptyId) {
          ptyRouter.feed(active.ptyId, data)
        }
      },
    }
  }
}

void bootstrap()
