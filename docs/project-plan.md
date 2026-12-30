# WindNinja Forecast App -- Project Plan

**December 30, 2026:** Phases 1 through 4 are complete except Phase 4 logins,
which are deferred to Phase 6. This plan tracks milestones and known gaps. The
[Phase 4 tracker](phase4-cloud-deployment.md) owns the deployment tasks and
verification results.

## 1. Project Overview

Build a web application that lets users request high-resolution wind forecasts for mountain terrain by:

- Accepting a location (lat/lon), start time, and duration from a web UI
- Automatically fetching terrain (DEM) and land cover (LCP) data for that location
- Downloading the matching HRRR weather forecast from NOAA
- Running the WindNinja solver in a Docker container
- Displaying job progress and serving output file downloads
- Rendering results as animated wind particles over 3D terrain in the browser

The [CLI workflow](https://github.com/Austfi/mountain_windninja) is a read-only reference. This repository owns the app and solver image.

---

## 2. Technology Stack (as implemented)

### Backend

- **Framework:** FastAPI + Uvicorn
- **ORM / migrations:** SQLAlchemy 2.x + Alembic
- **Database:** PostgreSQL 16 (Docker locally, systemd on the VM)
- **Settings:** pydantic-settings (`.env`)
- **Terrain:** py3dep (DEM), WindNinja `fetch_dem` in Docker (LCP)
- **Weather:** Herbie for HRRR GRIB2 download from AWS S3; xarray + rasterio for grid conversion
- **Solver:** WindNinja 4.0.0 with OpenFOAM 11 in Docker

### Frontend

- **UI:** React 19 + TypeScript 5.7, built with Vite 6
- **Routing:** React Router 7
- **Server state:** TanStack Query 5 (adaptive polling for forecast status)
- **Forms:** React Hook Form + Zod validation
- **3D Map:** CesiumJS (via resium) with Cesium World Terrain and Ion imagery
- **Wind visualization:** Cesium PolylineCollection (3D arrow vector field, primary mode) + cesium-wind-layer (GPU particle animation, secondary mode)
- **Component library:** shadcn/ui (Radix primitives) + Tailwind CSS v4
- **Toasts:** sonner

### Infrastructure (local dev)

- `docker-compose.yml` runs PostgreSQL only
- `launch` / `launch-server` / `launch-worker` / `launch-client` scripts orchestrate local dev
- Frontend proxies `/api/*` to `http://localhost:8000` via Vite config
- Cesium Ion token stored in `frontend/.env` (gitignored), placeholder in `.env.example`

### Data sources (US only for now)

| Data | Source | Resolution | Access |
|------|--------|-----------|--------|
| Terrain DEM | USGS 3DEP | 10 m | py3dep / National Map API (free) |
| Land cover | LANDFIRE LCP | 30 m | WindNinja `fetch_dem` in Docker |
| Weather | NOAA HRRR | ~3 km | AWS S3 via Herbie (free, no auth) |

---

## 3. Repository Structure

```
mountain-windninja-app/
├── backend/                 # FastAPI server (Python 3.12+)
│   ├── api/                 # main.py + routers (forecasts, forecast_areas)
│   ├── services/            # terrain, weather, solver pipeline
│   ├── models/              # ORM tables, Pydantic schemas, enums
│   ├── alembic/             # DB migrations (2 revisions)
│   ├── tests/               # pytest unit and opt-in integration coverage
│   ├── config.py            # pydantic-settings
│   ├── Dockerfile           # production-oriented (not used in local dev)
│   ├── pyproject.toml
│   └── requirements.txt
├── frontend/                # React + TypeScript SPA
│   └── src/
│       ├── pages/           # MapPage, DashboardPage, ForecastDetailPage
│       ├── components/      # CesiumMapView, ForecastForm, SavedLocations, OutputViewer, WindArrowOverlay, WindOverlay, TimelineScrubber, WindLegend, etc.
│       ├── api/             # client, forecasts, forecast-areas, query-keys, types
│       ├── hooks/           # use-forecasts, use-forecast-areas (polling + abort)
│       ├── lib/             # cesium.ts (Ion init), cesium-utils.ts (shared), wind-arrows.ts (arrow geometry), utils.ts (cn)
│       └── types/           # map.ts (SelectedLocation, SavedLocationMarker)
├── solver/                  # Standalone solver image
├── infra/                   # Terraform, systemd units, Caddy, and the API and frontend deploy scripts
├── docs/                    # project goals, plan, phase design reports
├── docker-compose.yml       # PostgreSQL only
├── launch                   # Start Postgres + backend + worker + frontend
├── launch-server            # Migrations + uvicorn
├── launch-worker            # Pick up queued forecasts and run the pipeline
├── launch-client            # npm install + vite dev
├── .env.example
└── README.md
```

Runtime data (gitignored): `backend/data/` with `elevation/`, `land_cover/`, `weather/`, `output/` subdirectories created on API startup.

---

## 4. Completed Work

### Phase 1 -- Local CLI proof-of-concept (complete)

Validated the upstream mountain_windninja workflow on macOS/ARM. Documented in `docs/phase1-local-validation.md`. Key outcomes:

- Confirmed WindNinja + OpenFOAM momentum solver runs inside Docker
- Understood output formats (KMZ, ASCII speed/direction grids)
- Identified solver constraints (thread count vs domain size, mesh cache corruption)

### Phase 2 -- Backend API and services (complete)

Full design in `docs/phase2-backend-design.md`. Implemented:

**API endpoints:**

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/health` | DB connectivity check |
| `POST` | `/forecast-areas/` | Save a named location bookmark |
| `GET` | `/forecast-areas/` | List saved areas |
| `GET` | `/forecast-areas/{id}` | Get one area |
| `DELETE` | `/forecast-areas/{id}` | Delete area (forecasts keep via SET NULL) |
| `POST` | `/forecasts/` | Create forecast and leave it queued for the worker |
| `GET` | `/forecasts/` | Paginated list with status/area filters |
| `GET` | `/forecasts/{id}` | Single forecast (polling target) |
| `GET` | `/forecasts/{id}/output` | File listing when completed (409 otherwise) |
| `GET` | `/forecasts/{id}/output/{filename}` | Download one output file |

**Worker pipeline** (started from queued forecasts):

`queued` → `fetching_terrain` → `fetching_weather` → `running_solver` → `completed` | `failed`

**Services:**

- **Terrain:** DEM tile cache via py3dep, LCP tile cache via Docker subprocess, CONUS bounds validation, 25% bbox padding, ORM-backed tile registry
- **Weather:** HRRR cycle resolution (forecast vs pastcast), Herbie GRIB download, U/V → speed/direction ASCII grid conversion onto the DEM grid
- **Solver:** Per-timestep `.cfg` generation for gridded initialization, `docker run` subprocess with retry, NINJAFOAM mesh cache cleanup on failure
- **Storage:** The app stores terrain, weather, and forecast files under `DATA_DIR`.

**Database (PostgreSQL + Alembic):**

- `forecast_areas` — saved location bookmarks
- `elevation_tiles` — cached DEM tiles with bbox and file path
- `land_cover_tiles` — cached LCP tiles
- `forecasts` — job records with location, tile FKs, status, settings, timestamps, error messages

**Test suite:** Tests under `backend/tests/` cover the API, services, geometry,
configuration generation, and mocked Docker interactions. Real terrain and
solver integration tests are gated behind `RUN_TERRAIN_INTEGRATION` and
`RUN_SOLVER_INTEGRATION`.

### Phase 3 -- Frontend UI and 3D map (complete)

Full design in `docs/phase3-frontend-design.md`. Implemented in two stages:

**Stage 1 -- Core UI (React SPA):**

- `/` — MapPage: interactive CesiumJS 3D map with click-to-select location, domain rectangle overlay, forecast form sidebar, saved location markers (via Popover), recent forecasts list
- `/dashboard` — DashboardPage: paginated forecast history with status filtering (All/Completed/Failed)
- `/forecasts/:id` — ForecastDetailPage: pipeline step indicator, metadata, CesiumJS mini map, output file listing and download

**Stage 2 -- CesiumJS migration (replaced MapLibre):**

- Replaced MapLibre GL / react-map-gl with CesiumJS (via resium) for full 3D terrain rendering
- `CesiumMapView` -- click-to-select on the 3D globe, domain rectangle overlay, saved location markers with terrain clamping
- `CesiumDetailMap` -- interactive mini map on the forecast detail page
- Shared Cesium utilities in `lib/cesium-utils.ts` (terrain provider, domain rectangle math, color constants)
- Vite plugin (`vite-plugin-cesium-engine`) handles WASM workers and asset serving
- Cesium Ion token for terrain and imagery (free tier)

**Key components:**

- `CesiumMapView` — click-to-select lat/lon, domain rectangle overlay, saved location markers
- `ForecastForm` — domain size, start time, duration, model (HRRR), solver type, wind height
- `SavedLocations` — CRUD for forecast area bookmarks, save-from-map flow (Popover dropdown)
- `ForecastSidebar` — recent forecasts on the map page
- `OutputViewer` — file listing and download links for completed forecasts
- `StepIndicator` — visual pipeline progress
- `ThemeToggle` — light/dark mode with localStorage persistence (flash-free via inline script)

**API integration:** TanStack Query with adaptive polling intervals for forecast status updates. AbortController signal threading for proper request cancellation. Lazy-loaded pages via `React.lazy` to defer Cesium bundle until needed.

### Phase 3b -- Wind visualization (complete)

Full design in the plan file. Backend + frontend implemented:

**Backend:**
- `GET /forecasts/{id}/wind-field/{timestep}` endpoint parses WindNinja ASCII grid output, converts speed/direction to U/V (m/s), computes WGS84 bounds via pyproj
- `services/wind_field.py` — ASC grid parsing, meteorological direction→U/V conversion, UTM→WGS84 bounds
- Wind-field service and endpoint coverage in `tests/test_wind_field.py`

**Frontend (two visualization modes):**

*Arrow vector field (default mode):*
- `WindArrowOverlay` — renders wind vectors as colored polyline arrows (shaft + V-shaped arrowhead) via Cesium `PolylineCollection` primitive
- Adaptive density based on camera altitude (every 8th cell when zoomed out, full grid when zoomed in)
- Speed-based color gradient (blue → cyan → green → yellow → orange → red) matching the WindLegend
- Arrow length proportional to wind speed, direction computed from U/V components
- `lib/wind-arrows.ts` — utility module with subsampling logic, color mapping, and arrow geometry math

*Particle animation (secondary mode):*
- `WindOverlay` — imperative cesium-wind-layer `WindLayer` lifecycle. The layer is created with the viewer and updated when the timestep changes. Dev Tune settings apply through `updateOptions`, which rebuilds the particle texture when the texture size changes.
- `WindSpeedRaster` — in Particles mode, clamps a translucent speed wash to the terrain on the wind-field bounds. Each cell uses `hypot(u, v)` and the same blue-to-red ramp as the arrows and legend. Exact zero vectors stay transparent. The wash and the domain square are ground shapes. If that build dies or never answers, the map drops the dead worker, starts the build again, and stops after 3 attempts. A failed build no longer freezes the rest of the scene.
- Dev Tune panel, in Particles mode, keeps lift in metres. Speed, trail width, trail length, drop rate, slow-particle drop, and particle amount are 1–16 controls, scaled to the wind-layer values underneath. Defaults are lift 0 m, speed 16, width 4–10, length 2–2, drop rate 8, slow drop 8, and particle amount 16. Particles are pale dashes of equal length on that wash. Speed 16 is the fastest, and it matches the motion the previous default of 2 produced. Stored Tune settings keep their previous speed until Reset.

*Shared:*
- `WindFieldResponse` type, `getWindField()` API function, `useWindField` hook with `staleTime: Infinity` (immutable per-timestep data)
- `TimelineScrubber` — play/pause, step forward/back, range slider, formatted UTC time display; always visible when wind data exists (graceful single-timestep handling)
- `WindLegend` — color gradient bar with mph speed labels
- Visualization mode toggle (Arrows / Particles) on the map overlay
- `ForecastDetailPage` integration: full-width 450px CesiumJS map for completed forecasts with wind overlay, timeline, legend, mode toggle, and show/hide toggle

---

## 5. Known Gaps and Deferred Items

- **Durable jobs:** The worker cleans leftover work from an interrupted forecast
  and retries that same forecast from the start. A genuine pipeline failure
  stays failed. A forecast interrupted more than three times is failed. Local
  Task 12 checks confirmed that retry path. The VM still needs the same
  interrupt and retry check.
- **NBM weather model:** The backend enum includes NBM, but the weather service
  rejects non-HRRR requests and the frontend offers HRRR only. NBM needs a
  viable forcing archive and implementation before it can be exposed.
- **LCP in solver physics:** LCP tiles are downloaded and cached, but the solver config uses DEM + gridded forcing with a uniform vegetation roughness setting (`solver_vegetation`, default `"trees"`). LCP-driven canopy physics is not wired into the solver config yet.
- **Forecast cancellation:** The `cancelled` status exists in the DB enum but there is no cancel endpoint or UI control.
- **Frontend tests:** No frontend test suite yet.
- **Backend dependency declaration:** `services/wind_field.py` imports `pyproj`,
  but `pyproject.toml` does not declare it directly.
- **User isolation:** Forecasts and saved areas are shared. Accounts, ownership,
  and authorization are intentionally the final project phase.

---

## 6. Remaining Phases

### Phase 4: Cloud deployment and solver orchestration

The GCP VM ran a real forecast and the local Cesium app rendered the result.
PostgreSQL, FastAPI, the forecast worker, and Caddy now run on the VM. An empty-cache
1-hour forecast on the VM downloaded DEM, LANDFIRE, and HRRR, ran the solver,
and served the wind-field API. Caddy serves `https://mountainwindninja.com` and
`https://www.mountainwindninja.com` with Let's Encrypt certificates. A forecast
submitted from the public site completed, rendered in Cesium, and remained
available after a VM restart. Daily snapshots of the data disk restored
PostgreSQL and the Step 17 forecast. Finished forecasts older than two days
are deleted by a daily timer. Logins are deferred to Phase 6. See the
[deployment tracker](phase4-cloud-deployment.md).

### Phase 5 -- Remaining forecast capabilities and operations

**Goal:** Complete the stated single-user capabilities before adding accounts.

- Set up Cloud Scheduler (GCP) or EventBridge (AWS) to trigger new HRRR runs every 1-6 hours for saved forecast areas
- Add email/push notifications when a forecast completes
- Add forecast comparison view (side-by-side or diff overlay)
- Performance tuning: cache terrain aggressively, pre-tile output for fast loading
- Error handling, monitoring, alerting
- Implement forecast cancellation endpoint and UI
- Wire LCP vegetation data into solver physics
- Add targeted frontend tests for pure wind geometry and status behavior
- Implement NBM only after choosing and validating a viable forcing path

### Phase 6 -- Two-user support

**Goal:** Add the final identity boundary for David and Austin.

- Replace shared-site access with application accounts
- Associate forecasts and saved areas with an owner
- Filter all list, detail, output, and deletion paths by ownership
- Verify each user cannot read or modify the other user's data
