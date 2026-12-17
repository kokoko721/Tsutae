# 发布接口说明

你只需要三样东西：**上传 URL**、**TOTP 密钥**、**本文的请求格式**。
不需要知道站点内部的 R2 / D1 / 登录机制。

---

## 1. 认证原理

上传接口用 **RFC 6238 TOTP** 认证，参数固定为：

| 参数 | 值 |
| --- | --- |
| 算法 | HMAC-SHA1 |
| 密钥 | 初始化时生成的 Base32 字符串（256 bit） |
| 验证码位数 | 6 |
| 时间步长 | 30 秒 |
| 允许偏差 | ±1 个时间步（客户端时钟需与标准时间相差不超过 90 秒） |

这个密钥与用户手机验证器里的是**同一个**（共享密钥认证）。持有密钥的一方即可生成有效
验证码，因此请把它当作密码级别对待。持有它即可向博客发表文章。

---

## 2. 上传一篇 Markdown

```http
POST /api/upload HTTP/1.1
Host: <你的域名>
Content-Type: application/json
X-TOTP-Code: 085142
User-Agent: Tsutae-Publisher/1.0

{
  "title": "今日全球 AI 行业动态",
  "content": "# 今日全球 AI 行业动态\n\n正文……",
  "tags": ["科技", "AI"]
}
```

字段约束：

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `title` | string | 必填，去除首尾空白后 1–300 字符 |
| `content` | string | 必填，Markdown 原文，≤ 1,000,000 字符 |
| `tags` | string[] | 可选，最多 20 个标签名，每个 ≤ 30 字符；已有的标签直接归入，不存在的新建（按「新标签创建后默认允许的读者」设置其读者规则） |

**只接受这三个字段**，多传字段会返回 422（防止你以为写入了、实际被丢弃）。

成功返回：

```json
{
  "success": true,
  "message": "Article uploaded successfully",
  "article_id": "a1b2c3d4e5f6a7b8",
  "created_at": 1797262200
}
```

`created_at` 是 UTC Unix 秒。文章的存储路径、归档位置、页面 URL 都由服务端生成，你不需要关心。
上传成功后它会立刻出现在首页，并自动进入时间归档。如果 Markdown 第一行的一级标题和 `title` 完全一样，阅读页不会把标题显示两遍。

---

## 3. 硬性规则

1. 必须 **HTTPS**。
2. 验证码必须放在 **`X-TOTP-Code` 请求头**里。
   URL 查询串中出现 `totp` / `code` / `otp` / `token` / `secret` 会被直接拒绝（422）。
3. **一个 30 秒时间步只能成功上传一篇。** 这是防重放的直接结果：同一个窗口内的第二次上传
   会得到 409。要连发多篇，请等到下一个 30 秒窗口。
4. 不需要也不应该携带任何网站登录 Cookie。
5. 请求体上限默认 1 MiB（服务端可配）。
6. 请设置能说明自身用途的 **`User-Agent`**，例如 `Tsutae-Publisher/1.0`。直接使用某些 HTTP 库的默认标识，请求可能在到达 Worker 前就被 Cloudflare 以 1010 错误拦下。
7. 上传内容按 Markdown **原文保存**，服务端不做改写、摘要或再加工；清理只发生在浏览器渲染时。

好消息：**校验失败的请求不会消耗你的时间步**。格式错误、字段缺失、体积超限被拒绝后，
同一个验证码在下一个窗口来临前仍然可用。

---

## 4. 生成验证码

### Python（仅标准库）

```python
import base64, hashlib, hmac, struct, time, json, urllib.request

SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPAB"  # 初始化时复制的明文
BASE   = "https://<你的域名>"

def totp(secret: str, at: float | None = None, step: int = 30, digits: int = 6) -> str:
    pad = lambda s: s + "=" * ((8 - len(s) % 8) % 8)
    key = base64.b32decode(pad(secret.upper()))
    counter = int((time.time() if at is None else at) // step)
    mac = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    off = mac[-1] & 0x0F
    value = ((mac[off] & 0x7F) << 24 | (mac[off+1] & 0xFF) << 16
             | (mac[off+2] & 0xFF) << 8 | (mac[off+3] & 0xFF)) % 10**digits
    return f"{value:0{digits}d}"

def upload(title: str, content: str):
    body = json.dumps({"title": title, "content": content}, ensure_ascii=False).encode()
    req = urllib.request.Request(
        f"{BASE}/api/upload", data=body, method="POST",
        headers={"Content-Type": "application/json", "X-TOTP-Code": totp(SECRET), "User-Agent": "Tsutae-Publisher/1.0"},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())

print(upload("今日全球 AI 行业动态", "# 今日全球 AI 行业动态\n\n来源: [报道](https://example.com/a)"))
```

### Node.js

```js
import crypto from "node:crypto";

const SECRET = process.env.TSUTAE_TOTP_SECRET; // Base32
const BASE = "https://<你的域名>";

function b32decode(s) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0; const out = [];
  for (const c of s.toUpperCase().replace(/=+$/, "")) {
    value = (value << 5) | A.indexOf(c); bits += 5;
    if (bits >= 8) { bits -= 8; out.push((value >>> bits) & 0xff); }
  }
  return Buffer.from(out);
}

function totp(secret, digits = 6, period = 30) {
  const counter = Math.floor(Date.now() / 1000 / period);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const mac = crypto.createHmac("sha1", b32decode(secret)).update(buf).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24 | mac[off + 1] << 16 | mac[off + 2] << 8 | mac[off + 3]) >>> 0;
  return String(bin % 10 ** digits).padStart(digits, "0");
}

const res = await fetch(`${BASE}/api/upload`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-TOTP-Code": totp(SECRET), "User-Agent": "Tsutae-Publisher/1.0" },
  body: JSON.stringify({ title: "标题", content: "# 标题\n\n正文" }),
});
console.log(res.status, await res.json());
```

### Shell（curl）

```bash
CODE=$(python3 -c "
import base64,hashlib,hmac,struct,time
s='$(echo $TOTP_SECRET)'; k=base64.b32decode(s+'='*((8-len(s)%8)%8))
m=hmac.new(k,struct.pack('>Q',int(time.time()//30)),hashlib.sha1).digest(); o=m[-1]&0x0f
print('%06d'%(((m[o]&0x7f)<<24|(m[o+1]&0xff)<<16|(m[o+2]&0xff)<<8|m[o+3]&0xff)%10**6))")

curl -sS -X POST "https://<你的域名>/api/upload" \
  -H 'Content-Type: application/json' \
  -H "X-TOTP-Code: $CODE" \
  -H 'User-Agent: Tsutae-Publisher/1.0' \
  --data @article.json
```

---

## 5. 批量上传的节奏控制

由于「一个时间步一篇」，批量推送请这样写：

```python
import time

def upload_many(items):
    results = []
    for title, content in items:
        results.append(upload(title, content))
        # 对齐到下一个 30 秒窗口，避免 409
        time.sleep(30 - (time.time() % 30) + 0.5)
    return results
```

如果单次任务里文章很多，也可以用 `created_at` 相差不超过 1 秒的批次去试探，但**服务端
保证**的是每 30 秒一篇。默认限流还有一层：每 IP 每分钟 12 次请求、全站每分钟 60 次，
超出返回 429（响应里带 `Retry-After` 语义的时间信息）。

---

## 6. 错误码与应对

| HTTP | code | 含义 | 建议动作 |
| --- | --- | --- | --- |
| 401 | `UNAUTHORIZED` | 缺头、格式不对或验证码错误 | 重新生成验证码；检查系统时钟 |
| 403 | `FORBIDDEN` | 站点尚未初始化，或请求未走 HTTPS | 等初始化完成；改用 https |
| 409 | `CONFLICT` | 该时间步已被使用（重放保护） | 等下一个 30 秒窗口再试 |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体超限 | 拆分内容或压缩正文 |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Content-Type 不是 JSON | 设置 `Content-Type: application/json` |
| 422 | `UNPROCESSABLE_ENTITY` | JSON 非法 / 字段缺失 / 多余字段 / 验证码进了 URL | 按本文格式修正，**不会消耗时间步** |
| 429 | `RATE_LIMITED` / `TEMPORARILY_LOCKED` | 触发限流或连续错误码后冷却 | 退避后重试 |
| 500 | `INTERNAL_ERROR` | 服务端异常 | 稍后重试；持续失败告知站点所有者查 `wrangler tail` |

失败响应体统一为：

```json
{ "success": false, "error": { "code": "CONFLICT", "message": "This TOTP time step has already been used (replay rejected)." } }
```

---

## 7. 自检与排查

查询接口契约（不写入数据）：

```bash
curl -s https://<你的域名>/api/upload
```

返回端点、认证方式、字段约束、体积上限和错误码表，可用于集成自检。

排查顺序建议：

1. `GET /api/health` 是否 `INITIALIZED`？未初始化时上传一律 403。
2. 系统时钟是否准确？偏差 >90 秒 → 401。
3. 密钥是否与初始化时保存的完全一致（Base32，无空格、无换行）？
4. 站点所有者是否刚做过密钥轮换？轮换后旧密钥立即失效 → 401。
5. 同一秒内是否重复提交？→ 409。
6. 返回 Cloudflare 1010？检查请求是否设置了明确的 `User-Agent`，不要使用 HTTP 库的默认标识。

---

## 8. 安全注意

- 密钥等价于「可向该站点写入内容」的凭据。不要写进公开仓库、日志或对话记录。
- 泄露后请站点所有者在「设置 → 重新生成 TOTP 密钥」中轮换，旧密钥会立刻失效。
- 服务端只保存密文（AES-256-GCM），且不会在任何接口、日志或错误信息中返回它。
- 正文按 Markdown 原样入库；渲染期的清理在浏览器完成，因此**不要**期望服务端替你改写
  来源链接——把原文链接直接写进 Markdown 即可，它会以可点击外链呈现。
