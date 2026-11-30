# Technical Specification - Sprint 3: Layer 3 (Offline Mesh Relay & Field Rescuer Override)

## 1. Offline Group Relay API (`POST /api/reports/batch-relay`)

When mobile devices reconnect to the internet after being offline, they batch-upload reports collected from other nearby devices via the mesh network.

### Endpoint Definition
- **Method:** POST
- **URL:** `/api/reports/batch-relay`
- **Description:** Batch ingest of offline mesh reports.

### Request Payload
```json
{
  "relayId": "string (UUID of the relaying user)",
  "reports": [
    {
      "originalPayload": {
        "reportId": "string (UUID)",
        "timestamp": "ISO8601 string",
        "status": "string (SAFE | MISSING | UNRESPONSIVE)",
        "lat": "number",
        "lng": "number"
      },
      "signature": "string (RSA/ECC signature of the originalPayload by the original sender)"
    }
  ]
}
```

### Security & Anti-Spoofing (Security Checklist Item 6)
To prevent spoofing or tampering during mesh transit:
1. **Digital Signatures:** Each `originalPayload` MUST be signed by the originating device using its private key (generated during onboarding).
2. **Signature Verification:** The backend verifies the `signature` using the public key associated with the originating user/device.
3. **Timestamp Validation:** The backend checks the `timestamp` to ensure the report is not excessively old (e.g., > 72 hours) and rejects duplicate `reportId`s.
4. **Immutability:** Relaying nodes cannot alter the `originalPayload` without invalidating the signature.

## 2. Field Rescuer Clearance API (`POST /api/zones/:tileId/clear`)

Allows authorized government rescue personnel to clear a 250m danger zone tile, indicating that the area has been physically searched and secured.

### Endpoint Definition
- **Method:** POST
- **URL:** `/api/zones/:tileId/clear`
- **Description:** Clears a danger zone and downgrades associated unverified reports.

### Request Payload
```json
{
  "rescuerId": "string (UUID of the government user)",
  "clearanceNotes": "string (optional)",
  "timestamp": "ISO8601 string"
}
```

### Business Logic (Tile Downgrade)
When a tile is cleared:
1. The backend updates the heatmap tile status to `CLEARED`.
2. All active `MISSING` or `UNRESPONSIVE` reports located within that specific 250m grid tile are downgraded to `RESOLVED_BY_RESCUER` (or equivalent inactive state) unless there is conflicting newer telemetry.
3. This action logs a permanent audit trail tying the `rescuerId` to the `tileId`.

## 3. Mobile Mesh Integration

When standard internet connectivity (WiFi/Cellular) drops, the mobile app switches to an offline mesh mode.

### Integration in `syncService.ts`
- **Detection:** `syncService.ts` monitors network status. Upon detecting offline status, it activates the mesh transport layer.
- **Interfaces:** It relies on `IMeshTransport.ts` for broadcasting and receiving local reports.
- **Current Implementation:** We currently use `MockMeshTransport.ts` to simulate peer discovery and packet exchange for development purposes.
- **Hold for Future:** True Bluetooth Low Energy (BLE) integration requires native module access, which necessitates an Expo Development Build. Until then, `MockMeshTransport` will serve as the primary testing mechanism.

## 4. Rescuer Override UI

### Mobile App / Web Dashboard
- **Access Control:** UI elements for zone clearance are strictly gated and only visible to users with `role: 'government'`.
- **Interaction:**
  - On the heatmap view, a government user can tap/click on a highlighted danger tile (250m grid).
  - A modal appears showing the tile details and a prominent "Clear Zone" button.
  - Tapping "Clear Zone" prompts for optional notes and confirmation.
  - Upon confirmation, the app calls `POST /api/zones/:tileId/clear`.

## 5. Data Override Priorities

In the Single Source of Truth hierarchy, conflicting statuses are resolved by priority.

**Priority Hierarchy (Highest to Lowest):**
1. **Field Rescuer Clearance:** Absolute highest priority. A rescuer explicitly clearing a zone overrides any automated or user-reported status in that tile.
2. **Direct User Check-in (Internet):** Explicit "I am safe" updates from the user.
3. **Mesh Relayed Check-in:** Offline reports relayed by peers.
4. **TSP Telemetry Inference:** Automated detection based on cell tower pings (e.g., inferred offline status).