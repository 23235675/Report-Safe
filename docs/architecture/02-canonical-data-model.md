# 02 — Canonical Data Model, Indexes, and State Machines

> **Target Storage:** MongoDB 7 (local/test) & Azure Cosmos DB for MongoDB API v7.0 (RU-based, 1,000 RU/s Free Tier).
> **Mobile Offline Storage:** Expo SQLite (`outbox.db`).
> **Privacy Classification Legend:**
> - `Direct PII`: Directly identifies a natural person (HKID, full name, phone, email, exact home/floor address, medical notes).
> - `Tokenized PII`: Pseudonymous or hashed identifier linked to a person (UUID `user_id`, `subscriber_token`, SHA-256 token hash, FCM/APNs push handle).
> - `Public Fuzzy`: Deliberately degraded/jittered or masked public representation (`fuzzy_lat`/`fuzzy_lng`, `phone_masked`, `name` in public roster).
> - `System`: Non-personal operational, spatial infrastructure, or aggregate metadata.

---

## 1. MongoDB / Cosmos DB Data Dictionary (18 Active Collections)

> Boot bootstrap (`server/src/db/setup.js`) explicitly drops two deprecated collections (`rescue_requests`, `team_assignments`) and drops any legacy `idx_wildcard` index to protect Cosmos RU budgets.

### BC-1: Identity, Links & Device Registry

| Collection | Key Fields & Types | Privacy Class | Explicit Indexes (`setup.js`) | Retention / PDPO Erasure Rule |
| :--- | :--- | :--- | :--- | :--- |
| **`users`** | `_id` (UUID), `phone` (`+852XXXXXXXX`), `name`, `name_lower`, `gender`, `email`, `personal_id` (HKID), `password_hash` (`scrypt`), `role` (`citizen`/`volunteer`/`government`/`super_admin`), `user_type` (`mobile`/`web`), `privacy_consent` (bool), `access_token_hash`, `access_token_expires_at`, `refresh_token_hash`, `refresh_token_expires_at`, `prev_refresh_token_hash`, `responder_opt_in`, `responder_skills[]`, `responder_max_radius_km`, `deletion_state` (`'pending'`) | `phone`, `name`, `email`, `personal_id`, `gender`: **Direct PII**;<br/>`_id`, `*_token_hash`: **Tokenized PII**;<br/>`role`, `responder_*`: **System** | `idx_users_phone` (unique), `idx_users_personal_id` (unique, sparse), `idx_users_type`, `idx_users_access_token`, `idx_users_refresh_token`, `idx_users_prev_refresh`, `idx_users_created` (`-1`), `idx_users_name`, `idx_users_responder` (partial: `responder_opt_in: true`) | **Two-Phase Erasure (`eraseUserData`)**: Phase 1b scrubs PII in place (`name='Erased'`, `phone='erased-<id>'`, `$unset: { personal_id }`), sets `deletion_state: 'pending'`. Phase 2 deletes doc after cascades. |
| **`account_links`** | `_id`, `user_a_id`, `user_b_id`, `status` (`pending`/`confirmed`), `created_at`, `updated_at` | `user_a_id`, `user_b_id`: **Tokenized PII** | `idx_links_pair` (`user_a_id, user_b_id`, unique), `idx_links_user_a`, `idx_links_user_b`, `idx_links_created` (`-1`) | Hard-deleted in bulk during Phase 2 of `eraseUserData` (`ON DELETE CASCADE` emulation). |
| **`device_push_tokens`** | `_id`, `token` (FCM/APNs handle), `platform` (`ios`/`android`/`expo`), `user_id`, `lat`, `lng`, `updated_at` | `token`, `user_id`, `lat`/`lng`: **Tokenized PII** | `idx_device_tokens_token` (unique), `idx_device_tokens_lat_lng`, `idx_device_tokens_user`, `idx_device_tokens_updated` (`-1`) | Hard-deleted in Phase 2 of `eraseUserData` and auto-pruned when Azure NH reports dead tokens. |

### BC-2: Citizen Safety & Triage Reporting

| Collection | Key Fields & Types | Privacy Class | Explicit Indexes (`setup.js`) | Retention / PDPO Erasure Rule |
| :--- | :--- | :--- | :--- | :--- |
| **`reports`** | `_id` (UUID), `name`, `name_lower`, `status` (9 canonical values), `lat`, `lng`, `floor`, `floor_num`, `medical_notes`, `severity` (0–5), `phone`, `personal_id`, `disaster_id`, `reported_by` (`self`/`family`), `reporter_name`, `user_type` (`mobile`/`web`), `source` (`app`/`1-tap-sms`/`mesh`), `relay_count`, `user_id`, `reported_for_user_id`, `created_at`, `updated_at` | `name`, `phone`, `personal_id`, `medical_notes`, `reporter_name`, `lat`/`lng`, `floor`/`floor_num`: **Direct PII**;<br/>`user_id`, `reported_for_user_id`: **Tokenized PII**;<br/>Public `/search` outputs `fuzzy_lat`/`fuzzy_lng` & `phone_masked`: **Public Fuzzy** | `idx_reports_name` (`name_lower`), `idx_reports_status`, `idx_reports_lat_lng`, `idx_reports_created` (`-1`), `idx_reports_updated` (`1`), `idx_reports_user`, `idx_reports_user_type`, `idx_reports_personal_id`, `idx_reports_reported_for` | **DPP2 Retention**: Resolved reports (`safe`/`rescued`/`deceased`) older than `RETENTION_DAYS` auto-purged; unresolved reports NEVER auto-purged.<br/>**DPP6 Erasure**: Phase 1a scrubs `name='Erased'`, nulls PII & `user_id`. **P1 Hardening Rule**: Active unresolved reports keep exact coords (PDPO s.59); resolved reports additionally clear `floor`/`floor_num` and snap `lat`/`lng` to 250m grid center. |
| **`status_history`** | `_id`, `report_id`, `from_status`, `to_status`, `changed_by`, `changed_at`, `notes` | `report_id`: **Tokenized PII**; rest **System** | `idx_status_hist_report` (`report_id`) | Write-only audit trail. Cascaded on `retentionService.purgeExpired()`. |
| **`missing_person_cases`** | `_id`, `report_id`, `name`, `case_status` (`active`/`investigating`/`found`/`closed`), `notes`, `last_seen_lat`, `last_seen_lng`, `created_at`, `updated_at` | `name`, `notes`, `last_seen_*`: **Direct PII** | `idx_missing_case_status`, `idx_missing_created` (`-1`) | Gov/volunteer managed lifecycle (`closed` when resolved). |

### BC-3: Hazard Alerting & Refuge Infrastructure

| Collection | Key Fields & Types | Privacy Class | Explicit Indexes (`setup.js`) | Retention / PDPO Erasure Rule |
| :--- | :--- | :--- | :--- | :--- |
| **`disasters`** | `_id`, `type`, `magnitude`, `severity` (0–5), `hko_signal`, `lat`, `lng`, `radius_km`, `description`, `affected_zone` (polygon), `zone_color`, `active` (bool), `started_at`, `ended_at` | **System** | `idx_disasters_active`, `idx_disasters_lat_lng`, `idx_disasters_started` (`-1`), `idx_disasters_type_active_unique` (partial unique `active: true`, best-effort) | Retained as historical hazard log (`active: false` on deactivation). |
| **`shelters`** | `_id`, `name`, `lat`, `lng`, `capacity`, `current_count`, `phone`, `address`, `contact_name`, `hours_open`, `source`, `type` (`shelter`/`hospital`/`clinic`/`assembly`), `disaster_id`, `active` | **System** (public facility contact) | `idx_shelters_active`, `idx_shelters_lat_lng`, `idx_shelters_disaster`, `idx_shelters_source`, `idx_shelters_name` | Managed by Gov/Volunteers. |
| **`safe_places`** | `_id`, `name`, `lat`, `lng`, `description`, `capacity`, `disaster_id`, `status` (`pending`/`approved`/`rejected`), `active`, `created_by_user_id`, `created_at` | `created_by_user_id`: **Tokenized PII**; rest **System** | `idx_safe_places_status`, `idx_safe_places_disaster`, `idx_safe_places_active`, `idx_safe_places_creator`, `idx_safe_places_created` (`-1`) | Hard-deleted in Phase 2 of `eraseUserData` (`ON DELETE CASCADE` emulation). |
| **`system_settings`** | `_id` (`'disaster_auto_trigger'`), `enabled` (bool), `updated_at` | **System** | `_id` (default) | Persistent config toggle. |

### BC-4: Situational Intelligence (TSP & 2.5D Heatmap)

| Collection | Key Fields & Types | Privacy Class | Explicit Indexes (`setup.js`) | Retention / PDPO Erasure Rule |
| :--- | :--- | :--- | :--- | :--- |
| **`tsp_telemetry`** | `_id`, `subscriber_token`, `tower_id`, `lat`, `lng`, `timestamp` | `subscriber_token`, `lat`/`lng`: **Tokenized PII** | `idx_tsp_telemetry_token_ts`, `idx_tsp_telemetry_tower_ts`, `idx_tsp_telemetry_ts` (`-1`) | Ephemeral telecom ping stream; truncated on scenario reset. |
| **`tsp_towers`** | `_id`, `tower_id`, `status` (`UP`/`DOWN`), `lat`, `lng`, `timestamp` | **System** | `idx_tsp_towers_status`, `idx_tsp_towers_id` (unique), `idx_tsp_towers_lat_lng` | Infrastructure state. |
| **`tsp_inferred_states`** | `_id`, `subscriber_token`, `status` (`CONFIRMED_DISTRESS`/`CONFIRMED_SAFE`/`CONFIRMED_DECEASED`/`ACTIVE_EMERGENCY`/`HIGH_RISK_MISSING`/`UNRESPONSIVE`/`LIKELY_SAFE`), `risk_score`, `confidence_score`, `reason`, `breakdown[]`, `lat`, `lng`, `tower_id`, `updated_at` | `subscriber_token`, `lat`/`lng`: **Tokenized PII** | `idx_tsp_inferred_token` (unique), `idx_tsp_inferred_updated` (`-1`), `idx_tsp_inferred_risk` (`risk_score: -1`, added P0-2) | Recomputed periodically by `tspInferenceEngine`. |
| **`danger_grid_cache`** | `_id`, `grid_id` (`grid_<lat>_<lng>`), `danger_score`, `center_lat`, `center_lng`, `weighted_lat`, `weighted_lng`, `bounds`, `counts` (`{distress,missing,proxy,safe}`), `source_counts` (`{app,sms,mesh,family,tsp}`), `floor_summary[]`, `status` (`ACTIVE`/`PARTIALLY_CLEARED`/`CLEARED`), `cleared_by`, `cleared_at` (ISO-8601 string or `null`), `cleared_ranges` (`Array<{floor_from,floor_to,cleared_at: number}>` epoch ms), `reactivated` (`boolean`), `reactivated_floors` (`number[]`), `clearance_notes`, `last_updated` | **System** (250m aggregate; no individual PII) | `idx_danger_grid_center`, `idx_danger_grid_score` (`-1`), `idx_danger_grid_id` (`grid_id: 1`, best-effort unique, added P0-2 — check boot logs on existing DBs for skipped-index warnings if duplicate `grid_id` rows exist) | Recomputed every 15s; `CLEARED` tiles preserved unless newer event arrives (`toEpochMs()` normalizes both ISO string and epoch ms). |

### BC-5: CFR & Admin Operations

| Collection | Key Fields & Types | Privacy Class | Explicit Indexes (`setup.js`) | Retention / PDPO Erasure Rule |
| :--- | :--- | :--- | :--- | :--- |
| **`incidents`** | `_id`, `type` (`cardiac_arrest`/`fire`/`trauma`/`other`), `status` (`active`/`resolved`), `lat`, `lng`, `address`, `is_public` (bool), `notes` (NEVER patient PII), `source`, `created_at`, `resolved_at` | `address`/`lat`/`lng` (when `is_public=false`): **Direct PII** (gated to `role='government'`); else **System** | `idx_incidents_status`, `idx_incidents_lat_lng`, `idx_incidents_created` (`-1`) | Operational dispatch record. |
| **`incident_responses`** | `_id`, `incident_id`, `user_id`, `status` (`enroute`/`onscene`/`declined`/`stood_down`), `lat`, `lng`, `eta_seconds`, `updated_at` | `user_id`, `lat`/`lng`: **Tokenized PII** | `idx_inc_resp_incident`, `idx_inc_resp_pair` (`incident_id, user_id`, unique), `idx_inc_resp_user` | Operational responder tracking. |
| **`aed_locations`** | `_id`, `name`, `address`, `lat`, `lng`, `active` | **System** | `idx_aed_lat_lng`, `idx_aed_active` | Public registry. |
| **`audit_logs`** | `_id`, `action`, `entity`, `entity_id`, `actor` / `rescuerId`, `details` / `notes`, `created_at` / `timestamp` | **System** (PDPO accountability log) | `idx_audit_entity`, `idx_audit_created` (`-1`) | Append-only governance log. |

---

## 2. Mobile Offline SQLite Tables (`mobile/src/db/outboxDb.ts`)

| Table | Columns | Privacy Class | Durability Invariant |
| :--- | :--- | :--- | :--- |
| **`outbox`** | `id` (PK), `payload` (JSON `PendingReport`), `status` (`pending`/`sent`/`relayed`), `relay_peer_id`, `created_at`, `updated_at` | **Direct PII** (local device only) | **Never-Lose Invariant:** Written *before* network attempt. `MAX_ROWS = 200` evicts ONLY oldest delivered (`status != 'pending'`) rows; `pending` rows are never evicted. |
| **`mesh_relays`** | `id` (PK), `payload` (JSON), `signature`, `status` (`pending`/`sent`), `from_peer_id`, `created_at` | **Tokenized PII** (forwarded peer packet) | Flushed via `POST /api/reports/batch-relay` whenever internet returns; marked `sent` only on `result.ok`. |

---

## 3. Azure Cosmos DB (RU-based) Structural Rules

1. **`retryWrites: false`** is mandatory on `MongoClient` (`server/src/db/mongo.js:36`).
2. **No `2dsphere` or `$text` indexes:** All geospatial queries use `(lat, lng)` bounding-box prefilters (`boxFilter()` in `reportStore.js`) followed by exact JS Haversine (`lib/geo.js`). Case-insensitive name search uses denormalized `name_lower`.
3. **Explicit Order-By Indexes:** Cosmos DB throws HTTP 500 on any `.sort()` over an unindexed path. Every `.sort()` in `server/src/` (35/35 verified by `verify-reportsafe-invariants`) matches an explicit index in `setup.js`, including `idx_danger_grid_id` (best-effort unique) and `idx_tsp_inferred_risk` (`risk_score: -1`).
4. **`GEO_SCAN_CAP = 5000`:** Every bounding-box query (`reports`, `shelters`, `safe_places`, `aed_locations`, `incidents`, `device_push_tokens`) is capped via `.limit(GEO_SCAN_CAP)` to prevent Node OOM and Cosmos 429 throttling on city-wide (60 km) disasters.
5. **No multi-collection ACID transactions:** Cascades and two-phase PDPO erasure use idempotent, crash-recoverable bulk operations (`finalizePendingErasures()`).

---

## 4. Unified 9-Status Canonical State Machine & Triage Priority

**Canonical `reports.status` Enum (9 lowercase values — single source of truth in `server/src/lib/reportStatus.js`, shared by `zodSchemas.js`, `reports.js`, `quickReply.js`, `tspInferenceEngine.js`, `dangerZones.js`, `heatmapEngine.js`, and `reportStore.js`):**
`need_help` | `awaiting_response` | `injured` | `potentially_missing` | `missing` | `verified_missing` | `safe` | `rescued` | `deceased`

**Priority Monotonicity Invariant:** Auto-escalation changes the tracking label but **never lowers triage priority**:
- **P1 (`0`)**: `need_help`, `awaiting_response`
- **P2 (`1`)**: `injured`, `potentially_missing`, `missing`, `verified_missing`
- **P3 (`2`)**: `safe`, `rescued`
- **P4 (`3`)**: `deceased`

```mermaid
stateDiagram-v2
    [*] --> safe : Mobile Self-Report / 1-Tap SMS ("SAFE")
    [*] --> need_help : Mobile / Web Proxy / 1-Tap SMS ("trapped"/"DISTRESS")
    [*] --> injured : Mobile / Web Proxy / 1-Tap SMS ("injured")
    [*] --> missing : Web Proxy / Mesh Relay ("MISSING")

    need_help --> awaiting_response : missingPersonService (> 45 min stale, stays P1)
    awaiting_response --> potentially_missing : missingPersonService (> 2 hr stale, P2)
    potentially_missing --> verified_missing : Gov / Volunteer Verification

    need_help --> rescued : Zone/Floor Clearance or Rescue Update
    awaiting_response --> rescued : Zone/Floor Clearance or Rescue Update
    injured --> rescued : Zone/Floor Clearance (P0 Fix) or Rescue Update
    missing --> rescued : Zone/Floor Clearance or Rescue Update
    potentially_missing --> rescued : Zone/Floor Clearance or Rescue Update
    verified_missing --> rescued : Zone/Floor Clearance (P0 Fix) or Rescue Update

    need_help --> safe : Direct Citizen Self-Confirmation (Mobile / 1-Tap SMS)
    awaiting_response --> safe : Direct Citizen Self-Confirmation
    missing --> safe : Direct Citizen Self-Confirmation

    injured --> deceased : Gov / Admin Update
    missing --> deceased : Gov / Admin Update

    safe --> [*] : PDPO Retention Purge (RETENTION_DAYS > 0)
    rescued --> [*] : PDPO Retention Purge (RETENTION_DAYS > 0)
    deceased --> [*] : PDPO Retention Purge (RETENTION_DAYS > 0)
```

### Intentional Semantic Distinction: Active Escalation vs. Passive Telecom Silence

| Engine | Target Signal | Thresholds | Semantics |
| :--- | :--- | :--- | :--- |
| **`missingPersonService`** (`services/missingPersonService.js`) | **Active distress report** (`need_help` → `awaiting_response` → `potentially_missing`) | **45 min** / **2 hr** (configurable via `NEED_HELP_THRESHOLD_MS`, `AWAITING_THRESHOLD_MS`) | Citizen explicitly requested help and stopped responding; requires faster escalation. |
| **`tspInferenceEngine`** (`services/tspInferenceEngine.js`) | **Passive cell-tower telemetry** (no direct report) | **1 hr** (`SILENT_THRESHOLD_MS`) / **2 hr** (`LONG_SILENT_THRESHOLD_MS`) | Normal phones naturally go idle between tower pings; 1 hr avoids false alarms, combined with the Mass-Outage Heuristic (≥ 5 devices on an `UP` tower with ≥ 70% silent > 1 hr → `UNRESPONSIVE` / `AREA_OUTAGE_SUSPECTED` rather than `HIGH_RISK_MISSING`). |

> **Phase 3 Alignment Shipped (`server/src/lib/reportStatus.js`):**
> 1. `batch-relay` & `quick-reply` normalize all ingress aliases via `normalizeStatus()` to the 9 canonical lowercase statuses (`UNRESPONSIVE` → `awaiting_response`, `MISSING` → `missing`, `SAFE` → `safe`, `DISTRESS`/`trapped` → `need_help`).
> 2. `tspInferenceEngine.js` classifies all 6 `DISTRESS_STATUSES` (including `awaiting_response` and `potentially_missing`) as `CONFIRMED_DISTRESS` (risk `100`).
> 3. `dangerZones.js` clears `[...DISTRESS_STATUSES, ...LEGACY_CLEARANCE_ALIASES]` (including `injured` and `verified_missing`, while retaining `'UNRESPONSIVE'`/`'MISSING'` for backward compatibility).

---

## 5. 2.5D Danger Grid Scoring & Reactivation Rules (`server/src/lib/geo.js` & `heatmapEngine.js`)

- **Shared 250m Grid Geometry (`server/src/lib/geo.js`):** `LAT_DEG_PER_250M = 0.25 / 111.32`, `LNG_DEG_PER_250M = 0.25 / (111.32 * cos(22.3°))`, and `getGridCell(lat, lng)` — imported one-way by `heatmapEngine.js`, `dangerZones.js`, and `reportStore.js` (P1-2 PDPO resolved-report coarsening) with zero circular requires.
- **Weighted Formula:** `danger_score = max(0, 10*C_distress + 5*C_missing + 8*C_proxy - 2*C_safe)`, with an active-distress floor (`danger_score >= 1` whenever `C_distress > 0`, shipped in `GAP-05`) so safe neighbors cannot zero out a tile containing a trapped victim.
- **Shipped Clearance & Reactivation State Machine (`evaluateTileState` in `heatmapEngine.js`, normalized via `toEpochMs()`):**
  - **`CLEARED` → New Distress (`latest_event_ms > cleared_at`):** Tile reverts to **`ACTIVE`** with **`reactivated: true`**. Older events (`<= cleared_at`) leave `CLEARED` and `danger_score: 0` untouched.
  - **`PARTIALLY_CLEARED` → New Distress:** Preserves accumulated `cleared_ranges: [{ floor_from, floor_to, cleared_at }]` (`cleared_at` as numeric epoch ms) and keeps status **`PARTIALLY_CLEARED`** with **`reactivated: true`**. If a distress report has a numeric `floor_num` inside any previously cleared `[floor_from, floor_to]` range with `event_ms > range.cleared_at`, emits **`reactivated_floors: number[]`**; a `null` `floor_num` sets `reactivated: true` without adding a false floor entry.
