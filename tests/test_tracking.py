"""Tests of the MLflow tracking of the model scripts (models/tracking.py, models/mlflow_compare.py).

Skipped when mlflow, pandas or matplotlib is not installed (CI's quick Python job installs nothing):
    pip install mlflow pandas matplotlib requests && python -m unittest tests.test_tracking -v
"""
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "models"))
HAVE = all(importlib.util.find_spec(m) for m in ("mlflow", "pandas", "matplotlib", "requests"))


@unittest.skipUnless(HAVE, "needs mlflow, pandas, matplotlib and requests")
class Tracking(unittest.TestCase):
    def setUp(self):
        import tracking
        self.tmp = tempfile.TemporaryDirectory()
        self.tracking = tracking
        self.old_store, tracking.STORE = tracking.STORE, Path(self.tmp.name) / "mlruns"
        os.environ.pop("MLFLOW_TRACKING_URI", None)
        os.environ["EA_MLFLOW"] = "1"

    def tearDown(self):
        import mlflow
        mlflow.set_tracking_uri(None)
        self.tracking.STORE = self.old_store
        self.tmp.cleanup()

    def run_dict(self, model, zone, mae, on="val"):
        return {"model": model, "zone": zone, "evaluated_on": on, "runtime_s": 1.5,
                "params": {"lag_hours": 24, "fine_tune": {"steps": 750}, "covariates": ["a", "b"]},
                "split": {"val": {"from": "2025-10-03T22:00+02:00", "to": "2026-02-15T16:00+01:00", "hours": 3200}},
                "metrics": {"MAE": mae, "RMSE": mae * 1.4, "R2": 0.5}}

    def test_run_is_logged_with_tags_params_metrics_and_artifacts(self):
        import mlflow
        import pandas as pd
        idx = pd.date_range("2026-01-01", periods=24 * 20, freq="h", tz="UTC")
        pred = pd.DataFrame({"actual": range(len(idx)), "pred": range(len(idx))}, index=idx, dtype=float)
        run_id = self.tracking.log_run(self.run_dict("XGBoost forecaster", "SE4", 0.25), predictions=pred,
                                       curves={"val_rmse_per_tree": [0.5, 0.4, 0.3]})
        self.assertIsNotNone(run_id)
        run = mlflow.get_run(run_id)
        self.assertEqual(run.data.tags["zone"], "SE4")
        self.assertEqual(run.data.tags["model"], "XGBoost forecaster")
        self.assertEqual(run.data.params["fine_tune.steps"], "750")
        self.assertEqual(run.data.params["covariates"], "a, b")
        self.assertEqual(run.data.params["split.val.hours"], "3200")
        self.assertAlmostEqual(run.data.metrics["MAE"], 0.25)
        self.assertEqual(len(mlflow.MlflowClient().get_metric_history(run_id, "val_rmse_per_tree")), 3)
        files = {f.path for f in mlflow.MlflowClient().list_artifacts(run_id)}
        self.assertEqual(files, {"run.json", "predictions.csv", "forecast_vs_actual.png"})

    def test_off_switch_and_errors_never_fail(self):
        os.environ["EA_MLFLOW"] = "0"
        self.assertIsNone(self.tracking.log_run(self.run_dict("Naive baseline", "SE3", 0.3)))
        os.environ["EA_MLFLOW"] = "1"
        self.assertIsNone(self.tracking.log_run({"no": "model"}))  # broken run: warning, no exception

    def test_comparison_uses_latest_run_per_model_and_zone(self):
        import mlflow_compare
        for zone in ("SE3", "SE4"):
            self.tracking.log_run(self.run_dict("Naive baseline", zone, 0.40))
            self.tracking.log_run(self.run_dict("Chronos-2", zone, 0.50))
            self.tracking.log_run(self.run_dict("Chronos-2", zone, 0.30))  # newer: replaces the 0.50
        self.tracking.log_run(self.run_dict("Chronos-2", "SE3", 0.10, on="test"))  # other split: ignored
        mlflow = self.tracking._mlflow()
        table = mlflow_compare.latest_runs(mlflow, "val")
        self.assertEqual(len(table), 4)
        chronos = table[(table.model == "Chronos-2") & (table.zone == "SE3")].iloc[0]
        self.assertAlmostEqual(chronos.MAE, 0.30)
        self.assertAlmostEqual(mlflow_compare.improvement(table)[chronos.name], 25.0)
        out, mlflow_compare.OUT = mlflow_compare.OUT, Path(self.tmp.name) / "out"
        try:
            mlflow_compare.write(table, "val")
            self.assertIn("(+25%)", (mlflow_compare.OUT / "comparison.md").read_text(encoding="utf-8"))
            self.assertTrue((mlflow_compare.OUT / "mae_by_zone.png").exists())
        finally:
            mlflow_compare.OUT = out


if __name__ == "__main__":
    unittest.main()
