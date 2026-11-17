"""News sentiment, a proof of concept: shifts the served forecast up or down by the tone of recent energy news.

Reads the last two days of Swedish headlines about electricity from Google News, lets an LLM (NVIDIA Nemotron, as in
the chat) score each one from -1 (pushes SE3 prices down) to +1 (pushes them up), and moves every hour of the served
forecast by up to MAX_SHIFT of its price in the direction of the average score. It is released as its own model, so
/settings/live compares it with the real price. There is no historical news, so it has no validation score and the
release gate is skipped; /mcp therefore never picks it by default. Every run (headlines, the LLM's reply, the scores
and the shift) is posted to /api/sentiment: the "Sentiment analysis" button in the chat shows the latest one, and the
chat's get_news_sentiment tool answers from it.

Run from the project root (needs NVIDIA_API_KEY):
    python models/news_sentiment.py
"""
import json
import os
import re
import xml.etree.ElementTree as ET

import pandas as pd
import requests

from baseline import HEADERS, SITE_URL
from report import upload_forecast

MODEL = "News sentiment"
MAX_SHIFT = 0.10  # an average score of +1 raises every hour by 10 %, -1 lowers it by 10 %
QUERY = 'elpris OR elpriset OR kärnkraft OR Ringhals OR Forsmark OR "Nord Pool" when:2d'
NVIDIA_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b"
PROMPT = ("For each headline, how will it move the electricity spot price in the SE3 zone of Sweden over the next days? "
          "Answer only with a JSON list of numbers from -1 (price down) to 1 (price up), one per headline, 0 if unrelated.\n\n")


def headlines(limit=30):
    """The newest items of the Google News search: title, source, published and link."""
    r = requests.get("https://news.google.com/rss/search", params={"q": QUERY, "hl": "sv", "gl": "SE", "ceid": "SE:sv"},
                     headers=HEADERS, timeout=30)
    r.raise_for_status()
    return [{k: item.findtext(k) for k in ("title", "source", "pubDate", "link")}
            for item in ET.fromstring(r.content).iter("item")][:limit]


def scores(titles):
    """The prompt, the LLM's raw reply and the parsed score per title."""
    prompt = PROMPT + "\n".join(f"{i + 1}. {t}" for i, t in enumerate(titles))
    r = requests.post("https://integrate.api.nvidia.com/v1/chat/completions", timeout=120,
                      headers={"Authorization": f"Bearer {os.environ['NVIDIA_API_KEY']}"},
                      json={"model": NVIDIA_MODEL, "chat_template_kwargs": {"enable_thinking": False},
                            "messages": [{"role": "user", "content": prompt}]})
    r.raise_for_status()
    reply = r.json()["choices"][0]["message"]["content"]
    values = json.loads(re.search(r"\[.*\]", reply, re.S).group())
    if len(values) != len(titles):
        raise ValueError(f"got {len(values)} scores for {len(titles)} headlines")
    return prompt, reply, [max(-1.0, min(1.0, float(v))) for v in values]


def served_forecast():
    """The forecast /mcp serves by default (its model name and a SEK/kWh series indexed by UTC hour)."""
    site = SITE_URL.rstrip("/")
    model = requests.get(site + "/api/forecasts", headers=HEADERS, timeout=30).json()["forecasts"][0]["model"]
    rows = [r for r in requests.get(site + "/api/live", params={"days": 1}, headers=HEADERS, timeout=30).json()
            if r["model"] == model and r["actual"] is None]
    return model, pd.Series({pd.Timestamp(r["time_utc"]): r["forecast"] for r in rows}).sort_index()


def main():
    items = headlines()
    prompt, reply, values = scores([h["title"] for h in items]) if items else ("", "", [])
    for h, v in zip(items, values):
        h["score"] = v
        print(f"{v:+.1f}  {h['title']}")
    score = sum(values) / len(values) if values else 0.0
    base, forecast = served_forecast()
    print(f"{len(items)} headlines, average score {score:+.2f}: {base} forecast shifted by {score * MAX_SHIFT:+.1%}")
    upload_forecast(MODEL, forecast + score * MAX_SHIFT * forecast.abs(), gate=False)

    env = os.environ
    run = {"query": QUERY, "headlines": items, "prompt": prompt, "reply": reply, "score": round(score, 4),
           "max_shift": MAX_SHIFT, "shift": round(score * MAX_SHIFT, 4), "base_model": base, "model": MODEL, "hours": len(forecast),
           "run_url": f"{env['GITHUB_SERVER_URL']}/{env['GITHUB_REPOSITORY']}/actions/runs/{env['GITHUB_RUN_ID']}"
                      if "GITHUB_RUN_ID" in env else ""}
    if env.get("SITE_URL") and env.get("INGEST_TOKEN"):
        requests.post(SITE_URL.rstrip("/") + "/api/sentiment", json=run, timeout=30,
                      headers={"Authorization": f"Bearer {env['INGEST_TOKEN']}"}).raise_for_status()
        print("posted to", SITE_URL.rstrip("/") + "/api/sentiment")


if __name__ == "__main__":
    main()
