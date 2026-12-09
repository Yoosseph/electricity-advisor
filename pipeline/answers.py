"""Answer the common questions (pipeline/common_questions.json) from the site's data and store the answers.

    python -m pipeline.answers            # compute and upload to POST /api/answers
    python -m pipeline.answers --print    # compute and print, upload nothing

The get_common_answer MCP tool (worker/src/mcp.js) serves the stored answers, so the chat answers these questions
with one database read. The ingest workflow runs this as its last step (hourly), and answers.yml after every successful
forecast and news run.

Every answer is computed before anything is sent, and the site stores them all in one transaction: if any step
fails, nothing is uploaded and the previous answers stay. Missing data (tomorrow's prices not published yet, no
forecast released, no news run) is not a failure: the answer then says so.

Each answer is relative to the hour the script runs in ("now", "tonight", "tomorrow" in Swedish time). Prices come
from the same endpoints as the MCP tools: confirmed prices from /api/hourly, and after the last confirmed hour the
forecast /api/forecasts serves first (the released model with the lowest validation MAE). Its second day (days_ahead 2)
is less accurate, and every answer that uses it says so (source_note).

Needs SITE_URL, and INGEST_TOKEN when uploading.
"""
import argparse
import json
import os
from pathlib import Path

import pandas as pd
import requests

from . import sources
from .upload import _site, raise_for_site

TZ = sources.TZ
QUESTIONS = json.loads((Path(__file__).parent / "common_questions.json").read_text(encoding="utf-8"))["questions"]

CHARGE_HOURS = 4    # length of a car charge (questions charge_tonight and charge_tonight_or_tomorrow)
APPLIANCE_HOURS = 2 # length of a dishwasher or washing machine programme (question run_appliance)
NIGHT = (18, 7)     # "tonight" is from 18:00 (or now, if later) until 07:00 the next morning, Swedish time; between
                    # 00:00 and 07:00 it is the rest of the night under way (now until 07:00 today)
SAME = 0.01         # SEK/kWh: a smaller difference between tonight and tomorrow counts as "about the same"
UNIT = "SEK/kWh, SE3 spot price excl. VAT and fees, times in Swedish time"


# ---------- data from the site ----------

def site_json(path, **params):
    """GET a site endpoint with the retries of sources.get."""
    url = os.environ["SITE_URL"].rstrip("/") + path
    r = sources.get(url, **params)
    raise_for_site(r)
    return r.json()


def load(now):
    """Every price we know from 8 days ago on, one row per UTC hour: price, kind ("confirmed" or "forecast"), and for
    forecast hours days_ahead (1: the day after the last confirmed price, 2: the day after that) and the likely range
    low-high.
    Also returns the forecast's model info (None if no forecast is released)."""
    rows = site_json("/api/hourly", **{"from": str((now - pd.Timedelta(days=9)).tz_convert("UTC").date())})
    confirmed = pd.Series({pd.Timestamp(r["time_utc"]): r["SEK_per_kWh"] for r in rows if r["SEK_per_kWh"] is not None},
                          dtype=float).sort_index()
    df = pd.DataFrame({"price": confirmed, "kind": "confirmed"})

    fc = site_json("/api/forecasts")
    model = None
    if fc.get("forecasts"):
        served = fc["forecasts"][0]  # the forecast /mcp serves by default
        times = pd.to_datetime(pd.Series([p["time"] for p in served["forecast"]]))
        # Swedish time without offset; on the October DST night 02:00 occurs twice, "infer" uses the order.
        utc = times.dt.tz_localize(TZ, ambiguous="infer").dt.tz_convert("UTC")
        forecast = pd.DataFrame({"price": [p["price"] for p in served["forecast"]], "kind": "forecast",
                                 "days_ahead": [p.get("days_ahead", 1) for p in served["forecast"]],
                                 "low": [p.get("low") for p in served["forecast"]], "high": [p.get("high") for p in served["forecast"]]},
                                index=pd.DatetimeIndex(utc))
        last = confirmed.index.max() if len(confirmed) else None
        forecast = forecast[forecast.index > last] if last is not None else forecast
        df = pd.concat([df, forecast]).sort_index()
        model = {"model": served["model"], "model_version": served.get("model_version"),
                 "validation_MAE": served.get("validation_MAE"), "created": served.get("created"),
                 "days": served.get("days", [])}
    df.index = pd.DatetimeIndex(df.index).tz_convert("UTC")
    if "days_ahead" not in df:
        df["days_ahead"] = float("nan")
    return df[~df.index.duplicated()], model


# ---------- helpers ----------

def local(t):
    return t.tz_convert(TZ).strftime("%Y-%m-%d %H:%M")


def hhmm(t):
    return t.tz_convert(TZ).strftime("%H:%M")


def r4(v):
    return round(float(v), 4)


def day_start(day, hour=0):
    """hour:00 (wall clock, so right on DST days too) of a Swedish date (a date or 'YYYY-MM-DD') as a UTC timestamp."""
    return (pd.Timestamp(str(day)[:10]) + pd.Timedelta(hours=hour)).tz_localize(TZ).tz_convert("UTC")


def swedish_date(t, days=0):
    """The Swedish date of t, plus `days`."""
    return (t.tz_convert(TZ).tz_localize(None).normalize() + pd.Timedelta(days=days)).date()


def between(df, start, end):
    """The hours from start (included) to end (excluded)."""
    return df[(df.index >= start) & (df.index < end)]


def point(df, t):
    return {"time": local(t), "price": r4(df.at[t, "price"]), "kind": df.at[t, "kind"]}


def hours_list(df):
    return [point(df, t) for t in df.index]


def kinds(df):
    """'confirmed', 'forecast' or 'confirmed and forecast'."""
    k = sorted(set(df["kind"]))
    return " and ".join(k)


def later_days(df):
    """The Swedish dates in df forecast more than one day ahead (less accurate)."""
    later = df[df["days_ahead"] > 1]
    return sorted({str(d) for d in later.index.tz_convert(TZ).date})


def source(df, model):
    """How the prices in df were made, for the data and for a short note in the answer."""
    out = {"kind": kinds(df)}
    if "forecast" in set(df["kind"]) and model:
        out["forecast_model"] = model
    if later_days(df):
        out["less_accurate_days"] = later_days(df)
    return out


def accuracy_note(df, model):
    """That the hours of df forecast two days ahead are less accurate, with the validation MAE of both days if known."""
    later = later_days(df)
    if not later:
        return ""
    mae = {d.get("days_ahead"): d.get("validation_MAE") for d in (model or {}).get("days", [])}
    text = (f" {later[0]} is forecast two days ahead, so it is less accurate than the day before" if len(later) == 1 else
            f" {' and '.join(later)} are forecast more than a day ahead, so they are less accurate than the day before")
    if mae.get(1) is not None and mae.get(2) is not None:
        text += f" (average error on validation {mae[2]} SEK/kWh, against {mae[1]})"
    return text + "."


def source_note(df, model):
    k = set(df["kind"])
    if k == {"confirmed"}:
        return "These are confirmed spot prices."
    who = f" by {model['model']}" if model else ""
    if k == {"forecast"}:
        return f"These are forecast prices{who}, model estimates and not market prices." + accuracy_note(df, model)
    return f"Hours after the last confirmed price are forecast{who}, model estimates and not market prices." + accuracy_note(df, model)


def md_note(df, model):
    """The source note as its own italic line, for the answers the chat shows as Markdown."""
    return f"\n\n*{source_note(df, model)}*"


def cheapest_window(df, hours):
    """The cheapest block of `hours` consecutive hours in df, or None."""
    best = None
    for i in range(len(df) - hours + 1):
        block = df.iloc[i:i + hours]
        if block.index[-1] - block.index[0] != pd.Timedelta(hours=hours - 1):
            continue  # only consecutive hours
        m = block["price"].mean()
        if best is None or m < best[1]:
            best = (block, m)
    if best is None:
        return None
    block, m = best
    return {"hours": hours, "start": local(block.index[0]), "end": local(block.index[-1] + pd.Timedelta(hours=1)),
            "mean": r4(m), "kind": kinds(block)}


def priciest_window(df, hours):
    w = cheapest_window(df.assign(price=-df["price"]), hours)
    if w:
        w["mean"] = -w["mean"]
    return w


def span(w):
    """'02:00-06:00' for a window."""
    return f"{w['start'][11:]}-{w['end'][11:]}"


def stats(df):
    lo, hi = df["price"].idxmin(), df["price"].idxmax()
    return {"hours": len(df), "mean": r4(df["price"].mean()), "min": point(df, lo), "max": point(df, hi)}


def night(now):
    """Start and end of "tonight": from 18:00 today (or now, if later) to 07:00 tomorrow. Between 00:00 and 07:00
    the night is already under way, so it is from now to 07:00 today (not the next evening)."""
    if now.tz_convert(TZ).hour < NIGHT[1]:
        return now, day_start(swedish_date(now), NIGHT[1])
    start = max(now, day_start(swedish_date(now), NIGHT[0]))
    return start, day_start(swedish_date(now, 1), NIGHT[1])


# ---------- the answers, one function per question id ----------

def cheapest_tomorrow(df, model, now):
    day = swedish_date(now, 1)
    d = between(df, day_start(day), day_start(swedish_date(now, 2)))
    if d.empty:
        return (f"There are no prices for tomorrow ({day}) yet: they are published around 13:00 and no released forecast "
                "covers tomorrow.", {"date": str(day), "hours": 0})
    ranked = d.sort_values("price", kind="stable")
    windows = [w for w in (cheapest_window(d, h) for h in (2, 3, 4)) if w]
    data = {"date": str(day), **source(d, model), **stats(d), "cheapest_hours": hours_list(ranked.head(3)),
            "cheapest_windows": windows}
    t = ranked.index[0]
    text = (f"Tomorrow ({day}) electricity is cheapest at {hhmm(t)}-{hhmm(t + pd.Timedelta(hours=1))}, "
            f"{r4(ranked['price'].iloc[0])} SEK/kWh (day average {data['mean']}).")
    if len(windows) > 1:
        text += f" The cheapest 3-hour block is {span(windows[1])}, averaging {windows[1]['mean']} SEK/kWh."
    if len(d) < 23:
        text += f" Only {len(d)} hours of tomorrow are covered."
    return text + " " + source_note(d, model), data


def price_now(df, model, now):
    midnight = day_start(swedish_date(now, 1))
    rest = between(df, now, midnight)
    day = between(df, day_start(swedish_date(now)), midnight)
    # The next 12 hours too, so get_common_answer can give the price of the current hour if this answer is an hour old.
    data = {"hour": local(now), "next_hours": hours_list(between(df, now, now + pd.Timedelta(hours=12)))}
    if now not in df.index:
        return f"There is no price for the current hour ({local(now)}) yet.", data
    p = point(df, now)
    data.update(price=p["price"], kind=p["kind"], **({"today": stats(day)} if len(day) else {}))
    text = f"Right now ({hhmm(now)}-{hhmm(now + pd.Timedelta(hours=1))}) electricity costs {p['price']} SEK/kWh"
    if len(day):
        s = data["today"]
        rel = "below" if p["price"] < s["mean"] else "above" if p["price"] > s["mean"] else "equal to"
        text += (f", {rel} today's average of {s['mean']}. Today ranges from {s['min']['price']} at {s['min']['time'][11:]} "
                 f"to {s['max']['price']} at {s['max']['time'][11:]}")
    if len(rest) > 1:
        lo = rest["price"].idxmin()
        text += (". This is the cheapest hour left today" if lo == now else
                 f". The cheapest hour left today is {hhmm(lo)} at {r4(rest.at[lo, 'price'])}")
    return text + ". " + source_note(day if len(day) else df.loc[[now]], model), data


def forecast_24h(df, model, now):
    d = between(df, now, now + pd.Timedelta(hours=24))
    if d.empty:
        return "There are no prices or forecasts for the next 24 hours.", {"hours": 0}
    ranked = d.sort_values("price", kind="stable")
    data = {"from": local(d.index[0]), "to": local(d.index[-1] + pd.Timedelta(hours=1)), **source(d, model), **stats(d),
            "confirmed_hours": int((d["kind"] == "confirmed").sum()), "forecast_hours": int((d["kind"] == "forecast").sum()),
            "cheapest_hours": hours_list(ranked.head(3)), "most_expensive_hours": hours_list(ranked.tail(3).iloc[::-1]),
            "prices": hours_list(d)}
    text = (f"Over the next {len(d)} hours ({data['from']} to {data['to']}) the price averages {data['mean']} SEK/kWh, "
            f"lowest {data['min']['price']} at {data['min']['time']} and highest {data['max']['price']} at {data['max']['time']}.")
    if len(d) < 24:
        text += f" Prices and forecasts only reach {data['to']}."
    return text + " " + source_note(d, model), data


def timeline(df, model, now):
    """Every hour from now to the last forecast hour: the confirmed prices, then the forecast with its likely range."""
    d = df[df.index >= now]
    if d.empty:
        return "There are no prices or forecasts from now on.", {"hours": 0}
    confirmed, forecast = d[d["kind"] == "confirmed"], d[d["kind"] == "forecast"]
    data = {"from": local(d.index[0]), "to": local(d.index[-1] + pd.Timedelta(hours=1)), **source(d, model),
            "confirmed_hours": len(confirmed), "forecast_hours": len(forecast), "prices": hours_list(d)}
    spans = ([f"confirmed prices up to {local(confirmed.index[-1])}"] if len(confirmed) else []) + \
            ([f"the forecast up to {local(forecast.index[-1])}, the last forecast hour"] if len(forecast) else [])
    text = f"From now ({hhmm(now)}): " + ", then ".join(spans) + "."
    if "low" in d and d["low"].notna().any():
        text += " The likely range holds the real price about 8 times in 10."
    rows = ["| Time | Price (SEK/kWh) | Likely range |", "|---|---|---|"]
    for day, g in d.groupby(d.index.tz_convert(TZ).date):
        rows.append(f"| **{day}** · {kinds(g)} | | |")
        for t, r in g.iterrows():
            likely = f"{r4(r['low'])}–{r4(r['high'])}" if pd.notna(r.get("low")) and pd.notna(r.get("high")) else "–"
            rows.append(f"| {hhmm(t)} | {r4(r['price'])} | {likely} |")
    return text + "\n\n" + "\n".join(rows) + md_note(d, model), data


def charge_tonight(df, model, now):
    start, end = night(now)
    d = between(df, start, end)
    data = {"from": local(start), "to": local(end), "charge_hours": CHARGE_HOURS}
    windows = [w for w in (cheapest_window(d, h) for h in range(1, 9)) if w]
    best = next((w for w in windows if w["hours"] == CHARGE_HOURS), None)
    if not best and end - start < pd.Timedelta(hours=CHARGE_HOURS):
        return (f"Less than {CHARGE_HOURS} hours of tonight are left (until {hhmm(end)}), too short for a {CHARGE_HOURS}-hour "
                "charge; the next charging night starts at 18:00.", {**data, "hours": len(d)})
    if not best:
        return (f"There are not enough prices for tonight ({local(start)} to {local(end)}) to find a {CHARGE_HOURS}-hour "
                "charging window yet.", {**data, "hours": len(d)})
    data.update(**source(d, model), **stats(d), cheapest_windows=windows)
    text = (f"Tonight the cheapest {CHARGE_HOURS} hours to charge are {span(best)} (starting {best['start']}), averaging "
            f"{best['mean']} SEK/kWh, against {data['mean']} on average between {hhmm(start)} and {hhmm(end)}.")
    return text + " " + source_note(d, model), data


def most_expensive(df, model, now):
    end = day_start(swedish_date(now, 2))  # rest of today and tomorrow
    d = between(df, now, end)
    if d.empty:
        return "There are no prices or forecasts for the rest of today and tomorrow.", {"hours": 0}
    ranked = d.sort_values("price", ascending=False, kind="stable")
    per_day = []
    for day, g in d.groupby(d.index.tz_convert(TZ).date):
        per_day.append({"date": str(day), **source(g, model), **stats(g), "most_expensive_3h": priciest_window(g, 3)})
    data = {"from": local(d.index[0]), "to": local(d.index[-1] + pd.Timedelta(hours=1)), **source(d, model),
            "most_expensive_hours": hours_list(ranked.head(3)), "days": per_day}
    t = ranked.index[0]
    text = f"The most expensive hour ahead is {local(t)} at {r4(ranked['price'].iloc[0])} SEK/kWh."
    for p in per_day:
        w = p["most_expensive_3h"]
        if w:
            text += f" On {p['date']} the priciest 3 hours are {span(w)} (average {w['mean']})."
    return text + " " + source_note(d, model), data


def charge_tonight_or_tomorrow(df, model, now):
    start, end = night(now)
    tomorrow_end = day_start(swedish_date(end, 1))  # 07:00 to midnight
    tonight, later = between(df, start, end), between(df, end, tomorrow_end)
    a, b = cheapest_window(tonight, CHARGE_HOURS), cheapest_window(later, CHARGE_HOURS)
    data = {"charge_hours": CHARGE_HOURS, "tonight": {"from": local(start), "to": local(end), "best": a},
            "tomorrow": {"from": local(end), "to": local(tomorrow_end), "best": b}}
    if a and b:
        diff = r4(b["mean"] - a["mean"])
        data["difference"] = diff  # tomorrow minus tonight, SEK/kWh
        data["recommendation"] = "either" if abs(diff) < SAME else "tonight" if diff > 0 else "tomorrow"
        both = pd.concat([tonight, later])
        if data["recommendation"] == "either":
            text = (f"**It makes little difference**: the best {CHARGE_HOURS} hours tonight ({span(a)}) average {a['mean']} SEK/kWh "
                    f"and tomorrow ({b['start'][:10]} {span(b)}) {b['mean']}.")
        else:
            win, lose = (a, b) if diff > 0 else (b, a)
            when = "tonight" if diff > 0 else "tomorrow"
            text = (f"**Charge {when}**: the best {CHARGE_HOURS} hours are {win['start']} to {win['end'][11:]} at {win['mean']} SEK/kWh "
                    f"on average, {r4(abs(diff))} SEK/kWh less than the best {CHARGE_HOURS} hours "
                    f"{'tomorrow' if diff > 0 else 'tonight'} ({lose['start']} to {lose['end'][11:]}, {lose['mean']}).")
        return text + md_note(both, model), data
    if a:
        data["recommendation"] = "tonight"
        return (f"Tomorrow's prices after {hhmm(end)} are not known yet, so they can't be compared. Tonight the best "
                f"{CHARGE_HOURS} hours are {span(a)} at {a['mean']} SEK/kWh on average." + md_note(tonight, model), data)
    if b and end - start < pd.Timedelta(hours=CHARGE_HOURS):
        data["recommendation"] = "tomorrow"
        return (f"Less than {CHARGE_HOURS} hours of tonight are left (until {hhmm(end)}), so wait: the best {CHARGE_HOURS} hours "
                f"after that are {b['start']} to {b['end'][11:]} at {b['mean']} SEK/kWh on average." + md_note(later, model), data)
    return "There are not enough prices for tonight and tomorrow yet to compare them.", data


def forecast_outlook(df, model, now):
    d = df[df.index >= now]
    past = between(df[df["kind"] == "confirmed"], now - pd.Timedelta(days=7), now)
    if d.empty:
        return "There are no prices or forecasts for the coming hours.", {"days": []}
    days = [{"date": str(day), **source(g, model), **stats(g)} for day, g in d.groupby(d.index.tz_convert(TZ).date)]
    data = {"from": local(d.index[0]), "to": local(d.index[-1] + pd.Timedelta(hours=1)), **source(d, model), **stats(d),
            "days": days, "last_7_days_mean": r4(past["price"].mean()) if len(past) else None}
    text = f"Prices ahead (to {data['to']}) average **{data['mean']} SEK/kWh**"
    if data["last_7_days_mean"] is not None:
        diff = data["mean"] - data["last_7_days_mean"]
        pct = round(diff / abs(data["last_7_days_mean"]) * 100) if data["last_7_days_mean"] else None
        word = "higher" if diff > 0 else "lower"
        text += f", {abs(pct)} % {word} than the last 7 days ({data['last_7_days_mean']})" if pct is not None else ""
    # The weather the models use. A failed weather request fails the run (no partial answers), like any other.
    weather = site_json("/api/weather", hours=72)
    data["weather"] = [w for w in weather.get("daily", []) if w["date"] in {p["date"] for p in days}]
    if data["weather"]:
        data["weather_locations"] = weather.get("locations")
    # One table row per day, with that day's weather if there is a forecast for it.
    sky = {w["date"]: f"{w['temperature_min']} to {w['temperature_max']} °C, wind {w['wind_speed_mean']} m/s" for w in data["weather"]}
    rows = ["| Day | Average (SEK/kWh) | Lowest–highest | Prices | Weather |", "|---|---|---|---|---|"]
    rows += [f"| {p['date']} | {p['mean']} | {p['min']['price']}–{p['max']['price']} | {p['kind']} | {sky.get(p['date'], '–')} |"
             for p in days]
    return text + ".\n\n" + "\n".join(rows) + md_note(d, model), data


def news(df, model, now):
    run = site_json("/api/sentiment")
    stories = run.get("stories") or []
    data = {"fetched": run.get("created"), "stories": []}
    if not stories:
        note = run.get("note") or run.get("error") or "The latest news run found no stories."
        return f"There are no recent energy news stories to report. {note}", data
    categories = run.get("categories") or {}
    links = {}
    for h in run.get("headlines", []):
        links.setdefault(h.get("story"), h.get("link"))
    for s in stories:
        data["stories"].append({"title": s["title"], "outlets": s.get("headlines", 1), "link": links.get(s.get("n")),
                                "category": categories.get(s.get("category")) if s.get("category") else None})
    # Only the stories an LLM put in a category A-D (more or less power or demand in the next 2 days) may move prices.
    relevant = [s for s in stories if s.get("category") in ("A", "B", "C", "D")]
    data["relevant"] = len(relevant)
    text = f"From the energy news of the last two days (fetched {data['fetched']}, {len(stories)} stories):\n\n"
    if relevant:
        text += "\n".join(f"- **{s['title']}**: {categories.get(s['category'], s['category'])}" for s in relevant[:5])
    else:
        top = sorted(stories, key=lambda s: -s.get("headlines", 1))[:3]
        text += ("None is about more or less power or demand in the next two days. Most covered:\n\n"
                 + "\n".join(f"- {s['title']}" for s in top))
    text += "\n\n*The categories are picked by an LLM; this is not a price forecast.*"
    return text, data


def day_text(d, label):
    """'Today (2026-11-21) electricity averages ...' for the hours in d."""
    s = stats(d)
    return (f"{label} electricity averages **{s['mean']} SEK/kWh**, lowest {s['min']['price']} at {s['min']['time'][11:]} "
            f"and highest {s['max']['price']} at {s['max']['time'][11:]}."), s


def cheapest_in(d, model, label):
    """The cheapest hour and 3-hour block in d, as text and data."""
    ranked = d.sort_values("price", kind="stable")
    w = cheapest_window(d, 3)
    data = {"from": local(d.index[0]), "to": local(d.index[-1] + pd.Timedelta(hours=1)), **source(d, model), **stats(d),
            "cheapest_hours": hours_list(ranked.head(3)), "cheapest_3h": w}
    t = ranked.index[0]
    text = (f"{label} electricity is cheapest at **{hhmm(t)}-{hhmm(t + pd.Timedelta(hours=1))}**, "
            f"**{r4(ranked['price'].iloc[0])} SEK/kWh** (average {data['mean']}).")
    if w:
        text += f" The cheapest 3-hour block is {span(w)}, averaging {w['mean']} SEK/kWh."
    return text + md_note(d, model), data


def cheapest_today(df, model, now):
    d = between(df, now, day_start(swedish_date(now, 1)))
    if d.empty:
        return "There are no prices for the rest of today.", {"hours": 0}
    return cheapest_in(d, model, f"For the rest of today ({hhmm(d.index[0])} to midnight)")


def cheapest_tonight(df, model, now):
    start, end = night(now)
    d = between(df, start, end)
    if d.empty:
        return f"There are no prices for tonight ({local(start)} to {local(end)}) yet.", {"hours": 0}
    return cheapest_in(d, model, f"Tonight ({hhmm(start)} to {hhmm(end)})")


def most_expensive_tonight(df, model, now):
    """The opposite of cheapest_tonight: the priciest hour and 3-hour block tonight."""
    start, end = night(now)
    d = between(df, start, end)
    if d.empty:
        return f"There are no prices for tonight ({local(start)} to {local(end)}) yet.", {"hours": 0}
    ranked = d.sort_values("price", ascending=False, kind="stable")
    w = priciest_window(d, 3)
    data = {"from": local(d.index[0]), "to": local(d.index[-1] + pd.Timedelta(hours=1)), **source(d, model), **stats(d),
            "most_expensive_hours": hours_list(ranked.head(3)), "most_expensive_3h": w}
    t = ranked.index[0]
    text = (f"Tonight ({hhmm(start)} to {hhmm(end)}) electricity is most expensive at **{hhmm(t)}-{hhmm(t + pd.Timedelta(hours=1))}**, "
            f"**{r4(ranked['price'].iloc[0])} SEK/kWh** (average {data['mean']}).")
    if w:
        text += f" The priciest 3-hour block is {span(w)}, averaging {w['mean']} SEK/kWh."
    return text + md_note(d, model), data


def price_today(df, model, now):
    day = swedish_date(now)
    d = between(df, day_start(day), day_start(swedish_date(now, 1)))
    if d.empty:
        return f"There are no prices for today ({day}).", {"date": str(day), "hours": 0}
    text, s = day_text(d, f"Today ({day})")
    return text + md_note(d, model), {"date": str(day), **source(d, model), **s}


def price_tomorrow(df, model, now):
    day = swedish_date(now, 1)
    d = between(df, day_start(day), day_start(swedish_date(now, 2)))
    if d.empty:
        return (f"There are no prices for tomorrow ({day}) yet: they are published around 13:00 and no released forecast "
                "covers tomorrow.", {"date": str(day), "hours": 0})
    text, s = day_text(d, f"Tomorrow ({day})")
    if len(d) < 23:
        text += f" Only {len(d)} hours of tomorrow are covered."
    return text + md_note(d, model), {"date": str(day), **source(d, model), **s}


def tomorrow_vs_today(df, model, now):
    today, tomorrow = swedish_date(now), swedish_date(now, 1)
    a = between(df, day_start(today), day_start(tomorrow))
    b = between(df, day_start(tomorrow), day_start(swedish_date(now, 2)))
    if a.empty or b.empty:
        return f"Tomorrow's ({tomorrow}) prices are not known yet, so they can't be compared with today's.", {"hours": len(b)}
    ma, mb = r4(a["price"].mean()), r4(b["price"].mean())
    diff = r4(mb - ma)  # tomorrow minus today, SEK/kWh
    data = {"today": {"date": str(today), **source(a, model), **stats(a)},
            "tomorrow": {"date": str(tomorrow), **source(b, model), **stats(b)}, "difference": diff}
    if abs(diff) < SAME:
        text = f"**About the same**: tomorrow ({tomorrow}) averages {mb} SEK/kWh and today {ma}."
    else:
        word, more = ("cheaper", "less") if diff < 0 else ("more expensive", "more")
        pct = f" ({round(abs(diff) / abs(ma) * 100)} %)" if ma else ""
        text = (f"**Tomorrow is {word}**: tomorrow ({tomorrow}) averages {mb} SEK/kWh, {r4(abs(diff))} SEK/kWh{pct} "
                f"{more} than today's average of {ma}.")
    return text + md_note(pd.concat([a, b]), model), data


def use_now(df, model, now, flip=False):
    """Is now a good time to use electricity? flip: the same facts for "is electricity expensive right now?"."""
    rest = between(df, now, day_start(swedish_date(now, 1)))
    if now not in df.index:
        return f"There is no price for the current hour ({local(now)}) yet.", {"hour": local(now)}
    p, s = r4(df.at[now, "price"]), stats(rest)
    lo, hi = rest["price"].idxmin(), rest["price"].idxmax()
    rank = int((rest["price"] < p).sum()) + 1
    data = {"hour": local(now), "price": p, "rest_of_today": s, "rank": rank}
    cheapest = f"the cheapest hour left today is {hhmm(lo)} at {r4(rest.at[lo, 'price'])}"
    if flip:
        if hi == now and len(rest) > 1:
            text = "**Yes**: this is the most expensive hour left today; " + cheapest
        elif p > s["mean"]:
            text = "**Fairly expensive**: above the average of the hours left today; " + cheapest
        elif lo == now:
            text = "**No**: this is the cheapest hour left today"
        else:
            text = "**No**: at or below the average of the hours left today; " + cheapest
    elif lo == now:
        text = "**Yes**: this is the cheapest hour left today"
    elif p <= s["mean"]:
        text = "**Fairly good**: " + cheapest
    else:
        text = "**Better to wait if you can**: " + cheapest
    text += f". Right now ({hhmm(now)}-{hhmm(now + pd.Timedelta(hours=1))}) electricity costs {p} SEK/kWh"
    if len(rest) > 1:
        text += f", number {rank} of the {len(rest)} hours left today from the cheapest, against an average of {s['mean']}"
    text += "."
    return text + md_note(rest, model), data


def use_now_flip(df, model, now):
    return use_now(df, model, now, flip=True)


def run_appliance(df, model, now):
    d = between(df, now, now + pd.Timedelta(hours=24))
    w = cheapest_window(d, APPLIANCE_HOURS)
    if not w:
        return "There are not enough prices for the next 24 hours to find the cheapest time.", {"hours": len(d)}
    start_now = r4(d["price"].iloc[:APPLIANCE_HOURS].mean())
    data = {"appliance_hours": APPLIANCE_HOURS, "cheapest_window": w, "start_now_mean": start_now, **source(d, model)}
    text = (f"The cheapest {APPLIANCE_HOURS} hours in the next 24 hours, e.g. for a dishwasher or washing machine, are "
            f"**{w['start']} to {w['end'][11:]}**, averaging **{w['mean']} SEK/kWh**, against {start_now} if you start now.")
    return text + md_note(d, model), data


def tomorrow_published(df, model, now):
    day = swedish_date(now, 1)
    d = between(df, day_start(day), day_start(swedish_date(now, 2)))
    confirmed = d[d["kind"] == "confirmed"]
    data = {"date": str(day), "confirmed_hours": len(confirmed), "forecast_hours": len(d) - len(confirmed)}
    if len(confirmed):
        return (f"**Yes**: tomorrow's ({day}) confirmed spot prices are published, {len(confirmed)} hours averaging "
                f"{r4(confirmed['price'].mean())} SEK/kWh."), data
    text = f"**Not yet**: tomorrow's ({day}) spot prices are usually published around 13:00 Swedish time."
    if len(d):
        text += " Until then a model forecast covers tomorrow."
    return text, data


def weather_tomorrow(df, model, now):
    day = str(swedish_date(now, 1))
    w = next((x for x in site_json("/api/weather", date=day).get("daily", []) if x["date"] == day), None)
    if not w:
        return f"There is no weather forecast for tomorrow ({day}) yet.", {"date": day}
    text = (f"Tomorrow ({day}) SMHI forecasts {w['temperature_min']} to {w['temperature_max']} °C, wind {w['wind_speed_mean']} m/s "
            f"on average (up to {w['wind_speed_max']} m/s) and {w['cloud_cover_mean']} % cloud cover.\n\n"
            "*For the stations the price models use: temperature Visingsö, wind Växjö, clouds Falsterbo.*")
    return text, {"date": day, **w}


def help_text(df, model, now):
    return ("I answer questions about electricity prices in the SE3 bidding zone of Sweden: the price right now, today and "
            "tomorrow, the cheapest and most expensive hours, the best time to charge the car or run the dishwasher, the price "
            "forecast, past prices, the weather forecast the price models use and energy news. Prices are SE3 spot prices "
            "in SEK/kWh, excl. VAT and fees."), {}


def price_includes(df, model, now):
    return ("The prices are SE3 spot prices from the Nord Pool day-ahead market (via elprisetjustnu.se), in SEK/kWh "
            "excl. VAT. Your bill also has VAT (25 %), energy tax, grid fees and your supplier's markup, which depend on "
            "your contract and grid company."), {}


ANSWERS = {"cheapest_tomorrow": cheapest_tomorrow, "price_now": price_now, "forecast_24h": forecast_24h,
           "charge_tonight": charge_tonight, "most_expensive": most_expensive,
           "charge_tonight_or_tomorrow": charge_tonight_or_tomorrow, "forecast_outlook": forecast_outlook, "news": news,
           "cheapest_today": cheapest_today, "cheapest_tonight": cheapest_tonight, "price_today": price_today,
           "price_tomorrow": price_tomorrow, "tomorrow_vs_today": tomorrow_vs_today, "use_now": use_now,
           "run_appliance": run_appliance, "tomorrow_published": tomorrow_published, "weather_tomorrow": weather_tomorrow,
           "help": help_text, "price_includes": price_includes, "timeline": timeline,
           # the opposites the chat's cross-encoder links to (worker/src/prefilter.js LINKS); "is tomorrow more expensive?"
           # gets the same answer as "will tomorrow be cheaper?", which says which way it goes
           "most_expensive_tonight": most_expensive_tonight, "use_now_flip": use_now_flip,
           "tomorrow_vs_today_flip": tomorrow_vs_today}


def answer_all(now=None):
    """Every question without skip, answered. Raises on any failure, so nothing partial is uploaded."""
    now = (now or pd.Timestamp.now(tz="UTC")).tz_convert("UTC").floor("h")
    df, model = load(now)
    out = []
    for q in QUESTIONS:
        if q.get("skip"):
            continue
        text, data = ANSWERS[q["id"]](df, model, now)
        out.append({"id": q["id"], "question": q["question"], "answer": text, "data": {"unit": UNIT, **data}})
    # hour: the hour "now" refers to in the answers; computed_at: when they were made.
    return {"hour": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "computed_at": pd.Timestamp.now(tz="UTC").strftime("%Y-%m-%dT%H:%M:%SZ"), "answers": out}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--print", action="store_true", help="print the answers instead of uploading them")
    a = ap.parse_args()
    result = answer_all()
    for r in result["answers"]:
        print(f"{r['id']}: {r['answer']}")
    if a.print:
        print(json.dumps(result, ensure_ascii=False, indent=1))
        return
    url, headers = _site("/api/answers")
    r = requests.post(url, json=result, headers=headers, timeout=60)
    raise_for_site(r)
    print(f"stored {len(result['answers'])} answers")


if __name__ == "__main__":
    main()
