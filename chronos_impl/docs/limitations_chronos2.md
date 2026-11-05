# Limitations (model workflow)

1. **Zero-shot model.** Chronos-2 is used as published (amazon/chronos-2), not fine-tuned on
   SE3 prices. The training days only serve as history (context) for the forecasts.
2. **Hourly prices.** The default input is the team's hourly dataset (site API), so from 2025-10-01 the
   four 15-minute prices of each hour are averaged. Errors are per hour, not per quarter.
   `grid: 15min` only repeats hourly values; for true 15-minute forecasts the input must be a
   15-minute file (`data.frequency: 15min`).
3. **Publication time is assumed.** Day D is treated as known from 13:00 local on D-1. Real
   delays are not modelled.
4. **Covariates are past-only.** Weather columns are observations and Demand_MW is only published
   for the next day, so none of them are given as known future values. Weather forecasts would
   be needed for that.
5. **One validation block.** Oct 2025-Feb 2026 is autumn/winter; errors in summer will differ.
6. **Long horizons.** h=7 asks the model for 169 hourly steps in one call. Chronos-2 handles this,
   but quality usually drops with the horizon (see `metrics_by_horizon.png`).
7. **Spot price only.** Excludes VAT, energy tax, grid fees and supplier margin.
8. **Test set used once.** Feb-Jun 2026 is evaluated only for the final report.
9. **XGBoost early stopping uses validation.** As in `models/xgboost_hourly_price.py`, the number
   of trees and the seed are chosen on the validation days, so its validation score is slightly
   optimistic. The test score is not affected.
10. **No weather forecasts.** The naive baseline and XGBoost use prices and the calendar only;
    the weather columns are observations and would leak if used for the forecast day.
