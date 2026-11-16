# Agent Note: 远程控制面套用浏览器栅栏，停止就是真的停止

Status: implemented

[English](2026-11-16-remote-control-plane-ownership.md) | 中文

## 问题

`/remote/*` 会签发配对链接、吊销设备并停止隧道，但除了「这条请求不是从隧道进来的」之外不认证任何东西。loopback 绑定被当成了认证决定。它不是：桌面浏览器里任何一个打开着的页面都能 POST 到 loopback 端口，而纯 HTTP 下浏览器的读取请求根本不带 Origin 或 Fetch-Metadata，所以一个被 DNS 重绑定的恶意源可以跨源读 `POST /remote/pair/issue` 的响应，顺着返回的配对 URL 走，再经 launch-token 跳转落进 owner 浏览器会话。同一条缺失的栅栏让 `POST /remote/stop` 可作为跨站简单请求被触发，从而吊销全部已配对设备。

它背后还有三个正确性缺口：

- **「停止」只清了设备表。** 隧道还开着，未使用的配对 token 还有效，配对也仍然开放，所以停止前拍下的二维码照样能配对一台设备。而面板文案写的是「停止远程控制」。
- **结构性持久化是 fire-and-forget。** 吊销在注册表落盘前就答 200；所有写入共用一个 `.tmp` 路径，两次改动可以互相穿插字节；dispose 不等待在途写入。重启可能把已吊销的设备复活。
- **`lastSeen` 从不落盘。** 只有结构性改动才写，于是第 29 天还在用的设备在重启后读回的是几周前的时间戳，被当成快过期——正是滑动 30 天窗口要避免的那种情况。

隧道生命周期另有漏洞：打开失败只记日志；面板把「有 session」当成「open」；每次成功打开都清零重启计数，于是打印出 URL 后立刻掉线的隧道可以无限循环；重开会铸新 token，而面板继续展示上一代二维码，那个码其实已经作废。

## 决策

**控制面复用 Connection 栅栏。** 每条 `/remote/*` 请求先拒绝 `x-dsh-proxied`（隧道流量），再调用 `connection.admit(req)`——与 `/api` 同一套 Host/Origin/cookie 栅栏——并且只有 `peer.principal.kind === 'owner'` 才继续。只挂载本包、没有 Connection 行的部署答 403，而不是服务一个无认证的控制面；loopback 绑定不是替代品。这是一个 `remote-access` 内部的结构类型，不是新的包依赖：栅栏从 `ctx.get('connection')` 读取，它消费的两个成员写在本地接口的文档里。

**停止是一个相位，不是一次设备表操作。** `POST /remote/stop` 取消待执行的重试、关闭隧道、作废未使用的配对 token、吊销全部设备，并进入 `stopped` 相位；该相位下配对闸门拒绝任何 token，想再通过公网域名访问必须显式 `POST /remote/start`。闸门接收注入的 `pairingEnabled` 判定，而不是从设备状态推断，所以决定在发生变更的地方做出。

**持久化是一条串行队列，每次写入独立临时文件。** 每次写入用自己的临时路径，快照完整落盘后才 rename，队列能承受一次写失败，任何改动设备表的处理都在应答前等待写入完成。dispose 时跑 `drain()`。活跃时间按小时以及每个 UTC 日翻页时落盘，滑动窗口因此跨重启存活；`pruneExpired` 丢弃在宿主停机期间已过期的绑定。

**相位事实由其所有者发布一次。** `starting`/`open`/`retrying`/`failed`/`stopped` 存在于 Host，出现在 `GET /remote/state` 上（含尝试次数、`nextRetryAt`、`lastError`），并由新的 `remote/status` 事件镜像。在 60 秒稳定窗口内死掉的会话消耗一格 5 次预算；活得更久的会话把预算重置为零。一次失败的打开只消耗一格——provider 既发 `failed` 事件又以同一消息 reject，二者不可各计一次。面板在相位变为 `open` 时 adopt 配对 URL（重读 `GET /remote/state` 取 Host 已铸的码，绝不自己再铸一个），所以可见的码永远属于当前隧道代次、终端二维码也不会被顶掉；并按 `pairExpiresAt` 显示链接剩余分钟数，重试期间显示下一次尝试的时刻与次数。

**转发的状态事件不携带配对 URL。** 每台已配对设备都能订阅事件总线，把 URL 放上去等于让手机为用户新签一台设备的配对。URL 只走 HTTP 控制面，那里是 owner 认证的。

## 备选方案

**给控制面加一个仅 loopback 的 token。** 否决：那会在 Connection 栅栏旁边再造一套认证词汇，而且桌面浏览器里任何页面仍能从被服务的 HTML 里读出这个 token。

**保留「停止 = 断开全部设备」，只改按钮文案。** 否决：用户对停止开关的心智模型是「公网的门关上了」。改名会让面板声称已停止，却留着一条活隧道和一个有效配对 token。

**每次 touch 都持久化活跃时间。** 否决：闸门跑在每条转发请求上，会把一次文件写入塞进请求路径。按小时加日翻页把最坏情况限制在一小时活跃时间丢失，远在 30 天窗口之内。

**沿用「有 session 即 open」，让客户端推断 retrying。** 否决：客户端不知道有没有排重试、还剩几次、上一次为什么失败；面板只能猜，而「重试期间显示隧道未开启」正是猜出来的。

## 后果

- 已配对手机无法管理设备，也看不到配对 URL：控制面仅限桌面浏览器。手机丢失仍需回到宿主机操作。
- 吊销对 HTTP 与新升级立即生效；已建立的 WebSocket 在下一次 30 秒重新授权时断开，而不是吊销的同一瞬间。
- `remote-tunnel/state` 保有其含义（会话事实）；`remote/status` 是 owner 的相位机。只关心会话生命周期的消费方继续用前者。
- 面板的 `TunnelView` 联合、`tunnelStatus` 与旧的 `remote-tunnel/state` 订阅都已移除；`RemoteStateResponse` 现在镜像 `RemoteControlState`。转发事件 allowlist 替换了一个条目。
- `stopped` 的控制面仍让代理监听，所以持陈旧标签页的访客仍收到配对页而不是连接错误；只有配对本身被拒绝。
