# Test pilot runbook

This is the practical map for running a pilot of the billing platform: what hardware and accounts
you need, how the network is laid out, how to install and connect a router, and the checklist that
proves each feature works. Read the [README](README.md) first for what the platform does.

## 1. What the pilot needs to prove

- Dashboard + portal on real phones (plans, customers, portal flows over HTTPS).
- Hotspot login through FreeRADIUS (phone joins the SSID, logs in with phone + WiFi password).
- Paid plans, vouchers, guest checkout (sandbox MTN -> voucher SMS -> login with the voucher).
- Accounting-based features (Traffic page, Usage card, FUP throttle after a data cap).
- Session cut-off and grace (session ends at expiry, slow WiFi after expiry).
- Optional: instant cut-off with CoA ("Disconnect WiFi now", cancel).

## 2. Hardware and accounts

### The one thing a home router cannot do

The platform gates internet access through **RADIUS**: the router must be a RADIUS client with a
hotspot (captive portal), accounting and — for instant cut-off — CoA. Stock home/ISP routers do
not have this, so the pilot needs a **NAS** that does RADIUS hotspot:

- **MikroTik with RouterOS 7 (recommended)** — cheapest path that matches everything already
  built: hAP lite classic (2.4 GHz) or hAP ac lite (2.4 + 5 GHz). One box is router + WiFi + AP +
  RADIUS client + hotspot. A cheap hEX would need a separate access point.
- **Spare home router flashed with OpenWrt + CoovaChilli or openNDS** — **deferred to version 2.**
  The pilot and version 1 target MikroTik RouterOS only. (When version 2 adds this, it needs
  standard WISPr bandwidth attributes alongside the MikroTik ones for speed limits and FUP;
  auth, accounting, expiry, `Session-Timeout` and standard CoA Disconnect are already standard
  RADIUS. It does not support `Mikrotik-Rate-Limit` or `Mikrotik-Total-Limit`.)
- **No-hardware dry run** — an Ubuntu VM + `radclient` simulates a NAS for auth/accounting
  (section 8), without WiFi enforcement.

Your home router stays as the internet uplink. The second home router only helps if it can be
flashed; otherwise treat it as an extra access point behind the pilot MikroTik.

### Pilot kit

- **Ubuntu 24.04 server** — runs PostgreSQL, API, FreeRADIUS, Caddy (HTTPS) and WireGuard.
  Option A: small VPS (1-2 vCPU, 2 GB RAM, 20 GB SSD, public IPv4). Option B: an x86 PC / mini-PC
  / VM on the same LAN as the router (static LAN IP, Ethernet). Avoid Windows/WSL for the pilot.
- **MikroTik RouterOS 7 device with WiFi** — hAP lite classic or hAP ac lite (includes PSU, PoE-in).
- **Ethernet cable(s)** — router WAN -> home router LAN.
- **2-3 phones + a laptop** — customer and operator testing.
- **Domain name (optional, recommended)** — HTTPS portal links, QR poster, reminder links, MTN
  callbacks. DNS A record -> server IP. Without it, a LAN lab runs on `http://SERVER-IP:3000`.
- **MTN MoMo developer account** — sandbox collection credentials (subscription key, API user,
  API key) for the pilot; production onboarding later.
- **Africa's Talking account (optional)** — real SMS. Without it (`SMS_PROVIDER=console`) SMS
  bodies print in `journalctl -u billing-platform`; test data only.
- **4G/LTE router** — only if the pilot site has no wired internet (uplink for the MikroTik WAN).

Not needed for the pilot: a switch, a UPS (nice for a field site), a second server, Netlify/Supabase.

### Accounts and values to have ready

- Server public IPv4 (or LAN IP for a local lab) and SSH access.
- A domain A record pointing to the server (if using HTTPS).
- MTN sandbox: subscription key, API user, API key. In the dashboard use
  `baseUrl=https://sandbox.momodeveloper.mtn.com`, `targetEnv=sandbox`, `currency=EUR`.
- Africa's Talking: username, API key, optional sender ID. For a sandbox account add
  `AT_SANDBOX=true` to `/etc/billing-platform.env` after install (the installer does not write it).

## 3. Two pilot topologies

### A. Remote site (normal pilot): VPS + MikroTik at the site + WireGuard

```
 Phones --WiFi--> MikroTik hAP (hotspot, 10.77.0.2 on wgtunnel)
                        | WAN -> site internet / home router
                        | WireGuard UDP 51820 (outbound from MikroTik)
                        v
                  VPS (Ubuntu 24.04, public IP, domain)
                  Caddy :443 -> API :3000 (dashboard + portal)
                  PostgreSQL | FreeRADIUS (UDP 1812/1813, wg0 only) | WireGuard 10.77.0.1
                        `- outbound HTTPS -> MTN MoMo, Africa's Talking
```

RADIUS never faces the internet: routers reach it inside the WireGuard tunnel. The dashboard's
router command uses `address=10.77.0.1 src-address=10.77.0.2`.

### B. Local lab (no VPS): server PC + MikroTik on the same LAN, tunnel over the LAN

```
 Home router (uplink; keeps its own WiFi/internet)
     |- Ubuntu 24.04 PC (LAN IP e.g. 192.168.1.50) -- WireGuard endpoint 192.168.1.50:51820
     `- MikroTik hAP: WAN -> home router LAN, hotspot SSID -> phones
```

The MikroTik's internet WAN works as usual; only `10.77.0.0/24` goes through the tunnel. Because
the server has no public IP, pass its LAN IP as the tunnel endpoint (`WG_ENDPOINT=192.168.1.50`,
section 6). Without a domain the dashboard/portal are on `http://192.168.1.50:3000` and the
installer opens port 3000.

## 4. Network ports

| Port | Where | Purpose | Open to |
|---|---|---|---|
| 22/tcp | Server | SSH + installer | You |
| 80, 443/tcp | Server | Caddy HTTPS (when `DOMAIN` is set) | Internet |
| 3000/tcp | Server | API + pages when **no** `DOMAIN` is set | LAN in the lab |
| 51820/udp | Server | WireGuard endpoint for routers | Internet (cloud firewall too) |
| 1812, 1813/udp | Server | FreeRADIUS auth + accounting | `wg0` only (installer does this) |
| 3799/udp | Router | RADIUS CoA (server -> router) | Tunnel; router must accept it (section 6) |
| outbound 443 | Server | MTN MoMo, Africa's Talking, apt/npm | Any |

If the VPS has its own cloud firewall/security group, open 22, 80, 443 and 51820/udp there too.
Do **not** open 1812/1813 to the internet.

## 5. Install the server (Ubuntu 24.04)

Copy/unzip the `billing-platform` folder onto the server (it must contain `deploy/install-platform.sh`).

```bash
# 1. FreeRADIUS writes expiry times in UTC, so run the server in UTC.
sudo timedatectl set-timezone UTC

# 2. From inside the project folder:
sudo DOMAIN=billing.example.com deploy/install-platform.sh install
#    With real SMS:
# sudo DOMAIN=billing.example.com SMS_PROVIDER=africastalking \
#      AT_USERNAME=... AT_API_KEY=... AT_SENDER_ID=... deploy/install-platform.sh install
#    Local lab without a domain: omit DOMAIN (API on http://SERVER-IP:3000; firewall opens 3000)
```

The installer sets up PostgreSQL, Node 22, the API systemd service, FreeRADIUS (including the
branded counters `billing-counters` and `billing-session-counter`), optional HTTPS via Caddy,
WireGuard and the firewall, daily backups, then prints the first-operator command.

What the installer creates:

| Path | What |
|---|---|
| `/opt/billing-platform` | Application code (service runs from here) |
| `/etc/billing-platform.env` | Service environment (DATABASE_URL, JWT_SECRET, SMS settings, ...) — edit with `sudo`, then restart the service |
| `/root/.billing-platform.secrets` | DB_PASS, JWT_SECRET, PLATFORM_ADMIN_TOKEN, SECRETS_KEY — **copy SECRETS_KEY offline** |
| `/var/backups/billing-platform` | Daily database dumps, 14 days kept |

Create the first operator (use the printed command, or this with the token from
`/root/.billing-platform.secrets`; adjust the URL):

```bash
curl -X POST https://billing.example.com/v1/platform/tenants \
  -H "x-platform-token: $PLATFORM_ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"slug":"bakuli","name":"Bakuli WiFi","ownerEmail":"you@example.com","ownerName":"Your Name","ownerPassword":"a-long-password"}'
```

Verify the stack and operate it (run from the project folder with `sudo`):

```bash
sudo deploy/install-platform.sh status     # services, /healthz, RADIUS ports, latest backup
sudo deploy/install-platform.sh backup     # take a database dump now
sudo deploy/install-platform.sh update     # after uploading new code: rebuild + restart
sudo journalctl -u billing-platform -n 50  # API log (console SMS prints here)
sudo journalctl -u freeradius -n 50        # FreeRADIUS log
```

Open the dashboard at `https://billing.example.com/admin` (or `http://SERVER-IP:3000/admin`).

To turn on optional features, edit `/etc/billing-platform.env` and
`sudo systemctl restart billing-platform`:

```
RADIUS_COA_ENABLED=true       # instant disconnect / speed change (section 6)
AT_SANDBOX=true               # if using Africa's Talking sandbox
```

## 6. Connect a router (WireGuard + MikroTik + dashboard)

### 6.1 Add the router to the WireGuard tunnel

From the project folder on the server:

```bash
# VPS / remote pilot (server has a public IP; endpoint is detected automatically):
sudo deploy/setup-wireguard.sh add-peer bakuli-hub 10.77.0.2

# Local lab behind a home router (use the server's LAN IP as the tunnel endpoint):
sudo WG_ENDPOINT=192.168.1.50 deploy/setup-wireguard.sh add-peer bakuli-hub 10.77.0.2
```

The script prints three MikroTik commands (create `wgtunnel`, add the tunnel address, add the
server as a peer). Paste them into a WinBox **New Terminal** on the MikroTik. It also saves a
standard WireGuard config in `/etc/wireguard/peers/bakuli-hub.conf`.

Check the tunnel before touching RADIUS:

- On the MikroTik: `/ping 10.77.0.1` must answer.
- On the server: `sudo deploy/setup-wireguard.sh status` shows the peer and a recent handshake.

If the handshake does not appear, the `Endpoint` is wrong (for example a public IP behind NAT
that does not forward UDP 51820). Re-create the peer with the right `WG_ENDPOINT`.

### 6.2 Prepare the MikroTik hotspot (RouterOS 7)

On a new hAP lite / hAP ac lite:

1. **WinBox -> Quick Set**: set WAN (`ether1`) to your uplink (home router LAN or 4G router),
   set a device password, country and the WiFi SSID/password for the hotspot radio; apply.
2. **WinBox -> Hotspot wizard** (or `/ip hotspot setup`): interface = the WiFi interface
   (`wlan1`), local address e.g. `192.168.88.1/24`, pool e.g. `192.168.88.10-192.168.88.254`,
   certificate = none, DNS = your uplink DNS (or `1.1.1.1`). Finish.
   The router's default login page (username + password) appears when a phone joins the SSID —
   enough for the pilot.
3. Optional: let phones open the customer portal *before* logging in (QR poster / portal link).
   Add the portal host to the hotspot walled garden:
   ```
   /ip hotspot walled-garden add dst-host=billing.example.com comment="billing portal"
   ```
   For a LAN lab with no domain use the server's LAN IP instead
   (`dst-host=192.168.1.50`).

### 6.3 Register the router in the dashboard and paste its commands

Dashboard -> **Routers** -> add router: name e.g. `bakuli-hub`, tunnel address `10.77.0.2`,
optional site. The page shows a generated secret **once** and three commands to paste into the
MikroTik terminal:

```
/radius add service=hotspot address=10.77.0.1 src-address=10.77.0.2 secret="..." timeout=3s comment="billing"
/ip hotspot profile set [find] use-radius=yes radius-accounting=yes radius-interim-update=5m radius-default-domain=<slug>.wifi
/radius incoming set accept=yes port=3799
```

- The platform writes the router into FreeRADIUS's `nas` list and restarts FreeRADIUS within
  seconds (a systemd path watches `/var/lib/billing-platform/radius-reload`).
- `radius-default-domain=<slug>.wifi` lets customers type just their phone number
  (e.g. `0772123456`) or voucher code; the router appends `@<slug>.wifi` before asking RADIUS.
- The third command lets the router accept CoA (instant disconnect / live speed change). To
  use CoA, also switch it on for the server:
  ```
  echo 'RADIUS_COA_ENABLED=true' | sudo tee -a /etc/billing-platform.env
  sudo systemctl restart billing-platform
  ```

Check: after a customer logs in, **Traffic** shows the router within about 5 minutes
(`radius-interim-update=5m`), and the Routers page shows when it last reported.

### 6.4 Dashboard configuration for the pilot

- **Settings -> MTN MoMo** (owner only, stored encrypted): sandbox values
  `baseUrl=https://sandbox.momodeveloper.mtn.com`, `targetEnv=sandbox`, `currency=EUR`,
  plus your subscription key, API user and API key; leave callbacks off for the lab.
- **Plans** — a useful pilot set:
  - `Trial 3 min` — free, 3 minutes, 2 uses per customer (tests `Session-Timeout`)
  - `Daily 2M` — 1000 UGX, 1 day, speed `2 Mbps`
  - `5GB FUP` — data limit 5000 MB, **After data runs out: Slow to 1 Mbps**, grace **5** minutes
    (tests FUP throttle and grace together)
  - `Monthly` — 30 days (checkout asks for a subscriber ID)
- **Customers** — add a test customer; the dialog shows the WiFi login (phone + 6-digit
  password). Assign a subscriber ID when testing the monthly checkout.
- **Hotspot QR** — set the public address phones can reach (domain or LAN IP) and print the
  portal QR.
- Optional: **Settings -> Renewal reminders**, and an **Agent price** on a plan for wallet tests.

## 7. Pilot acceptance checklist

Work through this in order on the real hardware. Each step lists what it proves and where to look.

1. **Stack is healthy.** `sudo deploy/install-platform.sh status` — postgresql, freeradius,
   billing-platform, caddy (if a domain) and wg-quick@wg0 active; `/healthz` answers;
   `sudo deploy/install-platform.sh backup` writes a dump. Sign in at `/admin`.
2. **Dashboard basics.** Create the plans and a customer from section 6.4. Open the customer:
   the WiFi password is shown (six digits). The Hotspot QR page renders a QR.
3. **Router is online.** Routers page shows the router with a recent "last seen"; **Traffic**
   lists it after the first accounting record (up to 5 minutes).
4. **Hotspot login works.** Phone joins the hotspot SSID, the MikroTik login page appears.
   Enter the phone number (`0772123456`) and the customer's WiFi password.
   The phone gets internet. Dashboard -> customer -> **Usage** shows the open session; Traffic
   shows a session row. This proves `radcheck` + FreeRADIUS auth + `Cleartext-Password`.
5. **Session cut-off.** Give the customer `Trial 3 min` (or a 1-minute plan), log in, keep
   browsing. At expiry the session is cut / re-login is rejected (sent `Session-Timeout` and
   `Expiration`). Check with the SQL below that `radcheck` is empty for that user after the
   next maintenance minute.
6. **Grace window.** Give the customer the FUP plan with **grace 5 minutes** (set on the plan
   before buying). Let it expire; within one minute the subscription becomes `grace` and
   `radreply` shows `Mikrotik-Rate-Limit = 256k/256k` with no session/data cap. Re-login: slow
   WiFi works. The portal shows "Your plan ended … Slow WiFi stays on until …". Buy/renew a
   plan: grace ends and full speed is back. If you wait out the grace without renewing, access
   is removed.
7. **FUP throttle.** For a quick test make a small-cap plan (e.g. data limit `50` MB, **After
   data runs out: Slow to 1 Mbps**, speed 5 Mbps). Log in and download more than 50 MB. Within
   a minute the maintenance job lowers the speed (`radreply` -> `1M/1M`), the activity log has
   `subscription.throttled`, and speed is lower after re-login (immediately if CoA is on).
8. **Instant control (CoA, optional).** With `RADIUS_COA_ENABLED=true` and
   `/radius incoming set accept=yes port=3799`: Customers -> open the customer ->
   **Disconnect WiFi now** -> toast "Disconnected 1 session" and the phone is kicked at once.
   Cancel the plan -> kicked again. Activity log shows `customer.disconnect`.
9. **Portal flows on the phone.** Open `https://<domain>/p/<slug>` (or the LAN IP): sign in
   with an SMS code (on console SMS read it in `sudo journalctl -u billing-platform -f`), try a
   free plan, redeem a voucher. With MTN sandbox: buy a day plan, approve the test prompt,
   read the voucher code from the SMS log, redeem it on the portal, then log in to the hotspot
   with the voucher code as both username and password.
10. **Staff payments and reports.** Customers -> **Record a payment** (Cash) for the customer:
    receipt `R-000001` appears, the plan starts, receipt SMS prints in the log. Payments page
    shows method + receipt; Reports shows revenue by plan and method; **Download CSV** works
    (owner/manager/support only).
11. **Agent wallet (optional).** Team -> add an agent. Plans -> set an **Agent price**. Agents &
    wallets -> **Top up** the wallet. Sign in as the agent: **My wallet** shows the balance;
    Vouchers -> **Create vouchers** shows the cost and debits the wallet; cancelling one
    voucher refunds it.
12. **Backup and restore drill.** Take a dump (`deploy/install-platform.sh backup`), copy it
    somewhere else, and confirm `pg_restore --list` reads it. Keep an offline copy of
    `SECRETS_KEY`.

Inspect the RADIUS tables on the server when something is unclear:

```bash
sudo -u postgres psql billing -c "select username, attribute, value from radcheck order by username, attribute;"
sudo -u postgres psql billing -c "select username, attribute, value from radreply;"
sudo -u postgres psql billing -c "select username, nasipaddress, acctstarttime, acctstoptime, acctinputoctets, acctoutputoctets from radacct order by acctstarttime desc limit 5;"
sudo -u postgres psql billing -c "select status, expires_at, grace_until, data_cap_applied_at from subscriptions order by created_at desc limit 5;"
```

## 8. Dry run without a router (optional)

You can exercise the FreeRADIUS side with no NAS using `radclient` (from `freeradius-utils`) on
the server; the default FreeRADIUS `clients.conf` allows `127.0.0.1` with secret `testing123`.

```bash
sudo apt install -y freeradius-utils

# 1. Create a plan + customer, give the customer a plan (dashboard). Then try a login:
printf 'User-Name=256772123456@bakuli.wifi,Cleartext-Password=123456\n' \
  | radclient -x 127.0.0.1 auth testing123
#    Expect Access-Accept (with Session-Timeout) while the plan is active, Access-Reject after expiry.

# 2. Send an accounting start / interim update / stop to fill radacct:
cat > /tmp/acct.txt <<'EOF'
User-Name = "256772123456@bakuli.wifi"
Acct-Status-Type = Start
NAS-IP-Address = 10.77.0.2
Acct-Session-Id = "test-1"
Acct-Session-Time = 60
Acct-Input-Octets = 1000000
Acct-Output-Octets = 4000000
EOF
radclient -x 127.0.0.1 acct testing123 < /tmp/acct.txt
```

With accounting rows present, the Traffic page, Usage card, FUP throttle and grace transitions
can be tested end to end (run maintenance by waiting a minute, or advance time by editing
`expires_at` in the database). This does **not** prove bandwidth limiting, hotspot login pages
or CoA — that needs the real router.

## 9. Troubleshooting quick map

| Symptom | Check |
|---|---|
| Hotspot login says wrong password / fails | `select username, attribute, value from radcheck;` — usernames are `2567XXXXXXXX@<slug>.wifi`; the router's `/radius` secret must equal `nas.secret` (`select nasname, secret from nas;`). For detail: `sudo systemctl stop freeradius`, run `sudo freeradius -X`, try one login, read `Access-Accept`/`Reject`, then `sudo systemctl start freeradius` |
| Expiry happens at the wrong time | Server must be UTC (`timedatectl`); expirations are written in UTC |
| Router missing from Traffic / usage says accounting not connected | Tunnel up (`/ping 10.77.0.1` from MikroTik); hotspot profile has `radius-accounting=yes` and `radius-interim-update=5m`; `select * from radacct order by acctstarttime desc limit 3;` — empty means accounting is not arriving |
| Speed limit ignored | Plan has a **Speed**; `radreply` has `Mikrotik-Rate-Limit`; reconnect to apply (or CoA for live change) |
| Grace not seen | Plan `graceMinutes` was set before purchase; wait one maintenance minute; `status` becomes `grace`, `radreply` becomes `256k/256k` |
| FUP not throttling | Plan needs both a data limit and **After data runs out** speed; `radacct` has bytes since the plan started; within a minute `data_cap_applied_at` is set and the activity log has `subscription.throttled` |
| "Disconnect WiFi now" does nothing | `/radius incoming set accept=yes port=3799` on the MikroTik; `RADIUS_COA_ENABLED=true` in `/etc/billing-platform.env` and service restarted; `nas.secret` matches the router secret; `journalctl -u billing-platform` shows timeout warnings if the router is unreachable |
| Portal unreachable before hotspot login | Add the portal host to `/ip hotspot walled-garden add dst-host=...`; the hotspot profile should not force `http://` on a `https://` host |
| MTN payment stays pending | Sandbox credentials + `targetEnv=sandbox` + `currency=EUR`; server has outbound HTTPS; inspect the payment row (`raw` column) or the Payments page |
| SMS code not received | Console provider: read it in `journalctl -u billing-platform -f`; Africa's Talking: check `AT_USERNAME`/`AT_API_KEY` in `/etc/billing-platform.env` and add `AT_SANDBOX=true` for the sandbox; the operator's daily SMS cap may have been hit |
| FreeRADIUS config error after `update` | `sudo freeradius -CX -d /etc/freeradius/3.0` shows the line; `journalctl -u freeradius -n 100` |

## 10. Scope, limits and after the pilot

What this pilot **does** prove: real hotspot login, accounting, expiry/cut-off, grace, FUP,
receipts, portal and dashboard flows, agent wallets, backups — on one site with one pilot router.

What it **does not** prove (handle these before taking real money at scale):

- **MTN production money.** The sandbox uses EUR and test numbers. Production needs MTN merchant
  onboarding, production credentials, `PUBLIC_BASE_URL`, and (optionally) a registered callback
  host. Do one small real-amount payment test first.
- **Real SMS costs and sender ID approval** through Africa's Talking.
- **Load, multiple sites, more than one operator.** The pilot is one server; watch resource use.
- **Netlify/Supabase preview** (not used in this topology) and offsite backups — copy dumps and
  `SECRETS_KEY` off the server yourself.
- **iOS/Android captive-portal quirks** (some phones require a "sign in to network" tap; the
  MikroTik login page works with the phone's own browser too).

After the pilot, the usual operating routine is: keep `SECRETS_KEY` and a database backup
offline; upload new project copies and run `sudo deploy/install-platform.sh update`; use
`status` and `journalctl -u billing-platform` to watch the service; check the dashboard
**Payments -> Needs checking** and the **Activity log** for `reminder.gave_up`,
`subscription.throttled` and payment issues.

OpenWrt + CoovaChilli/openNDS support is **deferred to version 2** (MikroTik RouterOS only for
version 1 and the pilot). Version 2 will add standard WISPr bandwidth attributes
(`WISPr-Bandwidth-Max-Down`/`-Up`) so speed limits and FUP work on non-MikroTik NAS devices;
auth, accounting, expiry, `Session-Timeout` and Disconnect already use standard RADIUS.

