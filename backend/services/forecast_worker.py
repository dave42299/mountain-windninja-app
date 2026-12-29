"""Pick up queued forecasts and run the solver pipeline.

The API inserts a ``queued`` row and returns. This worker is the process
that takes that row and runs terrain, weather, and solver work.
"""

from __future__ import annotations

import logging
import time

from sqlalchemy import Select, select
from sqlalchemy.orm import Session, sessionmaker

from config import Settings
from config import settings as app_settings
from models.database import build_engine, build_session_factory
from models.enums import ForecastStatus
from models.orm import ElevationTile, Forecast

from .forecast_cleanup import cleanup_interrupted_forecast
from .forecast_pipeline import (
    fail_forecast,
    run_forecast_pipeline,
    update_forecast_status,
)

logger = logging.getLogger(__name__)

POLL_INTERVAL_SECONDS = 1.0
MAX_INTERRUPT_RETRIES = 3
INTERRUPTED_STATUSES = (
    ForecastStatus.fetching_terrain,
    ForecastStatus.fetching_weather,
    ForecastStatus.running_solver,
)
INTERRUPT_RETRY_LIMIT_MESSAGE = (
    "Forecast was interrupted too many times and will not be retried."
)
CLEANUP_FAILED_MESSAGE = (
    "Could not clean leftover work from the interrupted forecast."
)


def select_oldest_queued_forecast() -> Select[tuple[Forecast]]:
    """Select the oldest queued forecast.

    On PostgreSQL the query locks that row and skips rows another worker
    already locked, so two workers cannot take the same forecast.
    """
    return (
        select(Forecast)
        .where(Forecast.status == ForecastStatus.queued)
        .order_by(Forecast.created_at)
        .limit(1)
        .with_for_update(skip_locked=True)
    )


def take_oldest_queued_forecast(session: Session) -> Forecast | None:
    """Take the oldest queued forecast and mark it as started.

    The status change is committed before the row lock is released.
    """
    forecast = session.scalars(select_oldest_queued_forecast()).first()
    if forecast is None:
        return None

    update_forecast_status(session, forecast, ForecastStatus.fetching_terrain)
    logger.info("Started forecast %s", forecast.id)
    return forecast


def run_next_forecast(
    *,
    settings: Settings,
    session_factory: sessionmaker[Session],
) -> bool:
    """Take one queued forecast and run its pipeline.

    Returns True when a forecast was started, False when the queue was empty.
    """
    session = session_factory()
    try:
        forecast = take_oldest_queued_forecast(session)
        if forecast is None:
            return False
        forecast_id = forecast.id
        center_latitude = forecast.center_latitude
        center_longitude = forecast.center_longitude
        size_km = forecast.size_km
    finally:
        session.close()

    run_forecast_pipeline(
        forecast_id,
        center_latitude=center_latitude,
        center_longitude=center_longitude,
        size_km=size_km,
        settings=settings,
        session_factory=session_factory,
    )
    return True


def retry_interrupted_forecasts(
    session: Session,
    settings: Settings,
) -> None:
    """Clean up and requeue forecasts that were running when the worker stopped.

    Genuine pipeline failures stay failed. A forecast that has already been
    interrupted ``MAX_INTERRUPT_RETRIES`` times is failed on the next interrupt.
    """
    interrupted = session.scalars(
        select(Forecast).where(Forecast.status.in_(INTERRUPTED_STATUSES))
    ).all()
    for forecast in interrupted:
        elevation_file_path = None
        if forecast.elevation_tile_id is not None:
            tile = session.get(ElevationTile, forecast.elevation_tile_id)
            if tile is not None:
                elevation_file_path = tile.file_path

        cleaned = cleanup_interrupted_forecast(
            forecast_id=forecast.id,
            data_dir=settings.data_dir,
            solver_image=settings.solver_image,
            elevation_file_path=elevation_file_path,
        )
        if not cleaned:
            fail_forecast(session, forecast, CLEANUP_FAILED_MESSAGE)
            continue

        forecast.interrupt_count += 1
        if forecast.interrupt_count > MAX_INTERRUPT_RETRIES:
            fail_forecast(session, forecast, INTERRUPT_RETRY_LIMIT_MESSAGE)
            continue

        forecast.status = ForecastStatus.queued
        forecast.error_message = None
        forecast.completed_at = None
        session.commit()
        logger.info(
            "Requeued interrupted forecast %s after cleanup (interrupt_count=%d)",
            forecast.id,
            forecast.interrupt_count,
        )


def run_forecast_worker(
    *,
    settings: Settings,
    session_factory: sessionmaker[Session],
    poll_interval_seconds: float = POLL_INTERVAL_SECONDS,
) -> None:
    """Poll for queued forecasts until the process is stopped."""
    logger.info("Forecast worker started")
    while True:
        started = run_next_forecast(
            settings=settings,
            session_factory=session_factory,
        )
        if not started:
            time.sleep(poll_interval_seconds)


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    engine = build_engine(app_settings.database_url)
    session_factory = build_session_factory(engine)
    session = session_factory()
    try:
        retry_interrupted_forecasts(session, app_settings)
    finally:
        session.close()
    run_forecast_worker(settings=app_settings, session_factory=session_factory)


if __name__ == "__main__":
    main()
