# Layer 2: TSP Engine & Heatmap Specification

## 1. PDPO Privacy Guidelines
In strict adherence to the Personal Data (Privacy) Ordinance (PDPO), the Layer 2 TSP Engine requires that **no plaintext Personally Identifiable Information (PII)** such as HKID or phone numbers are transmitted or stored within telemetry ingest. 
- All Telecommunications Service Provider (TSP) telemetry must use a `subscriber_token` (an irreversible hash or anonymized UUID mapping back to the user at the TSP's end).
- System matching with Layer 1 (Citizen Reports) happens strictly via token exchange or opt-in tokenization, avoiding PII sprawl.

## 2. DB Schemas & Indexes
To maintain compatibility with Cosmos DB's MongoDB API limitations, we strictly avoid `$near` and `2dsphere` indexes. All spatial queries must rely on indexable sort fields (`center_lat`, `center_lng`) combined with manual bounding boxes (`boxFilter`) and a hard limit (`GEO_SCAN_CAP`).

### Collection: `tsp_telemetry`
Stores passive location pings from TSPs.
- `subscriber_token` (String, Required)
- `timestamp` (Date, Required)
- `lat` (Number, Required)
- `lng` (Number, Required)
- `tower_id` (String, Required)

**Indexes:**
- `{ subscriber_token: 1, timestamp: -1 }` (For individual tracking state)
- `{ tower_id: 1, timestamp: -1 }` (For tower cascade status)

### Collection: `tsp_towers`
Maintains operational status of cell towers.
- `tower_id` (String, Unique, Required)
- `status` (String, Enum: `UP`, `DOWN`, Required)
- `lat` (Number, Required)
- `lng` (Number, Required)
- `last_updated` (Date, Required)

**Indexes:**
- `{ status: 1 }`
- `{ tower_id: 1 }` (Unique)
- `{ lat: 1, lng: 1 }` (Bounding box filters)

### Collection: `danger_grid_cache`
Aggregated 250m x 250m cell danger states for the 999 dashboard.
- `grid_id` (String, Required) - e.g., 'grid_22.28_114.15'
- `danger_score` (Number, Required)
- `last_updated` (Date, Required)
- `center_lat` (Number, Required)
- `center_lng` (Number, Required)

**Indexes:**
- `{ center_lat: 1, center_lng: 1 }` (For `boxFilter` fast lookups)
- `{ danger_score: -1 }` (Top N dangerous zones)

## 3. API Contracts (Zod Definitions)

### 3.1. TSP Telemetry Ingestion
**POST /api/tsp/telemetry**
```typescript
const TspTelemetrySchema = z.object({
  records: z.array(z.object({
    subscriber_token: z.string().min(1),
    timestamp: z.string().datetime(),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    tower_id: z.string().min(1)
  })).max(1000)
});
// Response: { success: true, ingested: number }
```

### 3.2. Tower Status Updates
**POST /api/tsp/towers**
```typescript
const TspTowerSchema = z.object({
  tower_id: z.string().min(1),
  status: z.enum(['UP', 'DOWN']),
  timestamp: z.string().datetime()
});
// Response: { success: true, updated: boolean }
```

### 3.3. 1-Tap SMS
**GET /r/:token**
- **Action:** Renders the lightweight web view for users to submit a 1-tap quick reply.

**POST /api/quick-reply/:token**
```typescript
const QuickReplySchema = z.object({
  status: z.enum(['SAFE', 'DISTRESS']),
  additional_info: z.string().max(255).optional(),
  lat: z.number().optional(),
  lng: z.number().optional()
});
// Response: { success: true, ack: "Received" }
```

### 3.4. Heatmap Dashboard Data
**GET /api/zones/heatmap**
```typescript
const HeatmapQuerySchema = z.object({
  minLat: z.coerce.number(),
  maxLat: z.coerce.number(),
  minLng: z.coerce.number(),
  maxLng: z.coerce.number()
});
// Response: Array of { grid_id, danger_score, center_lat, center_lng }
```

## 4. State Machine & Inference Logic (Algorithm A)
Each `subscriber_token` holds an inferred status. Status updates run via scheduled cron or stream processing. 

### Status Transitions:
1. **CONFIRMED_SAFE**: User submitted 'SAFE' via App or 1-Tap SMS.
2. **CONFIRMED_DISTRESS**: User submitted 'DISTRESS' via App or 1-Tap SMS.
3. **ACTIVE_EMERGENCY**: A proxy (e.g., family member) reported them missing or in danger.
4. **LIKELY_SAFE**: Telemetry shows continuous movement out of danger zones, no distress reported.
5. **UNRESPONSIVE**: No reply to 1-Tap SMS within threshold, but no other danger indicators.
6. **HIGH_RISK_MISSING**: In disaster zone, unresponsive, and telemetric signals stopped abruptly.

### Tower Down Inference (CRITICAL):
If a user is UNRESPONSIVE, the engine queries the `tsp_towers` collection for their last known `tower_id`. 
- **IF `tower_status === 'DOWN'`**: The user is re-classified to **UNRESPONSIVE** (sub-reason: `COMM_BLIND_ZONE`), *preventing false-positive classification as HIGH_RISK_MISSING*.
- **IF `tower_status === 'UP'`** AND user is in a declared disaster zone with no movement: The user transitions to **HIGH_RISK_MISSING**.

## 5. Heatmap Formula (Algorithm B)
The geographical area is partitioned into a fixed 250m x 250m grid.

**Danger Score ($D_i$) Formula:**
$D_i = (w_1 \times C_{distress}) + (w_2 \times C_{missing}) + (w_3 \times C_{proxy}) - (w_4 \times C_{safe})$

Where:
- $C_{distress}$: Count of users in `CONFIRMED_DISTRESS`
- $C_{missing}$: Count of users in `HIGH_RISK_MISSING`
- $C_{proxy}$: Count of users in `ACTIVE_EMERGENCY`
- $C_{safe}$: Count of users in `CONFIRMED_SAFE`
- $w_1, w_2, w_3, w_4$: Tunable system weights (e.g., Distress=10, Missing=5, Proxy=8, Safe=2).
Scores < 0 are clamped to 0.

## 6. Data Override Priorities
In Layer 2, when calculating truth status for a subscriber, sources resolve strictly by this hierarchy:
1. **Active Report (Highest):** App SOS, 999 Call, or 1-Tap SMS Quick Reply.
2. **Proxy Report (Medium):** Family member reporting via Layer 1.
3. **Passive Inference (Lowest):** Telemetry-based TSP tracking and tower algorithms.
*(A passive inference can NEVER overwrite an active distress or safe report).*
