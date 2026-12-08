# Cross-encoder check (Google Cloud Run)

The chat's semantic pre-filter ([worker/src/prefilter.js](../worker/src/prefilter.js)) finds the closest common
question with bge-m3. bge-m3 cannot see a changed meaning ("when should I **not** charge tonight?" sits right next to
"when should I charge tonight?"). This service checks that the question means the same as the matched common question
before the instant answer is served. If the question contradicts the common question, the Worker follows a hand-made
link to its opposite (`LINKS` in prefilter.js). Anything unsure goes to the LLM.

- Model: [joeddav/xlm-roberta-large-xnli](https://huggingface.co/joeddav/xlm-roberta-large-xnli), an NLI
  cross-encoder (MIT). It is exported to ONNX and fused, in the public repo
  [mowaab/xlm-roberta-large-xnli-onnx](https://huggingface.co/mowaab/xlm-roberta-large-xnli-onnx). The decisions are
  identical to the PyTorch model on all 654 test questions, and it runs about 1.7× faster.
- `POST /check` with header `x-api-key` and body `{"question": "...", "texts": ["...", ...]}` returns
  `{"scores": [{"e": entailment, "c": contradiction}, ...], "ms": ...}`. Both directions are scored:
  `e` is the lower entailment and `c` the higher contradiction. `GET /` is a health check that also wakes the service.
- Speed on Cloud Run (4 vCPU): the usual check (question + one common question) takes about 0.3 s round trip; the
  largest (three texts) takes about 0.6 s; the Worker only sends one. A cold start takes about 20 s. The Worker wakes the service when the chat page
  opens or a question comes in (at most every 2 minutes). Questions asked before it is warm go to the LLM after
  the pre-filter's budget, `PREFILTER_BUDGET_MS` (800 ms for the embedding and the cross-encoder call together). The
  Worker makes one call with one text (~0.3 s): the matched common question. If the question contradicts it, the
  Worker answers with its fixed opposite in `LINKS`, if that answer's time, number, why and follow-up guards agree.

## Files

| File | What it does |
|---|---|
| app.py | FastAPI service; `BACKEND=onnx` (default), `torch` or `bf16` |
| Dockerfile | python:3.12-slim; downloads the ONNX model and tokenizer from Hugging Face at a pinned revision during the build |
| export_onnx.py | Makes the ONNX model. It is already on Hugging Face; rerun only to change the model |

## Deploy

The `ce-deploy` workflow (`.github/workflows/ce-deploy.yml`) deploys every change to `ce_space/` on `main` (README
changes excepted), or on **Run workflow**: a new version with no traffic, a smoke test against it (a paraphrase must
reach entailment 0.95, an opposite contradiction 0.8, a request without the key must be refused), then all traffic to
it. If the build or the test fails, the running version keeps serving. Settings and `API_KEY` carry over between
versions. It logs in to Google Cloud without a stored key (Workload Identity Federation): only this repository's `main`
can act as the deploy-only service account `ce-deploy` (rights: deploy Cloud Run, run Cloud Build, write images and
build sources). It needs the repository secrets `GCP_PROJECT`, `GCP_WIF_PROVIDER`, `GCP_DEPLOY_SA` and `CE_KEY`.

The first deploy, or a manual one:

```sh
gcloud run deploy ce-check --source ce_space --region europe-north1 \
  --cpu 4 --memory 8Gi --execution-environment gen2 --cpu-boost \
  --min-instances 0 --max-instances 1 --concurrency 4 --allow-unauthenticated \
  --set-env-vars THREADS=4,BACKEND=onnx,API_KEY=<a long random key>
```

`--allow-unauthenticated` lets the Worker reach it; the `API_KEY` check in app.py keeps others out. With min-instances 0
and max-instances 1 it stays inside the Cloud Run free tier (the pings and checks use about a tenth of it). Image
storage costs about $0.25 a month.

Then give the Worker the address and key as secrets (from `worker/`):

```sh
npx wrangler secret put CE_URL   # the service URL that gcloud printed
npx wrangler secret put CE_KEY   # the same key as API_KEY
```

Until both are set, the cross-encoder is off and the similarity threshold and margin decide alone.

## License note

The model is MIT, but it was trained on XNLI, whose data is CC BY-NC 4.0 (non-commercial). This is fine for this
course project. A commercial version would need a model trained only on commercial-friendly data (e.g. MNLI).
