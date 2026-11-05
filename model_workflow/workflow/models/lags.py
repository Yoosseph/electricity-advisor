"""Lagged prices by local day, shared by the naive baseline and XGBoost."""
from __future__ import annotations

import pandas as pd


def same_hour(df: pd.DataFrame, days_back: int) -> pd.Series:
    """Price at the same local clock time `days_back` days earlier, for every row of df.

    Lags are taken by local day, not by shifting UTC hours, so on DST days a lag never
    reaches into a later day. Missing clock times (02:00 on the spring DST day) take the
    hour before; on the autumn day both 02:00 rows get the first 02:00."""
    ref = df.groupby(["delivery_date", "tod"])["price_sek_kwh"].first()
    src = (pd.to_datetime(df["delivery_date"]) - pd.Timedelta(days=days_back)).dt.strftime("%Y-%m-%d")
    v = pd.Series(ref.reindex(pd.MultiIndex.from_arrays([src, df["tod"]])).to_numpy(), index=df.index)
    return v.groupby(df["delivery_date"]).ffill()
