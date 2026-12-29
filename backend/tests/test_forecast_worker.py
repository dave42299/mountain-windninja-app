"""Tests for queued-forecast claiming and the local worker."""

from __future__ import annotations

import uuid
from unittest.mock import MagicMock, patch

from fastapi.testclient import TestClient
from sqlalchemy.dialects import postgresql
from sqlalchemy.orm import Session

from api.deps import get_db
from api.main import app
from config import Settings
from models.enums import ForecastStatus
from models.orm import Forecast
from services.forecast_worker import (
    claim_queued_forecast,
    queued_forecast_claim_statement,
    run_next_forecast,
)
from services.terrain import ForecastTerrainTiles
from services.terrain_geometry import Wgs84BoundingBox
from tests.conftest import (
    BERTHOUD_LAT,
    BERTHOUD_LON,
    BERTHOUD_SIZE_KM,
    insert_forecast,
    insert_tiles,
    utc,
)


def _terrain_result(elev, lcp) -> ForecastTerrainTiles:
    bbox = Wgs84BoundingBox(north=39.85, east=-105.65, south=39.65, west=-105.85)
    return ForecastTerrainTiles(
        elevation_tile=elev,
        land_cover_tile=lcp,
        user_bbox=bbox,
        padded_bbox=bbox,
    )


class TestCreateForecastQueuesOnly:
    def test_post_leaves_forecast_queued(self, session_factory) -> None:
        def _override_db():
            session = session_factory()
            try:
                yield session
            finally:
                session.close()

        app.dependency_overrides[get_db] = _override_db
        try:
            with TestClient(app) as client:
                response = client.post(
                    "/forecasts/",
                    json={
                        "latitude": BERTHOUD_LAT,
                        "longitude": BERTHOUD_LON,
                        "size_km": BERTHOUD_SIZE_KM,
                        "forecast_start": "2026-05-15T06:00:00Z",
                        "duration_hours": 3,
                    },
                )
        finally:
            app.dependency_overrides.clear()

        assert response.status_code == 201
        forecast_id = uuid.UUID(response.json()["id"])
        assert response.json()["status"] == "queued"

        stored_session = session_factory()
        try:
            stored = stored_session.get(Forecast, forecast_id)
            assert stored is not None
            assert stored.status == ForecastStatus.queued
            assert stored.started_at is None
        finally:
            stored_session.close()


class TestClaimQueuedForecast:
    def test_claims_oldest_queued_forecast(self, db_session: Session) -> None:
        elev, lcp = insert_tiles(db_session)
        first = insert_forecast(db_session, elev, lcp, status=ForecastStatus.queued)
        second = insert_forecast(db_session, elev, lcp, status=ForecastStatus.queued)
        first.created_at = utc(2026, 5, 15, 6)
        second.created_at = utc(2026, 5, 15, 7)
        db_session.commit()

        claimed = claim_queued_forecast(db_session)

        assert claimed is not None
        assert claimed.id == first.id
        assert claimed.status == ForecastStatus.fetching_terrain
        assert claimed.started_at is not None

        remaining = claim_queued_forecast(db_session)
        assert remaining is not None
        assert remaining.id == second.id

        assert claim_queued_forecast(db_session) is None

    def test_ignores_forecasts_that_are_not_queued(self, db_session: Session) -> None:
        elev, lcp = insert_tiles(db_session)
        insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.fetching_terrain,
        )
        db_session.commit()

        assert claim_queued_forecast(db_session) is None

    def test_postgresql_claim_query_skips_locked_rows(self) -> None:
        compiled = str(
            queued_forecast_claim_statement().compile(dialect=postgresql.dialect())
        )
        assert "FOR UPDATE SKIP LOCKED" in compiled


class TestRunNextForecast:
    @patch("services.forecast_pipeline.run_solver_for_forecast")
    @patch("services.forecast_pipeline.prepare_weather_for_forecast")
    @patch("services.forecast_pipeline.ensure_tiles_for_forecast")
    def test_claims_and_completes_queued_forecast(
        self,
        mock_terrain: MagicMock,
        mock_weather: MagicMock,
        mock_solver: MagicMock,
        db_session: Session,
        session_factory,
        test_settings: Settings,
    ) -> None:
        elev, lcp = insert_tiles(db_session)
        forecast = insert_forecast(db_session, elev, lcp, status=ForecastStatus.queued)
        db_session.commit()
        mock_terrain.return_value = _terrain_result(elev, lcp)

        claimed = run_next_forecast(
            settings=test_settings,
            session_factory=session_factory,
        )

        assert claimed is True
        db_session.refresh(forecast)
        assert forecast.status == ForecastStatus.completed
        mock_terrain.assert_called_once()
        mock_weather.assert_called_once()
        mock_solver.assert_called_once()

        assert run_next_forecast(
            settings=test_settings,
            session_factory=session_factory,
        ) is False
