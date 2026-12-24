# 03 — Client-Facing REST & Socket.IO Contracts

> **Source of Truth:** Derived directly from `server/src/lib/zodSchemas.js`, `server/src/lib/socketEvents.js`, and Express routers in `server/src/routes/`.
> **Purpose:** Freeze all frontend-facing contracts prior to the Web/Mobile UI and MapLibre GL JS + Deck.gl 2.5D/3D map overhaul.

---

## 1. REST API Contract Tables (Grouped by Client Surface)

### A. Government EOC (`/gov`) & Rescue Dispatch

| Method & Path | Auth Guard | Zod Schema (`zodSchemas.js`) | Key Behavior & Response Notes |
| :--- | :--- | :--- | :--- |
| `GET /api/reports/rescue` | `authGuard` (`GOV_TOKEN`) | `RescueQuerySchema` (`lat, lng, radius<=1000, limit<=1000, offset`) | P1–P4 prioritized triage list within Haversine radius; priority-first `DISTRESS_STATUSES` scanning under `GEO_SCAN_CAP=5000` (`GAP-14`). **RU Guardrail (P1):** New `/gov` MUST NOT fire duplicate local + `1000 km` calls per refresh. |
| `GET /api/zones/heatmap` | Public | `HeatmapQuerySchema` (`minLat, maxLat, minLng, maxLng`) | Returns active 250m grid tiles sorted by `danger_score: -1` (limit 1000). See Section 2 for backward-compatible 2.5D/3D extensions. |
| `POST /api/zones/:tileId/clear` | `authGuard` | `ZoneClearanceSchema` (`rescuerId?, clearanceNotes?, timestamp?, floor_from?, floor_to?`) | Marks tile `CLEARED` (or `PARTIALLY_CLEARED` if `floor_from` & `floor_to` provided), updates matching distress reports to `rescued`, writes `audit_logs`. |
| `GET /api/disasters` | Public | — | Lists disasters sorted by `started_at: -1`. |
| `POST /api/disasters/trigger` | `authGuard` | `ManualDisasterSchema` | Triggers disaster (30 km same-type dedupe + partial-unique index), fans out Socket `disaster_alert`, Azure NH push, and `loved_one_alert`. |
| `POST /api/disasters/:id/deactivate` | `authGuard` | — | Sets `active: false`, broadcasts `disaster_deactivated`. |
| `GET /api/shelters` | Public | `ShelterQuerySchema` (`lat?, lng?, radius<=500, disaster_id?, source?`) | Lists shelters/hospitals/clinics. **RU Guardrail (P1):** Do not poll `radius=500` every 15s on `/gov`. |
| `POST / PUT / DELETE /api/shelters[/:id]` | `allowGovOrVolunteer` | `ShelterCreateSchema` / `ShelterUpdateSchema` | Facility CRUD. |
| `POST /api/incidents` | `authGuard` | `IncidentCreateSchema` | Creates 999/CAD CFR dispatch (150 m dedupe); matches opted-in responders by skill, radius, and `is_public` gate. |
| `GET /api/incidents/active` | `authGuard` | — | Lists active CFR incidents (`created_at: -1`). |
| `POST /api/incidents/:id/resolve` | `authGuard` | — | Resolves incident and broadcasts `incident_resolved`. |
| `GET / POST / PUT / DELETE /api/missing-persons[/:id]` | `allowGovOrVolunteer` | `MissingPersonCreateSchema` / `MissingPersonUpdateSchema` | Formal missing-person case management. |
| `GET /api/safe-places/pending`, `PUT /api/safe-places/:id/status` | `allowGovOrVolunteer` | — | Moderation queue for citizen-submitted refuges. |

### B. Mobile App & Family Proxy (`/family`, `/report`, `/status`, `/account`)

| Method & Path | Auth Guard | Zod Schema (`zodSchemas.js`) | Key Behavior & Response Notes |
| :--- | :--- | :--- | :--- |
| `POST /api/reports` | `authenticate` + `ingestLimiter` (600/min per userId) | `ReportSchema` | Derives `user_id` / `reported_by` from `req.auth` (prevents mass-assignment). Web proxy (`user_type='web'`) rejects `status='safe'` with `422` and resolves location server-side. Unknown `disaster_id` is nulled (never drops report). |
| `POST /api/reports/batch-relay` | `authenticate` + `ingestLimiter` | `BatchRelaySchema` | Ingests offline mesh packets; verifies signature (`cryptoHelper.js`), drops packets older than 72 hours, and normalizes legacy uppercase statuses via `lib/reportStatus.js` (`UNRESPONSIVE` → `awaiting_response`, `MISSING` → `missing`, `SAFE` → `safe`). |
| `GET /api/reports/search` | Public | `ReportSearchQuerySchema` (`q, limit<=100, offset`) | Returns `phone_masked` + deterministic `SHA-256(reportId)` 0–200m jittered `fuzzy_lat`/`fuzzy_lng` (`fuzzy_radius_m: 250`). |
| `GET /api/reports/people` | Public | — | Public status overview roster (`limit, offset, status?`), masked phone. |
| `GET /api/reports/stats` | Public | — | Aggregate counts; defaults `exclude_web=true` to match `stats_update`. |
| `POST /api/users/request-otp` | `otpLimiter` | — | Issues OTP when `OTP_ENABLED=true`. |
| `POST /api/users/register` | `registerLimiter` | `UserRegisterSchema` | Requires `privacy_consent: true` (PDPO DPP1), HK phone (`+852`), HKID (`HKID_STRICT` controls mod-11). Returns masked HKID + access/refresh token pair. |
| `POST /api/users/login` | `registerLimiter` | `LoginSchema` | Phone-only login; rotates token pair. |
| `POST /api/users/token/refresh` | `refreshLimiter` | — | Rotates refresh token; detects reuse via `prev_refresh_token_hash`. |
| `GET /api/users/:phone/profile`, `PATCH /api/users/:id`, `DELETE /api/users/:id` | `authenticate` (owner or gov) | `UserUpdateSchema` | Profile read (masked HKID), DPP6 correction, and DPP6 two-phase erasure (`eraseUserData`). |
| `PATCH /api/users/:id/responder` | `authenticate` (owner or gov) | `ResponderProfileSchema` | Configures CFR opt-in, skills (`cpr`/`aed`/`fire`), max radius (≤ 5 km). |
| `GET / POST / PUT / DELETE /api/users/:id/links[/:link_id]` | `authenticate` (owner or gov) | `LinkRequestSchema` | Bidirectional family link workflow (`pending` → `confirmed`). |
| `POST /api/devices/register`, `DELETE /api/devices/:token` | `deviceLimiter` (`DELETE` adds `authenticate`) | `DeviceRegisterSchema` | Registers/removes mobile FCM/APNs handle + last location. |
| `GET /api/incidents/nearby`, `GET /api/incidents/:id`, `POST /api/incidents/:id/respond` | `authenticate` | `IncidentRespondSchema` | CFR responder discovery, incident detail + nearby AEDs, and status updates (`enroute`/`onscene`/`declined`/`stood_down`). |
| `GET /api/aed` | Public | `AedQuerySchema` (`lat, lng, radius<=50`) | Nearest public AED locations. |
| `GET / POST /api/safe-places` | `GET` Public; `POST` `authenticate` | `SafePlaceQuerySchema` / `SafePlaceCreateSchema` | Approved citizen safe places + submission. |

### C. 1-Tap SMS Quick Reply (`/r/:token`)

| Method & Path | Auth Guard | Zod Schema | Key Behavior & Response Notes |
| :--- | :--- | :--- | :--- |
| `GET /r/:token` + `GET /r-client.js` | Public (token regex `[a-zA-Z0-9_-]{1,128}`) | — | **Authoritative Production Endpoint (ADR-03):** Express serves `< 2 KB` CSP-compliant HTML with zero inline scripts. |
| `POST /api/quick-reply/:token` | Public (token regex) | `QuickReplySchema` | Inserts `source: '1-tap-sms'` report (`safe`/`injured`/`need_help`), immediately triggers `computeStatuses()`, `updateHeatmap()`, and `broadcastStats(io)`. |

### D. Super-Admin (`/admin`), TSP Ingestion & Demo Sandbox (`/demo`)

| Route Group | Auth Guard | Key Endpoints | Notes |
| :--- | :--- | :--- | :--- |
| **TSP Ingestion (`/api/tsp`)** | `requireTspKey` (`TSP_API_KEY`, `timingSafeEqual`; dev fail-open when unset) | `POST /telemetry` (`TspTelemetrySchema`, max 1000 records), `POST /towers` (`TspTowerSchema`) | Ingests telecom pings and tower `UP`/`DOWN` status (`ERR-01` synced). |
| **Super-Admin (`/api/admin/*`)** | `ADMIN_IP_ALLOWLIST` (optional) + `requireSuperAdmin` (except `POST /login`) | `POST /login`, `GET /stats` (17 `countDocuments`, manual only), `GET/PATCH /settings/auto-trigger`, `GET /audit`, CRUD on `/users`, `/reports`, `/disasters`, `/links`, `/devices` | Returns **unmasked HKID**; all mutations write `audit_logs`. |
| **Demo Director (`/api/admin/demo/*`)** | **`process.env.DEMO_MODE === 'true'`** (mounted *before* `requireSuperAdmin`; returns `403` when off) | `GET /state`, `POST /load-scenario`, `/tsp-sim`, `/mass-outage`, `/report`, `PATCH /disaster/:id`, `POST /tower`, `/sim-mesh-burst`, `/clear-zone`, `/cfr`, `/phone-session`, `/reset` + 6 legacy aliases | Strictly non-production sandbox (Tier C). |
| **Observability** | Public (exempt from global rate limiter) | `GET /api/live`, `GET /api/ready` (pings Mongo + Redis), `GET /api/metrics`, `GET /api/health` | Liveness vs. readiness probes. |

---

## 2. Backward-Compatible `/api/zones/heatmap` Extension Spec (MapLibre GL JS + Deck.gl)

To support a 2.5D/3D MapLibre + Deck.gl command map **without breaking existing Leaflet (`/gov`) or `/demo` clients**, `GET /api/zones/heatmap` retains all current response fields and adds strictly optional query parameters and additive fields:

| Parameter / Field | Status | Type / Contract | Purpose |
| :--- | :--- | :--- | :--- |
| `minLat, maxLat, minLng, maxLng` | Existing | Query `number` | Bounding-box filter (`HeatmapQuerySchema`). |
| `?include_cleared=true` | **Shipped (Phase 3 / P0-3)** | Query `boolean` (default `false`) | Allows 3D command map to render green `CLEARED` tiles (`danger_score === 0`). Omitting preserves current `danger_score > 0` behavior. |
| `?format=geojson` | **Optional (P2 — Deferred)** | Query `'json' \| 'geojson'` (default `'json'`) | Deferred; client-side conversion from `bounds` / `center_lat` / `center_lng` is preferred to avoid server serialization overhead. |
| `grid_id, danger_score, center_lat, center_lng, weighted_lat, weighted_lng, bounds, status, counts, floor_summary` | Existing | Response JSON | Preserved unchanged for Leaflet & `/demo`. |
| `source_counts` | **Shipped (Phase 3 / P0-3)** | `{ app: number, sms: number, mesh: number, family: number, tsp: number }` | Per-tile provenance breakdown for Deck.gl tooltips and layer filtering. |
| `cleared_ranges` | **Shipped (Phase 3 / P0-3)** | `Array<{ floor_from: number, floor_to: number, cleared_at: number }>` | Accumulated floor-clearance history across sequential partial clearances. **`cleared_ranges[].cleared_at` is always numeric epoch milliseconds (`number`)**. |
| `reactivated` | **Shipped (Phase 3 / P0-3)** | `boolean` | `true` when distress newer than `cleared_at` arrives on a `CLEARED` (reverts to `ACTIVE`) or `PARTIALLY_CLEARED` tile. |
| `reactivated_floors` | **Shipped (Phase 3 / P0-3)** | `number[]` | Sorted, deduplicated `floor_num` values within a `PARTIALLY_CLEARED` tile's `cleared_ranges` that received new distress and must render red again. |

> **Timestamp Type Contract (`cleared_at` vs. `cleared_ranges[].cleared_at`):**
> - **DB top-level `danger_grid_cache.cleared_at`** (written by `POST /api/zones/:tileId/clear` on full & partial clearance): **ISO-8601 string** (`string | null`, e.g. `"2026-12-22T09:00:00.000Z"`). Not returned in `GET /api/zones/heatmap` response items (used internally by `heatmapEngine.evaluateTileState`, which normalizes both ISO strings and epoch ms via `toEpochMs()`).
> - **Response & DB `cleared_ranges[].cleared_at`**: **numeric epoch milliseconds** (`number`, e.g. `1766394000000`). Phase 4 frontend consumers MUST treat `cleared_ranges[].cleared_at` as a `number` (epoch ms), not an ISO string.

---

## 3. Socket.IO Event Contract (`server/src/lib/socketEvents.js`)

Transport order on Web (`web/src/socket.js:23`): `['polling', 'websocket']` (Azure App Service compatible). All connected sockets join `GLOBAL_ROOM = 'all'`.

| Event Name | Direction | Target Scope | Payload Shape | Server | Web (`socket.js`) | Mobile (`DisasterModeContext.tsx`) |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: |
| `register` | Client → Server | Per socket | `{ lat, lng, userType: 'mobile'\|'web', userId? }` | ✅ | ✅ (`web`) | ✅ (`mobile`) |
| `disaster_alert` | Server → Client | **Mobile sockets inside `radius_km` only** | `Disaster` object | ✅ | ✅ (never received) | ✅ (enters Disaster-Mode Gate) |
| `disaster_deactivated` | Server → Client | `GLOBAL_ROOM` | `{ id: disasterId }` | ✅ | ✅ | ✅ (`disasterModeHelpers.ts`, P1-1 shipped) |
| `loved_one_alert` | Server → Client | Confirmed relatives' **Mobile sockets** (`userId`) | `{ disaster, affectedName, affectedUserId }` | ✅ | — (mobile-only) | ✅ (non-blocking `LovedOneBanner`) |
| `stats_update` | Server → Client | `GLOBAL_ROOM` (10s leader tick + on report) | `Stats` (`excludeWeb: true`) | ✅ | ✅ | ✅ |
| `missing_alert` | Server → Client | `GLOBAL_ROOM` | `{ ids: string[] }` | ✅ | ✅ | ✅ (non-blocking refresh, P1-1 shipped) |
| `incident_alert` | Server → Client | Matched CFR **Mobile sockets** (`userId`) | `Incident` object | ✅ | ✅ | ✅ (non-gating `IncidentResponseScreen`) |
| `incident_update` | Server → Client | Co-responders + dispatcher (`userId`) | `{ incidentId, response }` | ✅ | ✅ | ✅ |
| `incident_resolved` | Server → Client | `GLOBAL_ROOM` | `{ id: incidentId }` | ✅ | ✅ | ✅ |
