# Coupon Clipper

Self-hosted **TypeScript / Node.js** auto-coupon clipper, **Biggest Deals** ranker, and **historical grocery price tracker** — built for **Safeway / Albertsons** (and all 19 Albertsons banners) with a pluggable store-adapter architecture and zero browser extensions.

## Why this architecture?

- **Manual-once Playwright login:** Instead of brittle automated login scripts that break on Safeway's WAF, captchas, email/SMS MFA, or "Verify 180 Days" modals, `clipper login` opens a real Chromium window once. You sign in normally, and Playwright automatically captures your session cookies, `storeId`, `User-Agent`, and any API gateway headers observed on `/abs/pub/` requests.
- **Lightweight HTTP auto-clipper:** Subsequent runs replay the real Albertsons *for U* JSON API (`/abs/pub/xapi/offers/companiongalleryoffer` and `/abs/pub/web/j4u/api/offers/clip`) via Node `fetch`, rotating `Set-Cookie` headers back to disk and backing off politely on HTTP 429s.
- **Automatic SQLite price history & Biggest Deals:** Every run stores offers and distinct price points in SQLite (using Node's built-in `node:sqlite` — zero native C++ compilation needed on Windows or Raspberry Pi).
- **Local Web Dashboard:** React + Vite dashboard served directly by Node with **Overview & Clipper**, **Biggest Deals** (with "All-Time Low" badges), and interactive **Price History** charts.

## Requirements

- **Node.js 22.5+** (Node 22 or Node 24 LTS recommended; uses built-in `node:sqlite`)
- Chromium for the one-time interactive login (`npx playwright install chromium`)

## Quick Start (Windows PowerShell or Linux/macOS)

```powershell
git clone https://github.com/Noirdua/coupon-clipper.git
cd coupon-clipper
npm install
npm --prefix web install
npm run build
npx playwright install chromium
```

### 1. Sign in once (captures session & gateway headers automatically)

```powershell
npm run cli -- login --banner safeway
```

A Chromium window opens to `https://www.safeway.com/foru/coupons-deals.html`. Complete sign-in and any MFA/captcha yourself — the window closes automatically once your session is captured and saved to `data/sessions/default.json`.

### 2. Clip all unclipped coupons & record prices

```powershell
npm run cli -- clip
```

Useful flags:
- `--dry-run` — fetch offers and record price history without clipping
- `--account <name>` — target a specific saved account
- `--limit <n>` — clip at most `n` coupons

### 3. Open the local Web Dashboard

```powershell
npm run cli -- web --port 3456
```

Open `http://127.0.0.1:3456` in your browser. Pass `--daemon --interval 6h` to run scheduled auto-clipping alongside the web dashboard:

```powershell
npm run cli -- web --port 3456 --daemon --interval 6h
```

> **Want to preview the dashboard before logging in?**
> Run `npm run cli -- seed-demo` (or click **Load Sample Safeway Deals** in the web UI) to populate realistic sample Safeway deals and multi-week price history.


## Headless Raspberry Pi / Remote Server

Sign in once on Windows, then upload the saved session to a headless Pi from the dashboard.

1. On Windows, run `npm run cli -- login --banner safeway`. This writes `data/sessions/default.json`.
2. On the Pi, start the dashboard on your LAN (the default bind is `127.0.0.1`, which is only reachable on the Pi itself):

```bash
npm run cli -- web --host 0.0.0.0 --port 3456
```

3. From the Windows browser, open `http://<pi-lan-ip>:3456`, go to **Overview & Clipper**, and click **Upload Session** (or drop the file onto **Connected Store Sessions**). Choose `data/sessions/default.json`.
4. The uploaded session is saved under the Pi's `data/sessions/` directory with owner-only permissions on POSIX, and the account appears in the session list immediately.

The dashboard has no login of its own, so only expose `--host 0.0.0.0` on a trusted home network.

## Scheduling on Windows & Raspberry Pi

- **Built-in daemon:** `npm run cli -- daemon --interval 6h`
- **Raspberry Pi (DietPi / Linux) cron** — capture your session on desktop once, copy `data/sessions/default.json` to your Pi (`chmod 600`), then add to `crontab -e`:
  ```cron
  0 7,19 * * * cd /home/pi/coupon-clipper && /usr/bin/node dist/cli.js clip >> /home/pi/coupon-clipper/data/clipper.log 2>&1
  ```
- **Windows Task Scheduler:** Run `node dist/cli.js clip` in your `coupon-clipper` directory on a daily trigger.

## CLI Reference

| Command | Description |
| --- | --- |
| `clipper banners` | List all 19 supported Albertsons / Safeway banners |
| `clipper login --banner safeway [--account default]` | Open visible Chromium window for manual-once login & session capture |
| `clipper status [--verify]` | Show saved sessions, age, DB totals (and optionally verify live API auth) |
| `clipper clip [--dry-run] [--account <name>] [--limit <n>]` | Fetch offers, snapshot prices, and auto-clip unclipped coupons |
| `clipper daemon [--interval 6h]` | Run scheduled auto-clipping in a background loop |
| `clipper web [--port 3456] [--host 127.0.0.1] [--daemon]` | Start the local HTTP API + React dashboard. Use `--host 0.0.0.0` to reach it from another computer on your LAN |
| `clipper deals [--sort discount_percent] [--category ...]` | Print top ranked deals in the terminal |
| `clipper seed-demo` | Populate sample Safeway deals and multi-week price history |

## Supported Albertsons Banners

`safeway`, `albertsons`, `vons`, `jewelosco`, `acme` (`acmemarkets`), `shaws`, `starmarket`, `pavilions`, `randalls`, `tomthumb`, `carrsqc` (`carrs`), `haggen`, `andronicos`, `balduccis`, `kingsfoodmarkets`, `albertsonsmarket`, `amigosunited`, `marketstreetunited`, `unitedsupermarkets`.

## Adding Another Store Chain

Implement the `StoreAdapter` interface in `src/stores/types.ts` (`login`, `fetchOffers`, `clipOffer`, `isSessionValid`) and register it in `src/stores/index.ts`. Deal parsing, SQLite storage, price history, scheduling, and the web dashboard automatically work for any registered adapter.

## Development

```bash
npm run typecheck   # TypeScript check for server + web
npm test            # Vitest suite (parser, adapter, SQLite, HTTP API)
npm run build       # Compile server (dist/) and web dashboard (web/dist/)
```

## Automatic token refresh

Safeway access tokens last about 45 minutes. The site itself renews the sign-in session with
`POST https://ciam.albertsons.com/api/v1/sessions/me/lifecycle/refresh` and then reloads user info
(`GET /bin/safeway/unified/userinfo`). Its Okta config also publishes the token endpoint
`https://ciam.albertsons.com/oauth2/ausp6soxrIyPrm8rS2p6/v1/token` and web client id
`0oap6ku01XJqIRdl42p6`, with scope `openid profile email offline_access used_credentials`.

A fresh `login` stores any refresh token, token endpoint, client id, and scope it can observe,
plus the JWT expiry. Before clipping, and again after an HTTP 401, the clipper refreshes the
access token when it is expired or within 5 minutes of expiring. If no refresh token was saved,
it falls back to the site's cookie-based session refresh.

Existing session files from before this change do not contain a refresh token. Run
`npm run cli -- login --banner safeway` once on Windows, then upload the new
`data/sessions/default.json` to the Pi.


## Multi-account

Each saved login is a named account stored as `data/sessions/<account>.json`.

- Sign in as a named account: `npm run cli -- login --banner safeway --account mom`
- List named accounts: `npm run cli -- accounts` ( `npm run cli -- status` also lists saved sessions)
- Clip every saved account: `npm run cli -- clip`
- Clip one account: `npm run cli -- clip --account mom`
- The daemon clips every saved account unless `--account <name>` is set.

In the dashboard, **Upload Session** opens a panel where you can type a new account name or choose an existing account to refresh. If the name is left blank, the uploaded file's `account` field is used, or `default`. Each account row can clip, update, rename, or delete that account. Deleting an account removes its session file, offers, and clip runs, and keeps shared price history. **Biggest Deals** can be filtered by account.
