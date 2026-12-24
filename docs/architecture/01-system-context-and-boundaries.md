# 01 — System Context, Bounded Contexts, and Verification Traceability

> **Baseline Status:** As-Built Architecture Reconstruction (grounded strictly in the live codebase as of 2026-12-22).
> **Scope:** Authoritative architectural baseline prior to the Web/Mobile UI and 2.5D/3D MapLibre + Deck.gl overhaul. No application code was modified to produce this document.

---

## 1. Mission & System Overview

**Report Safe (報平安)** is a resilient Hong Kong emergency status reporting, triage, and disaster coordination platform. It combines:

- **Mobile-first citizen safety confirmation** (enforced via a full-screen Disaster-Mode Gate and backed by a durable SQLite outbox + 3-layer delivery fallback).
- **Web-based family proxy reporting & public fuzzy-location lookup** (privacy-jittered 500m circles; strictly excluded from official affected-person counts and personal disaster alerts).
- **Low-bandwidth 1-Tap SMS Quick Reply** (`< 2 KB`, CSP-compliant HTML served directly by Express at `GET /r/:token`).
- **Government Emergency Operations Centre (`/gov`)** with prioritized P1–P4 triage, 250m × 250m 2.5D floor-aware danger heatmaps, zone/floor clearance, and Community First Responder (CFR) 999 dispatch.
- **Passive Telecom Service Provider (TSP) Inference Engine** fusing direct citizen reports, family proxy reports, and cell-tower telemetry with mass-outage false-positive suppression.

---

## 2. C4 Level 1 — System Context Diagram

```mermaid
flowchart TD
    Citizen["Citizen (Mobile App / 1-Tap SMS)"]
    Family["Family Member / Proxy (Web Browser)"]
    Responder["Community First Responder (Opted-in Mobile Volunteer)"]
    GovOps["Gov EOC / Rescue Dispatcher (/gov Console)"]
    SuperAdmin["Super Administrator (/admin Console)"]

    RS["Report Safe Platform (報平安)<br/>Resilient Disaster Reporting & Triage System"]

    HKO["HKO / Early-Warning Feeds<br/>(Live warnsum/qem via disaster_auto_trigger)"]
    CAD["999 / CAD Dispatch Webhook<br/>(Manual / Mock Feed)"]
    TSP["Telecom Service Provider (TSP)<br/>(Simulated via sim:tsp / /api/tsp)"]
    Push["Azure Notification Hubs<br/>(FCM / APNs Remote Push)"]

    Citizen -->|"Self-reports, GPS, Mesh relay, 1-Tap SMS"| RS
    RS -->|"Disaster-Mode alerts, Loved-One alerts"| Citizen
    Family -->|"Proxy reports (no 'safe'), Fuzzy name search"| RS
    Responder -->|"Opt-in skills/radius, En-route/On-scene updates"| RS
    RS -->|"Non-gating CFR incident alerts + nearby AEDs"| Responder
    GovOps -->|"Triage, Disaster trigger/deactivate, Zone/Floor clearance, CFR dispatch"| RS
    SuperAdmin -->|"Full CRUD, Auto-trigger toggle, Unmasked HKID audit"| RS

    HKO -.->|"Hazard signals (T1–T10, Rainstorm, Landslip)"| RS
    CAD -.->|"Point emergency dispatches"| RS
    TSP -.->|"Subscriber telemetry & tower UP/DOWN status"| RS
    RS -->|"Closed-app native push notifications"| Push
```

---

## 3. C4 Level 2 — Container Diagram

```mermaid
flowchart LR
    subgraph Clients["Client Containers"]
        Mobile["Mobile App (mobile/)<br/>React Native 0.88 + Expo 58 + TypeScript<br/>Expo SQLite (outbox.db) + Socket.IO"]
        Web["Web Console (web/)<br/>Vue 3 + Vite 8 + MapLibre/Leaflet + Socket.IO<br/>Dev Port: 5173 (proxies /api, /socket.io)"]
        SMS["1-Tap SMS Client<br/>Express-served HTML (< 2 KB) + /r-client.js"]
    end

    subgraph Backend["Backend Container (server/, Port 3001)"]
        API["Express 4 REST API + Socket.IO 4 Server<br/>15 Route Modules + 4-Tier Auth/RBAC + Zod"]
        Engines["9 Background Engines (Leader-Locked)<br/>triggerEngine, incidentEngine, missingPersonService,<br/>retentionService, tspInferenceEngine, heatmapEngine,<br/>crisisClassifier, frontlineFusionEngine, spatiotemporalPredictor"]
    end

    subgraph Data["Data & Messaging Containers"]
        Mongo["MongoDB 7 / Azure Cosmos DB for MongoDB<br/>Port 27017 (Local) / 10255 (Cosmos RU)<br/>21 Active Collections, retryWrites=false"]
        Redis["Redis 7 (Optional Multi-Instance)<br/>Port 6379 — Socket.IO Adapter, Rate Limits, Leader Locks"]
        ANH["Azure Notification Hubs<br/>FCM / APNs Fan-out (No-op if unconfigured)"]
    end

    Mobile -->|"HTTPS REST + Socket.IO (userType='mobile')"| API
    Web -->|"HTTPS REST + Socket.IO (userType='web')"| API
    SMS -->|"POST /api/quick-reply/:token"| API

    API <-->|"MongoDB Driver v7.3"| Mongo
    Engines <-->|"Reads/Writes & Upserts"| Mongo
    API <-->|"Pub/Sub + Rate-Limit Counters"| Redis
    Engines <-->|"SET NX PX Leader Locks"| Redis
    Engines -->|"Direct Send (SAS Token)"| ANH
```

---

## 4. DDD Bounded Contexts (5 Core Contexts)

The live codebase (`server/src/routes/`, `server/src/services/`, and 18 MongoDB collections) decomposes cleanly into **five Bounded Contexts**:

| # | Bounded Context | Core Responsibility | Owning Routers / Services | Owned Collections |
| :--- | :--- | :--- | :--- | :--- |
| **BC-1** | **Identity, Links & Compliance** | User registration/login, OTP, access/refresh token rotation, bidirectional family links, device push tokens, PDPO DPP6 two-phase erasure, DPP2 retention. | `routes/users.js`, `routes/devices.js`, `lib/authGuard.js`, `lib/otpService.js`, `services/retentionService.js` | `users`, `account_links`, `device_push_tokens` |
| **BC-2** | **Citizen Safety & Triage Reporting** | Self reports, Web family proxy reports, offline Mesh batch relay, 1-Tap SMS quick replies, P1–P4 triage sorting, 45m/2h missing-person auto-escalation, missing-person cases, public fuzzy search. | `routes/reports.js`, `routes/quickReply.js`, `routes/missingPersons.js`, `services/reportStore.js`, `services/missingPersonService.js` | `reports`, `status_history`, `missing_person_cases` (plus Mobile SQLite `outbox`, `mesh_relays`) |
| **BC-3** | **Hazard Alerting & Refuge Infrastructure** | Disaster lifecycle (HKO-aligned T1–T10 / Rainstorm / Landslip), radius-targeted mobile alerts + loved-one cascades, shelters & citizen-submitted safe places. | `routes/disasters.js`, `routes/shelters.js`, `routes/safePlaces.js`, `services/triggerEngine.js`, `services/realtimeService.js`, `lib/pushService.js` | `disasters`, `shelters`, `safe_places`, `system_settings` |
| **BC-4** | **Situational Intelligence (TSP & 2.5D Heatmap)** | Passive telecom telemetry ingestion, tower health tracking, mass-outage heuristic, 3-tier confidence inference, 250m × 250m danger grid aggregation, 2.5D floor summaries, and zone/floor rescue clearance. | `routes/tsp.js`, `routes/dangerZones.js`, `services/tspInferenceEngine.js`, `services/heatmapEngine.js` | `tsp_telemetry`, `tsp_towers`, `tsp_inferred_states`, `danger_grid_cache` |
| **BC-5** | **Community First Responder (CFR) & Admin/Demo Ops** | 999/CAD point dispatches, skill/radius/residential-privacy matching, co-responder coordination, AED registry, Super-Admin CRUD & audit logs, and isolated `DEMO_MODE` simulation director. | `routes/incidents.js`, `routes/aed.js`, `routes/admin/*`, `services/incidentEngine.js`, `services/hkScenarioBuilder.js` | `incidents`, `incident_responses`, `aed_locations`, `audit_logs` |

---

## 5. Architectural Split: Mobile vs. Web Responsibility Matrix

Report Safe enforces a strict device-role separation so a single person carrying both a phone and a laptop is never double-alerted or double-counted:

| Capability | Mobile App (`userType: 'mobile'`) | Web Console (`userType: 'web'`) | Enforcement Point |
| :--- | :--- | :--- | :--- |
| **Personal `disaster_alert` & Disaster-Mode Gate** | **YES** — Full-screen blocking `DisasterModeScreen` until safety confirmed. | **NEVER** — Skipped by server even if browser GPS is inside the disaster radius. | `realtimeService.js:116`, `DisasterModeContext.tsx` |
| **Self-Report `"safe"` Status** | **YES** — Requires real coordinates. | **FORBIDDEN (`422`)** — Only the affected person via Mobile (or 1-Tap SMS) can confirm safety. | `routes/reports.js:114-118` |
| **Location Trust Model** | Trusts device GPS (`lat`/`lng` required). | Never trusts browser GPS; resolves location from affected person's latest non-web report or `disaster_id` center. | `routes/reports.js:18-42, 123-132` |
| **Official Aggregate Counts (`stats_update`, `GET /api/reports/stats`)** | **INCLUDED** | **EXCLUDED by default** (`excludeWeb: true`) to prevent proxy double-counting. | `realtimeService.js:232`, `routes/reports.js:271` |
| **Offline Durability** | Durable `expo-sqlite` (`outbox` + `mesh_relays`, cap 200 delivered rows, never drops `pending`). | Best-effort browser `localStorage` outbox (`useOutbox.js`). | `mobile/src/db/outboxDb.ts`, `web/src/composables/useOutbox.js` |
| **Remote Push Registration (`POST /api/devices/register`)** | **YES** (FCM/APNs via Azure Notification Hubs). | **NO** | `mobile/src/services/notificationService.ts` |

---

## 6. Requirements & Verification Traceability Matrix (50 Vitest Suites — 310 Tests)

Verified via `npm test` against isolated `reportsafe_test` DB (Pre-Mid-Demo Architecture Freeze): **50/50 files passed, 310/310 tests passed (0 failures)**; `verify-reportsafe-invariants` static/contract/RTM invariants passed.

| Bounded Context | Feature / Requirement | Implementing Modules | Verifying Vitest Suites | Coverage / Gap Notes |
| :--- | :--- | :--- | :--- | :--- |
| **BC-1** | Auth, RBAC, Token Rotation & Reuse Detection | `lib/authGuard.js`, `routes/users.js` | `tests/auth.test.js`, `tests/tokenRefresh.test.js`, `tests/hardening.test.js` | Verified. |
| **BC-1** | OTP Verification & Phone/HKID Validation | `lib/otpService.js`, `lib/zodSchemas.js`, `web/src/hkid.js`, `mobile/src/utils/hkid.ts` | `tests/otp.test.js`, `tests/zodSchemas.test.js`, `web/src/hkid.test.js`, `mobile/src/utils/hkid.test.ts` | Verified. |
| **BC-1** | Device Push Registry & Remote Push Fan-out | `routes/devices.js`, `lib/pushService.js` | `tests/devicesAuth.test.js`, `tests/push.test.js` | Verified (Azure NH no-op path tested). |
| **BC-1** | PDPO Two-Phase Erasure & Retention | `services/reportStore.js`, `lib/geo.js`, `lib/reportStatus.js`, `services/retentionService.js` | `tests/hardening.test.js`, `tests/phase3.test.js`, `tests/pdpoErasureSplit.test.js` | **Verified (P1-2 shipped):** Active distress retains exact coords/floor; resolved reports (`safe`/`rescued`/`deceased`) strip floor and snap to 250m grid center. |
| **BC-2** | Report Upsert, P1–P4 Triage, Search & Escalation (45m/2h) | `routes/reports.js`, `lib/reportStatus.js`, `services/reportStore.js`, `services/missingPersonService.js` | `tests/reportStore.test.js`, `tests/reportStatus.test.js`, `tests/phase3.test.js` | **Verified (GAP-14 shipped):** `getRescueView` uses priority-first `DISTRESS_STATUSES` scanning under `GEO_SCAN_CAP`. |
| **BC-2** | Web Family Proxy Rules (No `'safe'`, Location Resolution) | `routes/reports.js`, `web/src/api.js` | `tests/reportsProxy.test.js`, `tests/web_api.test.js`, `web/src/iconography.test.js` | Verified. |
| **BC-2** | Offline Sync Outbox & Mesh Batch Relay | `mobile/src/services/syncService.ts`, `routes/reports.js`, `lib/reportStatus.js`, `lib/cryptoHelper.js` | `tests/syncService.test.ts`, `tests/batchRelay.test.js`, `tests/reportStatus.test.js` | **Verified (P0-1 shipped):** `batch-relay` normalizes `UNRESPONSIVE` → `awaiting_response`, `MISSING` → `missing`, `SAFE` → `safe`. |
| **BC-2** | 1-Tap SMS Quick Reply (`/r/:token`, `/api/quick-reply/:token`) | `server/src/index.js`, `routes/quickReply.js`, `lib/reportStatus.js` | `tests/quickReply.test.js` | Express `<2 KB` `/r/:token` live-probed (`802 B`) by `verify-reportsafe-invariants`; Vue `QuickReplyView.vue` retirement remains P2. |
| **BC-3** | Disaster Triggering, HKO Signals & Loved-One Cascade | `routes/disasters.js`, `services/triggerEngine.js`, `mobile/src/context/DisasterModeContext.tsx`, `mobile/src/context/disasterModeHelpers.ts`, `mobile/src/utils/severity.ts` | `tests/triggerEngine.test.js`, `tests/lovedOneCascade.test.js`, `mobile/src/utils/severity.test.ts`, `mobile/src/context/disasterModeHelpers.test.ts` | **Verified (P1-1 shipped):** Mobile subscribes to `disaster_deactivated` (immediate gate dismissal & overlapping-disaster safety) and non-blocking `missing_alert`. |
| **BC-3** | Shelters & Citizen Safe Places Moderation | `routes/shelters.js`, `routes/safePlaces.js` | `tests/safePlaces.test.js`, `tests/phase3.test.js` | Verified. |
| **BC-3** | Multi-Instance Redis Adapter & Rate Limiting | `lib/redisClient.js`, `lib/rateLimit.js`, `lib/leaderLock.js` | `tests/redis.test.js` | Verified. |
| **BC-4** | TSP Telemetry, Mass-Outage Heuristic & Inference | `routes/tsp.js`, `services/tspInferenceEngine.js`, `lib/reportStatus.js`, `db/setup.js` | `tests/tspApi.test.js`, `tests/tspInferenceEngine.test.js`, `tests/cosmosIndexes.test.js` | **Verified (P0-1, P0-2, GAP-06 shipped):** `awaiting_response`/`potentially_missing` → `CONFIRMED_DISTRESS` (risk `100`); `deceased` → terminal `CONFIRMED_DECEASED` (risk `0`); `idx_tsp_inferred_risk` indexed. |
| **BC-4** | 250m Heatmap, 2.5D Floors & Zone/Floor Clearance | `services/heatmapEngine.js`, `lib/geo.js`, `routes/dangerZones.js`, `db/setup.js` | `tests/heatmapEngine.test.js`, `tests/heatmapReactivation.test.js`, `tests/zoneClearance.test.js`, `tests/cosmosIndexes.test.js` | **Verified (P0-1, P0-2, P0-3, GAP-05 shipped):** `idx_danger_grid_id` unique index, `injured`/`verified_missing` clearance, tile reactivation, `cleared_ranges`, `?include_cleared=true`, and active-distress floor `danger_score >= 1` when `C_distress > 0`. |
| **BC-5** | CFR 999 Dispatch, Residential Privacy Gate & AEDs | `routes/incidents.js`, `routes/aed.js`, `services/incidentEngine.js` | `tests/incidentEngine.test.js`, `tests/incidentRoutes.test.js` | Verified. |
| **BC-5** | Super-Admin CRUD, Audit Logs & `DEMO_MODE` Scenarios | `routes/admin/*`, `services/hkScenarioBuilder.js` | `tests/adminRoutes.test.js`, `tests/hkScenarioAndDemo.test.js` | Verified. |
