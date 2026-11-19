"""News sentiment, a proof of concept: how the tone of recent energy news would shift the Chronos-2 V3 forecast.

Nothing of it reaches the chat or /mcp: the shifted forecast is not released until it is calibrated.

Each run does four steps:
    1. Fetch    the last two days of Swedish headlines about electricity from the Google News RSS search.
    2. Score    every headline with an LLM (NVIDIA Nemotron, as in the chat) from -1 (pushes SE3 prices down)
                to +1 (pushes them up), 0 if unrelated.
    3. Shift    every hour of BASE_MODEL's released forecast by `average score × MAX_SHIFT` of its price.
    4. Post     the whole run (headlines, prompt, the LLM's raw reply, scores, shift, hourly forecast, any error) to
                /api/sentiment, even if a step failed. /settings/sentiment shows the latest run.

Started daily at 14:30 UTC by the Worker (workflow model-news), after the day's forecasts, or with "Run now" on /settings/sentiment.

Run from the project root (needs NVIDIA_API_KEY; without SITE_URL and INGEST_TOKEN nothing is uploaded):
    python models/news_sentiment.py
"""
import json
import os
import re
import time
import xml.etree.ElementTree as ET

import pandas as pd
import requests

from baseline import HEADERS, SITE_URL
from report import raise_for_site

MODEL = "News sentiment"  # name of the shifted forecast on /settings/sentiment
BASE_MODEL = "Chronos-2 V3"  # the forecast every run shifts (Live comparison shows it as "Chronos-2 V3 + news")
MAX_SHIFT = 1.0           # an average score of +1 doubles every hour, -1 lowers it to 0; +0.3 adds 30 %
MAX_HEADLINES = 30        # newest items sent to the LLM

# Google News search, in Swedish, limited to the last two days ("when:2d").
NEWS_URL = "https://news.google.com/rss/search"
QUERY = 'elpris OR elpriset OR kärnkraft OR Ringhals OR Forsmark OR "Nord Pool" when:2d'

# Same model and endpoint as the chat (NVIDIA_MODEL in worker/wrangler.toml).
LLM_URL = "https://integrate.api.nvidia.com/v1/chat/completions"
LLM_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b"
PROMPT = ("For each headline, how will it move the electricity spot price in the SE3 zone of Sweden over the next days? "
          "Answer only with a JSON object from each headline's number to a score from -1 (price down) to 1 (price up), "
          '0 if unrelated, e.g. {"1": 0.5, "2": 0}.\n\n')

SITE = SITE_URL.rstrip("/")


def fetch_headlines():
    """Step 1: the newest Google News items, each as {title, source, pubDate, link}."""
    params = {"q": QUERY, "hl": "sv", "gl": "SE", "ceid": "SE:sv"}  # Swedish results, as seen from Sweden
    for wait in (30, 60, 120, None):  # Google sometimes answers cloud servers (GitHub Actions) with 503 or 429 for a while
        r = requests.get(NEWS_URL, params=params, headers=HEADERS, timeout=30)
        if r.status_code not in (429, 500, 502, 503, 504) or wait is None:
            break
        print(f"Google News answered {r.status_code}, retrying in {wait} s")
        time.sleep(wait)
    r.raise_for_status()
    items = ET.fromstring(r.content).iter("item")
    return [{field: item.findtext(field) for field in ("title", "source", "pubDate", "link")} for item in items][:MAX_HEADLINES]


def ask_llm(titles):
    """Step 2: one LLM call for all titles. Returns the prompt and the raw reply."""
    prompt = PROMPT + "\n".join(f"{i}. {title}" for i, title in enumerate(titles, start=1))
    r = requests.post(LLM_URL, timeout=120, headers={"Authorization": f"Bearer {os.environ['NVIDIA_API_KEY']}"}, json={
        "model": LLM_MODEL,
        "chat_template_kwargs": {"enable_thinking": False},  # no reasoning: a short, direct answer
        "messages": [{"role": "user", "content": prompt}],
    })
    r.raise_for_status()
    reply = r.json()["choices"][0]["message"]["content"]
    return prompt, reply


def parse_scores(reply, count):
    """The first {...} in the reply, read as JSON: one score per headline number, clamped to -1..1.

    A headline the LLM skipped gets None (shown as "–") and is left out of the average, since LLMs sometimes miss
    one in a long list. Fails only if no headline got a score.
    """
    match = re.search(r"\{.*\}", reply, re.S)  # tolerates text around the object
    if not match:
        raise ValueError("no {...} object in the LLM's reply")
    values = json.loads(match.group())
    scores = [max(-1.0, min(1.0, float(values[str(i)]))) if str(i) in values else None for i in range(1, count + 1)]
    if all(v is None for v in scores):
        raise ValueError("the LLM's reply has no score for any headline")
    return scores


def base_forecast():
    """BASE_MODEL's released forecast for the hours without a real price yet (SEK/kWh, indexed by UTC hour).

    /api/live has every released forecast with UTC times; hours without an actual price are still in the future.
    Fails if there is none, so a run never shifts another model under BASE_MODEL's name.
    """
    live = requests.get(SITE + "/api/live", params={"days": 1}, headers=HEADERS, timeout=30).json()
    future = {pd.Timestamp(r["time_utc"]): r["forecast"] for r in live if r["model"] == BASE_MODEL and r["actual"] is None}
    if not future:
        raise ValueError(f"no released {BASE_MODEL} forecast for the coming hours (run model-chronos first)")
    return BASE_MODEL, pd.Series(future).sort_index()


def shift_forecast(forecast, score):
    """Step 3: every hour moves by score × MAX_SHIFT of its price. |price| keeps the direction right for negative prices."""
    return forecast + score * MAX_SHIFT * forecast.abs()


def post_run(run):
    """Step 4: store the run on the site (/api/sentiment), for /settings/sentiment."""
    token = os.environ.get("INGEST_TOKEN")
    if not (os.environ.get("SITE_URL") and token):
        return
    raise_for_site(requests.post(SITE + "/api/sentiment", json=run, timeout=30, headers={"Authorization": f"Bearer {token}"}))
    print("posted to", SITE + "/api/sentiment")


def workflow_run_url():
    """Link to the GitHub Actions run, or "" when run locally."""
    env = os.environ
    if "GITHUB_RUN_ID" not in env:
        return ""
    return f"{env['GITHUB_SERVER_URL']}/{env['GITHUB_REPOSITORY']}/actions/runs/{env['GITHUB_RUN_ID']}"


def main():
    # Everything /settings/sentiment shows. Posted even if a step fails, with the error, so it can be debugged there.
    run = {"query": QUERY, "headlines": [], "prompt": "", "reply": "", "score": 0.0, "max_shift": MAX_SHIFT, "shift": 0.0,
           "base_model": None, "model": MODEL, "hours": 0, "forecast": [], "run_url": workflow_run_url()}
    try:
        # 1-2. Fetch the headlines and score them; no headlines means a score of 0 (no shift).
        run["headlines"] = headlines = fetch_headlines()
        if headlines:
            run["prompt"], run["reply"] = ask_llm([h["title"] for h in headlines])  # stored before parsing, for debugging
            scores = parse_scores(run["reply"], len(headlines))
            for headline, value in zip(headlines, scores):
                headline["score"] = value
                print("   –  " if value is None else f"{value:+.1f}  ", headline["title"])
            scored = [v for v in scores if v is not None]
            run["score"] = round(sum(scored) / len(scored), 4)
        run["shift"] = round(run["score"] * MAX_SHIFT, 4)

        # 3. Shift BASE_MODEL's forecast. It is only stored with the run, not released, until it is calibrated.
        run["base_model"], forecast = base_forecast()
        shifted = shift_forecast(forecast, run["score"])
        run["hours"] = len(forecast)
        run["forecast"] = [{"time_utc": t.strftime("%Y-%m-%dT%H:%M:%SZ"), "base": round(float(forecast[t]), 5),
                            "shifted": round(float(shifted[t]), 5)} for t in forecast.index]
        print(f"{len(headlines)} headlines, average score {run['score']:+.2f}: {run['base_model']} forecast shifted by {run['shift']:+.1%}")
    except Exception as e:
        run["error"] = f"{type(e).__name__}: {e}"
        raise
    finally:
        # 4. Store the run, successful or not.
        post_run(run)


if __name__ == "__main__":
    main()
