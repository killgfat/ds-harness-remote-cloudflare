# ds-harness-remote on Cloudflare Workers

将 [ds-harness-remote](https://github.com/liguobao/ds-harness-remote) 的单账号自部署服务移植到 Cloudflare Workers 和 Durable Objects。服务提供账号登录、设备管理、WebSocket 信令、加密 Relay 转发和可选的 WebRTC 协商。前端仍使用上游客户端，仓库不含 Web UI。

协议对齐上游 0.5.21，使用 Control v1。目标客户端包括 Host 插件、Android App 和 Remote Web。真实 Host 与 Android 设备的端到端回归尚未完成。

## 快速开始

建议使用 Node.js 24 和 npm。在项目根目录执行以下命令，已有的本地配置会保留。

```bash
npm ci
cp -n wrangler.example.jsonc wrangler.local.jsonc
```

请在本地 `wrangler.local.jsonc` 的 `vars` 中设置登录名 `DSH_SERVER_ACCOUNT` 和访问地址 `DSH_SERVER_PUBLIC_URL`。密码、TURN API Token 等密钥单独配置。Git 忽略本地配置，保留示例模板和供 Workers Builds 使用的 `wrangler.jsonc`。

### 本地运行

在项目根目录创建 `.dev.vars`，将示例密码替换为自己的本地密码，至少 12 个字符。访问地址应与开发服务器打印的地址一致。

```dotenv
DSH_SERVER_PASSWORD=replace-with-a-long-random-password
DSH_SERVER_PUBLIC_URL=http://localhost:8787
```

运行 `npm run dev -- --config wrangler.local.jsonc`。访问 `/health` 可以检查 Worker 入口，验证账号配置还需要从客户端登录。

### 部署到 Cloudflare

如果已有 Worker 绑定 GitHub 并启用 Workers Builds，推送到生产分支即可触发部署。仓库中的 `wrangler.jsonc` 保留线上变量，依赖已有自定义域名。首次部署或使用 `workers.dev` 时请先按上面的步骤创建本地配置。详见[自动部署说明](docs/cloudflare-workers.md#31-配置文件约定本地与生产分开)。

确认 `wrangler.local.jsonc` 中的 Worker 名称和生产地址。模板默认使用 `https://<Worker 名称>.<账号子域名>.workers.dev`，自定义域名需要配置 `routes`。本地 `.dev.vars` 不会作为生产密钥上传。

```bash
npx wrangler login
npx wrangler secret put DSH_SERVER_PASSWORD --config wrangler.local.jsonc
npm run deploy -- --config wrangler.local.jsonc
```

将同一个 HTTPS 地址填入 Host 和客户端。无需配置 TURN 就能使用 Relay。配置 WebRTC、TURN 和 STUN 的步骤见[部署指南](docs/cloudflare-workers.md)。

对齐上游自建方案的两个可选变量：`DSH_SERVER_WEBRTC_ENABLED=0` 让 `/ws/v1/connect` 仅用 Relay（`hello.ack` 只声明 `transport.relay` 并下发 `webrtcEnabled: false`）；`DSH_SERVER_MAX_UPLOAD_BYTES` 调整 TURN/Relay 文件传输上限，取值 1–1073741824 字节（最高 1 GiB），留空保持插件默认额度。

## 测试与限制

```bash
npm run typecheck
npm test
```

测试使用 `wrangler.example.jsonc` 和测试绑定，可在没有个人配置的干净检出中运行。Wrangler 仍可能加载同目录的 `.dev.vars`，请只在其中使用开发用的值。

- 账号会话有效期为 8 小时。Durable Object 重建后可继续使用未过期的会话。升级前仅保存在内存中的会话需要重新登录一次。
- 长连接使用 WebSocket Hibernation 和定时心跳。网络切换或对端超时仍可能导致断线，客户端应支持重连。详见[会话和心跳说明](docs/cloudflare-workers.md#4-持久化会话与生命周期)。
- 每个部署使用单账号和单个 Durable Object。旧版 Node 服务的 `data/state.json` 无法直接导入。

本项目由社区独立维护，沿用上游 [MIT 许可](LICENSE)。
