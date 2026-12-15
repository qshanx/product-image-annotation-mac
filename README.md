# 商品图标注 · Apple Silicon Mac

安装前保存草稿并退出 Codex 桌面。需要可用的 Git 和 Codex CLI。在 Releases 下载 Install-Mac.command.zip，解压后在终端执行 `bash ~/Downloads/Install-Mac.command`。新装与从本地预览版迁移使用同一入口。完成后重新打开 Codex。后台更新需要网络，已打开的画布请保存后重新打开。

## 发布约定

仅向 candidate 提交候选版本。每次发布都要提升 plugins/product-image-annotation/plugin.json 的三段数字版本。运行 bash deploy.sh 提交并推送，等待 Actions 完成。CI 核对版本、原生运行时、MCP 和画布后，以同一提交原子推进 main 和版本标签，随后生成正式 Release。发布失败时检查 Actions，修复前勿宣布成功。若标签已生成但 Release 失败，重跑同一次工作流。回滚使用已验证内容并提升版本重新发布，禁止覆盖旧标签。不得提交用户图片、配置或凭证。
