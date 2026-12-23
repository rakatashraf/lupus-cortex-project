"""Live natural-language analysis report (2026-12-23).

Structure follows the notebook Section 19 final analysis (index-by-index
breakdown, strategic master plan, global case studies), but every
external claim is searched from the internet at analysis time: queries
are randomised per run (phrasing, provider order, result selection),
sources are fetched live and cited with links, and nothing is cached
or canned. Scores/components come only from the model report passed in.
Case-study fields are filled only from fetched snippets; when a source
does not state a field, the report says so instead of inventing it.
"""
from __future__ import annotations

import html
import random
import re
import time
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

UA = {"User-Agent": "LupusCortex/2.0 live-report research"}

INDEX_TOPICS = {
    "AQHI": ("air quality PM2.5 PM10 NO2 health", ["pm2.5", "air pollution", "particulate", "no2", "air quality", "pm10", "ozone", "emissions"]),
    "UHVI": ("urban heat island vulnerability cooling", ["heat", "urban heat", "cooling", "temperature", "heat island", "shade"]),
    "GEAI": ("urban green space NDVI accessibility biodiversity", ["green space", "ndvi", "vegetation", "biodiversity", "urban green", "trees", "park"]),
    "WSII": ("water security precipitation soil moisture flood drought", ["water", "flood", "drought", "precipitation", "rainfall", "soil moisture"]),
    "TAI": ("public transport accessibility road density planning", ["transport", "accessibility", "transit", "road", "bus", "mobility"]),
    "HAI": ("hospital healthcare accessibility planning", ["hospital", "healthcare", "accessibility", "health", "clinic", "medical"]),
    "CRI": ("climate resilience disaster readiness flood", ["resilience", "disaster", "flood", "climate", "adaptation", "risk"]),
    "SCI": ("social vulnerability population density urban planning", ["vulnerability", "population", "urban", "social", "density", "inequality"]),
    "DRI": ("disaster readiness early warning preparedness", ["disaster", "preparedness", "early warning", "readiness", "emergency", "evacuation"]),
}
QUERY_FRAMES = [
    "{topic} case study city results",
    "{topic} intervention evidence outcomes",
    "how cities improved {topic} planning",
    "{topic} policy programme measured impact",
    "{topic} best practice municipal action",
    "{topic} research findings recommendations",
]
OPENERS = [
    "At {place}, {index} scores {score}/100 ({label}).",
    "For {place}, the {index} result is {score}/100, which reads as {label}.",
    "{index} at {place} comes in at {score}/100 ({label}).",
    "The {index} picture for {place} is {score}/100 — {label}.",
]


def _fetch(url, timeout=12):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(400_000).decode("utf-8", "ignore")


def _clean(text):
    text = re.sub(r"<[^>]+>", " ", text or "")
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def _search_ddg(query):
    body = _fetch("https://lite.duckduckgo.com/lite/?q=" + urllib.parse.quote(query))
    out = []
    for m in re.finditer(r'<a[^>]+href="([^"]+)"[^>]*class=[\'"]result-link[\'"][^>]*>(.*?)</a>(.*?)</tr>', body, re.S):
        url = html.unescape(m.group(1))
        if "uddg=" in url:
            url = urllib.parse.unquote(url.split("uddg=", 1)[1].split("&")[0])
        snippet = _clean(re.sub(r"<[^>]+>", " ", m.group(3)))[:400]
        out.append({"title": _clean(m.group(2)), "url": url, "snippet": snippet, "provider": "DuckDuckGo"})
    return out


def _search_wikipedia(query):
    import json
    q = urllib.parse.quote(query)
    data = json.loads(_fetch(f"https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch={q}&format=json&srlimit=6"))
    return [{"title": s["title"], "url": "https://en.wikipedia.org/wiki/" + urllib.parse.quote(s["title"].replace(" ", "_")),
             "snippet": _clean(s.get("snippet", ""))[:400], "provider": "Wikipedia"}
            for s in data.get("query", {}).get("search", [])]


def _search_crossref(query):
    import json
    q = urllib.parse.quote(query)
    data = json.loads(_fetch(f"https://api.crossref.org/works?query={q}&rows=6&select=title,URL,abstract,published"))
    out = []
    for it in data.get("message", {}).get("items", []):
        title = (it.get("title") or [""])[0]
        if title:
            out.append({"title": title, "url": it.get("URL", ""),
                        "snippet": _clean(it.get("abstract", ""))[:400], "provider": "Crossref"})
    return out


def _search_bing(query):
    body = _fetch("https://www.bing.com/search?q=" + urllib.parse.quote(query))
    out = []
    for m in re.finditer(r'<li class="b_algo".*?<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>(.*?)</a>.*?<p[^>]*>(.*?)</p>', body, re.S):
        out.append({"title": _clean(m.group(2)), "url": html.unescape(m.group(1)),
                    "snippet": _clean(m.group(3))[:400], "provider": "Bing"})
    return out


PROVIDERS = [_search_ddg, _search_wikipedia, _search_crossref, _search_bing]


# Titles naming a specific disease/condition are off-topic for every index
# (e.g. a Parkinson's page mentioning air pollution once). Air-quality
# respiratory terms (asthma, respiratory) stay allowed for AQHI/HAI.
OFF_TOPIC_TITLE = (
    "parkinson", "alzheimer", "dementia", "diabetes", "cancer", "covid",
    "influenza", "malaria", "dengue", "hiv/aids", "tuberculosis",
    "hepatitis", "stroke", "autism", "schizophrenia", "epilepsy",
    "multiple sclerosis", "arthritis", "obesity", "depression",
)


def _relevant(result, keywords):
    text = (result["title"] + " " + result["snippet"]).lower()
    return sum(1 for k in keywords if k in text)


def _on_topic(result, keywords):
    """Strict gate: >=2 distinct topic keywords, at least one in the title
    or the first keyword (core term) present, and no off-topic title."""
    title = result["title"].lower()
    if any(term in title for term in OFF_TOPIC_TITLE):
        return False
    hits = _relevant(result, keywords)
    if hits < 2:
        return False
    return any(k in title for k in keywords) or (keywords and keywords[0] in
                                                 (title + " " + result["snippet"].lower()))


def live_search(topic, keywords, rng, want=3):
    """Randomised live search: shuffled frame + provider order each run."""
    query = rng.choice(QUERY_FRAMES).format(topic=topic)
    providers = PROVIDERS[:]
    rng.shuffle(providers)
    results, errors = [], []
    for fn in providers:
        if len(results) >= want * 2:
            break
        try:
            got = [r for r in fn(query) if r["title"] and r["url"].startswith("http")]
            got = [r for r in got if _on_topic(r, keywords)]
            results.extend(got)
        except Exception as e:  # provider down -> next, disclosed
            errors.append(f"{fn.__name__}: {type(e).__name__}")
    # Dedupe, relevance-rank, then randomise among the relevant top set so
    # repeat runs surface different (still on-topic) sources.
    seen, uniq = set(), []
    for r in sorted(results, key=lambda r: -_relevant(r, keywords)):
        if r["url"] not in seen:
            seen.add(r["url"]); uniq.append(r)
    pool = uniq[: max(want, min(len(uniq), want + 3))]
    rng.shuffle(pool)
    return {"query": query, "results": pool[:want], "provider_errors": errors}


def _cite(r):
    return f"[{r['title']}]({r['url']}) ({r['provider']}, searched live)"


def _index_section(ikey, idx, comps, place, rng):
    topic, keywords = INDEX_TOPICS.get(ikey, (ikey, [ikey.lower()]))
    search = live_search(topic, keywords, rng)
    scored = [c for c in (idx.get("detail") or {}).get("components", []) if c.get("score") is not None]
    if not scored:
        scored = [{"id": cid, "name": comps.get(cid, {}).get("name", cid),
                   "score": comps.get(cid, {}).get("score"), "value": comps.get(cid, {}).get("value"),
                   "unit": comps.get(cid, {}).get("unit")} for cid in idx.get("components", [])]
        scored = [c for c in scored if c.get("score") is not None]
    scored.sort(key=lambda c: c["score"])
    worst, best = (scored[0] if scored else None), (scored[-1] if scored else None)
    score, label = idx.get("score"), idx.get("label") or "Unavailable"
    lines = [rng.choice(OPENERS).format(place=place, index=ikey, score=score, label=label)]
    if worst and best and worst is not best:
        lines.append(f"The strongest component is {best.get('name')} ({best['score']}/100); "
                     f"the bottleneck is {worst.get('name')} ({worst['score']}/100"
                     + (f", value {worst.get('value')} {worst.get('unit') or ''}".rstrip() if worst.get("value") is not None else "")
                     + "), so improvement effort belongs there first.")
    for r in search["results"][:2]:
        if r["snippet"]:
            lines.append(f"Live evidence: {r['snippet']} {_cite(r)}")
    warnings = (idx.get("detail") or {}).get("warnings") or []
    warn_text = [w.get("message") for w in warnings if w.get("message")]
    return {
        "index": ikey, "name": idx.get("name"), "score": score, "label": label,
        "components": scored, "best": best, "worst": worst,
        "narrative": " ".join(lines), "warnings": warn_text,
        "suggestions": [s for s in ((idx.get("detail") or {}).get("interventions") or {}).values() for s in (s or [])][:4],
        "search": search,
    }


def _case_study(section, place, rng):
    topic, keywords = INDEX_TOPICS.get(section["index"], (section["index"], []))
    search = live_search(topic + " case study", keywords, rng, want=3)
    pick = search["results"][0] if search["results"] else None
    worst = section.get("worst") or {}
    if not pick:
        return {"index": section["index"], "matched_bottleneck": worst.get("name"),
                "source": None, "note": "No relevant live source returned this run; no case study invented.",
                "search": search}
    return {
        "index": section["index"], "matched_bottleneck": worst.get("name"),
        "title": pick["title"], "url": pick["url"], "provider": pick["provider"],
        "exact_problem": pick["snippet"] or "Source snippet does not state the problem in the fetched text.",
        "how_detected": "As described in the linked source; open it for method detail.",
        "how_planned": f"Apply the source's approach to {worst.get('name') or section['index']} at {place}, adapted to local authority and budget.",
        "timeline": "Not stated in fetched snippet — see source.",
        "measurable_result": "Not stated in fetched snippet — see source; no result invented here.",
        "search": search,
    }


def build_live_report(report, seed=None):
    """report: model /api/analyze report dict. Returns fresh narrative."""
    rng = random.Random(seed if seed is not None else (time.time_ns() ^ uuid.uuid4().int))
    place = (report.get("location") or {}).get("name") or "the selected place"
    indices = report.get("indices") or {}
    comps = report.get("components") or {}
    keys = [k for k in INDEX_TOPICS if k in indices] or list(indices)
    with ThreadPoolExecutor(max_workers=5) as ex:
        sections = list(ex.map(lambda k: _index_section(k, indices[k], comps, place, rng), keys))
    ranked = sorted([s for s in sections if s["score"] is not None], key=lambda s: s["score"])
    weakest, strongest = ranked[:3], ranked[-3:]
    hwi = report.get("hwi") or {}
    plan_search = live_search("urban planning wellbeing environment master plan " + " ".join(s["index"] for s in weakest),
                              ["urban", "planning", "wellbeing", "environment"], rng)
    stakeholders = []
    for who, horizon in [("Government authorities", "Short-term (0-12 months)"),
                         ("Government authorities", "Long-term (1-5+ years)"),
                         ("Industries & operators", "Short-term (0-12 months)"),
                         ("Industries & operators", "Long-term (1-5+ years)"),
                         ("Individuals & citizens", "Short-term (0-12 months)"),
                         ("Individuals & citizens", "Long-term (1-5+ years)")]:
        focus = weakest[len(stakeholders) % len(weakest)] if weakest else None
        stakeholders.append({
            "stakeholder": who, "horizon": horizon,
            "what": (f"Address {focus['index']} ({focus['score']}/100), bottleneck "
                     f"{(focus.get('worst') or {}).get('name')}" if focus else "Maintain current performance"),
            "how": (focus["suggestions"][0] if focus and focus["suggestions"]
                    else "See index-wise suggestions and cited live sources."),
        })
    with ThreadPoolExecutor(max_workers=5) as ex:
        cases = list(ex.map(lambda s: _case_study(s, place, rng), sections))
    return {
        "kind": "live_natural_language_report",
        "generated_at_unix": time.time(), "seed": seed,
        "place": place, "location": report.get("location"),
        "scoring_version": report.get("scoring_version") or (hwi.get("version")),
        "hwi": {"score": hwi.get("score"), "label": hwi.get("label"),
                "weight_coverage_pct": hwi.get("weight_coverage_pct"),
                "missing_indices": hwi.get("missing_indices")},
        "summary": (f"{place} scores HWI {hwi.get('score')}/100 ({hwi.get('label')}). "
                    "Weakest: " + ", ".join(s["index"] + " " + str(s["score"]) for s in weakest) + ". "
                    "Strongest: " + ", ".join(s["index"] + " " + str(s["score"]) for s in strongest) + ". "
                    "Every external claim below was searched live for this run and cited; "
                    "re-running searches again and may surface different sources."),
        "index_by_index": sections,
        "master_plan": {"stakeholders": stakeholders, "search": plan_search},
        "global_case_studies": cases,
        "method": "Randomised live web search per index (DuckDuckGo/Wikipedia/Crossref/Bing, "
                  "shuffled provider order and query phrasing, relevance-filtered). No report "
                  "text is cached in browser or backend; scores come only from the model report.",
    }
