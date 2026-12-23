"""Use Case / Scenario Lab logic.

Parses a planner's scenario description (plus any structured changes)
into documented, assumption-based component-score deltas, then
recomputes the nine indices, Overall (all 9) and HWI (only AQHI,
UHVI, GEAI, WSII, HAI, SCI) with the scoring v2.1 weights.

Honesty rules:
- Deltas are assumption-based planning estimates, NOT model
  predictions. Every applied rule is named with its assumed size.
- A described change with no documented rule is reported as
  unsupported, never invented.
- Missing component scores stay missing; indices renormalise over
  available components, aggregates over available indices.
"""
from __future__ import annotations

import re

# (rule id, keywords, default magnitude %, component deltas per 1% )
# Delta points = coefficient * magnitude, capped per component.
RULES = [
    ("green_space", ["green space", "green-space", "park", "tree", "plantation",
                     "afforestation", "vegetation", "forest", "garden"],
     10.0, {"C11": 0.6, "C12": 0.5, "C26": 0.6, "C08": 0.2, "C01": 0.1, "C02": 0.1}),
    ("emission_reduction", ["emission", "pollution control", "brick kiln",
                            "industrial pollution", "clean air", "air quality improvement"],
     20.0, {"C01": 0.7, "C02": 0.7, "C03": 0.6, "C04": 0.4, "C05": 0.6, "C06": 0.5, "C07": 0.4}),
    ("traffic_reduction", ["traffic reduction", "car-free", "car free", "congestion charge",
                           "reduce traffic", "less traffic", "vehicle restriction"],
     20.0, {"C01": 0.4, "C02": 0.4, "C03": 0.4, "C06": 0.4, "C23": 0.2}),
    ("public_transport", ["public transport", "bus rapid", "metro", "bus service",
                          "transit", "railway station"],
     25.0, {"C24": 0.6, "C23": 0.2, "C01": 0.1, "C03": 0.1}),
    ("road_improvement", ["road widening", "new road", "road improvement", "footpath",
                          "cycle lane", "pedestrian"],
     20.0, {"C23": 0.6, "C24": 0.2}),
    ("healthcare", ["hospital", "clinic", "healthcare", "health centre", "health center",
                    "medical"],
     30.0, {"C25": 0.6, "C27": 0.25}),
    ("flood_protection", ["flood", "embankment", "drainage", "waterlogging",
                          "stormwater", "levee"],
     30.0, {"C19": 0.6, "C30a": 0.25, "C30b": 0.25, "C18": 0.15}),
    ("water_sanitation", ["water supply", "sanitation", "drinking water", "sewerage",
                          "water treatment"],
     25.0, {"C18": 0.6, "C17": 0.2}),
    ("cooling", ["cooling centre", "cooling center", "shade", "cool roof",
                 "heat action", "heatwave plan"],
     25.0, {"C08": 0.4, "C09": 0.35, "C10": 0.1}),
    ("waste_management", ["waste management", "garbage", "landfill", "recycling",
                          "solid waste"],
     25.0, {"C22": 0.3, "C01": 0.15, "C02": 0.15}),
    ("housing_upgrade", ["housing upgrade", "slum upgrading", "affordable housing",
                         "settlement upgrading"],
     25.0, {"C21": 0.35, "C22": 0.35, "C13": 0.3, "C28": 0.15}),
    ("disaster_preparedness", ["early warning", "disaster preparedness", "evacuation",
                               "emergency response", "shelter"],
     25.0, {"C30a": 0.5, "C30b": 0.5, "C29a": 0.3, "C29b": 0.3}),
]

STRUCTURED_KEYS = {
    "green_space_change_pct": "green_space",
    "emission_change_pct": "emission_reduction",  # negative = reduction
    "traffic_change_pct": "traffic_reduction",    # negative = reduction
    "public_transport_change_pct": "public_transport",
    "healthcare_change_pct": "healthcare",
    "flood_protection_change_pct": "flood_protection",
}

NEGATIVE_WORDS = ["reduce", "reduction", "decrease", "cut ", "less", "lower", "remove", "ban"]
MAX_COMPONENT_DELTA = 25.0


def _pct_near(text: str, keyword: str) -> float | None:
    """First percentage within 60 chars either side of the keyword."""
    idx = text.find(keyword)
    if idx < 0:
        return None
    window = text[max(0, idx - 60): idx + len(keyword) + 60]
    m = re.search(r"(\d+(?:\.\d+)?)\s*%", window)
    return float(m.group(1)) if m else None


def parse_scenario(description: str, changes: dict | None) -> tuple[list, list]:
    """Return (applied, unsupported): applied = [{rule, magnitude_pct,
    source, component_deltas}], unsupported = [str]."""
    text = (description or "").lower()
    applied, seen = [], set()
    rules = {r[0]: r for r in RULES}

    for key, value in (changes or {}).items():
        rule_id = STRUCTURED_KEYS.get(key)
        try:
            magnitude = abs(float(value))
        except (TypeError, ValueError):
            magnitude = None
        if rule_id and magnitude:
            applied.append(_apply(rules[rule_id], magnitude, f"structured change {key}"))
            seen.add(rule_id)
        elif value not in (None, 0, ""):
            applied_unsupported = f"{key}={value} (no documented delta rule)"
            applied.append({"rule": None, "unsupported": applied_unsupported})

    for rule_id, keywords, default_pct, _coeffs in RULES:
        if rule_id in seen:
            continue
        hit = next((k for k in keywords if k in text), None)
        if not hit:
            continue
        pct = _pct_near(text, hit)
        assumed = pct is None
        magnitude = default_pct if assumed else min(pct, 100.0)
        applied.append(_apply(rules[rule_id], magnitude,
                              f"description mentions '{hit}'"
                              + (f"; no size given, assumed {default_pct:g}%"
                                 if assumed else f" ({magnitude:g}%)")))
        seen.add(rule_id)

    unsupported = [a.pop("unsupported") for a in applied if a.get("rule") is None]
    applied = [a for a in applied if a.get("rule")]
    if description and not applied:
        unsupported.append(
            "No documented delta rule matched the description, so no "
            "scenario change was applied. Supported themes: green space, "
            "emissions, traffic, public transport, roads, healthcare, "
            "flood protection/drainage, water & sanitation, cooling, "
            "waste, housing upgrade, disaster preparedness. Add a size "
            "like 'increase green space by 20%' for a sized estimate.")
    return applied, unsupported


def _apply(rule, magnitude_pct: float, source: str) -> dict:
    rule_id, _kw, _default, coeffs = rule
    deltas = {cid: round(max(-MAX_COMPONENT_DELTA,
                              min(MAX_COMPONENT_DELTA, coeff * magnitude_pct)), 1)
              for cid, coeff in coeffs.items()}
    return {"rule": rule_id, "magnitude_pct": magnitude_pct,
            "source": source, "component_deltas": deltas}


def _weighted(scores: dict, weights: dict) -> tuple[float | None, float]:
    wsum = wtot = 0.0
    for key, w in weights.items():
        s = scores.get(key)
        if s is not None:
            wsum += w * s
            wtot += w
    total = sum(weights.values())
    cov = round(100 * wtot / total, 1) if total else 0.0
    return (round(wsum / wtot, 1) if wtot else None), cov


def build_scenario_result(baseline: dict, description: str,
                          changes: dict | None, index_defs: dict,
                          overall_weights: dict, hwi_weights: dict,
                          score_label) -> dict:
    """Baseline report -> scenario comparison using v2.1 logic."""
    applied, unsupported = parse_scenario(description, changes)
    total_delta: dict[str, float] = {}
    for item in applied:
        for cid, delta in item["component_deltas"].items():
            total_delta[cid] = round(total_delta.get(cid, 0.0) + delta, 1)

    comps = baseline.get("components") or {}
    scenario_comp_scores, component_changes = {}, []
    for cid, comp in comps.items():
        base = comp.get("score") if isinstance(comp, dict) else None
        if base is None:
            scenario_comp_scores[cid] = None
            continue
        delta = total_delta.get(cid, 0.0)
        # Diminishing returns near the 100 ceiling / 0 floor.
        adjusted = delta * ((100 - base) / 100 if delta > 0 else base / 100)
        new = round(max(0.0, min(100.0, base + adjusted)), 1)
        scenario_comp_scores[cid] = new
        if delta:
            component_changes.append({
                "id": cid, "name": comp.get("name", cid),
                "baseline_score": base, "scenario_score": new,
                "delta": round(new - base, 1)})

    def index_scores(comp_scores):
        out = {}
        for ikey, idef in index_defs.items():
            vals = [comp_scores.get(cid) for cid in idef["components"]]
            vals = [v for v in vals if v is not None]
            out[ikey] = round(sum(vals) / len(vals), 1) if vals else None
        return out

    base_idx = {k: (v or {}).get("score")
                for k, v in (baseline.get("indices") or {}).items()}
    scen_idx = index_scores(scenario_comp_scores)
    # Keep baseline index scores exactly as reported (detail mean);
    # scenario uses the same mean-of-components rule on adjusted scores.
    base_overall, base_ov_cov = _weighted(base_idx, overall_weights)
    scen_overall, scen_ov_cov = _weighted(scen_idx, overall_weights)
    base_hwi, base_hwi_cov = _weighted(base_idx, hwi_weights)
    scen_hwi, scen_hwi_cov = _weighted(scen_idx, hwi_weights)

    def agg(base, scen, cov):
        return {"baseline": base, "scenario": scen,
                "delta": (round(scen - base, 1)
                          if base is not None and scen is not None else None),
                "baseline_label": score_label(base),
                "scenario_label": score_label(scen),
                "weight_coverage_pct": cov}

    index_rows = []
    for ikey, idef in index_defs.items():
        b, s = base_idx.get(ikey), scen_idx.get(ikey)
        index_rows.append({
            "key": ikey, "name": idef["name"],
            "in_hwi": ikey in hwi_weights,
            "baseline": b, "scenario": s,
            "delta": round(s - b, 1) if b is not None and s is not None else None,
            "baseline_label": score_label(b), "scenario_label": score_label(s)})

    name = (baseline.get("location") or {}).get("name", "the selected place")
    if applied and scen_hwi is not None and base_hwi is not None:
        direction = ("improve" if scen_hwi > base_hwi else
                     "worsen" if scen_hwi < base_hwi else "stay unchanged")
        effect = (f"Under the stated assumptions, human wellbeing (HWI, six "
                  f"indices) at {name} would {direction} from {base_hwi} "
                  f"({score_label(base_hwi)}) to {scen_hwi} "
                  f"({score_label(scen_hwi)}), and Overall (all nine "
                  f"indices) from {base_overall} to {scen_overall}. "
                  f"These are assumption-based planning estimates, not "
                  f"model predictions.")
    elif applied:
        effect = ("Scenario changes were applied to component scores, but "
                  "baseline index scores are unavailable, so no wellbeing "
                  "effect can be stated.")
    else:
        effect = ("No documented scenario change could be applied, so the "
                  "result below is the baseline analysis only. See the "
                  "unsupported note for supported scenario themes.")

    return {
        "description": description or "",
        "applied_changes": applied,
        "unsupported": unsupported,
        "component_changes": sorted(component_changes,
                                    key=lambda c: -abs(c["delta"])),
        "indices": index_rows,
        "overall": agg(base_overall, scen_overall, scen_ov_cov),
        "hwi": agg(base_hwi, scen_hwi, scen_hwi_cov),
        "human_wellbeing_effect": effect,
        "measurements": (
            f"Baseline Overall {base_overall}, HWI {base_hwi}; scenario "
            f"Overall {scen_overall}, HWI {scen_hwi}; "
            f"{len(applied)} documented change(s) applied, "
            f"{len(component_changes)} component score(s) adjusted."),
        "assumptions": [
            "Linear, capped component-score response to each documented change; diminishing returns near 0/100.",
            "Index = mean of available component scores; Overall = all 9 indices, HWI = AQHI/UHVI/GEAI/WSII/HAI/SCI only (scoring v2.1 weights, renormalised when an index is missing).",
            "Assumption-based planning estimate, not a model prediction or a measured outcome.",
        ],
        "recommendations": baseline.get("recommendations") or {},
        "warnings": baseline.get("warnings") or [],
    }
