---
kind: upgrade-guide
description: "Web 服务器以 `compressionQuality` 取代 `compressionLevel`，并增加 Brotli 协商。"
---

# Web 服务器压缩改用 `compressionQuality`

[English](guide.md) | 中文

## 变更

`webserver` 插件不再接受 `compressionLevel`。仍在 profile、bundle、overlay 或 patch 中设置此键的配置会在校验时失败。请改用 `compressionQuality`：它接受 0 到 11 的整数压缩级别，gzip 会把大于 9 的值钳制到自身上限。

`compression` 设置现在接受 `auto`、`br`、`gzip` 和 `none`。随附的 Web 组合默认选择 quality 5 的 `auto`，因此符合条件的响应会在客户端接受时优先使用 Brotli，否则使用 gzip。部署可通过 `DSH_WEB_COMPRESSION` 和 `DSH_WEB_COMPRESSION_QUALITY` 覆盖这些组合默认值。

## 迁移

1. 在每个 `webserver` 配置行中，将 `compressionLevel` 重命名为 `compressionQuality`。例如，把 `compressionLevel: 1` 替换为 `compressionQuality: 1`。
2. 保留 `compression: gzip` 可维持仅 gzip 的行为；选择 `compression: auto` 则会优先协商 Brotli，再回退到 gzip。只有有意使用插件默认的“不压缩”行为时，才移除该设置。
3. 重启受影响的 profile，确认组合后的 `webserver` 配置不含 `compressionLevel`。启用压缩后，确认符合条件的响应携带协商得到的 `Content-Encoding` 和 `Vary: Accept-Encoding` 响应头。
