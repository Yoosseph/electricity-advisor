"""Scope gate: decides in code, before any retrieval, whether a question is about a covered bidding zone
(pipeline/bidding_zones.json: SE1, SE2, SE3 and SE4) and which one. It fails closed: a place that isn't confirmed to be in a
covered zone is never answered with prices. A place split between two covered zones gets a question back; a place split
between a covered zone and another one is answered for the covered zone, with a note to check the bidding zone on the
electricity bill. Same rules as checkScope in worker/src/index.js.

    python evidence/scope.py "What will the price be in Malmö tomorrow?"
"""
import json
import re
import sys
from pathlib import Path

ZONES = json.loads((Path(__file__).parent / "config" / "zones.json").read_text(encoding="utf-8"))
COVERED = list(json.loads((Path(__file__).parents[1] / "pipeline" / "bidding_zones.json").read_text(encoding="utf-8"))["zones"])
COVERED_TEXT = " and ".join([", ".join(COVERED[:-1]), COVERED[-1]]) if len(COVERED) > 1 else COVERED[0]
ZONE_WORD = "bidding zones" if len(COVERED) > 1 else "bidding zone"
ZONE_NAMES = re.compile(r"(?<!\w)(?:se\s?|elområde\s|elomrade\s|zone\s)([1-4])(?!\w)", re.I)  # "SE4", "elområde 4"
# Capitalized words that are not places (model names, days, months, holidays), so they don't trigger a clarifying question.
NOT_PLACES = {"Chronos", "Naive", "Nord", "Pool", "Open", "Meteo", "Monday", "Tuesday", "Wednesday", "Thursday",
              "Friday", "Saturday", "Sunday", "January", "February", "March", "April", "May", "June", "July",
              "August", "September", "October", "November", "December",
              "Christmas", "Xmas", "Santa", "Advent", "Lucia", "Eve", "New", "Year", "Easter", "Midsummer"}

ABSTAIN = f"I can only answer questions about electricity prices in the {COVERED_TEXT} {ZONE_WORD} of Sweden, so I can't answer this one."
CLARIFY = (f"Which municipality or city do you live in? I can only answer for the {COVERED_TEXT} {ZONE_WORD} and need to check "
           "which one you are in.")


PLACES = {**ZONES["municipalities"], **ZONES["extra_places"], **{c: "country" for c in ZONES["countries"]}}


def starts_sentence(text, index):
    before = text[:index].rstrip()
    return not before or before[-1] in ".!?"


def find_known(question):
    """Municipalities and countries named in the question, matched in any letter case. Towns and districts
    (extra_places) can also be ordinary words ("Vad", "Bro", "Lit"), so they only count when capitalized, and a short
    one at the start of a sentence only when it is the whole message."""
    text = question.lower()
    found = {}
    for name, zone in PLACES.items():
        if name.lower() not in text:
            continue
        if name not in ZONES["extra_places"]:
            if re.search(rf"(?<!\w){re.escape(name.lower())}(?!\w)", text):
                found[name] = zone
        elif any(len(name) >= 5 or not starts_sentence(question, m.start()) or question.strip().rstrip(".!?") == name
                 for m in re.finditer(rf"(?<!\w){re.escape(name)}(?!\w)", question)):
            found[name] = zone
    return found


def one_edit(a, b):
    """a and b differ by at most one letter (added, removed or changed)."""
    i = 0
    while i < len(a) and i < len(b) and a[i] == b[i]:
        i += 1
    return a[i + 1:] == b[i + 1:] or a[i:] == b[i + 1:] or a[i + 1:] == b[i:]


def near_place(word):
    """A misspelled place ("Yönköping") counts as the place one letter away from it ("Jönköping")."""
    if len(word) >= 5:
        return next((name for name in PLACES if one_edit(word.lower(), name.lower())), None)


def find_unknown(question, known):
    """Capitalized words that could be a place but aren't in the config. The first word of a sentence is skipped,
    since it is capitalized anyway."""
    for name in known:  # remove known names first, so "Upplands Väsby" doesn't leave "Väsby" behind
        question = re.sub(rf"(?<!\w){re.escape(name)}(?!\w)", " ", question, flags=re.I)
    words = []
    for m in re.finditer(r"(?<!\w)[A-ZÅÄÖ][a-zåäöé]+(?!\w)", question):  # whole words only, not "Boost" in XGBoost
        if not starts_sentence(question, m.start()) and m.group() not in NOT_PLACES:
            words.append(m.group())
    return words


def check_scope(question):
    """{"status": "ok" | "abstain" | "clarify", "reply": text for the user or None, "places": what was found,
    "zones": the covered zones the question is about (empty: none named, so SE3 or the zone of an earlier question)},
    and "note": text to add after the answer, for a place split between a covered zone and another one."""
    known = find_known(question)
    unknown = find_unknown(question, known)
    for word in unknown:
        if name := near_place(word):
            known[name] = PLACES[name]
    unknown = [w for w in unknown if not near_place(w)]
    places = {**known, **{w: "unknown" for w in unknown}}
    named = ["SE" + m.group(1) for m in ZONE_NAMES.finditer(question)]
    single = [z for z in known.values() if "/" not in z]
    split = [n for n, z in known.items() if "/" in z]
    if any(z not in COVERED for z in single + named):
        return {"status": "abstain", "reply": ABSTAIN, "places": places, "zones": []}
    note = None
    if split and not named:
        name = split[0]
        a, b = known[name].split("/")
        covered = [z for z in (a, b) if z in COVERED]
        if len(covered) == 2:
            reply = f"{name} is split between the bidding zones {a} and {b}. Your electricity bill shows which one you are in. Tell me which, and I'll answer for it."
            return {"status": "clarify", "reply": reply, "places": places, "zones": []}
        if not covered:
            reply = f"{name} is split between the bidding zones {a} and {b}, neither of them covered. I can only answer for {COVERED_TEXT}."
            return {"status": "abstain", "reply": reply, "places": places, "zones": []}
        zone, other = covered[0], (b if a == covered[0] else a)
        single.append(zone)
        note = (f"> **{name} is split between the bidding zones {zone} and {other}.** These are {zone} prices: if you are not in "
                f"{zone}, check the bidding zone on your electricity bill, since {other} prices can differ.")
    if unknown:
        return {"status": "clarify", "reply": CLARIFY, "places": places, "zones": []}
    result = {"status": "ok", "reply": None, "places": places, "zones": sorted(set(single + named))}
    return {**result, "note": note} if note else result


if __name__ == "__main__":
    print(json.dumps(check_scope(" ".join(sys.argv[1:])), indent=2, ensure_ascii=False))
