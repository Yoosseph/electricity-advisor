"""News sentiment, a proof of concept: how the tone of recent energy news would shift the Chronos-2 V4 forecast.

Nothing of it reaches the chat or /mcp: the shifted forecast is not released until it is calibrated.

Each run does these steps. The LLM only picks a letter per story; everything that needs judgement about numbers or the
direction of the price is done by this script, since the LLM gets those wrong (it mixed up "good news" with "price up").
    1. Fetch    the last two days of Swedish headlines about electricity from the Google News RSS search.
    2. Group    headlines about the same story (the same title from several outlets) into one story (script).
    3. Classify each story with an LLM (NVIDIA Nemotron, as in the chat) into one of CATEGORIES: more or less power, or
                more or less demand, in the next two days, or E for anything else.
    4. Score    the script turns each letter into a direction (-1 price down, +1 up, 0 for E) and the score into the
                share of relevant stories pointing up minus the share pointing down, from -1 to +1.
    5. Shift    every hour of BASE_MODEL's released forecast by `score × MAX_SHIFT` of its price.
    6. Post     the whole run (headlines, stories, prompt, the LLM's raw reply, score, shift, hourly forecast, any error) to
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
BASE_MODEL = "Chronos-2 V4"  # the forecast every run shifts (Live comparison shows it as "Chronos-2 V4 + news")
MAX_SHIFT = 0.2           # a score of +1 (every relevant story points up) raises every hour by 20 %, -1 lowers it by 20 %
MAX_HEADLINES = 30        # newest items sent to the LLM

# Google News search, in Swedish, limited to the last two days ("when:2d").
NEWS_URL = "https://news.google.com/rss/search"
QUERY = 'elpris OR elpriset OR kärnkraft OR Ringhals OR Forsmark OR "Nord Pool" when:2d'

# Same model and endpoint as the chat (NVIDIA_MODEL in worker/wrangler.toml).
LLM_URL = "https://integrate.api.nvidia.com/v1/chat/completions"
LLM_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b"
# The LLM picks one letter per story; DIRECTION (not the LLM) says which way each letter moves the price.
CATEGORIES = {
    "A": "more electricity available in Sweden within the next 2 days (a reactor or plant starts, more wind or water)",
    "B": "less electricity available in Sweden within the next 2 days (an outage, a shutdown, a restart delayed, little wind)",
    "C": "more electricity demand within the next 2 days (cold weather, industry starting up)",
    "D": "less electricity demand within the next 2 days (mild weather, industry pausing)",
    "E": "anything else: long-term plans, politics, opinions, reports about prices that already happened, advice",
}
DIRECTION = {"A": -1, "B": 1, "C": 1, "D": -1, "E": 0}  # more supply or less demand -> lower price, and the reverse
PROMPT = ("Classify each Swedish news story with one letter:\n" + "\n".join(f"{k} = {v}" for k, v in CATEGORIES.items()) +
          '\nAnswer only with a JSON object from each story number to its letter, e.g. {"1": "A", "2": "E"}.\n\n')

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


def words(title):
    """The words of a title without its " - Source" ending, lowercased and cut to 6 letters, so Swedish word forms
    match ("återstarten"/"återstart", "reaktorer"/"reaktor", "Ringhalsreaktor"/"Ringhals")."""
    title = title.rsplit(" - ", 1)[0]
    return {w[:6] for w in re.findall(r"\w+", title.lower()) if len(w) > 2}


def group_stories(headlines):
    """Step 2: one story per group of headlines that share at least half of their words (the same news from several
    outlets). Each headline gets "story" (1-based); returns the stories with their first title and headline count."""
    stories = []
    for h in headlines:
        w = words(h["title"])
        match = next((s for s in stories if w and len(w & s["words"]) / len(w | s["words"]) >= 0.5), None)
        if match is None:
            match = {"n": len(stories) + 1, "title": h["title"].rsplit(" - ", 1)[0], "words": w, "headlines": 0}
            stories.append(match)
        match["headlines"] += 1
        h["story"] = match["n"]
    return [{k: v for k, v in s.items() if k != "words"} for s in stories]


def ask_llm(titles):
    """Step 3: one LLM call for all story titles. Returns the prompt and the raw reply."""
    prompt = PROMPT + "\n".join(f"{i}. {title}" for i, title in enumerate(titles, start=1))
    r = requests.post(LLM_URL, timeout=120, headers={"Authorization": f"Bearer {os.environ['NVIDIA_API_KEY']}"}, json={
        "model": LLM_MODEL,
        "chat_template_kwargs": {"enable_thinking": False},  # no reasoning: a short, direct answer
        "messages": [{"role": "user", "content": prompt}],
    })
    if r.status_code in (401, 403):
        raise requests.HTTPError(f"NVIDIA refused NVIDIA_API_KEY ({r.status_code}): {r.text[:500]}", response=r)
    r.raise_for_status()
    reply = r.json()["choices"][0]["message"]["content"]
    return prompt, reply


def parse_categories(reply, count):
    """The first {...} in the reply, read as JSON: one letter of CATEGORIES per story number.

    A story the LLM skipped or gave an unknown letter gets None (shown as "–") and is left out of the score.
    Fails only if no story got a letter.
    """
    match = re.search(r"\{.*\}", reply, re.S)  # tolerates text around the object
    if not match:
        raise ValueError("no {...} object in the LLM's reply")
    values = {k: str(v).strip().upper()[:1] for k, v in json.loads(match.group()).items()}
    letters = [values.get(str(i)) if values.get(str(i)) in CATEGORIES else None for i in range(1, count + 1)]
    if all(c is None for c in letters):
        raise ValueError("the LLM's reply has no category for any story")
    return letters


def story_score(stories):
    """Step 4: the share of relevant stories (A to D) pointing up minus the share pointing down, from -1 to +1."""
    relevant = [s["direction"] for s in stories if s.get("direction")]
    return round(sum(relevant) / len(relevant), 4) if relevant else 0.0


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
        # 1-4. Fetch the headlines, group them into stories, classify the stories and score them; no headlines means
        # a score of 0 (no shift).
        run["headlines"] = headlines = fetch_headlines()
        run["stories"] = stories = group_stories(headlines)
        run["categories"] = CATEGORIES
        if stories:
            run["prompt"], run["reply"] = ask_llm([s["title"] for s in stories])  # stored before parsing, for debugging
            for story, letter in zip(stories, parse_categories(run["reply"], len(stories))):
                story["category"], story["direction"] = letter, DIRECTION.get(letter)
                print(f" {letter or '–'} {story['direction'] if letter else '':>2}  x{story['headlines']}  {story['title']}")
            run["score"] = story_score(stories)
        run["shift"] = round(run["score"] * MAX_SHIFT, 4)

        # 3. Shift BASE_MODEL's forecast. It is only stored with the run, not released, until it is calibrated.
        run["base_model"], forecast = base_forecast()
        shifted = shift_forecast(forecast, run["score"])
        run["hours"] = len(forecast)
        run["forecast"] = [{"time_utc": t.strftime("%Y-%m-%dT%H:%M:%SZ"), "base": round(float(forecast[t]), 5),
                            "shifted": round(float(shifted[t]), 5)} for t in forecast.index]
        print(f"{len(headlines)} headlines, {len(stories)} stories, score {run['score']:+.2f}: {run['base_model']} forecast shifted by {run['shift']:+.1%}")
    except Exception as e:
        run["error"] = f"{type(e).__name__}: {e}"
        raise
    finally:
        # 4. Store the run, successful or not.
        post_run(run)


if __name__ == "__main__":
    main()
