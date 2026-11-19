"""Embed the common questions' example phrasings for the chat's semantic pre-filter (worker/src/prefilter.js).

    python -m pipeline.embed_intents            # rebuild worker/src/intent-vectors.json if the examples changed
    python -m pipeline.embed_intents --force    # rebuild even if they didn't
    python -m pipeline.embed_intents --check    # exit 1 if the file doesn't match the examples (no API calls)

Every question in pipeline/common_questions.json (its question and examples, skipped ones too, so a question about
them goes to the LLM instead of a near miss) and the llm_anchors are embedded with Workers AI @cf/baai/bge-m3 through
the Cloudflare REST API, L2-normalized and written to worker/src/intent-vectors.json, which is bundled into the
Worker. The Worker embeds questions with the same model, so the scores compare like with like.

The file holds a hash of the model and the normalized texts. The Worker uses the vectors only if the hash matches
its own copy of common_questions.json, so vectors of older examples are never used (everything goes to the LLM).
deploy.yml runs this before every deploy; it makes no API calls when the file is up to date.

Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (with the Workers AI permission) when it embeds.
"""
import argparse
import json
import math
import os
import re
import sys
import time
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

import requests

MODEL = "@cf/baai/bge-m3"
LLM_ANCHOR = "_llm"
ROOT = Path(__file__).resolve().parent.parent
QUESTIONS = ROOT / "pipeline" / "common_questions.json"
OUT = ROOT / "worker" / "src" / "intent-vectors.json"
BATCH = 50        # texts per API call
DECIMALS = 5      # rounding of the stored vectors (keeps the bundle small; cosine changes < 1e-4)


def normalize(text):
    """Same as normalizeQuery in worker/src/prefilter.js: trim, lowercase, collapse whitespace, drop trailing ?!."""
    t = re.sub(r"\s+", " ", unicodedata.normalize("NFC", str(text)).lower()).strip()
    return re.sub(r"[?!.]+$", "", t).strip()


def fnv1a(text):
    """FNV-1a, 32 bit, of the UTF-8 bytes as 8 hex digits; same as fnv1a in prefilter.js."""
    h = 0x811C9DC5
    for b in text.encode("utf-8"):
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return f"{h:08x}"


def embedded_texts(common):
    """[[id, [normalized texts]]]: each question and its examples, then the llm_anchors (embeddedTexts in prefilter.js)."""
    out = [[q["id"], [normalize(t) for t in [q["question"], *q.get("examples", [])]]] for q in common["questions"]]
    if common.get("llm_anchors"):
        out.append([LLM_ANCHOR, [normalize(t) for t in common["llm_anchors"]]])
    return out


def texts_hash(common):
    return fnv1a(json.dumps([MODEL, embedded_texts(common)], ensure_ascii=False, separators=(",", ":")))


def l2(v):
    n = math.sqrt(sum(x * x for x in v))
    if not n:
        raise ValueError("zero vector from the model")
    return [round(x / n, DECIMALS) for x in v]


def embed(texts, account, token):
    """bge-m3 vectors of texts, through the Workers AI REST API, with retries."""
    url = f"https://api.cloudflare.com/client/v4/accounts/{account}/ai/run/{MODEL}"
    out = []
    for i in range(0, len(texts), BATCH):
        batch = texts[i:i + BATCH]
        for attempt in range(4):
            r = requests.post(url, headers={"Authorization": f"Bearer {token}"}, json={"text": batch}, timeout=60)
            if r.status_code < 500 and r.status_code != 429:
                break
            time.sleep(2 ** attempt)
        if not r.ok:
            raise SystemExit(f"Workers AI returned {r.status_code}: {r.text[:300]}")
        data = r.json().get("result", {}).get("data")
        if not isinstance(data, list) or len(data) != len(batch):
            raise SystemExit(f"Unexpected Workers AI response: {r.text[:300]}")
        out.extend(data)
    return out


def current(path=OUT):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true", help="embed even if the file is up to date")
    ap.add_argument("--check", action="store_true", help="only check that the file matches the examples")
    a = ap.parse_args()
    common = json.loads(QUESTIONS.read_text(encoding="utf-8"))
    want = texts_hash(common)
    have = current()
    up_to_date = bool(have and have.get("model") == MODEL and have.get("hash") == want and have.get("vectors"))
    if a.check:
        print("intent-vectors.json is up to date" if up_to_date else
              f"intent-vectors.json is outdated (hash {have and have.get('hash')}, examples {want}): run python -m pipeline.embed_intents")
        sys.exit(0 if up_to_date else 1)
    if up_to_date and not a.force:
        print(f"intent-vectors.json is up to date ({len(have['vectors'])} vectors, hash {want})")
        return
    account, token = os.environ.get("CLOUDFLARE_ACCOUNT_ID"), os.environ.get("CLOUDFLARE_API_TOKEN")
    if not account or not token:
        raise SystemExit("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (a token with the Workers AI permission).")
    pairs = [(i, t) for i, texts in embedded_texts(common) for t in dict.fromkeys(texts)]  # no duplicate texts per intent
    vectors = embed([t for _, t in pairs], account, token)
    dims = {len(v) for v in vectors}
    if len(dims) != 1:
        raise SystemExit(f"Vectors of different lengths: {sorted(dims)}")
    out = {"model": MODEL, "hash": want, "dims": dims.pop(), "created": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "vectors": [{"id": i, "text": t, "vector": l2(v)} for (i, t), v in zip(pairs, vectors)]}
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}: {len(pairs)} vectors of {out['dims']} dims, hash {want}, "
          f"{OUT.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
