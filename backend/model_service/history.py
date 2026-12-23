"""Lupus Cortex — Historical Trends (90-day daily history for reports).

Replaces the schema-v3 skeleton ``history={"trend": None, "anomalies": []}``
with a real daily series in the shape the frontend expects::

    history = {
        "timestamps": ["YYYY-MM-DD", ...],          # 90 days, ascending
        "indices":    {KEY: {"values": [score|None, ...]}, ...},   # 9 indices
        "hwi":        {"values": [...]},   # 6 wellbeing indices, v2.1 weights
        "overall":    {"values": [...]},   # all 9 indices, v2.1 weights
        "components": {CID: {"values": [score|None, ...],
                             "held_static": bool}, ...},  # 30 canonical
        "source": str, "note": str,
        "dynamic_components": [...],       # varied day to day from source data
        "held_static_components": [...],   # held at the current report score
        "unavailable_components": [...],   # dynamic but no source data returned
        "range": {"start": ..., "end": ..., "days": 90, ...},
        "trend": None, "anomalies": [],    # legacy skeleton keys, kept
    }

Method (honest by construction, nothing fabricated):

- Window: 90 consecutive days ending at the analysis date, capped at
  today (a future analysis date ends the window today, disclosed in
  ``range``/``note``). Timestamps are location-local calendar days
  (Open-Meteo ``timezone=auto`` on both calls so the two sources align).
- Dynamic components come from two no-key Open-Meteo calls made
  server-side in parallel, each with an ~8 s timeout:
    * archive-api.open-meteo.com/v1/archive — hourly temperature_2m
      (C09) and relative_humidity_2m (C10) averaged per day, daily
      precipitation_sum (C15, already a daily total in mm/day);
    * air-quality-api.open-meteo.com/v1/air-quality — hourly pm2_5,
      pm10, nitrogen_dioxide, ozone, sulphur_dioxide, carbon_monoxide
      (C01-C06) averaged per day; C06 converted µg/m³ -> mg/m³ (/1000)
      to match the component unit.
  Daily values are scored with the report's existing component scoring
  (``_score`` / ``CANONICAL_META`` / fixed-reference rows, injected by
  the caller so this module has no circular import and stays testable).
- Every other canonical component has no daily source here, so it is
  held at its current report score for all 90 days and labelled
  ``held_static``. Index/Overall/HWI movement therefore comes only
  from the dynamic components; the note says so.
- Per day, an index is the mean of its available component scores
  (INDEX_DEFS), Overall is the weighted mean of all 9 indices
  (OVERALL_WEIGHTS) and HWI the weighted mean of the 6 wellbeing
  indices (HWI_WEIGHTS), each renormalized over the indices available
  that day — Overall and HWI are never set equal.
- Failure degrades honestly: if one source fails, its components are
  null for the window and the note names the failure; if no dynamic
  data returns at all, the history is empty (all series empty) with a
  note — never filled with invented values. Days a source has no data
  for (e.g. the ERA5 archive lagging the most recent days) are null.
- Latency is bounded: the two fetches run in parallel with an ~8 s
  timeout each, and fetched payloads are cached in-process per
  lat/lon/window (1 h on success, 60 s on failure). Only payloads are
  cached, not the assembled history, so held-static scores always
  reflect the current report.
"""
from __future__ import annotations

import json
import math
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as _FuturesTimeoutError
from datetime import date, datetime, timedelta, timezone

HISTORY_DAYS = 90
DEFAULT_TIMEOUT_S = 8.0

# Dynamic components and their Open-Meteo variables.
AQ_COMPONENT_VARS = {  # air-quality hourly variable -> daily mean
    "C01": "pm2_5",
    "C02": "pm10",
    "C03": "nitrogen_dioxide",
    "C04": "ozone",
    "C05": "sulphur_dioxide",
    "C06": "carbon_monoxide",  # µg/m³ from the API; component unit is mg/m³
}
ARCHIVE_HOURLY_VARS = {  # archive hourly variable -> daily mean
    "C09": "temperature_2m",
    "C10": "relative_humidity_2m",
}
ARCHIVE_DAILY_VARS = {  # archive daily variable -> value as-is (daily total)
    "C15": "precipitation_sum",
}
DYNAMIC_COMPONENTS = ["C01", "C02", "C03", "C04", "C05", "C06",
                      "C09", "C10", "C15"]

SOURCE = ("Open-Meteo archive (temperature/humidity/precipitation) + "
          "Open-Meteo air quality (CAMS); held-static components at "
          "their current report score")

_CACHE_TTL_OK_S = 3600.0     # both sources returned data
_CACHE_TTL_FAIL_S = 60.0     # any failure: retry soon, don't pin an outage
_CACHE_MAX_ENTRIES = 64
_cache: dict = {}
_cache_lock = threading.Lock()


def clear_cache() -> None:
    """Drop the in-process payload cache (tests, manual refresh)."""
    with _cache_lock:
        _cache.clear()


def _as_float(x) -> float | None:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def _parse_day(value) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    s = str(value or "").strip()[:10]
    try:
        return datetime.strptime(s, "%Y-%m-%d").date()
    except ValueError:
        return None


def history_range(analysis_date, today: date | None = None,
                  days: int = HISTORY_DAYS) -> tuple[date, date, date, bool]:
    """(start, end, requested_end, capped): `days` consecutive days
    ending at the analysis date, capped at today. An unparseable
    analysis date ends the window today."""
    today = today or datetime.now(timezone.utc).date()
    requested = _parse_day(analysis_date) or today
    end = min(requested, today)
    start = end - timedelta(days=max(1, days) - 1)
    return start, end, requested, end != requested


def archive_url(lat: float, lon: float, start: date, end: date) -> str:
    query = urllib.parse.urlencode({
        "latitude": lat, "longitude": lon,
        "start_date": start.isoformat(), "end_date": end.isoformat(),
        "hourly": ",".join(ARCHIVE_HOURLY_VARS.values()),
        "daily": ",".join(ARCHIVE_DAILY_VARS.values()),
        "timezone": "auto",
    })
    return "https://archive-api.open-meteo.com/v1/archive?" + query


def air_quality_url(lat: float, lon: float, start: date, end: date) -> str:
    query = urllib.parse.urlencode({
        "latitude": lat, "longitude": lon,
        "start_date": start.isoformat(), "end_date": end.isoformat(),
        "hourly": ",".join(AQ_COMPONENT_VARS.values()),
        # timezone=auto (as on the archive call) so daily means are
        # location-local days and line up with the archive series.
        "timezone": "auto",
    })
    return "https://air-quality-api.open-meteo.com/v1/air-quality?" + query


def _fetch_json(url: str, timeout: float) -> dict:
    """GET JSON or raise. Open-Meteo error payloads raise with reason."""
    req = urllib.request.Request(
        url, headers={"Accept": "application/json",
                      "User-Agent": "LupusCortex-model-service/4.0"})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        data = json.loads(res.read().decode("utf-8", "replace"))
    if not isinstance(data, dict):
        raise ValueError("response was not a JSON object")
    if data.get("error"):
        raise ValueError(str(data.get("reason") or "Open-Meteo error"))
    return data


def _daily_means(hourly: dict, var: str) -> dict:
    """{YYYY-MM-DD: mean} over the valid hours of one hourly variable."""
    times = hourly.get("time") or []
    series = hourly.get(var) or []
    totals: dict = {}
    counts: dict = {}
    for t, v in zip(times, series):
        fv = _as_float(v)
        if fv is None:
            continue
        day = str(t)[:10]
        if _parse_day(day) is None:
            continue
        totals[day] = totals.get(day, 0.0) + fv
        counts[day] = counts.get(day, 0) + 1
    return {day: totals[day] / counts[day] for day in totals}


def daily_component_values(archive_payload, aq_payload,
                           start: date, end: date) -> dict:
    """Raw daily values per dynamic component: {cid: {YYYY-MM-DD: value}}.

    Values are in component units (C06 already converted µg/m³ ->
    mg/m³; C15 is the daily precipitation total in mm/day). Only days
    inside [start, end] are kept; missing days are simply absent.
    """
    lo, hi = start.isoformat(), end.isoformat()

    def _windowed(day_values: dict) -> dict:
        return {d: v for d, v in day_values.items() if lo <= d <= hi}

    out: dict = {cid: {} for cid in DYNAMIC_COMPONENTS}
    if isinstance(aq_payload, dict):
        hourly = aq_payload.get("hourly") or {}
        for cid, var in AQ_COMPONENT_VARS.items():
            values = _windowed(_daily_means(hourly, var))
            if cid == "C06":
                values = {d: v / 1000.0 for d, v in values.items()}
            out[cid] = values
    if isinstance(archive_payload, dict):
        hourly = archive_payload.get("hourly") or {}
        for cid, var in ARCHIVE_HOURLY_VARS.items():
            out[cid] = _windowed(_daily_means(hourly, var))
        daily = archive_payload.get("daily") or {}
        for cid, var in ARCHIVE_DAILY_VARS.items():
            values = {}
            for t, v in zip(daily.get("time") or [], daily.get(var) or []):
                fv = _as_float(v)
                day = str(t)[:10]
                if fv is not None and _parse_day(day) is not None:
                    values[day] = fv
            out[cid] = _windowed(values)
    return out


def _fetch_payloads(lat: float, lon: float, start: date, end: date,
                    timeout: float, fetch_fn, use_cache: bool):
    """Fetch both sources in parallel.

    Returns (archive_payload|None, aq_payload|None, errors) where
    errors maps "archive"/"air_quality" to a failure string or None.
    A payload with no usable hourly/daily block counts as a failure.
    """
    key = (round(float(lat), 3), round(float(lon), 3),
           start.isoformat(), end.isoformat())
    if use_cache:
        with _cache_lock:
            entry = _cache.get(key)
        if entry is not None:
            stored_at, archive, aq, errors = entry
            ttl = (_CACHE_TTL_OK_S if archive is not None and aq is not None
                   else _CACHE_TTL_FAIL_S)
            if time.time() - stored_at <= ttl:
                return archive, aq, dict(errors)

    fetch = fetch_fn or _fetch_json
    urls = {"archive": archive_url(lat, lon, start, end),
            "air_quality": air_quality_url(lat, lon, start, end)}
    payloads: dict = {}
    errors: dict = {}
    pool = ThreadPoolExecutor(max_workers=2)
    try:
        futures = {name: pool.submit(fetch, url, timeout)
                   for name, url in urls.items()}
        for name, fut in futures.items():
            try:
                # The fetch itself is timeout-bounded; the small grace
                # only covers a stuck resolver so analysis stays bounded.
                payloads[name] = fut.result(timeout=timeout + 2.0)
                errors[name] = None
            except _FuturesTimeoutError:
                payloads[name] = None
                errors[name] = f"timed out after {timeout:.0f}s"
            except Exception as e:  # noqa: BLE001 - degrade, never sink report
                payloads[name] = None
                errors[name] = f"{type(e).__name__}: {e}"
    finally:
        pool.shutdown(wait=False, cancel_futures=True)

    archive, aq = payloads.get("archive"), payloads.get("air_quality")
    if archive is not None and not (
            isinstance(archive, dict)
            and (archive.get("hourly") or archive.get("daily"))):
        archive, errors["archive"] = None, "no hourly/daily data in response"
    if aq is not None and not (isinstance(aq, dict) and aq.get("hourly")):
        aq, errors["air_quality"] = None, "no hourly data in response"

    if use_cache:
        with _cache_lock:
            _cache[key] = (time.time(), archive, aq, dict(errors))
            while len(_cache) > _CACHE_MAX_ENTRIES:
                oldest = min(_cache, key=lambda k: _cache[k][0])
                del _cache[oldest]
    return archive, aq, errors


def empty_history(note: str, range_info: dict, canonical_components,
                  index_keys, held_static_components) -> dict:
    """Frontend-shaped history with every series empty (honest failure)."""
    return {
        "timestamps": [],
        "indices": {k: {"values": []} for k in index_keys},
        "hwi": {"values": []},
        "overall": {"values": []},
        "components": {cid: {"values": [],
                             "held_static": cid in held_static_components}
                       for cid in canonical_components},
        "source": SOURCE,
        "note": note,
        "dynamic_components": [],
        "held_static_components": list(held_static_components),
        "unavailable_components": list(DYNAMIC_COMPONENTS),
        "range": range_info,
        "timezone": "auto",
        "trend": None,
        "anomalies": [],
    }


def _weighted_mean(weights: dict, day_scores: dict) -> float | None:
    """Weighted mean renormalized over the indices available that day."""
    wsum = wtot = 0.0
    for key, weight in weights.items():
        score = day_scores.get(key)
        if score is not None:
            wsum += weight * score
            wtot += weight
    return round(wsum / wtot, 1) if wtot else None


def build_history(lat: float, lon: float, analysis_date, current_scores: dict,
                  score_fn, canonical_meta: dict, refs: dict,
                  index_defs: dict, overall_weights: dict, hwi_weights: dict,
                  canonical_components, *, today: date | None = None,
                  days: int = HISTORY_DAYS,
                  timeout: float = DEFAULT_TIMEOUT_S,
                  fetch_fn=None, use_cache: bool = True) -> dict:
    """Build the 90-day history dict for one report.

    ``current_scores`` maps canonical component id -> current report
    score (or None); held-static components repeat it every day.
    ``score_fn(value, direction, ref_row, cid=cid)`` is the report's
    existing component scoring; ``canonical_meta``/``refs``/
    ``index_defs``/weights are the report's own tables, injected so
    history scoring can never drift from report scoring.
    ``fetch_fn(url, timeout) -> dict`` is injectable for tests.
    """
    start, end, requested, capped = history_range(analysis_date, today, days)
    range_info = {"start": start.isoformat(), "end": end.isoformat(),
                  "days": days, "requested_end": requested.isoformat(),
                  "capped_to_today": capped}
    held_static = [cid for cid in canonical_components
                   if cid not in DYNAMIC_COMPONENTS]

    archive, aq, errors = _fetch_payloads(
        lat, lon, start, end, timeout, fetch_fn, use_cache)
    raw = daily_component_values(archive, aq, start, end)
    dynamic = [cid for cid in DYNAMIC_COMPONENTS if raw.get(cid)]
    unavailable = [cid for cid in DYNAMIC_COMPONENTS if cid not in dynamic]

    if not dynamic:
        detail = "; ".join(f"{name} fetch failed ({err})"
                           for name, err in errors.items() if err)
        note = ("Historical trends unavailable: Open-Meteo returned no "
                f"daily data for {start.isoformat()}..{end.isoformat()}"
                + (f" ({detail})" if detail else "")
                + ". No history was fabricated; retry when the source "
                  "is reachable.")
        return empty_history(note, range_info, canonical_components,
                             list(index_defs), held_static)

    timestamps = [(start + timedelta(days=i)).isoformat()
                  for i in range(days)]

    # Component score series. Dynamic: scored daily values (null where
    # the source has no data that day). Held-static: the current
    # report score repeated, labelled — it does not vary historically.
    components: dict = {}
    held_without_score = []
    for cid in canonical_components:
        if cid in DYNAMIC_COMPONENTS:
            _name, _unit, direction = canonical_meta.get(
                cid, (cid, "", "context_dependent"))
            ref = (refs or {}).get(cid)
            values = []
            for day in timestamps:
                value = raw.get(cid, {}).get(day)
                score = None
                if value is not None:
                    try:
                        score = score_fn(value, direction, ref, cid=cid)
                    except Exception:  # noqa: BLE001 - one day, not the series
                        score = None
                    score = _as_float(score)
                    score = (round(max(0.0, min(100.0, score)), 1)
                             if score is not None else None)
                values.append(score)
            components[cid] = {"values": values, "held_static": False}
        else:
            score = _as_float((current_scores or {}).get(cid))
            score = (round(max(0.0, min(100.0, score)), 1)
                     if score is not None else None)
            if score is None:
                held_without_score.append(cid)
            components[cid] = {"values": [score] * days,
                               "held_static": True}

    # Per-day indices (mean of available component scores), then the
    # two v2.1 aggregates renormalized separately. Overall (9 indices)
    # and HWI (6 wellbeing indices) are never set equal.
    indices: dict = {key: {"values": []} for key in index_defs}
    hwi_values, overall_values = [], []
    for i in range(days):
        day_index_scores = {}
        for key, idef in index_defs.items():
            scores = [components[cid]["values"][i]
                      for cid in idef.get("components", [])
                      if cid in components
                      and components[cid]["values"][i] is not None]
            score = round(sum(scores) / len(scores), 1) if scores else None
            day_index_scores[key] = score
            indices[key]["values"].append(score)
        overall_values.append(_weighted_mean(overall_weights,
                                             day_index_scores))
        hwi_values.append(_weighted_mean(hwi_weights, day_index_scores))

    note_parts = [
        f"{days}-day daily history {start.isoformat()}..{end.isoformat()} "
        "(location-local days). Dynamic components "
        f"({', '.join(dynamic)}) are Open-Meteo daily means scored with "
        "the report's component scoring (C06 converted µg/m³ to mg/m³; "
        "C15 is the daily precipitation total). All other components "
        "are held_static at their current report score for every day "
        "and do not vary historically, so index/Overall/HWI movement "
        "comes only from the dynamic components. Days with no source "
        "data are null, never filled; the archive (ERA5) typically "
        "lags a few days, so the most recent days may be null for "
        "C09/C10/C15.",
    ]
    if capped:
        note_parts.append(
            f"Analysis date {requested.isoformat()} is after today; "
            f"the window ends today ({end.isoformat()}).")
    for name, cids in (("archive", ["C09", "C10", "C15"]),
                       ("air_quality", ["C01", "C02", "C03", "C04",
                                        "C05", "C06"])):
        if errors.get(name):
            note_parts.append(
                f"The Open-Meteo {name.replace('_', '-')} fetch failed "
                f"({errors[name]}); {', '.join(cids)} are null in this "
                "history.")
        elif any(cid in unavailable for cid in cids):
            missing = [cid for cid in cids if cid in unavailable]
            note_parts.append(
                f"Open-Meteo returned no data for {', '.join(missing)} "
                "in this window; those series are null.")
    if held_without_score:
        note_parts.append(
            f"{len(held_without_score)} held-static component(s) "
            f"({', '.join(held_without_score)}) have no current report "
            "score and are null throughout.")

    return {
        "timestamps": timestamps,
        "indices": indices,
        "hwi": {"values": hwi_values},
        "overall": {"values": overall_values},
        "components": components,
        "source": SOURCE,
        "note": " ".join(note_parts),
        "dynamic_components": dynamic,
        "held_static_components": held_static,
        "unavailable_components": unavailable,
        "range": range_info,
        "timezone": "auto",
        "trend": None,
        "anomalies": [],
    }
