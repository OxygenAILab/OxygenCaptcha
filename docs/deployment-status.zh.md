# 部署状态

当前版本：`v26.0.15`

## v5.3 在线灰度控制

截至 2026-12-04，v5.3 中央服务与 HK2 盾层已升级，生产默认仍是 `shadow`：

| 项目 | 状态 |
|---|---|
| 生产中央 | `captcha.oxygenai.top:8791`，`26.0.15-v5.3.0` |
| 隔离测试 | `/opt/oxygenchallenge-v5-test:8795`，`26.0.15-v5.3.0`，`enforce` |
| HK2 盾层 | `26.0.15-v5.3-shield.1`，`/shield/ready` 返回 200 |
| 在线 rollout API | `GET/PUT/DELETE /v5/rollout/:siteKey`，使用 `X-OC-Site-Secret` |
| Rollout 持久化 | `v5_rollout_overrides` + `v5_rollout_events`，override 最长 24 小时；`enforce` 最长 1 小时且要求确认 |
| Rollout smoke | `enforce -> shadow override -> environment` 已通过，审计事件已写入 SQLite |
| 开放平台 UI | 应用卡片内的 rollout 面板使用 OIDC session + CSRF，site secret 只在服务端解密 |
| 迁移备份 | `/opt/oxygenchallenge/data/v5.sqlite.backup-v5.3-20261204T083122Z` 与隔离环境同时间备份 |

验证证据：

- `npm run typecheck`、4 个测试文件 `72/72`、`npm run build`、`test:shield:e2e` 通过。
- OpenAPI v5.3：14 条路径、48 个 schema、138 个 `$ref`、0 个悬空引用。
- HK 发起 v5.3 公网盾层验收：11/11 通过。
- Playwright Edge 桌面 `1280x900`、移动端 `390x844` 流程通过，页面/控制台/失败响应均为 0。
- 10 分钟公网 soak 从 HK 发起：600 秒、55 轮、165 请求、0 失败、0 retry；
  p50 227 ms、p95 745 ms、p99 1449 ms、max 6722 ms。
- 证据：`_devdocs/evidence/v5.3/v5.3-hk2-shield-acceptance.json`、
  `_devdocs/evidence/v5.3/v5.3-hk2-shield-soak.json` 与
  `_devdocs/evidence/v5.3/v5.3-hk2-shield-flow-{1280x900,390x844}.png`。

## v5.2 单节点生产化与影子灰度（历史基线）

截至 2026-12-04，v5.2 中央服务、隔离测试服务和 HK2 盾层均已升级；生产 v5 先以
`shadow` 观察，不会直接进入 `challenge` 或 `enforce`：

| 项目 | 状态 |
|---|---|
| 生产中央 | `captcha.oxygenai.top:8791`，`26.0.13-v5.2.0`，`testMode=false`，`banEnabled=false` |
| 生产 rollout | 全局 `shadow`；现有站点也在 `/v5/meta` 中显示为 `shadow` |
| 隔离测试 | `/opt/oxygenchallenge-v5-test:8795`，`26.0.13-v5.2.0`，`enforce`，固定三题测试题型 |
| 公网测试入口 | `https://v5-captcha.oxygenai.top` → Cloudflare → HK2 → 隔离中央 |
| 生产持久层 | `/opt/oxygenchallenge/data/v5.sqlite`，旧库已增量迁移出 assessment 新列和 challenge/token 新表 |
| 迁移备份 | `/opt/oxygenchallenge/data/v5.sqlite.backup-v5.2-20261204T053352Z` |
| HK2 盾层 | `26.0.13-v5.2-shield.1`，`/shield/ready` 返回 200 |
| 灰度指标 | `POST /v5/metrics/summary` 使用站点 secret；生产响应 `rollout.default=shadow` |

验证证据：

- `npm run typecheck`、4 个测试文件 71/71、`npm run build`、`test:shield:e2e` 通过。
- OpenAPI v5.2：13 条路径、42 个 schema、0 个悬空 `$ref`。
- 从 HK 发起的公网盾层验收：11 项通过，包含直连拒绝、非法 JSON、限速、
  5.1 迁移头和 `openapi.v5.2.json`。
- Playwright Edge 桌面 `1280x900` 与移动端 `390x844` 三题成功流通过，页面/控制台/失败响应均为 0。
- 10 分钟公网 soak 从 HK 发起：600 秒、54 轮、162 请求、0 失败、0 retry；
  p50 282 ms、p95 1143 ms、p99 1419 ms、max 7675 ms。
- 证据：`_devdocs/evidence/v5.2/v5.2-hk2-shield-acceptance.json`、
  `_devdocs/evidence/v5.2/v5.2-hk2-shield-soak.json` 与
  `_devdocs/evidence/v5.2/v5.2-hk2-shield-flow-{1280x900,390x844}.png`。

当前限制没有改变：服务仍是单节点 SQLite；Redis/Valkey + PostgreSQL 横向扩容、
生产封禁阶梯和 BNS/CACS/CTMS 校准都未完成。生产默认 `shadow` 是有意保守状态，
不应把现有启发式 v0 结果宣称为正式生产风控放行。

## v5.1 full-protection 历史基线

截至 2026-12-03，v5.1 已通过 HK2 挡刀层上线；旧生产消费者仍需逐站灰度：

| 项目 | 状态 |
|---|---|
| 代码分支 | `codex/v5.1-edge-test` |
| 测试 API 版本 | `5.1` / `26.0.12-v5.1-shield.1` |
| 隔离目录 | `/opt/oxygenchallenge-v5-test` |
| systemd | `oxygenchallenge-v5-test.service` |
| 监听 | `127.0.0.1:8795` |
| 健康检查 | `/healthz` 返回 200，`/v5/meta` 返回 `apiVersion=5.1` |
| 持久层 | SQLite 隔离文件；真实边缘接入前未迁移 PostgreSQL/Redis |
| 生产服务 | `oxygenchallenge.service:8791` 已升级到 `v26.0.12`，v5 路由要求 ShieldProof |
| 公网测试入口 | `https://v5-captcha.oxygenai.top` → Cloudflare → HK2 → 受限 SSH → HK 中央 |
| 真实边缘 | HK2 `edge-hk2-01` 已接入；当前采集源 IP、国家、请求完整性和心跳，不声称浏览器 JA4/JA4H |

边缘签名烟测已通过：合法签名返回 `201`；nonce 重放、sourceIp 篡改、
`Content-Digest` 不匹配、超过 30 秒时间窗和未知 keyId 均返回 `409`。
生产 full-protection 模式设置 `OXY_V5_EDGE_REQUIRED=true` 和
`OXY_V5_SHIELD_REQUIRED=true`；除 meta/siteverify 外的 v5 直连均被拒绝。

HK 源站 vhost 和 HK2 挡刀 vhost 均已配置。Cloudflare Free 的 Universal SSL 只覆盖
`*.oxygenai.top`，因此二级 `v5.captcha.oxygenai.top` 不能作为可用的公网测试
入口；已创建一级 `v5-captcha.oxygenai.top` 的 Proxied A 记录，并验证公网
`/healthz`、`/v5/meta`、`/v5/gate`、`/docs/v5`、`/openapi.v5.1.json` 和 `/guard.js`
返回 200。隔离桌面与移动端浏览器流程已在本地 request-origin 路径通过，公网浏览器
重试已通过，网页控制台与页面错误为 0；仅过滤 Cloudflare 自动注入统计脚本被 CSP 拦截的
外部噪声。

最终 soak 结果：600 秒、46 轮、138 个请求、0 失败；请求延迟 p50 1006 ms、
p95 1730 ms、p99 2489 ms、max 2587 ms。公网 Playwright 桌面与 390×844 移动端
三题成功态均通过，失败响应为 0。

自动化回归：4 个测试文件、64/64 通过；包含 v5 发现接口的确定性 429 限速验证。

## 生产 v5 中央侧上线

2026-11-29 已将不依赖独立边缘节点的 v5.1 中央侧能力部署到现有生产服务：

- `captcha.oxygenai.top/v5/*` 已上线，API 版本 `5.1`
- `/v5/meta` 返回 `status=active`、`testMode=false`、`banEnabled=false`
- `/v5/demo` 在生产返回 `404`
- v1/v2/v4 元信息与健康检查保持 200
- 无 EdgeContext 的公开 session/assess 返回 challenge，至少三题
- challenge embed URL 使用公网 `https://captcha.oxygenai.top`
- 生产 v5 SQLite：`/opt/oxygenchallenge/data/v5.sqlite`，当前 `0644`
- 生产备份：`/opt/oxygenchallenge/.env.backup-v5-*` 和
  `/opt/oxygenchallenge/dist.backup-v5-*`
- `dist` 目录为 `0750`，`server.js` 为 `0640`

本次明确没有启用：EdgeContext 强制、JA4/JA4H、mTLS、生产封禁、Redis/PostgreSQL。
这些能力要等独立边缘节点和故障演练通过后再开启。
在边缘节点到位前，不将 v5.1 接入 OxygenAccount、OxygenPay、OxygenMail、
OxygenDrop、NewAPI、Nothing Platform 或 Prima 系列生产路由。

## v26.0.11 生产发布

2026-12-03 已将紧凑卡片尺寸修复部署到 HK 生产服务：

- 发布包 SHA-256：`98602f5c6b4fb6a76f830d5e68aa0cc2331bbddc3b182f2ebcb85220bbb024f5`
- 上线前备份：`/opt/oxygenchallenge/dist.backup-v26.0.11-20261202T172709Z`
- `/v1/meta` 返回 `v26.0.11`，v2/v4/v5 元信息与健康检查保持 200
- 真实 Chrome 完成生产公开 Challenge 后，完成态几何为：
  host/root `400×96`、主卡 `400×72`、品牌行 `400×24`
- 完成态主卡计算样式为 `box-sizing: border-box`，内容底部正好落在 `96px`
- 生产完成态截图：`_devdocs/evidence/production-compact-success-v26.0.11.png`
- 自动化回归：3 个测试文件 60/60 通过；完整 Playwright 套件通过

## v26.0.12 full-protection MVP

2026-12-03 完成并上线 HK2 无状态挡刀层：

- `v5-captcha.oxygenai.top` Cloudflare Proxied A 记录切换到 HK2 `23.148.28.250`
- HK2 只接受 Cloudflare IPv4/IPv6；直接访问公网 IP 返回 `403`
- HK2 Nginx 对 `/shield/meta` 与业务 `/` 同时启用请求体、速率和并发限制；
  公网突发 `36×200 / 44×429`，HK2 本机 `/shield/meta` 突发 `20×200 / 100×429`
- `oxygenchallenge-shield.service` 在 `127.0.0.1:8797` 签发 EdgeContext 与 ShieldProof
- `oxygenchallenge-shield-tunnel.service` 使用受限 `ocshield` key，只允许转发到
  HK `127.0.0.1:8795`
- HK2 `/shield/ready` 仅在最近签名心跳成功时返回 `200`
- 生产中央 `captcha.oxygenai.top/v5/meta` 返回：
  `version=26.0.12-v5.1-shield.1`、`edgeRequired=true`、`shieldRequired=true`
- 绕过 HK2 直接请求 `captcha.oxygenai.top/v5/gate` 返回 `401 SHIELD_PROOF_REQUIRED`
- `/v5/siteverify` 保持服务端可用；无效 secret 仍返回 `{"verified":false}`
- 公网 Playwright Chromium 桌面 `1280×900` 与移动端 `390×844` 三题成功态通过；
  console/page error 和失败响应均为 0
- 公网故障输入：非法 JSON `400 INVALID_JSON_BODY`，错误 ingress `403`，
  缺失客户端 IP `400`，Host 不允许 `421`，超限请求体 `413`，上游不可用 `502`
- 单元/API 回归：4 个测试文件、64/64 通过
- 最终 10 分钟公网 soak：600 秒、46 轮、138 请求、0 失败；p50 1006 ms、
  p95 1730 ms、p99 2489 ms、max 2587 ms
- 证据：`_devdocs/evidence/v5.1/v5.1-hk2-shield-flow-1280x900.png`
  、`_devdocs/evidence/v5.1/v5.1-hk2-shield-flow-390x844.png` 与
  `_devdocs/evidence/v5.1/v5.1-hk2-shield-acceptance.json`

当前残留：生产 ban 阶梯仍关闭；HK2 单机不承诺带宽型 DDoS 容量；浏览器 JA4/JA4H、
HTTP/2 SETTINGS 和 Redis/PostgreSQL 多节点故障演练尚未启用。

## 已完成

- HK `154.219.110.138` 上已部署 `/opt/oxygenchallenge`。
- systemd 服务：`oxygenchallenge.service`，监听 `127.0.0.1:8791`。
- 1Panel OpenResty 配置：`/opt/1panel/www/conf.d/captcha.oxygenai.top.conf`。
- 站点目录：`/opt/1panel/www/sites/captcha.oxygenai.top`。
- 公共演示 siteKey：`oc_public_demo`；secret 与 token seed 在
  `AGENTS-secrets.md` 的 `OxygenChallenge` 小节。
- origin 自签名证书已生成，供 Cloudflare Full 模式使用。
- 通过 `http://154.219.110.138/healthz` 和 `https://154.219.110.138/healthz`，带
  `Host: captcha.oxygenai.top`，均返回健康。
- 使用 `curl --resolve captcha.oxygenai.top:443:154.219.110.138` 验证了目标域名路由、
  `/embed` 的诱饵文本、SVG overlay 和 `frame.js` 引用。
- `v26.0.4` 已部署，`/v1/meta` 返回 `apiVersion=1`、十五种题型和
  low/medium/high/critical 风险步数。
- 官网 `/`、随机挑战 `/captcha`、`/platform` 和 OxygenAccount OAuth 入口均已上线；
  官网顶部横幅会自动识别语言并支持中英文切换。
- 私有源码与发布仓库为 `OxygenAILab/OxygenChallenge`，原 `OxygenAILab/OxygenCaptcha`
  已归档；`main`、开发分支和签名 tag `v26.0-alpha.4` 均已推送。
- OxygenAccount OAuth 已完成真实端到端回归：登录、授权、回调、开放平台会话与昵称资料
  均成功，头像字段在资料存在时展示。
- 远程 Playwright 在桌面与 390px 视口验证纯色官网、紧凑入口、无会话随机挑战、
  Turnstile 组件、麦克风/摄像头权限替代、法律页面、开放平台和跨域 Web Component。
- 手部动作使用本地 vendored MediaPipe Hand Landmarker；模型完整性为
  `7,819,105` bytes，SHA-256 `FBC2A30080C3C557093B5DDFC334698132EB341044CCEE322CCF8BCF3607CDE1`。
- 部署脚本已改为显式 `systemctl restart`，避免运行中的 systemd 服务继续执行旧版本。
- Cloudflare `oxygenai.top` zone 已通过 Playwright 登录并创建 `captcha` A 记录。
- `https://captcha.oxygenai.top/healthz` 经 Cloudflare 公网返回 HTTP 200。

## DNS

| 字段 | 值 |
|---|---|
| Type | `A` |
| Name | `captcha` |
| IPv4 address | `154.219.110.138` |
| Proxy status | Proxied（橙云） |
| TTL | Auto |

该记录已创建并生效。Cloudflare SSL/TLS 模式沿用该 zone 现有 Full 配置。若使用 Full (strict)，需要把
`/opt/1panel/www/sites/captcha.oxygenai.top/ssl/fullchain.pem` 替换为 Cloudflare
Origin CA 证书；当前按 Full 兼容自签名 origin，公网 smoke 已通过。

## 记录

- 2026-11-07：服务与 OpenResty 已部署，DNS 受 Cloudflare 登录挑战阻塞，未自动修改 zone。
- 2026-11-07：`v26.0-alpha.2` 六题型部署完成；origin health、root 版本、资源与生产安全开关通过。
- 2026-11-07：通过 Playwright persistent profile 登录 Cloudflare，添加 `captcha` A 记录并完成公网验证。
- 2026-11-07：`v26.0-alpha.3` 九题型、风险会话和新增微型游戏部署完成。
- 2026-11-07：`v26.0-alpha.4` 十五题型、Cloudflare Turnstile、MediaPipe 手部动作、
  声学波形、风险画像和 OxygenAccount 开放平台部署完成，公网回归通过。
- 2026-11-08：`v26.0-alpha.5` 部署完成。新增紧凑入口/成功收起、约 2% 公开预览、
  更长持续覆盖、滚动市场与目标本金、移动设备题型过滤、实用无障碍换题、开放平台
  工作台 UI、官网纯色首屏、双语隐私政策和用户协议；生产环境变量原样保留。
- 2026-11-08：`v26.0-alpha.6` 部署完成。修复 MediaPipe WASM CSP 导致的摄像头初始化
  失败，加入模型加载进度与分阶段错误；扩大移动录音证据请求体并量化特征；动物声音
  随机锚点并增加选项试听；移除朗读目标词高亮；缩小紧凑入口方框、图标化无障碍入口；
  修复宿主完成事件和官网/开放平台链接样式继承问题。
- 2026-11-08：`v26.0-alpha.7` 部署完成。加强展开/收起动效；开放平台新增最长 179 分钟的
  开发 IP 免验证规则与自动验证流程；补齐 `/docs`、`/docs/embed`、`/docs/integration`、
  `/docs/platform` 在线文档和 `/openapi.yaml` 静态描述。生产 Playwright smoke、桌面/移动
  官网、随机挑战、基础验证、Turnstile、摄像头权限路径、OAuth 入口和法律页面均通过；
  `/v1/meta`、官网资源查询串与 `/openapi.yaml` 均确认指向 `26.0.0-alpha.7`。
- 2026-11-08：`v26.0-alpha.8` 部署完成。细化中英文隐私政策与用户协议，明确英文权威版本、
  OxygenAI Tech., SG 运营者、实际香港/全球服务商数据路径、摄像头与麦克风本地处理、
  OxygenAccount、Cloudflare、开发 IP 免验证、客户嵌入责任、高风险用途限制、留存边界、
  用户权利、责任限制和 SIAC 争议解决，并修复法律文档目录锚点。
- 2026-11-08：`v26.0-alpha.9` 部署完成。修复宿主重排或移动 `<oxygen-challenge>` 后
  iframe 重载导致已完成状态回退为待验证的问题；Web Component 现在在宿主层保存 token
  成功状态并渲染紧凑完成视图，隐藏字段不再作为自定义元素子节点插入；同时隐藏 iframe
  内部滚动条外观，保留滚动可达性。
- 2026-11-09：`v26.0-alpha.10` 部署完成。新增 API vNext：`/v2/meta`、`/v2/challenges`、
  `/v2/challenges/:id/verify`、`/v2/challenges/:id/swap`、`/v2/siteverify` 与
  `/v2/risk/assess`；Web Component 默认上报时区、系统语言、选择语言、屏幕与能力信号；
  无障碍入口改为多选适配理由并据此组合多步骤题型；完成态 Logo 改为宿主内联图形。
- 2026-11-09：`v26.0.1` 修复宿主框架替换整个 `<oxygen-challenge>` 元素时的完成态丢失。
  新元素会从页面级完成状态或同一表单的隐藏 `oxygen-token` 字段恢复“验证通过”，
  不再重新渲染为待验证入口。
- 2026-11-09：`v26.0.2` 修复多步 vNext 会话进入下一题时的 HTTP 400。首题建立的
  服务端 session 现在可以继续 `/embed?session=...&apiVersion=2`，不再要求续页重复
  携带完整 `clientContext`。
- 2026-11-12：`v26.0.3` 取消移动端摄像头/麦克风题的无障碍换题锁；新增
  `media` 无障碍理由、题内理由面板和“我现在不方便使用麦克风/摄像头。”入口。
  紧凑完成态改用真实 Oxygen Logo 的内嵌 PNG。
- 2026-11-13：`v26.0.4` 升级 API v4；新增必填的嵌入位置背景色、尺寸、圆角和
  放置模式上下文，服务端推导主题 token 并替换 Challenge 页面默认淡蓝背景。
- 2026-11-15：为 PrimaLauncher 本地开发补齐 `oc_account_oxygenai_top` 的受控来源
  `http://127.0.0.1:4317` 与 `http://localhost:4317`。生产 `/embed` 对两个来源返回
  200，未授权来源仍返回 403；PrimaLauncher 的 Web Component iframe 已完成实测。
- 2026-11-24：`v26.0.5` 修复 `human_check` 停留时间超过 10 秒时返回 400 的问题，
  并把风险策略升级为 8 档 1-8 题模型。安全真实浏览器从 1 题开始，Electron 桌面壳
  不再直接视为自动化；`webdriver`、环境不一致、短期 IP 频次和嵌入异常按分组封顶。
  生产环境完成超过 10 秒的人类验证、公开页面 smoke 和 API 回归。
- 2026-11-25：`v26.0.6` 优化按键同时拖滑块题。双输入从按下或拖动开始时累计重叠时长，
  不再要求到终点后额外保持；先松开按键或先松开鼠标均可完成。服务端仍校验按键、
  距离和最短重叠时长，移动端继续过滤该题型。生产环境已实测两种释放顺序均返回 200。
- 2026-11-26：`v26.0.7` 修复带版本查询串的 Widget 资源仍返回
  `Cross-Origin-Resource-Policy: same-origin`、进而触发
  `ERR_BLOCKED_BY_RESPONSE.NotSameOrigin` 的问题。Helmet 现在全局允许跨域资源，
  资源路由按去除查询串后的路径匹配并补充“每次重新验证”头；生产跨域宿主页已实际加载
  `widget.js?v=26.0.7` 并创建 iframe。
- 2026-11-26：`v26.0.8` 完成同一问题的 iframe 侧修复。`/embed` 现在移除 Helmet
  默认的 `X-Frame-Options: SAMEORIGIN`，只保留 `frame-ancestors *`，避免旧浏览器
  在已满足 CSP 的情况下仍拒绝跨域 iframe。生产已确认带查询串的脚本和样式为
  `cross-origin`，跨域宿主页能够创建并加载 Challenge iframe。
- 2026-11-28：`v26.0.9` 修复嵌入背景只在验证完成状态融入的问题。Web Component
  现在对默认 API v2 也上报已解析的 `embed.backgroundColor`，入口与展开挑战统一使用
  消费端背景；API v4 仍强制要求背景字段。浏览器探针已验证 v2 入口与挑战状态均为
  `rgb(17, 34, 51)`。
- 2026-11-29：`v26.0.11-v5.1-draft.1` 完成隔离技术验证：新增 `/v5` 会话、
  遥测、评估、三题起步挑战、`siteverify`、incident、appeal、clearance、
  edge heartbeat；加入 Ed25519 签名、canonical JSON、时间窗、nonce 防重放和
  RFC 9530 `Content-Digest` 校验。测试 API 与生产 API 分目录、分 unit、分端口运行。
- 2026-11-29：`v26.0.10` 修复 CSS Color 4 宿主背景导致 `/embed` 返回
  `HTTP 400 客户端上下文无效` 的问题。Web Component 现在通过 Canvas 将
  `lab()`、`oklch()`、`color()` 及带透明度颜色统一合成为不透明 `rgb(...)`，
  再写入 v2/v4 `clientContext`；真实 Edge 跨域探针已通过。Nginx 同时对
  `widget.js`、`widget.css`、`frame.js` 强制 `no-store`，避免后续热修复被
  Cloudflare/浏览器 TTL 拖延。
- 2026-12-03：`v26.0.11` 修复紧凑入口从待验证切换到验证完成时的尺寸跳动。
  Shadow DOM 完成态补齐 `border-box`，固定主卡 `72px` 与品牌行 `24px`；
  iframe 内成功态不再重复播放入场缩放，两态外框统一为 `96px`。浏览器回归新增
  完成前后宿主尺寸、内部行高、溢出和动画名断言。

<!-- GitHub@OxygenAILab | OxygenAILab@StarsailsClover -->
