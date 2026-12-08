# Berthoud Pass demo

The Firebase build displays a completed three-hour HRRR run at Berthoud Pass.
CesiumJS renders the local mountains using a USGS elevation grid and shaded relief bundled with the forecast. Firebase Hosting serves the terrain, imagery and wind fields from the same site. The normal Vite build still connects to FastAPI and uses the project's Cesium ion configuration.

### Maintainer review

The [Firebase preview](https://mountainwindninja--berthoud-demo-p6b49ycc.web.app/forecasts/berthoud-pass) was verified against application commit `f8075a0`. Desktop and mobile Chromium rendered the mountains in 3D, switched between arrows and particles, stepped through all three forecast hours, and downloaded the six wind grids and their provenance file. The map loaded its assets from the preview site. [Hosted browser checks and screenshots](https://github.com/Austfi/mountain-windninja-app/actions/runs/47984364035)

### Building and publishing

1. The release branch includes the completed forecast. To generate a new example, follow the [workflow used for this run](https://github.com/Austfi/mountain-windninja-app/blob/13622aabedf226b62b4f49b762da3134240b3b90/.github/workflows/berthoud-demo.yml). It runs three hours of HRRR forcing at 39.798, -105.777 using the mass-conservation solver, a 6 km domain and a 10 m wind height. Each hour needs its own solver output directory because the image reuses the raster filenames.
2. For a new export, the workflow verifies each hourly configuration and runs `python3 scripts/export_berthoud_demo.py FORECAST_UUID`. Review the six grids, three wind fields and HRRR cycles before committing the data. [Verified release run](https://github.com/Austfi/mountain-windninja-app/actions/runs/47977324974)
3. With Node 22 or newer, run `npm --prefix frontend ci`. Keep the terrain files alongside the forecast in `frontend/demo/berthoud-pass/terrain/`. The terrain metadata records its source, geographic bounds, elevations and attribution.
4. Sign in with `firebase login` and check the project and Hosting site IDs with `firebase hosting:sites:list --project mountainwindninja`. Deploy a preview with `firebase hosting:channel:deploy berthoud-demo --project mountainwindninja`. Verify terrain, arrows, particles, three valid times, file downloads and direct-link refresh. Include the preview URL and source commit in the upstream pull request.
5. From a clean checkout of the maintainer's merged commit, run `firebase deploy --only hosting --project mountainwindninja`. Record the commit and Hosting release. Test the Firebase site first.
6. Add mountainwindninja.com in Firebase Hosting, then add www.mountainwindninja.com as a redirect to the apex. Inventory the Spaceship zone and save the prior values for any affected records. Apply the records requested by Firebase and verify authoritative DNS, public DNS, TLS and the redirect with a forecast path and query string.
