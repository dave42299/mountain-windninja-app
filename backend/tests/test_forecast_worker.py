"""Tests for taking queued forecasts and running them in the local worker."""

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
from services.forecast_cleanup import cleanup_interrupted_forecast
from services.forecast_worker import (
    CLEANUP_FAILED_MESSAGE,
    INTERRUPT_RETRY_LIMIT_MESSAGE,
    MAX_INTERRUPT_RETRIES,
    retry_interrupted_forecasts,
    run_next_forecast,
    select_oldest_queued_forecast,
    take_oldest_queued_forecast,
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


class TestTakeOldestQueuedForecast:
    def test_takes_oldest_queued_forecast(self, db_session: Session) -> None:
        elev, lcp = insert_tiles(db_session)
        first = insert_forecast(db_session, elev, lcp, status=ForecastStatus.queued)
        second = insert_forecast(db_session, elev, lcp, status=ForecastStatus.queued)
        first.created_at = utc(2026, 5, 15, 6)
        second.created_at = utc(2026, 5, 15, 7)
        db_session.commit()

        taken = take_oldest_queued_forecast(db_session)

        assert taken is not None
        assert taken.id == first.id
        assert taken.status == ForecastStatus.fetching_terrain
        assert taken.started_at is not None

        remaining = take_oldest_queued_forecast(db_session)
        assert remaining is not None
        assert remaining.id == second.id

        assert take_oldest_queued_forecast(db_session) is None

    def test_ignores_forecasts_that_are_not_queued(self, db_session: Session) -> None:
        elev, lcp = insert_tiles(db_session)
        insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.fetching_terrain,
        )
        db_session.commit()

        assert take_oldest_queued_forecast(db_session) is None

    def test_postgresql_select_skips_rows_another_worker_locked(self) -> None:
        compiled = str(
            select_oldest_queued_forecast().compile(dialect=postgresql.dialect())
        )
        assert "FOR UPDATE SKIP LOCKED" in compiled


class TestRunNextForecast:
    @patch("services.forecast_pipeline.run_solver_for_forecast")
    @patch("services.forecast_pipeline.prepare_weather_for_forecast")
    @patch("services.forecast_pipeline.ensure_tiles_for_forecast")
    def test_starts_and_completes_queued_forecast(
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

        started = run_next_forecast(
            settings=test_settings,
            session_factory=session_factory,
        )

        assert started is True
        db_session.refresh(forecast)
        assert forecast.status == ForecastStatus.completed
        mock_terrain.assert_called_once()
        mock_weather.assert_called_once()
        mock_solver.assert_called_once()

        assert run_next_forecast(
            settings=test_settings,
            session_factory=session_factory,
        ) is False


class TestRetryInterruptedForecasts:
    @patch("services.forecast_cleanup.make_docker_files_writable")
    @patch("services.forecast_cleanup.subprocess.run")
    def test_requeues_interrupted_forecasts_and_leaves_other_statuses(
        self,
        mock_run: MagicMock,
        mock_writable: MagicMock,
        db_session: Session,
        test_settings: Settings,
    ) -> None:
        mock_run.return_value = MagicMock(stdout="", stderr="", returncode=0)
        elev, lcp = insert_tiles(db_session)
        interrupted = insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.fetching_weather,
        )
        queued = insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.queued,
        )
        completed = insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.completed,
        )
        failed = insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.failed,
        )
        failed.error_message = "DEM download failed"
        db_session.commit()

        leftover_weather = test_settings.data_dir / "weather" / str(interrupted.id)
        leftover_weather.mkdir(parents=True)
        (leftover_weather / "speed.asc").write_text("partial")

        retry_interrupted_forecasts(db_session, test_settings)

        db_session.refresh(interrupted)
        db_session.refresh(queued)
        db_session.refresh(completed)
        db_session.refresh(failed)
        assert interrupted.status == ForecastStatus.queued
        assert interrupted.interrupt_count == 1
        assert queued.status == ForecastStatus.queued
        assert queued.interrupt_count == 0
        assert completed.status == ForecastStatus.completed
        assert failed.status == ForecastStatus.failed
        assert failed.error_message == "DEM download failed"
        assert not leftover_weather.exists()
        mock_writable.assert_called()

    @patch("services.forecast_cleanup.make_docker_files_writable")
    @patch("services.forecast_cleanup.subprocess.run")
    def test_stops_leftover_solver_containers_before_retry(
        self,
        mock_run: MagicMock,
        mock_writable: MagicMock,
        db_session: Session,
        test_settings: Settings,
    ) -> None:
        ps_calls = {"count": 0}

        def fake_run(command, **kwargs):
            if command[:3] == ["docker", "ps", "-q"]:
                ps_calls["count"] += 1
                stdout = "leftover123\n" if ps_calls["count"] == 1 else ""
                return MagicMock(stdout=stdout, stderr="", returncode=0)
            return MagicMock(stdout="", stderr="", returncode=0)

        mock_run.side_effect = fake_run
        elev, lcp = insert_tiles(db_session)
        forecast = insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.running_solver,
        )
        db_session.commit()

        retry_interrupted_forecasts(db_session, test_settings)

        kill_commands = [
            call.args[0]
            for call in mock_run.call_args_list
            if call.args and call.args[0][:2] == ["docker", "kill"]
        ]
        assert ["docker", "kill", "leftover123"] in kill_commands
        db_session.refresh(forecast)
        assert forecast.status == ForecastStatus.queued
        mock_writable.assert_called()

    @patch("services.forecast_cleanup.make_docker_files_writable")
    @patch("services.forecast_cleanup.subprocess.run")
    def test_retry_removes_mesh_cache_for_interrupted_forecast(
        self,
        mock_run: MagicMock,
        mock_writable: MagicMock,
        db_session: Session,
        test_settings: Settings,
    ) -> None:
        mock_run.return_value = MagicMock(stdout="", stderr="", returncode=0)
        elev, lcp = insert_tiles(db_session)
        forecast = insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.running_solver,
        )
        db_session.commit()

        elevation_path = test_settings.data_dir / elev.file_path
        elevation_path.parent.mkdir(parents=True, exist_ok=True)
        elevation_path.write_text("dem")
        mesh_dir = elevation_path.parent / f"NINJAFOAM_{elevation_path.stem}_mesh"
        mesh_dir.mkdir()

        retry_interrupted_forecasts(db_session, test_settings)

        db_session.refresh(forecast)
        assert forecast.status == ForecastStatus.queued
        assert not mesh_dir.exists()
        assert elevation_path.is_file()
        mock_writable.assert_called()

    @patch("services.forecast_worker.cleanup_interrupted_forecast", return_value=False)
    def test_does_not_retry_when_leftover_cleanup_fails(
        self,
        mock_cleanup: MagicMock,
        db_session: Session,
        test_settings: Settings,
    ) -> None:
        elev, lcp = insert_tiles(db_session)
        forecast = insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.running_solver,
        )
        db_session.commit()

        retry_interrupted_forecasts(db_session, test_settings)

        db_session.refresh(forecast)
        assert forecast.status == ForecastStatus.failed
        assert forecast.error_message == CLEANUP_FAILED_MESSAGE
        mock_cleanup.assert_called_once()

    @patch("services.forecast_cleanup.make_docker_files_writable")
    @patch("services.forecast_cleanup.subprocess.run")
    def test_cleanup_removes_partial_forecast_files_and_keeps_shared_caches(
        self,
        mock_run: MagicMock,
        mock_writable: MagicMock,
        db_session: Session,
        test_settings: Settings,
    ) -> None:
        mock_run.return_value = MagicMock(stdout="", stderr="", returncode=0)
        elev, lcp = insert_tiles(db_session)
        forecast = insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.running_solver,
        )
        db_session.commit()

        data_dir = test_settings.data_dir
        weather_dir = data_dir / "weather" / str(forecast.id)
        output_dir = data_dir / "output" / str(forecast.id)
        weather_dir.mkdir(parents=True)
        output_dir.mkdir(parents=True)
        (weather_dir / "speed.asc").write_text("partial")
        (output_dir / "wind.asc").write_text("partial")

        elevation_path = data_dir / elev.file_path
        elevation_path.parent.mkdir(parents=True, exist_ok=True)
        elevation_path.write_text("dem")
        mesh_dir = elevation_path.parent / f"NINJAFOAM_{elevation_path.stem}_mesh"
        mesh_dir.mkdir()
        (mesh_dir / "log.ninja").write_text("partial")

        other_weather = data_dir / "weather" / "other-forecast"
        other_weather.mkdir(parents=True)
        (other_weather / "speed.asc").write_text("keep")

        cleanup_interrupted_forecast(
            forecast_id=forecast.id,
            data_dir=data_dir,
            solver_image=test_settings.solver_image,
            elevation_file_path=elev.file_path,
        )

        assert not weather_dir.exists()
        assert not output_dir.exists()
        assert not mesh_dir.exists()
        assert elevation_path.is_file()
        assert (other_weather / "speed.asc").is_file()
        mock_writable.assert_called_once()

    @patch("services.forecast_cleanup.make_docker_files_writable")
    @patch("services.forecast_cleanup.subprocess.run")
    def test_fails_forecast_after_interrupt_retry_limit(
        self,
        mock_run: MagicMock,
        mock_writable: MagicMock,
        db_session: Session,
        test_settings: Settings,
    ) -> None:
        mock_run.return_value = MagicMock(stdout="", stderr="", returncode=0)
        elev, lcp = insert_tiles(db_session)
        forecast = insert_forecast(
            db_session, elev, lcp, status=ForecastStatus.running_solver,
        )
        forecast.interrupt_count = MAX_INTERRUPT_RETRIES
        db_session.commit()

        retry_interrupted_forecasts(db_session, test_settings)

        db_session.refresh(forecast)
        assert forecast.status == ForecastStatus.failed
        assert forecast.error_message == INTERRUPT_RETRY_LIMIT_MESSAGE
        assert forecast.interrupt_count == MAX_INTERRUPT_RETRIES + 1
        mock_writable.assert_called()
