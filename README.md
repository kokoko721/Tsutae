<p align="center"><img src="public/assets/logo-banner.png" alt="Tsutae" width="480"></p>

<p align="center"><a href="README.md">简体中文</a> | <a href="README.en.md">English</a></p>

# Tsutae

Tsutae 是一个运行在 Cloudflare Workers 上的个人博客。文章是 Markdown，通过发布接口发表；打开网站就能直接读最新一篇，旧文章会按年月日放进侧栏。

它可以只给自己看，也可以打开「访问无需登录」，让任何人都能进来读。界面支持六种语言：简体中文、繁体中文、日本語、한국어、English、Español，每个账号可以选自己的语言。界面借鉴 apple.com 及其附属网站（Newsroom、Apple ID / iCloud、Developer 文档）。

![桌面端浅色界面](docs/images/desktop-light.png)

![桌面端深色界面](docs/images/desktop-dark.png)

<p align="center">
  <img src="docs/images/mobile.png" alt="手机端界面" width="390">
</p>

评论、回复与点赞（评论带昵称和层级花标）：

![评论与点赞](docs/images/interactions.png)

文章权限管理（每篇可选用户/层级黑白名单）：

![文章权限管理](docs/images/article-permissions.png)

默认允许的读者（没有单独设置的文章统一按它决定）：

![默认允许的读者](docs/images/default-readers.png)

用户管理（搜索、层级花标、封锁与删除）：

![用户管理](docs/images/user-management.png)

## 它能做什么

- 首页直接显示最新文章，没有分类、标签和信息流。侧栏按年、月、日归档，文章多了可以独立滚动；手机上是全高抽屉。文章底部可以去更早或更新的一篇，只有在看旧文章时中间才会出现「最新文章」。
- 默认只有首次初始化时绑定的 GitHub 账号（管理员）能登录。设置里有三个开关，按需打开：
  - **访问无需登录**：任何人都能阅读（默认关闭）。游客在侧栏底部有「GitHub 登录」按钮。
  - **允许注册**：其他人可以用 GitHub 账号登录并自动注册（默认关闭）。
  - **文章互动**：每篇文章底部出现评论与点赞（默认关闭）。
- 账号有昵称和用户层级：注册完成都是普通用户（没有花标）；管理员在「用户管理 → 用户层级」里可以新增自定义层级（自己起名字，图标颜色绿/蓝/红/粉可选），再到每个用户的详情里给用户设置层级。管理员是内置层级，金色花标，同时拥有管理权限。昵称可以在设置里点「编辑」修改，昵称可以重复。普通用户只能改自己的昵称，站点设置和管理功能只有管理员能用。
- 设置里有「文章管理」：可以删除文章，也可以给每篇文章单独设谁可以看——用户白名单、用户黑名单、层级白名单、层级黑名单四选一。文章管理顶部还有「默认允许的读者」，没有单独设置的文章统一按它决定（跟随站点设置，或上面四种名单）。
- 开启注册后设置里有「用户管理」：可以按 ID、用户名或昵称搜索用户，封锁（可选时长或永久）或彻底删除用户。被封锁的账号登录后只会看到锁屏提示和可用日期。
- 文章互动开启后，登录用户可以点赞、发表评论（评论显示昵称与身份花标，作者和管理员可删除）；评论区默认显示 3 条、展开后滚动加载全部，评论本身也可以被点赞和回复，回复里再回复时正文前带灰色的「回复 @GitHub用户名」。每篇文章还可以在「文章管理」里单独关闭评论区。点赞与评论都存在 Cloudflare D1 里，由 Worker 提供接口，不依赖外部服务。
- 发表文章不用网站 Cookie，只需要用 TOTP 密钥生成当前 6 位动态码。设置里可以轮换发布密钥，二维码是圆润风格的。
- Markdown 原文保存在私有 R2 中，文章索引、账号、评论和站点状态保存在 D1；全部功能只用 Cloudflare Workers 与 Cloudflare 的服务实现。
- 站点标题可以在设置里改。每个账号都能在设置里选只对自己生效的主题和时区（也可以跟随站点）；管理员另外能设站点默认主题和时区。设置改完立即生效，没有保存按钮。设置里有「语言」，可选简体中文、繁体中文、日语、韩语、英语、西班牙语，只对自己生效（管理员另能设站点语言）；没手动选过且浏览器语言与站点不同时，顶部会出现语言横幅。设置里还有「评论足迹」，能看到自己发过的评论，点击跳转到对应文章。打开网站时归档侧栏默认关闭，需要时点左上角展开。
- 设置里有「此项目」，点击跳转到 GitHub 仓库。

## 怎么发表文章

初始化完成后，发表需要三样东西：你的站点地址、初始化时生成的 TOTP 密钥，以及 [docs/PUBLISHING-API.md](docs/PUBLISHING-API.md) 里的请求格式。

接口只接收标题和 Markdown 正文：

```http
POST /api/upload
Content-Type: application/json
X-TOTP-Code: 123456
User-Agent: Tsutae-Publisher/1.0
```

```json
{
  "title": "今日信息汇总",
  "content": "# 今日信息汇总\n\nMarkdown 正文……"
}
```

有两点容易踩坑：

- 同一个 30 秒时间窗口只能成功上传一篇，这是防重放设计。
- 请给请求设置一个能说明自身用途的 `User-Agent`，例如 `Tsutae-Publisher/1.0`。直接使用某些 HTTP 库的默认标识，可能会被 Cloudflare 以 1010 错误拦下。

如果 Markdown 第一行的一级标题和 `title` 完全一样，阅读页不会把标题显示两遍。

TOTP 密钥等同于发表权限。请放进密码管理器里，不要提交到 GitHub，也不要写进公开日志。

## 从 Fork 到 Cloudflare 网页部署

下面的方法不需要在自己电脑上安装 Node.js 或 Wrangler。代码在 GitHub 网页里改，资源和部署都在 Cloudflare 网页里完成。

开始前需要：

- 一个 GitHub 账号；
- 一个 Cloudflare 账号；
- 一个已经接入 Cloudflare 的域名；
- 一个支持 TOTP 的验证器，例如 1Password、Bitwarden、Google Authenticator 或系统自带密码应用。

下面用 `news.example.com` 举例。实际操作时，把它换成你自己的、还没有被占用的子域名。

### 1. Fork 项目

在本仓库页面右上角点 **Fork**，把项目复制到自己的 GitHub 账号下。后面修改和连接 Cloudflare 的，都是你 Fork 出来的那一份。

公开仓库 Fork 出来仍然是公开的。后面要填的 D1 ID、KV ID 和 GitHub Client ID 不是密码，但会出现在仓库里；真正的 Client Secret、加密密钥和 TOTP 密钥绝对不要写进去。如果你连资源 ID 也不想公开，就不要用公开 Fork，改成把代码复制到自己的私有仓库。

### 2. 在 Cloudflare 创建 D1、R2 和 KV

登录 Cloudflare，按下面的名字创建三个资源。名字保持一致，后面就不用改更多配置。

#### D1 数据库

1. 打开 **Storage & Databases → D1 SQL Database**。
2. 点 **Create Database**，名字填 `tsutae-db`，然后创建。
3. 复制数据库的 **Database ID**，稍后要填进配置。
4. 打开这个数据库的 **Console**（SQL 编辑器）。
5. 回到 GitHub，打开 Fork 里的 `migrations/` 目录，把 `0001` 到 `0009` 九个迁移文件按编号顺序，逐个复制全部内容粘贴到 Console 并执行。

这一步会建好站点需要的全部表。只在第一次部署时做；以后如果项目新增迁移文件，再按编号执行新增的那一份。

#### R2 存储桶

1. 打开 **Storage & Databases → R2 Object Storage**。
2. 点 **Create bucket**，名字填 `tsutae-articles`。
3. 位置和存储类型保持默认即可。

不要开启公开访问，也不要启用 `r2.dev` 地址。文章正文只应该在登录后由 Worker 读取。

#### KV 命名空间

1. 打开 **Storage & Databases → Workers KV**。
2. 点 **Create instance**，名字填 `tsutae-config`，然后创建。
3. 复制它的 **Namespace ID**。

### 3. 设置初始化密码

这一步不是必需的，但建议做。网站刚部署、还没初始化时，初始化密码可以防止别人抢先绑定自己的 GitHub 账号。初始化完成后，这个密码会自动失效。

KV 里存的不是密码本身，而是它的 SHA-256。可以在 Cloudflare 页面的浏览器开发者控制台里运行下面这一行；它会让你输入想用的初始化密码，然后输出要填进 KV 的值：

```js
[...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(prompt('初始化密码'))))].map(b => b.toString(16).padStart(2, '0')).join('')
```

然后打开刚创建的 `tsutae-config`，添加一条记录：

- Key：`SETUP_PASSWORD_HASH`
- Value：刚才输出的那串 SHA-256

### 4. 创建 GitHub OAuth App

在 GitHub 打开 **Settings → Developer settings → OAuth Apps → New OAuth App**，填写：

- **Application name**：`Tsutae`，或者你喜欢的名字
- **Homepage URL**：`https://news.example.com`
- **Authorization callback URL**：`https://news.example.com/auth/github/callback`

Device Flow 不用开启。创建后记下 **Client ID**，再生成一个 **Client Secret**。Client Secret 先放进密码管理器，稍后只填到 Cloudflare 的 Secret 里。

回调地址必须和你的正式地址逐字一致，包括 `https` 和最后的 `/auth/github/callback`。

### 5. 修改 Fork 里的 `wrangler.jsonc`

在 GitHub 网页打开 Fork 根目录的 `wrangler.jsonc`，点铅笔图标编辑。

先替换三个占位符：

- `REPLACE_WITH_YOUR_D1_DATABASE_ID` → D1 的 Database ID
- `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` → KV 的 Namespace ID
- `REPLACE_WITH_GITHUB_OAUTH_CLIENT_ID` → GitHub OAuth App 的 Client ID

然后在配置上部加入正式域名。下面两项可以放在 `"name": "tsutae",` 后面：

```jsonc
"workers_dev": false,
"routes": [
  { "pattern": "news.example.com", "custom_domain": true }
],
```

再在 `"vars"` 里加入：

```jsonc
"APP_BASE_URL": "https://news.example.com",
```

注意 JSON 的逗号。改完后提交到 Fork 的 `main` 分支。

这里不要填 Client Secret、`ENCRYPTION_KEY` 或 TOTP 密钥。

### 6. 让 Cloudflare 导入 Fork

回到 Cloudflare：

1. 打开 **Workers & Pages**。
2. 点 **Create application**，选择 **GitHub**。
3. 按提示授权 Cloudflare 的 GitHub App，并选择你 Fork 的 Tsutae 仓库。
4. 生产分支选 `main`。
5. Root directory 保持 `/`。
6. Build command 留空。
7. Deploy command 使用 `npx wrangler deploy`。
8. 点 **Save and Deploy**。

Cloudflare 会自己安装依赖并部署 Worker、前端文件、D1/R2/KV 绑定和自定义域名。第一次部署成功后，网站已经存在，但还差两个运行时密钥，先不要初始化。

如果部署日志明确说当前账号不支持 Rate Limiting 绑定，就回到 GitHub 删除 `wrangler.jsonc` 里整个 `"ratelimits"` 配置块，再提交一次。项目自己还有一层基于 D1 的限流，删掉这个可选绑定不会让上传接口裸奔。

### 7. 在 Cloudflare 填两个 Secret

打开刚部署的 `tsutae` Worker，进入 **Settings → Variables and Secrets**，添加两个类型为 **Secret** 的值。

第一个：

- 名字：`GITHUB_OAUTH_CLIENT_SECRET`
- 值：第 4 步生成的 GitHub Client Secret

第二个是 `ENCRYPTION_KEY`。它用来加密数据库里的 TOTP 密钥，必须是 32 个随机字节的 Base64。可以在 Cloudflare 页面的浏览器开发者控制台里生成：

```js
btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
```

把输出填成 `ENCRYPTION_KEY`，同时在密码管理器里留一份。站点开始使用后不要随便更换它，否则数据库里已有的 TOTP 密钥将无法解密。

两个 Secret 都添加好后，点 **Deploy** 让它们生效。注意不要填到 **Build variables and secrets** 里；那里是构建时用的，Worker 运行时读不到。

### 8. 打开网站完成初始化

访问 `https://news.example.com`，按向导走完：

1. 如果设置了初始化密码，先输入它。
2. 前往 GitHub 授权，绑定以后唯一能登录的账号。
3. 生成 TOTP 密钥，用验证器扫码，并把明文密钥保存到密码管理器里。
4. 输入验证器当前的 6 位动态码。
5. 选择 UTC 时区和主题，完成初始化。

初始化只能完成一次。完成后，初始化密码和向导都不会再开放；之后只有管理员账号能改站点设置；要不要开放访客阅读和注册，在设置里按需打开。

### 9. 上传第一篇

按 [docs/PUBLISHING-API.md](docs/PUBLISHING-API.md) 的格式发表第一篇。发表成功后刷新网站，最新文章会直接出现在首页，侧栏里也会出现对应日期。

以后你往 Fork 的 `main` 分支提交代码，Cloudflare 会自动重新部署。普通代码更新不用再碰 D1、R2、KV 和 Secret；只有出现新的数据库迁移文件时，才需要先在 D1 Console 执行那份新迁移。

## 本地开发和更详细的文档

如果你更习惯命令行，仓库里也保留了原来的部署手册：

- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)：Wrangler 部署、环境变量和故障排查
- [docs/PUBLISHING-API.md](docs/PUBLISHING-API.md)：发布接口、Python/Node.js/curl 示例和错误码

本地检查：

```bash
npm install
npm run check
```

`npm run check` 会做 TypeScript 类型检查，并运行 41 项单元测试。
