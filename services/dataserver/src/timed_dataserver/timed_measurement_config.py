"""Private, read-only CellProfiler export folders keyed by TIMED collection."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from contextlib import suppress
from pathlib import Path

from .paths import PathAccessError, PrivateFolders, RootGuard


def parse_timed_measurement_mappings(values: Sequence[str], option: str) -> dict[Path, Path]:
    """Parse one repeated COLLECTION=FOLDER option without touching the filesystem."""
    mappings: dict[Path, Path] = {}
    for value in values:
        collection_text, separator, root_text = value.partition("=")
        if not separator or "=" in root_text or not collection_text or not root_text:
            raise ValueError(f"{option} requires one non-empty COLLECTION=FOLDER mapping")
        collection = Path(collection_text).expanduser()
        root = Path(root_text).expanduser()
        if not collection.is_absolute() or not root.is_absolute():
            raise ValueError(f"{option} paths must be absolute")
        if collection in mappings:
            raise ValueError(f"{option} repeats a collection path")
        mappings[collection] = root
    return mappings


def resolve_timed_measurement_mappings(
    mappings: Mapping[Path, Path], guard: RootGuard
) -> dict[Path, Path]:
    """Resolve collection keys and keep optional export roots outside the browsing API."""
    resolved: dict[Path, Path] = {}
    for collection_path, root_path in mappings.items():
        try:
            collection = guard.resolve(str(collection_path))
        except PathAccessError as exc:
            raise ValueError(f"Invalid TIMED measurement collection: {exc}") from exc
        if not collection.is_dir():
            raise ValueError("Configured TIMED measurement collection is not a directory")
        if collection in resolved:
            raise ValueError("TIMED measurement configuration repeats a collection")
        root = root_path.expanduser().resolve(strict=False)
        if any(data_root.is_relative_to(root) for data_root in guard.roots):
            raise ValueError("TIMED measurement folders cannot contain a data root")
        if collection.is_relative_to(root):
            raise ValueError("TIMED measurement folders cannot contain their collection")
        resolved[collection] = root
    return resolved


def measurement_private_folders(roots: Sequence[Path], guard: RootGuard) -> PrivateFolders:
    """Keep every configured folder private, including ones left out of service."""
    paths: set[Path] = set()
    for path in roots:
        folder = path.expanduser().absolute()
        paths.add(folder)
        # The configured path is still private when the account cannot resolve it.
        with suppress(OSError):
            paths.add(folder.resolve(strict=False))
    return PrivateFolders(roots=frozenset(paths), data_roots=guard.roots)
