---
paths:
  - "tests/**"
  - "src-tauri/src/bin/**"
---

# テスト方針

## 基本方針
- 自動テストは最小限。動作確認は手動（GUI で実挙動を確認）で行う
- Rust のユニットテストは純粋なロジック（パース処理等）にのみ書く
  - **置き場は lib（`app_lib`）の `#[cfg(test)]` だけ。** `just test` は `cargo test --lib` なので、bin（`main.rs` と `src/bin/`）に書いたテストと doctest は走らない（#719。テストの無い bin のテストバイナリをリンクしないため）。bin に書くと `tests/verifyBins.test.ts` が落とすが、**doctest は検査していない**
- フロントも**純粋なロジックだけ**テストを書く（`tests/*.test.ts`、`just test-ts`）
  - 走らせるのは `tsx --test`（Node 標準の `node:test`）。**vitest は入れていない**: `tsx` は `check-shortcuts` で既に使っていて、依存を増やさずに済む
  - 置き場を `src/` の外にしているのは、`vue-tsc` の対象（`src/` の DOM 向けの設定）に `node:` の型を持ち込まないため。テストのファイル自体は型検査されない（`tsx` は型を剥がして走らせるだけ）
  - テストにしたいロジックは、ストアから切り出して `src/lib/` の純粋な関数にする（`lib/syncMerge.ts` が例）
  - **例外として、ソースの綴りや設定を見張るテストが 4 つある**。専用の検査スクリプトを足さずに `just test-ts` と CI へ乗せるための置き場
    - `tests/e2eConfig.test.ts`（#506）: `tauri.e2e.conf.json` が写した main ウィンドウの設定が、表示倍率の引数を除いて `tauri.conf.json` と同じであることを確かめる
    - `tests/userSelect.test.ts`（#455）: `src/` の `.vue` / `.css` / `.ts` を読み、`user-select`（JS から要素のスタイルへ書く同じ指定を含む）を `none` 以外にする指定が `theme.css` の外に無いことを確かめる
    - `tests/projectStorage.test.ts`（#463）: `src/` の `.vue` / `.ts` を読み、プロジェクト id を後ろに繋ぐ localStorage の鍵の接頭辞（`pike:…:`）が `lib/projectStorage.ts` の表の外に無いことを確かめる
    - `tests/verifyBins.test.ts`（#587）: `src-tauri/src/bin/` の bin がすべて `Cargo.toml` の `[[bin]]` に `required-features = ["verify"]` 付きで載っていることと、`main.rs` と `src/bin/` に Rust のテストが無いこと（#719）を確かめる（下の「検証バイナリの置き場」）
- PTY / Docker / git などの外部プロセス依存部分は統合テストの対象外
- Vue コンポーネントのテストは当面スコープ外
- PTY / tmux / bollard の接続検証は `src-tauri/src/bin/` に小さい検証バイナリを作って `cargo run --features verify --bin verify_xxx` で確認する

## 検証バイナリの置き場
```
src-tauri/src/bin/
├── verify_pty.rs      # PTY + wsl.exe の接続確認
├── verify_tmux.rs     # tmux セッション管理の確認
├── verify_bollard.rs  # Docker socket 接続確認
├── verify_busy.rs     # 実行中プロセス判定（#178）。ConPTY / WSL の挙動確認なので中身ごと
│                      # Windows 専用（`mod imp` を 1 つの cfg で包む。非 Windows でも
│                      # cargo が拾うので main だけは常に生やす）
└── verify_toast.rs    # デスクトップ通知（#318 → #334）。AUMID と活性化 CLSID 付きの
                       # ショートカット、`pike-dev://` の登録、プロトコル活性化のトーストを
                       # 実機で見る（**通知センターからのクリックはそこでしか確かめられない**）。
                       # 同じく Windows 専用
```

各バイナリは単独で `cargo run --features verify --bin verify_xxx` できるように `fn main()` を持つ。
Tauri に依存しないこと。

**検証バイナリは `Cargo.toml` の `[[bin]]` に 1 つずつ書き、`required-features = ["verify"]` を付ける**（#587）。
tauri のバンドラは crate の bin をすべてインストーラと `.app` に同梱し、`required-features` を満たさない
bin だけを飛ばす。付け忘れると、利用者の配布物に検証バイナリが入る（v0.70.1 まではそうなっていた）。
書き忘れは `tests/verifyBins.test.ts` が `just check` で落とす。`just clippy` は
`--features verify` を付けて回すので、型検査と lint の対象からは外れない。**リンクできるかは `just check` では
確かめられない**（`just test` は lib だけをビルドする。#719）。検証バイナリを変えたら `cargo run` で確かめる。
