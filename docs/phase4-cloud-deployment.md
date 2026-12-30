# Phase 4: Cloud deployment

**Updated:** December 30, 2026

**Status:** In progress. The public site can submit and display forecasts. Backup and restore are still pending. Logins are deferred to Phase 6.

## Objective

Submit a forecast at `mountainwindninja.com`, render the wind field in Cesium,
and download the results without a developer machine.

## Completed

1. [x] Select one on-demand Compute Engine VM in `mountainwindninja`. Configure a $10 monthly budget alert.
2. [x] Provision `mwn-beta` in `us-central1-c` with Ubuntu 24.04, `e2-standard-4`, a dedicated network, IAP SSH, and static IP `mwn-beta-ip`.
3. [x] Attach a retained 40 GB data disk alongside the 30 GB boot disk. Verify the `/srv/mwn` mount and remount by UUID.
4. [x] Enable Docker and build `mountain-windninja:4.0.0` on the VM. Verify OpenFOAM 11, `fetch_dem`, and `gdalsrsinfo`.
5. [x] Run one hour near Dillon Reservoir with cached local terrain and archived HRRR for May 21, 2026 at 12:00 UTC. Verify the local Cesium app renders arrows from the VM's 181 × 179 wind field. Remove the temporary SSH bridge.
6. [x] Move the standalone build to `solver/Dockerfile` and make it the app's default image.
7. [x] Stop and start `mwn-beta`. `/srv/mwn` remounted by UUID, Docker started automatically, and `mountain-windninja:4.0.0` still reported WindNinja 4.0.0 with OpenFOAM 11. The static IP stayed `35.255.59.130`.
8. [x] Import the existing network, subnet, IAP SSH firewall, static IP, data disk, and VM into Terraform. `terraform plan` reported no changes. The VM stayed running at `35.255.59.130`.
9. [x] Run PostgreSQL 16 on loopback with persistent data under `/srv/mwn`. Apply Alembic migrations. The `mwn-postgres` service listens on `127.0.0.1:5432`. Public port 5432 stayed closed. Alembic reached `a1b2c3d4e5f6`. After a service restart, the four app tables and the nullable `forecasts.elevation_tile_id` column were still present.
10. [x] Deploy FastAPI with supervised startup, private configuration, health checks, and logs. The `mwn-api` service listens on `127.0.0.1:8000`. `/health` returned `{"status":"ok"}` and `/forecasts/` returned an empty list. After a service restart, `/health` was ok again. Public port 8000 stayed closed. Later backend changes go out with `./infra/deploy-api.sh`.
11. [x] Replace `BackgroundTasks` with one worker that picks up queued forecasts from PostgreSQL. Only the worker can use Docker. Locally, `POST /forecasts/` leaves a job `queued` and `./launch` starts the worker. On the VM, the worker runs as `mwn-worker`, and that user can use Docker. The API user `mwn` cannot. With the worker stopped, a submitted job stayed `queued`. After the worker started, that job moved to `fetching_terrain`. A later 1-hour momentum run completed using cached terrain and `SOLVER_THREADS=2`. `/health` stayed `{"status":"ok"}`.
12. [x] Verify queued jobs survive restarts. If a worker restart interrupts a running forecast, clean up leftover work from that partial run and retry the same forecast from the start. Keep a forecast failed when the pipeline hits a genuine error that will not succeed on retry. A forecast that keeps getting interrupted without finishing must not retry forever. Locally, with the worker stopped, `POST /forecasts/` stayed `queued`. After the worker started, forecast `e0c1d882-bfe9-4d57-b56e-9550ef6cede8` reached `fetching_weather`. Killing the worker left that status and a partial weather file. Restarting the worker removed the leftover weather directory, requeued the same forecast id, and set `interrupt_count` to 1. The retried forecast then completed, and `/forecasts/{id}/output` listed the solver files. Shared DEM and LCP caches stayed in place.
13. [x] Run a forecast entirely on the VM with empty caches. Verify DEM, LANDFIRE, HRRR, solver output, and the wind-field API. Elevation tiles, land-cover tiles, weather, output, and the worker Herbie cache were emptied first. Forecast `31d9d207-4cbe-420f-b465-f64b5215f1a8` then ran 1 hour of momentum near Berthoud Pass for May 21, 2026 at 12:00 UTC. The worker logged a DEM cache miss and wrote an 11 MB USGS 3DEP GeoTIFF. It logged an LCP cache miss and wrote a 1.2 MB LANDFIRE LCP with a `.prj` sidecar. Herbie downloaded HRRR `hrrr.t12z.wrfsfcf00` and wrote speed and direction grids. WindNinja 4.0.0 with `SOLVER_THREADS=2` finished in 62 seconds. `/forecasts/{id}/output` listed the velocity and angle ASCII files. `GET /forecasts/{id}/wind-field/0` returned a 151 × 149 U/V field.
14. [x] Build the React app with the existing Cesium ion token and configure Caddy for SPA routes and `/api` prefix removal. `./infra/deploy-frontend.sh` builds on the Mac, copies `frontend/dist` to `/opt/mwn/frontend`, and reloads Caddy. Caddy 2.11.9 listens on `127.0.0.1:80`. `/dashboard` and `/forecasts/{id}` returned the React `index.html`. `/api/health` returned `{"status":"ok"}`. `/api/forecasts/` listed the Step 13 forecast, and `/api/forecasts/{id}/wind-field/0` returned the 151 × 149 field. An SSH tunnel to port 80 loaded the map, dashboard, and Step 13 wind arrows. Public ports 80 and 8000 stayed closed.
16. [x] Point the Spaceship DNS records for `mountainwindninja.com` and `www.mountainwindninja.com` at `mwn-beta-ip`. Open HTTP and HTTPS, and verify TLS and redirects. The site stays public with no login. Apex A and the `www` CNAME both resolve to `35.255.59.130`. Caddy 2.11.9 obtained Let's Encrypt certificates for both names and listens on ports 80 and 443. HTTP requests redirect to HTTPS. `/dashboard` and `/forecasts/{id}` returned the React `index.html`. `/api/health` returned `{"status":"ok"}`. The public site loaded the Cesium globe, dashboard, and Step 13 wind arrows. A velocity ASCII download returned 151 × 149 cells. Public ports 8000 and 5432 stayed closed.
17. [x] Submit a forecast, follow progress, inspect the rendered wind field, and download an output. Reopen the result after a restart. From `https://mountainwindninja.com`, a map click at 39.58318, -106.15140 submitted forecast `b9cb0972-268b-4103-8f43-696d58c127cd` for 1 hour of momentum HRRR starting 2026-12-30 22:00 UTC on a 10 km domain. The detail page showed Queued, Fetching Terrain, Fetching Weather, Running Solver, and Completed. The run finished in 3 minutes 16 seconds. The wind field rendered as a 151 × 150 arrow overlay. The velocity ASCII download returned those same dimensions. After a VM stop and start, the static IP stayed `35.255.59.130`, `/srv/mwn` remounted, and the same forecast page, wind field, and download were still available.

## Current

18. [ ] Test backup and restore of PostgreSQL and forecast files. Set cache and output retention, disk limits, and idle shutdown safeguards.

## Deferred

15. [ ] Separate logins and per-user forecast ownership. This is Phase 6 work.

## Project-specific notes

- Terraform state is local and gitignored. The VM label `goog-ops-agent-policy` is left unmanaged.
- The VM can boot without `/srv/mwn` because the mount uses `nofail`. Require the mounted disk before starting PostgreSQL, the API, or the worker.
- Both `fetch_dem` and WindNinja expect the same host `DATA_DIR` mounted at `/data`. Keep PostgreSQL outside that directory.
- PostgreSQL credentials live in `/etc/mwn/postgres.env` on the VM. That file must set `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB`. The systemd unit is `infra/postgres/mwn-postgres.service`.
- FastAPI settings live in `/etc/mwn/api.env`. The systemd unit is `infra/api/mwn-api.service`. The worker unit is `infra/worker/mwn-worker.service`. `./infra/deploy-api.sh` copies the backend to `/opt/mwn/backend`, applies Alembic migrations, and restarts the API and worker. After stopping the worker, deploy also stops leftover `mountain-windninja:4.0.0` containers before rewriting `/srv/mwn/data`. The API user `mwn` and the worker user `mwn-worker` share the `mwn` group, and `/srv/mwn/data` is writable by that group so both processes can read and write terrain, weather, and output files. The worker home is `/var/lib/mwn-worker`. Herbie stores GRIB files there, and the terrain download cache lives there too. The VM solver uses `SOLVER_THREADS=2` because WindNinja momentum reported `maxNumCores` 2 on this machine.
- `./infra/deploy-frontend.sh` builds the React app with the token in `frontend/.env`, copies the build to `/opt/mwn/frontend`, and reloads Caddy. The Caddyfile is `infra/caddy/Caddyfile`. The public build keeps the existing Cesium ion token. The deploy script refuses to run until `mountainwindninja.com` and `www.mountainwindninja.com` resolve only to `35.255.59.130`.
- The OpenFOAM package URL redirected to HTTP. The solver build uses an HTTPS mirror and checks the package against the signed index.
