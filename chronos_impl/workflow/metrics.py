# From electricity-advisor/eladvisor/metrics.py (Milestone 1), plus r2.
"""Forecast metrics. All prices in SEK/kWh."""
from __future__ import annotations

import numpy as np


def mae(y, yhat) -> float:
    return float(np.mean(np.abs(np.asarray(y) - np.asarray(yhat))))


def rmse(y, yhat) -> float:
    return float(np.sqrt(np.mean((np.asarray(y) - np.asarray(yhat)) ** 2)))


def r2(y, yhat) -> float:
    """Coefficient of determination: 1 - SS_res / SS_tot. 1 is perfect, 0 is no better than
    always predicting the mean of the evaluated actuals, negative is worse than that."""
    y, yhat = np.asarray(y, dtype=float), np.asarray(yhat, dtype=float)
    ss_tot = float(np.sum((y - y.mean()) ** 2))
    return float("nan") if ss_tot == 0 else 1.0 - float(np.sum((y - yhat) ** 2)) / ss_tot


def bias(y, yhat) -> float:
    """Mean forecast minus actual. Positive = forecasts too high on average."""
    return float(np.mean(np.asarray(yhat) - np.asarray(y)))


def pinball(y, q_pred, q: float) -> float:
    """Quantile (pinball) loss for one quantile level q."""
    diff = np.asarray(y) - np.asarray(q_pred)
    return float(np.mean(np.maximum(q * diff, (q - 1) * diff)))


def mean_pinball(y, q_preds: dict[float, np.ndarray]) -> float:
    """Average pinball loss over quantile levels. With many evenly spaced levels
    this approximates CRPS / 2, so it is comparable across probabilistic models
    that report the same quantiles."""
    return float(np.mean([pinball(y, p, q) for q, p in q_preds.items()]))


def coverage(y, lo, hi) -> float:
    y = np.asarray(y)
    return float(np.mean((y >= np.asarray(lo)) & (y <= np.asarray(hi))))
