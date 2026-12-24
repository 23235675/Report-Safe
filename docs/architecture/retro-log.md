# Retrospective Log — Architecture Baseline Reconstruction

## Phase 1 & 2 Baseline Closure

**Date:** 2026-12-22  
**Baseline Package:** `docs/architecture/01-system-context-and-boundaries.md` through `05-simulation-boundaries-and-debt.md`  
**Verification Gate:** `npm test` — **30/30 Vitest suites passed, 202/202 tests passed (0 failures)** against isolated `reportsafe_test` DB. Zero application source files or tests were modified during Phases 1–2.

---

### 1. Cross-File Consistency Audit Results

All 5 baseline documents were audited against each other and directly against live source code:

| Audit Dimension | Result | Evidence |
| :--- | :---: | :--- |
| **MongoDB / Cosmos Index Names** | **PASS (64/64)** | Automated regex diff against `server/src/db/setup.js` confirmed all 64 referenced `idx_*` names match verbatim; the only 2 uncreated names (`idx_danger_grid_id`, `idx_tsp_inferred_risk`) are explicitly flagged as **P0-2** in `02` and `05`. |
| **Canonical 9-Status Enum** | **PASS** | All 5 files reference the identical 9 lowercase statuses (`need_help`, `awaiting_response`, `injured`, `potentially_missing`, `missing`, `verified_missing`, `safe`, `rescued`, `deceased`) and identical P1–P4 triage monotonicity. |
| **Naming Discipline (`Tier A/B/C` vs. `P0/P1/P2`)** | **PASS** | `Tier A/B/C` is used strictly for capability maturity (`03`, `05`); `P0/P1/P2` is used strictly for engineering remediation priority (`01`–`05`); RBAC levels (`04`) use numbered tiers (`Tier 1–4`) with no overlap. |
| **Socket.IO Events & Client Parity** | **PASS** | All 9 canonical events (`register` + 8 server→client events) match `server/src/lib/socketEvents.js`, with Mobile's missing `disaster_deactivated` and `missing_alert` listeners consistently tracked as **P1-1**. |
| **2.5D/3D Heatmap Extension Contract** | **PASS** | `?include_cleared=true`, `source_counts`, `cleared_ranges`, `reactivated`, and `reactivated_floors[]` match identically across `02`, `03`, and `05` (`P0-3`). |

---

### 2. Key Architectural Defects Uncovered Directly From Code

Deleting stale documentation and auditing raw source truth surfaced **6 concrete defects** that would otherwise have silently carried into the UI and 2.5D/3D map overhaul:

1. **High-Risk Status Misclassification in TSP Inference (`P0-1`)** — `server/src/services/tspInferenceEngine.js:116` omits `awaiting_response` and `potentially_missing`, causing escalated distress reports to fall into `LIKELY_SAFE` (`riskScore: 20`).
2. **Incomplete Zone Clearance Filter (`P0-1`)** — `server/src/routes/dangerZones.js:58` filters legacy uppercase `'UNRESPONSIVE'`/`'MISSING'` while omitting canonical `injured` and `verified_missing`.
3. **Non-Canonical Status Ingress on Mesh Relay (`P0-1`)** — `server/src/routes/reports.js:188` lowercases `'UNRESPONSIVE'` into `'unresponsive'`, which is absent from `reportStore.js`'s canonical 9-status enum.
4. **Missing Cosmos DB Indexes (`P0-2`)** — `danger_grid_cache.grid_id` has no unique index (causing 15-second collection scans during `heatmapEngine` upserts), and `tsp_inferred_states.risk_score` has no index (triggering Cosmos DB Order-By 500 on `admin/demo.js:87`).
5. **Cosmos 1,000 RU/s Fan-Out Bottleneck (`P1-3`)** — `web/src/views/GovView.vue:393-405, 523` polls 6 endpoints every 15 seconds per tab, including duplicate local + `1000 km` `getRescueView` calls and repeated `500 km` shelter fetches.
6. **Mobile Socket Parity & PDPO High-Rise Erasure Gap (`P1-1`, `P1-2`)** — `mobile/src/context/DisasterModeContext.tsx` does not subscribe to `disaster_deactivated` (delaying Disaster-Mode Gate exit), and `eraseUserData()` retains exact `lat`/`lng` + `floor_num` on resolved reports (vertical-housing re-identification risk in Hong Kong).

---

### 3. Baseline Freeze Confirmation & Phase 3 Readiness

- **Status:** **FROZEN & READY FOR PHASE 3.**
- **Entry Gate for Phase 3:**
  1. Build deterministic invariant checks (`verify-reportsafe-invariants`) covering Cosmos `.sort()` → `setup.js` index coverage, canonical 9-status enum parity, RBAC middleware wiring, and `DEMO_MODE` isolation.
  2. Execute **P0-1, P0-2, P0-3** using strict Red-Green-Refactor TDD (extending `tests/batchRelay.test.js`, `tests/tspInferenceEngine.test.js`, `tests/zoneClearance.test.js`, `tests/heatmapEngine.test.js`, and `tests/hkScenarioAndDemo.test.js`) while keeping all 202 existing tests green.
  3. Execute **P1-1, P1-2, P1-3** (Mobile `disaster_deactivated` listener, PDPO Section 59 active-vs-resolved erasure split, and `/gov` RU consolidation) ahead of the MapLibre GL JS + Deck.gl UI overhaul.

---

### 4. Prompt, Environment & Workflow Lessons for Phase 3

- **Mechanical Checks Over Prose Rules (Automated Guardrails):** Every defect found in Phases 1–2 (unindexed `.sort()`, enum drift across 3 files, missing Socket.IO listeners) is *mechanically detectable*. Phase 3 should codify these into `verify-reportsafe-invariants` (Vitest/Node script) rather than relying on prose reminders in docs.
- **Keep Navigation Pointers Compact:** Future implementation agents should read `docs/architecture/02-canonical-data-model.md` and `05-simulation-boundaries-and-debt.md` first as a compact index into `server/src/lib/zodSchemas.js`, `server/src/db/setup.js`, and `server/src/lib/socketEvents.js`—avoiding broad full-repo greps.
- **Test Execution Environment Note (Information Access):** Running `npm test` requires loopback TCP access to local MongoDB (`127.0.0.1:27017`, `reportsafe_test` DB) and optional Redis (`6379`). Inside sandboxed runs, loopback TCP fails with `EPERM`; Phase 3 TDD runs should expect `npm test` to require unsandboxed loopback access once confirmed.
- **Separate Discovery From Mutation:** Running read-only audits (`npm test`, `.sort()` vs. `setup.js`, enum cross-checks) *before* `/grilling` prevented speculative design debates and turned every decision into a concrete, low-risk P0/P1/P2 work item.


---

## Phase 3 Closure (Backend & Contract Freeze)

**Date:** 2026-12-22  
**Verification Skill:** `.agents/skills/verify-reportsafe-invariants/` (`run-all.sh --live`)  
**Final Gate Results (Isolated Local MongoDB `reportsafe_test`, Evidence: `/tmp/reportsafe-verify-evidence/p1-2-final`):**
- **Doctor:** PASS (5/5 — local `mongodb://localhost:27017`, `reportsafe_test` isolation confirmed)
- **`npm test`:** PASS — **35/35 test files passed, 221/221 tests passed (0 failures)** (+5 new test files, +19 new tests)
- **`npm run lint`:** PASS — **0 errors / 0 warnings** (`--max-warnings 0`)
- **`npm run build:web`:** PASS
- **`cd mobile && npx tsc --noEmit`:** PASS — **0 TypeScript errors**
- **Static & Contract Invariants (`verify-invariants.mjs`):** PASS — **18/18 passed, 0 failed** (35/35 Cosmos `.sort()` index coverage; `web/src/views/` **11/11** SHA-256 unchanged)
- **Live HTTP Probes (`PORT=3199`):** PASS — `/api/ready`=`200`, `/r/:token`=`802 B` (`< 2048 B`), `/api/admin/demo/state`=`403`, `/api/reports/stats`=`200`

### 1. Completed Phase 3 Work Items

| Item | Summary | Key Files |
| :--- | :--- | :--- |
| **P0-2** | Added `{ risk_score: -1 }` (`idx_tsp_inferred_risk`) on `tsp_inferred_states` and best-effort unique `{ grid_id: 1 }` (`idx_danger_grid_id`) on `danger_grid_cache`. | `server/src/db/setup.js`, `tests/cosmosIndexes.test.js` |
| **P0-1** | Extracted canonical 9-status helper (`reportStatus.js`) and wired `zodSchemas.js`, `reports.js` (`batch-relay`), `quickReply.js`, `tspInferenceEngine.js`, and `dangerZones.js`. | `server/src/lib/reportStatus.js`, `tests/reportStatus.test.js`, `tests/batchRelay.test.js`, `tests/tspInferenceEngine.test.js`, `tests/zoneClearance.test.js` |
| **P0-3** | Moved 250m grid constants & `getGridCell` to `geo.js`; implemented pure `evaluateTileState` with epoch-ms normalization, `CLEARED`/`PARTIALLY_CLEARED` reactivation, `cleared_ranges` accumulation, `reactivated_floors`, `source_counts`, and `?include_cleared=true`. | `server/src/lib/geo.js`, `server/src/lib/zodSchemas.js`, `server/src/services/heatmapEngine.js`, `server/src/routes/dangerZones.js`, `tests/heatmapReactivation.test.js` |
| **P1-1** | Extracted pure TS `disasterModeHelpers.ts` (zero `react-native`/`expo` imports) and subscribed `DisasterModeContext.tsx` to `disaster_deactivated` and non-blocking `missing_alert`. | `mobile/src/context/disasterModeHelpers.ts`, `mobile/src/context/DisasterModeContext.tsx`, `mobile/src/context/disasterModeHelpers.test.ts` |
| **P1-2** | Split `eraseUserData` Phase 1a: active distress retains exact `lat`/`lng` & `floor`/`floor_num` (PDPO s.59); resolved reports (`safe`/`rescued`/`deceased`) strip `floor`/`floor_num` and coarsen numeric coords to the 250m grid center via `geo.getGridCell`. | `server/src/services/reportStore.js`, `tests/pdpoErasureSplit.test.js` |

### 2. Coverage & Deployment Edge-Case Notes

- **Test coverage spot-check:** `tests/pdpoErasureSplit.test.js` covers null coords (`lat: null, lng: null`), zero-report users, active-vs-resolved split across `need_help`/`safe`/`rescued`/`deceased`, and post-erasure `getStats()`/`updateHeatmap()` execution without `NaN`; `tests/heatmapReactivation.test.js` covers ISO-vs-epoch-ms normalization, `CLEARED` & `PARTIALLY_CLEARED` reactivation, sequential `cleared_ranges`, and `PARTIALLY_CLEARED` with `floor_num: null`. Minor non-blocking notes: `RETENTION_DAYS` purge remains covered by existing `tests/phase3.test.js` & `tests/hardening.test.js` (not duplicated inside `pdpoErasureSplit.test.js`), and `pdpoErasureSplit.test.js` checks `updateHeatmap()` resolves cleanly without explicitly asserting `Number.isFinite(tile.danger_score)` on the resulting tile.
- **Timestamp contract locked (`03-client-contracts.md`):** DB top-level `danger_grid_cache.cleared_at` is an ISO-8601 string (`string | null`, not emitted in `GET /api/zones/heatmap` items), whereas `cleared_ranges[].cleared_at` is strictly numeric epoch ms (`number`).
- **Existing DB deployment note (`idx_danger_grid_id`):** Because `idx_danger_grid_id` uses a best-effort `try/catch` to avoid blocking boot on legacy DBs with duplicate `grid_id` rows, operators deploying to an existing dev/Cosmos DB should check startup logs for `[db/setup] danger_grid_cache unique grid_id index skipped`.

### 3. Formal Freeze & Phase 4 Handoff

- **FROZEN FOR PHASE 4:** `server/**` and `mobile/**` are now **FROZEN** at this verified contract baseline. Phase 4 work (`web/src/**` UI & 2.5D/3D MapLibre + Deck.gl overhaul, plus **P1-3** `/gov` polling & duplicate `getRescueView` consolidation) MUST treat the REST/Socket.IO contracts in `docs/architecture/03-client-contracts.md` as immutable unless an explicit contract amendment is approved.
- **Mandatory Phase 4 Entry Step:** Before editing any file under `web/src/views/`, run `/maintain-verification-skill` on `verify-reportsafe-invariants` to intentionally lift/replace the Phase 3 `web/src/views/` SHA-256 freeze check (and add Phase 4 frontend/MapLibre checks).

### 4. Phase 3 Lessons for Minimal `CLAUDE.md` (At Phase 4 Closure)

1. **One-way dependency layering:** Shared pure helpers belong in leaf modules (`server/src/lib/geo.js`, `server/src/lib/reportStatus.js`) and pure TS helpers for mobile Vitest belong in zero-RN-import modules (`mobile/src/context/disasterModeHelpers.ts`) so both Node Vitest and `cd mobile && npx tsc --noEmit` stay fast and circular-free.
2. **Mechanical verification beats prose:** Running `verify-reportsafe-invariants` (`run-all.sh --live`) after every single TDD item caught the exact pre-P0-2 Cosmos index gaps on day one and kept 18/18 invariants + 0 lint warnings + 0 mobile `tsc` errors continuously green with zero manual policing.
3. **Response-key casing check before writing HTTP tests:** `DELETE /api/users/:id` returns camelCase `data.reportsScrubbed` (directly from `reportStore.eraseUserData`), whereas most other endpoints use snake_case — checking the router return line before writing the HTTP assertion avoids a wasted red cycle.
4. **Loopback TCP & sandbox note:** `run-all.sh --live` and `npm test` require loopback access to local `127.0.0.1:27017` (`reportsafe_test`) and ephemeral ports (`PORT=3199`), while `verify-invariants.mjs` alone is 100% offline/read-only and runs in <100 ms.


---

## Pre-Phase 4 Requirements & Micro-Patch Closure

**Date:** 2026-12-22  
**Upstream Requirements Package:** `docs/requirements/01-project-charter-and-conops.md` through `04-traceability-and-gap-register.md` (ISO/IEC/IEEE 29148 Clause 5.2.5 `SHALL` rules, Planguage NFR budgets, 10-Domain X-Ray Grilling Q1–Q25)  
**Final Gate Results (Isolated Local MongoDB `reportsafe_test`, Evidence: `/tmp/reportsafe-verify-evidence/rs-20261222-175721`):**
- **Doctor:** PASS (isolated local `mongodb://localhost:27017`, `reportsafe_test`)
- **`npm test`:** PASS — **35/35 test files passed, 225/225 tests passed (0 failures)** (+4 new TDD tests)
- **`npm run lint`:** PASS — **0 errors / 0 warnings** (`--max-warnings 0`)
- **`npm run build:web`:** PASS
- **`cd mobile && npx tsc --noEmit`:** PASS — **0 TypeScript errors**
- **Static, Contract & RTM Invariants (`verify-invariants.mjs`):** PASS — **20/20 passed, 0 failed** (`36/36` Cosmos `.sort()` index coverage; `web/src/views/` `11/11` SHA-256 unchanged; `rtm/requirements-links-valid` `97/97` paths valid; `rtm/tier-a-traceability-coverage` `9/9` OBJ rows verified with 0 orphans)
- **Live HTTP Probes (`PORT=3199`):** PASS — `/api/ready=200`, `/r/:token=802 B (<2048 B)`, `/api/admin/demo/state=403`, `/api/reports/stats=200`

### Completed Pre-Phase 4 Work Items
1. **Life-Safety & Semantic Micro-Patches (Red → Green TDD):**
   - **`GAP-05` (`heatmapEngine.js`):** Enforced active-distress floor `danger_score >= 1` whenever `C_distress > 0` so safe neighbors cannot zero out a tile containing a trapped victim (`tests/heatmapEngine.test.js` +2 tests).
   - **`GAP-06` (`tspInferenceEngine.js`):** Mapped direct `deceased` reports to terminal `CONFIRMED_DECEASED` (`risk_score: 0`, `confidence_score: 100`), ignored by heatmap danger/safe counters (`tests/tspInferenceEngine.test.js` +1 test).
   - **`GAP-14` (`reportStore.js`):** Priority-first `getRescueView` scanning (`DISTRESS_STATUSES` + `LEGACY_CLEARANCE_ALIASES` up to `cap <= GEO_SCAN_CAP` first, then non-distress fill), preserving `.limit(GEO_SCAN_CAP)` and `idx_reports_updated` (`tests/reportStore.test.js` +1 test).
2. **Architecture Doc Errata & Sync (`ERR-01`, `ERR-02`):**
   - Corrected `docs/architecture/03-client-contracts.md` and `05-simulation-boundaries-and-debt.md` to reflect `requireTspKey` (`TSP_API_KEY`, dev fail-open when unset).
   - Corrected `docs/architecture/01-system-context-and-boundaries.md` and `05-simulation-boundaries-and-debt.md` to reflect live Tier A HKO `warnsum`/`qem` polling in `triggerEngine.js` (gated by `disaster_auto_trigger`, default `false`).
3. **Mechanical RTM Verification (Pillar 5):**
   - Extended `.agents/skills/verify-reportsafe-invariants/scripts/verify-invariants.mjs` and `SKILL.md` with `rtm/requirements-links-valid` and `rtm/tier-a-traceability-coverage`.

### Phase 4 Checkpoint Readiness
- Repository is **READY FOR PRE-PHASE 4 CHECKPOINT COMMIT**.
- Next chat (Phase 4): run `/sharpen` on Phase 4 UI & 2.5D/3D map engine selection against the rendering-engine-agnostic gates in `docs/requirements/01` §6 & `02` `FR-6.1`–`6.3`, and run `/maintain-verification-skill` on `verify-reportsafe-invariants` before lifting the `web/src/views/` SHA-256 freeze.
