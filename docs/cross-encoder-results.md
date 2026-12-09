# Cross-encoder pre-filter: experiment results

_The scripts named below were run on a separate experiments branch and are not kept in this repository; the results and the choices they led to are._

Outputs of the scripts in this folder, rerun on 2026-12-08 on the current `pipeline/common_questions.json`, unless a
section says otherwise. Each section names the script; rerun it to get the full table.

**Question sets** (labelled by hand against what each precomputed answer actually says):

| Set | Size | Source | Used for |
|---|---|---|---|
| dev | 204 | written for the known weak spots (antonyms, negation, other days and places) | tuning: thresholds, guards, links |
| held-out | 300 | ChatGPT (1-200) and Gemini (201-300), from a prompt describing only the website (`real_testset.py`) | validation |
| fresh | 150 | the same prompt, pasted after the design was fixed (`fresh_testset.py`) | validation |

Later choices (time words, link design) were also checked on held-out and fresh, so both are validation sets, not an
untouched test set. **Wrong** = a precomputed answer that does not answer the question. Sending a question to the LLM
is never wrong, only slower.

## 1. Final design: today's route vs the cross-encoder route

`speed_compare.mjs` and `skip_negation.mjs` (V0), with the Worker's own decision code (`worker/src/prefilter.js`).
"Today" is the route on the site now (similarity 0.78, margin 0.02, keyword guards, today's FAQ file).

| Set | Today right / wrong | Cross-encoder right / wrong |
|---|---|---|
| dev | 57 / 21 | 68 / 2 |
| held-out | 16 / 7 | 15 / 1 |
| fresh | 13 / 0 | 9 / 0 |

Remaining wrong answers: "What's the average spot price tomorrow?" -> tomorrow_published (dev), "Is this a pricy hour
for electricity?" -> most_expensive (dev), "Nu blev jag nyfiken, hur sätts elpriset egentligen?" -> price_now (held-out).

**Speed** (measured 2026-12-07 against the Cloud Run service, 800 ms budget; not rerun, since it needs the live service):

| | |
|---|---|
| Cross-encoder call, one text | median ~0.3 s, p90 ~0.4 s, max ~0.6 s |
| Average added time per question vs today | ~+0.2 s (LLM time varied 1.0-2.0 s) |
| Questions out of the 800 ms budget | at most 1 per set |

The rerun used a local copy of the service (same model and code), so its decisions are identical but its times (about
40 ms per call on a desktop CPU) say nothing about the site.

## 2. Which kind of design (`ce_designs.py`, dev 204)

Each design at its safest setting. Wrong old/new = wrong answers on the original / newer dev wordings; fast = questions
answered without the LLM; ms = added CPU time per fast-path question (this PC).

| Design | Wrong old/new | Fast | CE share | ms |
|---|---|---|---|---|
| 1 today | 6 / 17 | 81 | 0% | 0 |
| 2 broader keyword lists | 0 / 17 | 64 | 0% | 0 |
| 3 cross-encoder on all candidates (0.99) | 0 / 2 | 77 | 100% | 596 |
| 4 keyword list triggers the cross-encoder | 0 / 17 | 87 | 30% | 186 |
| 8 verify: cross-encoder checks the matched FAQ (0.95, 1 text) | 0 / 0 | 59 | 57% | 42 |
| 10 verify + link to opposites | 0 / 0 | 64 | 85% | 144 |

Longer keyword lists (2, 4) never fix new wordings (17 wrong); only the cross-encoder does. Checking one text (8) is the
safest and cheapest, which is why the final design makes one call.

## 3. Entailment threshold 0.95 (`ce_designs.py`, verify sweep, dev)

Wrong old/new and fast answers for 1 text checked (k=1) and 3 texts (k=3):

| Threshold | k=1 | k=3 |
|---|---|---|
| 0.3 | 0/3, 65 | 0/5, 73 |
| 0.5 | 0/2, 63 | 0/4, 73 |
| 0.7 | 0/2, 59 | 0/3, 71 |
| 0.9 | 0/1, 59 | 0/3, 71 |
| **0.95** | **0/0, 59** | 0/1, 69 |
| 0.98 | 0/0, 57 | 0/1, 69 |
| 0.99 | 0/0, 55 | 0/1, 67 |

0.95 is the lowest threshold with no wrong answers; higher only loses right answers.

## 4. Contradiction threshold 0.8 (`ce_link_contra.py`, dev)

Verify 1 text + link to the opposite FAQ when contradiction >= C:

| C | Wrong | Fast | Links right / wrong |
|---|---|---|---|
| 0.3 | 2 | 86 | 27 / 2 |
| 0.5 | 1 | 86 | 27 / 1 |
| 0.7 | 1 | 86 | 27 / 1 |
| **0.8** | **0** | 85 | 26 / 0 |
| 0.9 | 0 | 85 | 26 / 0 |
| 0.95 | 0 | 82 | 23 / 0 |

0.8 is the lowest value with no wrong links.

## 5. Similarity cut 0.70 (`ce_coverage.py`)

Below the cut a question goes straight to the LLM; above it, the cross-encoder decides. 1 text, entailment 0.95,
LLM-anchor rule on. "Today" here is today's rules on the new FAQ file, so it differs from section 1.

| Cut | Dev wrong | Dev fast (of 151) | Dev links | CE share |
|---|---|---|---|---|
| 0.78 | 2 | 86 | 25 / 0 | 86% |
| 0.75 | 2 | 88 | 27 / 0 | 90% |
| 0.72 | 2 | 88 | 27 / 0 | 93% |
| **0.70** | 2 | **89** | 28 / 0 | 94% |
| 0.65 | 2 | 89 | 28 / 0 | 95% |
| 0.60 | 2 | 89 | 28 / 0 | 95% |

Held-out (102 with a precomputed answer), same setup: today 12 wrong, 28 fast; cut 0.78: 1 wrong, 15 fast;
cut 0.70: 2 wrong, 26 fast. Below 0.70 nothing more is answered, only more calls are made. Looking at more FAQs or
texts per question (N=2, k=2) answers more on dev but gives 7-10 wrong on held-out, so the final design checks one.

## 6. Link variants (`instant_link.mjs`, 2026-12-07, live cross-encoder; not rerun)

Same scores for all three; right / wrong on dev, held-out, fresh. The script ran against an earlier version of
`prefilter.js` and no longer runs as is.

| Variant | Dev | Held-out | Fresh |
|---|---|---|---|
| A: a second call checks the linked FAQ | 67 / 2 | 16 / 1 | 10 / 0 |
| B: straight to the one literal opposite + keyword guards (final) | 68 / 4 | 15 / 1 | 9 / 0 |
| C: straight to the opposite, no checks | 8, 4 and 3 wrong links | | |

A needs two calls (~0.75 s), too slow for the 800 ms budget. B's 2 extra dev errors were Easter questions; adding
special days, seasons and months to the time guard fixed them (B is 68 / 2 in section 1). C shows the keyword guards
on links are needed.

## 7. Negation guard when the cross-encoder agrees (`skip_negation.mjs`)

V0 keeps every keyword guard; V1 skips the negation guard when entailment >= 0.95; V2 also skips the polarity guard.

| | Dev | Held-out | Fresh |
|---|---|---|---|
| V0 (final) | 68 / 2 | 15 / 1 | 9 / 0 |
| V1 | 69 / 2 | 15 / 1 | 9 / 0 |
| V2 | 71 / 2 | 15 / 1 | 9 / 0 |

V2 answers 3 more dev questions ("When is electricity not expensive tomorrow?") with no new errors, but only on dev,
so the guards stay (V0).

## 8. Speed-ups of the same model (`speed_variants.py`)

Median ms per call on this PC, 4 threads, 2 texts (usual) and 6 (worst case), and accuracy with the coverage setup
(wrong / fast / links per set; max score change vs the GPU fp32 reference):

| Variant | 2 texts | 6 texts | Dev | Held-out | Fresh | Max change |
|---|---|---|---|---|---|---|
| torch fp32 | 95 | 227 | 2/89/28-0 | 2/26/11-0 | 0/11/3-0 | 0.000 |
| torch bf16 | 53 | 114 | 2/89/28-0 | 2/26/11-0 | 0/11/3-0 | 0.187 |
| onnx fp32 | 61 | 95 | 2/89/28-0 | 2/26/11-0 | 0/11/3-0 | 0.000 |
| **onnx fused** (deployed) | 40 | 96 | 2/89/28-0 | 2/26/11-0 | 0/11/3-0 | 0.000 |
| onnx int8 (0.95) | 17 | 37 | 2/88/25-0 | 0/25/9-0 | 0/13/4-0 | 0.962 |

ONNX fused gives the same scores as the reference, about 2x faster than PyTorch. int8 is faster but shifts some scores
by up to 0.96, so it is not safe with fixed thresholds. bf16 gave no gain on Cloud Run's CPUs.

## Not rerun

`ce_compare.py` (10 off-the-shelf cross-encoders; only xlm-roberta-large-xnli was good enough), `ce_finetune.py`
(fine-tuning was unstable), `ce_external.py` and `llm_verify.py` (an LLM as the checker: 2-4 wrong, ~1.1 s),
`ce_band.py`, `nli_test.py`, `nli_link_test.py`, `space_speed.py` and `two_step_dev.*` belong to earlier designs.
