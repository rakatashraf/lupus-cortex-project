"""Backend AI Chat for Lupus Cortex (2026-12-23).

There is no LLM in this service. This module is a rule/template intent
engine that answers free-text questions conversationally from the actual
``/api/analyze`` report the client already holds (plus an optional
Scenario Lab result). It never invents a score, value, date or source:
every number in an answer is read from that report, computed from its
series (trend deltas), or quoted from a cited live source.

External evidence is the only slow path. ``live_report.live_search``
(randomised provider order/query phrasing, strict relevance gate) is
called ONLY when the question explicitly asks for external evidence, a
case study, research or what other cities have done. Every other intent
is answered instantly from the report alone.

Scoring v2.1 reminder (the chat must never blur this):
  Overall = weighted mean of ALL NINE indices.
  HWI     = weighted mean of ONLY SIX wellbeing indices
            (AQHI, UHVI, GEAI, WSII, HAI, SCI); TAI/CRI/DRI excluded.
Weights renormalise separately inside each aggregate when an index is
missing, and each aggregate carries its own Partial coverage.

Public entry point::

    answer_chat(message, history=None, report=None, scenario=None)
        -> {"answer", "sources", "grounded_in", "suggestions", "method"}

``search_fn`` is injectable for tests so the suite never touches the
network and can prove non-external questions never search.
"""
from __future__ import annotations

import math
import random
import re

# --------------------------------------------------------------------------
# Canonical tables (mirror report_schema_v3.py; kept local so chat.py is
# importable and testable on its own in the Mac notebook folder).
# --------------------------------------------------------------------------

INDEX_META = {
    "AQHI": {"name": "Air Quality Health Index", "target": 78,
             "description": "particulate, gaseous and aerosol exposure affecting population health",
             "components": ["C01", "C02", "C03", "C04", "C05", "C06", "C07"]},
    "UHVI": {"name": "Urban Heat Vulnerability Index", "target": 76,
             "description": "thermal exposure, urban form, greenery and population vulnerability",
             "components": ["C08", "C09", "C10", "C11", "C21"]},
    "GEAI": {"name": "Green Environment Accessibility Index", "target": 78,
             "description": "vegetation condition, green-space coverage and green-space access",
             "components": ["C11", "C12", "C26"]},
    "WSII": {"name": "Water Security & Infrastructure Index", "target": 75,
             "description": "water availability, hydrological extremes, flood and drought exposure, and terrain",
             "components": ["C15", "C17", "C18"]},
    "TAI": {"name": "Transport Accessibility Index", "target": 78,
            "description": "road-network availability and public-transport access",
            "components": ["C23", "C24"]},
    "HAI": {"name": "Healthcare Accessibility Index", "target": 78,
            "description": "access to hospitals, critical infrastructure and the population served",
            "components": ["C25", "C27"]},
    "CRI": {"name": "Climate Resilience Index", "target": 76,
            "description": "hydrological hazards, terrain, soil moisture and disaster readiness",
            "components": ["C19", "C20", "C30a", "C30b"]},
    "SCI": {"name": "Social / Urban Vulnerability Index", "target": 74,
            "description": "social exposure through population, urban form, access, services and activity",
            "components": ["C21", "C22", "C28", "C13"]},
    "DRI": {"name": "Disaster Readiness Index", "target": 76,
            "description": "preparedness alongside flood, heat, terrain, infrastructure and population exposure",
            "components": ["C30a", "C30b", "C29a", "C29b"]},
}
INDEX_KEYS = list(INDEX_META)
OVERALL_WEIGHTS = {"AQHI": 0.18, "UHVI": 0.16, "GEAI": 0.10, "WSII": 0.12,
                   "TAI": 0.10, "HAI": 0.12, "CRI": 0.08, "SCI": 0.08,
                   "DRI": 0.06}
HWI_INDICES = ["AQHI", "UHVI", "GEAI", "WSII", "HAI", "SCI"]
HWI_WEIGHTS = {"AQHI": 0.236842, "UHVI": 0.210526, "GEAI": 0.131579,
               "WSII": 0.157895, "HAI": 0.157895, "SCI": 0.105263}
EXCLUDED_FROM_HWI = ["TAI", "CRI", "DRI"]

# cid -> (name, unit, direction)
COMPONENT_META = {
    "C01": ("PM2.5", "µg/m³", "lower_is_better"),
    "C02": ("PM10", "µg/m³", "lower_is_better"),
    "C03": ("NO₂", "µg/m³", "lower_is_better"),
    "C04": ("O₃", "µg/m³", "lower_is_better"),
    "C05": ("SO₂", "µg/m³", "lower_is_better"),
    "C06": ("CO", "mg/m³", "lower_is_better"),
    "C07": ("Aerosol Optical Depth", "unitless", "lower_is_better"),
    "C08": ("Land Surface Temperature", "°C", "context_dependent"),
    "C09": ("Air Temperature", "°C", "context_dependent"),
    "C10": ("Relative Humidity", "%", "optimal_range"),
    "C11": ("NDVI", "index", "higher_is_better"),
    "C12": ("Green-space percentage", "%", "higher_is_better"),
    "C13": ("Built-up percentage", "%", "context_dependent"),
    "C14": ("Impervious surface fraction", "fraction", "lower_is_better"),
    "C15": ("Precipitation", "mm/day", "optimal_range"),
    "C16": ("Extreme rainfall indicator", "index", "lower_is_better"),
    "C17": ("Soil Moisture", "m³/m³", "optimal_range"),
    "C18": ("Surface-water extent", "index_0_1", "context_dependent"),
    "C19": ("Flood extent", "fraction", "lower_is_better"),
    "C20": ("Drought anomaly (SPI)", "std_dev", "optimal_range"),
    "C21": ("Population density", "persons/km²", "context_dependent"),
    "C22": ("Vulnerable-age population", "%", "context_dependent"),
    "C23": ("Road density", "km/km²", "higher_is_better"),
    "C24": ("Public-transport accessibility", "index_0_100", "higher_is_better"),
    "C25": ("Hospital accessibility", "index_0_100", "higher_is_better"),
    "C26": ("Green-space accessibility", "index_0_100", "higher_is_better"),
    "C27": ("Critical-infrastructure density", "index_0_100", "higher_is_better"),
    "C28": ("Night-time lights", "nW/cm²/sr", "context_dependent"),
    "C29a": ("Elevation", "m", "context_dependent"),
    "C29b": ("Slope", "degrees", "context_dependent"),
    "C30a": ("Disaster exposure", "index_0_1", "lower_is_better"),
    "C30b": ("Disaster readiness", "index_0_100", "higher_is_better"),
}

INDEX_SYNONYMS = {
    "AQHI": ["aqhi", "air quality health index", "air quality", "air pollution",
             "atmospheric exposure", "breathing", "breathe", "air"],
    "UHVI": ["uhvi", "urban heat vulnerability", "urban heat island",
             "heat vulnerability", "heat island", "urban heat", "heat"],
    "GEAI": ["geai", "green environment accessibility", "green environment",
             "green space access", "green-space access", "greenery",
             "green space", "green-space", "green"],
    "WSII": ["wsii", "water security", "water infrastructure", "water"],
    "TAI": ["tai", "transport accessibility", "transport access",
            "public transport", "mobility", "transport"],
    "HAI": ["hai", "healthcare accessibility", "healthcare access",
            "health access", "hospital access", "healthcare", "hospital"],
    "CRI": ["cri", "climate resilience", "resilience"],
    "SCI": ["sci", "social vulnerability", "urban vulnerability",
            "social / urban vulnerability", "social"],
    "DRI": ["dri", "disaster readiness index", "disaster preparedness",
            "preparedness", "readiness", "disaster"],
}
COMPONENT_SYNONYMS = {
    "C01": ["pm2.5", "pm25", "pm 2.5", "fine particulate"],
    "C02": ["pm10", "pm 10", "coarse particulate"],
    "C03": ["no2", "no₂", "nitrogen dioxide"],
    "C04": ["ozone", "o3", "o₃"],
    "C05": ["so2", "so₂", "sulfur dioxide", "sulphur dioxide"],
    "C06": ["carbon monoxide"],
    "C07": ["aerosol optical depth", "aod", "aerosol"],
    "C08": ["land surface temperature", "surface temperature"],
    "C09": ["air temperature"],
    "C10": ["relative humidity", "humidity"],
    "C11": ["ndvi", "vegetation index", "vegetation"],
    "C12": ["green-space percentage", "green space percentage",
            "green cover percentage", "green cover"],
    "C13": ["built-up percentage", "built up percentage", "built-up", "built up"],
    "C14": ["impervious surface", "impervious"],
    "C15": ["precipitation", "rainfall", "rain"],
    "C16": ["extreme rainfall"],
    "C17": ["soil moisture"],
    "C18": ["surface-water extent", "surface water extent", "surface water"],
    "C19": ["flood extent", "flooding", "flood"],
    "C20": ["drought anomaly", "drought", "spi"],
    "C21": ["population density"],
    "C22": ["vulnerable-age population", "vulnerable age", "elderly share",
            "child share"],
    "C23": ["road density", "roads"],
    "C24": ["public-transport accessibility", "public transport accessibility"],
    "C25": ["hospital accessibility"],
    "C26": ["green-space accessibility", "green space accessibility"],
    "C27": ["critical-infrastructure density", "critical infrastructure"],
    "C28": ["night-time lights", "nighttime lights", "night lights"],
    "C29a": ["elevation"],
    "C29b": ["slope"],
    "C30a": ["disaster exposure"],
    "C30b": ["disaster readiness"],
}
AUDIENCE_SYNONYMS = {
    "government": ["government", "authorities", "authority", "municipality",
                   "city corporation", "planners", "planner", "policymakers",
                   "policy makers", "administration"],
    "community": ["community", "communities", "ward", "neighbourhood",
                  "neighborhood", "local groups", "volunteers"],
    "industrial": ["industrial", "industry", "industries", "factories",
                   "factory", "businesses", "business", "operators",
                   "employers", "developers"],
    "individual": ["individual", "individuals", "citizens", "citizen",
                   "residents", "resident", "people", "households",
                   "household", "myself", "me personally", "i personally"],
}
AUDIENCE_LABEL = {"government": "Government", "community": "Community",
                  "industrial": "Industries & operators",
                  "individual": "Individuals & citizens"}

METHOD_REPORT = ("Rule/template intent engine grounded in the supplied "
                 "analysis report; no LLM and no web search for this "
                 "question.")
METHOD_EXTERNAL = ("Rule/template intent engine grounded in the supplied "
                   "analysis report, plus live_report live search "
                   "(strict relevance gate) because external evidence "
                   "was asked for; no LLM.")
METHOD_NO_REPORT = ("Rule/template intent engine; no scored report was "
                    "supplied, so no location claim was made. No LLM, "
                    "no web search.")

MAX_HISTORY_MESSAGES = 12
MAX_HISTORY_CHARS = 2000


# --------------------------------------------------------------------------
# Small helpers
# --------------------------------------------------------------------------

def _num(value):
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def _score(value):
    v = _num(value)
    return f"{v:.1f}/100" if v is not None else "unavailable"


def _plain(value):
    v = _num(value)
    if v is None:
        return "unavailable"
    return f"{v:.1f}"


def _value(value, unit=None):
    v = _num(value)
    if v is None:
        return "no value in the report"
    text = f"{v:.4g}"
    return f"{text} {unit}".strip() if unit else text


def _label(score, given=None):
    if given:
        return str(given)
    v = _num(score)
    if v is None:
        return "Unavailable"
    if v >= 81:
        return "Perfect"
    if v >= 61:
        return "Well managed"
    if v >= 41:
        return "Needs improvement"
    if v >= 21:
        return "Poor"
    return "Harmful"


def _dict(value):
    return value if isinstance(value, dict) else {}


def _list(value):
    return value if isinstance(value, list) else []


def _place(report):
    loc = _dict(report.get("location"))
    return (loc.get("name") or report.get("place") or report.get("name")
            or "the selected place")


def _aggregate(report, key):
    agg = _dict(report.get(key))
    score = _num(agg.get("score"))
    if score is None and key == "overall":
        score = _num(report.get("overall_score"))
    return agg, score


def _index(report, ikey):
    return _dict(_dict(report.get("indices")).get(ikey))


def _index_score(report, ikey):
    return _num(_index(report, ikey).get("score"))


def _ranked_indices(report):
    rows = []
    for ikey in INDEX_KEYS:
        idx = _index(report, ikey)
        score = _num(idx.get("score"))
        if score is not None:
            rows.append({"key": ikey, "score": score,
                         "name": idx.get("name") or INDEX_META[ikey]["name"],
                         "label": _label(score, idx.get("label")),
                         "target": _num(idx.get("target")) or INDEX_META[ikey]["target"]})
    return sorted(rows, key=lambda r: r["score"])


def _component(report, cid):
    comp = _dict(_dict(report.get("components")).get(cid))
    name, unit, _direction = COMPONENT_META.get(cid, (cid, "", ""))
    return {
        "id": cid,
        "name": comp.get("name") or name,
        "value": _num(comp.get("value")),
        "unit": comp.get("unit") or unit,
        "score": _num(comp.get("score")),
        "label": _label(comp.get("score"), comp.get("label")),
        "availability": comp.get("availability") or "unavailable",
        "value_source": comp.get("value_source"),
        "actual_date": comp.get("actual_date"),
        "fallback": comp.get("extraction_fallback") or comp.get("fallback"),
        "note": comp.get("note"),
        "reference": _dict(comp.get("reference")),
        "raw": comp,
    }


def _index_components(report, ikey):
    """Component rows for one index: detail rows merged with the
    top-level components (detail first, it is what the dashboard shows)."""
    idx = _index(report, ikey)
    detail = _dict(idx.get("detail"))
    cids = idx.get("components") or INDEX_META[ikey]["components"]
    detail_rows = {c.get("id"): c for c in _list(detail.get("components"))
                   if isinstance(c, dict) and c.get("id")}
    rows = []
    for cid in cids:
        base = _component(report, cid)
        d = _dict(detail_rows.get(cid))
        for field in ("name", "unit", "availability", "note"):
            if d.get(field):
                base[field] = d[field]
        if _num(d.get("score")) is not None:
            base["score"] = _num(d.get("score"))
            base["label"] = _label(base["score"], d.get("label"))
        if _num(d.get("value")) is not None:
            base["value"] = _num(d.get("value"))
        rows.append(base)
    return rows


def _scored(rows):
    return sorted([r for r in rows if r.get("score") is not None],
                  key=lambda r: r["score"])


def _parent_indices(cid):
    return [k for k in INDEX_KEYS if cid in INDEX_META[k]["components"]]


def _warnings(report, ikey=None):
    out, seen = [], set()
    for w in _list(report.get("warnings")):
        if isinstance(w, str):
            row = {"severity": None, "index": None, "message": w}
        elif isinstance(w, dict):
            row = {"severity": w.get("severity"), "index": w.get("index"),
                   "component": w.get("component"),
                   "message": w.get("message")}
        else:
            continue
        if not row["message"] or row["message"] in seen:
            continue
        if ikey and row.get("index") not in (ikey, None):
            continue
        seen.add(row["message"])
        out.append(row)
    order = {"high": 0, "medium": 1, "low": 2}
    return sorted(out, key=lambda r: order.get(str(r.get("severity")).lower(), 3))


def _recommendations(report, audience, ikey=None):
    recs = _dict(report.get("recommendations"))
    items = [str(x) for x in _list(recs.get(audience)) if str(x).strip()]
    if ikey:
        # The index's own intervention list is the specific source; the
        # aggregated recommendations are the fallback.
        detail = _dict(_index(report, ikey).get("detail"))
        own = [str(x) for x in
               _list(_dict(detail.get("interventions")).get(audience))
               if str(x).strip()]
        if own:
            return own
        tagged = [x for x in items if x.startswith(f"[{ikey}]")]
        if tagged:
            return [re.sub(r"^\[[A-Z]+\]\s*", "", x) for x in tagged]
        return []
    return [re.sub(r"^\[[A-Z]+\]\s*", "", x) for x in items]


def _index_actions(report, ikey, audience=None):
    detail = _dict(_index(report, ikey).get("detail"))
    if audience:
        items = _recommendations(report, audience, ikey)
        if items:
            return items
    how = [str(x) for x in _list(detail.get("improve_how")) if str(x).strip()]
    if how:
        return how
    if audience:
        return []
    out = []
    for aud in ("government", "community", "industrial", "individual"):
        out.extend(_recommendations(report, aud, ikey)[:1])
    return out


def _has_scores(report):
    if not report:
        return False
    if _aggregate(report, "overall")[1] is not None:
        return True
    if _aggregate(report, "hwi")[1] is not None:
        return True
    return bool(_ranked_indices(report))


def _respond(answer, grounded_in, suggestions, sources=None,
             method=METHOD_REPORT):
    return {"answer": answer.strip(), "sources": sources or [],
            "grounded_in": list(grounded_in),
            "suggestions": list(suggestions)[:4], "method": method}


def _default_suggestions(report):
    ranked = _ranked_indices(report) if report else []
    if not ranked:
        return ["Run an analysis for a place, then ask me to explain it.",
                "What can you explain once I have a report?"]
    weakest, strongest = ranked[0], ranked[-1]
    return [f"Why is {weakest['key']} the weakest index here?",
            "What is the difference between Overall and HWI?",
            f"What should the government do about {weakest['key']} first?",
            f"How has {strongest['key']} trended over the last 90 days?"]


def _variant(message, options):
    return options[sum(message.encode("utf-8", "ignore")) % len(options)]


# --------------------------------------------------------------------------
# Entity / audience / context detection
# --------------------------------------------------------------------------

def _find_phrase(text, phrase):
    pattern = r"(?<![a-z0-9])" + re.escape(phrase) + r"(?![a-z0-9])"
    m = re.search(pattern, text)
    return (m.start(), m.end()) if m else None


def _detect_entities(text):
    """(index keys, component ids) in order of appearance.

    Exact component phrases (``hospital accessibility`` = C25) win over
    the broader index synonym they contain (``hospital`` = HAI), unless
    the user also says "index". Component codes (C01, C30a) match too.
    """
    low = " " + text.lower().replace("₂", "2").replace("₃", "3") + " "
    comp_hits, index_hits = [], []
    for cid in COMPONENT_META:
        span = _find_phrase(low, cid.lower())
        if span:
            comp_hits.append((span[0], span[1], cid))
    for cid, phrases in COMPONENT_SYNONYMS.items():
        for phrase in phrases:
            span = _find_phrase(low, phrase)
            if span:
                comp_hits.append((span[0], span[1], cid))
                break
    for ikey, phrases in INDEX_SYNONYMS.items():
        for phrase in phrases:
            span = _find_phrase(low, phrase)
            if span:
                index_hits.append((span[0], span[1], ikey))
                break
    if " index" not in low and " indices" not in low:
        kept = []
        for start, end, ikey in index_hits:
            overlapped = any(cs <= start and end <= ce and ce - cs > end - start
                             for cs, ce, _cid in comp_hits)
            if not overlapped:
                kept.append((start, end, ikey))
        index_hits = kept
    def ordered(hits):
        out = []
        for _s, _e, key in sorted(hits):
            if key not in out:
                out.append(key)
        return out
    return ordered(index_hits), ordered(comp_hits)


def _detect_audience(text):
    low = text.lower()
    for audience, phrases in AUDIENCE_SYNONYMS.items():
        if any(_find_phrase(" " + low + " ", p) for p in phrases):
            return audience
    if re.search(r"\bwhat (can|should) i do\b", low):
        return "individual"
    return None


def _normalise_history(history):
    rows = []
    for item in _list(history)[-MAX_HISTORY_MESSAGES:]:
        if isinstance(item, str):
            rows.append({"role": "user", "content": item[:MAX_HISTORY_CHARS]})
        elif isinstance(item, dict):
            content = item.get("content") or item.get("text") or ""
            role = item.get("role") or item.get("type") or "user"
            if str(content).strip():
                rows.append({"role": str(role).lower(),
                             "content": str(content)[:MAX_HISTORY_CHARS]})
    return rows


def _focus_entity(text):
    """Semantic topic of an assistant answer, not last-listed entity.

    Overall/ranking answers name all nine indices (ending ...SCI, DRI),
    so last-mention picks DRI even when the answer's point was the
    weakest index (e.g. HAI). Prefer explicit focus statements.
    """
    patterns = [
        (r"weakest indices (?:at \S+ )?are: ([A-Z]{3,4})\b", "index"),
        (r"weakest (?:index )?(?:is|area is) ([A-Z]{3,4})\b", "index"),
        (r"weakest index, ([A-Z]{3,4})\b", "index"),
        (r"thing to watch is still the weakest index, ([A-Z]{3,4})\b", "index"),
        (r"bottleneck is [^(]*\((C\d+[a-z]?)\)", "component"),
        (r"^([A-Z]{3,4}) — [^—]+ — scores ", "index"),
        (r"^([A-Z]{3,4}) is [\d.]+/100", "index"),
    ]
    for pattern, kind in patterns:
        m = re.search(pattern, text)
        if m:
            key = m.group(1)
            if kind == "index" and key in INDEX_META:
                return ("index", key)
            if kind == "component" and key in COMPONENT_META:
                return ("component", key)
    return None


def _last_entity(text):
    """Entity mentioned last by position (detect order is first-seen)."""
    low = " " + text.lower() + " "
    best = None  # (end, kind, key)
    for ikey, phrases in INDEX_SYNONYMS.items():
        for phrase in phrases:
            span = _find_phrase(low, phrase)
            if span and (best is None or span[1] > best[0]):
                best = (span[1], "index", ikey)
    for cid, phrases in COMPONENT_SYNONYMS.items():
        for phrase in list(phrases) + [cid.lower()]:
            span = _find_phrase(low, phrase)
            if span and (best is None or span[1] >= best[0]):
                best = (span[1], "component", cid)
    return (best[1], best[2]) if best else None


def _history_context(history):
    """Most recent entity/audience, user turns first.

    ``entity`` is ("index", key) or ("component", cid) — whichever the
    user mentioned most recently — so "why is it low?" after a PM2.5
    question stays on PM2.5 instead of jumping to an earlier index.
    Assistant turns are only a fallback (their answers name many
    indices, so they are a weaker signal of what the user means).
    """
    ctx = {"index": None, "component": None, "entity": None,
           "audience": None, "last_user_text": ""}
    for role in ("user", None):
        for row in reversed(history):
            if role and row["role"] != role:
                continue
            if row["role"] == "user" and not ctx["last_user_text"]:
                ctx["last_user_text"] = row["content"]
            indices, components = _detect_entities(row["content"])
            if ctx["entity"] is None and (indices or components):
                # Assistant answers: semantic focus (weakest/bottleneck/
                # lead index), never last-listed (DRI in the nine list).
                # User turns: last-mentioned entity by position.
                ctx["entity"] = (_focus_entity(row["content"])
                                 if row["role"] != "user" else None) \
                    or _last_entity(row["content"])
            if ctx["index"] is None and indices:
                ctx["index"] = indices[-1]
            if ctx["component"] is None and components:
                ctx["component"] = components[-1]
            if ctx["audience"] is None:
                ctx["audience"] = _detect_audience(row["content"])
        if ctx["entity"] and ctx["audience"] and ctx["last_user_text"]:
            break
    return ctx


def _component_is_last(text, cid, ikey):
    low = text.lower()
    comp_pos = max([low.rfind(p) for p in COMPONENT_SYNONYMS.get(cid, [])]
                   + [low.rfind(cid.lower())])
    index_pos = max([low.rfind(p) for p in INDEX_SYNONYMS.get(ikey, [])]
                    + [-1])
    return comp_pos > index_pos


# --------------------------------------------------------------------------
# Handlers: aggregates, indices, components, ranking, warnings, actions
# --------------------------------------------------------------------------

def _aggregate_line(report, key, title):
    agg, score = _aggregate(report, key)
    if score is None:
        return f"{title} is unavailable in this report"
    line = f"{title} is {_score(score)} ({_label(score, agg.get('label'))})"
    cov = _num(agg.get("weight_coverage_pct"))
    if cov is not None and cov < 100:
        line += f", Partial at {cov:g}% weight coverage"
        missing = [m for m in _list(agg.get("missing_indices")) if m]
        if missing:
            line += f" (missing {', '.join(missing)})"
    return line


def _answer_overall(report, message, ask_diff):
    place = _place(report)
    _o_agg, overall = _aggregate(report, "overall")
    _h_agg, hwi = _aggregate(report, "hwi")
    ranked = _ranked_indices(report)
    opener = _variant(message, [
        f"Here is the short version for {place}.",
        f"For {place}, the headline is this.",
        f"Looking at {place} as a whole:"])
    parts = [opener,
             _aggregate_line(report, "overall", "Overall") + " — the "
             "weighted mean of all nine indices (AQHI, UHVI, GEAI, WSII, "
             "TAI, HAI, CRI, SCI, DRI).",
             _aggregate_line(report, "hwi", "HWI (Human Wellbeing Index)")
             + " — the weighted mean of only the six wellbeing indices "
             "(AQHI, UHVI, GEAI, WSII, HAI, SCI), with their weights "
             "renormalised. TAI, CRI and DRI are in Overall but not in HWI, "
             "so the two numbers are never the same thing by construction."]
    if overall is not None and hwi is not None:
        diff = round(overall - hwi, 1)
        if diff == 0:
            parts.append("They happen to land on the same value this time, "
                         "but they are still computed from different index "
                         "sets.")
        else:
            excluded = [(k, _index_score(report, k)) for k in EXCLUDED_FROM_HWI]
            shown = ", ".join(f"{k} {_score(s)}" for k, s in excluded
                              if s is not None)
            direction = "higher" if diff > 0 else "lower"
            parts.append(
                f"Overall sits {abs(diff):g} points {direction} than HWI "
                f"because the three Overall-only indices ({shown}) pull it "
                f"{'up' if diff > 0 else 'down'} relative to the six "
                "wellbeing indices.")
    if ranked and not ask_diff:
        weakest, strongest = ranked[0], ranked[-1]
        parts.append(
            f"The strongest area is {strongest['key']} "
            f"({strongest['name']}) at {_score(strongest['score'])} "
            f"({strongest['label']}); the weakest is {weakest['key']} "
            f"({weakest['name']}) at {_score(weakest['score'])} "
            f"({weakest['label']}), which is where improvement effort "
            "belongs first.")
    domain = _dict(report.get("domain"))
    if domain.get("warning"):
        parts.append(str(domain["warning"]))
    return _respond(" ".join(parts),
                    ["report.overall", "report.hwi", "report.indices"],
                    _default_suggestions(report))


def _answer_index(report, ikey, message):
    place = _place(report)
    idx = _index(report, ikey)
    score = _num(idx.get("score"))
    name = idx.get("name") or INDEX_META[ikey]["name"]
    if score is None:
        rows = _index_components(report, ikey)
        missing = [r["id"] for r in rows if r["score"] is None]
        return _respond(
            f"I cannot give you a {ikey} ({name}) score for {place}: it is "
            f"unavailable in this report"
            + (f" because {', '.join(missing)} have no score" if missing else "")
            + ". I will not invent one — re-run the analysis (extraction "
            "first, if you skipped it) and ask me again.",
            [f"report.indices.{ikey}", "report.data_quality"],
            _default_suggestions(report))
    rows = _index_components(report, ikey)
    scored = _scored(rows)
    target = _num(idx.get("target")) or INDEX_META[ikey]["target"]
    label = _label(score, idx.get("label"))
    parts = [f"{ikey} — {name} — scores {_score(score)} ({label}) at "
             f"{place}. It covers {INDEX_META[ikey]['description']}, and "
             f"the report target is {target:g}/100, so it is "
             f"{'at or above' if score >= target else f'{target - score:.1f} points below'} "
             "that mark."]
    if scored:
        worst, best = scored[0], scored[-1]
        parts.append(
            f"The score is the mean of its {len(scored)} scored component"
            f"{'s' if len(scored) != 1 else ''}. "
            + (f"The bottleneck is {worst['name']} ({worst['id']}) at "
               f"{_score(worst['score'])} ({worst['label']}, value "
               f"{_value(worst['value'], worst['unit'])}), so that is what "
               f"holds {ikey} {'down' if score < 61 else 'back'} most. "
               if worst is not best else "")
            + f"The strongest component is {best['name']} ({best['id']}) at "
              f"{_score(best['score'])} ({best['label']}).")
        if len(scored) > 2:
            middle = ", ".join(f"{r['name']} {_plain(r['score'])}"
                               for r in scored[1:-1])
            parts.append(f"In between: {middle}.")
    unavailable = [r for r in rows if r["score"] is None]
    if unavailable:
        parts.append("Not scored here: " + ", ".join(
            f"{r['name']} ({r['id']})" for r in unavailable)
            + " — they are excluded from the mean, not treated as zero.")
    membership = ("It counts toward both Overall and HWI."
                  if ikey in HWI_INDICES else
                  "It counts toward Overall (all nine) but is excluded "
                  "from HWI (the six wellbeing indices).")
    parts.append(membership)
    warns = _warnings(report, ikey)
    if warns:
        parts.append("Warning on this index: " + warns[0]["message"])
    return _respond(" ".join(parts),
                    [f"report.indices.{ikey}",
                     f"report.indices.{ikey}.detail.components"],
                    [f"What should the government do about {ikey}?",
                     f"Show me a case study for improving {ikey}.",
                     f"How has {ikey} trended over the last 90 days?",
                     "What is the weakest index overall?"])


def _answer_component(report, cid, message):
    place = _place(report)
    comp = _component(report, cid)
    parents = _parent_indices(cid)
    parent_text = (", ".join(parents) if parents else "no index directly")
    if comp["score"] is None:
        note = f" The report note says: {comp['note']}" if comp["note"] else ""
        return _respond(
            f"{comp['name']} ({cid}) has no score at {place} in this "
            f"report (availability: {comp['availability']}), so I cannot "
            f"tell you whether it is good or bad here.{note} It feeds "
            f"{parent_text}; those indices are computed from their scored "
            "components only.",
            [f"report.components.{cid}", "report.data_quality"],
            _default_suggestions(report))
    _name, _unit, direction = COMPONENT_META.get(cid, (cid, "", ""))
    parts = [f"{comp['name']} ({cid}) scores {_score(comp['score'])} "
             f"({_label(comp['score'], comp['label'])}) at {place}, from a "
             f"value of {_value(comp['value'], comp['unit'])}."]
    if direction == "lower_is_better":
        parts.append("For this component lower values are better, so a "
                     "higher measured/modelled value pulls the score down "
                     "and a lower one lifts it.")
    elif direction == "higher_is_better":
        parts.append("For this component higher values are better, so more "
                     "of it lifts the score.")
    elif direction == "optimal_range":
        parts.append("This component is scored against a preferred range, "
                     "so both too little and too much can lower the score.")
    else:
        parts.append("This component is context-dependent: its score "
                     "reflects how the value sits against the report's "
                     "reference band for this setting, not simply more or "
                     "less.")
    ref = comp["reference"]
    if _num(ref.get("threshold_low")) is not None or \
            _num(ref.get("threshold_high")) is not None:
        parts.append(
            f"The reference band in the report is "
            f"{_value(ref.get('threshold_low'), comp['unit'])} to "
            f"{_value(ref.get('threshold_high'), comp['unit'])}"
            + (f" ({ref['source']})" if ref.get("source") else "") + ".")
    parts.append(f"It feeds {parent_text}.")
    source_bits = []
    if comp["value_source"]:
        source_bits.append(f"value source: {comp['value_source']}")
    if comp["actual_date"]:
        source_bits.append(f"actual date: {comp['actual_date']}")
    if comp["fallback"]:
        source_bits.append(f"fallback: {comp['fallback']}")
    if source_bits:
        parts.append("Provenance — " + "; ".join(source_bits) + ".")
    return _respond(" ".join(parts),
                    [f"report.components.{cid}"]
                    + [f"report.indices.{p}" for p in parents],
                    [f"Why is {parents[0]} at its current score?" if parents
                     else "What is the weakest index?",
                     "Where did this data come from, and was any of it a fallback?",
                     "What should be done first to improve this place?"])


def _answer_ranking(report, message, want_weakest, scope_components,
                    full=False):
    place = _place(report)
    if scope_components:
        rows = _scored([_component(report, cid) for cid in COMPONENT_META
                        if cid in _dict(report.get("components"))])
        if not rows:
            return _respond(
                f"No component scores are present for {place} in this "
                "report, so I cannot rank components. Run the analysis "
                "first, then ask again.",
                ["report.components"], _default_suggestions(report),
                method=METHOD_NO_REPORT)
        chosen = rows[:3] if want_weakest else rows[-3:][::-1]
        word = "weakest" if want_weakest else "strongest"
        listing = "; ".join(
            f"{r['name']} ({r['id']}) {_score(r['score'])} ({r['label']}, "
            f"value {_value(r['value'], r['unit'])})" for r in chosen)
        first = chosen[0]
        parents = ", ".join(_parent_indices(first["id"])) or "no index"
        return _respond(
            f"The {word} scored components at {place} are: {listing}. "
            f"{first['name']} feeds {parents}, so it "
            f"{'drags that index down most' if want_weakest else 'is doing the most to hold that index up'}.",
            ["report.components"],
            ["What is the weakest index overall?",
             "What should be done first to improve this place?",
             "What warnings should I worry about?"])
    ranked = _ranked_indices(report)
    if not ranked:
        return _respond(
            f"No index scores are present for {place} in this report yet. "
            "Run the analysis first, then I can rank the indices for you.",
            ["report.indices"], _default_suggestions(report),
            method=METHOD_NO_REPORT)
    chosen = ranked[:3] if want_weakest else ranked[-3:][::-1]
    word = "weakest" if want_weakest else "strongest"
    listing = "; ".join(
        f"{r['key']} ({r['name']}) {_score(r['score'])} ({r['label']})"
        for r in chosen)
    first = chosen[0]
    bottleneck = _scored(_index_components(report, first["key"]))
    extra = ""
    if bottleneck:
        edge = bottleneck[0] if want_weakest else bottleneck[-1]
        extra = (f" Inside {first['key']}, the "
                 f"{'bottleneck' if want_weakest else 'strongest component'} "
                 f"is {edge['name']} ({edge['id']}) at "
                 f"{_score(edge['score'])}.")
    full_ranking = ", ".join(f"{r['key']} {_plain(r['score'])}"
                             for r in ranked)
    lead = (f"Full ranking at {place}, weakest to strongest: "
            f"{full_ranking}. The weakest is {ranked[0]['key']} and the "
            f"strongest is {ranked[-1]['key']}."
            if full else
            f"The {word} indices at {place} are: {listing}.{extra} "
            f"Full ranking, weakest to strongest: {full_ranking}.")
    return _respond(
        lead,
        ["report.indices"],
        [f"Why is {first['key']} {'so low' if want_weakest else 'so high'}?",
         f"What should the government do about {first['key']}?",
         "What is the difference between Overall and HWI?"])


def _answer_warnings(report, message, ikey=None, cid=None):
    place = _place(report)
    if cid and not ikey:
        parents = _parent_indices(cid)
        ikey = parents[0] if parents else None
        lead = _answer_component(report, cid, message)["answer"]
        warns = _warnings(report, ikey)
        if warns:
            lead += ("\nRelated warning(s):\n- "
                     + "\n- ".join(str(w["message"]) for w in warns[:3]))
        else:
            lead += ("\nThe report raises no warning naming this "
                     "component or its index.")
        return _respond(lead, [f"report.components.{cid}", "report.warnings"],
                        _default_suggestions(report))
    warns = _warnings(report, ikey)
    ranked = _ranked_indices(report)
    scope = f" for {ikey}" if ikey else ""
    if warns:
        lines = []
        for w in warns[:5]:
            sev = f"[{str(w['severity']).upper()}] " if w.get("severity") else ""
            lines.append(sev + str(w["message"]))
        answer = (f"These are the warnings{scope} the report raises for "
                  f"{place}:\n- " + "\n- ".join(lines))
        if len(warns) > 5:
            answer += f"\nThere are {len(warns) - 5} more in the full report."
    elif ranked:
        weakest = ranked[0]
        answer = (f"The report raises no component warnings{scope} for "
                  f"{place}. The thing to watch is still the weakest "
                  f"index, {weakest['key']} ({weakest['name']}) at "
                  f"{_score(weakest['score'])} ({weakest['label']}).")
    else:
        answer = (f"No warnings are recorded for {place}, and no index "
                  "scores are present either — run the analysis first so "
                  "there is something real to warn about.")
    return _respond(answer, ["report.warnings", "report.indices"],
                    ["What is the weakest index overall?",
                     "What should be done first to improve this place?",
                     "How reliable is this data — any fallbacks?"])


def _answer_actions(report, message, ikey, audience):
    place = _place(report)
    ranked = _ranked_indices(report)
    target_key = ikey or (ranked[0]["key"] if ranked else None)
    if target_key is None:
        return _respond(
            f"I need a scored report for {place} before I can recommend "
            "actions — otherwise I would be guessing. Run the analysis, "
            "then ask me again.",
            ["report.indices"], _default_suggestions(report),
            method=METHOD_NO_REPORT)
    score = _index_score(report, target_key)
    name = INDEX_META[target_key]["name"]
    bottleneck = _scored(_index_components(report, target_key))
    lead = (f"Start with {target_key} ({name})"
            + (f", currently {_score(score)}" if score is not None else "")
            + (f" — its bottleneck is {bottleneck[0]['name']} "
               f"({bottleneck[0]['id']}) at {_score(bottleneck[0]['score'])}."
               if bottleneck else "."))
    detail = _dict(_index(report, target_key).get("detail"))
    if audience:
        items = _index_actions(report, target_key, audience)
        if not items:
            items = _recommendations(report, audience)[:3]
        if items:
            body = (f"For {AUDIENCE_LABEL[audience].lower()}, the report "
                    f"recommends:\n- " + "\n- ".join(items[:4]))
        else:
            body = (f"The report has no {AUDIENCE_LABEL[audience].lower()} "
                    f"recommendations recorded for {target_key}; I will "
                    "not invent any. Ask me what another audience should "
                    "do, or for the general improvement plan.")
        grounded = [f"report.indices.{target_key}.detail.interventions",
                    "report.recommendations"]
    else:
        blocks = []
        for aud in ("government", "community", "industrial", "individual"):
            items = _index_actions(report, target_key, aud)
            if items:
                blocks.append(f"{AUDIENCE_LABEL[aud]}: {items[0]}")
        if not blocks:
            blocks = _index_actions(report, target_key)[:4]
        body = "By audience:\n- " + "\n- ".join(blocks) if blocks else \
            "The report records no interventions for this index."
        if detail.get("improve_where"):
            body += f"\nWhere to focus: {detail['improve_where']}"
        grounded = [f"report.indices.{target_key}.detail",
                    "report.recommendations"]
    return _respond(f"{lead} {body}", grounded,
                    [f"Show me a case study for improving {target_key}.",
                     "What should be done next after that?",
                     "What is the difference between Overall and HWI?"])


def _answer_improve(report, message, ikey, audience):
    place = _place(report)
    ranked = _ranked_indices(report)
    if ikey:
        return _answer_actions(report, message, ikey, audience)
    if not ranked:
        return _respond(
            f"Run the analysis for {place} first — with real scores I can "
            "tell you exactly where improvement money works hardest "
            "instead of giving generic advice.",
            ["report.indices"], _default_suggestions(report),
            method=METHOD_NO_REPORT)
    lines = []
    for row in ranked[:3]:
        bottleneck = _scored(_index_components(report, row["key"]))
        actions = _index_actions(report, row["key"], audience)
        gap = row["target"] - row["score"]
        line = (f"{row['key']} ({row['name']}) at {_score(row['score'])} "
                f"({row['label']}"
                + (f", {gap:.1f} points below its {row['target']:g} target"
                   if gap > 0 else ", already at target") + ")")
        if bottleneck:
            line += (f" — bottleneck {bottleneck[0]['name']} "
                     f"({bottleneck[0]['id']}) {_score(bottleneck[0]['score'])}")
        if actions:
            line += f". First move: {actions[0]}"
        lines.append(line)
    who = (f" for {AUDIENCE_LABEL[audience].lower()}" if audience else "")
    answer = (f"To improve {place}{who}, work in this order — weakest "
              f"indices first, because lifting them moves both Overall "
              f"(nine indices) and, where they are wellbeing indices, HWI "
              f"(six):\n- " + "\n- ".join(lines)
              + "\nProtect the strongest index while you do it; losing a "
                "gain is as costly as fixing a weakness.")
    return _respond(answer, ["report.indices", "report.recommendations"],
                    ["What should the government do first?",
                     "What can residents do themselves?",
                     f"Show me a case study for improving {ranked[0]['key']}."])


def _answer_compare(report, message, indices, compare_aggregate):
    place = _place(report)
    if compare_aggregate and len(indices) < 2:
        return _answer_overall(report, message, ask_diff=True)
    first, second = indices[0], indices[1]
    rows = []
    for ikey in (first, second):
        score = _index_score(report, ikey)
        bottleneck = _scored(_index_components(report, ikey))
        rows.append((ikey, score, bottleneck[0] if bottleneck else None))
    if any(score is None for _k, score, _b in rows):
        missing = [k for k, s, _b in rows if s is None]
        return _respond(
            f"I cannot compare {' and '.join(missing)} at {place}: "
            f"{', '.join(missing)} has no score in this report, and I "
            "will not fill the gap with a guess.",
            [f"report.indices.{k}" for k in (first, second)],
            _default_suggestions(report))
    (k1, s1, b1), (k2, s2, b2) = rows
    diff = round(abs(s1 - s2), 1)
    leader = k1 if s1 > s2 else k2 if s2 > s1 else None
    parts = [f"At {place}, {k1} ({INDEX_META[k1]['name']}) is "
             f"{_score(s1)} ({_label(s1, _index(report, k1).get('label'))}) "
             f"and {k2} ({INDEX_META[k2]['name']}) is {_score(s2)} "
             f"({_label(s2, _index(report, k2).get('label'))})."]
    parts.append(f"{leader} is ahead by {diff:g} points." if leader
                 else "They are exactly level.")
    for ikey, _s, bottleneck in rows:
        if bottleneck:
            parts.append(f"{ikey}'s bottleneck is {bottleneck['name']} "
                         f"({bottleneck['id']}) at "
                         f"{_score(bottleneck['score'])}.")
    membership = []
    for ikey in (k1, k2):
        membership.append(f"{ikey} is {'in' if ikey in HWI_INDICES else 'not in'} HWI")
    parts.append("For the aggregates: " + "; ".join(membership)
                 + " — both are in Overall.")
    return _respond(" ".join(parts),
                    [f"report.indices.{k1}", f"report.indices.{k2}"],
                    [f"Why is {k1 if s1 <= s2 else k2} lower?",
                     "What is the weakest index overall?",
                     "What is the difference between Overall and HWI?"])


# --------------------------------------------------------------------------
# Handlers: trends, coverage/sources, scenario/certificate, external
# --------------------------------------------------------------------------

def _series_stats(values, timestamps):
    points = [(timestamps[i] if i < len(timestamps) else None, _num(v))
              for i, v in enumerate(values)]
    points = [(t, v) for t, v in points if v is not None]
    if len(points) < 2:
        return None
    first, last = points[0], points[-1]
    head = [v for _t, v in points[:7]]
    tail = [v for _t, v in points[-7:]]
    return {"n": len(points), "first": first, "last": last,
            "delta": round(last[1] - first[1], 1),
            "recent_delta": round(sum(tail) / len(tail)
                                  - sum(head) / len(head), 1),
            "min": min(points, key=lambda p: p[1]),
            "max": max(points, key=lambda p: p[1])}


def _answer_trend(report, message, ikey, cid, aggregate):
    place = _place(report)
    history = _dict(report.get("history"))
    timestamps = _list(history.get("timestamps"))
    if aggregate == "hwi":
        label, values = "HWI", _list(_dict(history.get("hwi")).get("values"))
        grounded = ["report.history.hwi"]
    elif aggregate == "overall":
        label = "Overall"
        values = _list(_dict(history.get("overall")).get("values"))
        grounded = ["report.history.overall"]
    elif cid:
        label = f"{_component(report, cid)['name']} ({cid})"
        values = _list(_dict(_dict(history.get("components")).get(cid))
                       .get("values"))
        grounded = [f"report.history.components.{cid}"]
    elif ikey:
        label = f"{ikey} ({INDEX_META[ikey]['name']})"
        values = _list(_dict(_dict(history.get("indices")).get(ikey))
                       .get("values"))
        grounded = [f"report.history.indices.{ikey}"]
    else:
        label = "Overall"
        values = _list(_dict(history.get("overall")).get("values"))
        grounded = ["report.history.overall", "report.history.hwi"]
    stats = _series_stats(values, timestamps) if values else None
    if stats is None:
        current = None
        if ikey:
            current = _index_score(report, ikey)
        elif cid:
            current = _component(report, cid)["score"]
        elif aggregate == "hwi":
            current = _aggregate(report, "hwi")[1]
        else:
            current = _aggregate(report, "overall")[1]
        note = history.get("note")
        return _respond(
            f"This report does not contain a usable history series for "
            f"{label} at {place}, so I cannot describe a trend without "
            f"inventing one."
            + (f" The current score is {_score(current)}." if current is not None else "")
            + (f" History note: {note}" if note else
               " Re-run the analysis — the backend builds a 90-day history "
               "when the source data returns."),
            grounded + ["report.history.note"],
            _default_suggestions(report))
    delta = stats["delta"]
    direction = ("improved" if delta > 1 else
                 "worsened" if delta < -1 else "stayed broadly stable")
    parts = [f"Over the {stats['n']} scored days in this report's history "
             f"for {place} ({stats['first'][0]} to {stats['last'][0]}), "
             f"{label} {direction}: {_plain(stats['first'][1])} → "
             f"{_plain(stats['last'][1])} ({delta:+g} points)."]
    parts.append(f"The low was {_plain(stats['min'][1])} on "
                 f"{stats['min'][0]} and the high {_plain(stats['max'][1])} "
                 f"on {stats['max'][0]}. Comparing the first and last "
                 f"seven scored days, the average moved "
                 f"{stats['recent_delta']:+g} points.")
    if not ikey and not cid and not aggregate:
        hwi_values = _list(_dict(history.get("hwi")).get("values"))
        hwi_stats = _series_stats(hwi_values, timestamps) if hwi_values else None
        if hwi_stats:
            parts.append(f"HWI over the same window: "
                         f"{_plain(hwi_stats['first'][1])} → "
                         f"{_plain(hwi_stats['last'][1])} "
                         f"({hwi_stats['delta']:+g} points) — tracked "
                         "separately from Overall, as always.")
    if history.get("held_static_components"):
        parts.append("One honest caveat: only the dynamic components "
                     "(air quality, temperature, humidity, precipitation) "
                     "vary day to day in this history; the rest are held "
                     "at their current report score, so movement comes "
                     "from those dynamic inputs.")
    if history.get("source"):
        parts.append(f"History source: {history['source']}.")
    return _respond(" ".join(parts), grounded + ["report.history"],
                    ["What is the weakest index right now?",
                     "What warnings should I worry about?",
                     "What should be done first to improve this place?"])


def _answer_coverage(report, message, ikey, cid):
    place = _place(report)
    quality = _dict(report.get("data_quality"))
    parts, grounded = [], ["report.data_quality", "report.provenance"]
    cov = _num(quality.get("coverage_pct"))
    n_avail, n_total = quality.get("n_components_available"), \
        quality.get("n_components_total")
    if cov is not None:
        parts.append(f"Component coverage at {place} is {cov:g}%"
                     + (f" ({n_avail} of {n_total} canonical components "
                        "scored)" if n_avail is not None and n_total else "")
                     + ".")
    for key, title in (("overall", "Overall"), ("hwi", "HWI")):
        agg, score = _aggregate(report, key)
        agg_cov = _num(agg.get("weight_coverage_pct"))
        if agg_cov is not None:
            missing = [m for m in _list(agg.get("missing_indices")) if m]
            parts.append(f"{title} weight coverage is {agg_cov:g}%"
                         + (f" (Partial; missing {', '.join(missing)}, "
                            "weights renormalised over what is present)"
                            if agg_cov < 100 else " (full)") + ".")
    comps = _dict(report.get("components"))
    by_availability = {}
    fallback_rows = []
    for comp_id in comps:
        row = _component(report, comp_id)
        by_availability[row["availability"]] = \
            by_availability.get(row["availability"], 0) + 1
        source = str(row["value_source"] or "")
        if row["fallback"] or "fallback" in source or \
                row["availability"] == "proxy":
            fallback_rows.append(row)
    if by_availability:
        parts.append("Availability mix: " + ", ".join(
            f"{count} {name}" for name, count in
            sorted(by_availability.items())) + ".")
    if cid:
        row = _component(report, cid)
        grounded.append(f"report.components.{cid}")
        parts.append(
            f"For {row['name']} ({cid}) specifically: availability "
            f"{row['availability']}"
            + (f", value source {row['value_source']}" if row["value_source"] else "")
            + (f", actual date {row['actual_date']}" if row["actual_date"] else "")
            + (f", fallback {row['fallback']}" if row["fallback"] else
               ", no fallback recorded") + ".")
    elif ikey:
        grounded.append(f"report.indices.{ikey}")
        rows = _index_components(report, ikey)
        scored = [r for r in rows if r["score"] is not None]
        parts.append(f"{ikey} is computed from {len(scored)} of "
                     f"{len(rows)} components"
                     + ("; unscored: " + ", ".join(
                         f"{r['name']} ({r['id']})" for r in rows
                         if r["score"] is None) if len(scored) < len(rows)
                        else "") + ".")
    if fallback_rows and not cid:
        shown = "; ".join(
            f"{r['name']} ({r['id']}"
            + (f", {r['fallback']}" if r["fallback"] else
               f", {r['availability']}") + ")"
            for r in fallback_rows[:6])
        parts.append(f"Fallback/proxy-labelled components ({len(fallback_rows)}): "
                     f"{shown}. They are labelled with their real source "
                     "and date in the report — never presented as "
                     "selected-range primary data.")
    elif not fallback_rows:
        parts.append("No component in this report is labelled as a "
                     "fallback or proxy value.")
    extracted = [c for c in _list(quality.get("extracted_components")) if c]
    if extracted:
        parts.append(f"Extracted values conditioned "
                     f"{len(extracted)} component(s): "
                     f"{', '.join(extracted)}.")
    match = _dict(quality.get("extraction_match"))
    if match.get("detail"):
        detail = str(match["detail"]).rstrip()
        parts.append(f"Extraction match: {detail}"
                     + ("" if detail.endswith(".") else "."))
    sources = [str(s) for s in _list(_dict(report.get("provenance"))
                                     .get("data_sources")) if s]
    if sources:
        parts.append("Report data sources: " + "; ".join(sources) + ".")
    domain = _dict(report.get("domain"))
    if domain.get("warning"):
        parts.append(str(domain["warning"]))
    notes = [str(n) for n in _list(quality.get("notes")) if n]
    median = [n for n in notes if "median" in n.lower()]
    if median:
        parts.append("Reliability note from the report: " + median[0])
    if not parts:
        parts.append(f"This report for {place} carries no coverage or "
                     "provenance detail, so I cannot vouch for its data "
                     "quality beyond the scores themselves.")
    return _respond(" ".join(parts), grounded,
                    ["What is the weakest index overall?",
                     "What is the difference between Overall and HWI?",
                     "What warnings should I worry about?"])


def _find_certificate(payload, depth=0):
    if depth > 3 or not isinstance(payload, dict):
        return None
    for key, value in payload.items():
        low = str(key).lower()
        if any(word in low for word in ("certificate", "certification",
                                        "eligibility", "grade")):
            if isinstance(value, (str, int, float)) and str(value).strip():
                return f"{key}: {value}"
            if isinstance(value, dict) and value:
                bits = [f"{k}={v}" for k, v in value.items()
                        if isinstance(v, (str, int, float, bool))]
                if bits:
                    return f"{key} ({'; '.join(bits[:6])})"
        if isinstance(value, dict):
            found = _find_certificate(value, depth + 1)
            if found:
                return found
    return None


def _scenario_result(report, scenario, message):
    """(result dict or None, computed_here bool)."""
    candidate = scenario if isinstance(scenario, dict) and scenario else \
        _dict(report.get("scenario"))
    if candidate and (_dict(candidate.get("overall"))
                      or _dict(candidate.get("hwi"))
                      or _list(candidate.get("indices"))):
        return candidate, False
    description = ""
    changes = {}
    if candidate:
        description = str(candidate.get("description") or "")
        changes = _dict(candidate.get("changes"))
    if not description and re.search(
            r"\b(what if|scenario|simulate|suppose|imagine)\b",
            message.lower()):
        description = message
    if description or changes:
        try:
            from scenario import build_scenario_result
            index_defs = {k: {"name": v["name"], "components": v["components"]}
                          for k, v in INDEX_META.items()}
            result = build_scenario_result(
                report, description, changes, index_defs,
                OVERALL_WEIGHTS, HWI_WEIGHTS,
                lambda s: _label(s))
            return result, True
        except Exception:
            return None, False
    return None, False


def _answer_scenario(report, message, scenario, ask_certificate):
    place = _place(report)
    certificate = _find_certificate(scenario) or _find_certificate(report)
    result, computed = _scenario_result(report, scenario, message)
    parts, grounded = [], ["report.overall", "report.hwi"]
    if ask_certificate:
        if certificate:
            parts.append(f"The payload does carry certificate/grade "
                         f"information: {certificate}.")
            grounded.append("scenario.certificate")
        else:
            _o, overall = _aggregate(report, "overall")
            _h, hwi = _aggregate(report, "hwi")
            parts.append(
                f"There is no certificate, grade or eligibility decision "
                f"in this report for {place}, so I cannot confirm one — "
                f"anyone who did would be inventing a threshold. What the "
                f"report does say is {_aggregate_line(report, 'overall', 'Overall')} "
                f"and {_aggregate_line(report, 'hwi', 'HWI')}; the label "
                "bands are Perfect (81–100), Well managed (61–80), Needs "
                "improvement (41–60), Poor (21–40) and Harmful (0–20).")
    if result:
        grounded.append("scenario")
        overall, hwi = _dict(result.get("overall")), _dict(result.get("hwi"))
        if result.get("human_wellbeing_effect"):
            parts.append(str(result["human_wellbeing_effect"]))
        elif overall or hwi:
            parts.append(
                f"Under the scenario, Overall moves "
                f"{_plain(overall.get('baseline'))} → "
                f"{_plain(overall.get('scenario'))} "
                f"({_num(overall.get('delta')):+g} points) and HWI moves "
                f"{_plain(hwi.get('baseline'))} → "
                f"{_plain(hwi.get('scenario'))} "
                f"({_num(hwi.get('delta')):+g} points) at {place}."
                if _num(overall.get("delta")) is not None
                and _num(hwi.get("delta")) is not None else
                "The scenario result does not carry comparable "
                "Overall/HWI deltas.")
        moves = [r for r in _list(result.get("indices"))
                 if isinstance(r, dict) and _num(r.get("delta"))]
        if moves:
            moves.sort(key=lambda r: -abs(_num(r["delta"])))
            parts.append("Biggest index moves: " + "; ".join(
                f"{r['key']} {_plain(r.get('baseline'))} → "
                f"{_plain(r.get('scenario'))} ({_num(r['delta']):+g})"
                for r in moves[:3]) + ".")
        applied = [a for a in _list(result.get("applied_changes"))
                   if isinstance(a, dict)]
        if applied:
            parts.append("Applied assumption(s): " + "; ".join(
                f"{a.get('rule')} at {_num(a.get('magnitude_pct')):g}%"
                if _num(a.get("magnitude_pct")) is not None
                else str(a.get("rule")) for a in applied[:4]) + ".")
        unsupported = [str(u) for u in _list(result.get("unsupported")) if u]
        if unsupported:
            parts.append("Not applied: " + unsupported[0])
        parts.append("Remember this is an assumption-based planning "
                     "estimate with documented deltas, not a model "
                     "prediction or a measured outcome"
                     + (" — I computed it from your description using the "
                        "Scenario Lab rules." if computed else "."))
    elif not ask_certificate:
        parts.append(
            f"No computed scenario result was supplied for {place}, and "
            "your description did not match a documented Scenario Lab "
            "theme, so I have not invented an effect. Supported themes "
            "include green space, emissions, traffic, public transport, "
            "roads, healthcare, flood protection/drainage, water & "
            "sanitation, cooling, waste, housing upgrade and disaster "
            "preparedness — try e.g. “what if we increase green space "
            "by 20%?” or run it in the Scenario Lab and ask me to "
            "explain the result.")
    return _respond(" ".join(parts), grounded,
                    ["What if we increase green space by 20%?",
                     "What is the weakest index overall?",
                     "What should be done first to improve this place?"])


def _answer_external(report, message, ikey, cid, search_fn):
    place = _place(report)
    ranked = _ranked_indices(report)
    target = ikey or (_parent_indices(cid)[0] if cid and _parent_indices(cid)
                      else ranked[0]["key"] if ranked else None)
    if target is None:
        return _respond(
            f"I need a scored report for {place} before I can match "
            "external evidence to its actual bottleneck. Run the analysis "
            "first, then ask me for a case study.",
            ["report.indices"], _default_suggestions(report),
            method=METHOD_NO_REPORT)
    score = _index_score(report, target)
    bottleneck = _scored(_index_components(report, target))
    lead = (f"For {place}, the evidence that matters most is for "
            f"{target} ({INDEX_META[target]['name']})"
            + (f" at {_score(score)}" if score is not None else "")
            + (f", bottleneck {bottleneck[0]['name']} "
               f"({bottleneck[0]['id']}) at {_score(bottleneck[0]['score'])}"
               if bottleneck else "") + ".")
    try:
        from live_report import INDEX_TOPICS, live_search
        topic, keywords = INDEX_TOPICS.get(
            target, (INDEX_META[target]["name"], [target.lower()]))
        if cid:
            topic = f"{topic} {_component(report, cid)['name']}"
        search = (search_fn or live_search)(topic, keywords,
                                            random.Random(), want=3)
    except Exception as exc:  # search must degrade honestly, never 500
        search = {"results": [], "provider_errors": [type(exc).__name__]}
    results = [r for r in _list(_dict(search).get("results"))
               if isinstance(r, dict) and r.get("title") and r.get("url")]
    sources = [{"title": r["title"], "url": r["url"],
                "provider": r.get("provider"), "snippet": r.get("snippet")}
               for r in results[:3]]
    if not results:
        actions = _index_actions(report, target)
        fallback = (f" What the report itself recommends: {actions[0]}"
                    if actions else "")
        return _respond(
            lead + " I searched live just now, but no source passed the "
            "strict relevance gate for this topic, so I will not dress "
            "up an off-topic result as a case study." + fallback,
            [f"report.indices.{target}"], _default_suggestions(report),
            sources=[], method=METHOD_EXTERNAL)
    evidence = []
    for r in results[:3]:
        snippet = str(r.get("snippet") or "").strip()
        cite = f"[{r['title']}]({r['url']}) ({r.get('provider') or 'web'}, searched live)"
        evidence.append((f"{snippet} {cite}" if snippet else cite))
    actions = _index_actions(report, target)
    apply_line = (f" Applied here, the report's own first move for "
                  f"{target} is: {actions[0]}" if actions else "")
    answer = (lead + " Live evidence from this search:\n- "
              + "\n- ".join(evidence)
              + "\nThose claims are the sources', quoted from their "
                "fetched snippets — open the links for method and "
                "measured results; anything the snippet does not state, "
                "I have not filled in." + apply_line)
    return _respond(answer, [f"report.indices.{target}", "live_search"],
                    [f"What should the government do about {target}?",
                     "What is the weakest index overall?",
                     "How reliable is this data — any fallbacks?"],
                    sources=sources, method=METHOD_EXTERNAL)


# --------------------------------------------------------------------------
# Greeting / help / unknown / no-report
# --------------------------------------------------------------------------

def _answer_help(report, message, greeting):
    place = _place(report) if report else None
    scored = _has_scores(report)
    hello = _variant(message, ["Hello — ", "Hi there. ", ""])
    if scored:
        ranked = _ranked_indices(report)
        weakest = ranked[0] if ranked else None
        intro = (f"{hello}I explain the Lupus Cortex analysis for "
                 f"{place} in plain language: "
                 f"{_aggregate_line(report, 'overall', 'Overall')}, "
                 f"{_aggregate_line(report, 'hwi', 'HWI')}"
                 + (f", weakest index {weakest['key']} at "
                    f"{_score(weakest['score'])}" if weakest else "")
                 + ". Ask me anything about it — why a score is low, "
                   "what to fix first, who should do what, how it has "
                   "trended, where the data came from, or for a case "
                   "study from another city.")
        grounded = ["report.overall", "report.hwi", "report.indices"]
        method = METHOD_REPORT
    else:
        intro = (f"{hello}I explain a Lupus Cortex analysis in plain "
                 "language once one exists: Overall (all nine indices) "
                 "versus HWI (the six wellbeing indices), why an index "
                 "or component scored as it did, the weakest and "
                 "strongest areas, warnings, who should do what, "
                 "90-day trends, data coverage and fallbacks, scenarios "
                 "and case studies. I do not have a scored report yet — "
                 "select a place and run the analysis, then ask me "
                 "about the result.")
        grounded, method = [], METHOD_NO_REPORT
    return _respond(intro, grounded,
                    ["Why is the weakest index so low?",
                     "What is the difference between Overall and HWI?",
                     "What should the government do first?",
                     "Show me a case study for our weakest area."],
                    method=method)


def _answer_no_scores(report, message):
    place = _place(report) if report else "the selected place"
    detail = ""
    if report:
        notes = [str(n) for n in
                 _list(_dict(report.get("data_quality")).get("notes")) if n]
        summary = _dict(report.get("analysis")).get("summary")
        detail = (" The report I was given says: "
                  + (str(summary) if summary else notes[0] if notes else
                     "scores are unavailable")
                  + ("." if not str(summary or (notes[0] if notes else ""))
                     .endswith(".") else "")) if summary or notes else ""
    return _respond(
        f"I do not have scored results for {place} yet, so I cannot "
        f"answer that with real numbers — and I will not invent any."
        f"{detail} Run the analysis for the place (extraction first if "
        "you have not), then ask me again and I will answer from the "
        "actual report: Overall versus HWI, weakest and strongest "
        "indices, warnings, actions by audience, trends and data "
        "coverage.",
        ["report.data_quality"] if report else [],
        ["What can you explain once I have a report?",
         "What is the difference between Overall and HWI?"],
        method=METHOD_NO_REPORT)


def _answer_unknown(report, message):
    place = _place(report)
    ranked = _ranked_indices(report)
    weakest = ranked[0] if ranked else None
    return _respond(
        f"I cannot answer that from the analysis report for {place} — "
        "it only contains this place's component values, nine index "
        "scores, Overall (nine indices), HWI (six wellbeing indices), "
        "warnings, recommendations, history and data provenance, and I "
        "will not guess beyond it. If it is about another place, run "
        "the analysis there and ask me again; if you want outside "
        "evidence, ask me for a case study or research and I will "
        "search live and cite it."
        + (f" Meanwhile, the most useful question here is probably why "
           f"{weakest['key']} is weakest at {_score(weakest['score'])}."
           if weakest else ""),
        ["report.indices"],
        _default_suggestions(report))


# --------------------------------------------------------------------------
# Router
# --------------------------------------------------------------------------

_GREETING = re.compile(
    r"^\s*(hi|hello|hey|good (morning|afternoon|evening)|assalamu alaikum|"
    r"salam|thanks|thank you|ok|okay)\b[!. ]*$", re.I)
_HELP = re.compile(
    r"\b(help|what can you do|what do you do|how do you work|"
    r"what can i ask|your capabilities|who are you)\b", re.I)
_EXTERNAL = re.compile(
    r"\b(case stud\w*|other cit\w*|another cit\w*|elsewhere|research|"
    r"studies|study|evidence|literature|best practice|external|"
    r"what have .* done|how did .* (solve|fix|improve)|examples? from|"
    r"real[- ]world example|global example|find (me )?(a )?source|"
    r"cite|citation)\b", re.I)
_SCENARIO = re.compile(
    r"\b(scenario|what if|simulate|simulation|suppose|imagine if)\b", re.I)
_CERTIFICATE = re.compile(
    r"\b(certificate|certification|certified|eligib\w*|grade|grading)\b", re.I)
_COMPARE = re.compile(
    r"\b(compare|comparison|versus|vs\.?|difference between|differ|"
    r"better than|worse than|higher than|lower than)\b", re.I)
_AGGREGATE = re.compile(
    r"\b(overall|hwi|human wellbeing|human well-being|wellbeing index|"
    r"well-being index|total score)\b", re.I)
_TREND = re.compile(
    r"\b(trend|trending|history|historical|over time|last 90 days|"
    r"past 90 days|90[- ]day|improv\w+ over|worsen\w+ over|changed|"
    r"getting better|getting worse|recently)\b", re.I)
_COVERAGE = re.compile(
    r"\b(coverage|data quality|where did .* (data|value|score) come from|"
    r"data source|sources? of (the )?data|fallback|fall back|"
    r"actual date|extracted|extraction|median[- ]conditioned|"
    r"how reliable|reliab\w*|trust|missing data|partial|"
    r"study area|out of (the )?area)\b", re.I)
_WARNINGS = re.compile(
    r"\b(warning|warnings|risk|risks|danger\w*|urgent|critical|"
    r"concern|concerns|biggest problem|main problem|problems?|"
    r"needs? attention|worry|worried)\b", re.I)
_WEAKEST = re.compile(
    r"\b(weakest|worst|lowest|poorest|dragging|drag(s)? .* down|"
    r"hurt\w* .* most|harm\w* .* most|biggest drag|"
    r"needs? (the )?most (improvement|attention|work)|"
    r"most improvement)\b", re.I)
_STRONGEST = re.compile(
    r"\b(strongest|best|highest|top[- ]performing|doing (the )?best)\b", re.I)
_RANK = re.compile(r"\b(rank|ranking|all (the )?(indices|indexes|scores)|"
                   r"list (the )?(indices|indexes))\b", re.I)
_ACTIONS = re.compile(
    r"\b(what should|what can|recommend\w*|action|actions|steps?|"
    r"do (first|next|about)|fix|address|tackle|intervention|"
    r"responsib\w*|who should)\b", re.I)
_IMPROVE = re.compile(
    r"\b(improve|improvement|raise (the )?score|increase (the )?score|"
    r"what next|next steps?|priorities|priority|plan|"
    r"make .* better|get better)\b", re.I)
_WHY = re.compile(
    r"\b(why|how come|reason|because|explain|what does .* mean|"
    r"meaning of|interpret\w*)\b", re.I)
_SUMMARY = re.compile(
    r"\b(summary|summarise|summarize|overview|how is .* doing|"
    r"how (good|bad) is|tell me about|describe|results?|"
    r"how does .* (look|score))\b", re.I)
_PRONOUN = re.compile(
    r"\b(it|that|this|they|them|those|there|its|their)\b", re.I)
_FOLLOW_UP = re.compile(
    r"^\s*(and|what about|how about|what if|so|then|also)\b", re.I)


def _previous_intent(text):
    """Coarse intent of the previous user turn, for follow-ups like
    'and what about UHVI?' (new entity, same question)."""
    low = text.lower()
    if _EXTERNAL.search(low):
        return "external"
    if _TREND.search(low):
        return "trend"
    if _COVERAGE.search(low):
        return "coverage"
    if _ACTIONS.search(low) or _IMPROVE.search(low):
        return "actions"
    if _WARNINGS.search(low):
        return "warnings"
    if _COMPARE.search(low):
        return "compare"
    return None


def answer_chat(message, history=None, report=None, scenario=None,
                search_fn=None):
    """Answer one free-text question about an analysis report.

    ``history`` is the prior conversation ([{role|type, content}]),
    capped to the last 12 messages / 2000 chars each; pronouns and
    follow-ups ("why is it low?", "and for citizens?") resolve against
    it. ``report`` is the /api/analyze dict; ``scenario`` an optional
    Scenario Lab result (or {description, changes}). Returns
    {answer, sources, grounded_in, suggestions, method}.
    """
    text = str(message or "").strip()[:4000]
    report = report if isinstance(report, dict) else {}
    scenario = scenario if isinstance(scenario, dict) else None
    history = _normalise_history(history)
    if not text:
        return _answer_help(report, text, greeting=False)
    low = text.lower()

    if _GREETING.match(text) or _HELP.search(low):
        return _answer_help(report, text, greeting=bool(_GREETING.match(text)))
    if not _has_scores(report):
        return _answer_no_scores(report, text)

    indices, components = _detect_entities(text)
    audience = _detect_audience(text)
    ctx = _history_context(history)
    pronoun = bool(_PRONOUN.search(low))
    follow_up_marker = bool(_FOLLOW_UP.search(low))
    follow_up = follow_up_marker or len(text.split()) <= 6

    # Conversational context: inherit the entity/audience the user is
    # clearly still talking about, unless this turn names its own or
    # asks a fresh ranking/summary question.
    ranking = bool(_WEAKEST.search(low) or _STRONGEST.search(low)
                   or _RANK.search(low))
    if not indices and not components and not ranking:
        if pronoun or audience or follow_up_marker or _ACTIONS.search(low) \
                or _IMPROVE.search(low) or _WHY.search(low) \
                or _TREND.search(low) or _EXTERNAL.search(low) \
                or _COVERAGE.search(low):
            if ctx["entity"]:
                kind, key = ctx["entity"]
                if kind == "component":
                    components = [key]
                else:
                    indices = [key]
    if audience is None and pronoun and ctx["audience"]:
        audience = ctx["audience"]

    # "and what about UHVI?" — new entity, previous question's intent.
    inherited = _previous_intent(ctx["last_user_text"]) \
        if follow_up and ctx["last_user_text"] else None

    ikey = indices[0] if indices else None
    cid = components[0] if components else None
    aggregate = None
    if re.search(r"\b(hwi|human wellbeing|human well-being)\b", low):
        aggregate = "hwi"
    elif re.search(r"\boverall\b", low):
        aggregate = "overall"

    # 1. External evidence — the only path that searches.
    if _EXTERNAL.search(low) or inherited == "external" and (ikey or cid):
        return _answer_external(report, text, ikey, cid, search_fn)
    # 2. Scenario / certificate.
    if _SCENARIO.search(low) or _CERTIFICATE.search(low):
        return _answer_scenario(report, text, scenario,
                                ask_certificate=bool(_CERTIFICATE.search(low)))
    # 3. Compare two indices, or Overall vs HWI.
    if _COMPARE.search(low) or inherited == "compare" and len(indices) >= 2:
        if len(indices) >= 2:
            return _answer_compare(report, text, indices, False)
        if _AGGREGATE.search(low):
            return _answer_overall(report, text, ask_diff=True)
        if ikey and aggregate:
            return _answer_overall(report, text, ask_diff=True)
    if len(indices) >= 2 and _WHY.search(low):
        return _answer_compare(report, text, indices, False)
    # 4. Trends / history.
    if _TREND.search(low) or inherited == "trend" and (ikey or cid):
        return _answer_trend(report, text, ikey, cid,
                             aggregate if not ikey and not cid else None)
    # 5. Coverage / sources / fallback / reliability.
    if _COVERAGE.search(low) or inherited == "coverage" and (ikey or cid):
        return _answer_coverage(report, text, ikey, cid)
    # 6. Weakest / strongest / ranking (combined with actions if asked).
    if ranking:
        want_weakest = not (_STRONGEST.search(low)
                            and not _WEAKEST.search(low))
        scope_components = bool(re.search(
            r"\b(component|components|factor|factors|indicator|indicators)\b",
            low)) and not re.search(r"\b(index|indices|indexes|area)\b", low)
        result = _answer_ranking(
            report, text, want_weakest, scope_components,
            full=bool(_RANK.search(low) and not _WEAKEST.search(low)
                      and not _STRONGEST.search(low)))
        if _ACTIONS.search(low) or _IMPROVE.search(low) or audience:
            ranked = _ranked_indices(report)
            if ranked and not scope_components:
                target = ranked[0]["key"] if want_weakest else ranked[-1]["key"]
                actions = _answer_actions(report, text, target, audience)
                result["answer"] += "\n" + actions["answer"]
                result["grounded_in"] = sorted(
                    set(result["grounded_in"] + actions["grounded_in"]))
        return result
    # 7. Warnings / needs / risks.
    if _WARNINGS.search(low) or inherited == "warnings" and ikey:
        result = _answer_warnings(report, text, ikey, cid)
        if _ACTIONS.search(low) or audience:
            actions = _answer_actions(report, text, ikey, audience)
            result["answer"] += "\n" + actions["answer"]
        return result
    # 8. Actions by audience / improve / what next.
    if _ACTIONS.search(low) or _IMPROVE.search(low) or audience \
            or inherited == "actions" and (ikey or audience):
        if ikey or audience or _IMPROVE.search(low) or _ACTIONS.search(low):
            result = _answer_improve(report, text, ikey, audience) \
                if _IMPROVE.search(low) and not audience \
                else _answer_actions(report, text, ikey, audience)
            if _WHY.search(low) and ikey:
                why = _answer_index(report, ikey, text)
                result["answer"] = why["answer"] + "\n" + result["answer"]
                result["grounded_in"] = sorted(
                    set(result["grounded_in"] + why["grounded_in"]))
            return result
    # 9. Overall / HWI explain + difference.
    if _AGGREGATE.search(low):
        return _answer_overall(
            report, text,
            ask_diff=bool(re.search(r"\b(diff|difference|versus|vs|why|"
                                    r"higher|lower|not equal|same)\b", low)))
    # 10. Index / component score + why low/high.
    if cid and not ikey:
        return _answer_component(report, cid, text)
    if ikey:
        return _answer_index(report, ikey, text)
    if cid:
        return _answer_component(report, cid, text)
    # 11. General summary of the place.
    if _SUMMARY.search(low) or _WHY.search(low):
        return _answer_overall(report, text, ask_diff=False)
    # 12. Honest redirect.
    return _answer_unknown(report, text)
