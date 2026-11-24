<<<<<<< HEAD
"""Scope gate: decides in code, before any retrieval, whether a question is about a covered bidding zone
(pipeline/bidding_zones.json: SE1, SE2, SE3 and SE4) and which one. It fails closed: a place that isn't confirmed to be in a
covered zone is never answered with prices. Same rules as checkScope in worker/src/index.js.
=======
"""Scope gate: decides in code, before any retrieval, whether a question is about SE3. It fails closed:
a place that isn't confirmed to be in SE3 is never answered with SE3 prices. A place split between SE3 and another zone
is answered for SE3, with a note to check the bidding zone on the electricity bill.
>>>>>>> 57ec616ad0935ca6ba0b7d82043b110c988bb208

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
# Capitalized words that are not places (model names, days, months), so they don't trigger a clarifying question.
NOT_PLACES = {"Chronos", "Naive", "Nord", "Pool", "Open", "Meteo", "Monday", "Tuesday", "Wednesday", "Thursday",
              "Friday", "Saturday", "Sunday", "January", "February", "March", "April", "May", "June", "July",
              "August", "September", "October", "November", "December"}

ABSTAIN = f"I can only answer questions about electricity prices in the {COVERED_TEXT} {ZONE_WORD} of Sweden, so I can't answer this one."
CLARIFY = (f"Which municipality or city do you live in? I can only answer for the {COVERED_TEXT} {ZONE_WORD} and need to check "
           "which one you are in.")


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
<<<<<<< HEAD
    """{"status": "ok" | "abstain" | "clarify", "reply": text for the user or None, "places": what was found,
    "zones": the covered zones the question is about (empty: none named, so SE3 or the zone of an earlier question)}."""
=======
    """{"status": "ok" | "abstain" | "clarify", "reply": text for the user or None, "places": what was found}, and
    "note": text to add after the answer, for a place split between SE3 and another zone."""
>>>>>>> 57ec616ad0935ca6ba0b7d82043b110c988bb208
    known = find_known(question)
    unknown = find_unknown(question, known)
    places = {**known, **{w: "unknown" for w in unknown}}
    named = ["SE" + m.group(1) for m in ZONE_NAMES.finditer(question)]
    single = [z for z in known.values() if "/" not in z]
    split = [n for n, z in known.items() if "/" in z]
<<<<<<< HEAD
    if any(z not in COVERED for z in single + named):
        return {"status": "abstain", "reply": ABSTAIN, "places": places, "zones": []}
    if split and not named:
        name = split[0]
        a, b = known[name].split("/")
        which = "Tell me which, and I'll answer for it." if a in COVERED and b in COVERED else f"I can only answer for {COVERED_TEXT}."
        reply = f"{name} is split between the bidding zones {a} and {b}. Your electricity bill shows which one you are in. {which}"
        return {"status": "clarify", "reply": reply, "places": places, "zones": []}
    if unknown:
        return {"status": "clarify", "reply": CLARIFY, "places": places, "zones": []}
    return {"status": "ok", "reply": None, "places": places, "zones": sorted(set(single + named))}
=======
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
>>>>>>> 57ec616ad0935ca6ba0b7d82043b110c988bb208


if __name__ == "__main__":
    print(json.dumps(check_scope(" ".join(sys.argv[1:])), indent=2, ensure_ascii=False))
