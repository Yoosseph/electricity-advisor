"""Chronos-2 (amazon/chronos-2) zero-shot, with the settings of models/chronos2.py.

Uses that script's model id, context length, batch size and device (imported, so changes
there apply here too). That script only forecasts one day ahead (day D from the prices up to
the end of day D-1), so the horizon is handled here: for horizon h, day T is forecast from
the prices up to the end of day T-h only. The train days only serve as context.
models/chronos2.py itself is not changed by the workflow.
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

import pandas as pd
from chronos import BaseChronosPipeline

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "models"))
from chronos2 import BATCH_SIZE, CONTEXT_DAYS, DEVICE, MODEL_ID, TZ  # noqa: E402

NAME = "Chronos-2"


def forecast_days(pipeline, price: pd.Series, days: pd.DatetimeIndex, h: int = 1) -> pd.Series:
    """Median forecast for every hour of each local day D, from the prices up to the end of day D-h only."""
    contexts, targets, lengths = [], [], []
    for day in days:
        start, end = day.tz_localize(TZ), (day + pd.Timedelta(days=1)).tz_localize(TZ)
        cutoff = (day - pd.Timedelta(days=h - 1)).tz_localize(TZ)
        history = price[price.index < cutoff].tail(24 * CONTEXT_DAYS)  # nothing after day D-h
        contexts.append(history.to_numpy(dtype="float32"))
        targets.append(pd.date_range(start, end, freq="h", inclusive="left").tz_convert("UTC"))
        lengths.append(len(pd.date_range(cutoff, end, freq="h", inclusive="left")))

    horizon = max(lengths)  # hours from the cutoff to the end of day D (DST days differ by one)
    preds = []
    for i in range(0, len(contexts), BATCH_SIZE):
        quantiles, _ = pipeline.predict_quantiles(contexts[i:i + BATCH_SIZE], prediction_length=horizon,
                                                  quantile_levels=[0.5])
        preds += [q[0, :, 0].cpu().numpy() for q in quantiles]
    return pd.concat([pd.Series(p[n - len(t):n], index=t) for p, t, n in zip(preds, targets, lengths)])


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
