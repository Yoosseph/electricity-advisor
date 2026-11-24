"""Which features help the XGBoost models? Scored on validation only, never on the test period.

Three tests, on the same data, split and XGBoost settings as xgboost_hourly_price.py:
    importance   train once on each variant's features, then gain importance (how much the trees use a feature)
                 and permutation importance (how much validation MAE grows when the feature is shuffled)
    ablation     retrain without one feature group at a time; a positive change in validation MAE means the
                 group helps, close to zero means the model does as well without it
    candidates   retrain the forecaster with one extra group at a time, using only inputs that are known when
                 the forecast is made (prices and demand at least 24 hours old)

Every retrained score is the mean validation MAE over --seeds seeds, so small differences can be read against
the spread between seeds. Correlated features (e.g. Hour and HourSin) share credit: shuffling or dropping one
of them alone can look harmless while the pair matters, which is why ablation drops whole groups.
Early stopping also uses validation, so all scores are slightly optimistic, equally for every feature set.

Run from the project root (nothing is posted to the site):
    python models/feature_test.py                                  # every test on both variants
    python models/feature_test.py --variant "XGBoost forecaster"   # one variant
    python models/feature_test.py --tests ablation candidates --seeds 5 --csv results/run2.csv
Every result is written to results/feature_test.csv unless --csv gives another file.
    
What it tests
1. Importance: trains each model once and shows two numbers per feature. Gain is how much the trees use the feature; permutation is how much validation MAE goes up when that feature's values are shuffled.
2. Ablation: retrains without one group at a time (weather, demand, calendar, cyclic calendar, price lags). This is the most reliable of the three, because shuffling one of two overlapping features (like Hour and HourSin) makes neither look important on its own.
3. Candidates: retrains the forecaster with one new group at a time. Every candidate only uses data available when the forecast is made: demand from 1 day and 1 week earlier, price lags of 3–14 days, the mean/min/max/std of prices over the day before, and the change in price over a week.
Each retrained score is the average over 3 random seeds by default. A result is labelled "helps" or "hurts" only if the MAE change is more than twice the variation between seeds.
"""
import argparse
import time
from pathlib import Path

import pandas as pd
from sklearn.inspection import permutation_importance
from sklearn.metrics import mean_absolute_error

from baseline import VAL_END, VAL_START, load
from xgboost_hourly_price import FORECASTER, LAGS, TARGET, VARIANTS, known, model

GROUPS = {
    "weather": ["Temperature", "Wind Speed", "Cloud Coverage", "Radiation", "Sunshine"],
    "demand": ["Demand_MW"],
    "calendar": ["Hour", "DayOfWeek", "Month", "IsWeekend"],
    "cyclic calendar": ["HourSin", "HourCos", "WeekdaySin", "WeekdayCos", "YearDaySin", "YearDayCos"],
    "price lags": [f"lag{h}" for h in LAGS],
}
TRAIN_END = VAL_START - pd.Timedelta(hours=1)
RESULTS = Path(__file__).resolve().parent.parent / "results"  # electricity-advisor/results


def candidates(data):
    """Extra feature groups for the forecaster, each a frame on data's index.

    The forecast covers the 24 hours after the last known price, and the data ends there, so for those hours
    same-hour demand and weather are missing; prices and demand from 24 hours earlier or more are known.
    """
    price, demand = data[TARGET], data["Demand_MW"]

    def ago(series, hours):
        return series.shift(freq=f"{hours}h").reindex(data.index)

    day = price.rolling("24h", min_periods=12)  # the 24 hours ending at each hour
    return {
        "demand 1 day earlier": pd.DataFrame({"Demand_lag24": ago(demand, 24), "Demand_lag168": ago(demand, 168)}),
        "more price lags": pd.DataFrame({f"lag{h}": ago(price, h) for h in [72, 96, 120, 144, 336]}),
        "price stats of the day before": pd.DataFrame(
            {f"day_{stat}": ago(getattr(day, stat)(), 24) for stat in ["mean", "min", "max", "std"]}),
        "price change over a week": pd.DataFrame({"lag24_minus_lag168": ago(price, 24) - ago(price, 168)}),
    }


def fit(X, y, seed):
    """Train on the train period with early stopping on validation; return (validation MAE, model)."""
    m = model(seed)
    val_X, val_y = X[VAL_START:VAL_END], y[VAL_START:VAL_END]
    m.fit(X[:TRAIN_END], y[:TRAIN_END], eval_set=[(val_X, val_y)], verbose=False)
    return mean_absolute_error(val_y, m.predict(val_X)), m


def score(X, y, seeds):
    """Mean and standard deviation of validation MAE over the given seeds."""
    maes = pd.Series([fit(X, y, 42 + s)[0] for s in range(seeds)])
    return maes.mean(), maes.std() if seeds > 1 else 0.0


def importance(name, X, y, rows):
    mae, m = fit(X, y, 42)
    print(f"\n== Importance: {name} (validation MAE {mae:.4f}, trees {m.best_iteration + 1})")
    val_X, val_y = X[VAL_START:VAL_END], y[VAL_START:VAL_END]
    perm = permutation_importance(m, val_X, val_y, scoring="neg_mean_absolute_error", n_repeats=5, random_state=0, n_jobs=1)
    gain = m.get_booster().get_score(importance_type="gain")
    table = pd.DataFrame({
        "gain_share": pd.Series(gain).reindex(X.columns).fillna(0) / sum(gain.values()),
        "perm_MAE_increase": perm.importances_mean,
        "perm_std": perm.importances_std,
    }, index=X.columns).sort_values("perm_MAE_increase", ascending=False)
    print(table.to_string(float_format=lambda v: f"{v:.4f}"))
    for feature, r in table.iterrows():
        rows.append({"test": "importance", "variant": name, "feature": feature, **r.to_dict()})


def ablation(name, X, y, seeds, rows):
    base, spread = score(X, y, seeds)
    print(f"\n== Ablation: {name} (all features: validation MAE {base:.4f} +/- {spread:.4f})")
    print(f"{'without':22}{'MAE':>8}{'change':>9}  verdict")
    for group, columns in GROUPS.items():
        present = [c for c in columns if c in X.columns]
        if not present:
            continue
        mae, std = score(X.drop(columns=present), y, seeds)
        change = mae - base
        verdict = "helps" if change > 2 * max(spread, std, 1e-4) else "hurts" if change < -2 * max(spread, std, 1e-4) else "no clear effect"
        print(f"{group:22}{mae:8.4f}{change:+9.4f}  {verdict}")
        rows.append({"test": "ablation", "variant": name, "feature": group, "MAE": mae, "MAE_std": std, "MAE_change": change, "verdict": verdict})


def candidate_test(data, X, y, seeds, rows):
    base, spread = score(X, y, seeds)
    print(f"\n== Candidates for {FORECASTER} (current features: validation MAE {base:.4f} +/- {spread:.4f})")
    print(f"{'with':32}{'MAE':>8}{'change':>9}  verdict")
    for group, extra in candidates(data).items():
        mae, std = score(X.join(extra.loc[X.index]), y, seeds)
        change = mae - base
        verdict = "helps" if -change > 2 * max(spread, std, 1e-4) else "hurts" if change > 2 * max(spread, std, 1e-4) else "no clear effect"
        print(f"{group:32}{mae:8.4f}{change:+9.4f}  {verdict}")
        rows.append({"test": "candidates", "variant": FORECASTER, "feature": group, "MAE": mae, "MAE_std": std, "MAE_change": change, "verdict": verdict})


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--variant", choices=list(VARIANTS), help="only this variant (default: both)")
    parser.add_argument("--tests", nargs="+", choices=["importance", "ablation", "candidates"],
                        default=["importance", "ablation", "candidates"])
    parser.add_argument("--seeds", type=int, default=3, help="seeds averaged per retrained score (default 3)")
    parser.add_argument("--csv", default=RESULTS / "feature_test.csv", type=Path,
                        help="where to write every result (default: results/feature_test.csv)")
    args = parser.parse_args()

    started = time.perf_counter()
    data = load()
    rows = []
    for name, raw in VARIANTS.items():
        if args.variant and name != args.variant:
            continue
        X, y = known(data, raw)
        print(f"\n##### {name}: {X.shape[1]} features, train {len(y[:TRAIN_END])} hours, val {len(y[VAL_START:VAL_END])} hours")
        if "importance" in args.tests:
            importance(name, X, y, rows)
        if "ablation" in args.tests:
            ablation(name, X, y, args.seeds, rows)
        if "candidates" in args.tests and name == FORECASTER:
            candidate_test(data, X, y, args.seeds, rows)

    args.csv.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(rows).to_csv(args.csv, index=False)
    print(f"\nwrote {len(rows)} rows to {args.csv}")
    print(f"\ndone in {time.perf_counter() - started:.0f} s")


if __name__ == "__main__":
    main()
