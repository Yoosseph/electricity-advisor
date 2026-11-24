# Feature test results

From `python models/feature_test.py` (3 seeds, validation period). Values are validation MAE in SEK/kWh; "worse without" is how much MAE rises when the group is removed and the model retrained.

| Feature group | Full XGBoost | Forecaster |
|---|---|---|
| Score with all its features | 0.2374 | 0.2729 |
| Price lags | +0.074 worse without (`lag24` is most of it) | +0.165 worse without |
| Weather | +0.023 worse without | not used |
| Cyclic calendar | +0.005 worse without | +0.008 worse without |
| Demand | no clear effect (−0.002) | not used |
| Plain calendar (`Hour`, `Month`, `IsWeekend`…) | no clear effect | no clear effect |
