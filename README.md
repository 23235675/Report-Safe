# Report Safe (報平安)

**3-Layer Disaster-Status Intelligence & 999 Emergency Triage Platform for Hong Kong.**

Report Safe combines an offline-first citizen app, a **Telecom-Integrated (TSP) Passive-Active Inference & Danger-Zone Heatmap Engine**, and an offline mesh / field-rescuer override layer—ensuring families and 999 rescue authorities get real-time situational awareness even when most citizens do not have the app installed or cellular networks fail.

**Core Invariants:**
1. **A citizen's report is never lost** — written locally first and delivered the moment connectivity returns.
2. **Official disaster data cannot be forged or double-counted** — strict role separation and priority-based fusion into a single 999 control center view.

---

## Tech Stack

| Component | Technology |
|---|---|
| Backend | Node.js 20 + Express 4 + Socket.IO 4 |
| Database | MongoDB 7 (Azure Cosmos DB for MongoDB RU API v7.0 in production) |
| Cache / Real-time | Redis 7 (optional — multi-instance Socket.IO, rate limiting, leader locks) |
| Web Frontend (999 / Family) | Vue 3 + Vite 8 + Leaflet (`leaflet.heat` for 999 danger heatmaps) |
| Mobile | React Native + **Expo SDK 58 (Expo Go 58)** + TypeScript (strict) |
| Mobile DB & Alerts | `expo-sqlite` (outbox queue) + `expo-notifications` (local disaster alerts) |
| Remote Push | Azure Notification Hubs → FCM (Android) + APNs (iOS) |
| Validation & Testing | Zod + Vitest |

---

## System Architecture (3-Layer Resilience Model)

```text
Layer 1: Mobile App (SQLite Outbox) ───────────┐
         Web Console (Family Proxy) ───────────┤
                                               ├─► Backend API (:3001)
Layer 2: TSP Telemetry & 1-Tap SMS (/r/:token) ┼─► ├─ MongoDB / Azure Cosmos DB
         (Inference Engine + Danger Heatmap)   │   ├─ Redis 7 (optional)
                                               │   └─ Socket.IO + Azure Push
Layer 3: Offline Mesh Relay (BLE/P2P) ─────────┤
         Field Rescuer Override (999) ─────────┘
```

### The 3 Data-Collection Layers
1. **Layer 1 — App Self-Report & Family Linking (Live):** Citizens in an active disaster zone hit a full-screen Disaster-Mode Gate to self-report; linked family members receive `loved_one_alert` notifications to check in or file a proxy report.
2. **Layer 2 — TSP Integration & Core Algorithm Engine (Sprint 1–2):**
   - **Zero-Install 1-Tap SMS (`/r/:token`):** TSPs push a lightweight (<50 KB), no-login 3-button link to all phones on in-zone cell towers, upgrading location via browser GPS/AML on tap.
   - **Passive-Active Status Inference Engine:** Uses pseudonymized TSP telemetry (calls, data sessions, tower handoffs, 999 calls, sudden signal drops) to distinguish `LIKELY_SAFE` active users from `HIGH_RISK_MISSING` silent users—while checking `tower_status` to prevent cell-tower outages from generating false missing-person floods.
   - **Dynamic Danger-Zone Heatmap:** Aggregates 250m spatial grid tiles into ranked red-zone clusters for 999 dispatchers.
3. **Layer 3 — Offline Mesh Relay & Field Rescuer Override (Sprint 3):**
   - **Offline Group Relay:** When a region loses internet, phones exchange compact signed status packets over BLE/P2P (`IMeshTransport`); the first phone to regain connectivity uploads the batch via `POST /api/reports/batch-relay`.
   - **Field Rescuer Clearance:** Government rescuers reaching a heatmap red zone that is actually safe can clear the tile (`POST /api/zones/:tileId/clear`), immediately downgrading false blackout alerts.

**Single Source of Truth Priority:**
`Field Rescuer Clearance / Citizen Self-Report (App, 1-Tap SMS, Mesh)` > `Family Proxy Report` > `TSP Passive Inference`

---

## Installation & Running

**Prerequisites:** Docker, Node 20, npm 10, **Expo Go 58** (on iOS/Android device for mobile testing)

```bash
# Setup
git clone <your-repo-url>
cd Report-Safe-main
npm install
cp server/.env.example server/.env

# Start database (local MongoDB 7 via Docker; mirrors Cosmos v7.0)
npm run db:up
npm run db:reset -- --yes        # Schema/indexes + seed data (HK users + demo disasters)

# Run Backend + Web
npm run dev                      # Backend (:3001) + Web (:5173)

# Mobile (separate terminal)
cd mobile
npx expo start                   # Scan QR with Expo Go 58
```

Then open **http://localhost:5173** for the web console.

**Ports:**
- `:3001` — Backend API + Socket.IO (also serves `web/dist` in production)
- `:5173` — Web dev server
- `:8081` — Mobile Metro bundler
- `:27017` — MongoDB (host)
- `:6379` — Redis (optional, multi-instance scaling only)

---

## Device Roles & Personas

### 1. Mobile (Citizen Emergency Path)
- **Self-reporting:** `safe` / `injured` / `need_help` with timeout-capped GPS resolution.
- **Disaster-Mode Gate:** Full-screen lock when inside an active disaster radius until the user declares safety; one report clears all overlapping disaster zones and persists across restarts.
- **Notifications:** Local OS alerts (running app) + Azure Notification Hubs remote push (closed apps; requires a dev/production build, not Expo Go).
- **Offline-first:** Writes to SQLite (`outbox.db`) before any network call; only mobile reports count toward official affected statistics.

### 2. Web (Family Data-Collection & 999 Control Center)
- **Family Proxy-Only:** Families can search loved ones (coarse location + masked phone) and file proxy reports for elderly/incapacitated relatives. Cannot self-report, cannot mark `safe`, no browser GPS (except the dedicated `/r/:token` 1-tap SMS page), excluded from official stats.
- **999 / Government Dashboard:** Token-protected (`GOV_TOKEN`, fallback `GOV-SECRET-TOKEN-2024` in dev — override in production). Provides P1–P4 rescue triage, full GPS + medical notes, disaster triggering/deactivation, CFR 999 dispatch, and (Sprint 2) the **Dynamic Danger-Zone Heatmap** + cluster triage.

### 3. Super Admin (`/admin`)
- Separate `super_admin` role (`scrypt` password login via `POST /api/admin/login`), provisioned at boot from `SUPER_ADMIN_PHONE` / `SUPER_ADMIN_PASSWORD` env vars (local default: `+85212345678` / `12345678`).
- Full CRUD across all collections with unmasked HKID visibility and mandatory audit logging.

---

## Authentication

- **Citizen Tokens:** `POST /api/users/register` and `POST /api/users/login` return a short-lived Bearer `access_token` (default 24h) and a rotating one-time `refresh_token` (default 30d). Only SHA-256 hashes are stored; refresh token reuse invalidates the entire session family. Web stores access tokens in memory and refresh tokens in an `HttpOnly`, `SameSite=Strict` cookie.
- **Gov Token:** Static `GOV_TOKEN` env var (timing-safe compare; warns at boot if default is left in production).
- **OTP Verification:** Production-ready logic, **OFF by default** (`OTP_ENABLED=false`). Wire an SMS provider in `server/src/lib/otpService.js` (`sendSms`) when enabling in production.
- **HKID Validation:** Lenient by default (`HKID_STRICT=false`); set `HKID_STRICT=true` to enforce full Hong Kong mod-11 check-digit validation.

---

## Key Features

- **Community First Responder (CFR 999 / CPR Dispatch):** Explicit PDPO opt-in (`PATCH /api/users/:id/responder`) with skills + max radius, 150m incident deduplication, residential privacy gating (`is_public=false` restricted to gov responders), nearest public AEDs, and live co-responder rosters.
- **PDPO Compliance (HK Privacy Law):** Mandatory `privacy_consent: true` on registration, crash-safe two-phase erasure (`DELETE /api/users/:id`), automated resolved-report retention purge, HKID masking, and **Tokenized PII** separation for TSP telemetry.
- **Hong Kong Localization:** HKO Typhoon Signals (`T1`–`T10`), Rainstorm Warnings (`Amber`/`Red`/`Black`), Landslip Warnings, `+852` normalization, and 100 seeded HK users + 10 public AEDs.
- **Unified "Pine" UI & Live Map:** Shared design tokens across Web and Mobile; Leaflet + OpenStreetMap live map (no Google Maps billing required); Shelters & community Safe-Places moderation queue.
- **Multi-Instance Ready:** Optional Redis adapter syncs Socket.IO, distributed rate limits, OTPs, and leader-locked background jobs; degrades cleanly to single-instance mode without Redis.

---

## Core APIs

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/users/register` · `/login` · `/request-otp` | — | Account creation, login, optional OTP |
| POST | `/api/users/token/refresh` | Cookie/Body | Rotate refresh token for new token pair |
| DELETE | `/api/users/:id` | Token | PDPO DPP6 two-phase erasure cascade |
| GET/POST/PUT/DELETE | `/api/users/:id/links` | Token | Mutual-consent family account links |
| PATCH | `/api/users/:id/responder` | Token | Opt in/out as Community First Responder |
| POST | `/api/reports` | Token | Submit/relay report (UUID idempotent upsert) |
| GET | `/api/reports/stats` · `/search` | — | Mobile-only stats / coarse name search |
| GET | `/api/reports/rescue` | Gov | Full P1–P4 triage view with PII/GPS |
| GET / POST | `/api/disasters` · `/trigger` · `/:id/deactivate` | — / Gov | Active disasters & dual-channel alerts |
| POST / DELETE | `/api/devices/register` · `/:token` | Optional | Native FCM/APNs push handle registration |
| POST / GET | `/api/incidents` · `/active` · `/nearby` · `/:id` | Gov / Token | CFR 999 dispatch, AEDs & co-responder roster |
| GET/POST/PUT/DELETE | `/api/shelters` · `/safe-places` · `/missing-persons` | Varies | Shelters, moderation queue & missing cases |
| POST / CRUD | `/api/admin/login` · `/api/admin/*` | Super Admin | Full collection CRUD & audit trail |
| POST | `/api/tsp/telemetry` *(Layer 2 — Planned)* | TSP Key | Ingest pseudonymized TSP passive signals |
| POST | `/api/quick-reply/:token` *(Layer 2 — Planned)* | Short Token | Zero-install 1-tap SMS status reply + GPS |
| GET | `/api/zones/heatmap` *(Layer 2 — Planned)* | Gov | Ranked 250m spatial danger-zone clusters |
| POST | `/api/reports/batch-relay` *(Layer 3 — Planned)* | Token | Offline mesh gateway batch upload |
| POST | `/api/zones/:tileId/clear` *(Layer 3 — Planned)* | Gov | Field rescuer zone safety clearance |

---

## Testing & Quality Gates

```bash
npm test                                          # Vitest server suites (isolated reportsafe_test DB)
npm run lint                                      # ESLint 9 across workspaces
npm run build:web                                 # Verify Vue 3 production bundle
cd mobile && npx tsc --noEmit                     # Strict TypeScript check
cd mobile && npx vitest run --config vitest.config.mjs  # Mobile pure-logic unit tests
```

> Local MongoDB must be running (`npm run db:up`). Never point tests at a production/cloud database.

---

## Azure Cost Guardrails ($0 Free Tier)

The Azure deployment is engineered to stay inside the **Cosmos DB Lifetime Free Tier (1,000 RU/s + 25 GB)** at **$0**:

1. **Free Tier MUST be enabled at account creation** (`--enable-free-tier true`; one per subscription). Verify via `az cosmosdb show -g <rg> -n <account> --query enableFreeTier` → `true`.
2. **One database with shared throughput = 1,000 RU/s manual.** Never assign dedicated throughput to individual collections (`setup.js` intentionally omits throughput options).
3. **Hard-cap `totalThroughputLimit = 1000`** on the Cosmos account so neither code nor portal actions can accidentally over-provision. **Never remove this cap.**
4. Keep **Azure Notification Hubs** on the **Free** tier (1M pushes/mo) and **Azure App Service** on **F1 Free** (or low-cost tier) with a $1 Cost Management Budget alert.

---

## Documentation & Next Steps

- **AI & Developer Context / Guardrails:** [readbeforecode.md](readbeforecode.md) *(read before modifying code)*
- **3-Layer Upgrade Plan:** [docs/UPGRADE_HANDOFF_PLAN.md](docs/UPGRADE_HANDOFF_PLAN.md)
- **Deployment Guides:** [DEPLOYMENT.md](DEPLOYMENT.md) · [DEPLOYMENT_AZURE.md](DEPLOYMENT_AZURE.md)
- **QA & UAT Plans:** [QA_TEST_PLAN.md](QA_TEST_PLAN.md) · [UAT_TEST_PLAN.md](UAT_TEST_PLAN.md)

---

**Built for Hong Kong disaster resilience. Always online. Never lose a report.**
