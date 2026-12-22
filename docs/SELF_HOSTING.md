# Running your own InsertaBot server

This Worker is the server behind the InsertaBot web app and the InsertaBot
Android app. You can run your own copy on your own Cloudflare account and point
the Android app at it under **Settings > Server**. Your conversations, tools and
sign-ins then live on your account, not on the default server.

## What you need

- A Cloudflare account with **Workers AI** available.
- A domain on that account, for the server's address (for example
  `chat.example.com`).
- **Cloudflare Zero Trust** set up on the account (the free plan is enough).
  Sign-in goes through Cloudflare Access.
- Node.js 22 or newer, and this repository cloned.

```bash
npm install
```

## 1. Point the Worker at your domain

In `wrangler.jsonc`, replace the route with your own hostname and zone:

```jsonc
"routes": [
	{
		"pattern": "chat.example.com",
		"zone_name": "example.com",
		"custom_domain": true,
	},
],
```

Keep `workers_dev` and `preview_urls` set to `false`. The custom domain must be
the only way in, because Cloudflare Access protects that hostname and the
Worker trusts Access to have checked every request.

If you will open the web app from another origin than the Worker's own
address, add that origin to `ALLOWED_ORIGINS` in `src/lib/utils.ts`. The
Android app sends no `Origin` header and doesn't need an entry.

## 2. Set up sign-in with Cloudflare Access

1. In Zero Trust, add a **self-hosted application** that covers your Worker's
   hostname (the whole host, not only one path).
2. Under login methods, turn on **One-time PIN**. The Android app signs in by
   opening the server's address in a web view, so it uses the same email code
   login as the browser.
3. Add a policy that allows the people who should use your server, for
   example your own email address.
4. Copy the application's **AUD tag**.

Then set both values in `wrangler.jsonc` → `vars`:

```jsonc
"TEAM_DOMAIN": "https://<your-team-name>.cloudflareaccess.com",
"POLICY_AUD": "<the application's AUD tag>"
```

Neither value is a secret. While either is empty, the chat routes refuse every
request.

## 3. Create the AI Gateway

Model calls go through an AI Gateway with the id `insertabot-cfworker`, with
logging switched off in code (`src/lib/durable.ts`). In the Cloudflare
dashboard, under **AI > AI Gateway**, create a gateway with that id, or change
the id in `src/lib/durable.ts` to one you already have.

## 4. Optional: secrets

```bash
# Lets a tool added in one conversation follow the account into every
# conversation, on the web and in the app. Without it, tools stay per
# conversation.
openssl rand -base64 32 | npx wrangler secret put TOOLS_ENCRYPTION_KEY

# Only if you use an Access service token for a client and want it to share
# the conversation list of an email login. See the README.
npx wrangler secret put SERVICE_TOKEN_OWNERS
```

Keep a copy of `TOOLS_ENCRYPTION_KEY`. If it changes, saved tools can't be read
any more and have to be added again.

## 5. Deploy

```bash
npm run check    # typecheck, tests and a bundle build
npm run deploy
npm run db:migrate:remote
```

The first deploy creates the `insertabot-conversations` D1 database. Copy its
id from `npx wrangler d1 info insertabot-conversations` into the `database_id`
field of the `d1_databases` entry in `wrangler.jsonc`, so later deploys keep
using the same data.

## 6. Check it and connect the app

1. Open `https://chat.example.com/health` in a browser. After the Access
   login, it should answer with JSON that lists the server's features.
2. In the Android app, open **Settings > Server**, add your server's
   `https://` address and use **Check this server**. Before you sign in,
   it should say it found a server that asks you to sign in.
3. Switch to it. The app signs you out of the old server first, then shows the
   Access login for yours.

## Things to change for your own copy

- `SYSTEM_PROMPT` in `wrangler.jsonc` → `vars` sets the assistant's
  instructions.
- `PRIVACY.md` describes the default server run by Mistyk Media. If other
  people use your server, publish a privacy notice of your own.

## License

The server is licensed under the GNU Affero General Public License, version 3
(see `LICENSE`). If you change the code and let other people use your changed
server over the network, the license asks you to offer them its source code,
for example with a link in the web app.
