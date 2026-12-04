# 部署运维

## 环境变量

| 变量 | 必填 | 示例 | 说明 |
|---|---:|---|---|
| `NODE_ENV` | 是 | `production` | 生产环境 |
| `HOST` | 是 | `127.0.0.1` | 仅监听本机 |
| `PORT` | 是 | `8791` | 服务端口 |
| `PUBLIC_ORIGIN` | 是 | `https://captcha.oxygenai.top` | 对外地址 |
| `OXY_SITES_JSON` | 是 | JSON | 站点密钥、origin、actions |
| `OXY_TOKEN_SEED_BASE64` | 是 | base64 | 32 字节 Ed25519 seed |
| `CHALLENGE_TTL_SECONDS` | 否 | `300` | Challenge 总有效期 |
| `TOKEN_TTL_SECONDS` | 否 | `120` | 验证令牌有效期 |
| `MAX_ATTEMPTS` | 否 | `3` | 单题最大尝试次数 |
| `RATE_LIMIT_MAX` | 否 | `120` | 每 IP 每分钟请求上限 |
| `TURNSTILE_SITE_KEY` | 否 | `0x...` | Cloudflare Turnstile 公钥 |
| `TURNSTILE_SECRET_KEY` | 否 | - | Cloudflare Turnstile secret，只放服务端 |
| `OXY_PLATFORM_DATA_FILE` | 否 | `/opt/oxygenchallenge/data/platform.json` | 开放平台应用数据文件 |
| `OXY_PLATFORM_DATA_KEY_BASE64` | 开放平台 | base64 | 32 字节 AES-256-GCM 数据密钥 |
| `OXYGENACCOUNT_ISSUER` | 开放平台 | `https://account.oxygenai.top` | OxygenAccount OIDC issuer |
| `OXYGENACCOUNT_CLIENT_ID` | 开放平台 | - | OAuth client id |
| `OXYGENACCOUNT_CLIENT_SECRET` | 开放平台 | - | OAuth client secret |
| `OXY_V5_ENABLED` | v5.3 | `true` | 开启 v5.3 路由；未开启时 v1/v2/v4 不受影响 |
| `OXY_V5_PUBLIC_ORIGIN` | v5.3 | `https://v5-captcha.oxygenai.top` | v5.3 对外或隔离测试入口 |
| `OXY_V5_DATABASE_FILE` | v5.3 | `.data/v5.sqlite` | v5.3 单节点持久层；多实例前必须迁移到 PostgreSQL/Redis 组合 |
| `OXY_V5_CLEARANCE_SECRET` | v5.3 生产 | - | 至少 32 字节，签 clearance token |
| `OXY_V5_AUDIT_RETENTION_DAYS` | 否 | `30` | assessment/审计保留天数；行为遥测窗口单独按 90 秒清理 |
| `OXY_V5_ROLLOUT_MODE` | 否 | `shadow` | 全局 `off/shadow/challenge/enforce`；生产默认 `shadow` |
| `OXY_V5_ROLLOUT_JSON` | 否 | `{}` | 按 site key 覆盖 rollout mode 的 JSON 对象 |
| `OXY_V5_EDGE_KEYS_JSON` | v5.3 边缘 | JSON | `keyId -> {nodeId, publicKey, status}` registry |
| `OXY_V5_EDGE_REQUIRED` | v5.3 | `false`（隔离测试）/`true`（边缘验收） | 缺少 EdgeContext 时是否拒绝；显式提交无效边缘签名始终 fail-closed |
| `OXY_V5_SHIELD_REQUIRED` | v5.3 full protection | `true` | 要求除 meta/siteverify 外的 v5 请求携带有效请求级 ShieldProof |
| `OXY_V5_BAN_ENABLED` | v5.3 | `false`（灰度前） | 是否允许阶梯封禁 |
| `OXY_V5_BAN_LADDER_SECONDS` | v5.3 | `1800,3600,21600,...,315360000` | 30 分钟到 3650 天阶梯 |
| `OXY_V5_TEST_MODE` | v5.3 隔离 | `true` | 固定测试题型；生产必须关闭 |
| `OXY_V5_TEST_CHALLENGE_TYPES` | v5.3 隔离 | `human_check,semantic_pick,rotate_align` | 仅测试模式读取 |

`OXY_SITES_JSON` 的 secret 只放在服务器环境，不写进仓库或前端。
当前公共演示 key 的 secret 与 token seed 已登记在
`C:\Users\Sails\.codex\private\AGENTS-secrets.md` 的 `OxygenChallenge` 小节。

## 构建

```bash
npm ci
npm run typecheck
npm test
npm run build
```

浏览器回归：

```powershell
$env:RATE_LIMIT_MAX = "10000"
python -m py_compile tests/browser_smoke.py
python tests/browser_smoke.py
```

回归会覆盖十五个题型、390px 移动端、紧凑入口展开/收起、动态指针轨迹与持续覆盖、
随机键位双输入、序列记忆、瞬时等大不重叠计数、股市滚动与目标本金、基础交互、方向校准、
语义选择、手部动作测试注入、读写声学测试注入、风险会话逐题推进、诱饵命中、
`accessible=1` 实用替代、官网、无会话 `/captcha` 预览、开放平台、法律页面和跨域
Web Component 的向上展开与成功收起。
截图写入 `_devdocs/evidence/`，不提交到 Private 仓库。

alpha.7 的针对性回归可拆开执行：

```powershell
# 本地服务已运行在 8897 时，验证展开/收起、文档页与平台入口
python tests/alpha7_visual_probe.py

# 单独启动带 mock OxygenAccount 的平台测试服务
node --import tsx tests/alpha7_platform_harness.ts

# 另一个终端：验证平台免验证 UI 与浏览器自动完成
python tests/alpha7_platform_probe.py
python tests/alpha7_bypass_probe.py
```

## systemd

`systemd/oxygenchallenge.service` 是模板。部署后：

```bash
systemctl daemon-reload
systemctl enable --now oxygenchallenge
systemctl status oxygenchallenge
```

v5.3 隔离测试使用独立单元和端口，不覆盖现有 `oxygenchallenge`：

```bash
systemctl status oxygenchallenge-v5-test
curl -fsS http://127.0.0.1:8795/healthz
curl -fsS -H 'X-Oxygen-Challenge-API-Version: 5.3' \
  http://127.0.0.1:8795/v5/meta
```

## Nginx

使用 `deploy/nginx-captcha.conf` 作为反向代理模板：

- 只反代到 `127.0.0.1:8791`。
- 不缓存 `/v1/` 和 `/embed`。
- 传递 `Host`、`X-Real-IP`、`X-Forwarded-For`。
- API 和 Widget 使用同一 host，避免跨域。

隔离测试域名使用 `deploy/nginx-captcha-v5-test.conf`。Cloudflare Free 的
Universal SSL 只覆盖一级 `*.oxygenai.top`，因此不能直接用二级
`v5.captcha.oxygenai.top` 做公网测试；当前一级测试入口是
`v5-captcha.oxygenai.top`，独立反向代理到 `127.0.0.1:8795`。

## v5.3 边缘签名烟测

边缘签名请求必须同时发送：

```text
X-Oxygen-Challenge-API-Version: 5.3
X-OC-Edge-Key-Id
X-OC-Edge-Timestamp
X-OC-Edge-Nonce
X-OC-Edge-Signature
Content-Digest: sha-256=:base64:
```

运行负向回归（合法签名、nonce 重放、sourceIp 篡改、摘要篡改、过期时间戳、未知 key）：

```powershell
$env:OXY_V5_BASE = "http://127.0.0.1:8795"
$env:OXY_V5_EDGE_PRIVATE_KEY = "<edge private key path>"
node --import tsx scripts/v5-edge-smoke.ts
```

`edgeRequired=false` 只表示允许“完全没有 EdgeContext”的浏览器路径；一旦请求显式带了
边缘字段，摘要、签名、时间窗、keyId 或 nonce 任一失败都会返回 `409`。

## HK2 无状态挡刀层

- 公网：`23.148.28.250`，Cloudflare Proxied A 记录 `v5-captcha.oxygenai.top`。
- Nginx 只允许 Cloudflare IPv4/IPv6 和本机健康检查访问，直连公网 IP 返回 403。
- Nginx 限制请求体、速率和并发，并覆盖可信客户端 IP/国家/协议 Header。
- `oxygenchallenge-shield.service` 运行在 `127.0.0.1:8797`，签发 EdgeContext 和
  ShieldProof，不保存 Challenge/Token/Ban 状态。
- `oxygenchallenge-shield-tunnel.service` 使用受限 `ocshield` key，只允许转发到
  HK 的 `127.0.0.1:8795`，不使用 HK root 私钥。
- `/shield/healthz` 检查进程，`/shield/ready` 检查最近签名心跳。

```powershell
python tests/v5_public_shield_smoke.py
npm run test:v5:shield-acceptance
```

`test:v5:shield-acceptance` 会验证公网 health/readiness、无盾直连拒绝、HK2 公网 IP
拒绝、非法 JSON、404 透传和 80 请求突发限速，并把结构化结果写入
`_devdocs/evidence/v5.3/v5.3-hk2-shield-acceptance.json`。

本地盾层故障回归覆盖错误 ingress、缺失客户端 IP、错误 Host、非法 JSON、超限请求体
和上游不可用：

```powershell
npm run build
npm run test:shield:e2e
```

公网 10 分钟 soak：

```powershell
$env:OXY_V5_SOAK_SECONDS = "600"
$env:OXY_V5_SOAK_INTERVAL_MS = "10000"
python scripts/v5_shield_soak.py
```

## 生产中央侧上线

不依赖独立边缘节点的 v5.3 中央能力可以通过以下脚本上线到现有
`oxygenchallenge.service`。脚本会备份 `.env` 与 `dist`，启动失败自动回滚：

```powershell
python scripts/deploy_v5_production.py
```

生产初始配置必须保持：

```text
OXY_V5_ENABLED=true
OXY_V5_AUDIT_RETENTION_DAYS=30
OXY_V5_ROLLOUT_MODE=shadow
OXY_V5_ROLLOUT_JSON={}
OXY_V5_EDGE_REQUIRED=false
OXY_V5_SHIELD_REQUIRED=false
OXY_V5_BAN_ENABLED=false
OXY_V5_TEST_MODE=false
OXY_V5_EDGE_KEYS_JSON={}
```

`/v5/demo` 在 `OXY_V5_TEST_MODE=false` 时返回 404；`/v5/gate` 仍可用于生产风险入口。
真实边缘节点接入后，再打开 edge required、封禁和 Redis/PostgreSQL 验收。

HK2 full-protection 灰度后的生产配置为：

```text
OXY_V5_ENABLED=true
OXY_V5_EDGE_REQUIRED=true
OXY_V5_SHIELD_REQUIRED=true
OXY_V5_BAN_ENABLED=false
OXY_V5_TEST_MODE=false
OXY_V5_EDGE_KEYS_JSON={"edge-hk2-01":{...active public key...}}
```

## 健康检查

```bash
curl -fsS http://127.0.0.1:8791/healthz
curl -fsS http://127.0.0.1:8791/v5/readyz
```

站点 secret 的 rollout 控制：

```powershell
curl.exe -H "X-Oxygen-Challenge-API-Version: 5.3" `
  -H "X-OC-Site-Secret: <site secret>" `
  https://captcha.oxygenai.top/v5/rollout/oc_example
```

## 扩容

当前 v5.3 是单节点 SQLite 生产化：session、assessment、token、challenge snapshot、
nonce、incident、ban 和灰度指标已持久化，旧版 v1/v2/v4 的短期 Challenge 状态仍在
单进程内存。扩展为多实例前，必须把 v1/v2/v4 内存状态、v5 共享状态与 token replay
原子消费迁移到 Redis/Valkey + PostgreSQL，并完成故障切换演练。

<!-- GitHub@OxygenAILab | OxygenAILab@StarsailsClover -->
