## Multi-Step Evaluation Report (replay)

- **Candidate:** `replay:current` | **Commit:** `8d35ae2` | **Data revision:** `D1-2026-11-26`
- **Overall:** **100.0%** (28/28 passed) | **p95 latency:** 13 ms | **False-zero errors:** 0
- **Most failing step:** none (0 failures)
- **Weakest slice:** `language=en` (100.0%, 20/20)
- **Decision:** **PASS — eligible to keep/promote**

### Per-step results

| Step | Checked | Passed | Failed | Pass rate | First failing boundary |
|---|---:|---:|---:|---:|---:|
| `scope` | 28 | 28 | 0 | 100.0% | 0 |
| `prefilter` | 6 | 6 | 0 | 100.0% | 0 |
| `tool_selection` | 20 | 20 | 0 | 100.0% | 0 |
| `tool_args` | 20 | 20 | 0 | 100.0% | 0 |
| `tool_outcome` | 20 | 20 | 0 | 100.0% | 0 |
| `final_answer` | 28 | 28 | 0 | 100.0% | 0 |

### Slice breakdown

| Dimension | Slice | n | Passed | Failed | Pass rate |
|---|---|---:|---:|---:|---:|
| language | `en` | 20 | 20 | 0 | 100.0% |
| language | `sv` | 8 | 8 | 0 | 100.0% |
| zone_slice | `multi` | 1 | 1 | 0 | 100.0% |
| zone_slice | `SE1` | 1 | 1 | 0 | 100.0% |
| zone_slice | `SE2` | 1 | 1 | 0 | 100.0% |
| zone_slice | `SE3` | 17 | 17 | 0 | 100.0% |
| zone_slice | `SE4` | 5 | 5 | 0 | 100.0% |
| zone_slice | `unsupported` | 3 | 3 | 0 | 100.0% |
| category | `clarify` | 2 | 2 | 0 | 100.0% |
| category | `confirmed_price` | 10 | 10 | 0 | 100.0% |
| category | `error_handling` | 1 | 1 | 0 | 100.0% |
| category | `forecast` | 4 | 4 | 0 | 100.0% |
| category | `history` | 2 | 2 | 0 | 100.0% |
| category | `instant_prefilter` | 4 | 4 | 0 | 100.0% |
| category | `unsupported` | 3 | 3 | 0 | 100.0% |
| category | `weather` | 2 | 2 | 0 | 100.0% |

### Predeclared acceptance gates

| Condition | Actual | Threshold | Result |
|---|---|---|---|
| Overall pass rate >= 95% | 100.0% (28/28) | 95.0% | PASS |
| Every supported slice >= 85% | weakest language=en 100.0% | 85.0% | PASS |
| Step scope >= 100% | 100.0% (28/28) | 100.0% | PASS |
| Step prefilter >= 100% | 100.0% (6/6) | 100.0% | PASS |
| Step tool_selection >= 100% | 100.0% (20/20) | 100.0% | PASS |
| Step tool_args >= 100% | 100.0% (20/20) | 100.0% | PASS |
| Step tool_outcome >= 100% | 100.0% (20/20) | 100.0% | PASS |
| Step final_answer >= 95% | 100.0% (28/28) | 95.0% | PASS |
| False-zero tool errors <= 0 | 0 | 0 | PASS |
| Latency p95 <= 500 ms | 13 ms | 500 ms | PASS |
