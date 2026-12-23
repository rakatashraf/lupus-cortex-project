"""Live natural-language analysis report (2026-12-23, perf pass same day).

Perf (measured 2026-12-23): the old path ran 19 searches upfront (9 index
+ 9 case-study + 1 plan), providers SEQUENTIALLY inside each search with a
12 s fetch timeout; Crossref alone took ~8 s (sometimes the full 12 s
timeout), so one strict-relevance search could take 15 s+ and the full
report ~25-48 s. Now: providers race in parallel with short timeouts and
first-good-wins, the dashboard asks for ONE index at a time when its tab
opens (only_index), and an index's section + case-study searches run
concurrently. Randomisation (query frame, provider order, result pool)
and the strict relevance gate are unchanged; nothing is cached.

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
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED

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


# Short per-provider timeouts + a hard per-search deadline. A slow provider
# (Crossref measured ~8 s, timeouts at the old 12 s) must never hold a tab
# hostage when faster providers already returned on-topic results.
PROVIDER_TIMEOUT_S = 4.0
SEARCH_DEADLINE_S = 5.0


def _fetch(url, timeout=PROVIDER_TIMEOUT_S):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(400_000).decode("utf-8", "ignore")


def _clean(text):
    text = re.sub(r"<[^>]+>", " ", text or "")
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def _search_ddg(query, timeout=PROVIDER_TIMEOUT_S):
    body = _fetch("https://lite.duckduckgo.com/lite/?q=" + urllib.parse.quote(query), timeout)
    out = []
    for m in re.finditer(r'<a[^>]+href="([^"]+)"[^>]*class=[\'"]result-link[\'"][^>]*>(.*?)</a>(.*?)</tr>', body, re.S):
        url = html.unescape(m.group(1))
        if "uddg=" in url:
            url = urllib.parse.unquote(url.split("uddg=", 1)[1].split("&")[0])
        snippet = _clean(re.sub(r"<[^>]+>", " ", m.group(3)))[:400]
        out.append({"title": _clean(m.group(2)), "url": url, "snippet": snippet, "provider": "DuckDuckGo"})
    return out


def _search_wikipedia(query, timeout=PROVIDER_TIMEOUT_S):
    import json
    q = urllib.parse.quote(query)
    data = json.loads(_fetch(f"https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch={q}&format=json&srlimit=6", timeout))
    return [{"title": s["title"], "url": "https://en.wikipedia.org/wiki/" + urllib.parse.quote(s["title"].replace(" ", "_")),
             "snippet": _clean(s.get("snippet", ""))[:400], "provider": "Wikipedia"}
            for s in data.get("query", {}).get("search", [])]


def _search_crossref(query, timeout=PROVIDER_TIMEOUT_S):
    import json
    q = urllib.parse.quote(query)
    data = json.loads(_fetch(f"https://api.crossref.org/works?query={q}&rows=6&select=title,URL,abstract,published", timeout))
    out = []
    for it in data.get("message", {}).get("items", []):
        title = (it.get("title") or [""])[0]
        if title:
            out.append({"title": title, "url": it.get("URL", ""),
                        "snippet": _clean(it.get("abstract", ""))[:400], "provider": "Crossref"})
    return out


def _search_bing(query, timeout=PROVIDER_TIMEOUT_S):
    body = _fetch("https://www.bing.com/search?q=" + urllib.parse.quote(query), timeout)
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
    """Randomised live search: shuffled frame + provider order each run.

    Providers race in parallel (short timeouts); first-good wins: stop as
    soon as >=2*want on-topic results are in, or >=want from >=2 providers,
    or the deadline passes. Stragglers are abandoned (their socket timeout
    bounds them) instead of serialising behind the slowest provider."""
    started = time.time()
    query = rng.choice(QUERY_FRAMES).format(topic=topic)
    providers = PROVIDERS[:]
    rng.shuffle(providers)
    results, errors = [], []
    ex = ThreadPoolExecutor(max_workers=len(providers))
    try:
        fut_fn = {ex.submit(fn, query): fn for fn in providers}
        pending = set(fut_fn)
        done_providers = 0
        while pending:
            remaining = SEARCH_DEADLINE_S - (time.time() - started)
            if remaining <= 0:
                errors.append("deadline: " + ",".join(fut_fn[f].__name__ for f in pending))
                break
            finished, pending = wait(pending, timeout=remaining,
                                     return_when=FIRST_COMPLETED)
            if not finished:
                errors.append("deadline: " + ",".join(fut_fn[f].__name__ for f in pending))
                break
            for fut in finished:
                done_providers += 1
                try:
                    got = [r for r in fut.result()
                           if r["title"] and r["url"].startswith("http")]
                    results.extend(r for r in got if _on_topic(r, keywords))
                except Exception as e:  # provider down/slow -> disclosed
                    errors.append(f"{fut_fn[fut].__name__}: {type(e).__name__}")
            if len(results) >= want * 2:
                break
            if len(results) >= want and done_providers >= 2:
                break
    finally:
        ex.shutdown(wait=False, cancel_futures=True)
    # Dedupe, relevance-rank, then randomise among the relevant top set so
    # repeat runs surface different (still on-topic) sources.
    seen, uniq = set(), []
    for r in sorted(results, key=lambda r: -_relevant(r, keywords)):
        if r["url"] not in seen:
            seen.add(r["url"]); uniq.append(r)
    # Pool: best 2 per provider (first-good-wins would otherwise let the
    # fastest provider fill every slot), then shuffle for run-to-run variety.
    pool, per_provider = [], {}
    for r in uniq:
        if per_provider.get(r["provider"], 0) < 2:
            pool.append(r); per_provider[r["provider"]] = per_provider.get(r["provider"], 0) + 1
        if len(pool) >= want + 3:
            break
    if len(pool) < want:
        pool = uniq[:want]
    rng.shuffle(pool)
    return {"query": query, "results": pool[:want], "provider_errors": errors,
            "elapsed_ms": round((time.time() - started) * 1000)}


def _cite(r):
    return f"[{r['title']}]({r['url']}) ({r['provider']}, searched live)"


def _section_skeleton(ikey, idx, comps, place, rng):
    """Everything derivable from the model scores alone — no search.
    The dashboard renders this immediately; live evidence fills in after."""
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
    warnings = (idx.get("detail") or {}).get("warnings") or []
    return {
        "index": ikey, "name": idx.get("name"), "score": score, "label": label,
        "components": scored, "best": best, "worst": worst,
        "narrative": " ".join(lines),
        "warnings": [w.get("message") for w in warnings if w.get("message")],
        "suggestions": [s for s in ((idx.get("detail") or {}).get("interventions") or {}).values() for s in (s or [])][:4],
        "search": None,
    }


def _index_section(ikey, idx, comps, place, rng):
    topic, keywords = INDEX_TOPICS.get(ikey, (ikey, [ikey.lower()]))
    section = _section_skeleton(ikey, idx, comps, place, rng)
    search = live_search(topic, keywords, rng)
    evidence = [f"Live evidence: {r['snippet']} {_cite(r)}"
                for r in search["results"][:2] if r["snippet"]]
    if evidence:
        section["narrative"] = section["narrative"] + " " + " ".join(evidence)
    section["search"] = search
    return section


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


def _stakeholders(weakest):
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
    return stakeholders


def build_live_report(report, seed=None, only_index=None):
    """report: model /api/analyze report dict. Returns fresh narrative.

    only_index=None  -> full report (all indices; kept for compatibility,
                        the dashboard no longer calls it upfront).
    only_index='AQHI'-> that index's section + case study only (2 searches,
                        run concurrently). This is the on-demand tab path.
    only_index='HWI' -> summary + stakeholder master plan only (1 search);
                        ranking/stakeholders come from the scores, no
                        per-index searches."""
    started = time.time()
    rng = random.Random(seed if seed is not None else (time.time_ns() ^ uuid.uuid4().int))
    place = (report.get("location") or {}).get("name") or "the selected place"
    indices = report.get("indices") or {}
    comps = report.get("components") or {}
    keys = [k for k in INDEX_TOPICS if k in indices] or list(indices)
    # Score-only skeletons for every index are instant; they drive the
    # ranking, summary and stakeholder plan without any searching.
    skeletons = {k: _section_skeleton(k, indices[k], comps, place,
                                      random.Random(rng.getrandbits(64)))
                 for k in keys}
    ranked = sorted([s for s in skeletons.values() if s["score"] is not None],
                    key=lambda s: s["score"])
    weakest, strongest = ranked[:3], ranked[-3:]
    hwi = report.get("hwi") or {}
    overall = report.get("overall") or {}
    base = {
        "kind": "live_natural_language_report",
        "generated_at_unix": time.time(), "seed": seed,
        "place": place, "location": report.get("location"),
        "scoring_version": report.get("scoring_version") or (hwi.get("version")),
        "hwi": {"score": hwi.get("score"), "label": hwi.get("label"),
                "weight_coverage_pct": hwi.get("weight_coverage_pct"),
                "missing_indices": hwi.get("missing_indices")},
        "overall": {"score": overall.get("score", report.get("overall_score")),
                "label": overall.get("label"),
                "weight_coverage_pct": overall.get("weight_coverage_pct"),
                "missing_indices": overall.get("missing_indices")},
        "summary": (f"{place} scores Overall {overall.get('score', report.get('overall_score'))}/100 "
                    f"({overall.get('label')}, all 9 indices) and HWI {hwi.get('score')}/100 "
                    f"({hwi.get('label')}, 6 wellbeing indices). "
                    "Weakest: " + ", ".join(s["index"] + " " + str(s["score"]) for s in weakest) + ". "
                    "Strongest: " + ", ".join(s["index"] + " " + str(s["score"]) for s in strongest) + ". "
                    "Every external claim below was searched live for this run and cited; "
                    "re-running searches again and may surface different sources."),
        "method": "Randomised live web search per index, on demand when its tab "
                  "opens (DuckDuckGo/Wikipedia/Crossref/Bing raced in parallel, "
                  "shuffled provider order and query phrasing, strict relevance "
                  "filter). No report text is cached in browser or backend; "
                  "scores come only from the model report.",
    }

    def plan():
        search = live_search(
            "urban planning wellbeing environment master plan "
            + " ".join(s["index"] for s in weakest),
            ["urban", "planning", "wellbeing", "environment"],
            random.Random(rng.getrandbits(64)))
        return {"stakeholders": _stakeholders(weakest), "search": search}

    if only_index == "HWI":
        base.update({"only_index": "HWI", "index_by_index": [],
                     "master_plan": plan(), "global_case_studies": []})
    elif only_index:
        if only_index not in indices:
            raise ValueError(f"index {only_index!r} not in report")
        # Section evidence + case study are independent searches: run both
        # at once, so the tab waits for the slower of two, not their sum.
        with ThreadPoolExecutor(max_workers=2) as ex:
            f_sec = ex.submit(_index_section, only_index, indices[only_index],
                              comps, place, random.Random(rng.getrandbits(64)))
            f_case = ex.submit(_case_study, skeletons[only_index], place,
                               random.Random(rng.getrandbits(64)))
            section, case = f_sec.result(), f_case.result()
        base.update({"only_index": only_index, "index_by_index": [section],
                     "master_plan": None, "global_case_studies": [case]})
    else:
        with ThreadPoolExecutor(max_workers=6) as ex:
            f_secs = {k: ex.submit(_index_section, k, indices[k], comps, place,
                                   random.Random(rng.getrandbits(64))) for k in keys}
            f_cases = {k: ex.submit(_case_study, skeletons[k], place,
                                    random.Random(rng.getrandbits(64))) for k in keys}
            f_plan = ex.submit(plan)
            sections = [f_secs[k].result() for k in keys]
            cases = [f_cases[k].result() for k in keys]
            master = f_plan.result()
        base.update({"only_index": None, "index_by_index": sections,
                     "master_plan": master, "global_case_studies": cases})
    base["elapsed_ms"] = round((time.time() - started) * 1000)
    return base
