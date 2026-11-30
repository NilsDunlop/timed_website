"""Build the packaged CellProfiler column dictionary from a v1 object manifest."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

_DIGEST = "f1589ac7a9604c19009a6dba64b519e7956e1af27fa90f2b56bc2b9e20bdd73b"
_DESTINATION = (
    Path(__file__).resolve().parents[1]
    / "services/dataserver/src/timed_dataserver/timed_measurement_v1.json"
)


def build(manifest: Path) -> str:
    record = json.loads(manifest.read_text(encoding="utf-8"))
    declaration = record["declaration"]
    identity = record["identity"]["featurizer"]
    digest = hashlib.sha256(json.dumps(declaration, sort_keys=True).encode()).hexdigest()
    if identity != {"name": "cellprofiler", "version": "1", "declaration_digest": _DIGEST}:
        raise ValueError("Unrecognized CellProfiler export identity")
    if digest != _DIGEST:
        raise ValueError("CellProfiler declaration does not match the verified v1 digest")

    columns = [
        [column["name"], column["unit"], column["definition"]]
        for column in declaration["columns"]
        if column["role"] == "feature" and column["dtype"] == "float64"
    ]
    if len(columns) != 916 or len({column[0] for column in columns}) != 916:
        raise ValueError("Expected 916 distinct numeric CellProfiler features")

    # Permit ordinary line-based review of generated records without copying the
    # producer's key/support columns or any dataset rows into the package.
    metadata = {
        "identity": identity,
        "producer_commit": record["identity"]["code"]["commit"],
        "cp_measure": record["identity"]["code"]["libraries"]["cp_measure"],
        "parameters": declaration["parameters"],
    }
    header = json.dumps(metadata, ensure_ascii=True, indent=2)[:-2]
    rows = ",\n".join("    " + json.dumps(row, ensure_ascii=True) for row in columns)
    return f'{header},\n  "columns": [\n{rows}\n  ]\n}}\n'


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--output", type=Path, default=_DESTINATION)
    arguments = parser.parse_args()
    arguments.output.write_text(build(arguments.manifest), encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
