"""Plots attached to every MLflow run (step 6, present results)."""
from __future__ import annotations

from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd

COLORS = {"chronos2": "#2a6fdb", "xgboost": "#e07b39", "naive": "#7f8c8d"}
OTHER = ["#3a9d5d", "#9b59b6", "#c0392b", "#d4ac0d"]


def _color(name: str, names: list[str]) -> str:
    if name in COLORS:
        return COLORS[name]
    others = [n for n in names if n not in COLORS]
    return OTHER[others.index(name) % len(OTHER)]


def forecast_last_week(frames: dict[str, pd.DataFrame], path: Path, h: int, tz: str,
                       unit: str, labels: dict[str, str] | None = None) -> None:
    """Actual price vs every model over the last 7 evaluated days (with quantile bands if any)."""
    names, labels = list(frames), labels or {}
    any_f = next(iter(frames.values()))
    last_days = sorted(any_f["delivery_date"].unique())[-7:]
    fig, ax = plt.subplots(figsize=(12, 4.8))
    act = any_f[any_f["delivery_date"].isin(last_days)].sort_values("time_start_utc")
    ax.plot(pd.to_datetime(act["time_start_utc"], utc=True).dt.tz_convert(tz),
            act["price_sek_kwh"], color="black", lw=1.6, label="actual")
    for name, frame in frames.items():
        f = frame[frame["delivery_date"].isin(last_days)].sort_values("time_start_utc")
        t = pd.to_datetime(f["time_start_utc"], utc=True).dt.tz_convert(tz)
        c = _color(name, names)
        qs = sorted(col for col in f.columns if col.startswith("q_"))
        if len(qs) >= 2:
            ax.fill_between(t, f[qs[0]], f[qs[-1]], alpha=0.15, color=c, lw=0,
                            label=f"{labels.get(name, name)} {float(qs[0][2:]):.0%}-{float(qs[-1][2:]):.0%}")
        ax.plot(t, f["yhat"], color=c, lw=1.2, label=labels.get(name, name))
    ax.set_title(f"Last 7 evaluation days, forecast {h} day(s) beyond the published prices")
    ax.set_ylabel(unit)
    ax.grid(alpha=0.3)
    ax.legend(loc="upper left", fontsize=8, ncol=2)
    fig.tight_layout()
    fig.savefig(path, dpi=120)
    plt.close(fig)


def metrics_by_horizon(table: pd.DataFrame, path: Path, unit: str) -> None:
    """MAE, RMSE and R² per horizon, one bar per model."""
    names = list(dict.fromkeys(table["model"]))
    fig, axes = plt.subplots(1, 3, figsize=(15, 4))
    for ax, metric in zip(axes, ["mae", "rmse", "r2"]):
        pv = table.pivot(index="horizon_days", columns="model", values=metric)[names]
        pv.plot.bar(ax=ax, color=[_color(n, names) for n in names], rot=0, legend=False, width=0.8)
        ax.set_xlabel("horizon (days beyond the published prices)")
        label = "R²" if metric == "r2" else metric.upper()
        ax.set_ylabel(label if metric == "r2" else f"{label} ({unit})")
        ax.set_title(f"{label}, {'higher' if metric == 'r2' else 'lower'} is better")
        ax.axhline(0, color="black", lw=0.8)
        ax.grid(axis="y", alpha=0.3)
    axes[0].legend(fontsize=8)
    fig.tight_layout()
    fig.savefig(path, dpi=120)
    plt.close(fig)
