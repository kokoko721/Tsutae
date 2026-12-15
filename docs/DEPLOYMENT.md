# InfoToday 部署手册

目标：把一个可实际运行的 InfoToday 部署到 Cloudflare Workers。全程只需要
Cloudflare 账号（Workers）、GitHub 账号（OAuth App）和一台装了 Node 18+ 的机器。

---

## 0. 前置条件

| 需要 | 说明 |
| --- | --- |
| Node.js ≥ 18.18 | 运行 wrangler |
| Cloudflare 账号 | 需要 Workers、D1、R2、KV |
| GitHub 账号 | 创建 OAuth App，作为唯一登录身份 |
| 一个已绑定到 Cloudflare 的域名（推荐） | OAuth 回调需要明确的 HTTPS 地址 |

安装依赖：

```bash
npm install
# 若 npm 处于 NODE_ENV=production 环境，devDependencies 会被跳过：
npm install --include=dev
```

---

## 1. 创建 Cloudflare 资源

```bash
npx wrangler d1 create infotoday-db          # 记下 database_id
npx wrangler r2 bucket create infotoday-articles
npx wrangler kv namespace create CONFIG_KV   # 记下 id
```

把返回值填进 `wrangler.jsonc`：

```jsonc
"d1_databases": [{ "binding": "DB", "database_name": "infotoday-db",
                   "database_id": "<粘贴>", "migrations_dir": "migrations" }],
"r2_buckets":   [{ "binding": "ARTICLES_BUCKET", "bucket_name": "infotoday-articles" }],
"kv_namespaces":[{ "binding": "CONFIG_KV", "id": "<粘贴>" }]
```

> **R2 桶保持私有**。不要用 `r2 bucket dev-url` 公开访问，本站正文只经鉴权路由下发。

---

## 2. 创建 GitHub OAuth App

GitHub → Settings → Developer settings → **OAuth Apps** → New OAuth App：

| 字段 | 值 |
| --- | --- |
| Application name | 任意，例如 `InfoToday` |
| Homepage URL | `https://<你的域名>` |
| **Authorization callback URL** | `https://<你的域名>/auth/github/callback` |

> 登录与首次初始化**共用同一个回调地址**，只需登记一条。授权用途由服务端 state 记录决定，
> 不信任 URL 参数。

创建后拿到 **Client ID** 与 **Client Secret**。

---

## 3. 配置环境变量与密钥

非敏感项写在 `wrangler.jsonc` 的 `vars` 中（可直接编辑，或用 `wrangler secret` 之外的
常规部署流程覆盖）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `GITHUB_OAUTH_CLIENT_ID` | — | 必填，OAuth App 的 Client ID |
| `ISSUER_LABEL` | `NEWS` | 出现在 `otpauth://` 与验证器条目名中 |
| `GITHUB_OAUTH_SCOPE` | `read:user` | 留空表示不带 scope（公开资料即可读 `/user`） |
| `APP_BASE_URL` | 未设置 | 设置后用于生成回调地址；未设置则取请求 Origin |
| `MAX_UPLOAD_BYTES` | `1048576` | 上传请求体上限 |
| `SESSION_TTL_SECONDS` | `2592000` | 会话有效期（30 天） |
| `SETUP_SESSION_TTL_SECONDS` | `3600` | 向导会话有效期（1 小时） |
| `UPLOAD_RATE_LIMIT` | `12` | 每 IP 每分钟上传次数 |
| `LOGIN_RATE_LIMIT` | `10` | 每 IP 每分钟登录发起次数 |
| `SETUP_RATE_LIMIT` | `20` | 每 IP 每分钟向导请求次数 |

敏感项**只能用 Secrets**（不会出现在配置文件与日志里）：

```bash
npm run gen:aeskey            # 生成 base64(32 字节)
npx wrangler secret put ENCRYPTION_KEY
npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
```

> `ENCRYPTION_KEY` 是 TOTP 密钥的落库加密主密钥。**一旦轮换，数据库里已有的密文将无法解密**，
> 需要在部署后重新走一次密钥生成（本站仅在初始化与设置页轮换 TOTP，不轮换主密钥）。

---

## 4. （可选）设置初始化密码

部署后域名可能短暂处于「谁都能访问」的状态。此密码用于避免别人抢先绑定他的 GitHub 账号。

```bash
npm run hash:password -- "你的初始化密码"
npx wrangler kv key put SETUP_PASSWORD_HASH "<上一步输出的 SHA-256 十六进制>" \
  --binding CONFIG_KV --remote
```

行为说明：

- 不设置这个 KV 键 → 首次访问可直接进入向导（需求允许）。
- 设置后 → 必须输入正确密码；连续 5 次错误触发 15 分钟锁定。
- 它**不是**日常登录密码，也**不是** GitHub OAuth 的替代认证。
- 初始化完成时该键会被删除；此后无论删除、修改还是重新写入，都**不会**重新开放初始化——
  判定依据只有 D1 中的状态位。

---

## 5. 建表并部署

```bash
npx wrangler d1 migrations apply infotoday-db --remote
npx wrangler deploy
```

`migrations/0001_initial.sql` 建立 8 张表：

| 表 | 用途 |
| --- | --- |
| `system_config` | 初始化状态、时区、主题、向导进度与失败计数 |
| `authorized_user` | 唯一的 GitHub 账号（数字 ID 为身份） |
| `security_config` | 加密后的 TOTP 密钥、验证标记、防重放水位 |
| `articles` | 文章索引（正文在 R2） |
| `sessions` | `hex(sha256(cookie token))` 为主键 |
| `oauth_states` | 一次性 OAuth state |
| `setup_sessions` | 向导会话 |
| `rate_limit_buckets` | 限流计数 |

---

## 6. 首次初始化（浏览器完成）

1. 访问 `https://<你的域名>`，页面自动进入向导。
2. 若配置了初始化密码，先输入。
3. **GitHub 授权**：点击「前往 GitHub 授权」→ 完成后回到向导，页面显示已绑定的账号。
   *此后只有这个数字 ID 对应的账号能登录，其他 GitHub 账号即使授权成功也会被拒绝。*
4. **生成 TOTP**：生成 TOTP 密钥。页面显示二维码与明文密钥：
   - 扫码加入手机验证器；
   - 复制明文密钥交给 Muse（见 `docs/AGENT-INTEGRATION.md`）。
   **此密钥只在这里完整展示一次**，请立即妥善保存。
5. **验证 TOTP**：输入验证器当前的 6 位码。
6. **时区与主题**：直接选择 UTC 偏移（如 `UTC+8`）与主题（浅色/深色/跟随系统），
   点击「完成初始化」。页面跳转到首页并显示「还没有内容」。

到此初始化结束，**永久不可重开**。若中途需要重来，只能在**尚未完成**时点击
「清除未完成的初始化数据并重来」（会要求再次输入初始化密码，若已配置）。

---

## 7. 部署后自检

```bash
curl -s https://<域名>/api/health          # {"ok":true,"status":"INITIALIZED"}
curl -s https://<域名>/api/bootstrap -i    # 应含 CSP / X-Frame-Options / X-Robots-Tag
curl -s https://<域名>/api/upload          # 接口自述（无需登录）

# 未登录访问受保护接口必须是 401
curl -s -o /dev/null -w '%{http_code}\n' https://<域名>/api/articles
```

用 Agent 上传第一篇（把 `<SECRET>` 换成初始化时复制的密钥）：

```bash
CODE=$(python3 - <<'PY'
import base64,hashlib,hmac,struct,time
s="<SECRET>"
key=base64.b32decode(s+"="*((8-len(s)%8)%8))
c=int(time.time()//30)
m=hmac.new(key,struct.pack(">Q",c),hashlib.sha1).digest()
o=m[-1]&0x0f
print("%06d"%(((m[o]&0x7f)<<24|(m[o+1]&0xff)<<16|(m[o+2]&0xff)<<8|m[o+3]&0xff)%10**6))
PY
)
curl -s -X POST https://<域名>/api/upload \
  -H 'Content-Type: application/json' -H "X-TOTP-Code: $CODE" \
  -H 'User-Agent: InfoToday-Agent/1.0' \
  -d '{"title":"部署自检","content":"# 部署自检\n\n来源: [示例](https://example.com)"}'
```

浏览器登录后应能在首页看到这篇文章，左侧归档出现对应时间点。

---

## 8. 本地开发

```bash
cp .dev.vars.example .dev.vars      # 填入 ENCRYPTION_KEY 与 GitHub 凭据
npx wrangler d1 migrations apply infotoday-db --local
npm run dev
```

运行验收套件（会自动重置本地状态并起停 dev server）：

```bash
npm run e2e              # 完整流程 + 落库形态校验
npm run e2e:password     # 初始化密码门禁
npm run check            # 类型检查 + 单元测试
```

> 本地 `.dev.vars` 已被 `.gitignore` 排除，切勿提交。

---

## 9. 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| 部署报 `"ratelimits[0]" bindings must have a string "namespace_id"` | `namespace_id` 必须写成字符串，如 `"1001"`；套餐不支持该能力时整块删除，D1 限流器仍生效 |
| 点 GitHub 授权后报 redirect URI mismatch | OAuth App 的 Callback URL 必须与部署域名逐字符一致（含 `/auth/github/callback` 与 `https`） |
| 登录后被拒绝，提示不是授权账号 | 绑定的 GitHub 数字 ID 与当前登录账号不同。本站只允许一个账号，需换回最初授权的那个 |
| 上传返回 401 | 密钥不对，或客户端时钟偏差超过 90 秒（±1 时间窗）。校对系统时间 |
| 上传返回 409 | 同一个 30 秒时间步已用过。等下一个窗口 |
| 上传返回 422 且提示 query string | 不要把验证码放进 URL，必须用 `X-TOTP-Code` 头 |
| 初始化时向导中断 | 重新打开域名即可续做（未完成前允许继续）；需换账号则点「清除未完成数据并重来」 |
| 想看历史日志 | `npx wrangler tail`；本 Worker 不输出请求体、Header 或任何密钥 |
| `sh: 1: tsc: not found` 或类似报错 | 某些环境（容器、网络文件系统）无法创建 `node_modules/.bin` 符号链接。改用 `npm install --no-bin-links` 并以直接路径运行：`node node_modules/typescript/bin/tsc --noEmit`、`node node_modules/wrangler/bin/wrangler.js …`。本项目脚本中 `test` / `e2e` / `verify:at-rest` 已不依赖 .bin，可直接运行 |
| 迁移报表已存在 | 迁移文件使用 `CREATE TABLE IF NOT EXISTS`，可重复执行；状态位用 `INSERT OR IGNORE` 播种 |

---

## 10. 升级与回滚

- **代码升级**：`npx wrangler deploy`。前端资源随 Worker 一起发布，无需单独清理缓存。
- **数据库变更**：新增 `migrations/0002_xxx.sql`，然后
  `npx wrangler d1 migrations apply infotoday-db --remote`。不要原地修改已应用的迁移文件。
- **回滚**：`npx wrangler rollback` 可回退 Worker 版本；D1 没有自动回滚，破坏性迁移前请先
  `npx wrangler d1 export infotoday-db --remote --file backup.sql`。
- **轮换 TOTP 密钥**：登录后 → 设置 → 重新生成 TOTP 密钥（需先用当前密钥确认身份，
  再用新密钥验证后才替换，旧密钥立即失效）。
- **紧急登出**：设置 → 注销所有设备（会同时清除残留的向导会话）。
