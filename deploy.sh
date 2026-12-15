#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
test "$(git branch --show-current)" = candidate
git fetch origin --tags
git merge-base --is-ancestor origin/main HEAD
git add -f -- .agents/plugins/marketplace.json plugins/product-image-annotation .github/workflows/release.yml Install-Mac.command README.md gate.py smoke.py deploy.sh
tag=$(python3 gate.py)
python3 smoke.py
git commit -m "发布商品图标注 Mac $tag"
sha=$(git rev-parse HEAD)
git push origin candidate
for i in {1..30}; do
 run=$(gh run list --commit "$sha" --branch candidate --json databaseId --jq '.[0].databaseId // empty')
 if [ -n "$run" ]; then
  gh run watch "$run" --exit-status
  test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$sha"
  gh release view "$tag" --json url --jq .url
  exit 0
 fi
 sleep 3
done
exit 1
