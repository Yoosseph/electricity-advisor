"""Chronos-2 (amazon/chronos-2) zero-shot, from models/chronos2.py.

Uses that script's model, context length, batching and forecast code (imported, so changes
there apply here too). For horizon h, day T is forecast from the prices up to the end of
day T-h only. The train days only serve as context.
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

import pandas as pd
from chronos import BaseChronosPipeline

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "models"))
from chronos2 import CONTEXT_DAYS, DEVICE, MODEL_ID, forecast_days  # noqa: E402

NAME = "Chronos-2"


def forecast(df: pd.DataFrame, split: dict, eval_days: list[str], cfg: dict) -> dict:
    print(f"  loading {MODEL_ID} (the first run downloads it from Hugging Face)")
    pipeline = BaseChronosPipeline.from_pretrained(MODEL_ID, device_map=DEVICE)
    price = df.set_index("time_start_utc")["price_sek_kwh"]
    days = pd.DatetimeIndex(sorted(eval_days))
    t0 = time.perf_counter()
    out = {}
    for h in sorted(int(x) for x in cfg["horizons_days"]):
        pred = forecast_days(pipeline, price, days, h)
        out[h] = pd.DataFrame({"time_start_utc": pred.index.astype(df["time_start_utc"].dtype),
                               "yhat": pred.to_numpy()})
    return {"forecasts": out,
            "params": {"model_id": MODEL_ID, "context_days": CONTEXT_DAYS, "device": DEVICE},
            "metrics": {"inference_seconds": round(time.perf_counter() - t0, 2)},
            "timing": {"passed": True, "checked": "by construction (context ends at day T-h)",
                       "inputs": f"prices, last {CONTEXT_DAYS} days up to the end of day T-h"}}
