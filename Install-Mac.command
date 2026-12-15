#!/bin/bash
set -eu
test "$(uname -sm)" = "Darwin arm64"
command -v codex >/dev/null
git --version
codex plugin marketplace add https://github.com/qshanx/product-image-annotation-mac.git
codex plugin add product-image-annotation@product-image-preview
echo "已安装，请重新打开 Codex。"
