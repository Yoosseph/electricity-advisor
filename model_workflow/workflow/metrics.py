"""MAE, RMSE (SEK/kWh) and R², the same code for every model."""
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
