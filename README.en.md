<p align="center"><img src="public/assets/logo-banner.png" alt="Tsutae" width="480"></p>

<p align="center"><a href="README.md">简体中文</a> | <a href="README.en.md">English</a></p>

# Tsutae

Tsutae is a personal blog that runs on Cloudflare Workers. Posts are Markdown, published through a publishing API; open the site and you read the latest post right away, with older posts filed by year, month, and day in the sidebar.

It can be just for you, or you can turn on "Access without signing in" and let anyone read. The interface is available in six languages: 简体中文 (Simplified Chinese), 繁體中文 (Traditional Chinese), 日本語 (Japanese), 한국어 (Korean), English, and Español (Spanish), and every account can pick its own. The interface takes its cues from apple.com and its sibling sites (Newsroom, Apple ID / iCloud, and the Developer documentation).

![Desktop interface in light mode](docs/images/desktop-light.png)

![Desktop interface in dark mode](docs/images/desktop-dark.png)

<p align="center">
  <img src="docs/images/mobile.png" alt="Mobile interface" width="390">
</p>

Comments, replies, and likes (comments carry nicknames and level seals):

![Comments and likes](docs/images/interactions.png)

Post permission management (each post can use a user or level allowlist/blocklist):

![Post permission management](docs/images/article-permissions.png)

Default allowed readers (posts without their own setting follow this):

![Default allowed readers](docs/images/default-readers.png)

User management (search, level seals, blocking, and deletion):

![User management](docs/images/user-management.png)

## What it can do

- The home page shows the latest post directly — no categories, tags, or feed. The sidebar archives by year, month, and day and scrolls on its own when there are many posts; on mobile it is a full-height drawer. At the bottom of a post you can go to the older or newer one, and "Latest post" only appears in the middle while you are reading an old post.
- By default, only the GitHub account bound during first-time setup (the administrator) can sign in. Settings has three switches to turn on as needed:
  - **Access without signing in**: anyone can read (off by default). Guests get a "Sign in with GitHub" button at the bottom of the sidebar.
  - **Allow registration**: other people can sign in with a GitHub account and are registered automatically (off by default).
  - **Post interactions**: comments and likes appear at the bottom of every post (off by default).
- Accounts have nicknames and user levels: everyone who registers starts as a regular user (no seal); the administrator can add custom levels under "User management → User levels" (choose the name, and the seal color from green/blue/red/pink), then assign a level from each user's detail page. The administrator is a built-in level with a gold seal and full admin permissions. Nicknames can be changed by tapping "Edit" in Settings, and nicknames may repeat. Regular users can only change their own nickname; site settings and management features are administrator-only.
- Settings has "Post management": delete posts, and choose who can see each post individually — user allowlist, user blocklist, level allowlist, or level blocklist. At the top of post management is "Default allowed readers", which decides for posts without their own setting (follow the site settings, or one of the four lists above).
- Once registration is on, Settings has "User management": search users by ID, username, or nickname, block them (for a chosen duration or permanently), or delete them entirely. A blocked account that signs in only sees a lock screen with the date it becomes available again.
- With post interactions on, signed-in users can like and comment (comments show nicknames and level seals; the author and the administrator can delete them); the comment section shows 3 comments by default and loads the rest as you scroll after expanding, and comments themselves can be liked and replied to — a reply to a reply is prefixed with a gray "Reply to @GitHubUsername". Each post's comment section can also be turned off individually in "Post management". Likes and comments live in Cloudflare D1 and are served by the Worker, with no external services involved.
- Publishing a post needs no site cookie, just the current 6-digit code generated from your TOTP secret. The publishing secret can be rotated in Settings, and the QR code has a rounded style.
- Markdown source is stored in a private R2 bucket; the post index, accounts, comments, and site state live in D1. Everything is built only on Cloudflare Workers and Cloudflare services.
- The site title can be changed in Settings. Every account can pick a theme and timezone that apply only to itself (or follow the site); the administrator additionally sets the site-wide default theme and timezone. Settings take effect immediately — there is no save button. Settings has "Language" — Simplified Chinese, Traditional Chinese, Japanese, Korean, English or Spanish, applying only to your account (the administrator also sets the site language); if you have never chosen and your browser language differs from the site language, a language banner appears at the top. Settings also has "Comment history", where you can see comments you have posted and tap through to the post. The archive sidebar starts closed when the site opens; tap the top-left corner to expand it.
- Settings has "This project", which links to the GitHub repository.

## Publishing a post

After setup, publishing takes three things: your site address, the TOTP secret generated during setup, and the request format in [docs/PUBLISHING-API.md](docs/PUBLISHING-API.md).

The API accepts only a title and the Markdown body:

```http
POST /api/upload
Content-Type: application/json
X-TOTP-Code: 123456
User-Agent: Tsutae-Publisher/1.0
```

```json
{
  "title": "Today's news roundup",
  "content": "# Today's news roundup\n\nMarkdown body…"
}
```

Two easy pitfalls:

- Only one post can be published successfully per 30-second window; this is replay protection by design.
- Give your request a descriptive `User-Agent`, such as `Tsutae-Publisher/1.0`. The default identifier of some HTTP libraries can be blocked by Cloudflare with error 1010.

If the first line of the Markdown is a level-one heading identical to `title`, the reading page will not show the title twice.

Your TOTP secret is equivalent to publishing permission. Keep it in a password manager; do not commit it to GitHub or write it to public logs.

## From fork to deployment in the Cloudflare dashboard

This approach needs no Node.js or Wrangler on your own computer. Code is edited on GitHub, and resources and deployment are all done in the Cloudflare dashboard.

You will need:

- A GitHub account;
- A Cloudflare account;
- A domain already connected to Cloudflare;
- A TOTP authenticator, such as 1Password, Bitwarden, Google Authenticator, or your system's built-in passwords app.

The examples below use `news.example.com`. In practice, replace it with your own unused subdomain.

### 1. Fork the project

Click **Fork** in the top-right corner of this repository to copy the project to your own GitHub account. Everything you edit and connect to Cloudflare from here on is your fork.

A fork of a public repository is still public. The D1 ID, KV ID, and GitHub Client ID you fill in later are not passwords, but they will appear in the repository; the actual Client Secret, encryption key, and TOTP secret must never go in. If you do not even want resource IDs public, do not use a public fork — copy the code into your own private repository instead.

### 2. Create D1, R2, and KV in Cloudflare

Sign in to Cloudflare and create the three resources with the names below. Keeping the names the same means fewer configuration changes later.

#### D1 database

1. Open **Storage & Databases → D1 SQL Database**.
2. Click **Create Database**, name it `tsutae-db`, and create it.
3. Copy the **Database ID**; you will put it in the configuration shortly.
4. Open the database's **Console** (SQL editor).
5. Go back to GitHub, open the `migrations/` directory in your fork, and paste the full contents of the nine migration files `0001` through `0009` into the Console in order, running each one.

This creates all the tables the site needs. Only do it on first deployment; if the project adds migration files later, run just the new one by number.

#### R2 bucket

1. Open **Storage & Databases → R2 Object Storage**.
2. Click **Create bucket** and name it `tsutae-articles`.
3. Leave location and storage class at their defaults.

Do not enable public access or the `r2.dev` address. Post bodies should only ever be read by the Worker after sign-in.

#### KV namespace

1. Open **Storage & Databases → Workers KV**.
2. Click **Create instance**, name it `tsutae-config`, and create it.
3. Copy its **Namespace ID**.

### 3. Set a setup password

This step is optional but recommended. While the site is freshly deployed and not yet set up, a setup password stops someone else from binding their GitHub account first. Once setup is complete, the password stops working automatically.

KV does not store the password itself, only its SHA-256. Run this line in the browser developer console on a Cloudflare page; it prompts for the setup password you want and prints the value to put in KV:

```js
[...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(prompt('Setup password'))))].map(b => b.toString(16).padStart(2, '0')).join('')
```

Then open the `tsutae-config` namespace you just created and add a record:

- Key: `SETUP_PASSWORD_HASH`
- Value: the SHA-256 printed above

### 4. Create a GitHub OAuth App

On GitHub, open **Settings → Developer settings → OAuth Apps → New OAuth App** and fill in:

- **Application name**: `Tsutae`, or any name you like
- **Homepage URL**: `https://news.example.com`
- **Authorization callback URL**: `https://news.example.com/auth/github/callback`

Device Flow does not need to be enabled. After creating it, note the **Client ID** and generate a **Client Secret**. Put the Client Secret in your password manager for now; later it goes only into a Cloudflare Secret.

The callback URL must match your real address character for character, including `https` and the trailing `/auth/github/callback`.

### 5. Edit `wrangler.jsonc` in your fork

Open `wrangler.jsonc` at the root of your fork on GitHub and click the pencil icon to edit.

First replace the three placeholders:

- `REPLACE_WITH_YOUR_D1_DATABASE_ID` → the D1 Database ID
- `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` → the KV Namespace ID
- `REPLACE_WITH_GITHUB_OAUTH_CLIENT_ID` → the GitHub OAuth App's Client ID

Then add your real domain near the top of the configuration. These two entries can go after `"name": "tsutae",`:

```jsonc
"workers_dev": false,
"routes": [
  { "pattern": "news.example.com", "custom_domain": true }
],
```

And add this inside `"vars"`:

```jsonc
"APP_BASE_URL": "https://news.example.com",
```

Mind the JSON commas. Commit the changes to your fork's `main` branch.

Do not put the Client Secret, `ENCRYPTION_KEY`, or the TOTP secret here.

### 6. Have Cloudflare import your fork

Back in Cloudflare:

1. Open **Workers & Pages**.
2. Click **Create application** and choose **GitHub**.
3. Authorize Cloudflare's GitHub App as prompted and select your Tsutae fork.
4. Choose `main` as the production branch.
5. Leave the root directory as `/`.
6. Leave the build command empty.
7. Use `npx wrangler deploy` as the deploy command.
8. Click **Save and Deploy**.

Cloudflare installs dependencies and deploys the Worker, the frontend files, the D1/R2/KV bindings, and the custom domain by itself. After the first successful deployment the site exists, but it still needs two runtime secrets — do not run setup yet.

If the deployment log clearly says your account does not support the Rate Limiting binding, go back to GitHub, delete the whole `"ratelimits"` block from `wrangler.jsonc`, and commit again. The project has its own D1-based rate limiting, so removing this optional binding does not leave the publishing API exposed.

### 7. Add the two Secrets in Cloudflare

Open the newly deployed `tsutae` Worker and go to **Settings → Variables and Secrets**. Add two values of type **Secret**.

The first:

- Name: `GITHUB_OAUTH_CLIENT_SECRET`
- Value: the GitHub Client Secret generated in step 4

The second is `ENCRYPTION_KEY`. It encrypts the TOTP secret in the database and must be 32 random bytes in Base64. You can generate it in the browser developer console on a Cloudflare page:

```js
btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
```

Put the output in as `ENCRYPTION_KEY` and keep a copy in your password manager. Do not change it casually once the site is in use, or the TOTP secret already in the database will no longer decrypt.

After adding both Secrets, click **Deploy** to make them take effect. Do not put them in **Build variables and secrets**; those are for build time and the Worker cannot read them at runtime.

### 8. Open the site and finish setup

Visit `https://news.example.com` and walk through the wizard:

1. If you set a setup password, enter it first.
2. Authorize on GitHub to bind the one account that will be able to sign in.
3. Generate the TOTP secret, scan it with your authenticator, and save the plain-text secret in your password manager.
4. Enter the current 6-digit code from your authenticator.
5. Choose a UTC timezone and theme to finish setup.

Setup can only be completed once. Afterwards, the setup password and wizard are closed for good; only the administrator account can change site settings, and guest reading and registration can be turned on in Settings as needed.

### 9. Publish your first post

Publish your first post in the format from [docs/PUBLISHING-API.md](docs/PUBLISHING-API.md). Refresh the site after it succeeds: the latest post appears on the home page, and the date shows up in the sidebar.

From then on, pushing code to your fork's `main` branch makes Cloudflare redeploy automatically. Ordinary code updates never need to touch D1, R2, KV, or Secrets; only when a new database migration file appears do you need to run that new migration in the D1 Console first.

## Local development and more detailed docs

If you prefer the command line, the repository also keeps the original deployment manual:

- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): Wrangler deployment, environment variables, and troubleshooting
- [docs/PUBLISHING-API.md](docs/PUBLISHING-API.md): the publishing API, Python/Node.js/curl examples, and error codes

Local checks:

```bash
npm install
npm run check
```

`npm run check` runs the TypeScript type check and 41 unit tests.
