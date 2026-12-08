"""Package a completed Berthoud Pass forecast from the running local API."""

import argparse
import json
import shutil
import tempfile
from datetime import datetime, timedelta
from pathlib import Path
from urllib.request import urlopen
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
DESTINATION = ROOT / "frontend/demo/berthoud-pass"


def write_json(path, data):
    path.write_text(json.dumps(data, allow_nan=False, separators=(",", ":")) + "\n")


def export(forecast_id, data_dir, destination):
    base = f"http://127.0.0.1:8000/forecasts/{forecast_id}"

    def read_api(suffix):
        with urlopen(base + suffix, timeout=60) as response:
            return json.load(response)

    forecast = read_api("")
    if not (
        forecast["id"] == forecast_id
        and forecast["status"] == "completed"
        and forecast["weather_model"] == "hrrr"
        and forecast["duration_hours"] == 3
        and abs(forecast["center_latitude"] - 39.798) < 0.015
        and abs(forecast["center_longitude"] + 105.777) < 0.015
    ):
        raise ValueError("Expected a completed three-hour Berthoud Pass HRRR forecast")

    source = data_dir / "output" / forecast_id
    solver = json.loads((source / "metadata.json").read_text())
    forcing = json.loads((data_dir / "weather" / forecast_id / "metadata.json").read_text())
    if not (solver["forecast_id"] == forcing["forecast_id"] == forecast_id
            and solver["output_speed_units"] == "mph" and solver["timestep_count"] == 3
            and len(forcing["timesteps"]) == len(solver["timesteps"]) == 3):
        raise ValueError("Forcing and solver metadata must describe the same three-hour run")

    files = destination / "files"
    files.mkdir()
    write_json(destination / "forecast.json", forecast)
    settings = {key: solver[key] for key in (
        "solver_type", "initialization_method", "output_wind_height_m",
        "mesh_resolution_m", "vegetation", "output_speed_units", "elevation_crs_epsg",
    )}
    write_json(files / "provenance.json", {
        "forecast_id": forecast_id, "location": "Berthoud Pass, Colorado",
        "center_latitude": forecast["center_latitude"], "center_longitude": forecast["center_longitude"],
        "size_km": forecast["size_km"], "model": "HRRR", "source": forcing["source"],
        "solver": settings, "wind_components_unit": "m/s", "timesteps": forcing["timesteps"],
    })
    for index, timestep in enumerate(forcing["timesteps"]):
        field = read_api(f"/wind-field/{index}")
        valid_time = datetime.fromisoformat(field["valid_time"])
        expected_time = datetime.fromisoformat(forecast["forecast_start"]) + timedelta(hours=index)
        if (field["forecast_id"] != forecast_id or field["timestep_index"] != index
                or field["timestep_count"] != 3 or valid_time != expected_time
                or valid_time != datetime.fromisoformat(timestep["valid_time"])
                or valid_time != datetime.fromisoformat(solver["timesteps"][index]["valid_time"])
                or field["width"] * field["height"] != len(field["u"])
                or len(field["u"]) != len(field["v"]) or not field["u"]):
            raise ValueError(f"Unexpected wind field at timestep {index}")
        write_json(destination / f"wind-{index}.json", field)

    grids = sorted(p for p in source.glob("*_vel.asc")
                   if not p.name.lower().startswith("pastcast-"))
    if len(grids) != 3:
        raise ValueError("Expected three solved velocity grids")
    for speed in grids:
        direction = speed.with_name(speed.name.removesuffix("_vel.asc") + "_ang.asc")
        for grid in (speed, direction):
            shutil.copyfile(grid, files / grid.name)
    entries = [{"filename": p.name, "size_bytes": p.stat().st_size} for p in sorted(files.iterdir())]
    write_json(destination / "output.json", {"forecast_id": forecast_id, "files": entries})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("forecast_id", type=UUID)
    parser.add_argument("--data-dir", type=Path, default=ROOT / "backend/data")
    args = parser.parse_args()
    DESTINATION.parent.mkdir(exist_ok=True)
    if DESTINATION.exists():
        parser.error(f"Already exported to {DESTINATION}")
    with tempfile.TemporaryDirectory(dir=DESTINATION.parent) as staging:
        staged = Path(staging) / "berthoud-pass"
        staged.mkdir()
        export(str(args.forecast_id), args.data_dir, staged)
        staged.rename(DESTINATION)


if __name__ == "__main__":
    main()
