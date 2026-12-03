# Minehut Bots on Render (free) + UptimeRobot

Keeps the six Boss City bots — **Nabil** (guide), **Rasel** (head officer),
**Imran** + **Sabbir** (assistant officers), **Rahim** + **Karim** (citizens) —
inside `bosscitybd.minehut.gg` 24/7 so the free Minehut server never
hibernates. The bots are Mineflayer 1.21.11 clients; a local ViaProxy
(127.0.0.1:25568) translates their protocol up to the server's 26.3.

## What's in this bundle

| File | Purpose |
|---|---|
| `bots.js` | The bot runner: roster, roles, !help / !rules (Prime Minister greeting), guard duty, patrols, go-home at night, auto-reconnect, 450 ms rate-limited chat queue, AuthMe register/login. |
| `start.sh` | Entrypoint: health server → downloads JRE + ViaProxy if absent → starts ViaProxy → waits for its port → runs the bots. |
| `health.js` | Tiny HTTP server on `$PORT` answering `200 ok` — UptimeRobot pings this. |
| `viaproxy.yml` | ViaProxy config: bind 127.0.0.1:25568, target `bosscitybd.minehut.gg:25565`, target-version 26.3. |
| `package.json` | `npm start` = `bash start.sh`; mineflayer 4.39.0 + mineflayer-pathfinder 2.4.5 (pinned). |
| `render.yaml` | Render Blueprint: free web service, `npm install` build, `bash start.sh` start. |

## Deploy steps (exact)

### 0. One manual step — the owner creates the accounts
- **Render:** https://render.com → Sign Up (GitHub or email). Free, no card
  needed for free web services.
- **UptimeRobot:** https://uptimerobot.com → free account (step 5).

Nobody else can create these accounts for the owner; everything after this
is configuration.

### 1. Put this folder in a Git repo
Render deploys web services from Git (GitHub / GitLab / Bitbucket) — there is
no direct zip upload for web services. Commit the contents of this
`render-bundle/` folder as the repo root (keep `render.yaml` at the root).

### 2. Create the service on Render
- Dashboard → **New +** → **Blueprint** → connect the repo. Render reads
  `render.yaml` and creates the `minehut-bots` free web service.
  (Equivalent manual route: **New + → Web Service** → connect the repo →
  Runtime: Node, Build Command: `npm install`, Start Command: `bash start.sh`,
  Plan: Free.)

### 3. Set the environment variable
In the service's **Environment** tab add:

| Key | Value |
|---|---|
| `BOT_PASSWORD` | A bot-only password the six bots use for AuthMe `/register` and `/login` on the Minehut server. Invent it at deploy time, keep it only in Render's env settings — never commit it to the repo. |

(`render.yaml` already declares `BOT_PASSWORD` with `sync: false`, so Render
will prompt for it during Blueprint creation.)

### 4. Deploy and watch the first boot
- **Manual Deploy → Deploy latest commit** (Blueprint deploys automatically).
- First boot is slow (about 2–5 minutes): `start.sh` downloads a Temurin
  JRE (~50 MB) and ViaProxy (~49 MB) into `./vendor`, starts ViaProxy, waits
  for port 25568, then starts the bots.
- Healthy log sequence: `health server listening` → `ViaProxy is listening`
  → `Nabil SPAWN OK` (then Rasel, Imran, Sabbir, Rahim, Karim staggered).
- The service URL will be `https://minehut-bots.onrender.com` (or the name
  chosen at creation). Opening it returns `ok`.

### 5. Keep it awake with UptimeRobot
Render free services spin down after ~15 minutes without HTTP traffic.
- UptimeRobot → **Add New Monitor** → Type: **HTTP(s)**
- URL: `https://<service>.onrender.com/` (use the real service URL from step 4)
- Monitoring interval: **5 minutes** (the free plan's minimum)
- Save. The pings keep the service awake; while the bots are in-game, the
  Minehut server also stays awake because players are online.

## Free-tier limits — the honest picture

- **512 MB RAM total.** ViaProxy is capped at `-Xmx192M` and six lightweight
  Mineflayer bots share the rest. It fits, but it is tight: if Render logs
  show OOM kills, the first lever is fewer bots or a paid instance.
- **Spin-down:** without the UptimeRobot pings the service sleeps after
  ~15 idle minutes and the bots disconnect (Minehut then hibernates too).
  Cold start after sleep takes ~1 minute plus the ViaProxy wait.
- **750 free instance hours/month.** One always-on service uses ~720–744
  hours/month, so a single free service just fits; a second always-on free
  service would not.
- **Ephemeral disk:** `vendor/` (JRE + ViaProxy jar) is re-downloaded on every
  deploy/restart. Nothing important is stored on disk; bot state lives in the
  game server.
- **No Java on Render's Node runtime** — that is why `start.sh` downloads a
  JRE. `VIAPROXY_VERSION` env var can override the pinned ViaProxy 3.4.14.
- Minehut's own free limits still apply (10 player slots — the 6 bots leave
  4 for humans; the server hibernates whenever it is empty).

## Troubleshooting

- **ViaProxy log says the target version is unknown:** edit `viaproxy.yml`,
  replace `target-version: 26.3` with `target-version: Auto Detect (1.7+ servers)`,
  commit, redeploy.
- **Bots loop on AuthMe prompts:** `BOT_PASSWORD` is missing or the bots were
  already registered with a different password — the password must match the
  one first used to register each bot name.
- **Service keeps restarting:** check Render logs for OOM (512 MB cap) first,
  then the ViaProxy log at `vendor/viaproxy/viaproxy.log` inside the service
  shell/log output.
