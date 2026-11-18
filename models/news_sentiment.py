"""News sentiment, a proof of concept: shifts the served forecast up or down by the tone of recent energy news.

Each run does five steps:
    1. Fetch    the last two days of Swedish headlines about electricity from the Google News RSS search.
    2. Score    every headline with an LLM (NVIDIA Nemotron, as in the chat) from -1 (pushes SE3 prices down)
                to +1 (pushes them up), 0 if unrelated.
    3. Shift    every hour of the forecast /mcp serves by `average score × MAX_SHIFT` of its price.
    4. Release  the shifted forecast as its own model, "News sentiment", so /settings/live compares it with the real price.
                There is no historical news, so it has no validation score: the release gate is skipped and /mcp never
                picks it by default.
    5. Post     the whole run (headlines, prompt, the LLM's raw reply, scores, shift) to /api/sentiment. The "Sentiment
                analysis" button in the chat shows the latest run, and the chat's get_news_sentiment tool answers from it.

Started daily at 14:30 UTC by the Worker (workflow model-news), after the other models have released their forecasts.

Run from the project root (needs NVIDIA_API_KEY; without SITE_URL and INGEST_TOKEN nothing is uploaded):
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

MODEL = "News sentiment"  # name of the released forecast on the site
MAX_SHIFT = 0.10          # an average score of +1 raises every hour by 10 %, -1 lowers it by 10 %
MAX_HEADLINES = 30        # newest items sent to the LLM

# Google News search, in Swedish, limited to the last two days ("when:2d").
NEWS_URL = "https://news.google.com/rss/search"
QUERY = 'elpris OR elpriset OR kärnkraft OR Ringhals OR Forsmark OR "Nord Pool" when:2d'

# Same model and endpoint as the chat (NVIDIA_MODEL in worker/wrangler.toml).
LLM_URL = "https://integrate.api.nvidia.com/v1/chat/completions"
LLM_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b"
PROMPT = ("For each headline, how will it move the electricity spot price in the SE3 zone of Sweden over the next days? "
          "Answer only with a JSON list of numbers from -1 (price down) to 1 (price up), one per headline, 0 if unrelated.\n\n")

SITE = SITE_URL.rstrip("/")


def fetch_headlines():
    """Step 1: the newest Google News items, each as {title, source, pubDate, link}."""
    params = {"q": QUERY, "hl": "sv", "gl": "SE", "ceid": "SE:sv"}  # Swedish results, as seen from Sweden
    r = requests.get(NEWS_URL, params=params, headers=HEADERS, timeout=30)
    r.raise_for_status()
    items = ET.fromstring(r.content).iter("item")
    return [{field: item.findtext(field) for field in ("title", "source", "pubDate", "link")} for item in items][:MAX_HEADLINES]


def score_headlines(titles):
    """Step 2: one LLM call for all titles. Returns the prompt, the raw reply and one score per title."""
    prompt = PROMPT + "\n".join(f"{i}. {title}" for i, title in enumerate(titles, start=1))
    r = requests.post(LLM_URL, timeout=120, headers={"Authorization": f"Bearer {os.environ['NVIDIA_API_KEY']}"}, json={
        "model": LLM_MODEL,
        "chat_template_kwargs": {"enable_thinking": False},  # no reasoning: a short, direct answer
        "messages": [{"role": "user", "content": prompt}],
    })
    r.raise_for_status()
    reply = r.json()["choices"][0]["message"]["content"]
    return prompt, reply, parse_scores(reply, len(titles))


def parse_scores(reply, count):
    """The first [...] in the reply, read as JSON: exactly `count` numbers, each clamped to -1..1."""
    values = json.loads(re.search(r"\[.*\]", reply, re.S).group())  # tolerates text around the list
    if len(values) != count:
        raise ValueError(f"got {len(values)} scores for {count} headlines")
    return [max(-1.0, min(1.0, float(v))) for v in values]


def served_forecast():
    """The forecast /mcp serves by default: its model name and its future hours (SEK/kWh, indexed by UTC hour).

    /api/forecasts lists the default model first; /api/live has the same forecast with UTC times, and hours
    without an actual price are the ones still in the future.
    """
    model = requests.get(SITE + "/api/forecasts", headers=HEADERS, timeout=30).json()["forecasts"][0]["model"]
    live = requests.get(SITE + "/api/live", params={"days": 1}, headers=HEADERS, timeout=30).json()
    future = {pd.Timestamp(r["time_utc"]): r["forecast"] for r in live if r["model"] == model and r["actual"] is None}
    return model, pd.Series(future).sort_index()


def shift_forecast(forecast, score):
    """Step 3: every hour moves by score × MAX_SHIFT of its price. |price| keeps the direction right for negative prices."""
    return forecast + score * MAX_SHIFT * forecast.abs()


def post_run(run):
    """Step 5: store the run on the site (/api/sentiment), for the chat's button and its get_news_sentiment tool."""
    token = os.environ.get("INGEST_TOKEN")
    if not (os.environ.get("SITE_URL") and token):
        return
    requests.post(SITE + "/api/sentiment", json=run, timeout=30, headers={"Authorization": f"Bearer {token}"}).raise_for_status()
    print("posted to", SITE + "/api/sentiment")


def workflow_run_url():
    """Link to the GitHub Actions run, or "" when run locally."""
    env = os.environ
    if "GITHUB_RUN_ID" not in env:
        return ""
    return f"{env['GITHUB_SERVER_URL']}/{env['GITHUB_REPOSITORY']}/actions/runs/{env['GITHUB_RUN_ID']}"


def main():
    # 1-2. Fetch the headlines and score them; no headlines means a score of 0 (the forecast is released unchanged).
    headlines = fetch_headlines()
    prompt, reply, scores = score_headlines([h["title"] for h in headlines]) if headlines else ("", "", [])
    for headline, value in zip(headlines, scores):
        headline["score"] = value
        print(f"{value:+.1f}  {headline['title']}")
    score = sum(scores) / len(scores) if scores else 0.0

    # 3-4. Shift the served forecast and release it, without the gate (it can't be scored on past data).
    base_model, forecast = served_forecast()
    print(f"{len(headlines)} headlines, average score {score:+.2f}: {base_model} forecast shifted by {score * MAX_SHIFT:+.1%}")
    upload_forecast(MODEL, shift_forecast(forecast, score), gate=False)

    # 5. Store everything the "Sentiment analysis" dialog shows.
    post_run({
        "query": QUERY, "headlines": headlines, "prompt": prompt, "reply": reply,
        "score": round(score, 4), "max_shift": MAX_SHIFT, "shift": round(score * MAX_SHIFT, 4),
        "base_model": base_model, "model": MODEL, "hours": len(forecast), "run_url": workflow_run_url(),
    })


if __name__ == "__main__":
    main()
