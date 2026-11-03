# Our dataset vs the KNIME export

Matched 31794 hours on local time (the repeated October hour is left out).

## Problems found in the KNIME file

- 31986 rows from 2022-11-01 02:00:00 to 2026-06-28 11:00:00 (local time, no UTC offset).
- 3 timestamps are repeated, 189 extra rows (worst: 2023-10-29T02:00 x64).
- 253 hours missing from the hourly grid (first: 2022-11-09 03:00:00, 2022-11-11 10:00:00, 2022-11-12 12:00:00, 2022-11-25 09:00:00, 2022-11-29 09:00:00).
- 581 rows with Cloud Coverage > 100 (SMHI code 113 = sky not visible).

## Column by column

| KNIME column | ours | hours compared | mean abs diff | max abs diff | identical (±1%) | correlation | best shift (h) |
|---|---|---|---|---|---|---|---|
| SEK_per_kWh | SEK_per_kWh | 31794 | 0.1516 | 3.757 | 48.9% | 0.9112 | +0 |
| Temperature | temperature_C | 31794 | 1.657 | 13.9 | 3.6% | 0.9604 | +0 |
| Wind Speed | wind_speed_ms | 31794 | 0 | 0 | 100.0% | 1.0000 | +0 |
| Cloud Coverage | cloud_cover_pct | 31247 | 28.6 | 113 | 43.3% | 0.4571 | -3 |
| Demand_MW | Demand_MW | 31794 | 0.01818 | 31.67 | 100.0% | 1.0000 | +0 |
| Radiation | radiation_Wm2 | 31794 | 36.88 | 625.3 | 36.5% | 0.9373 | +1 |
| Sunshine | sunshine_s | 31794 | 267.3 | 3600 | 73.2% | 0.8583 | +1 |

Best shift +1 means KNIME puts a value one hour later than we do (for example SMHI's end-of-hour timestamp used as the label), -1 one hour earlier. 0 means the hours line up.
