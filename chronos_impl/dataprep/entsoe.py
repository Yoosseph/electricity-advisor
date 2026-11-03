"""ENTSO-E Transparency Platform: day-ahead total load forecast for SE3 -> Demand_MW.

Needs ENTSOE_API_KEY (and optionally ENTSOE_API_URL) in chronos_impl/.env.
Request: documentType=A65 (system total load), processType=A01 (day ahead),
outBiddingZone_Domain=10Y1001A1001A46L (SE3). The API allows at most one year
per request, so we fetch month by month and cache each month as raw XML.
Values are MW per interval (15 or 60 min); we average them into hours.
"""
from __future__ import annotations

import time
import xml.etree.ElementTree as ET

import pandas as pd

from .http import get
from .settings import RAW, entsoe_credentials

_RES = {"PT15M": 15, "PT30M": 30, "PT60M": 60, "PT1H": 60}


def _months(start_utc: pd.Timestamp, end_utc: pd.Timestamp):
    m = start_utc.tz_convert(None).to_period("M")
    last = (end_utc - pd.Timedelta(seconds=1)).tz_convert(None).to_period("M")
    while m <= last:
        a = max(m.start_time.tz_localize("UTC"), start_utc)
        b = min((m + 1).start_time.tz_localize("UTC"), end_utc)
        yield m, a, b
        m += 1


def download(cfg: dict, start_utc: pd.Timestamp, end_utc: pd.Timestamp) -> dict:
    key, url = entsoe_credentials()
    e = cfg["entsoe"]
    out = RAW / "entsoe" / f"{e['document_type']}_{e['process_type']}_{e['domain']}"
    out.mkdir(parents=True, exist_ok=True)
    now = pd.Timestamp.now(tz="UTC")
    stats = {"downloaded": 0, "cached": 0, "empty_months": []}
    for m, a, b in _months(start_utc, end_utc):
        path = out / f"{m}.xml"
        complete_month = (m + 1).start_time.tz_localize("UTC") + pd.Timedelta(days=2) < now
        if path.exists() and complete_month:
            stats["cached"] += 1
            continue
        params = {"securityToken": key, "documentType": e["document_type"],
                  "processType": e["process_type"], "outBiddingZone_Domain": e["domain"],
                  "periodStart": a.strftime("%Y%m%d%H%M"), "periodEnd": b.strftime("%Y%m%d%H%M")}
        r = get(url, params=params, timeout=120)
        if r.status_code == 401:
            raise SystemExit("ENTSO-E rejected the API key (401). Check ENTSOE_API_KEY in .env.")
        if "Acknowledgement_MarketDocument" in r.text[:500]:
            reason = _ack_reason(r.text)
            if "No matching data" in reason:
                stats["empty_months"].append(str(m))
                continue
            raise SystemExit(f"ENTSO-E error for {m}: {reason}")
        r.raise_for_status()
        path.write_text(r.text, encoding="utf-8")
        stats["downloaded"] += 1
        time.sleep(0.3)
    print(f"  entsoe: {stats['downloaded']} months downloaded, {stats['cached']} cached, "
          f"{len(stats['empty_months'])} empty")
    return stats


def _ack_reason(xml_text: str) -> str:
    try:
        root = ET.fromstring(xml_text)
        return " ".join(el.text or "" for el in root.iter() if el.tag.endswith("text"))
    except ET.ParseError:
        return xml_text[:300]


def parse_xml(xml_text: str) -> pd.DataFrame:
    """GL_MarketDocument -> rows (start_utc, minutes, MW). Handles 15/60-min resolution
    and curve type A03 (a point is omitted when it repeats the previous value)."""
    root = ET.fromstring(xml_text)
    ns = root.tag.split("}")[0] + "}" if root.tag.startswith("{") else ""
    rows = []
    for ts in root.iter(f"{ns}TimeSeries"):
        curve = (ts.findtext(f"{ns}curveType") or "A01").strip()
        for period in ts.iter(f"{ns}Period"):
            start = pd.Timestamp(period.find(f"{ns}timeInterval/{ns}start").text)
            end = pd.Timestamp(period.find(f"{ns}timeInterval/{ns}end").text)
            minutes = _RES[period.findtext(f"{ns}resolution").strip()]
            n = int((end - start) / pd.Timedelta(minutes=minutes))
            pts = {int(p.findtext(f"{ns}position")): float(p.findtext(f"{ns}quantity"))
                   for p in period.iter(f"{ns}Point")}
            last = None
            for pos in range(1, n + 1):
                if pos in pts:
                    last = pts[pos]
                elif curve != "A03":
                    continue
                if last is None:
                    continue
                rows.append((start + pd.Timedelta(minutes=minutes * (pos - 1)), minutes, last))
    df = pd.DataFrame(rows, columns=["start", "minutes", "MW"])
    if len(df):
        df["start"] = pd.to_datetime(df["start"], utc=True)
    return df


def to_hourly(cfg: dict) -> pd.DataFrame:
    e = cfg["entsoe"]
    folder = RAW / "entsoe" / f"{e['document_type']}_{e['process_type']}_{e['domain']}"
    frames = [parse_xml(p.read_text(encoding="utf-8")) for p in sorted(folder.glob("*.xml"))]
    frames = [f for f in frames if len(f)]
    if not frames:
        raise SystemExit("No ENTSO-E files found. Run without --no-download first.")
    df = pd.concat(frames).drop_duplicates("start", keep="last")
    # Expand coarser intervals onto 15-min steps so every hour is a fair average.
    parts = []
    for minutes, g in df.groupby("minutes"):
        for k in range(0, int(minutes), 15):
            parts.append(g.assign(start=g["start"] + pd.Timedelta(minutes=k)))
    q = pd.concat(parts).drop_duplicates("start", keep="last")
    q["hour"] = q["start"].dt.floor("h")
    out = q.groupby("hour").agg(Demand_MW=("MW", "mean"), demand_resolution_min=("minutes", "min"))
    out.index.name = "time_utc"
    return out
