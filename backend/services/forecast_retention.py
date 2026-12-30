"""Delete finished forecasts after they are two days old."""

from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from config import settings as app_settings
from models.database import build_engine, build_session_factory
from models.enums import ForecastStatus
from models.orm import Forecast

from .forecast_cleanup import remove_data_path

logger = logging.getLogger(__name__)

FORECAST_RETENTION = timedelta(days=2)
FINISHED_STATUSES = (
    ForecastStatus.completed,
    ForecastStatus.failed,
    ForecastStatus.cancelled,
)


def delete_expired_forecasts(
    session: Session,
    *,
    data_dir: Path,
    solver_image: str,
    now: datetime | None = None,
) -> int:
    """Delete finished forecasts older than two days and their run files.

    Saved locations, DEM tiles, and LCP tiles stay in place. Queued and
    running forecasts stay even if they are older than two days.

    Returns the number of forecast rows deleted.
    """
    cutoff = (now or datetime.now(UTC)) - FORECAST_RETENTION
    expired_forecasts = session.scalars(
        select(Forecast).where(
            Forecast.status.in_(FINISHED_STATUSES),
            Forecast.created_at < cutoff,
        )
    ).all()

    deleted_count = 0
    root = data_dir.resolve()
    for forecast in expired_forecasts:
        weather_dir = root / "weather" / str(forecast.id)
        output_dir = root / "output" / str(forecast.id)
        remove_data_path(weather_dir, root, solver_image)
        remove_data_path(output_dir, root, solver_image)
        if weather_dir.exists() or output_dir.exists():
            logger.warning(
                "Keeping expired forecast %s because its files could not be removed",
                forecast.id,
            )
            continue
        session.delete(forecast)
        deleted_count += 1

    session.commit()
    logger.info("Deleted %s expired forecasts", deleted_count)
    return deleted_count


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    engine = build_engine(app_settings.database_url)
    session_factory: sessionmaker[Session] = build_session_factory(engine)
    session = session_factory()
    try:
        delete_expired_forecasts(
            session,
            data_dir=app_settings.data_dir,
            solver_image=app_settings.solver_image,
        )
    finally:
        session.close()


if __name__ == "__main__":
    main()
