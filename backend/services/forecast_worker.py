"""Claim queued forecasts and run the solver pipeline.

The API inserts a ``queued`` row and returns. This worker is the process
that claims that row and runs terrain, weather, and solver work.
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
from models.orm import Forecast

from .forecast_pipeline import run_forecast_pipeline, update_forecast_status

logger = logging.getLogger(__name__)

POLL_INTERVAL_SECONDS = 1.0


def queued_forecast_claim_statement() -> Select[tuple[Forecast]]:
    """Return the PostgreSQL claim query for the oldest queued forecast."""
    return (
        select(Forecast)
        .where(Forecast.status == ForecastStatus.queued)
        .order_by(Forecast.created_at)
        .limit(1)
        .with_for_update(skip_locked=True)
    )


def claim_queued_forecast(session: Session) -> Forecast | None:
    """Lock the oldest queued forecast and mark it as started.

    PostgreSQL uses ``FOR UPDATE SKIP LOCKED`` so two workers cannot claim
    the same row. The status change is committed before the lock is released.
    """
    forecast = session.scalars(queued_forecast_claim_statement()).first()
    if forecast is None:
        return None

    update_forecast_status(session, forecast, ForecastStatus.fetching_terrain)
    logger.info("Claimed forecast %s", forecast.id)
    return forecast


def run_next_forecast(
    *,
    settings: Settings,
    session_factory: sessionmaker[Session],
) -> bool:
    """Claim one queued forecast and run its pipeline.

    Returns True when a forecast was claimed, False when the queue was empty.
    """
    session = session_factory()
    try:
        forecast = claim_queued_forecast(session)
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


def run_forecast_worker(
    *,
    settings: Settings,
    session_factory: sessionmaker[Session],
    poll_interval_seconds: float = POLL_INTERVAL_SECONDS,
) -> None:
    """Poll for queued forecasts until the process is stopped."""
    logger.info("Forecast worker started")
    while True:
        claimed = run_next_forecast(
            settings=settings,
            session_factory=session_factory,
        )
        if not claimed:
            time.sleep(poll_interval_seconds)


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    engine = build_engine(app_settings.database_url)
    session_factory = build_session_factory(engine)
    run_forecast_worker(settings=app_settings, session_factory=session_factory)


if __name__ == "__main__":
    main()
