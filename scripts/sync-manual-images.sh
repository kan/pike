#!/usr/bin/env bash
#
# sync-manual-images.sh — E2E 内枠スクショ（artifacts/screenshots）をマニュアル画像
# （docs/manual/img）へ同期する。
#
# E2E は `{画面}-{lang}-{theme}.png` で撮る（artifacts/ は gitignore）。マニュアルは
# GitHub の light/dark 切替（<picture> + prefers-color-scheme）に対応するため、各画像を
# `{別名}.png`（dark 既定・<img> フォールバック）と `{別名}-light.png`（light 上書き）の
# 2 枚で持つ。下の MAP で「マニュアル名 ← E2E ベース名」を対応づけ、ja の dark/light を
# それぞれコピーする。
#
# 外枠付きヒーロー（overview / README の screenshot-*）は frame-screenshot.sh で別途生成
# するためこの MAP には含めない。
#
# 使い方:
#   scripts/sync-manual-images.sh --check      # ドライラン（更新予定・差分有無を表示）
#   scripts/sync-manual-images.sh              # docs/manual/img へ実コピー（dark + light）
#
# オプション（環境変数）:
#   LANG_=ja|en    選ぶ言語（既定 ja）
#   OUTDIR=<dir>   出力先（既定 docs/manual/img。テスト時に別ディレクトリへ逃がせる）
#
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SRCDIR="$REPO_ROOT/artifacts/screenshots"
OUTDIR=${OUTDIR:-"$REPO_ROOT/docs/manual/img"}
LANG_SEL=${LANG_:-ja}

# マニュアル名 ← E2E ベース名（frameless 内枠のみ。overview 等の framed ヒーローは含めない）。
MAP=(
  "project-panel:project-panel"
  "file-panel:file-panel"
  "settings-overview:settings"
  "git-graph:git-graph"
  "git-sync-menu:git-sync-menu"
  "terminal-agent-buttons:terminal"
  "agent-status:agent-status"
  "agent-sessions:agent-sessions"
  "docker:docker-panel"
  "search:search-panel"
  "issues:issues-panel"
  "ci:ci-panel"
  "tasks:tasks-panel"
  "command-palette:quickopen"
  "markdown-preview:markdown-preview"
  "image-viewer:image-viewer"
  "worktree-selector:worktree-selector"
  "worktree-create:worktree-create"
  "branch-switcher:branch-switcher"
  "screen-layout:screen-layout"
  "sidebar-dual:sidebar-dual"
  "global-editor:global-editor"
  "global-terminal:global-terminal"
  "settings-shells:settings-shells"
  "shell-dropdown:shell-dropdown"
  "project-switcher:project-switcher"
  # 既に撮っていたのにマニュアルが使っていなかったぶん（v0.43.0 の棚卸しで追加）
  "outline-panel:outline-panel"
  "diff-tab:diff-tab"
  "history-tab:history-tab"
  "csv-preview:csv-preview"
  "json-preview:json-preview"
  "mermaid-preview:mermaid-preview"
  "svg-preview:svg-preview"
  "pdf-tab:pdf-tab"
  # v0.43.0 で新しく撮るもの
  "problems-panel:problems-panel"
  "git-operation:git-operation"
  "editor-conflict:editor-conflict"
  # v0.49.0 で新しく撮るもの
  "split-panes:split-panes"
  "agent-menu:agent-menu"
  "settings-agents:settings-agents"
  # v0.52.0 で新しく撮るもの
  "terminal-path-confirm:terminal-path-confirm"
  # v0.53.0 で新しく撮るもの
  "editor-too-large:editor-too-large"
  # v0.56.0 で新しく撮るもの
  "commit-tab:commit-tab"
  # v0.57.0 で新しく撮るもの
  "search-replace:search-replace"
  "settings-sync:settings-sync"
  "sync-conflicts:sync-conflicts"
  # v0.59.0 で新しく撮るもの（#418）
  "vue-preview:vue-preview"
  "vue-preview-form:vue-preview-form"
  "vue-preview-install:vue-preview-install"
  # v0.66.0 で新しく撮るもの（#510）
  "editor-blame:editor-blame"
)

check=0
[ "${1:-}" = "--check" ] && check=1

updated=0 missing=0 same=0

# 1 ファイルを同期する（src → dst）。存在確認・差分確認・--check を共通化。
sync_one() {
  local src=$1 dst=$2
  local label
  label=$(basename "$dst")
  if [ ! -f "$src" ]; then
    echo "MISSING  $label  ← $(basename "$src") (source not found — run npm run e2e)"
    missing=$((missing + 1))
    return
  fi
  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
    echo "SAME     $label"
    same=$((same + 1))
    return
  fi
  if [ "$check" = 1 ]; then
    echo "WOULD    $label  ← $(basename "$src")"
  else
    mkdir -p "$OUTDIR"
    cp "$src" "$dst"
    echo "COPIED   $label  ← $(basename "$src")"
  fi
  updated=$((updated + 1))
}

for pair in "${MAP[@]}"; do
  manual=${pair%%:*}
  e2e=${pair##*:}
  sync_one "$SRCDIR/$e2e-$LANG_SEL-dark.png" "$OUTDIR/$manual.png"
  sync_one "$SRCDIR/$e2e-$LANG_SEL-light.png" "$OUTDIR/$manual-light.png"
done

echo ""
echo "対応 ${#MAP[@]} 画面 (dark + light): 更新 $updated / 同一 $same / ソース欠落 $missing"
[ "$check" = 1 ] && echo "(--check: ドライラン。実コピーは引数なしで実行)"
# SYNC_STRICT=1（CI の Screenshots ワークフロー、#506）なら撮影元の欠けで落とす。欠けた画像は
# 古いまま残り、PR の差分にも出ないので気付けない。
if [ "${SYNC_STRICT:-}" = 1 ] && [ "$missing" -gt 0 ]; then
  echo "ソース欠落が $missing 件ある（SYNC_STRICT）" >&2
  exit 1
fi
# 末尾が条件式のままだと、--check なしの通常実行で終了コードが 1 になり、
# `sync-manual-images.sh && sync-hero-images.sh` のように繋いだとき後続が走らない。
exit 0
