"""Tests for deleting finished forecasts after two days."""

from __future__ import annotations

import uuid
from datetime import timedelta
from pathlib import Path

from sqlalchemy.orm import Session

from config import Settings
from models.enums import ForecastStatus
from models.orm import ElevationTile, Forecast, ForecastArea, LandCoverTile
from services.forecast_retention import delete_expired_forecasts
from tests.conftest import insert_forecast, insert_forecast_area, insert_tiles, utc

NOW = utc(2026, 12, 30, 16)


def test_deletes_finished_forecasts_older_than_two_days(
    db_session: Session,
    test_settings: Settings,
) -> None:
    elev, lcp = insert_tiles(db_session)
    area = insert_forecast_area(db_session)
    expired = insert_forecast(
        db_session,
        elev,
        lcp,
        status=ForecastStatus.completed,
        forecast_area_id=area.id,
    )
    expired.created_at = NOW - timedelta(days=3)
    recent = insert_forecast(
        db_session,
        elev,
        lcp,
        status=ForecastStatus.completed,
    )
    recent.created_at = NOW - timedelta(hours=12)
    db_session.commit()

    expired_output, expired_weather = _write_run_files(test_settings.data_dir, expired.id)
    recent_output, recent_weather = _write_run_files(test_settings.data_dir, recent.id)
    elevation_file = test_settings.data_dir / "elevation" / "kept.tif"
    elevation_file.write_text("dem")

    deleted_count = delete_expired_forecasts(
        db_session,
        data_dir=test_settings.data_dir,
        solver_image=test_settings.solver_image,
        now=NOW,
    )

    assert deleted_count == 1
    assert db_session.get(Forecast, expired.id) is None
    assert db_session.get(Forecast, recent.id) is not None
    assert db_session.get(ForecastArea, area.id) is not None
    assert db_session.get(ElevationTile, elev.id) is not None
    assert db_session.get(LandCoverTile, lcp.id) is not None
    assert not expired_output.exists()
    assert not expired_weather.exists()
    assert recent_output.exists()
    assert recent_weather.exists()
    assert elevation_file.exists()


def test_keeps_old_forecasts_that_are_still_running(
    db_session: Session,
    test_settings: Settings,
) -> None:
    elev, lcp = insert_tiles(db_session)
    running = insert_forecast(
        db_session,
        elev,
        lcp,
        status=ForecastStatus.running_solver,
    )
    running.created_at = NOW - timedelta(days=3)
    db_session.commit()
    output_dir, weather_dir = _write_run_files(test_settings.data_dir, running.id)

    deleted_count = delete_expired_forecasts(
        db_session,
        data_dir=test_settings.data_dir,
        solver_image=test_settings.solver_image,
        now=NOW,
    )

    assert deleted_count == 0
    assert db_session.get(Forecast, running.id) is not None
    assert output_dir.exists()
    assert weather_dir.exists()


def _write_run_files(data_dir: Path, forecast_id: uuid.UUID) -> tuple[Path, Path]:
    output_dir = data_dir / "output" / str(forecast_id)
    weather_dir = data_dir / "weather" / str(forecast_id)
    output_dir.mkdir(parents=True)
    weather_dir.mkdir(parents=True)
    (output_dir / "wind.asc").write_text("output")
    (weather_dir / "speed.asc").write_text("weather")
    return output_dir, weather_dir
