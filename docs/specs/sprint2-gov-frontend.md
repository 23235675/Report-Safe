# Sprint 2 Technical Specification: 999 Control Center Frontend

This specification details the frontend implementations for Sprint 2 of the Report Safe system, focusing on the Government Control Center UI updates and the lightweight 1-Tap SMS reply interface.

## 1. GovView.vue Updates (Heatmap & UI)

**File location:** `web/src/views/GovView.vue`

The primary map view for emergency responders will be upgraded to support dynamic danger zone heatmaps.

### 1.1 Heatmap Integration (`leaflet.heat`)
*   **Library:** Introduce `leaflet.heat` to the existing Leaflet map implementation.
*   **Layer Management:** Add a toggleable heatmap layer over the base map layer.
*   **Data Fetching:**
    *   **Endpoint:** `GET /api/zones/heatmap`
    *   **Polling:** Fetch heatmap data periodically (e.g., every 30 seconds) or via WebSocket updates to ensure real-time accuracy.
    *   **Data Structure:** Map the API response `[{ lat, lng, weight }]` to the format required by `leaflet.heat` (`[[lat, lng, intensity], ...]`).
*   **Rendering Logic:**
    *   Weight/intensity will be determined by the severity and density of reports/inferences in a 250m grid.
    *   Styling parameters (radius, blur, gradient) will be configured to clearly highlight high-risk zones without obscuring base map details.

## 2. Danger Zone Sidebar

**Component:** `web/src/components/gov/DangerZoneSidebar.vue` (New or updated component)

A dedicated sidebar will list identified high-risk clusters, allowing dispatchers to quickly prioritize areas.

### 2.1 UI Structure
*   **Header:** "High-Risk Clusters" title with an active incident count.
*   **List View:** Scrollable list of `ClusterCard` components.
*   **ClusterCard Data Points:**
    *   Location name / coordinates.
    *   Severity Level (Critical, High, Medium).
    *   Report Count (aggregated from App, SMS, TSP).
    *   Time since last update.
*   **Interactions:** Clicking a cluster card pans and zooms the main Leaflet map to the cluster's bounding box and highlights the specific area.

## 3. Source Badge (Data Provenance)

**Component Integration:** Applied across map markers (`GovView.vue`) and triage list rows (`TriageList.vue`).

Dispatchers must instantly recognize the source of a signal to assess reliability.

### 3.1 UI Design
*   Implement a reusable `SourceBadge.vue` component.
*   **Source Types & Styling:**
    *   `App Report`: Green badge with a smartphone icon.
    *   `1-Tap SMS`: Blue badge with an envelope icon.
    *   `Proxy`: Yellow badge with a network node icon.
    *   `TSP Inference`: Purple badge with a cell tower icon.
*   **Tooltip:** Hovering over the badge displays a timestamp and exact provenance details (e.g., "Inferred from Tower ID 4892").

## 4. 1-Tap SMS Minimal Page (`/r/:token`)

**Implementation Approach:** Served via lightweight Vue Route.
**File location:** `web/src/views/QuickReplyView.vue`

This interface must load instantly for users in distress, regardless of network conditions.

### 4.1 Architecture
*   **Routing:** Vue Router handles `/r/:token`.
*   **Performance Constraints:** The entire bundle for this route must remain under 50KB. Lazy loading and minimal dependency usage (avoiding heavy UI frameworks) are required.

### 4.2 Functionality
*   **Authentication:** No login required. The `token` in the URL provides necessary scoping and authorization for a single interaction.
*   **UI Elements:**
    *   Clear instructions: "Are you safe? Please update your status."
    *   Large, distinct status buttons: "I am Safe", "Need Help", "Trapped".
*   **Browser GPS Integration:**
    *   Upon interaction (clicking a status button), immediately invoke `navigator.geolocation.getCurrentPosition()`.
    *   Graceful fallback: If permission is denied or fetching fails, submit the status update without high-precision GPS (falling back to cell tower location if available on the backend).
*   **Submission:** Send `POST /api/reports/quick` with the token, selected status, and `lat`/`lng`. Show a simple confirmation screen upon success.