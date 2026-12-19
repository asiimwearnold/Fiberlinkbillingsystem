# Billing platform: milestones 1A, 1B and 1C

Multi-tenant billing core for WiFi hotspot operators, as described in the blueprint.

**1A (foundation):** operators, team roles, API keys, plans, customers, subscriptions, vouchers, payment settlement, an audit log, and the logic that turns a purchase into FreeRADIUS access.

**1B:** MTN MoMo payments, SMS phone verification, per-operator encrypted payment settings, background payment confirmation, and a one-command server install with FreeRADIUS on PostgreSQL.

**1C (this version):** the operator dashboard at `/admin` and the customer portal at `/p/<operator>`, both served by the same server (no separate website to run).

- **Dashboard:** overview with money received and plans running (the read-only investor role sees only this page), customers (search, add, give or cancel a plan, reset a WiFi password), plans, vouchers (create and print), payments (including ones held for checking), team and roles, API keys, MTN settings, and the activity log. Each person sees only the pages their role allows.
- **Customer portal:** account holders can use SMS verification, free trials, plan status, and voucher redemption. Guests can buy short-term plans with MTN Mobile Money without an account or OTP; after confirmed payment, they receive a one-time voucher by SMS, redeem it on the billing page, then use that code as both hotspot username and password. Plans of 30 days or longer require an operator-assigned subscriber account ID and a payer phone number; payment activates the plan on that subscriber account. Common plan terms include 30, 90, and 365 days, with custom durations still available.

**Routers and sites (new):** the dashboard's Routers page registers each router with its own generated secret (shown once), records it for FreeRADIUS, shows the commands to paste into the MikroTik, groups routers into sites, shows when each last reported, and names routers on the Traffic page. A router address can belong to only one operator. On a server with the installer's setup, FreeRADIUS restarts itself when the list changes (FreeRADIUS reads its router list only at start-up); elsewhere, run `sudo systemctl restart freeradius` after changes. On preview sites without FreeRADIUS, routers are recorded but cannot log customers in.

**Not built yet:** Airtel Money (the official developer portal requires sign-in to access its API collection; payment endpoints are not guessed), translations (English only for now), and the PHPNuxBill importer (it needs a real export from your pilot to be written correctly).

**Deferred to version 2:** OpenWrt + CoovaChilli/openNDS support for non-MikroTik routers. Version 1 and the pilot target MikroTik RouterOS only. Version 2 would add standard WISPr bandwidth attributes (`WISPr-Bandwidth-Max-Down`/`-Up`) so speed limits and fair-use throttling work on those NAS devices; authentication, accounting, expiry, `Session-Timeout` and Disconnect already use standard RADIUS.

The dashboard is a small React app (Vite), not Next.js as first suggested. Both screens sit behind a login or a phone check and need no search-engine visibility, and a static build lets the API serve them itself: one service, no cross-site settings, nothing extra to deploy. The screens can be moved into Next.js later if you want server rendering.

## What was tested

`npm test` runs the backend suite, and `npm run test:web` runs the dashboard and portal suite. They use PGlite (in-memory PostgreSQL), with MTN and SMS replaced by fakes. Portal tests cover account-free guest checkout, payment-linked voucher SMS and single redemption, subscriber-ID purchases, and 30/90/365-day plan presets, alongside existing login, roles, vouchers, RADIUS, and payment cases.

**Not tested:** the screens in a real browser (the tests use a simulated one, so layout, fonts and the strict security policy have not been seen), the production database connection (`pg`) against a live PostgreSQL server, the install script, the FreeRADIUS configuration, the real MTN and Africa's Talking services, and any MikroTik. Treat the first deployment as a pilot. The install script checks the FreeRADIUS config before starting it and stops with a clear message if anything is wrong.

## Pilot runbook

See **[PILOT.md](PILOT.md)** for the practical pilot map: required hardware (server, MikroTik,
phones), the two pilot topologies (VPS + WireGuard or a local LAN lab), network ports, server
install, WireGuard/MikroTik/dashboard steps, an acceptance checklist for every feature, a
`radclient` dry run without a router, and troubleshooting.

## Install on a server (Ubuntu 24.04)

```bash
unzip billing-platform.zip && cd billing-platform
sudo DOMAIN=billing.example.com deploy/install-platform.sh install    # omit DOMAIN to skip HTTPS
sudo deploy/install-platform.sh add-router bakuli-hub 10.77.0.2 YOUR-SHARED-SECRET   # or add routers in the dashboard: Routers page
sudo deploy/install-platform.sh status
```

For real SMS also pass `SMS_PROVIDER=africastalking AT_USERNAME=... AT_API_KEY=... AT_SENDER_ID=...`. With `SMS_PROVIDER=console`, full SMS messages are printed to the service log (`journalctl -u billing-platform`), including guest voucher codes; use test data only. Later code changes: `sudo deploy/install-platform.sh update`.

After installing, open `https://YOUR-DOMAIN/admin` for the dashboard. Customers go to `https://YOUR-DOMAIN/p/<operator name>`, for example `/p/bakuli`; put that link on a poster or the hotspot login page. The install script prints the one command that creates your first operator. Secrets are generated and saved in `/root/.billing-platform.secrets`: **back up `SECRETS_KEY` offline**, because stored payment credentials cannot be decrypted without it.

Run `setup-wireguard.sh` from the first bundle afterwards so RADIUS is reachable only through the private tunnel.

## Run it locally

Run commands from the **billing-platform repository root** (the folder containing this `README.md` and the root `package.json`), not from `web/` or another project workspace. This project requires Node 20+ and a reachable PostgreSQL database.

Copy `.env.example` to `.env`. `npm run dev` loads that file automatically. The example `DATABASE_URL` is only a placeholder: it works only if your local PostgreSQL has a `billing` user with password `change-me` and a `billing` database. Otherwise, replace it with credentials for your local PostgreSQL, or use the Supabase Session Pooler URL. PostgreSQL error `28P01` means the server rejected the username/password; check the target host and credentials rather than changing application code.

Keep `.env` local and untracked. When connecting to a database shared with Netlify, use the same `SECRETS_KEY` configured in Netlify; changing this key makes previously encrypted payment settings unreadable. Do not copy production credentials into a local environment unless that is intentional.

`npm start` runs the compiled server and does **not** load `.env` itself. For a compiled local run, use `node --env-file=.env dist/index.js`, or provide the variables through your shell. Set `HOST=127.0.0.1` in `.env` for a localhost-only development server.

```bash
npm install
cp .env.example .env        # set a real DATABASE_URL and generate the three secrets
npm run migrate             # creates the tables (the server also does this on start)
npm run build:web           # builds the admin and portal served by the API
npm run build && node --env-file=.env dist/index.js  # or: npm run dev
```

Run `npm run build:web` before starting the API when you want it to serve the dashboard and portal, and again after frontend changes. Restart the API after rebuilding so it reloads the generated files. For frontend-only iteration, run `npm --prefix web run dev` from the repository root while the API is running on port 3000; Vite proxies `/v1` and `/portal` to that API.

## Stakeholder preview: Supabase + Netlify

The project uses standard Netlify Functions, so it does not require Netlify Server or a credit-based plan. The dashboard and portal are static files; `/v1/*`, `/portal/*`, and `/healthz` are rewritten to a function that runs the existing Fastify routes with `app.inject`. Netlify builds from the repository root using the command in `netlify.toml` and Node 24; it does not use the local `.env` file.

1. Create a Supabase Free project and copy its PostgreSQL Session Pooler connection string.
2. Connect this repository to Netlify. The checked-in `netlify.toml` builds the dashboard and API, publishes `web/dist`, routes the admin and portal pages, and schedules maintenance every five minutes.
3. Add these environment variables in Netlify with the Functions scope enabled: `DATABASE_URL`, `JWT_SECRET`, `PLATFORM_ADMIN_TOKEN`, `SECRETS_KEY`, and `SMS_PROVIDER=console`. Generate the secrets using the commands in `.env.example`. Do not upload `.env` or use real payment credentials for a stakeholder preview.
4. Leave `HOST`, `PORT`, and `WEB_ROOT` unset in Netlify. Netlify supplies its own runtime context; the dashboard is served from the static `web/dist` publish directory. The migrations are included with the function bundle.

**Keep the environments straight:** local startup reads `<repo-root>/.env`; Netlify reads its site environment settings. A local database URL such as `localhost:5432` is not reachable by a deployed Netlify function. Use the Supabase Session Pooler URL in Netlify, and use it locally only when you intentionally want both environments to access the same database. Never commit `.env` or paste secret values into logs or chat.

Function instances can cold-start, and in-memory rate-limit state is per instance, so this is for a small stakeholder preview rather than production. The API applies database migrations when a function instance starts. Maintenance runs through a scheduled function every five minutes instead of relying on an in-process timer. Supabase Free projects can pause after a week without activity. Use synthetic data only; the console SMS provider does not send real codes.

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
2. Customers use the portal endpoints below. A standalone server checks pending payments every minute; the Netlify preview checks them every five minutes through its scheduled function.
3. `sendCallback: true` asks MTN to call `https://YOUR-DOMAIN/v1/callbacks/mtn-momo/<slug>`. It needs `PUBLIC_BASE_URL`, and in production MTN must have registered that callback host for you. Callbacks are optional.
4. A payment whose amount, currency or order id does not match is held with status `review` (list them with `GET /v1/payments?status=review`) and grants nothing.
5. In the public portal, a guest can buy a paid plan shorter than 30 days, approve the MTN prompt, and receive a one-time voucher by SMS. The guest enters that voucher on the billing page once to activate it, then manually logs in to the hotspot using the voucher as both username and password. The code remains valid for reconnects until the plan expires. For plans of 30 days or longer, first assign the customer a unique subscriber account ID in **Customers**. The buyer enters that ID and the payer phone number; successful payment activates the plan on the matched account. Configure Africa's Talking for real SMS. The standalone service retries failed voucher delivery every minute; the Netlify scheduled function retries every five minutes.

## Customer portal API

| Endpoint | Purpose |
|---|---|
| `GET /portal/:slug/plans` | Plans on sale (public) |
| `GET /portal/:slug/payment-methods` | Configured guest payment methods (public; currently MTN only) |
| `POST /portal/:slug/otp/request` `{phone}` | Send a 6-digit code by SMS (3 per number per 15 minutes) |
| `POST /portal/:slug/otp/verify` `{phone, code}` | Check the code (5 tries); creates the customer on first use; returns a 2-hour token |
| `GET /portal/:slug/me` | Phone, hotspot login, active and queued plans |
| `POST /portal/:slug/purchase` `{planId}` | Free and short paid plans for signed-in accounts; plans of 30 days or longer use subscriber-account checkout |
| `GET /portal/:slug/payments/:id` | Checks with MTN and returns `pending`, `succeeded`, `failed` or `review` |
| `POST /portal/:slug/guest-purchase` `{planId, phone, provider}` | Start a paid short-term guest purchase without OTP or a portal account |
| `GET /portal/:slug/guest-payments/:id` | Public guest payment status and whether the voucher SMS was accepted |
| `POST /portal/:slug/guest-redeem` `{code}` | Activate a payment-issued guest voucher once |
| `POST /portal/:slug/account-purchase` `{planId, accountId, phone, provider}` | Start a 30-day-or-longer purchase for a subscriber account; `phone` receives the payment prompt |
| `GET /portal/:slug/account-payments/:id` | Public status for a subscriber-account purchase |
| `POST /portal/:slug/redeem` `{code}` | Redeem a voucher |
| `GET /portal/:slug/me/payments` | The signed-in customer's paid payments with receipt numbers (20 most recent) |
| `GET /portal/:slug/me/usage` | The signed-in customer's data used on the current plan and open session (FreeRADIUS accounting) |

Customer profile and signed-in purchase endpoints require `Authorization: Bearer <token>`; guest and subscriber-account checkout plus their payment-status endpoints are public. The public payment-status responses never return voucher codes. The dashboard and customer portal are served by the API on the same origin, so their browser requests do not require CORS.

## How access reaches FreeRADIUS

When a subscription becomes active, the platform writes `radcheck` and `radreply` rows for `<phone>@<slug>.wifi` (account login) or `<voucher>@<slug>.wifi` (redeemed guest voucher). Guest vouchers use the same code as the RADIUS password. When access expires or is cancelled, those rows are deleted. FreeRADIUS reads the same database through its SQL module. Details, attribute by attribute, are in the blueprint, section 5.

Things to know before connecting a router:

- Import FreeRADIUS's own PostgreSQL schema **before** running `npm run migrate`, so FreeRADIUS owns the `radacct`, `nas` and related tables. The migration only creates `radcheck` and `radreply` if they are missing.
- The Traffic page refreshes every 30 seconds and discovers router/NAS addresses from `radacct` after the first customer accounting record. Configure interim accounting updates for fresh session counters. "Recent report" means an accounting update arrived within 10 minutes; it is not a router ping or a live Mbps measurement.
- FreeRADIUS must run in UTC, because expiry times are written in UTC.
- On the router, set the hotspot profile's `radius-default-domain` to `<slug>.wifi` so customers can enter just their phone number or voucher code as the username. For a guest voucher, they also enter that same voucher code as the password. Verify this on RouterOS 7 during the pilot.
- Use FreeRADIUS's default behaviour for expired users (reject). Do not use a config that accepts expired users into an "Expired" pool for hotspot access.
- Data caps use the custom attribute `Billing-Data-Cap` (this replaces `Max-Data` in the blueprint's section 5) and a counter that counts only usage since the current plan began. The counter lives in `deploy/freeradius/billing-counters`. The router's limit field is 32-bit (about 4,000 MB); plans above that, and any plan with a slower speed after its cap, are counted by the app (`enforceDataCaps`) and never write `Billing-Data-Cap`.
- Paid time uses `Billing-Session-Cap` and the `billing-session-counter` module (`deploy/freeradius/billing-session-counter`), which makes FreeRADIUS send `Session-Timeout` for the time left and reject logins after it. Grace-window rows have no session or data cap.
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
| manager | Everything except team, API keys and payment settings (managers can manage routers, see traffic and resolve payments held for review) |
| support | Customers, giving plans, reading plans and vouchers, recording payments taken at the counter |
| agent | Selling vouchers (sees only their own) |
| viewer | Totals report only, no customer details (the investor view) |

## Renewal reminders

Customers on longer paid plans get one SMS shortly before the plan ends, with a link to renew. This brings back customers you already have.

- **Off by default.** The owner turns it on under Settings, Renewal reminders, and chooses how long before the end (12, 24, 48 or 72 hours). Every text is a normal SMS charged to your SMS account.
- **Who gets one:** customers whose paid plan lasts 3 days or more, who have not already lined up another plan, and who have not switched reminders off. Never for free plans or hourly and daily plans, and never in the first half of a short plan. One text per plan period.
- **Opt-out:** customers can switch reminders off themselves on the customer page, and staff can switch them off for a customer from the customer's details.
- **Limits:** a failing text is retried 3 times, then left for a person (an activity-log entry is written). At most 500 reminders per operator per 24 hours.
- **How it runs:** inside the same maintenance job as expiry and payment checks (every minute on your server, every 5 minutes on the Netlify preview). The renewal link needs `PUBLIC_BASE_URL`; without it the text is sent without a link.
- **SMS on the Netlify preview:** with `SMS_PROVIDER=console` texts are only printed to the function log.

## Batch 7 (December 2026): agent wallets and voucher pricing

- **Agents as resellers.** Plans have an optional **Agent price (UGX)**: what an agent pays from their wallet for each voucher. Leave it empty and agents create vouchers exactly as before (no wallet charge). An agent price cannot be above the plan price, and clearing it turns wallet charging off.
- **Wallet top-ups.** The new **Agents & wallets** page (owner, manager, support) lists agents with their wallet balance and vouchers issued. **Top up** records money the agent paid you (positive amount) or a correction (negative), written to an append-only ledger (`agent_wallet_entries`) and the activity log (`agent.wallet.adjust`). Agents see their own wallet and statement on the same page (**My wallet**).
- **Batches charged to the wallet.** When an agent creates a voucher batch on a plan with an agent price, `agent price × quantity` is taken from the wallet in the same transaction; without enough balance the request is refused (`insufficient_balance`) and nothing is created. The batch stores its `unit_cost`. Cancelling an unused voucher from such a batch refunds its cost to the wallet.
- **Statement.** Each wallet shows the balance, vouchers issued and used, value used at plan price, total topped up and spent, and the full ledger. The Vouchers page shows an agent's wallet balance and the cost of the batch they are about to create.
- **API:** `GET /v1/agents` and `GET /v1/agents/:id/wallet` (`customers:read`), `POST /v1/agents/:id/wallet` (`payments:record`), and `GET /v1/agent/wallet` for agents (`vouchers:write`). Migration `011_agent_wallets.sql`.
- **Not in this batch:** customer add-on top-ups and a customer wallet, discount/promo codes, fiber postpaid invoices, and Airtel Money — each still needs a product or credentials decision.

## Batch 6 (December 2026): session cut-off, grace WiFi and fair-use throttling

- **Session-Timeout from paid time (no router change needed).** When a plan is active, `radcheck` gets `Billing-Session-Cap` (the plan's paid seconds). FreeRADIUS's new `billing-session-counter` (installed by the installer as `mods-enabled/billing-session-counter`) counts accounting time since the plan started (`app_radius_windows`) and sends `Session-Timeout` with what is left, rejecting once it is used up. A session therefore cannot outlive the plan, even after a late login. Run `sudo deploy/install-platform.sh update` on an existing server to install the new counter and dictionary entries.
- **Grace period (slow WiFi after the plan ends).** Set **Grace after the plan ends (minutes)** on a plan (0–10080, default 0). When the plan ends and no other plan is queued, the subscription becomes `grace` with `grace_until`; RADIUS keeps working at 256 Kbps (`256k/256k`) with no data or time cap until then, and access is removed afterwards. Buying a new plan (paid, voucher, free or given by staff) ends grace at once. A queued plan starts instead of grace. The portal says “Your plan ended … Slow WiFi stays on until …”, and the customer page in the dashboard shows the grace badge and end time.
- **Fair-use throttling after a data cap.** Plans now have **After data runs out**: stop (today's behaviour) or slow to 256 Kbps, 512 Kbps, 1 Mbps or 2 Mbps. Data limits can be any size up to 1 TB (`data_cap_mb`), but limits above 4000 MB need a slow speed, because the router's own counter is 32-bit. Plans with a slow speed are counted by the app instead (`enforceDataCaps`, run with the maintenance job every minute): `Billing-Data-Cap` is not written to `radcheck`; when usage since the plan started reaches the limit, `Mikrotik-Rate-Limit` is rewritten, `data_cap_applied_at` is recorded, and an activity-log entry `subscription.throttled` is written. A new plan period starts a fresh allowance.
- **Instant disconnect / speed change with RADIUS CoA (off by default).** Set `RADIUS_COA_ENABLED=true` (optional `RADIUS_COA_PORT`, default 3799; `RADIUS_COA_TIMEOUT_MS`, default 1500) to let the server send RFC 5176 Disconnect-Request and CoA-Request packets to routers using each router's FreeRADIUS `nas` secret. With CoA on: cancelling a plan, resetting a hotspot password, expiry/grace ending and queued-plan promotion cut live sessions immediately; moving into grace or hitting a data cap sends a CoA rate change; the dashboard has **Disconnect WiFi now** on the customer page (`POST /v1/customers/:id/disconnect`, `customers:write`) and writes `customer.disconnect` to the activity log. CoA is best effort: if a router does not answer, RADIUS rows are already correct for the next login. It has only been tested against a mock router so far — try it on one router during the pilot.
- **Migration `010_grace_and_fup.sql`** adds `plans.grace_minutes`, `plans.throttle_rate`, `subscriptions.grace_until`, `subscriptions.data_cap_applied_at`, the `grace` subscription status, and raises the data-cap maximum.

## Batch 5 (December 2026): cash payments, receipts, usage and reports

- **Record a payment taken at the counter.** Open a customer and use **Record a payment**: choose the paid plan, **Cash** or **Other (manual)**, and an optional note. The plan starts (or queues behind the current one) straight away, the payment is marked paid, and an activity-log entry is written. Owners, managers and support have the new `payments:record` permission; agents, viewers and API keys do not. The amount recorded is always the plan price, so receipts and totals agree with the price list. A free plan cannot be recorded as a payment.
- **Receipts.** Every payment that succeeds gets a receipt number per operator (`R-000001`, `R-000002`, …; migration `009_manual_payments.sql` also numbers earlier payments). **Payments → Receipt** opens a printable receipt; a cash or manual payment also texts the customer `payment received … Receipt R-00000X.` (set `notify: false` on the API to skip the text).
- **Customer payment history.** Signed-in customers see their recent paid plans with receipt numbers on the portal page. New endpoints: `GET /portal/:slug/me/payments` and `POST /v1/payments` (`payments:record`).
- **Usage.** A customer's **Usage** card in the dashboard and **Your usage** in the portal show data used since the current plan started, the plan's limit, the open session (IP and device when the router reports them) and the last report, read from FreeRADIUS accounting. On a server without accounting it says so instead of failing. New endpoints: `GET /v1/customers/:id/usage` (`customers:read`) and `GET /portal/:slug/me/usage`.
- **Reports page.** A new **Reports** page (owner, manager, investor) shows money received by plan and by payment method for the last 7, 30 or 90 days, plus a **Download CSV** of payments (`GET /v1/reports/payments.csv`, 5000 rows, dates in East Africa Time). The CSV contains customer phone numbers, so it needs `customers:read`; the read-only investor sees the totals but not the download. New endpoints: `GET /v1/reports/revenue-by-plan` and `GET /v1/reports/revenue-by-method` (`reports:read`).
- **Payments list** now shows the payment method, receipt number and who recorded it, and the Overview money card says “All payment methods”.

## Review fixes (December 2026)

- **Investor view:** the read-only role no longer sees a permission error and a dead "View traffic" link on Overview; the Hotspot activity card shows only to roles that can see traffic.
- **Netlify:** the real visitor address is passed to the API, so per-visitor rate limits stay per visitor instead of becoming one shared limit.
- **Migrations:** each file runs in one locked transaction with its record, so servers starting together take turns and a crash cannot leave a half-recorded migration. The folder is found next to the code first, then from the working directory. Node 20.11 or newer is required.
- **Traffic:** sessions that log in with a guest-payment voucher code are now counted for the right operator.
- **Guest voucher SMS:** a number that keeps failing is retried 10 times, then left for a person; an activity-log entry records it.
- **Payment prompts:** guest and subscriber-account checkouts, which text a payment prompt to a phone nobody has verified, are capped per operator per hour (200 by default) so the system cannot be used to spam strangers.
- **Kept as you built it:** payments must match the plan price exactly (overpayments are held for review).

## Batch 4 (December 2026): hotspot QR poster and self-service page

- **Hotspot QR page (dashboard → Hotspot QR):** shows the customer page link `/p/<slug>`, a QR code, **Download QR (SVG)** and a printable poster with the operator name and three steps. Set the **public address phones can reach** (your https domain, or your LAN IP when testing locally); a warning appears if you leave `localhost`. The same link works on all of the operator's hotspots.
- **Self-service customer page (`/p/<slug>`, also the QR destination):**
  - **Get online** choice cards: **Create an account or sign in** (SMS code) or **Buy a day voucher** (Mobile Money, no account).
  - Plans are grouped as **Day-to-day plans — no account needed**, **Free trial** (sign in to start), **Monthly & longer plans** (subscriber ID), plus the **Redeem a WiFi voucher** box.
  - **Need fiber installed?** form (name, phone, location, notes) sends an installation request to the operator.
- **Install requests (dashboard → Install requests):** lists fiber requests with phone, location, notes and status; staff with `customers:write` mark them **Contacted**, **Closed** or **Reopen**. Visible to owners, managers and support. Public requests are capped at 3 per phone per day and 200 per operator per day, with the normal portal rate limit.
- **New API:** `GET /v1/portal-link` and `GET /v1/portal-link/qr?base=…` (QR as SVG; requires `plans:read`), `POST /portal/:slug/service-requests` (public), `GET /v1/service-requests` (`customers:read`) and `PATCH /v1/service-requests/:id` (`customers:write`). Migration `008_service_requests.sql` adds the `service_requests` table.
- **Tip:** to make phones land on this page automatically when they join a hotspot, point the router's hotspot login page / walled garden redirect to `https://YOUR-DOMAIN/p/<slug>`. The printed QR poster is for reception/tables and for guests who want the page before connecting.

## Batch 3.0 (December 2026): UI polish and server setup

### Dashboard and portal polish
- **Dialogs are keyboard accessible:** focus stays inside an open dialog, Tab and Shift+Tab wrap, Escape closes it, focus returns to the button that opened it, and the page behind does not scroll. Form fields now point screen readers at both their hint and their error; links, tabs and clickable rows have a visible focus ring; animations respect `prefers-reduced-motion`.
- **Change your own password** from the top bar (any role). The form checks the current password and asks for the new one twice.
- **Plans can be edited fully:** length, data limit, devices at the same time, free-plan limit, name, price and speed. Changing the length affects new purchases only; existing customers keep the time they paid for.
- **Customers:** search box mentions subscriber IDs; rows can be opened with Enter or Space as well as a click.
- **Team:** changing a role now needs **Save role**, so a stray click cannot change permissions. Deactivate and reactivate stay one confirmation away.
- **Overview:** warns when payments are waiting for checking, with a link to the Payments page.
- **Activity log:** plain-English action names (for example “Payment approved”, “Voucher cancelled”) with the technical name underneath, and staff names instead of IDs.
- **Portal:** a network error now shows **Try again** (only a genuinely missing operator says “page was not found”); a pending guest payment survives a page refresh in the same tab; checkout errors use clearer wording.

### Server setup (firewall, WireGuard, backups — no FreeRADIUS required)
- **`deploy/setup-wireguard.sh`** creates a private `10.77.0.1/24` tunnel for routers. `sudo deploy/setup-wireguard.sh install` sets it up; `sudo deploy/setup-wireguard.sh add-peer bakuli-hub 10.77.0.2` creates the keys, saves the router config in `/etc/wireguard/peers/`, and prints ready-to-paste MikroTik commands plus a standard WireGuard config. `sudo deploy/install-platform.sh wireguard status` shows peers.
- **Firewall:** the installer enables UFW (default deny inbound) allowing SSH, ports 80/443 (or 3000 when no `DOMAIN` is set), WireGuard UDP 51820, and RADIUS UDP 1812/1813 **only on the `wg0` interface**. RADIUS is therefore unreachable from the internet; routers reach it through the tunnel. If your SSH is on a custom port, allow it before running install.
- **Backups:** the installer creates `/usr/local/sbin/billing-backup` and a daily `billing-backup.timer`; dumps go to `/var/backups/billing-platform` (root-only, verified with `pg_restore --list`, 14 days kept). Run one now with `sudo deploy/install-platform.sh backup`; `status` shows the timer and latest dump. Restore with `runuser -u postgres -- pg_restore --clean --if-exists -d billing <file>`. Backups contain the database only; keep an offline copy of `SECRETS_KEY` and test a restore on a spare database.

## Batch 2 (December 2026): payments, vouchers, operations

- **Payments held for review can be resolved in the dashboard.** Owners and managers (new `payments:resolve` permission) see the amount and order the provider reported, then **Approve** (grant the plan or guest voucher and send its SMS) or **Reject** (mark failed). Both actions are written to the activity log. Support, agents, viewers and API keys cannot resolve payments.
- **A paid plan is honoured even if the plan changed while payment was pending.** Deactivating a plan, making it free, or changing its terms no longer blocks settlement; the payment row keeps the amount and currency that were charged.
- **Vouchers:** the list now shows guest-payment vouchers (with a **Guest payment** source label) as well as batch vouchers; unused batch vouchers can be cancelled from the dashboard (agents only their own batches); payment-issued vouchers cannot be cancelled there. Batch creation inserts in one database round trip.
- **Cleanup:** the maintenance job (every minute locally, every 5 minutes on Netlify) deletes verification codes older than 24 hours and activity-log entries older than 365 days.
- **Platform controls:** `GET /v1/platform/tenants` lists operators; `POST /v1/platform/tenants/:id/suspend` blocks their staff/portal logins and removes their customers' FreeRADIUS credentials; `/resume` restores credentials for active subscriptions. Requires `x-platform-token`.
- **Team controls:** any team member can change their own password (`POST /v1/auth/password`); the owner can change a member's role, deactivate and reactivate them from the Team page.
- **MTN token reuse:** one OAuth token is cached per configured provider instead of requesting a token for every status check and payment prompt.
- **Portal:** if payment options fail to load, the plans page now offers **Try again** instead of leaving purchase buttons disabled.
- **Still not built:** Airtel Money needs the official API documentation and sandbox credentials; the FreeRADIUS-only items (Session-Timeout/CoA active-session cutoff, FreeRADIUS username sanitising before SQL, and live installer/WireGuard/backup checks) need a real FreeRADIUS/MikroTik setup to test.

## Hardening (December 2026, batch 1)

- **Visitors behind Caddy:** the API now trusts `X-Forwarded-For` only when the connection comes from loopback (the installed Caddy), so login, OTP and portal rate limits stay per visitor instead of one shared bucket. `TRUST_PROXY` overrides this for other proxy setups. With `DOMAIN` set, the installer binds the API to `127.0.0.1` so port 3000 is not reachable around HTTPS.
- **Health check and OTP limits:** `/healthz` is rate limited, and one phone number can request at most 10 verification codes per day (in addition to 3 per 15 minutes and the operator's daily cap).
- **Reports:** revenue totals use `bigint` (no overflow above 2.1 billion UGX), daily revenue uses the `Africa/Kampala` timezone explicitly, and both report endpoints return the operator's plan currency instead of a hard-coded `UGX`.
- **Customer creation:** two simultaneous first-time requests for the same phone now share one customer instead of failing.
- **Payment status polling:** overlapping polls for the same pending payment share one provider check, so a burst of polls cannot multiply mobile money status calls.
- **Installer:** checks for Node.js 20.11 or newer, writes the Caddy site to `/etc/caddy/billing.caddy` with an `import` instead of overwriting `Caddyfile`, and API key `last_used_at` is written at most once a minute. Local `fiberlink.bundle`/`project_snapshot.txt` files are ignored by git.
