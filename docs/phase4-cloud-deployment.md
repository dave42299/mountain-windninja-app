# Phase 4: Cloud deployment

**Updated:** December 29, 2026

**Status:** In progress. The VM hosts PostgreSQL, FastAPI, and the forecast worker. The UI still runs locally.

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

## Current

12. [ ] Verify queued jobs survive restarts. If a worker restart interrupts a running forecast, clean up leftover work from that partial run and retry the same forecast from the start. Keep a forecast failed when the pipeline hits a genuine error that will not succeed on retry. A forecast that keeps getting interrupted without finishing must not retry forever.

## Remaining

13. [ ] Run a forecast entirely on the VM with empty caches. Verify DEM, LANDFIRE, HRRR, solver output, and the wind-field API.
14. [ ] Build the React app with a domain-restricted Cesium ion token. Configure Caddy for SPA routes and `/api` prefix removal.
15. [ ] Require separate logins for David and Austin across the site, API, and downloads. Keep forecast data shared until Phase 6.
16. [ ] Point the Spaceship DNS record for `mountainwindninja.com` to `mwn-beta-ip`. Open HTTP and HTTPS, verify TLS and redirects, and reject anonymous access.
17. [ ] Submit a signed-in forecast, follow progress, inspect the rendered wind field, and download an output. Reopen the result after a restart.
18. [ ] Test backup and restore of PostgreSQL and forecast files. Set cache and output retention, disk limits, and idle shutdown safeguards.

## Project-specific notes

- Terraform state is local and gitignored. The VM label `goog-ops-agent-policy` is left unmanaged.
- The VM can boot without `/srv/mwn` because the mount uses `nofail`. Require the mounted disk before starting PostgreSQL, the API, or the worker.
- Both `fetch_dem` and WindNinja expect the same host `DATA_DIR` mounted at `/data`. Keep PostgreSQL outside that directory.
- PostgreSQL credentials live in `/etc/mwn/postgres.env` on the VM. That file must set `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB`. The systemd unit is `infra/postgres/mwn-postgres.service`.
- FastAPI settings live in `/etc/mwn/api.env`. The systemd unit is `infra/api/mwn-api.service`. The worker unit is `infra/worker/mwn-worker.service`. `./infra/deploy-api.sh` copies the backend to `/opt/mwn/backend`, applies Alembic migrations, and restarts the API and worker. After stopping the worker, deploy also stops leftover `mountain-windninja:4.0.0` containers before rewriting `/srv/mwn/data`. The API user `mwn` and the worker user `mwn-worker` share the `mwn` group, and `/srv/mwn/data` is writable by that group so both processes can read and write terrain, weather, and output files. The worker home is `/var/lib/mwn-worker`. Herbie stores GRIB files there, and the terrain download cache lives there too. The VM solver uses `SOLVER_THREADS=2` because WindNinja momentum reported `maxNumCores` 2 on this machine.
- The OpenFOAM package URL redirected to HTTP. The solver build uses an HTTPS mirror and checks the package against the signed index.
