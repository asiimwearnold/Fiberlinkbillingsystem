# Billing platform: milestones 1A, 1B and 1C

Multi-tenant billing core for WiFi hotspot operators, as described in the blueprint.

**1A (foundation):** operators, team roles, API keys, plans, customers, subscriptions, vouchers, payment settlement, an audit log, and the logic that turns a purchase into FreeRADIUS access.

**1B:** MTN MoMo payments, the customer portal API with SMS phone verification, per-operator encrypted payment settings, background payment confirmation, and a one-command server install with FreeRADIUS on PostgreSQL.

**1C (this version):** the operator dashboard at `/admin` and the customer portal at `/p/<operator>`, both served by the same server (no separate website to run).

- **Dashboard:** overview with money received and plans running (the read-only investor role sees only this page), customers (search, add, give or cancel a plan, reset a WiFi password), plans, vouchers (create and print), payments (including ones held for checking), team and roles, API keys, MTN settings, and the activity log. Each person sees only the pages their role allows.
- **Customer portal:** phone number and SMS code, the customer's WiFi login with copy buttons, plan and time left, free trials, buying with MTN Mobile Money (with the approval screen), and voucher redemption. It is built for phones: about 80 KB to download.

**Not built yet:** Airtel Money, router and site management screens, translations (English only for now), and the PHPNuxBill importer (it needs a real export from your pilot to be written correctly).

The dashboard is a small React app (Vite), not Next.js as first suggested. Both screens sit behind a login or a phone check and need no search-engine visibility, and a static build lets the API serve them itself: one service, no cross-site settings, nothing extra to deploy. The screens can be moved into Next.js later if you want server rendering.

## What was tested

`npm test` runs 52 backend tests, and `npm run test:web` runs 22 dashboard and portal tests. All of them use a real PostgreSQL engine (PGlite, in memory), with MTN and SMS replaced by fakes. The screen tests drive the real dashboard and portal against the real API, so a button that stops matching the server's behaviour fails a test. (They found two real bugs while being written.) They cover login and roles, tenant isolation, RADIUS rows, queueing and expiry, vouchers, phone verification (including limits and lock-out), the whole MoMo purchase flow (pending, approved, declined, wrong amount, wrong order, forged callback, background settlement, provider down), encrypted settings, API keys and the audit log.

**Not tested:** the screens in a real browser (the tests use a simulated one, so layout, fonts and the strict security policy have not been seen), the production database connection (`pg`) against a live PostgreSQL server, the install script, the FreeRADIUS configuration, the real MTN and Africa's Talking services, and any MikroTik. Treat the first deployment as a pilot. The install script checks the FreeRADIUS config before starting it and stops with a clear message if anything is wrong.

## Install on a server (Ubuntu 24.04)

```bash
unzip billing-platform.zip && cd billing-platform
sudo DOMAIN=billing.example.com deploy/install-platform.sh install    # omit DOMAIN to skip HTTPS
sudo deploy/install-platform.sh add-router bakuli-hub 10.77.0.2 YOUR-SHARED-SECRET
sudo deploy/install-platform.sh status
```

For real SMS codes also pass `SMS_PROVIDER=africastalking AT_USERNAME=... AT_API_KEY=... AT_SENDER_ID=...`. Without them, codes are only printed to the service log (`journalctl -u billing-platform`), which is fine for testing and not for customers. Later code changes: `sudo deploy/install-platform.sh update`.

After installing, open `https://YOUR-DOMAIN/admin` for the dashboard. Customers go to `https://YOUR-DOMAIN/p/<operator name>`, for example `/p/bakuli`; put that link on a poster or the hotspot login page. The install script prints the one command that creates your first operator. Secrets are generated and saved in `/root/.billing-platform.secrets`: **back up `SECRETS_KEY` offline**, because stored payment credentials cannot be decrypted without it.

Run `setup-wireguard.sh` from the first bundle afterwards so RADIUS is reachable only through the private tunnel.

## Run it locally

Run `npm run build:web` before the first API start and after frontend changes; restart the API after rebuilding so it reloads the generated page files. `npm run dev` loads `.env` automatically. The Vite dev server is also available with `npm --prefix web run dev` while the API is running on port 3000.


Requires Node 20+ and a PostgreSQL database.
Set `HOST=127.0.0.1` in `.env` for a localhost-only development server.

```bash
npm install
cp .env.example .env        # fill in the three values, then load them into your shell
npm run migrate             # creates the tables (the server also does this on start)
npm run build:web           # builds the admin and portal served by the API
npm run build && npm start  # or: npm run dev
```

(Locally you also need `SECRETS_KEY` in your environment; see `.env.example`.)

## Stakeholder preview: Supabase + Netlify

The project includes a Netlify Server deployment entry and `netlify.toml`. Netlify Server supports the existing Fastify API and requires Node.js 24 or later. It is currently in Early Access, so the feature must be available to your Netlify account.

1. Create a Supabase Free project in Frankfurt, if available, and copy its PostgreSQL connection string. The Netlify server is configured for Frankfurt; use the session pooler connection string if the direct database host is unreachable from Netlify.
2. Connect this repository to Netlify. The checked-in `netlify.toml` builds the dashboard and API, publishes `web/dist`, routes the admin and portal pages, and schedules maintenance every five minutes.
3. Add these environment variables in Netlify with the Functions scope enabled: `DATABASE_URL`, `JWT_SECRET`, `PLATFORM_ADMIN_TOKEN`, `SECRETS_KEY`, and `SMS_PROVIDER=console`. Generate the secrets using the commands in `.env.example`. Do not upload `.env` or use real payment credentials for a stakeholder preview.
4. Leave `HOST`, `PORT`, and `WEB_ROOT` unset in Netlify. Netlify supplies `PORT`, and the dashboard is served as static files.

The Netlify server scales to zero while idle, so the first request after inactivity may be slower. Maintenance runs through a scheduled function every five minutes instead of relying on an in-process timer. Supabase Free projects can pause after a week without activity. Use synthetic data only; the console SMS provider does not send real codes.

Create the first operator (once per business):

```bash
curl -X POST http://localhost:3000/v1/platform/tenants \
  -H "x-platform-token: $PLATFORM_ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"slug":"bakuli","name":"Bakuli WiFi","ownerEmail":"you@example.com","ownerName":"Your Name","ownerPassword":"a-long-password"}'
```

Log in, then create a plan and give a customer a free trial:

```bash
TOKEN=$(curl -s -X POST http://localhost:3000/v1/auth/login -H "content-type: application/json" \
  -d '{"tenant":"bakuli","email":"you@example.com","password":"a-long-password"}' | jq -r .token)

curl -X POST http://localhost:3000/v1/plans -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"name":"Free Starter","price":0,"durationMinutes":30,"rateLimit":"1M/1M","dataCapMb":100,"maxFreePerCustomer":1}'
```

## Taking payments (MTN MoMo)

1. As the owner, save your MTN credentials (they are encrypted before storage and never shown again):

```bash
curl -X PUT https://YOUR-DOMAIN/v1/settings/payments/mtn_momo -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"subscriptionKey":"...","apiUser":"...","apiKey":"...","targetEnv":"mtnuganda","currency":"UGX","sendCallback":false}'
```

   For the MTN sandbox use `"baseUrl":"https://sandbox.momodeveloper.mtn.com","targetEnv":"sandbox","currency":"EUR"`. Production uses the address and credentials MTN gives you at onboarding (MTN is moving partners to `https://momoapi.momo.africa`, the default here).
2. Customers use the portal endpoints below. The server also checks pending payments every minute, so a payment approved after the customer closes the page is still settled.
3. `sendCallback: true` asks MTN to call `https://YOUR-DOMAIN/v1/callbacks/mtn-momo/<slug>`. It needs `PUBLIC_BASE_URL`, and in production MTN must have registered that callback host for you. Callbacks are optional.
4. A payment whose amount, currency or order id does not match is held with status `review` (list them with `GET /v1/payments?status=review`) and grants nothing.

## Customer portal API

| Endpoint | Purpose |
|---|---|
| `GET /portal/:slug/plans` | Plans on sale (public) |
| `POST /portal/:slug/otp/request` `{phone}` | Send a 6-digit code by SMS (3 per number per 15 minutes) |
| `POST /portal/:slug/otp/verify` `{phone, code}` | Check the code (5 tries); creates the customer on first use; returns a 2-hour token |
| `GET /portal/:slug/me` | Phone, hotspot login (phone number and password), active and queued plans |
| `POST /portal/:slug/purchase` `{planId}` | Free plans start at once; paid plans send an MTN prompt and return a `paymentId` |
| `GET /portal/:slug/payments/:id` | Checks with MTN and returns `pending`, `succeeded`, `failed` or `review` |
| `POST /portal/:slug/redeem` `{code}` | Redeem a voucher |

Send the token as `Authorization: Bearer <token>`. The dashboard and customer portal are served by the API on the same origin, so their browser requests do not require CORS.

## How access reaches FreeRADIUS

When a subscription becomes active, the platform writes `radcheck` and `radreply` rows for the username `<phone>@<slug>.wifi`. When it expires or is cancelled, those rows are deleted. FreeRADIUS reads the same database through its SQL module. Details, attribute by attribute, are in the blueprint, section 5.

Things to know before connecting a router:

- Import FreeRADIUS's own PostgreSQL schema **before** running `npm run migrate`, so FreeRADIUS owns the `radacct`, `nas` and related tables. The migration only creates `radcheck` and `radreply` if they are missing.
- The Traffic page refreshes every 30 seconds and discovers router/NAS addresses from `radacct` after the first customer accounting record. Configure interim accounting updates for fresh session counters. "Recent report" means an accounting update arrived within 10 minutes; it is not a router ping or a live Mbps measurement.
- FreeRADIUS must run in UTC, because expiry times are written in UTC.
- On the router, set the hotspot profile's `radius-default-domain` to `<slug>.wifi` so customers type only their phone number. Verify this on RouterOS 7 during the pilot.
- Use FreeRADIUS's default behaviour for expired users (reject). Do not use a config that accepts expired users into an "Expired" pool for hotspot access.
- Data caps use the custom attribute `Billing-Data-Cap` (this replaces `Max-Data` in the blueprint's section 5) and a counter that counts only usage since the current plan began. Caps are limited to 4,000 MB because the router's limit field is 32-bit. The counter lives in `deploy/freeradius/billing-counters`.
- The install script's FreeRADIUS site rejects expired accounts (unlike the first bundle's site, which was copied from PHPNuxBill's wiki).

## Project layout

```
migrations/        SQL, applied in order by the migrator
src/domain/        Business logic (subscriptions, vouchers, payments, RADIUS sync, roles)
src/payments/      MTN MoMo adapter and encrypted provider settings
src/http/app.ts    The REST API (staff, portal and callbacks) and page serving
web/               Dashboard (/admin) and customer portal (/p/<operator>), React + Vite
deploy/            Server install script and FreeRADIUS configuration
src/index.ts       Server start, migrations, and the one-minute expiry job
test/              Automated tests
```

## Roles

| Role | Can do |
|---|---|
| owner | Everything, including team, API keys and payment settings |
| manager | Everything except team, API keys and payment settings |
| support | Customers, giving plans, reading plans and vouchers |
| agent | Selling vouchers (sees only their own) |
| viewer | Totals report only, no customer details (the investor view) |
