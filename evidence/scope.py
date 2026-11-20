"""Scope gate: decides in code, before any retrieval, whether a question is about SE3. It fails closed:
a place that isn't confirmed to be in SE3 is never answered with SE3 prices. A place split between SE3 and another zone
is answered for SE3, with a note to check the bidding zone on the electricity bill.

    python evidence/scope.py "What will the price be in Malmö tomorrow?"
"""
import json
import re
import sys
from pathlib import Path

ZONES = json.loads((Path(__file__).parent / "config" / "zones.json").read_text(encoding="utf-8"))
# Capitalized words that are not places (model names, days, months), so they don't trigger a clarifying question.
NOT_PLACES = {"Chronos", "Naive", "Nord", "Pool", "Open", "Meteo", "Monday", "Tuesday", "Wednesday", "Thursday",
              "Friday", "Saturday", "Sunday", "January", "February", "March", "April", "May", "June", "July",
              "August", "September", "October", "November", "December"}

ABSTAIN = "I can only answer questions about electricity prices in the SE3 bidding zone of Sweden, so I can't answer this one."
CLARIFY = "Which municipality or city do you live in? I can only answer for the SE3 bidding zone and need to check that you are in it."


def find_known(question):
    """Municipalities, extra places and countries named in the question, matched in any letter case."""
    names = {**ZONES["municipalities"], **ZONES["extra_places"], **{c: "country" for c in ZONES["countries"]}}
    text = question.lower()
    return {name: zone for name, zone in names.items() if re.search(rf"(?<!\w){re.escape(name.lower())}(?!\w)", text)}


def find_unknown(question, known):
    """Capitalized words that could be a place but aren't in the config. The first word of a sentence is skipped,
    since it is capitalized anyway."""
    for name in known:  # remove known names first, so "Upplands Väsby" doesn't leave "Väsby" behind
        question = re.sub(rf"(?<!\w){re.escape(name)}(?!\w)", " ", question, flags=re.I)
    words = []
    for m in re.finditer(r"(?<!\w)[A-ZÅÄÖ][a-zåäöé]+(?!\w)", question):  # whole words only, not "Boost" in XGBoost
        before = question[:m.start()].rstrip()
        if before and before[-1] not in ".!?" and m.group() not in NOT_PLACES:
            words.append(m.group())
    return words


def check_scope(question):
    """{"status": "ok" | "abstain" | "clarify", "reply": text for the user or None, "places": what was found}, and
    "note": text to add after the answer, for a place split between SE3 and another zone."""
    known = find_known(question)
    unknown = find_unknown(question, known)
    places = {**known, **{w: "unknown" for w in unknown}}
    outside = [n for n, z in known.items() if "/" not in z and z != ZONES["zone"]]
    split = [n for n, z in known.items() if "/" in z]
    if outside:
        return {"status": "abstain", "reply": ABSTAIN, "places": places}
    zone = ZONES["zone"]
    if split and zone not in known[split[0]].split("/"):
        a, b = known[split[0]].split("/")
        reply = f"{split[0]} is split between the bidding zones {a} and {b}, neither of them {zone}. I can only answer for {zone}."
        return {"status": "abstain", "reply": reply, "places": places}
    if unknown:
        return {"status": "clarify", "reply": CLARIFY, "places": places}
    if not split:
        return {"status": "ok", "reply": None, "places": places}  # an SE3 place, or no place at all (SE3 is assumed)
    other = next(z for z in known[split[0]].split("/") if z != zone)
    note = (f"> **{split[0]} is split between the bidding zones {zone} and {other}.** These are {zone} prices: if you are not in "
            f"{zone}, check the bidding zone on your electricity bill, since {other} prices can differ.")
    return {"status": "ok", "reply": None, "places": places, "note": note}


if __name__ == "__main__":
    print(json.dumps(check_scope(" ".join(sys.argv[1:])), indent=2, ensure_ascii=False))
