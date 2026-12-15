# InfoToday

部署在 **Cloudflare Workers** 上的私人新闻信息阅读站。

它自己**不抓新闻**：外部 AI Agent（例如 Muse）负责搜集、筛选、整理，然后通过一个
TOTP 认证的 HTTP 接口把 Markdown 推上来。InfoToday 只做四件事——接收、鉴权、存储、
呈现。

---

## 1. 这个项目的定位

| 角色 | 承担者 |
| --- | --- |
| 搜集 / 筛选 / 分析 / 总结新闻 | 外部 AI Agent（Muse 等） |
| 接收上传、校验身份、保存原文 | InfoToday Worker |
| 阅读界面、时间归档、个性化设置 | InfoToday Worker |

三条贯穿全局的设计约束：

1. **阅读优先**——首页直接展示最新一篇，没有分类、标签、多级板块。
2. **Agent 与后端完全解耦**——Agent 只需要知道「上传 URL + TOTP 密钥 + 请求格式」，
   不需要理解 R2、D1 或任何站点内部实现。
3. **初始化只能做一次**——状态机 `UNINITIALIZED → INITIALIZING → INITIALIZED`
   单向且终止，完成后没有任何外部途径可以重开。

---

## 2. 技术栈

全部使用 Cloudflare 原生能力与 Web Crypto API，**运行时零第三方依赖**：

| 模块 | 实现 |
| --- | --- |
| 部署平台 | Cloudflare Workers（TypeScript） |
| 前端 | 原生 HTML + CSS + ES Module JS |
| Markdown 渲染 | marked（本地 vendor） |
| HTML 清理 | DOMPurify（本地 vendor） |
| 代码高亮 | highlight.js（本地 vendor） |
| 二维码 | qrcode-generator（本地 vendor，浏览器内绘制） |
| 内容存储 | Cloudflare R2（私有桶） |
| 数据库 | Cloudflare D1 |
| 配置 | Cloudflare KV（仅存可选的初始化密码哈希） |
| 网页登录 | GitHub OAuth（授权码流） |
| 上传认证 | TOTP（RFC 6238） |
| 敏感数据加密 | AES-256-GCM |
| 频率限制 | Cloudflare Rate Limiting 绑定 + D1 兜底限流器 |
| 时间处理 | UTC Unix Timestamp + IANA Time Zone |

> **为什么二维码必须本地生成**：把 `otpauth://...` 发给任何在线二维码接口，等同于把
> TOTP 密钥泄露给第三方。本项目在浏览器内用 DOM 构造 SVG，密钥不出本机。

---

## 3. 目录结构

```
InfoToday/
├── src/
│   ├── index.ts                  # 入口：路由表、安全响应头、静态资源回退
│   ├── types.ts                  # Env 绑定与领域类型
│   ├── routes/                   # setup / auth / upload / articles / settings
│   ├── services/                 # github-oauth, totp, encryption, session,
│   │                             # article, storage, archive, config, bootstrap
│   ├── middleware/               # auth（会话 + TOTP）、setup-guard、rate-limit
│   ├── database/
│   │   ├── queries.ts            # 全站唯一的 SQL 出口（原子状态迁移都在这里）
│   │   └── schema.sql            # 结构说明（执行版见 migrations/）
│   └── utils/                    # crypto, time, validation, response
├── public/
│   ├── index.html                # 单页外壳：阅读 + 登录 + 初始化向导
│   ├── css/style.css
│   ├── js/                       # app, setup, settings, navigation,
│   │                             # markdown, api, ui, qr
│   ├── vendor/                   # marked / purify / highlight / qrcode
│   └── assets/                   # favicon
├── migrations/0001_initial.sql   # D1 迁移（必需，不可省略）
├── scripts/                      # 密钥生成、密码哈希、at-rest 校验、测试构建
├── tests/                        # 32 项单元测试 + 端到端验收套件
├── docs/                         # 部署手册、Agent 对接文档
├── wrangler.jsonc
├── tsconfig.json
└── package.json
```

---

## 4. 快速开始

```bash
npm install                      # 若提示缺少 devDependencies：npm install --include=dev
cp .dev.vars.example .dev.vars   # 填入本地密钥
npm run dev                      # http://127.0.0.1:8787
```

线上部署请逐步执行 **docs/DEPLOYMENT.md**，核心是 6 步：

```bash
wrangler d1 create infotoday-db                     # 1. 建资源
wrangler r2 bucket create infotoday-articles
wrangler kv namespace create CONFIG_KV
# 2. 把返回的 id 填进 wrangler.jsonc，并填 GITHUB_OAUTH_CLIENT_ID
# 3. 创建 GitHub OAuth App，Callback URL = https://<你的域名>/auth/github/callback
wrangler secret put GITHUB_OAUTH_CLIENT_SECRET      # 4. 注入密钥
wrangler secret put ENCRYPTION_KEY                  #    npm run gen:aeskey 生成
wrangler d1 migrations apply infotoday-db --remote  # 5. 建表
wrangler deploy                                     # 6. 上线
```

上线后访问域名，浏览器会自动进入 **4 步初始化向导**。

---

## 5. 初始化向导（只能执行一次）

| 步骤 | 内容 | 后端保证 |
| --- | --- | --- |
| 前置 | 可选初始化密码（KV `SETUP_PASSWORD_HASH`） | 配置了就必须先验证；未配置可直接进入 |
| STEP 01 | GitHub OAuth 绑定 | 存 **数字 ID**，不存用户名；state 单用 + CSRF 校验 |
| STEP 02 | 生成 TOTP 密钥 | 256 bit CSPRNG，Base32，SHA1/6 位/30 秒；明文只出现这一次；落库即 AES-256-GCM 密文 |
| STEP 03 | 验证 TOTP | 允许 ±1 时间窗，失败限次锁定，验证码单次有效 |
| STEP 04 | 时区与主题 | 校验 IANA 名称；完成后原子置为 `INITIALIZED` |

完成时后端会依次：保存偏好 → 校验配置完整 → 单条条件 UPDATE 迁移状态 → 使 KV 密码失效
→ 销毁全部向导会话 → 创建正式 Session → 跳首页。

**为什么密码不是安全边界**：需求要求「删除或修改 KV 密码不会重新开放初始化」。因此
判定依据只有 D1 里的状态位，KV 密码只是可选的第一道门。

---

## 6. Muse / AI Agent 上传接口

```http
POST /api/upload HTTP/1.1
Content-Type: application/json
X-TOTP-Code: 085142

{ "title": "今日全球 AI 行业动态", "content": "# 今日全球 AI 行业动态\n\nMarkdown 正文……" }
```

成功响应：

```json
{ "success": true, "message": "Article uploaded successfully", "article_id": "a1b2c3d4e5f6a7b8", "created_at": 1797262200 }
```

要点（完整说明见 **docs/AGENT-INTEGRATION.md**）：

- 认证走**请求头**，URL 查询串里出现 `totp/code/otp/token/secret` 一律 422 拒绝。
- **不需要网站 Session**——上传认证与网页登录相互独立。
- 一个 30 秒时间步只能成功上传一次（防重放）；但**校验失败的请求不会消耗时间步**。
- 状态码：`401` 认证失败 · `403` 未初始化/非 HTTPS · `409` 重放 · `413` 过大 ·
  `415` 类型错误 · `422` 格式错误 · `429` 限流 · `500` 服务端错误。
- `GET /api/upload` 是能力自述接口，Agent 可据此自检而不写入数据。

---

## 7. API 一览

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/health` | 公开 | 存活与初始化状态 |
| GET | `/api/bootstrap` | 公开 | 前端启动所需最小信息 |
| GET | `/api/setup/status` | 公开（只读） | 向导进度 |
| POST | `/api/setup/unlock` | 密码 | 进入/续做初始化 |
| POST | `/api/setup/restart` | 密码 | 清除未完成数据（仅未初始化时可用） |
| GET | `/api/setup/github/start` | 向导会话 | STEP 01 |
| POST | `/api/setup/totp/generate` | 向导会话 | STEP 02 |
| POST | `/api/setup/totp/verify` | 向导会话 | STEP 03 |
| POST | `/api/setup/complete` | 向导会话 | STEP 04，终态 |
| GET | `/auth/github/start` | 公开 | 日常登录 |
| GET | `/auth/github/callback` | state | OAuth 回调（登录与绑定共用） |
| POST | `/api/upload` | TOTP | 文章上传 |
| GET | `/api/upload` | 初始化完成 | 接口自述 |
| GET | `/api/articles` | Session | 分页列表，仅元数据 |
| GET | `/api/articles/latest` | Session | 首页最新一篇 |
| GET | `/api/articles/:id` | Session | 正文（后端从 R2 取） |
| GET | `/api/archive` | Session | 年/月/日/时间归档 |
| GET / PATCH | `/api/settings` | Session | 偏好与账号信息 |
| POST | `/api/settings/totp/rotate[/verify\|/cancel]` | Session | 两步式密钥轮换 |
| GET | `/api/me` | Session | 当前登录身份 |
| POST | `/api/logout` / `/api/logout-all` | Session | 退出 / 注销所有设备 |

---

## 8. 安全设计对照

**身份认证**
GitHub OAuth state：32 字节随机值，D1 只存 SHA-256，10 分钟 TTL，条件 DELETE 单用认领，
并与浏览器 Cookie 双重绑定。身份判定只用数字 ID（改名不影响）。Session 存
`hex(sha256(token))`，Cookie 存随机 token——**数据库泄露不等于可复用登录凭据**。
Cookie 一律 `HttpOnly; Secure; SameSite=Lax; Path=/`。GitHub access token 只用来读一次
`/user`，随即丢弃，不作为会话。

**上传接口**
TOTP 校验 + 时间窗 + 原子时间步认领（`UPDATE ... WHERE last_used_totp_step < ?`）。
失败预算按客户端 IP 计数（20 次/5 分钟），因此刷码者无法把合法 Agent 全局锁死。
请求体上限默认 1 MiB，标题 ≤300 字，正文 ≤1,000,000 字。

**存储安全**
R2 私有桶，正文只能经鉴权路由到达；D1 只存索引。TOTP 明文只存在于初始化/轮换那一次
响应中，落库为 `v1:<base64(iv‖ct‖tag)>`，主密钥来自 Workers Secret。日志只输出
`{level, path, method, message}`，不含请求体、Header 或密钥。

**前端安全**
`marked` 产出先经 `DOMPurify.sanitize` 才入 DOM；外链强制 `target=_blank` +
`noopener noreferrer nofollow`；CSP 为 `script-src 'self'`、`style-src 'self'`（无内联、
无 CDN），并附 `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、
`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex`、HSTS。

**初始化安全**
状态位只在 D1；并发进入由单条条件 UPDATE 决出唯一胜者；完成后所有 setup 端点 403；
KV 密码在完成时被删除且此后无效。

---

## 9. 验证与测试

```bash
npm run check            # 类型检查 + 32 项单元测试
npm run e2e              # 端到端：完整流程（本项目实测 175 项通过）
npm run e2e:password     # 端到端：初始化密码门禁（18 项通过）
npm run verify:at-rest   # 校验 D1/R2 磁盘上的落库形态
```

单元测试覆盖：RFC 6238 附录 B 官方向量（与 `node:crypto` 独立实现对拍）、AES-256-GCM
篡改与错密钥拒绝、Base32 编解码、时区归档分组、输入校验。

端到端用真实 `wrangler dev` + D1/R2/KV 绑定跑通：未初始化时全部读接口 401、上传 403；
向导四步及其前置约束；伪造/过期/重放 OAuth state；密码门禁与失败锁定；上传契约的每种
错误码；时间步重放；轮换后旧密钥立即失效；退出后服务端会话真正作废；归档随时间区变化。

---

## 10. 实现中的取舍与需求冲突说明

按需求第 16 节，以下是我在实现中发现并处理的冲突点，**均未削减任何产品需求**：

1. **Cloudflare Rate Limiting 绑定不是所有套餐可用**，且 `wrangler.jsonc` 中
   `ratelimits[].namespace_id` 必须是**字符串**（写成数字会被 wrangler 直接拒绝）。
   处理：保留可选绑定，同时实现基于 D1 单条 UPSERT 的兜底限流器；删掉该配置块也不会
   出现「无防护」状态。
2. **ECMA-402 把 `+08:00` 视为合法时区 ID**，与「必须使用 IANA 名称」冲突。
   处理：显式识别并拒绝偏移量写法，同时接受别名与 `Etc/*`（`Intl.supportedValuesOf`
   的清单不含 `UTC`，不能直接当白名单用）。
3. **D1 没有跨语句事务 API 可用**，而需求要求「并发初始化必须受保护」。
   处理：所有状态迁移、防重放认领、OAuth state 单用，都收敛为**单条条件 UPDATE/DELETE**，
   以 `changes === 1` 判定唯一胜者，天然原子。
4. **同一 TOTP 时间步只能成功上传一次**（需求 7.1 已明确接受）。
   处理：把「验证」与「认领」拆开——先校验载荷再认领时间步，避免畸形请求白白烧掉
   Agent 的 30 秒窗口。
5. **向导第 3 步用过的验证码同样受防重放约束**，否则该码可在同窗口内被当作上传码复用。
   处理：STEP 03 也执行原子时间步认领。
6. **静态资源默认绕过 Worker**，导致安全响应头加不到 HTML 文档上。
   处理：`run_worker_first` 显式包含 `/` 与 `/index.html`。

---

## 11. 已知限制

- 单用户系统：无注册、无多用户、无角色管理（按需求设计）。
- 归档索引一次最多覆盖最近 5000 篇；正文始终按需懒加载。
- `POST /api/upload` 依赖 Worker 时钟；Agent 侧时钟漂移超过 ±1 时间窗（90 秒）会被拒绝。
- TOTP 是共享密钥：任何持有密钥的一方都能生成有效验证码（需求已明确此性质）。
  若将来需要同一时间窗内多次上传，应改用独立 Nonce + HMAC-SHA256 签名。
- 本地端到端测试中的 GitHub OAuth 回调需要向 D1 直接写入授权账号来完成（无法在脚本里
  走完真实的浏览器重定向），生产环境由 Worker 自身处理该步骤。

---

## 12. 文档索引

- **docs/DEPLOYMENT.md** —— 从零部署手册、环境变量清单、故障排查
- **docs/AGENT-INTEGRATION.md** —— 给 Muse / AI Agent 的对接说明与代码样例
