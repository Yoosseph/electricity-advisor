"""Config + secrets. Secrets come from chronos_impl/.env (git-ignored)."""
from __future__ import annotations

import os
from datetime import date, timedelta
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent          # chronos_impl/
DATA = Path(os.environ.get("DATAPREP_DATA_DIR", ROOT / "data"))
RAW = DATA / "raw"
PROCESSED = DATA / "processed"


def load_config(path: str | Path | None = None) -> dict:
    with open(path or ROOT / "config.yaml", encoding="utf-8") as f:
        cfg = yaml.safe_load(f)
    if str(cfg["end_date"]).lower() == "auto":
        cfg["end_date"] = (date.today() - timedelta(days=1)).isoformat()
    cfg["start_date"], cfg["end_date"] = str(cfg["start_date"]), str(cfg["end_date"])
    return cfg


def entsoe_credentials() -> tuple[str, str]:
    try:
        from dotenv import load_dotenv
        load_dotenv(ROOT / ".env")
    except ImportError:
        pass
    from urllib.parse import parse_qs, urlsplit, urlunsplit

    key = os.environ.get("ENTSOE_API_KEY", "").strip()
    url = os.environ.get("ENTSOE_API_URL", "https://web-api.tp.entsoe.eu/api").strip()
    # The URL must be the bare endpoint. If a full example query was pasted in
    # (documentType=..., periodStart=..., securityToken=...), drop the query part:
    # the pipeline sets those parameters itself, and ENTSO-E rejects duplicates.
    parts = urlsplit(url)
    if parts.query:
        token = parse_qs(parts.query).get("securityToken", [""])[0]
        if token and (not key or key.startswith("put-your")):
            key = token
        url = urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))
        print("  note: ENTSOE_API_URL contained query parameters; using only " + url)
    if not key or key.startswith("put-your"):
        raise SystemExit(
            "ENTSOE_API_KEY is missing. Copy chronos_impl/.env.example to chronos_impl/.env "
            "and paste your ENTSO-E security token there.")
    return key, url


def utc_range(cfg: dict):
    """UTC bounds covering the local days start_date..end_date (end exclusive)."""
    import pandas as pd
    tz = cfg["timezone"]
    start = pd.Timestamp(cfg["start_date"]).tz_localize(tz).tz_convert("UTC")
    end = (pd.Timestamp(cfg["end_date"]) + pd.Timedelta(days=1)).tz_localize(tz).tz_convert("UTC")
    return start, end
