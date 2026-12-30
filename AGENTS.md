# Mountain WindNinja app

This repository is a proof of concept for a web-based mountain wind forecast
application. The goal is to learn and prove each infrastructure layer through
one working end-to-end path. Optimize for clear, working happy-path code with
cheap guards around important assumptions. Do not build production-scale
machinery before the current milestone needs it.

## Current state

The local single-user path is implemented:

1. The React and Cesium frontend submits a forecast.
2. FastAPI stores the job in PostgreSQL.
3. The backend downloads terrain and HRRR data.
4. WindNinja runs in Docker for each timestep.
5. The frontend polls status and renders the resulting wind field.

The GCP VM hosts PostgreSQL, FastAPI, the forecast worker, and Caddy. The
hosted UI is public at `https://mountainwindninja.com` and
`https://www.mountainwindninja.com`. Logins are deferred to Phase 6.
Use `docs/project-plan.md` for milestones and `docs/phase4-cloud-deployment.md`
for deployment tasks and results. Phases 1 through 3 are dated design records.

## Architecture

- `backend/api/` owns HTTP endpoints and request orchestration.
- `backend/models/` owns database and API data models.
- `backend/services/` owns terrain, weather, solver, storage, and wind-field
  behavior.
- `frontend/src/api/` owns the typed API client and query keys.
- `frontend/src/hooks/` owns server-state queries and polling.
- `frontend/src/components/` and `frontend/src/pages/` own the UI and Cesium
  resource lifecycles.
- `infra/` owns cloud infrastructure.
- `backend/data/` contains gitignored runtime files.

## Stable constraints

- HRRR data comes from the public AWS archive through Herbie. Do not restore
  the fragile NOMADS filter path.
- The solver uses gridded initialization with DEM-backed speed and direction
  grids. NBM is not implemented.
- Wind speed is stored in metres per second inside wind-field data. Directions
  use the meteorological "from" convention at the solver boundary.
- `solver/Dockerfile` builds WindNinja 4.0.0 with OpenFOAM 11 for `linux/amd64`.
  Local Apple Silicon runs it through emulation.
- Real terrain tests need network access. Real solver tests need Docker and the
  WindNinja image. Both are opt-in.
- The API only queues forecasts. A separate worker picks up queued rows and runs
  the pipeline. If the worker restarts while a forecast is running, leftover
  work from that run is cleaned up and the same forecast is retried from the
  start. A forecast that fails for a real pipeline error stays failed. A
  forecast that is interrupted more than three times is failed.

The sibling `mountain_windninja` repository is read-only reference material.
Keep all app, deployment, and solver changes in `mountain-windninja-app`.

## Working style

- Work on the current branch. Commit logical units directly to it.
- Do not create tickets, branches, or pull requests.
- Keep each change centered on one observable result.
- Prefer a direct implementation over speculative abstractions.
- Validate important assumptions at cheap boundaries and fail clearly when an
  assumption is violated.
- Follow `.cursor/rules/readability.mdc` in chat, plans, documentation, tests,
  and production code.
- Use a read-only review subagent once only when the change crosses important
  runtime boundaries. Localized and documentation-only changes need a final
  diff check, not a separate agent.
- Choose subagent models and reasoning effort deliberately. Use the cheapest
  capable option, then escalate only when risk or complexity warrants it.

## Commands

Start the local application from the repository root:

```bash
./launch
```

Run backend checks from `backend/`:

```bash
pytest
ruff check .
mypy .
```

Run frontend checks from `frontend/`:

```bash
npm run lint
npm run build
```

Enable real integrations only when they provide evidence needed for the
current change:

```bash
RUN_TERRAIN_INTEGRATION=1 pytest -m integration
RUN_SOLVER_INTEGRATION=1 pytest -m integration
```
