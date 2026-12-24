# 01 — Project Charter, Stakeholder Profiles, and Concept of Operations (ConOps)

> **Standard Alignment:** ISO/IEC/IEEE 29148 (BRS / ConOps / SyRS Upstream Baseline).
> **Baseline Sync:** Reconstructed and validated against the frozen Phase 3 codebase (`35/35` Vitest suites, `221/221` tests, `18/18` `verify-reportsafe-invariants` checks) as of 2026-12-22.
> **Boundary Rule:** This package (`docs/requirements/01`–`04`) defines **What & Why** (objectives, actors, `SHALL` requirements, Planguage NFR budgets, PDPO data governance, and traceability). Technical **How** (C4 containers, MongoDB schemas/indexes, REST/Socket.IO payloads, ADRs) lives in [`docs/architecture/01`–`05`](../architecture/01-system-context-and-boundaries.md) and is cross-linked rather than duplicated.

---

## 1. Problem Statement & Hong Kong Operational Context

Hong Kong's ultra-dense vertical urban environment (40+ story residential estates), seasonal extreme weather (HKO Hurricane Signal No. 10, Black Rainstorm, Landslip, Tsunami, regional earthquakes), and cellular network congestion during disasters create four recurring emergency-coordination failures:
1. **Lost or Delayed Distress Signals:** Citizens trapped in basements or high-rise units lose internet connectivity or abandon hanging GPS spinners, losing critical rescue leads.
2. **Proxy Inflation & False Safety Confirmations:** Well-meaning relatives searching from outside the disaster zone double-count affected totals or prematurely mark unreachable loved ones as "safe."
3. **2D Spatial Blindness:** Flat map pins collapse dozens of victims stacked across different floors of a single Hong Kong estate into one unreadable cluster, preventing floor-by-floor search-and-rescue clearance.
4. **Privacy vs. Life-Safety Tension:** Public lookup rosters risk exposing residential addresses or HKIDs under the Hong Kong Personal Data (Privacy) Ordinance (Cap. 486, PDPO), while overly aggressive deletion during an active emergency risks erasing live rescue coordinates.

**Report Safe (報平安)** addresses these failures through a resilient, privacy-preserving citizen check-in, 2.5D vertical triage, passive telecom inference, and Community First Responder (CFR) coordination platform engineered to operate within Azure Cosmos DB for MongoDB v7.0's lifetime free tier (`1,000 RU/s`, 25 GB).

---

## 2. Measurable Business & Engineering Objectives (`OBJ-1`–`OBJ-5`)

| ID | Objective | Success Metric / Verification Target |
| :--- | :--- | :--- |
| **OBJ-1** | **Zero Lost Citizen Reports (3-Layer Resilience)** | 100% of mobile submissions write durably to local SQLite before network transmission; transient HTTP/network failures never drop queued reports; degraded-network SMS check-in loads in `< 2,048 B` (`802 B` measured baseline). |
| **OBJ-2** | **Uninflated, Prioritized Emergency Triage** | Official aggregate report volume strictly excludes Web family proxies (`exclude_web=true`) and deduplicates retries/relays by UUID; EOC rescue queues enforce monotonic P1–P4 triage priority and 2.5D floor-range clearance/reactivation. |
| **OBJ-3** | **High-Signal Situational Intelligence** | Multi-source fusion obeys deterministic precedence (`Direct Citizen / Rescuer > Family Proxy > Passive TSP`), suppresses cell-tower mass-outage false positives (`≥ 5` devices & `≥ 70%` silent `> 1h`), auto-triggers on official HKO extreme hazards when enabled, and surfaces three-horizon command-room intelligence (Present deduplicated area/people + audited roster, Past `crisis_snapshots` timeline & dynamics, and Future `+15m`/`+30m` deterministic 250 m spatiotemporal forecasts). |
| **OBJ-4** | **Hong Kong PDPO (Cap. 486) Compliance by Design** | Enforce DPP1 consent, DPP2 retention policy, DPP3 deterministic 500m privacy circles & residential CFR gating, DPP4 token hashing/masking, DPP5 visibility chips, and DPP6 crash-safe two-phase erasure with Section 59 active-vs-resolved coordinate split. |
| **OBJ-5** | **Free-Tier Cloud Sustainability & Phase 4 Readiness** | Sustain steady-state operations within Cosmos DB `1,000 RU/s` (target `≤ 600 RU/s` sustained analytical budget, 100% `.sort()` index coverage, `> 75%` idle `/gov` poll reduction in Phase 4) with zero regression on the `221`-test / `18`-invariant baseline. |

---

## 3. Stakeholder & User-Class Profiles (7 Conceptual Roles + 4 External Systems)

> *Architecture Mapping:* The 7 human/service roles below map onto 4 live backend auth tiers + `TSP_API_KEY` (see [`docs/architecture/04-invariants-adrs-and-compliance.md`](../architecture/04-invariants-adrs-and-compliance.md) §2 and `docs/requirements/03` §3).

| Role / External System | Primary Surface | Operational Goals & Boundaries |
| :--- | :--- | :--- |
| **R1. Citizen (Affected Person)** | Mobile App (`user_type: 'mobile'`) / 1-Tap SMS (`/r/:token`) | Receives blocking Disaster-Mode alerts when in-zone with adaptive 2×2 posture guidance; submits self-status (`safe`/`injured`/`need_help`), optional floor, and medical notes; submits authenticated bystander hazard signals (`bystander_app`); receives non-blocking `+15m` preemptive evacuation advisories; manages own profile, family links, and DPP6 erasure. Only actor permitted to confirm own `safe` status. |
| **R2. Family Member / Proxy** | Web Console (`user_type: 'web'`) | Searches public roster via deterministic 500m fuzzy circle; files proxy distress/missing reports (`safe` forbidden, browser GPS ignored); receives non-blocking `loved_one_alert` on mobile when linked relative is in-zone. |
| **R3. 999 / EOC Dispatcher** | Web `/gov` Console (`GOV_TOKEN`) | Monitors P1–P4 rescue queue, 250m/2.5D danger grid, and active CFR incidents; manually triggers/deactivates disasters; dispatches/resolves 999 CFR incidents. |
| **R4. Field Rescuer** | Web `/gov` Console (`GOV_TOKEN` — shared tier with R3) | Executes full-tile (`CLEARED`) or floor-range (`PARTIALLY_CLEARED`) rescue clearances with caller-supplied `rescuerId` logged to `audit_logs`. *(Per-operator OIDC separation logged as P2.)* |
| **R5. Community First Responder (CFR) & Vetted Volunteer** | Mobile App (CFR opt-in) / Web Moderation (`role ∈ ['volunteer','government']`) | Opted-in CFRs receive non-gating nearby 999 dispatches (residential `is_public=false` restricted strictly to Super-Admin-vetted `role='government'`); vetted volunteers moderate `shelters`, `safe_places`, and `missing_person_cases`. |
| **R6. Telecom Service Provider (TSP) Gateway** | REST Ingress (`/api/tsp/*`, `TSP_API_KEY`) | Pushes pseudonymized subscriber tower pings (`subscriber_token`) and tower `UP`/`DOWN` telemetry for passive inference. *(Tier B simulated ingress in FYP.)* |
| **R7. Super Administrator** | Web `/admin` Console (`role='super_admin'` + `ADMIN_IP_ALLOWLIST`) | Full audited CRUD, toggles `disaster_auto_trigger`, inspects `audit_logs`, and holds exclusive authority to view unmasked HKIDs and assign `volunteer`/`government` roles. |
| **EXT-1. HKO Open Data API** | Live HTTP Poll (`warnsum`, `qem`) | **Tier A Live Integration** (gated by `disaster_auto_trigger`, default `false`): triggers on `TC10`, `WRAINB`/`WL`, `WTSUNAMI`, and earthquake `≥ 6.0` within `200 km`. |
| **EXT-2. 999 / CAD Webhook** | `POST /api/incidents` | Manual EOC trigger in Tier A; optional `ENABLE_MOCK_999_FEED` local generator in Tier B. |
| **EXT-3. Azure Notification Hubs (FCM/APNs)** | Server Push Fan-out | Wakes closed native EAS dev/prod builds; gracefully no-ops when unconfigured or running in Expo Go 58. |
| **EXT-4. SMS Gateway (OTP & `/r/:token` Delivery)** | Outbound SMS | **Tier B Stub:** OTP echoes `dev_code` when `OTP_ENABLED=true`; `/r/:token` uses stateless regex tokens until production HMAC-signed nonces are wired. |

---

## 4. End-to-End Operational Scenarios (ConOps)

1. **Scenario A — Extreme Hazard Activation & Mobile Disaster-Mode Gate:** HKO issues `TC10` (when `disaster_auto_trigger=true`) or EOC triggers a disaster → server deduplicates (`30 km` same-type + partial-unique index), pushes `disaster_alert` exclusively to in-zone `mobile` sockets + Azure NH handles, and cascades `loved_one_alert` to confirmed relatives *excluding* handles already alerted directly (`directTokens`). Mobile UI enforces strict alert precedence: **`DisasterModeScreen` (blocking gate) > `IncidentResponseScreen` (non-gating CFR) > `LovedOneBanner` (non-blocking)**. A single citizen submission calls `acknowledgeAllInZone()`, clearing overlapping zones; `disaster_deactivated` immediately dismisses the gate.
2. **Scenario B — Degraded Connectivity & 3-Layer Citizen Reporting:** Citizen submits distress → Layer 0 writes durably to SQLite `outbox` before network attempt (GPS resolves with 8s timeout → last-known → HK-centre fallback so submission never hangs) → Layer 1 attempts HTTPS (`POST /api/reports`) → Layer 2 queues/relays via peer mesh (`POST /api/reports/batch-relay`, 72h TTL) → Layer 3 offers `< 2 KB` 1-Tap SMS (`/r/:token`) when cellular data collapses.
3. **Scenario C — 2.5D Vertical Triage, Clearance & Reactivation:** EOC monitors P1–P4 rescue queue and 250m/2.5D danger grid → Field Rescuer clears floors `1–15` (`PARTIALLY_CLEARED`, accumulating `cleared_ranges`) → new distress on `12/F` triggers `reactivated: true` and `reactivated_floors: [12]` → full-tile clearance sets `CLEARED` (`danger_score = 0`), while post-clearance distress reverts the tile to `ACTIVE`.
4. **Scenario D — Supplemental 999 CFR Dispatch & Family Proxy Search:** EOC dispatches a cardiac arrest (`POST /api/incidents`, `150 m` dedupe) → matched opted-in CPR responders within their chosen radius receive a non-gating alert + nearest 5 AEDs + live co-responder roster (residential `is_public=false` restricted to `role='government'`). Concurrently, relatives search via Web (`/api/reports/search`), seeing masked phones and deterministic 500m privacy circles with no exact center pin.
5. **Scenario E — Sudden Unannounced Crisis (t=0 Frontline Fusion & Dynamic 2×2 Quadrant Classification):** When an unannounced Hong Kong crisis occurs (e.g., high-rise fire, maritime collision, major bus crash, sudden collapse) without prior HKO warning, frontline signals (`999_call`, `cfats_fire`, `tsp_anomaly`, `traffic_ais`, `social_sensor`, `bystander_app`) are fused across 3×3 250 m grid neighborhoods in a 3-minute sliding window (`WATCH` → dual-source `PENDING_CONFIRM` → extreme-threshold `AUTO_ACTIVATED`). Once active, the disaster is continuously classified into a cause-agnostic **2×2 Dynamic Crisis Quadrant** (**Axis A:** Immediate Life Threat `true`/`false` × **Axis B:** Connectivity `ONLINE`/`DEGRADED_OFFLINE` → `CASE_1`–`CASE_4`), with conservative safe defaults, asymmetric anti-flapping hysteresis, and per-axis commander overrides with live drift alerting in the `/gov` console.
6. **Scenario F — Three-Horizon Control Room Intelligence (Present, Past Timeline & Future +15m/+30m Forecast):** Once a crisis is active, the `/gov` 4-tab sidebar (`Ops | Present | Timeline | Forecast`) gives commanders three synchronized time horizons: **Present** (deduplicated per-person headcount with zero double-counting, 250 m operational Area Breakdown including `BLIND_ZONE` warnings, and PDPO-audited P1–P4 roster drill-down), **Past** (3-minute `crisis_snapshots` timeline scrubber and mutually exclusive crisis-dynamics telemetry distinguishing `INTENSIFYING_IN_PLACE` high-rise escalation from `EXPANDING`, `MIGRATING`, `CONTRACTING`, and `STABILIZING`), and **Future** (deterministic 250 m cosine-weighted spatiotemporal diffusion at `+15m` / `+30m` flagging emerging high-risk cells, honest exposed-population counts, confidence bands, and preemptive unit-staging recommendations).
7. **Scenario G — Citizen-Facing Mobile Parity (Phase 1–3 Zero-Leakage Loop):** Without ever joining `'gov'` or receiving internal telemetry (`override_drift`, `breakdown`, `WATCH`/`PENDING_CONFIRM` queues, or other citizens' PII), the mobile app closes the citizen loop across all three phases: (1) authenticated citizens can report an unannounced hazard in 1–2 taps (`bystander_app`, real GPS required, 10-minute-TTL `signal_outbox` flushed strictly after emergency `outbox`, 60 s cooldown) to feed `/gov` `WATCH` without auto-triggering; (2) `DisasterModeScreen` adapts its calm guidance and optional floor/hazard chips in real time to sanitized `public_posture` (`CASE_1`–`CASE_4`) plus local offline status; and (3) citizens inside or within `100 m` of a `MEDIUM`/`HIGH`-confidence `+15m` emerging 250 m cell see a non-blocking, auto-expiring preemptive evacuation banner with a safe movement direction and 1-tap shelter navigation.

---

## 5. System Scope Fence (Capability Maturity Boundaries)

* **In-Scope (Tier A — Production-Hardened Core):** 4-tier Auth/RBAC + token rotation/reuse revocation, Mobile Disaster-Mode Gate, SQLite outbox durability, Web proxy restrictions & deterministic 500m privacy jitter, `< 2 KB` Express `/r/:token`, 45m/2h missing-person escalation, P1–P4 triage, live HKO `warnsum`/`qem` polling (opt-in), 250m/2.5D heatmap + clearance/reactivation, CFR dispatch & residential privacy gate, PDPO two-phase erasure + Section 59 active/resolved split, Redis adapter/rate-limiter/leader-lock.
* **Simulated Transport / Ingress (Tier B — Explicitly Disclosed):** `MockMeshTransport` / `BonjourMeshTransport` (2D payload without `floor_num`), `valid_sig` mesh signature bypass without device PKI, simulated TSP telemetry injection, stateless regex `/r/:token` tokens, `OTP_ENABLED=false` / `HKID_STRICT=false` dev defaults & `dev_code` OTP stub, `ENABLE_MOCK_999_FEED` local generator, Expo Go 58 local-notification fallback.
* **Demo & Viva Sandbox (Tier C — Strict Kill-Switch):** `/api/admin/demo/*` (`DEMO_MODE=true`) and Web `/demo` (`VITE_DEMO_MODE=true`). Strictly forbidden on any database holding real citizen PII.
* **Out of Scope:** Direct FSD 999 CAD bi-directional integration, native BLE/WiFi-Direct radio stack & device PKI provisioning, paid Azure Cosmos DB provisioned throughput, third-party commercial SMS gateway billing, and automated citizen-facing drone/routing hardware.

---

## 6. Phase 4 Exit Criteria (Frontend UI & 2.5D/3D Map Overhaul)

Before Phase 4 is accepted as complete, all four gates MUST pass (kept **rendering-engine agnostic**; map library selection belongs to Phase 4 `/sharpen`):
1. **2.5D/3D Visual Semantics Gate:** The `/gov` map MUST distinctly render `ACTIVE`, `PARTIALLY_CLEARED` (using `cleared_ranges` with numeric epoch-ms `cleared_at`), `CLEARED` (via `?include_cleared=true`), `reactivated: true` / `reactivated_floors[]`, and `source_counts` provenance tooltips regardless of rendering engine.
2. **Triage, Labeling, Privacy & Isolation Gate:** `/gov` MUST surface P1–P4 triage records independently of heatmap `danger_score` and label **"Non-Web Reports"** vs. **"Deduplicated Citizens"** clearly; public `/search` MUST render only a 500m privacy circle with no exact center pin; Express `< 2,048 B` `/r/:token` MUST remain authoritative (do not expand `QuickReplyView.vue`); `/demo` MUST remain gated by `VITE_DEMO_MODE === 'true'`.
3. **Cosmos RU Consolidation Gate (`P1-3`):** Idle `/gov` request rate MUST drop by **> 75%** from the `28 req/min/tab` baseline (eliminating duplicate `1000 km` `getRescueView` calls and 15s `500 km` shelter polling), verified via browser Network tab or `/api/metrics`.
4. **Offline Viva Demo Resilience Gate:** The map UI MUST degrade gracefully (local style fallback or vector grid outline) if viva-room Wi-Fi blocks external basemap tile servers.
