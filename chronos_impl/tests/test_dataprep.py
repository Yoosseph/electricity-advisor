import os
import subprocess
import sys
from datetime import date
from pathlib import Path

import pandas as pd
import yaml

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT))
from fixtures import NS, entsoe_xml, smhi_csv, write_all  # noqa: E402

from dataprep import entsoe, prices, smhi  # noqa: E402


def test_prices_quarters_average_into_hours():
    from fixtures import price_day
    raw = pd.DataFrame(price_day(date(2025, 10, 2), True))
    df = pd.DataFrame({"start": pd.to_datetime(raw.time_start, utc=True), "res_min": 15,
                       "SEK_per_kWh": raw.SEK_per_kWh})
    h = prices.to_hourly(df)
    assert len(h) == 24 and (h["price_intervals"] == 4).all()
    # local 10:00 -> 0.5+0.10 plus minutes 0,15,30,45 -> mean minute part 0.0225
    assert abs(h.loc[pd.Timestamp("2025-10-02 08:00", tz="UTC"), "SEK_per_kWh"] - 0.6225) < 1e-9


def test_smhi_csv_parser():
    t = pd.date_range("2024-01-01", periods=3, freq="h", tz="UTC")
    df = smhi.parse_csv(smhi_csv("Lufttemperatur", t, [1.5, -2.0, 0.0]))
    assert list(df["value"]) == [1.5, -2.0, 0.0]
    assert df["time_utc"].iloc[1] == t[1]


def test_smhi_station_choice_prefers_vaxjo_with_overlap():
    st = [{"key": 1, "name": "Växjö", "from": 0, "to": 10, "latitude": 56.9, "longitude": 14.8},
          {"key": 2, "name": "Växjö A", "from": 0, "to": 10**13, "latitude": 56.9, "longitude": 14.8,
           "active": True},
          {"key": 3, "name": "Kalmar", "from": 0, "to": 10**13, "latitude": 56.7, "longitude": 16.3}]
    cfg = {"station_name": "Växjö", "station_lat": 56.88, "station_lon": 14.81}
    assert smhi.choose_station(st, cfg, 10**12, 2 * 10**12)["key"] == 2


def test_entsoe_parser_fills_omitted_a03_points():
    a = pd.Timestamp("2024-03-01 00:00", tz="UTC")
    df = entsoe.parse_xml(entsoe_xml(a, a + pd.Timedelta(hours=2), 15, lambda t: 100))
    assert len(df) == 8 and (df["MW"] == 100).all()


def test_build_end_to_end(tmp_path):
    # Range includes both DST changes and the hourly->15-min switch on 2025-10-01.
    gap = [pd.Timestamp("2025-06-10 05:00", tz="UTC"), pd.Timestamp("2025-06-10 06:00", tz="UTC")]
    write_all(tmp_path, date(2025, 3, 28), date(2025, 10, 28), gap_hours=gap)
    cfg = yaml.safe_load((ROOT / "config.yaml").read_text(encoding="utf-8"))
    cfg.update(start_date="2025-03-28", end_date="2025-10-28")
    (tmp_path / "cfg.yaml").write_text(yaml.safe_dump(cfg, allow_unicode=True), encoding="utf-8")
    env = {**os.environ, "DATAPREP_DATA_DIR": str(tmp_path)}
    r = subprocess.run([sys.executable, "-m", "dataprep.build", "--no-download", "--config",
                        str(tmp_path / "cfg.yaml")], cwd=ROOT, env=env, capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr
    out = pd.read_csv(tmp_path / "processed" / "dataset_hourly_SE3.csv")
    t = pd.to_datetime(out["time_utc"], utc=True)
    assert t.is_unique and (t.diff().dropna() == pd.Timedelta(hours=1)).all()
    local = out["time_local"]
    assert (local.str.startswith("2025-03-30").sum(), local.str.startswith("2025-10-26").sum()) == (23, 25)
    assert out[["SEK_per_kWh", "Demand_MW", "temperature_C"]].notna().all().all()
    assert out["cloud_cover_pct"].max() <= 100            # code 113 handled
    # sunshine is a sum over the hour ending at the SMHI timestamp -> shifted back one hour
    row = out[out["time_utc"] == "2025-06-01T09:00:00Z"].iloc[0]
    assert row["sunshine_s"] == 1800 and row["temperature_C"] == round(5 + 0.9, 1)
    # the 2-hour gap was interpolated
    assert out.loc[out["time_utc"] == "2025-06-10T05:00:00Z", "temperature_C"].notna().all()


def test_entsoe_url_with_pasted_query_is_cleaned(monkeypatch):
    from dataprep import settings
    monkeypatch.setenv("ENTSOE_API_KEY", "abc")
    monkeypatch.setenv("ENTSOE_API_URL", "https://web-api.tp.entsoe.eu/api?documentType=A65&securityToken=zzz")
    assert settings.entsoe_credentials() == ("abc", "https://web-api.tp.entsoe.eu/api")


def test_contract_catches_violations(tmp_path):
    from dataprep import contract
    write_all(tmp_path, date(2025, 3, 28), date(2025, 4, 5))
    cfg = yaml.safe_load((ROOT / "config.yaml").read_text(encoding="utf-8"))
    cfg.update(start_date="2025-03-28", end_date="2025-04-05")
    (tmp_path / "cfg.yaml").write_text(yaml.safe_dump(cfg, allow_unicode=True), encoding="utf-8")
    env = {**os.environ, "DATAPREP_DATA_DIR": str(tmp_path)}
    r = subprocess.run([sys.executable, "-m", "dataprep.build", "--no-download", "--config",
                        str(tmp_path / "cfg.yaml")], cwd=ROOT, env=env, capture_output=True, text=True)
    assert r.returncode == 0 and "[PASS] values_in_range" in r.stdout, r.stdout + r.stderr
    df = pd.read_csv(tmp_path / "processed" / "dataset_hourly_SE3.csv")
    assert contract.check(df)["passed"]
    bad = df.copy()
    bad.loc[5, "cloud_cover_pct"] = 113
    bad.loc[6, "SEK_per_kWh"] = None
    res = contract.check(pd.concat([bad, bad.iloc[[0]]]))
    assert not res["passed"]
    failed = {k for k, v in res["checks"].items() if not v["passed"]}
    assert {"values_in_range", "target_complete", "primary_key_unique"} <= failed
