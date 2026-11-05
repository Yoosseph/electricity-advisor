"""Chronos-2 (Amazon's pretrained time-series model) for hourly SE3 prices, zero-shot: no training.

It reads the last CONTEXT hours of prices and predicts the next 24, like the other forecasters. To score it on
the same periods as baseline.py, it forecasts once per day through the period (each time only from the prices
before that day) and compares the 24 predicted hours with the real ones.

Run from the project root:
    python models/chronos2_price.py              # score on validation
    python models/chronos2_price.py --test       # score on the test period (use once, at the end)
    python models/chronos2_price.py --forecast   # release a forecast for the 24 hours after the last known price
"""
import sys
import time

import pandas as pd
from chronos import Chronos2Pipeline
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score

from baseline import TEST_END, TEST_START, VAL_END, VAL_START, load
from report import period, report, upload_forecast

NAME = "Chronos-2"
MODEL_ID = "amazon/chronos-2"
CONTEXT = 2048  # hours of history per forecast (about 12 weeks)
HORIZON = 24


def predict(pipeline, contexts):
    """Median forecast of the next HORIZON hours for each history."""
    _, median = pipeline.predict_quantiles([c.to_numpy() for c in contexts], prediction_length=HORIZON, quantile_levels=[0.5])
    return [m[0].numpy() for m in median]


def evaluate(pipeline, price, on):
    started = time.perf_counter()
    start, end = (TEST_START, TEST_END) if on == "test" else (VAL_START, VAL_END)
    origins = pd.date_range(start, end, freq="24h")  # one forecast per day, from the prices before it
    contexts = [price[:o - pd.Timedelta(hours=1)].iloc[-CONTEXT:] for o in origins]
    pred = pd.concat([pd.Series(p, index=pd.date_range(o, periods=HORIZON, freq="h")) for o, p in zip(origins, predict(pipeline, contexts))])
    actual = price[start:end]
    pred = pred.reindex(actual.index)
    metrics = {"MAE": mean_absolute_error(actual, pred), "RMSE": root_mean_squared_error(actual, pred), "R2": r2_score(actual, pred)}
    print(f"{'Test' if on == 'test' else 'Validation'} results ({len(origins)} daily forecasts)")
    for metric, value in metrics.items():
        print(f"{metric + ':':6}{value:.4f}")

    report(
        model=NAME,
        params={"model": MODEL_ID, "context_hours": CONTEXT, "horizon_hours": HORIZON, "forecasts": len(origins),
                "point_forecast": "median", "training": "none (zero-shot)", "target": "SEK_per_kWh"},
        split={"train": period(price[:VAL_START - pd.Timedelta(hours=1)]), "val": period(price[VAL_START:VAL_END]),
               "test": period(price[TEST_START:TEST_END])},
        evaluated_on=on,
        metrics=metrics,
        seconds=time.perf_counter() - started,
    )


def forecast(pipeline, price):
    future = pd.date_range(price.index[-1] + pd.Timedelta(hours=1), periods=HORIZON, freq="h")
    upload_forecast(NAME, pd.Series(predict(pipeline, [price.iloc[-CONTEXT:]])[0], index=future))


def main():
    data = load()
    price = data["SEK_per_kWh"].dropna()  # includes tomorrow's published prices
    pipeline = Chronos2Pipeline.from_pretrained(MODEL_ID, device_map="cpu")
    if "--forecast" in sys.argv[1:]:
        forecast(pipeline, price)
    else:
        evaluate(pipeline, price[price.index < pd.Timestamp.now("UTC")], "test" if "--test" in sys.argv[1:] else "val")


if __name__ == "__main__":
    main()
