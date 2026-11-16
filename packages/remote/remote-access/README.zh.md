---
description: "配对闸门、可吊销设备注册表、loopback 反向代理，以及 URL/QR 与 `/remote/*` 控制面消费方。"
kind: "package-reference"
---
# @deepseek-ai/dsh-remote-access

[English](README.md) | 中文

## 概述

`dsh-remote-access` 让手机或第二台浏览器经 `dsh-remote-tunnel` 打开的隧道配对到宿主 Web GUI，并保持该暴露面被围栏。一行 `dsh web remote: <url>` 加终端二维码完成设备配对（一次性 token，15 分钟 TTL）；配对 cookie 随后把守每个请求与 WebSocket 升级，每日使用滑动前进 30 天，闲置 30 天自动解绑。它为 shell 工具注册 `DSH_REMOTE_URL`，并服务界面内面板驱动的 `/remote/*` 控制面。代理是唯一的公网信任边界：转发流量上现有 `/api` 信任栅栏原样生效。

## 目录

- [安全模型](#security-model)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----
<a id="security-model"></a>
## 安全模型

代理是唯一的公网信任边界。`GET /pair/<token>` 消费一次性配对 token（单活跃，15 分钟 TTL）并 302 种下 `HttpOnly; Secure; SameSite=Strict; Path=/` cookie，绑定到新签发的设备 id；其余每个请求与升级都必须携带"设备绑定仍在 30 天不活跃窗口内"的有效 cookie，且放行即滑动窗口——每个 UTC 日的首个放行请求会以全新 30 天 `Max-Age` 重发 cookie，每日使用永不需重新配对，而闲置满 30 天会自动解绑设备——不存在基于 Host 或地址的捷径，因为隧道背后所有连接都来自 loopback 地址、Host 头又由客户端控制——否则 401 并展示配对提示页。通过控制面吊销设备会立刻终止其 cookie：下一次请求即 401，已建立的 WebSocket 会在下一次重新授权（30 秒）时断开，而不是等重连。配对、吊销、改名与停止只有在设备表写入落盘后才返回成功；写盘失败返回 500，不伪报持久成功。吊销、改名与停止保留内存中的决定以便重试；配对失败则移除尚未签发 cookie 的新设备。`--remote-reset` 轮换密钥并吊销整个注册表。失败的配对尝试计入两张有界预算表：每个（客户端地址、User-Agent）桶每 10 分钟 10 次，另有 10 倍于单桶的地址级总预算，防止轮换 UA 无限更新尝试次数；`Retry-After` 给出剩余秒数，位于可信边缘之后的部署可自行提供桶键，正确的 token 永远成功并清零两类窗口。转发请求的 Host 被改写为 webserver 的绑定权威（随附默认即 loopback）、移除浏览器信任头、剥除前面某一跳盖下的转发头（`Forwarded`、`X-Forwarded-For`、`X-Forwarded-Host`、`X-Forwarded-Proto`、`X-Real-IP`、`True-Client-IP`、`CF-Connecting-IP`）并盖上 `x-dsh-proxied: 1` 标记（入站同名头被剥除），现有 `/api` 信任栅栏原样生效，`/remote/*` 控制面也能据此区分隧道流量与桌面 loopback；本仓库之外的插件共用栅栏把上述任一转发头读作「中间有代理」，转发它们会让配对 cookie 已准入的路由答 403；因此设置/凭据/agent-preset 端点持有效 cookie 即可达——Web UI 在非 loopback 页面上将其保留在按会话的内存作用域，本机原生对话框仍仅限本地。WebSocket 升级走同一闸门；上游握手完成前到达的下行帧在字节界内缓冲，帧级与发送队列上限拒绝洪泛连接。隧道生命周期是一台相位机——`starting`、`open`、`retrying`、`failed`、`stopped`——经 `GET /remote/state` 暴露尝试次数、下次重试时刻与最后错误，并由转发的 `remote/status` 事件镜像（不含配对 URL）；会话在 60 秒内退出仍计入 5 次预算而不是退还，预算耗尽停在 `failed` 直到 `POST /remote/retry`。`POST /remote/stop` 吊销所有设备、作废未使用的配对 token、关闭隧道并取消重试，因此先前复制的二维码无法配对；配对保持拒绝直到 `POST /remote/start`。每次打开只铸一个配对 URL——终端打印它，面板从 `GET /remote/state` adopt 同一个码，而不再铸一个会作废终端二维码的竞争 token——并显示链接自身剩余时间；快速模式下域名轮换会迫使手机重新配对（配对 cookie 绑定主机名），而命名隧道（`mode: named`，见 [`dsh-remote-tunnel`](../remote-tunnel/README.zh.md)）保持域名稳定，滑动的 30 天窗口可跨重启继续生效。隧道下的传输层保活：代理把 gateway 可配置的 WebSocket Ping（`websocketHeartbeatIntervalMs`，默认 30 秒）转发到访客连接，隧道边缘不会回收空闲连接；连续三次 ping 无 pong 即关闭中继对，离开的客户端不再占用其流。

`websocketCompression` 默认为 `deflate`：代理在面向远端的 WebSocket hop 上协商 `permessage-deflate`，以 1,024 字节为阈值压缩帧，并在面向 Host 的拨号上拒绝该扩展，使一个下行载荷只 inflate 一次而不必被 deflate 两次；`none` 连面向远端的一跳也关闭。两个性质界定了这项选择：即使 Web 服务器绑定了具体接口地址，面向 Host 的一跳仍留在本机内——代理拨的是该服务器刚在同一台机器上绑定的地址，内核从本地路由表经 loopback 应答，没有接口承载这些字节；这些设置也都不描述 Cloudflare 如何处理独立的浏览器侧链路。在 loopback 上以 1.4 MiB opening 加 1,000 delta 回答实测，Host 向一跳的改动把整链路进程 CPU 降低约 25%，而面向远端的 wire 字节完全一致。

-----

<a id="model-experience"></a>
## 模型体验

Indirectly, through the `DSH_REMOTE_URL` shell-env contribution this package registers; the shell tools own what reaches a model request.

#### KV Cache effect

None; the contribution adds one per-shell environment value and does not touch request assembly.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **UI 收窄的特权面** — Web UI 在非 loopback 页面上把设置、凭据与 agent-preset 编辑保留在按会话的内存作用域，本机原生对话框仍仅限本地；端点本身在配对认证之后可达。把特权面整体置于配对认证之后，待认证层经过真实使用后再评估。
- **一次性配对 token** — 二维码编码的是单次使用、15 分钟 TTL 的 token；消费或过期后，请在界面内面板点"刷新二维码"或重启 `dsh web --remote` 以获取新 token。`--remote-reset` 轮换密钥并吊销所有设备。
- **控制面仅限桌面浏览器** — 每条 `/remote/*` 路由先以 `x-dsh-proxied` 标记拒绝隧道流量，再套用 Connection 的 Host/Origin 栅栏与浏览器认证，只服务 `owner` principal；没有 Connection 行的部署答 403，而不是把配对签发暴露出去。因此已配对手机无法经隧道管理设备，控制面仍必须只从宿主机可达。
- **已建立的 WebSocket 不会在吊销瞬间断开** — HTTP 请求与新的升级被立刻拒绝，代理每 30 秒重跑一次闸门，所以活着的继电连接在该窗口内断开，而不是吊销的同一瞬间。

<a id="dev-note"></a>
### 不变量归属

未发布运行时不变量伴生文件，因为配对门与代理状态已由本包测试端到端覆盖；没有需要在启动时复核的所属关系。

### 开发备注

<details>
<summary>信任边界事实</summary>

loopback 代理是唯一的公网信任边界：一次性配对 token 铸造的设备 cookie 带 30 天不活跃窗口并随使用滑动（每日 cookie 续期、闲置自动解绑），每个请求与升级都复查绑定，转发请求保持 `/api` 信任栅栏原样生效（盖 `x-dsh-proxied: 1` 标记、剥除浏览器信任头）。隧道下的载体通过 gateway 可配置的 WebSocket Ping 间隔（`websocketHeartbeatIntervalMs`）保活。

</details>
