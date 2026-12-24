# 04 — Architectural Invariants, Retroactive ADRs, Security & HK PDPO Compliance

> **Purpose:** Lock the non-negotiable architectural decisions, security boundaries, Azure Cosmos DB throughput guardrails, and Hong Kong PDPO compliance rules before UI/map modernization.

---

## 1. Retroactive Architecture Decision Records (ADRs)

### ADR-01: Bounding-Box Prefilter + JS Haversine Instead of `2dsphere`
- **Status:** Accepted (Enforced in `server/src/lib/geo.js`, `services/reportStore.js`, `db/setup.js`).
- **Context:** Production targets Azure Cosmos DB for MongoDB (RU-based, API v7.0) on a 1,000 RU/s Free Tier. GeoJSON `2dsphere` queries behave inconsistently across Cosmos tiers and complicate multi-field filtering.
- **Decision:** Store scalar `lat`/`lng` indexed as `{ lat: 1, lng: 1 }`, prefilter via `boxFilter(lat, lng, radiusKm)` capped at `GEO_SCAN_CAP = 5000`, and refine via exact JS Haversine (`haversineKm`).
- **Consequences:** 100% parity between local MongoDB 7 and Cosmos DB; prevents full-collection scans on 60 km city-wide typhoons, at the cost of a deterministic 5,000-doc scan ceiling.

### ADR-02: Strict Mobile-vs-Web Device Role Split
- **Status:** Accepted (Enforced in `services/realtimeService.js`, `routes/reports.js`, `mobile/src/context/DisasterModeContext.tsx`).
- **Context:** A citizen carrying a phone and a laptop must never be double-alerted or double-counted; family members using browsers must not falsely mark a trapped relative as `"safe"`.
- **Decision:** Only `userType: 'mobile'` sockets receive `disaster_alert` and enter the blocking Disaster-Mode Gate. Web reports force `reported_by: 'family'`, reject `status: 'safe'` (`422`), ignore browser GPS, and are excluded from official `stats_update` / `GET /api/reports/stats` (`excludeWeb: true`).
- **Consequences:** Eliminates proxy double-counting and false safety confirmations; requires Web UI to clearly communicate proxy-only semantics.

### ADR-03: Express `< 2 KB` CSP HTML as Authoritative `/r/:token` Endpoint
- **Status:** Accepted (Approved in Architecture Grilling; enforced in `server/src/index.js:170-204`).
- **Context:** During disasters, cellular bandwidth collapses and SMS links must load on degraded 2G/3G networks without downloading a multi-hundred-KB Vue SPA bundle. Both Express (`GET /r/:token` + `/r-client.js`) and Vue Router (`QuickReplyView.vue`) currently define `/r/:token`.
- **Decision:** **Express's `< 2 KB` zero-inline-script HTML response is the sole authoritative production `/r/:token` entry point.** Vue's `QuickReplyView.vue` is formally designated as a dev-only fallback / technical debt item (P2) and MUST NOT be expanded during the frontend overhaul. During Vite dev (`web/vite.config.js`), `/api` and `/socket.io` are proxied to port `3001`, while production serves `GET /r/:token` before the SPA wildcard `app.get('*')`.
- **Consequences:** Guarantees sub-2 KB SMS check-in resilience and strict CSP compliance; frontend routing changes cannot shadow or bloat `/r/:token`.

### ADR-04: Four Hard Azure Cosmos DB 1,000 RU/s Free Tier Guardrails
- **Status:** Accepted (Approved in Architecture Grilling).
- **Context:** Live audit uncovered unindexed sorts/upserts (`danger_grid_cache.grid_id`, `tsp_inferred_states.risk_score`), 17 parallel `countDocuments()` on `/api/admin/stats`, and `/gov` polling 6 endpoints every 15s (including duplicate local + `1000 km` `getRescueView` calls).
- **Decision:** Enforce four hard guardrails:
  1. **Mandatory Index Coverage (P0):** Every `.sort()` and hot upsert key MUST have an explicit index in `setup.js` (add unique `danger_grid_cache.grid_id` and `tsp_inferred_states.risk_score: -1`; keep `idx_wildcard` dropped and `retryWrites: false`).
  2. **Event-Driven `/gov` Refresh (P1):** Replace 15s blind polling on `/gov` with Socket.IO-triggered refreshes (`stats_update` / `disaster_alert`) + debounce + 60s fallback poll; stop re-fetching `500 km` shelters every 15s.
  3. **No Duplicate `getRescueView` Calls (P1):** New `/gov` MUST NOT issue two `getRescueView` queries (local + `1000 km`) per refresh cycle—issue a single scoped query and filter local subsets client-side, cutting RU load in half.
  4. **Manual-Only `/api/admin/stats`:** Keep `/api/admin/stats` strictly user-triggered (no auto-polling timer) rather than building an extra cache layer.
- **Consequences:** Keeps steady-state EOC + background engine usage safely under 1,000 RU/s without requiring paid provisioned throughput.

### ADR-05: Deterministic Privacy Jitter for Public Search
- **Status:** Accepted (Enforced in `services/reportStore.js:266-278`).
- **Context:** Public name search (`/api/reports/search`) helps families locate loved ones, but returning exact GPS or naive random noise (which can be averaged out over repeated queries) exposes residential addresses.
- **Decision:** Apply deterministic polar jitter seeded by `SHA-256(reportId)` (0–200m offset) and return `fuzzy_radius_m: 250` (500m privacy circle) alongside `maskPhone()`.
- **Consequences:** Repeated queries return the same jittered point, preventing triangulation attacks while remaining useful for neighborhood-level verification.

### ADR-06: Two-Phase Crash-Safe PDPO Erasure (No Multi-Collection Transactions)
- **Status:** Accepted (Enforced in `services/reportStore.js:584-653`, `services/retentionService.js:59-60`).
- **Context:** Cosmos DB RU-based does not support multi-collection ACID transactions across shards; a mid-delete crash could strand unmasked PII or active push tokens.
- **Decision:** Execute erasure in two idempotent phases: Phase 1 scrubs PII in place on `reports` and `users` and sets `deletion_state: 'pending'` (tombstone); Phase 2 bulk-deletes `account_links`, `device_push_tokens`, and `safe_places` before deleting the tombstone. `retentionService` sweeps any stranded tombstones on every boot regardless of `RETENTION_DAYS`.
- **Consequences:** Crash-safe PII removal with minimal Cosmos RU round-trips.

---

## 2. Four-Tier RBAC & `DEMO_MODE` Security Isolation Matrix

| Auth Tier | Middleware (`authGuard.js`) | Credential Mechanism | Authorized Surfaces | Hard Invariants |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1: Citizen / User** | `authenticate` | Opaque Bearer access token (SHA-256 hashed, 24h TTL) + rotating refresh token (30d TTL, reuse detection via `prev_refresh_token_hash`) | `POST /api/reports`, `/batch-relay`, `/api/users/*` (owner-checked), `/api/incidents/nearby\|:id\|respond`, `POST /api/safe-places`, `DELETE /api/devices/:token` | Server derives identity from `req.auth` (no mass-assignment); HKID always masked in responses. |
| **Tier 2: Gov / Volunteer** | `allowGovOrVolunteer` | `GOV_TOKEN` OR user token with `role ∈ ['government', 'volunteer']` | `/api/shelters` writes, `/api/safe-places/pending\|:id/status`, `/api/missing-persons/*` | Residential CFR incidents (`is_public=false`) further restricted strictly to `role === 'government'`. |
| **Tier 3: Gov EOC** | `authGuard` | Static `GOV_TOKEN` (constant-time `timingSafeEqual`) | `GET /api/reports/rescue`, `POST /api/disasters/trigger\|:id/deactivate`, `POST /api/zones/:tileId/clear`, `POST /api/incidents`, `GET /api/incidents/active`, `POST /api/incidents/:id/resolve` | Production boot warns if `DEFAULT_GOV_TOKEN` is unchanged. |
| **Tier 4: Super-Admin** | `requireSuperAdmin` (+ optional `ADMIN_IP_ALLOWLIST`) | `role === 'super_admin'` Bearer token minted via `POST /api/admin/login` (`scrypt` password hash, 10 req/15m limiter) | `/api/admin/stats`, `/settings/auto-trigger`, `/audit`, CRUD on `/users`, `/reports`, `/disasters`, `/links`, `/devices` | **ONLY surface returning unmasked HKID**; every mutation writes `audit_logs`. |
| **Isolated Sandbox** | `process.env.DEMO_MODE === 'true'` gate | Mounted at `/api/admin/demo` **before** `requireSuperAdmin` (returns `403` when `DEMO_MODE !== 'true'`); Web `/demo` route omitted unless `VITE_DEMO_MODE === 'true'` | `/api/admin/demo/*`, Web `/demo` | **Production Kill-Switch:** `DEMO_MODE` MUST NEVER be `'true'` in any environment holding real citizen PII. |

*Additional Transport Security:* Global API rate limiter (`RATE_LIMIT_PER_MIN`, `failClosed: true` on Redis outage), separate user-keyed `ingestLimiter` (`600/min`) for `/api/reports` so carrier-NAT surges don't block shelter reads, and `TRUST_PROXY_HOPS` defaulting to `0` to prevent `X-Forwarded-For` spoofing.

---

## 3. Hong Kong PDPO (Cap. 486) Compliance Mapping (DPP1–DPP6 & Section 59)

| PDPO Principle / Section | Codebase Control & Architectural Rule | Enforcement Location |
| :--- | :--- | :--- |
| **DPP1 — Collection Limitation** | Explicit `privacy_consent: true` is mandatory at registration; requests without consent are rejected (`400`). | `lib/zodSchemas.js:222-224` (`UserRegisterSchema`) |
| **DPP2 — Accuracy & Retention** | `retentionService` auto-purges **resolved** reports (`safe`/`rescued`/`deceased`) older than `RETENTION_DAYS` (cascading `status_history`). Unresolved distress reports are never auto-purged. | `services/retentionService.js` |
| **DPP3 — Use Limitation** | Public search degrades location to deterministic 200m/250m privacy circles and masks phone numbers; residential CFR incidents (`is_public=false`) withhold addresses from non-government volunteers. | `services/reportStore.js:266-278`, `services/incidentEngine.js:70` |
| **DPP4 — Data Security** | Constant-time token checks, SHA-256 token hashing, `scrypt` admin passwords, `maskPersonalId()` on all non-admin routes, `ADMIN_IP_ALLOWLIST`, `failClosed` rate limiting, and CSP-compliant `<2 KB` SMS endpoint. | `lib/authGuard.js`, `routes/users.js:48`, `routes/admin/index.js:45-51` |
| **DPP5 — Openness** | Privacy consent and visibility indicators surfaced via `VisibilityChip` components on both Web and Mobile. | `web/src/components/VisibilityChip.vue`, `mobile/src/components/VisibilityChip.tsx` |
| **DPP6 — Access, Correction & Erasure** | Users can read/correct own profile (`GET`/`PATCH /api/users/:id`) and trigger full two-phase erasure (`DELETE /api/users/:id` → `eraseUserData`). | `routes/users.js:283-347`, `services/reportStore.js:584-653` |
| **PDPO Section 59 (Life-Safety Exception) — Active vs. Resolved Erasure Split** | Because Hong Kong's high-density vertical housing allows exact `lat`/`lng` + `floor_num` to re-identify residential units, `eraseUserData` enforces a two-tier rule:<br/>1. **Unresolved active distress reports:** Retain exact `lat`/`lng` and `floor_num` under PDPO Section 59 (physical/mental health & emergency rescue exception) until the case is resolved.<br/>2. **Resolved reports (`safe`/`rescued`/`deceased`) [P1 Hardening]:** On erasure, additionally clear `floor`/`floor_num` and coarsen `lat`/`lng` to the 250m grid center (`heatmapEngine.getGridCell`), preserving aggregate counts/heatmap accuracy while eliminating apartment-level re-identification risk (full purge still follows `RETENTION_DAYS`). | Baseline Policy → P1 implementation in `services/reportStore.js` |
