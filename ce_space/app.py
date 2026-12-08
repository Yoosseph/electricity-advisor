"""Cross-encoder check for the pre-filter: scores a question against FAQ phrasings in both directions.

POST /check {"question": "...", "texts": ["phrasing", ...]}
  -> {"scores": [{"e": entailment (min of both directions), "c": contradiction (max)}], "ms": model time}
GET / -> {"ok": true, ...}, for the keep-warm ping; also says which backend runs and what the CPU supports
If the API_KEY environment variable is set, /check needs the header x-api-key with that value.
BACKEND: onnx (ONNX Runtime, fused fp32 model from export_onnx.py; what the Dockerfile builds), torch (PyTorch fp32) or
bf16 (PyTorch, bfloat16 autocast); the last two need torch installed and were only used to compare speed.
"""
import os
import time

import numpy as np
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel
from transformers import AutoConfig, AutoTokenizer

MODEL = "joeddav/xlm-roberta-large-xnli"
BACKEND = os.getenv("BACKEND", "onnx")
THREADS = int(os.getenv("THREADS", "2"))
SRC = "tok" if os.path.isdir("tok") else MODEL  # tokenizer + config saved at build time (Dockerfile)
tok = AutoTokenizer.from_pretrained(SRC)
lab = {k.lower(): v for k, v in AutoConfig.from_pretrained(SRC).label2id.items()}
E, C = lab["entailment"], lab["contradiction"]

if BACKEND == "onnx":
    import onnxruntime as ort
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = THREADS
    session = ort.InferenceSession("onnx/ce_fused.onnx", opts, providers=["CPUExecutionProvider"])

    def logits(p, h):
        enc = tok(p, h, return_tensors="np", padding=True, truncation=True, max_length=128)
        return session.run(None, {"input_ids": enc["input_ids"].astype(np.int64),
                                  "attention_mask": enc["attention_mask"].astype(np.int64)})[0]
else:
    import torch
    from transformers import AutoModelForSequenceClassification
    torch.set_num_threads(THREADS)
    model = AutoModelForSequenceClassification.from_pretrained(MODEL).eval()

    def logits(p, h):
        enc = tok(p, h, return_tensors="pt", padding=True, truncation=True, max_length=128)
        with torch.inference_mode(), torch.autocast("cpu", dtype=torch.bfloat16, enabled=BACKEND == "bf16"):
            return model(**enc).logits.float().numpy()

logits(["warm up"], ["warm up"])  # the first run is slow; pay it at startup, not on the first question
flags = open("/proc/cpuinfo").read().split("flags")[1].split("\n")[0].split() if os.path.exists("/proc/cpuinfo") else []
app = FastAPI()


class Check(BaseModel):
    question: str
    texts: list[str]


@app.get("/")
def health():
    return {"ok": True, "backend": BACKEND, "threads": THREADS,
            "cpu": [f for f in ("avx2", "avx512f", "avx512_vnni", "avx512_bf16", "amx_bf16") if f in flags]}


@app.post("/check")
def check(req: Check, x_api_key: str = Header(None)):
    if os.getenv("API_KEY") and x_api_key != os.getenv("API_KEY"):
        raise HTTPException(401)
    t0 = time.perf_counter()
    n, q = len(req.texts), req.question
    x = logits([q] * n + req.texts, req.texts + [q] * n)
    p = np.exp(x - x.max(-1, keepdims=True))
    p /= p.sum(-1, keepdims=True)
    scores = [{"e": float(min(p[i, E], p[n + i, E])), "c": float(max(p[i, C], p[n + i, C]))} for i in range(n)]
    return {"scores": scores, "ms": round((time.perf_counter() - t0) * 1000, 1)}
