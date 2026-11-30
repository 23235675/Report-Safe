# readbeforecode.md — AI 代理人與開發者最高權威上下文

本文件為 **Report Safe（報平安）** 的內部架構地圖、開發紅線與 AI 協作協議。所有人類工程師與 AI Agent 在修改任何程式碼前**必須先完整閱讀本文件**，以確保擴充方式與現有架構完全一致，絕不破壞核心紅線。
（使用者安裝說明請見 `README.md`；三層架構詳細交接背景請見 `docs/UPGRADE_HANDOFF_PLAN.md`。）

> **核心不變量（Core Invariants）：**
> 1. **市民的求救或報平安紀錄永不遺失**：先寫入本地持久化儲存（SQLite / LocalStorage），網路恢復瞬間自動補傳。
> 2. **官方災難數據不可偽造或重複計算**：嚴格隔離 Mobile（緊急自報）與 Web（親友代報／999 控制中心）權限，並以三層架構融合數據。

---

## 1. 專案定位與技術棧（npm workspaces）

本系統已從單純的報平安 App，升級為 **B2B / B2G 電訊商（TSP）整合智能與 999 救援分流引擎**，核心商業價值為「三層遞進式災難數據收集與救援閉環演算法」。

* **`server/`**：Node.js 20 (CommonJS) + Express 4 + Socket.IO 4 + Zod + MongoDB 7 Driver（正式環境為 Azure Cosmos DB for MongoDB RU API v7.0）+ Redis 7（可選）。負責 REST API、即時推播與背景引擎。
* **`web/`**：Vue 3 + Vue Router 4 + Vite 8 + Leaflet（搭配 `leaflet.heat` 渲染 999 熱力圖）。負責 999 政府控制中心、親友代報、Super-Admin 後台與免安裝一鍵回覆頁（`/r/:token`）。正式環境打包至 `web/dist` 由後端直接託管。
* **`mobile/`**：React Native + **Expo SDK 58 / Expo Go 58** + TypeScript（嚴格模式）+ `expo-sqlite`（離線 Outbox）。市民緊急回報路徑。
  * *套件規範*：安裝 Mobile 依賴一律使用 `npx expo install` 以確保相容 **Expo Go 58**；不可移除 `mobile/index.js` 頂部的 Hermes `DOMException` Polyfill。
* **`tests/`**：Vitest 後端測試套件（從根目錄執行）。Mobile 另有純邏輯單元測試於 `mobile/src`。

---

## 2. 三層架構與核心邏輯流（3-Layer Architecture）

系統由上而下覆蓋、由下而上兜底，並由 **999 緊急控制中心** 融合三層數據為單一真實來源（Single Source of Truth）：

1. **第一層：App 主動回報與親友連動（已完成基礎）**
   * 市民手機進入災區觸發全螢幕 Disaster-Mode Gate 與推播，自報 `safe` / `injured` / `need_help`（寫入 `outbox.db` 防斷網遺失）。
   * 系統透過 `account_links` 推播 `loved_one_alert` 給綁定親友；親友致電失聯後可透過 App/Web 提交代報（**禁止代報 `safe`**）。
2. **第二層：電訊商（TSP）與核心演算法層（Sprint 1–2 核心目標）**
   * **演算法 A（被動－主動狀態推斷引擎）**：結合 TSP 去識別化被動訊號（通話、數據、基地台切換移動、撥打 999、訊號異常中斷）進行信心加權狀態推斷（`CONFIRMED_SAFE`、`CONFIRMED_DISTRESS`、`ACTIVE_EMERGENCY`、`LIKELY_SAFE`、`UNRESPONSIVE`、`HIGH_RISK_MISSING`）。**若整座基地台 `tower_status === 'DOWN'`，必須標記該區為通訊盲區，不可誤判數千人個別失蹤。**
   * **演算法 B（動態高危區域熱力圖）**：將災區切分為 250m × 250m 空間網格（`ngeohash`），定期計算危險指數：
     `D_i = w1(求救密度) + w2(異常斷線率) + w3(999撥打激增率) - w4(活躍移動率)`
   * **演算法 C（免安裝一鍵短訊觸達）**：TSP 發送含短時效 Token 的優先短訊（`/r/:token`），開啟免登入、極輕量（<50KB）三按鈕網頁，點擊時透過瀏覽器 GPS / AML 升級定位精度。
3. **第三層：離線近場中繼與前線救援員核銷（Sprint 3 極端環境兜底）**
   * **離線群組中繼**：透過 `IMeshTransport`（BLE + MultipeerConnectivity / Wi-Fi Direct）收集 <200 bytes 加密報平安封包；任一手機連網即透過 `POST /api/reports/batch-relay` 批量上傳。
   * **前線救援員核銷**：救援人員（`role: 'government'`）抵達熱力圖紅區若確認現場安全，透過 `POST /api/zones/:tileId/clear` 將該區核銷為安全並降級失蹤紀錄。

**數據覆寫優先權（嚴格遵守）：**
`前線救援員核銷 / 市民本人主動回報（App、一鍵短訊、藍牙中繼）` > `親友代報` > `TSP 被動演算法推斷`
（被動推斷**絕對不可**覆蓋已確認的 `CONFIRMED_SAFE` 或 `CONFIRMED_DISTRESS`。）

---

## 3. 後端啟動生命週期與模組地圖（`server/src/`）

**啟動流程（`server/src/index.js` → `bootstrap()`）：**
1. 相對路徑載入 `server/.env` → 連接 Redis（未設定則優雅降級為單機模式）。
2. `db/setup.js` 連接 MongoDB 並建立集合與索引（**不設獨立集合吞吐量**）→ 空庫時執行 `db/seed.js` 並從環境變數建立 Super Admin（`db/seedAdmin.js`）。
3. Express 中介軟體鏈：`securityHeaders` → `cors` → `requestLogger` → `json(2mb)` → `/api` 限流。
4. 啟動 HTTP + Socket.IO（有 Redis 時啟用 Redis Adapter）。
5. 健康檢查端點：`/api/live` (200) · `/api/ready` (Mongo/Redis 斷線回 503) · `/api/metrics` · `/api/health`。
6. 掛載各資源 Router → 託管 `web/dist` → 最後掛載統一 `errorHandler`。
7. 啟動背景引擎（皆須包在 `runIfLeader()`）：`triggerEngine`（災難）· `incidentEngine`（CFR 999）· `missingPersonService`（失蹤升級／推斷）· `retentionService`（PDPO 清除）。
8. 收到 `SIGTERM/SIGINT` 執行優雅關機：停止計時器 → 排空 HTTP → 關閉 Mongo → 結束 Redis。

| 區域 | 檔案路徑 | 職責 |
| :--- | :--- | :--- |
| 入口 | `src/index.js` | 啟動生命週期、中介軟體、路由掛載、優雅關機 |
| 資料庫 | `src/db/{mongo,setup,seed,seedAdmin,reset}.js` | 連線（`getDb()`、`collection()`）、索引、種子資料 |
| 資料存取 | `src/services/reportStore.js` | 報告／用戶／關聯查詢、統計、PDPO 兩階段抹除 |
| 即時通訊 | `src/services/realtimeService.js` | Socket.IO 初始化、房間與定位推播、統計計時器 |
| 背景引擎 | `src/services/{triggerEngine,incidentEngine,missingPersonService,retentionService}.js` | 災難觸發、CFR 派單、狀態推斷升級、資料清除 |
| 路由 | `src/routes/*.js` + `src/routes/admin/*` | 每個資源對應一支 `createXRouter(io?)` 工廠函式 |
| 共用函式庫 | `src/lib/{authGuard,zodSchemas,rateLimit,httpSecurity,logger,errorHandler,geo,audit,otpService,pushService,redisClient,leaderLock,mongoMap}.js` | 驗證、認證、限流、資安標頭、日誌、地理計算、推播、Leader Lock |

---

## 4. 開發慣例（Conventions — 嚴格遵守，勿自創風格）

* **Router Factory**：一律使用 `module.exports = function createXRouter(io) { ... return router }`，掛載於 `index.js` 的 `/api/<resource>`。
* **邊界驗證**：所有請求 Body/Query 必須透過 `lib/zodSchemas.js` 驗證（`Schema.safeParse()` 失敗回 `400`），禁止在路由內手寫零散驗證。
* **L7 標準回應格式**：成功回傳 `{ ok: true, data, meta? }`；錯誤回傳 `{ error, code?, details? }`。
* **禁止回傳原始 Mongo 文件**：必經 `mapId`、`fromDoc`（移除 `name_lower`）、`publicUser`（移除 `*_hash`、遮罩 HKID）過濾。**切勿「整理」或刪除這些解構忽略（destructure-to-omit）函式**，它們是防資安外洩的承重牆。
* **日誌**：請求與引擎路徑一律使用 `lib/logger`（`logger.info('event_name', {...})`），禁止新增 `console.*`（`console` 僅限 `db/` CLI 腳本使用）。
* **地理查詢**：一律使用 `lib/geo.js` + `reportStore.js` 的 `boxFilter`（索引邊界框預篩 → Haversine 精算）並加上 `.limit(GEO_SCAN_CAP)`，禁止使用 `$near` 或 `2dsphere`。

---

## 5. 核心 API 與認證模型

**三條獨立認證路徑（集中於 `lib/authGuard.js`）：**
1. **市民 Token**：短期 Bearer Access Token + 長期輪換 Refresh Token（資料庫僅存 SHA-256 Hash；偵測到重放立即作廢整條 Token Family；Web 端 Access 僅存記憶體、Refresh 走 `HttpOnly` + `SameSite=Strict` Cookie）。
2. **政府 / 999（Gov）**：靜態 `GOV_TOKEN`（Timing-safe 比對；正式環境未換預設值會警告）。
3. **Super Admin**：`super_admin` 角色、`scrypt` 密碼登入、由 `SUPER_ADMIN_*` 環境變數建立，所有異動皆寫入 `audit_logs`。

**核心端點速查：**
* `POST /api/users/register` · `POST /api/users/token/refresh` · `DELETE /api/users/:id`（PDPO 兩階段抹除）
* `POST /api/reports`（UUID 冪等 Upsert；獨立 User-keyed 限流）· `GET /api/reports/stats`（僅計 Mobile）· `GET /api/reports/rescue`（Gov 分流）
* `POST /api/disasters/trigger` · `POST /api/incidents`（CFR 999 派單）· `POST /api/admin/login` + `/api/admin/*`
* *(三層擴充規劃)* `POST /api/tsp/telemetry` · `POST /api/quick-reply/:token` · `GET /api/zones/heatmap` · `POST /api/reports/batch-relay` · `POST /api/zones/:tileId/clear`

---

## 6. Localhost 開發、測試與沙盒環境

**本地啟動：**
```bash
npm install
cp server/.env.example server/.env
npm run db:up                  # 啟動本地 Docker MongoDB 7
npm run db:reset -- --yes      # 建立索引與香港測試種子資料
npm run dev                    # 同時啟動 Backend (:3001) 與 Web (:5173)
cd mobile && npx expo start    # 使用 Expo Go 58 掃描啟動
```

**自動化品質閘門（任何修改完成前必跑）：**
* 後端測試：`npm test`（Vitest 循序執行 `fileParallelism: false` 於隔離的 `reportsafe_test` 資料庫，**絕不可指向雲端正式 DB**；Redis 未開時相關測試會自動略過）。
* 程式碼檢查：`npm run lint`
* 前端打包：`npm run build:web`
* 手機型別檢查：`cd mobile && npx tsc --noEmit`

**AI 獨立沙盒測試配置（`.env.test`）：**
* `MONGODB_DB=reportsafe_test`、`OTP_ENABLED=false`
* 專用測試憑證：`TSP_SIMULATOR_API_KEY`、`TEST_GOV_TOKEN`、`TEST_RESCUER_ACCOUNT`（`role: 'government'`）、`dev-bot@reportsafe.local`。
* TSP 模擬器腳本（Sprint 1 建立）：`npm run sim:tsp`（模擬災區內 1,000+ 名市民產生一鍵回覆、被動活動與斷線事件）。

---

## 7. 系統紅線（GUARDRAILS — 絕對不可破壞）

1. **Azure Cosmos DB 免費層（1,000 RU/s）鐵律**：帳號必須啟用 `--enable-free-tier true`，單一 DB 共享吞吐量且 `totalThroughputLimit = 1000`；`setup.js` 建立集合**絕不可指定獨立吞吐量**；`retryWrites: false` 必開；所有 `.sort()` 欄位必須有明確索引；禁止萬用字元索引（`$**`）；可選唯一欄位（如 `personal_id`）無值時必須省略而非設為 `null`。
2. **Proxy 信任層數**：`TRUST_PROXY_HOPS` 設為精確值（Azure App Service = `1`），不可無條件信任 `X-Forwarded-For`。
3. **限流與高可用**：全域 IP 限流採 Fail-Closed；`POST /api/reports` 採獨立 User-keyed Fail-Open 限流避免爆量餓死查詢。
4. **Web 僅限代報與控制中心**：Web 不可自報、不可回報 `safe`、不使用瀏覽器 GPS（免安裝一鍵短訊頁除外）、不計入官方受災統計。
5. **PDPO 合規**：註冊必傳 `privacy_consent === true`；HKID 永遠遮罩；`gender ('male' | 'female')` 為必填契約（修改 `UserRegisterSchema` 時必須同步更新 Mobile、Web、Seed 與測試）。
6. **優雅降級**：Redis、Azure Notification Hubs、OTP 與未來的 TSP Gateway 皆為可選整合，未設定環境變數時必須為無害 No-op，不可導致伺服器崩潰。

---

## 8. 暫緩處理之未來技術瓶頸（HOLD FOR FUTURE — 目前可先忽略，AI 需適時提醒）

以下兩項架構瓶頸**目前階段可先暫緩處理（不阻擋 Sprint 1–2 開發）**，但 AI Agent 在規劃或開發到對應功能時，**必須主動向開發者發出提醒**：

1. **[HOLD] Mobile 藍牙離線中繼（第三層）與 Expo Go 58 限制**：
   * *背景*：Expo Go 58 不包含自訂原生藍牙（BLE / MultipeerConnectivity）模組，且模擬器無藍牙硬體。
   * *提醒時機*：Sprint 1–2 維持使用 Expo Go 58 與 `MockMeshTransport.ts`；進入 **Sprint 3 實作真實藍牙中繼**時，提醒開發者切換為本地免費編譯的 **Expo Development Build（`npx expo prebuild`）** 並在實機測試。
2. **[HOLD] Azure Cosmos DB 免費層（1,000 RU/s）與高頻 TSP 串流寫入**：
   * *背景*：1,000 RU/s 每秒僅能承受約 100–200 次寫入，若未來大規模電訊商數據逐筆直寫 DB 會觸發 `429` 限流。
   * *提醒時機*：進入 **大規模壓測或正式上線**前，提醒開發者將 `POST /api/tsp/telemetry` 升級為 **Node.js 記憶體緩衝（Map 去重）+ 每 5–10 秒 `bulkWrite` 批次寫入**，只將聚合後的網格結果寫入 `danger_grid_tiles`。

---

## 9. 三階段 AI 協作開發方法論（AI Agent 強制執行協議）

本專案採用嚴格的三階段 AI 開發流程，所有 AI Agent 必須依序遵守：

### 第一階段：三角色單一職責、目錄所有權與防重複交接協議
每次開發新功能時，AI 作為「總指揮（Orchestrator）」，必須嚴格依序調度以下 3 個單一職責角色（不可同時修改同一批檔案，避免重複開發與互相覆蓋）：

1. **Agent 1：系統架構與規格設計師（Architect Agent）**
   * **唯一可寫入目錄**：`docs/specs/`
   * **專責**：設計 MongoDB / Cosmos DB Schema 與索引、定義 API 合約（Zod / OpenAPI，落實 Tokenized PII）、撰寫狀態機與熱力圖 $D_i$ 規格，產出 `docs/specs/<module>.md`。
   * **絕對禁令**：嚴禁修改或建立任何 `server/`、`web/`、`mobile/`、`tests/` 內的程式碼。
   * **強制交接閘門**：產出規格書後**必須停下來等待人類審核確認**，未獲批准前禁止啟動 Agent 2。

2. **Agent 2：全端實作工程師（Builder Agent）**
   * **唯一可寫入目錄**：`server/src/`、`web/src/`、`mobile/src/`、`package.json`
   * **專責**：在規格書獲准後，嚴格依照 `docs/specs/<module>.md` 實作程式碼，並自行核對本文件的 6 項自我檢查清單。
   * **絕對禁令**：嚴禁修改 `docs/specs/` 規格書；**嚴禁撰寫 `tests/` 內的測試檔**（測試全權交由 Agent 3，避免重複）。

3. **Agent 3：測試與資安驗收員（QA & Reviewer Agent）**
   * **唯一可寫入目錄**：`tests/`
   * **專責**：對照 `docs/specs/<module>.md` 與 Agent 2 的程式碼，撰寫 Vitest 單元與整合測試（必測基地台 `DOWN` 斷電、PDPO 無明文 PII、冪等去重），並在終端機自主執行 `npm test` 與 `npm run lint`。
   * **絕對禁令**：嚴禁直接修改 `server/src/` 業務邏輯。若測試失敗或發現 Bug，必須整理「修復清單」交回給 Agent 2 修正，再由 Agent 3 重新驗收直到全綠。


### 第二階段：動工前「重述確認」與 6 項自我檢查清單
* **強制重述確認**：接到複雜功能需求時，**禁止直接寫程式碼**。必須先輸出：(1) 架構理解與狀態轉換條件；(2) 預計新增／修改的檔案與索引；(3) 邊界條件處理方式。經人類確認後才可開始實作。
* **三層架構（TSP + Mesh + 999）開發自我檢查清單（每次提交前必核對）：**
  1. `[PDPO 私隱隔離]` `POST /api/tsp/telemetry` 與熱力圖運算層絕不可儲存明文姓名、HKID 或電話，只使用 `subscriber_token`。
  2. `[Cosmos DB 限制]` 禁止 `$near` / `2dsphere`；地理查詢必用 `boxFilter` + `haversineKm` + 已建索引的 `.sort()` + `.limit(GEO_SCAN_CAP)`。
  3. `[基地台誤報防護]` 推斷引擎標記 `HIGH_RISK_MISSING` 前，必先檢查基地台是否為 `DOWN`（通訊盲區）。
  4. `[數據覆寫優先權]` 嚴格遵守 `救援員核銷 / 本人主動回報 > 親友代報 > TSP 被動推斷`，被動推斷不可覆蓋已確認狀態。
  5. `[L7 格式與排程]` 新 API 必經 `zodSchemas.js` 驗證並回傳 `{ ok: true, data, meta }`；背景排程必包在 `runIfLeader()`。
  6. `[離線中繼安全]` `POST /api/reports/batch-relay` 必須驗證每筆離線封包的數位簽章與時間戳，防止偽造集體報平安。

### 第三階段：自動化驗證、Skill 固化與 Sprint 路線圖
* **自主執行與修錯**：AI Agent 應直接透過 CLI 執行 `npm test`、`npm run lint`、`npm run build:web`、`cd mobile && npx tsc --noEmit` 與 `npm run sim:tsp`，直接讀取終端機輸出並修正錯誤，不應要求人類手動複製貼上 Log。
* **流程固化**：跑通第一個新模組後，將標準流程（讀規格 → 更新 `setup.js` 與 `zodSchemas.js` → 實作 Service/Route → 補齊 Vitest 測試 → 串接前端並 Lint/Build）固化為可重複呼叫的指令範本（如 `.claude/commands/build-module.md`）。
* **實戰執行順序（Sprint Plan）：**
  * **Phase 0（先導）**：修復已知技術債（`realtimeService.js` 將 `socketLocations` 同步至 `socket.data`、補齊其餘路由的 `GEO_SCAN_CAP`）並確認基準線 `npm test` 全綠。
  * **Sprint 1（第二層後端）**：Architect 定案 `docs/specs/layer2-tsp-engine.md` → Builder 實作 TSP 模擬器、被動－主動推斷引擎、免安裝一鍵回覆 API、高危熱力圖 API → QA 邊界測試全綠。
  * **Sprint 2（999 控制中心前端）**：升級 `web/src/views/GovView.vue` 加入 Leaflet 高危熱力圖（`leaflet.heat`）、高危聚類側邊欄、來源標籤（Source Badge）與 `/r/:token` 一鍵回覆頁。
  * **Sprint 3（第三層離線中繼與核銷）**：實作後端 `batch-relay` 與 `zones/:tileId/clear`，串接手機端救援員核銷模式與 `IMeshTransport`。
