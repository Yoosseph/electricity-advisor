# Chronos-2 LoRA fine-tune: seed sweep

100 seed runs with fine-tune configs:
LoRA,
lr 1e-4,
500 steps, 
batch 16

Results scored on validation set.

## Results over seeds

|      | MAE    | RMSE   | R²     |
|------|--------|--------|--------|
| mean | 0.1947 | 0.2935 | 0.7122 |
| std  | 0.0010 | 0.0016 | 0.0031 |
| min  | 0.1925 | 0.2904 | 0.7039 |
| max  | 0.1983 | 0.2977 | 0.7181 |

## Comparison to zero-shot

| Model                         | MAE    | RMSE   | R²     |
|-------------------------------|--------|--------|--------|
| Zero-shot Chronos-2           | 0.2040 | 0.3091 | 0.6807 |
| LoRA fine-tune (mean)         | 0.1947 | 0.2935 | 0.7122 |
| LoRA fine-tune (worst seed)   | 0.1983 | 0.2977 | 0.7039 |
| Improvement (mean vs zero-shot) | −4.6 % | −5.0 % | +0.032 |

Fine-tuning beats zero-shot on all three metrics, and the worst seed still beats zero-shot, so the gain does not depend on the seed.