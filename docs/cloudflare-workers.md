# Cloudflare Workers 部署与配置指南

本指南说明 `ds-harness-remote-cloudflare` 的配置约定、架构、可选的 TURN/STUN 与仅 Relay 模式、持久化与会话生命周期、测试覆盖和现实限制。快速上手见 [README](../README.md)。

## 1. 兼容范围

- 移植自上游 `apps/server`（`@dsh-remote/server` 0.5.21）：Node + `ws` 的单账号中继，包含账号登录、设备注册与凭据刷新、Control WebSocket 网关、WebRTC 信令协调、TURN 凭据签发和端到端加密 Relay 转发。
- 协议层对齐上游 0.5.21，Control 协议 v1。`src/protocol/` 同步上游 `packages/protocol`（共 17 个文件，只做了 TS 类型兼容调整）。目标是兼容官方 Host 插件、Android App 和 Remote Web 客户端。
- **未验证范围**：没有使用真实 Host 插件 + Android 客户端对这个 Worker 做端到端回归；自动化测试通过不等于真实环境完全可用。部署前请按自己的客户端组合验证登录、设备注册、连接与重连。
- **不包含**：上游 Web UI（登录/设备页未移植，只有 API/WS）、多账号/membership、旧 Node `data/state.json` 迁移。

## 2. 架构

```text
客户端 / Host
  └─ HTTPS / WSS → Worker 入口（边缘直接应答健康检查、错误 WS 路径、无凭据 API）
                    └─ Durable Object: RemoteServer（固定单实例 idFromName('self-hosted-single-account')）
                       ├─ REST API：账号、设备、token、presence、设备管理
                       ├─ Gateway：Control WS、协商、Noise 握手协调、Relay 转发
                       ├─ DO storage：账号会话摘要、设备、逻辑连接和 TURN 缓存
                       └─ alarm：心跳、清扫与延迟持久化（WebSocket Hibernation）
```

- 每个部署只有一个固定 DO 实例，因为 Gateway 要在同一实例内配对 Host 与 Client 的连接；这对应上游“单账号”语义。
- WebSocket 入口使用 `WebSocketPair` + `ctx.acceptWebSocket()`（Hibernation），不调用 `server.accept()`；每连接元数据放在 socket attachment 中，DO 被驱逐后从 attachment 和 DO storage 重建。
- 健康检查（`/health`、`/healthz`、`/ready`）、错误路径的 WS 升级和多数缺少凭据的受保护 API 请求由 Worker 入口直接应答。登录、刷新和设备注册会转发给 DO。三个健康检查端点都只检查入口，即使 DO 配置错误也可能返回 200。
- 完整控制链路为 `/ws/v1/connect` → hello 鉴权 → 能力协商 → Noise 握手协调 → 加密 Relay 转发或 WebRTC 信令。媒体面（配置 TURN/STUN 后）不经过 Worker。

## 3. 配置与部署

### 3.1 配置文件约定（本地与生产分开）

- Git 跟踪 `wrangler.example.jsonc`（本地配置模板）和 `wrangler.jsonc`（Workers Builds 自动部署配置）。本地 `wrangler.local.jsonc` 由 Git 忽略，使用时通过 `--config wrangler.local.jsonc` 显式指定。
- 已有 Worker 绑定 GitHub 时，将生产分支的部署命令设为 `npx wrangler deploy`。干净检出中 Wrangler 会读取 `wrangler.jsonc`，通过 `keep_vars = true` 保留线上变量。账号、公开地址和可选的 TURN 配置需在 Cloudflare 中设置，密钥继续使用 Secrets。该配置关闭 `workers.dev` 和预览地址，依赖已绑定的自定义域名。使用自己的 Worker 时需核对名称和域名设置。
- 初始化：

  ```bash
  cp -n wrangler.example.jsonc wrangler.local.jsonc
  ```

  `-n` 避免覆盖已有本地配置。模板不得包含真实用户邮箱、域名、Cloudflare 账号 ID、TURN Key ID、Secret 或私人路由配置。
- 默认使用 `workers.dev`：模板不包含 `routes`。部署前把 `DSH_SERVER_PUBLIC_URL` 改成实际访问 origin（例如 `https://ds-harness-remote-cloudflare.your-subdomain.workers.dev`）。
- 自定义域名按需添加：只在本地 `wrangler.local.jsonc` 中增加 `routes`，并同步修改 `DSH_SERVER_PUBLIC_URL`。示例（占位域名）：

  ```jsonc
  "routes": [{ "pattern": "remote.example.com", "custom_domain": true }]
  ```

  `custom_domain: true` 要求该域名的 zone 在同一个 Cloudflare 账号下，由 Cloudflare 创建 DNS 记录和证书。不要把这个带真实域名的文件提交到 Git。
- `DSH_SERVER_PUBLIC_URL` 必须与浏览器/客户端访问的 origin 完全一致：它用于 Origin/CSRF 校验（不一致会返回 403）、cookie 的 `Secure` 判断和返回的 `serverUrl`。本地开发可在 `.dev.vars` 中覆盖为 `http://localhost:8787`（以实际 `wrangler dev` 地址为准）。

### 3.2 vars 与 secret

```jsonc
// 本地 wrangler.local.jsonc 中的非敏感配置（占位示例）
"vars": {
  "DSH_SERVER_ACCOUNT": "you@example.com",
  "DSH_SERVER_PUBLIC_URL": "https://ds-harness-remote-cloudflare.your-subdomain.workers.dev"
}
```

| 变量 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `DSH_SERVER_ACCOUNT` | vars | 是 | 唯一账号的登录名（邮箱或账号字符串） |
| `DSH_SERVER_PASSWORD` | secret | 是 | 登录密码，至少 12 字符 |
| `DSH_SERVER_PUBLIC_URL` | vars | 生产必填 | 实际外部访问 origin；代码未设时回退到 `http://localhost`，生产不能依赖回退值 |

本地与生产的区别：

| 场景 | 非敏感配置 | 敏感值 |
| --- | --- | --- |
| 本地开发 `npm run dev -- --config wrangler.local.jsonc` | 本地 `wrangler.local.jsonc` | 本地 `.dev.vars`（已被 Git 忽略） |
| 生产部署 `npm run deploy -- --config wrangler.local.jsonc` | 部署时使用你本地的 `wrangler.local.jsonc` | `npx wrangler secret put <NAME> --config wrangler.local.jsonc`（加密存储） |
| GitHub 自动部署 | `wrangler.jsonc` 与线上已有变量 | Worker 已有的 Secrets |
| 测试 `npm test` | 固定读取 `wrangler.example.jsonc` | 测试内提供固定绑定，Wrangler 还可能加载本地开发变量 |

本地 `.dev.vars` 示例（只用于本地，勿提交）：

```dotenv
DSH_SERVER_PASSWORD=replace-with-a-long-random-password
# 仅当启用 Cloudflare Realtime TURN 时需要
# DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN=replace-with-your-api-token
```

生产环境通过 Secret 写入敏感值，不要写进 `wrangler.local.jsonc`、模板或仓库：

```bash
npx wrangler secret put DSH_SERVER_PASSWORD --config wrangler.local.jsonc
# 如启用 Cloudflare Realtime TURN：
npx wrangler secret put DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN --config wrangler.local.jsonc
```

如果使用自建 coturn，`DSH_SERVER_TURN_SECRET`（或静态 `DSH_SERVER_TURN_PASSWORD`）也应按敏感值处理，生产使用 `wrangler secret put`。

如果账号缺失、密码少于 12 个字符、TURN/STUN 配置不完整，或 `DSH_SERVER_MAX_UPLOAD_BYTES`、`DSH_SERVER_REFRESH_SLIDING_ENABLED`、`DSH_SERVER_REFRESH_MAX_LIFETIME_DAYS` 非法，转发到 DO 的请求会返回 `503 SERVER_MISCONFIGURED`。响应会指出需要检查的配置项。排查时可请求 `/api/v1/auth/login`，仅请求 `/health` 无法发现这些问题。

### 3.3 可选 TURN / STUN

TURN 只有配置了完整凭据源才会启用。**默认不配置任何 TURN 变量**，`hello.ack` 不会声明 `transport.turn`，双方仍可协商 `transport.relay`，由 Worker 转发密文。使用 WebRTC 时，Worker 负责交换信令和提供 ICE 配置，数据通过直连或 TURN 传输。

三种模式选一个：

| 模式 | 环境变量 | 凭据来源 |
| --- | --- | --- |
| 未配置 TURN（默认） | 都不填 | 无 TURN |
| 自建 coturn | `DSH_SERVER_TURN_URLS` +（`DSH_SERVER_TURN_SECRET` 或 `DSH_SERVER_TURN_USERNAME` + `DSH_SERVER_TURN_PASSWORD`）；可选 `DSH_SERVER_STUN_URLS` | 本地计算 `base64(HMAC-SHA1(secret, "<expiry>:<deviceId>"))`，或透传静态用户名/密码 |
| Cloudflare Realtime TURN | `DSH_SERVER_CLOUDFLARE_TURN_KEY_ID`（vars）+ `DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN`（secret）；可选 `DSH_SERVER_STUN_URLS` | 调 Cloudflare API 换取现成 `iceServers` |

约束：

- coturn 与 Cloudflare TURN **互斥**；同时配置会导致配置校验失败。
- coturn 的共享 secret 与静态用户名/密码也互斥；只配一半（例如只有用户名、只有 TURN URL 没凭据）会导致配置校验失败。
- coturn 的 TTL 变量 `DSH_SERVER_TURN_TTL_SECONDS` 默认 300 秒，范围 60–3600。
- Cloudflare TURN 的 TTL 变量 `DSH_SERVER_CLOUDFLARE_TURN_TTL_SECONDS` 默认 86400 秒，范围 60–172800（Cloudflare 上限 48 小时）。
- Cloudflare 模式下不需要填写 `DSH_SERVER_TURN_URLS`；Cloudflare 返回的 `iceServers` 已自带其 STUN/TURN 条目。凭据按 `deviceId` 缓存在 DO 内存中，首次签发和续签时写入 DO storage。同一设备并发协商会复用正在进行的请求，唤醒后可以读回尚未过期的缓存；`customIdentifier` 使用清洗后的 deviceId。
- Cloudflare 官方说明 China Network 不服务 Realtime 流量，中国大陆的 TURN 流量会连到境外节点；延迟可能高于国内自建 coturn。

#### STUN 配置边界（`DSH_SERVER_STUN_URLS`，可选）

- 自定义 STUN 地址来自 `DSH_SERVER_STUN_URLS`，代码**不会**从 `DSH_SERVER_TURN_URLS` 自动派生 `stun:` 地址。值为逗号分隔的 `stun:`/`stuns:` URL，内部去重；格式非法会导致配置校验失败。多条会合并成一个 `iceServers` 条目的 `urls` 数组。
- 单独配置 STUN 不会启用 TURN。
- **Cloudflare TURN 模式**：不配 `DSH_SERVER_STUN_URLS` 时，Cloudflare 已返回自带的 STUN/TURN；配了自定义 STUN 后，会排在返回列表的最前面，不会覆盖 Cloudflare 的 STUN/TURN。示例地址需要替换成实际可用的服务：

  ```jsonc
  "DSH_SERVER_STUN_URLS": "stun:stun.example.com:3478,stun:stun2.example.com:3478"
  ```

- **自建 coturn 模式**：不配 `DSH_SERVER_STUN_URLS` 时，返回的 `iceServers` 只有 TURN 条目，可能减少直连打洞的机会。想启用 STUN 需显式把 coturn 的 `stun:` 地址写入 `DSH_SERVER_STUN_URLS`（通常与 TURN 同主机同端口），例如 `"DSH_SERVER_STUN_URLS": "stun:coturn.example.com:3478"`。

### 3.4 仅 Relay 模式 `DSH_SERVER_WEBRTC_ENABLED`

与上游自建方案同名变量。默认启用（任何非 `0` 值都视为启用）；设为 `0` 时：

- `/ws/v1/connect` 的 `hello.ack` 只声明 `transport.relay`（保留 `attention.signal.v1` 等功能能力），并下发 `webrtcEnabled: false`。
- 不再授权 `/api/v1/turn/credentials`，`/api/v1/account/devices` 的 `transport` 返回 `relay`。
- 尝试列表与双方协商能力的交集为空时（例如仅 Relay 部署收到纯 WebRTC 尝试列表），只回一个可重试的 `CAPABILITY_NOT_SUPPORTED` 错误帧，不断开控制连接；`relay` 帧只允许在协商过 `relay` 的 link 上转发。
- 与上游说明一致：Server 盲转发 Noise 密文，完整禁止控制通道内的带内 WebRTC 升级（`remote.transport.upgrade.v1`）还需要 Host 插件或客户端配套支持；这里的 `0` 关闭的是服务端 WebRTC 协调与能力声明。

### 3.5 其他可调参数

这些变量放在 `wrangler.local.jsonc` 的 `vars` 中，未设置时使用默认值：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_SERVER_HEARTBEAT_INTERVAL_MS` | `120000` | 向客户端宣告的心跳间隔，范围 5000–300000。服务端空闲探测间隔上限为 75000 |
| `DSH_SERVER_HEARTBEAT_DISCONNECT_MS` | 默认 `360000` | 默认取心跳间隔的 3 倍并限制在 75000–600000。手动设定时至少为心跳间隔的 2 倍，最大 600000 |
| `DSH_SERVER_SWEEP_INTERVAL_MS` | `60000` | 有连接时 alarm 清扫周期上限 |
| `DSH_SERVER_SWEEP_IDLE_INTERVAL_MS` | `300000` | 无连接但仍有待重试写入时的等待间隔 |
| `DSH_SERVER_LOG_LEVEL` | `warn` | 日志级别；`info` 会增加 Workers Logs 输出 |
| `DSH_SERVER_WEBRTC_ENABLED` | 启用 | 设为 `0` 时仅用 Relay（见 3.4）；其他值均视为启用 |
| `DSH_SERVER_MAX_UPLOAD_BYTES` | 留空 | TURN/Relay 文件传输上限（字节），范围 1–1073741824（1 GiB）。在 `connect.incoming` 中下发给 Host；留空保持插件默认分档（20 MiB，会员 100 MiB）。非法值导致 `503 SERVER_MISCONFIGURED` |
| `DSH_SERVER_REFRESH_SLIDING_ENABLED` | 关闭（`0`） | 设备刷新令牌滑动续期开关，去除首尾空白后只接受 `0`、`1`、`false`、`true`。默认关闭时，refresh token 从首次签发起固定有效 30 天，轮换保留原到期时间；开启后每次成功轮换都续为当前时间起 30 天。其他值导致 `503 SERVER_MISCONFIGURED` |
| `DSH_SERVER_REFRESH_MAX_LIFETIME_DAYS` | 留空 | 仅在开启滑动续期时有效，范围 30–36500 的整数。设置后每次续期的到期时间不超过「首次授权时间 + 该天数」；留空表示不限制总期限。未开启滑动续期、非整数或越界值导致 `503 SERVER_MISCONFIGURED` |

Hibernation + alarm 的设计目标是减少 DO 常驻时长和唤醒次数；实际用量、额度和账单以 Cloudflare 官方计费规则及你的部署情况为准，本仓库不提供成本承诺。

## 4. 持久化、会话与生命周期

### 4.1 账号、设备和凭据

登录会话的有效期为 8 小时，最多同时保留 256 个。服务将会话令牌的摘要和到期时间写入 `account:sessions`，首次处理账号请求时才读取。Durable Object 休眠或驱逐后，未过期的会话仍可使用。退出登录会同步删除对应记录。旧版本仅在内存里保存会话，升级后需要重新登录一次。

`state` 保存账号、密码校验值、设备和设备令牌。每次实例重建仍会执行 PBKDF2 以检测密码变更，配置未变时跳过写入。设备注册将设备与凭据一起保存。刷新响应丢失时，可以用上一次的刷新令牌取回同一组后继凭据（包括后继的 access/refresh token 与 refresh 到期时间），直到这组凭据再次轮换；恢复元数据随 `state` 一起持久化，DO 驱逐后仍可重放，后继过期后恢复返回既有 `401 TOKEN_EXPIRED`。旧记录缺少新增字段时仍可读取：默认继续按原有的固定到期语义处理，开启滑动续期时根据原到期时间推导首次授权时间。

开启滑动续期后，每次成功轮换把新 refresh 到期时间设为当前时间 + 30 天，并在令牌记录中保留首次授权时间 `startedAt`；配置总期限时到期时间再受 `startedAt + maxLifetimeDays` 上限约束，达到上限后轮换返回 `TOKEN_EXPIRED`。恢复元数据中的 `recovery.refreshExpires` 记录对应后继的到期时间。该功能不新增存储键、DO 读取或 alarm，每次成功轮换仍通过原有的一次全量 `state` 写入原子提交。设备或令牌写入失败时，请求会返回错误，内存状态回滚。设备与令牌仍共用一个存储键，高频轮换时需关注单值大小和全量写入成本。

修改部署账号会重置设备表、设备令牌和账号会话。修改密码会清空设备令牌和账号会话，保留设备注册信息。旧 Node 服务使用 scrypt，本项目使用 PBKDF2-SHA256，无法直接导入旧版 `data/state.json`。

### 4.2 长连接与心跳

网关通过 `ctx.acceptWebSocket()` 接管连接，在 WebSocket 附件中保存身份、协商能力、心跳时间和最新的 attention 摘要。唤醒后，网关通过这些附件和 `rt:routing` 中的路由记录恢复在线状态。已关闭连接按 `connectionId` 识别，避免迟到的消息干扰新连接。旧版本没有保存这些关闭记录的连接 ID，升级时无法补回。

有效的业务帧或 `pong` 都能更新活跃时间。服务发出 `ping` 后，会记录发送时间，用于计算下一次唤醒。超过静默阈值才会断开连接。alarm 还负责握手超时、清扫和批量保存 Relay 计数器。没有连接和待写入的数据时，服务停止周期唤醒，下一次接入会重新安排 alarm。

## 5. 协议同步与新增能力

`src/protocol/` 已同步上游 `@ds-harness-remote/protocol` 0.5.21（17 个文件，含 attention、传输协商、二进制上传/工作区读取等相关定义），上游协议语义保持不变。

### 5.1 Attention Digest（`host.attention.signal`）

Host 在 Control WebSocket 上发送 `host.attention.signal`（需先协商 `attention.signal.v1`），payload 是零明文的 `AttentionDigest`（包含 revision、待审批/待回答/运行中/未读完成计数、紧急程度等摘要字段）。状态机沿用上游：revision 单调递增、token bucket 限流、critical/clear 优先。

Worker 版把最新状态保存在 socket attachment 的 `PeerMeta.attention`，DO 驱逐后重建。`descriptor()` 和 `GET /api/v1/devices/{id}/presence` 会在 Host 在线且上报过摘要时返回 `attentionDigest` 字段。

### 5.2 设备管理

- `PATCH /api/v1/account/devices/{id}`：改名，body 为 `{ "name": "..." }`，UTF-8 字节数不超过 128。账号会话或 client 设备 token 可调用；目标必须是 host，host 自己的设备 token 不能调用。
- `DELETE /api/v1/account/devices/{id}`：吊销设备，需账号会话；被吊销设备的 token 立即失效。

## 6. 测试

```bash
npm test
# 等价：npx vitest run
```

Vitest 通过 `@cloudflare/vitest-pool-workers` 在本地 workerd 上运行。测试读取 `wrangler.example.jsonc`，无需本地 `wrangler.local.jsonc`。Wrangler 仍可能自动加载同目录的 `.dev.vars` 或 `.env`。需要排除本地变量影响时，请在干净检出中运行。

| 测试文件 | 主要验证内容 |
| --- | --- |
| `test/server.test.ts`、`test/account-devices.test.ts` | 登录、设备注册、凭据轮换、设备改名、吊销、持久化 |
| `test/sessions.test.ts` | 会话跨实例恢复、退出、过期、容量限制与账号配置变更 |
| `test/store.test.ts` | 写入失败、回滚、注册原子性、刷新历史清理、滑动续期与总期限 |
| `test/refresh-policy.test.ts` | 滑动续期配置、丢失响应跨 DO 驱逐重放与过期恢复 |
| `test/ws.test.ts`、`test/hibernation.test.ts` | WebSocket 协商与转发、心跳、休眠恢复和空闲唤醒 |
| `test/ice.test.ts`、`test/config.test.ts` | TURN 续签与缓存、并发请求、配置错误和健康检查 |
| `test/attention.test.ts`、`test/gateway-policy.test.ts`、`test/webrtc-upload.test.ts` | attention 摘要、传输协商与仅 Relay 模式、上传上限下发 |

测试使用本地 workerd、模拟的 TURN 服务和测试凭据。实例驱逐和模拟时间推进可以验证状态恢复，真实客户端的长期连接、跨网重连、生产 TURN 连通性和实际计费仍需在部署环境中验证。

## 7. 文件布局

- `src/index.ts`：Worker 入口、边缘短路、REST 路由、`RemoteServer` Durable Object、配置校验
- `src/gateway.ts`：上游 Gateway 的 Workers 移植（`SocketLike`、alarm tick、attention、WebRTC/Relay 能力协商）
- `src/store.ts`：设备与令牌的更新、持久化和写入失败处理
- `src/sessions.ts`：账号会话持久化、过期清理和容量限制
- `src/ice.ts`：ICE 配置解析、coturn/Cloudflare TURN 凭据、STUN 合并、按设备缓存
- `src/config.ts`、`src/logger.ts`：配置与时序归一化、日志
- `src/protocol/`：上游协议拷贝（仅两处 TS 类型兼容调整）
- `test/`：workerd 集成测试
- `wrangler.jsonc` 用于 GitHub 自动部署，`wrangler.example.jsonc` 是本地配置模板；本地 `wrangler.local.jsonc` 与 `.dev.vars` 不提交

## 8. 上游与许可

- 上游：[liguobao/ds-harness-remote](https://github.com/liguobao/ds-harness-remote)（MIT），包含 `apps/server` 与 `packages/protocol`。
- 本项目由社区独立维护。
