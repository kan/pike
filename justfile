# Pike のタスクランナー。`just` で一覧、`just check` でコミット前チェック一式。
#
# レシピの実体は package.json の scripts に置いたまま、just はその薄いファサード
# にしてある（tauri CLI や CI の慣習で npm 経由が要るものを壊さないため）。例外は
# scripts/*.sh を呼ぶ E2E 同期系で、理由は下の windows-shell のコメントを参照。
# **スクリプトは `bash script.sh` の形で呼ぶこと**（`package.json` の scripts と同じ）。
# 直接呼ぶとファイルの実行ビットに依存する。Windows の Git Bash は shebang があれば
# 実行できてしまうので気付けず、macOS の CI で `Permission denied` になって初めて出た
# （v0.43.0 のリリースで実際に踏んだ）。

# レシピは Git Bash で走らせる。PATH 上の bash は WSL ランチャ
# （C:\Windows\System32\bash.exe）で、そちらには Windows 側の node / tauri /
# ImageMagick が無い。just の Windows 既定シェル（sh -c）に至っては PATH に存在
# しない。Git を別の場所に入れている場合は `just --shell <bash へのパス>` で上書き
# する（GitHub の windows runner はこのパスで合っている）。
set windows-shell := ["C:/Program Files/Git/bin/bash.exe", "-cu"]

# レシピ一覧を出す
default:
    @just --list --unsorted

# --- 開発 ---

# 開発版を起動する（identifier は com.pike.dev.debug なのでインストール版と共存できる）
dev:
    npm run tauri:dev

# Vite の dev サーバだけを起動する
dev-web:
    npm run dev

# インストーラまで含めた本番ビルド
build:
    npm run tauri build

# フロントだけビルドする（vue-tsc + vite）
build-web:
    npm run build

# 型検査を伴わずフロントの成果物だけ作る。CI の macOS ジョブ用で、あちらが要るのは
# `dist/`（`generate_context!` が読む）だけ。型検査は OS に依らないので Windows 側が持つ。
build-web-dist:
    npx vite build

# rg サイドカーバイナリを取得する（ビルド前に 1 回。バイナリは gitignore）
fetch-rg:
    bash scripts/download-rg.sh

# ポータブル版の zip を artifacts/portable/ に作る（先に `just build`。#451）
package-portable:
    bash scripts/package-portable.sh

# --- コミット前チェック ---

# コミット前チェック一式（lint / 型検査 / ドキュメント整合 / ショートカット照合 / TS のテスト / 整形 / clippy / test）。
# クレジットの照合は入れない: リリース PR で作り直すので、依存を更新した main とは食い違ってよい（#529）
check: lint typecheck check-docs check-shortcuts test-ts fmt-check clippy test

# Biome（src/ と tests/）
lint:
    npm run lint

# Biome の自動修正
fix:
    npm run lint:fix

# Vue SFC 込みの型検査（tsc ではなく vue-tsc を使うこと）
typecheck:
    npx vue-tsc --noEmit

# .claude/structure.md の構成・開発ノートの参照パス、マニュアルの画像とリンク
check-docs:
    npm run check:docs

# マニュアルの「プリセット別の早見表」と実装の割り当て表の照合（#280）
check-shortcuts:
    npm run check:shortcuts

# クレジット（src/assets/credits.json）が lockfile の依存と合っているか（#420。本文は読まない。
# `just check` には入れていない。手で確かめたいとき用）
check-credits:
    npm run check:credits

# クレジットを作り直す（ふだんはリリース PR が作り直す。ライセンスの本文を取りにネットワークへ出ることがある）
credits:
    npm run credits

# フロントの純粋なロジックのテスト（tests/*.test.ts。tsx で node:test を走らせる。#403）
test-ts:
    npm run test:ts

# rustfmt で整形する（設定は src-tauri/rustfmt.toml、#313）
[working-directory('src-tauri')]
fmt:
    cargo fmt

# 整形されているかだけ見る（書き換えない）。just check と CI が呼ぶ
[working-directory('src-tauri')]
fmt-check:
    cargo fmt --check

# clippy（警告もエラー扱い）
#
# **`--all-targets` が要る**（#382）。無しだと lib と bin しか見ないので、
# `#[cfg(test)]` の中だけが素通りする。`Cargo.toml` の `[lints.clippy]` を
# 入れたときに実測して分かった: テストコードに違反を仕込んでも何も出なかった。
#
# **feature の軸は開けたまま。** `--all-targets` は既定でない feature を有効に
# しないので、`lib.rs` の `#[cfg(feature = "e2e")]` は今も lint されない。
# 2 箇所だけなので `--all-features` のビルド時間を払っていない。e2e の側を
# 増やすなら、ここを見直すこと。
#
# **`--features verify` が要る**（#587）。検証バイナリ（`src/bin/`）は `required-features` の
# 陰にあり、付けないと `--all-targets` でも飛ばされる。clippy-deep も同じ
[working-directory('src-tauri')]
clippy:
    cargo clippy --all-targets --features verify -- -D warnings

# 棚卸し用の clippy（#382）。常時は当てない 3 つを足して見るだけで、`check` には
# 入れない（誤検出があり、CI を落とすため）。理由は src-tauri/Cargo.toml の
# `[lints.clippy]` の上のコメント。
[working-directory('src-tauri')]
clippy-deep:
    cargo clippy --all-targets --features verify -- -W clippy::redundant_clone -W clippy::needless_collect -W clippy::assigning_clones

# **`--lib` を外さない**（#719）。外すと、テストの無い bin（`main.rs` と検証バイナリ）の
# テストバイナリまでリンクして起動する。代わりに bin に書いたテストと doctest は走らないので、
# テストは lib の `#[cfg(test)]` に書く（bin に書くと `tests/verifyBins.test.ts` が落とす）。
# 検証バイナリの型検査は clippy が持つ。
#
# Rust のユニットテスト（lib だけ）
[working-directory('src-tauri')]
test:
    cargo test --lib

# --- 監査（security ワークフローと同じ内容） ---

# 依存の脆弱性を見る（cargo install cargo-audit が要る）
[working-directory('src-tauri')]
audit-cargo:
    cargo audit

# npm の依存を見る（本番依存のみ・critical だけ落とす）
audit-npm:
    npm audit --omit=dev --audit-level=critical

# --- E2E スクリーンショット ---

# 撮影用バイナリをビルドする（出力をパイプに通さないこと。CLAUDE.md 参照）
e2e-build:
    npm run e2e:build

# ja/en × light/dark の 4 バリアントを artifacts/screenshots へ撮影する
e2e:
    npm run e2e

# 撮影結果を docs/manual/img と docs/ へ同期する（ヒーロー画像の合成に magick が要る）
e2e-sync:
    bash scripts/sync-manual-images.sh
    bash scripts/sync-hero-images.sh

# 同期のドライラン
e2e-sync-check:
    bash scripts/sync-manual-images.sh --check
    bash scripts/sync-hero-images.sh --check
