"""Compare every model in every bidding zone from the MLflow store (tracking.py), for the report and the presentation.

    python models/mlflow_compare.py --import-site    # first: copy every run on /models (all zones) into MLflow
    python models/mlflow_compare.py                  # comparison of the latest validation run per model and zone
    python models/mlflow_compare.py --split test     # the same for the test runs
    mlflow ui --backend-store-uri sqlite:///mlruns/mlflow.db   # browse, filter and chart the runs

--import-site reads GET /api/results (public, every zone) and logs each run that is not in the store yet as an MLflow
run with its original time, tagged source=site and site_id=<id>. Runs made after this branch are logged by the model
scripts themselves; importing is how the runs from before MLflow tracking (and from GitHub Actions, whose MLflow store
is only kept as a workflow artifact) end up in one place. Running it again only adds the new runs.

The comparison is written to results/mlflow/ (committed, so it can go straight into slides):
    comparison.md        MAE per model and zone, and how much better or worse than the naive baseline
    comparison.csv       the same with every metric
    mae_by_zone.png      grouped bars: day-1 MAE per model in each zone
    improvement.png      MAE improvement over the naive baseline (%) per model and zone
"""
import argparse
import os
from pathlib import Path

import pandas as pd
import requests

import tracking

SITE_URL = os.environ.get("SITE_URL") or "https://electricity-advisor.electroadvisor.workers.dev"
HEADERS = {"User-Agent": "electricity-advisor-course-project/0.1"}
OUT = tracking.ROOT / "results" / "mlflow"
BASELINE = "Naive baseline"
KEY_METRICS = ["MAE", "RMSE", "R2", "MAE_day2", "cheapest_3h_window", "cheapest_3h_extra_cost", "interval_coverage", "runtime_s"]


def import_site(mlflow):
    runs = requests.get(SITE_URL.rstrip("/") + "/api/results", headers=HEADERS, timeout=60).json()  # every zone, newest first
    exp = mlflow.get_experiment_by_name(tracking.EXPERIMENT)
    done = set(mlflow.search_runs([exp.experiment_id], filter_string="tags.source = 'site'")
               .get("tags.site_id", pd.Series(dtype=str)).dropna())
    new = [r for r in runs if str(r.get("id")) not in done]
    for run in reversed(new):  # oldest first, so the MLflow list has the same order
        record = {k: v for k, v in run.items() if k not in ("id", "created_at")}
        record.update(source="site", script="site /api/results")
        tracking.log_run(record, start_time=pd.Timestamp(run["created_at"]), extra_tags={"site_id": str(run["id"])})
    print(f"imported {len(new)} new runs from {SITE_URL}/api/results ({len(runs) - len(new)} already in MLflow)")


def latest_runs(mlflow, split):
    exp = mlflow.get_experiment_by_name(tracking.EXPERIMENT)
    df = mlflow.search_runs([exp.experiment_id], filter_string=f"tags.evaluated_on = '{split}'",
                            order_by=["attributes.start_time DESC"])
    if df.empty:
        raise SystemExit(f"no {split} runs in MLflow yet: run a model script or --import-site first")
    df = df[df.get("tags.kind", pd.Series("evaluate", index=df.index)).fillna("evaluate") == "evaluate"]
    df = df.drop_duplicates(["tags.model", "tags.zone"])  # newest per model and zone
    df = df.rename(columns={"tags.model": "model", "tags.zone": "zone", "start_time": "time", "run_id": "mlflow_run_id"})
    df.columns = [c.removeprefix("metrics.") for c in df.columns]
    keep = ["model", "zone", "time", "mlflow_run_id"] + [m for m in KEY_METRICS if m in df.columns]
    return df[keep].sort_values(["zone", "MAE"]).reset_index(drop=True)


def improvement(table):
    """MAE improvement over the naive baseline of the same zone, in percent (positive = better than the baseline)."""
    base = table[table["model"] == BASELINE].set_index("zone")["MAE"]
    return (1 - table["MAE"] / table["zone"].map(base)) * 100


def write(table, split):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    OUT.mkdir(parents=True, exist_ok=True)
    table = table.assign(vs_baseline_pct=improvement(table).round(1))
    table.to_csv(OUT / f"comparison{'' if split == 'val' else '_' + split}.csv", index=False)

    mae = table.pivot(index="model", columns="zone", values="MAE")
    pct = table.pivot(index="model", columns="zone", values="vs_baseline_pct")
    mae = mae.loc[mae.mean(axis=1).sort_values().index]
    pct = pct.loc[mae.index]
    lines = [f"# Model comparison ({'validation' if split == 'val' else 'test'} period, latest run per model and zone)", "",
             f"Day-1 MAE in SEK/kWh (lower is better), and in brackets the improvement over the naive baseline "
             f"(same hour yesterday) in the same zone. From the MLflow experiment `{tracking.EXPERIMENT}`, written by "
             f"`python models/mlflow_compare.py`.", "",
             "| Model | " + " | ".join(mae.columns) + " |", "|---|" + "---:|" * len(mae.columns)]
    for model, row in mae.iterrows():
        cells = ["–" if pd.isna(v) else f"{v:.4f}" + ("" if model == BASELINE or pd.isna(pct.at[model, z])
                                                       else f" ({pct.at[model, z]:+.0f}%)") for z, v in row.items()]
        lines.append(f"| {model} | " + " | ".join(cells) + " |")
    best = table.loc[table.groupby("zone")["MAE"].idxmin()]
    lines += ["", "Best model per zone: " + ", ".join(f"{r.zone} {r.model} (MAE {r.MAE:.4f}, {r.vs_baseline_pct:+.0f}% "
                                                          f"vs baseline)" for r in best.itertuples()), ""]
    (OUT / f"comparison{'' if split == 'val' else '_' + split}.md").write_text("\n".join(lines), encoding="utf-8")

    for frame, name, ylabel in [(mae, "mae_by_zone", "MAE day 1 (SEK/kWh), lower is better"),
                                (pct.drop(index=BASELINE, errors="ignore"), "improvement", "MAE improvement over naive baseline (%)")]:
        ax = frame.T.plot.bar(figsize=(11, 5), rot=0, width=0.8)
        ax.set_ylabel(ylabel)
        ax.set_xlabel("bidding zone")
        ax.axhline(0, color="#444", lw=0.8)
        ax.legend(fontsize=8, ncols=2)
        ax.set_title(f"{'Validation' if split == 'val' else 'Test'} period, latest run per model and zone (MLflow)")
        plt.tight_layout()
        plt.savefig(OUT / f"{name}{'' if split == 'val' else '_' + split}.png", dpi=130)
        plt.close()
    print("\n".join(lines))
    print(f"written to {OUT}")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--import-site", action="store_true", help="copy the runs on /models into MLflow first")
    parser.add_argument("--split", choices=["val", "test"], default="val")
    args = parser.parse_args()
    mlflow = tracking._mlflow()
    if mlflow is None:
        raise SystemExit("MLflow is off or not installed (pip install mlflow)")
    if args.import_site:
        import_site(mlflow)
    write(latest_runs(mlflow, args.split), args.split)


if __name__ == "__main__":
    main()
