#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
branch=$(git branch --show-current)
case "$branch" in main|candidate|'') echo '请使用独立工作分支'; exit 1;; esac
git fetch origin --tags
git merge-base --is-ancestor origin/candidate HEAD
git diff --exit-code
test -z "$(git ls-files --others --exclude-standard)"
tag=$(python3 gate.py)
python3 smoke.py
if ! git diff --cached --quiet; then git commit -m "发布商品图标注 Mac $tag"; fi
test "$(git rev-parse HEAD)" != "$(git rev-parse origin/candidate)"
git push -u origin "$branch"
gh pr create --base candidate --head "$branch" --title "商品图标注 Mac $tag" --body "## Why
发布商品图标注 Mac ${tag}，保留旧版数据和自动升级路径。
请独立核验基线和当前提交，并在本 PR 留下验收结论。"
