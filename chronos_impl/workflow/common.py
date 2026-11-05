"""Shared helpers: config, paths, hashing, git info."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parent.parent            # chronos_impl/
DEFAULT_CONFIG = ROOT / "workflow.yaml"
LIMITATIONS = ROOT / "docs" / "limitations_chronos2.md"


# Paths are read from the environment on every call so tests can point them at a temp folder.
def data_dir() -> Path:
    """Downloaded input, model table and split files (EA_DATA_DIR overrides it)."""
    return Path(os.environ.get("EA_DATA_DIR", ROOT / "data")).resolve()


def work_dir() -> Path:
    """Where reports/ (latest results) and the MLflow store live (EA_WORKDIR overrides it)."""
    return Path(os.environ.get("EA_WORKDIR", ROOT)).resolve()


def processed_path(cfg: dict) -> Path:
    return data_dir() / "processed" / f"model_input_{cfg['zone']}.csv"


def processed_meta_path(cfg: dict) -> Path:
    return data_dir() / "processed" / f"model_input_{cfg['zone']}.meta.json"


def split_path(cfg: dict) -> Path:
    return data_dir() / "splits" / f"split_{cfg['zone']}_{cfg['split']['version']}.json"


def reports_dir() -> Path:
    return work_dir() / "reports"


def load_config(path: str | Path | None = None) -> dict[str, Any]:
    path = Path(path) if path else DEFAULT_CONFIG
    with open(path, encoding="utf-8") as f:
        cfg = yaml.safe_load(f)
    cfg["_config_path"] = str(path)
    return cfg


def sha256_file(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def write_json(path: str | Path, obj: Any) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=2, ensure_ascii=False, default=str)
        f.write("\n")


def read_json(path: str | Path) -> Any:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def git_info() -> dict[str, str]:
    """Commit hash and whether there are uncommitted changes (for the run record)."""
    def run(*args: str) -> str:
        try:
            return subprocess.run(["git", *args], cwd=ROOT, capture_output=True,
                                  text=True, timeout=10).stdout.strip()
        except Exception:
            return ""
    commit = run("rev-parse", "HEAD") or "unknown"
    dirty = run("status", "--porcelain")
    return {"git_commit": commit, "git_dirty": str(bool(dirty)).lower()}


def flatten(d: dict, prefix: str = "") -> dict:
    out = {}
    for k, v in d.items():
        if k.startswith("_"):
            continue
        key = f"{prefix}{k}"
        if isinstance(v, dict):
            out.update(flatten(v, key + "."))
        else:
            out[key] = v
    return out
