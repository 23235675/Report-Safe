# Report Safe（報平安）— 三層架構升級與演算法引擎開發計畫

## 1. 專案轉型核心方向
本專案從單純的「災難報平安 App」，升級為 **B2B / B2G 電訊商（TSP）整合智能與 999 救援分流引擎**。
核心商業賣點不是 App 本身，而是**「三層遞進式災難數據收集與救援閉環演算法」**，解決多數市民未安裝 App、假性失蹤誤報、以及極端斷網孤島的問題，並減輕 999 語音熱線負荷。

## 2. 三層數據收集與救援架構
1. **第一層（App 主動回報與親友連動 — 現已大致完成）：**
   - 手機進入災區觸發 Disaster-Mode Gate 與推播；親友透過 `account_links` 收到 `loved_one_alert`，致電確認失敗後可透過 App/Web 提交代報（Proxy Report，不可代報 `safe`）。
2. **第二層（電訊商 TSP 與核心演算法層 — 本次核心開發目標）：**
   - **演算法 A：被動－主動狀態推斷引擎（Passive-Active Status Inference Engine）**
     - 針對未回覆的災區用戶，結合 TSP 被動遙測（通話、數據、基地台切換移動、撥打 999、訊號異常中斷）進行信心加權狀態推斷：
       - 一鍵回覆安全 → `CONFIRMED_SAFE` (100%)
       - 一鍵求救／受傷 → `CONFIRMED_DISTRESS` (100%, P1)
       - 撥打 999 → `ACTIVE_EMERGENCY` (95%, P1)
       - 打給家人／上網／移動離開災區 → `LIKELY_SAFE` (75%，暫緩升級為失蹤)
       - 有連線但零活動超過 T1 → `UNRESPONSIVE` (50%, P2)
       - 災區內訊號突然中斷超過 T2 → `HIGH_RISK_MISSING` (85%, P1/P2)
     - **關鍵邊界防護：** 必須先檢查 `tower_status`；若整座基地台斷電（`DOWN`），應標記該區為「通訊盲區（高風險區域）」，絕不可將區內數千人個別標記為失蹤。
   - **演算法 B：動態高危區域熱力圖（Dynamic Danger-Zone Heatmap）**
     - 將災區切分為 250m × 250m 空間網格，定期計算危險指數：
       `D_i = w1(求救密度) + w2(異常斷線率) + w3(999撥打激增率) - w4(活躍移動率)`
     - 輸出排序後的高危紅區聚類給 999 控制中心。
   - **演算法 C：免安裝「一鍵報平安」觸達流程**
     - TSP 向災區內所有手機發送含專屬短時效 Token 的優先短訊（`/r/:token`），開啟免登入、極輕量（<50KB）三按鈕網頁（安全／受傷／需救援），點擊時透過瀏覽器 GPS / AML 升級定位精度。
3. **第三層（離線近場中繼與前線救援員核銷 — 極端斷網兜底）：**
   - **離線群組中繼（BLE + MultipeerConnectivity / Wi-Fi Direct）：** 斷網時透過現有 `IMeshTransport` 與 `outbox.db` 傳遞小型加密報平安封包（<200 bytes）；只要庇護所內任一手機連網，即透過 `POST /api/reports/batch-relay` 批量上傳。
   - **前線救援員現場核銷（Field Rescuer Override）：** 救援人員（`role: 'government'`）抵達熱力圖紅區若發現現場安全，可透過 `POST /api/zones/:tileId/clear` 將該區核銷為「已核實安全」，即時降級紅區與斷網失蹤紀錄。

## 3. 數據覆寫優先權（Single Source of Truth）
999 控制中心融合三層數據，嚴格遵守以下覆寫優先權：
`前線救援員核銷 / 市民本人主動回報（App、一鍵短訊、藍牙中繼）` > `親友代報` > `TSP 被動演算法推斷`
（被動推斷絕對不可覆蓋已確認的 `CONFIRMED_SAFE` 或 `CONFIRMED_DISTRESS`。）

## 4. 強制開發規範與自我檢查清單（不可違反）
1. **PDPO 私隱分離（Tokenized PII）：** `POST /api/tsp/telemetry` 與熱力圖運算層只處理化名化 `subscriber_token`，不可儲存明文姓名、HKID、電話。僅在 `CONFIRMED_DISTRESS` 或 `HIGH_RISK_MISSING` 時由 999 透過緊急授權反查。
2. **Azure Cosmos DB 相容性：** 禁止使用 `$near` / `2dsphere`；所有地理查詢使用 `boxFilter` + `haversineKm`，`.sort()` 欄位必須在 `server/src/db/setup.js` 建索引，且加上 `.limit(GEO_SCAN_CAP)`。
3. **既有架構與格式：** 沿用 `server/src/lib/zodSchemas.js` 驗證、L7 標準回應 `{ ok: true, data, meta }`、背景排程必須包在 `runIfLeader()` 內、日誌優先使用 `lib/logger`。
4. **已知待修項目（Code Review 發現）：**
   - `server/src/services/realtimeService.js` 多實例模式下，`socketLocations` 存在本地 `Map`，需改存於 `socket.data` 以配合 Redis Adapter 的 `io.fetchSockets()`。
   - 部分路由（`shelters.js`, `safePlaces.js`, `aed.js`, `incidents.js`）的地理查詢需補齊 `.limit(GEO_SCAN_CAP)`。
   - 逐步將路由／服務中的 `console.error` 遷移至 `lib/logger`。

## 5. 分階段執行路線圖（Sprint Plan）
- **Phase 0（先導）：** 完整 Code Review 現有程式碼庫，確認整合點與待修 Bug。
- **Sprint 1（第二層後端 + 模擬器）：** 設計 Schema 與 API 規格 → 實作 TSP 遙測模擬器（`npm run sim:tsp`）、被動－主動推斷引擎、一鍵回覆 API、高危熱力圖 API + Vitest 邊界測試。
- **Sprint 2（999 控制中心前端）：** 升級 `web/src/views/GovView.vue` 加入 Leaflet 高危熱力圖圖層、高危聚類側邊欄、來源標籤（Source Badge）與一鍵回覆極簡頁面。
- **Sprint 3（第三層離線中繼與核銷）：** 實作後端 `batch-relay` 與 `zones/:tileId/clear`，並串接手機端救援員核銷模式與 `IMeshTransport` 實作。
