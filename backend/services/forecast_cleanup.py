"""Remove leftover work from a forecast that stopped mid-pipeline.

Path deletion under the data directory is shared with forecast retention.
"""

from __future__ import annotations

import logging
import shutil
import subprocess
import uuid
from pathlib import Path

from config import CONTAINER_DATA_ROOT

from .solver_runner import make_docker_files_writable

logger = logging.getLogger(__name__)


def cleanup_interrupted_forecast(
    *,
    forecast_id: uuid.UUID,
    data_dir: Path,
    solver_image: str,
    elevation_file_path: str | None = None,
) -> bool:
    """Stop leftover solver containers and delete partial forecast files.

    Shared DEM, LCP, and weather caches stay in place. Only this forecast's
    weather grids, solver output, and matching mesh cache are removed.

    Returns True when leftover containers and partial forecast files are gone.
    """
    root = data_dir.resolve()
    if not _stop_solver_containers(solver_image):
        return False

    make_docker_files_writable(root, solver_image)
    weather_dir = root / "weather" / str(forecast_id)
    output_dir = root / "output" / str(forecast_id)
    remove_data_path(weather_dir, root, solver_image)
    remove_data_path(output_dir, root, solver_image)
    mesh_dirs: list[Path] = []
    if elevation_file_path:
        mesh_dirs = _mesh_cache_dirs(root, elevation_file_path)
        for mesh_dir in mesh_dirs:
            remove_data_path(mesh_dir, root, solver_image)

    leftover_paths = [
        path
        for path in (weather_dir, output_dir, *mesh_dirs)
        if path.exists()
    ]
    if leftover_paths:
        logger.warning(
            "Interrupted forecast %s still has leftover paths: %s",
            forecast_id,
            leftover_paths,
        )
        return False
    if _solver_containers_are_running(solver_image):
        logger.warning(
            "Interrupted forecast %s still has leftover solver containers",
            forecast_id,
        )
        return False
    return True


def _stop_solver_containers(solver_image: str) -> bool:
    """Kill running containers from the solver image.

    A killed worker can leave WindNinja or LCP containers running because
    Docker owns those processes.
    """
    container_ids = _list_solver_containers(solver_image)
    if container_ids is None:
        return False

    for container_id in container_ids:
        try:
            subprocess.run(
                ["docker", "kill", container_id],
                check=False,
                capture_output=True,
                text=True,
                timeout=30,
            )
            logger.info("Stopped leftover solver container %s", container_id)
        except (FileNotFoundError, subprocess.TimeoutExpired):
            logger.warning("Could not stop leftover solver container %s", container_id)
            return False
    return True


def _solver_containers_are_running(solver_image: str) -> bool:
    container_ids = _list_solver_containers(solver_image)
    return container_ids is None or bool(container_ids)


def _list_solver_containers(solver_image: str) -> list[str] | None:
    try:
        listed = subprocess.run(
            ["docker", "ps", "-q", "--filter", f"ancestor={solver_image}"],
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        )
    except FileNotFoundError:
        logger.warning("Docker CLI not found while stopping leftover solver containers")
        return None
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        logger.warning("Could not list leftover solver containers")
        return None
    return listed.stdout.split()


def _mesh_cache_dirs(data_dir: Path, elevation_file_path: str) -> list[Path]:
    elevation_path = data_dir / elevation_file_path
    pattern = f"NINJAFOAM_{elevation_path.stem}*"
    return [entry for entry in elevation_path.parent.glob(pattern)]


def remove_data_path(path: Path, data_dir: Path, solver_image: str) -> None:
    """Delete a forecast path under the data directory.

    Tries a normal delete first. If Docker wrote the files as root, retries
    the delete from inside the solver image.
    """
    if not path.exists():
        return
    try:
        path.resolve().relative_to(data_dir.resolve())
    except ValueError:
        logger.warning("Refusing to remove path outside data directory: %s", path)
        return
    try:
        if path.is_dir():
            shutil.rmtree(path)
        else:
            path.unlink()
        logger.info("Removed forecast path %s", path)
        return
    except OSError:
        logger.warning("Could not remove %s directly; retrying through Docker", path)

    _remove_path_with_docker(path, data_dir, solver_image)


def _remove_path_with_docker(path: Path, data_dir: Path, solver_image: str) -> None:
    """Delete a root-owned path that Docker created under the data directory."""
    relative = path.resolve().relative_to(data_dir.resolve())
    container_path = (CONTAINER_DATA_ROOT / relative.as_posix()).as_posix()
    mount = f"{data_dir.resolve()}:{CONTAINER_DATA_ROOT}"
    try:
        subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                mount,
                solver_image,
                "rm",
                "-rf",
                container_path,
            ],
            check=True,
            capture_output=True,
            text=True,
            timeout=60,
        )
        logger.info("Removed forecast path %s through Docker", path)
    except (FileNotFoundError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        logger.warning("Could not remove forecast path %s", path)
