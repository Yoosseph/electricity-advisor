"""Chronos-2 (amazon/chronos-2), zero-shot: rolling forecasts with explicit information timing.

Setting (same as Milestone 1). Prices for delivery day K are published about 13:00 local
time on K-1. A forecast with horizon h for target day T is issued when the last known day
K = T - h is published. So for every forecast origin K we give Chronos-2 the price history
up to the last step of day K (in UTC, so DST days need no special handling) and ask for
the steps of days K+1 .. K+max(h). Day K+h of that forecast is the horizon-h forecast.

One model call per origin covers every horizon. Past covariates (other columns of the input
file) are cut at exactly the same step as the prices, so they can never leak information
from after the issue time. `check_context_timing` re-checks this on the actual inputs.
"""
from __future__ import annotations

import time
from datetime import timedelta

import numpy as np
import pandas as pd

from ..data import covariate_columns, expected_intervals, grid_minutes

NAME = "Chronos-2"


# ---------------------------------------------------------------- model loading
def resolve_device(device: str) -> str:
    if device != "auto":
        return device
    import torch
    if torch.cuda.is_available():
        return "cuda"
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def load_pipeline(ccfg: dict):
    """Download (first time) and load Chronos-2 from Hugging Face."""
    from chronos import BaseChronosPipeline
    device = resolve_device(ccfg.get("device", "auto"))
    kwargs = {"device_map": device}
    if ccfg.get("revision"):
        kwargs["revision"] = ccfg["revision"]
    return BaseChronosPipeline.from_pretrained(ccfg["model_id"], **kwargs)


def model_info(ccfg: dict, pipeline) -> dict:
    """Versions to log with the run: package versions, device, resolved HF commit."""
    info = {"resolved.model_id": ccfg["model_id"], "resolved.revision": ccfg.get("revision") or "main",
            "resolved.device": resolve_device(ccfg.get("device", "auto")),
            "resolved.pipeline_class": type(pipeline).__name__}
    try:
        from importlib.metadata import version
        info["resolved.chronos_version"] = version("chronos-forecasting")
        info["resolved.torch_version"] = version("torch")
    except Exception:
        pass
    try:  # the exact weights used (commit hash on the Hugging Face hub, from the local cache)
        from huggingface_hub import snapshot_download
        path = snapshot_download(ccfg["model_id"], revision=ccfg.get("revision") or "main",
                                 local_files_only=True)
        info["resolved.hf_commit"] = path.rstrip("/\\").replace("\\", "/").rsplit("/", 1)[-1]
    except Exception:
        info["resolved.hf_commit"] = "unknown"
    return info


# ---------------------------------------------------------------- rolling forecasts
def origins_for(target_days: list[str], horizons: list[int]) -> list[str]:
    days = {pd.Timestamp(d) for d in target_days}
    return sorted({(d - timedelta(days=h)).strftime("%Y-%m-%d") for d in days for h in horizons})


def build_inputs(df: pd.DataFrame, origins: list[str], max_h: int,
                 cfg: dict) -> tuple[list[dict], list[dict]]:
    """One model input per origin: price context up to the end of day K (+ past covariates)."""
    tz = cfg["timezone"]
    ccfg = cfg["chronos2"]
    m = grid_minutes(cfg)
    step = pd.Timedelta(minutes=m)
    n_ctx = int(ccfg["context_days"]) * (24 * 60 // m)
    covs = covariate_columns(cfg)
    t = df["time_start_utc"].reset_index(drop=True)
    y = df["price_sek_kwh"].to_numpy(dtype="float32")
    day = df["delivery_date"].to_numpy()
    last_idx = pd.Series(np.arange(len(df))).groupby(day).max()
    inputs, meta = [], []
    for k in origins:
        if k not in last_idx.index:
            raise ValueError(f"Origin day {k} is not in the data.")
        end = int(last_idx[k]) + 1                    # exclusive: first quarter after day K
        start = max(0, end - n_ctx)
        item = {"target": y[start:end]}
        if covs:
            item["past_covariates"] = {c: df[c].to_numpy(dtype="float32")[start:end] for c in covs}
        future_days = [(pd.Timestamp(k) + timedelta(days=i)).strftime("%Y-%m-%d")
                       for i in range(1, max_h + 1)]
        horizon_len = sum(expected_intervals(d, tz, m) for d in future_days)
        last_t = t.iloc[end - 1]
        inputs.append(item)
        meta.append({"origin": k, "context_start_utc": t.iloc[start], "context_end_utc": last_t,
                     "context_len": end - start, "prediction_length": horizon_len,
                     "future_times": pd.date_range(last_t + step, periods=horizon_len,
                                                   freq=step)})
    return inputs, meta


def predict_quantiles(pipeline, inputs: list[dict], prediction_length: int,
                      quantiles: list[float], batch_size: int) -> list[np.ndarray]:
    """Run Chronos-2 in batches. Returns one (prediction_length, n_quantiles) array per input."""
    out = []
    for i in range(0, len(inputs), batch_size):
        q, _mean = pipeline.predict_quantiles(inputs[i:i + batch_size],
                                              prediction_length=prediction_length,
                                              quantile_levels=list(quantiles))
        for arr in q:
            a = arr.detach().cpu().numpy() if hasattr(arr, "detach") else np.asarray(arr)
            out.append(a.reshape(-1, a.shape[-2], a.shape[-1])[0])   # first (only) target variate
    return out


def rolling_forecast(pipeline, df: pd.DataFrame, target_days: list[str],
                     cfg: dict) -> tuple[dict[int, pd.DataFrame], dict]:
    """Rolling forecasts for every target day and horizon.

    Returns ({h: DataFrame[time_start_utc, yhat, q_<level>...]}, timing/run info)."""
    horizons = sorted(int(h) for h in cfg["horizons_days"])
    quantiles = sorted(set(float(q) for q in cfg["chronos2"]["quantiles"]) | {0.5})
    max_h = max(horizons)
    origins = origins_for(target_days, horizons)
    inputs, meta = build_inputs(df, origins, max_h, cfg)
    # Same length for all (DST days differ by one hour): ask for the longest, cut per origin.
    pred_len = max(m["prediction_length"] for m in meta)
    t0 = time.perf_counter()
    preds = predict_quantiles(pipeline, inputs, pred_len, quantiles, int(cfg["chronos2"]["batch_size"]))
    seconds = time.perf_counter() - t0

    tz = cfg["timezone"]
    rows = []
    for m, p in zip(meta, preds):
        n = m["prediction_length"]
        f = pd.DataFrame(p[:n], columns=[f"q_{q:g}" for q in quantiles])
        f["time_start_utc"] = m["future_times"]
        f["delivery_date"] = f["time_start_utc"].dt.tz_convert(tz).dt.strftime("%Y-%m-%d")
        f["origin"] = m["origin"]
        f["horizon_days"] = (pd.to_datetime(f["delivery_date"]) - pd.Timestamp(m["origin"])).dt.days
        rows.append(f)
    allp = pd.concat(rows, ignore_index=True)
    allp["yhat"] = allp["q_0.5"]
    wanted = set(target_days)
    by_h = {h: allp[(allp["horizon_days"] == h) & allp["delivery_date"].isin(wanted)]
            .drop(columns=["origin", "horizon_days", "delivery_date"]).reset_index(drop=True)
            for h in horizons}
    info = {"n_origins": len(origins), "prediction_length": pred_len,
            "inference_seconds": round(seconds, 2),
            "seconds_per_forecast": round(seconds / max(1, len(origins)), 4),
            "context_check": check_context_timing(meta, cfg)}
    return by_h, info


def check_context_timing(meta: list[dict], cfg: dict) -> dict:
    """On the real inputs: the newest context step belongs to day K (published by the
    issue time), and the first forecast step is the first step of day K+1."""
    tz = cfg["timezone"]
    bad = []
    for m in meta:
        k = pd.Timestamp(m["origin"])
        next_day_start = (k + timedelta(days=1)).tz_localize(tz).tz_convert("UTC")
        if not (m["context_end_utc"] < next_day_start == m["future_times"][0]):
            bad.append(m["origin"])
    return {"passed": not bad, "n_origins": len(meta), "bad_origins": bad[:10],
            "rule": "context (prices and covariates) ends with the last step of day K = T-h; forecast starts at day K+1"}


# ---------------------------------------------------------------- workflow entry point
def forecast(df: pd.DataFrame, split: dict, eval_days: list[str], cfg: dict) -> dict:
    """No training: the train days only serve as context. See workflow/models/__init__.py."""
    ccfg = cfg["chronos2"]
    print(f"  loading {ccfg['model_id']} (the first run downloads it from Hugging Face)")
    pipeline = load_pipeline(ccfg)
    info = model_info(ccfg, pipeline)
    by_h, run = rolling_forecast(pipeline, df, eval_days, cfg)
    covs = ccfg.get("past_covariates") or []
    return {"forecasts": by_h,
            "params": {**{f"chronos2.{k}": v for k, v in ccfg.items()}, **info},
            "metrics": {"inference_seconds": run["inference_seconds"],
                        "seconds_per_forecast": run["seconds_per_forecast"]},
            "timing": {**run["context_check"], "checked": "on the actual model inputs",
                       "inputs": "prices" + "".join(f" + {c}" for c in covs) +
                                 f", last {ccfg['context_days']} days up to the end of day T-h"}}
