"""Forecast job pipeline: terrain, weather, solver, and status updates.

The HTTP layer queues a forecast and returns. This module owns the
background work that moves a queued forecast through the solver path.
"""

from __future__ import annotations

import logging
import uuid
from datetime import UTC, datetime

from sqlalchemy.orm import Session, sessionmaker

from config import Settings
from models.enums import ForecastStatus
from models.orm import Forecast

from .solver import (
    SolverConfigError,
    SolverExecutionError,
    run_solver_for_forecast,
)
from .terrain import (
    TerrainDemError,
    TerrainLcpError,
    TerrainOutsideUsError,
    ensure_tiles_for_forecast,
)
from .weather import (
    WeatherDownloadError,
    WeatherError,
    WeatherTimeRangeError,
    prepare_weather_for_forecast,
)

logger = logging.getLogger(__name__)


def run_forecast_pipeline(
    forecast_id: uuid.UUID,
    *,
    center_latitude: float,
    center_longitude: float,
    size_km: float,
    settings: Settings,
    session_factory: sessionmaker[Session],
) -> None:
    """Resolve terrain, fetch weather, and run the solver for one forecast.

    Uses an injected session factory so status updates are committed
    independently of the request lifecycle. Settings are captured at
    dispatch time rather than re-reading the global singleton.
    """
    session: Session = session_factory()
    try:
        forecast = session.get(Forecast, forecast_id)
        if forecast is None:
            logger.error("Forecast pipeline: forecast %s not found", forecast_id)
            return

        update_forecast_status(session, forecast, ForecastStatus.fetching_terrain)

        try:
            tiles = ensure_tiles_for_forecast(
                session,
                center_latitude=center_latitude,
                center_longitude=center_longitude,
                size_km=size_km,
                data_dir=settings.data_dir,
                solver_image=settings.solver_image,
                lcp_subprocess_timeout_seconds=settings.terrain_lcp_subprocess_timeout_seconds,
            )
        except TerrainOutsideUsError as exc:
            fail_forecast(session, forecast, str(exc))
            return
        except (TerrainDemError, TerrainLcpError) as exc:
            fail_forecast(session, forecast, str(exc))
            return

        forecast.elevation_tile_id = tiles.elevation_tile.id
        forecast.land_cover_tile_id = tiles.land_cover_tile.id
        session.commit()

        update_forecast_status(session, forecast, ForecastStatus.fetching_weather)

        try:
            weather_grids = prepare_weather_for_forecast(
                forecast_id=str(forecast_id),
                forecast_start=forecast.forecast_start,
                duration_hours=forecast.duration_hours,
                weather_model=forecast.weather_model,
                elevation_tile=tiles.elevation_tile,
                data_dir=settings.data_dir,
            )
        except (WeatherTimeRangeError, WeatherError) as exc:
            fail_forecast(session, forecast, str(exc))
            return
        except WeatherDownloadError as exc:
            fail_forecast(session, forecast, str(exc))
            return

        update_forecast_status(session, forecast, ForecastStatus.running_solver)

        try:
            run_solver_for_forecast(
                forecast_id=str(forecast_id),
                weather_grids=weather_grids,
                elevation_tile=tiles.elevation_tile,
                solver_type=forecast.solver_type,
                output_wind_height=forecast.output_wind_height,
                data_dir=settings.data_dir,
                solver_image=settings.solver_image,
                solver_threads=settings.solver_threads,
                solver_timeout_seconds=settings.solver_timeout_seconds,
                solver_max_retries=settings.solver_max_retries,
                solver_mesh_resolution=settings.solver_mesh_resolution,
                solver_vegetation=settings.solver_vegetation,
            )
        except (SolverConfigError, SolverExecutionError) as exc:
            fail_forecast(session, forecast, str(exc))
            return

        update_forecast_status(session, forecast, ForecastStatus.completed)

    except Exception as exc:
        logger.exception("Unhandled error in forecast pipeline: %s", forecast_id)
        try:
            forecast = session.get(Forecast, forecast_id)
            if forecast is not None:
                fail_forecast(session, forecast, f"Internal error: {exc}")
        except Exception:
            logger.exception("Failed to record error for forecast %s", forecast_id)
    finally:
        session.close()


def update_forecast_status(
    session: Session,
    forecast: Forecast,
    status: ForecastStatus,
) -> None:
    forecast.status = status
    if status == ForecastStatus.fetching_terrain and forecast.started_at is None:
        forecast.started_at = datetime.now(UTC)
    if status == ForecastStatus.completed:
        forecast.completed_at = datetime.now(UTC)
    session.commit()
    logger.info("Forecast %s -> %s", forecast.id, status.value)


def fail_forecast(
    session: Session,
    forecast: Forecast,
    error_message: str,
) -> None:
    forecast.status = ForecastStatus.failed
    forecast.error_message = error_message
    forecast.completed_at = datetime.now(UTC)
    session.commit()
    logger.warning("Forecast %s failed: %s", forecast.id, error_message)
