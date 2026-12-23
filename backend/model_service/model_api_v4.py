#!/usr/bin/env python3
"""
Lupus Cortex Model Service v4 — Mac Jupyter notebook models, schema v3 reports.

Serves the v4 Random Forest models trained in the Mac Jupyter notebook
(full 2015-2025 window, 18/18 RF complete) as schema-v3 analysis reports,
mirroring the canonical v3 service (backend/model_service/model_api_v3.py)
without touching it. The v3 service expects ONE combined pickle of old v2
models; v4 models are per-component bare RandomForestRegressors
(rf_model_{cid}.joblib, ~12 GB total) that stay on the Mac and are loaded
lazily, one at a time, memory-mapped.

Model branches:
  - RF (per-component, v4): PRODUCTION. 18 validated models.
  - LSTM (per-component, v4): SERVED. 18 trained models (lstm_model_{cid}.keras
    + per-component StandardScalers in lstm_scalers.joblib). Sequences are
    median-conditioned (see below) — no live history at request time.
  - Ensemble: FROZEN §13. The served value per component is the frozen
    inverse-MAE blend of RF + LSTM (weights from artifacts_v4mac/
    hybrid_config.json). 11 components use validation-fitted weights; the 7
    components with no validation window (C08, C11, C18, C19, C20, C28, C30a)
    use the documented 0.5/0.5 equal-weight default, NOT fitted on test.
    On the common 182,952-row chronological test set (the 11 validation
    components) the ensemble scored R² 0.978 (RF 0.973, LSTM 0.975,
    persistence 0.975).

Inference honesty (disclosed in every report's data_quality notes):
  There is no live recent history at request time, so lag/roll features
  use per-component TRAINING MEDIANS, missing flags are 1, and
  reference/threshold features use the training medians. The LSTM 30-day
  input sequence is likewise median-conditioned (training medians for
  value_fused/value_lag1/value_roll7; day-of-year from the calendar days
  ending at the requested date). Predictions are median-conditioned
  estimates, never presented as if built on observed recent history.

Values upgrade (fallback build):
  Extraction now carries VALUES, not only evidence statuses. Missing
  component values are filled server-side from no-key alternative
  sources — NASA POWER daily point data (C08 TS proxy / C09 T2M /
  C10 RH2M / C15 PRECTOTCORR, with walk-back to the most recent
  available window when the requested range is empty or future),
  Open-Meteo air quality (C01-C06 + C07 AOD), Open-Meteo soil moisture
  (C17) and elevation (C29a), cached OpenStreetMap counts (C23-C27,
  validated count->index formulas, C23 as a labelled ways/km² proxy),
  a POWER-climatology SPI approximation (C20), and clearly labelled
  static-reference values where no point source exists (incl. UNDRR
  C30). Flood (C19) stays a CMR-evidence passthrough. The last
  extraction is stored in memory + file keyed by rounded lat/lon +
  date; analysis conditions RF lag/roll features and the LSTM sequence
  on the extracted value when one matches (value_source
  'extracted:<source>'), otherwise it stays median-conditioned and
  says so. See ../README.md for the interface.

Historical Trends:
  report.history is a real 90-day daily series ending at the analysis
  date (capped at today), built in history.py from Open-Meteo archive
  + air-quality daily means (dynamic C01-C06/C09/C10/C15, scored with
  the same _score/CANONICAL_META/reference rows); all other components
  are held_static at their current report score. Fetches run in
  parallel with an ~8 s timeout (LUPUS_HISTORY_TIMEOUT_S) and payloads
  are cached in-process per lat/lon/window; failure yields an empty
  history with a note, never fabricated values.

Environment:
  LUPUS_V4_MODELS_DIR     - directory with rf_model_{cid}.joblib (default: ./models)
  LUPUS_V4_PREPROC_STATS  - global_preprocess_stats.json (default: ./global_preprocess_stats.json)
  LUPUS_V4_CHECKPOINTS    - checkpoints.json (default: ./checkpoints.json)
  LUPUS_V4_HYBRID_CONFIG  - hybrid_config.json with frozen §13 ensemble weights
                            (default: <run folder>/artifacts_v4mac/hybrid_config.json)
  LUPUS_REF_CSV           - fixed reference CSV (default: ./reference_dataset/lupus_cortex_fixed_reference_30.csv)
  LUPUS_V4_LOG_DIR        - log directory (default: ./logs)
"""
from __future__ import annotations

import csv
import gc
import json
import math
import os
import re
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import joblib
import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field, field_validator

from report_schema_v3 import (
    SCHEMA_VERSION, CANONICAL_COMPONENTS, INDICES, INDEX_DEFS,
    HWI_WEIGHTS, OVERALL_WEIGHTS, HWI_VERSION, SCORING_VERSION, score_label, report_skeleton, validate_report,
)
from index_detail import build_index_detail, build_hwi_detail, build_overall_detail
from history import (DYNAMIC_COMPONENTS, build_history, empty_history,
                     history_range)
from scenario import build_scenario_result

BASE = Path(os.environ.get("LUPUS_V4_BASE", ".") or ".")
MODELS_DIR = Path(os.environ.get("LUPUS_V4_MODELS_DIR") or (BASE / "models"))
STATS_PATH = Path(os.environ.get("LUPUS_V4_PREPROC_STATS") or (BASE / "global_preprocess_stats.json"))
CHECKPOINTS_PATH = Path(os.environ.get("LUPUS_V4_CHECKPOINTS") or (BASE / "checkpoints.json"))
HYBRID_CONFIG_PATH = Path(os.environ.get("LUPUS_V4_HYBRID_CONFIG") or "")
REF_PATH = Path(os.environ.get("LUPUS_REF_CSV") or
               (BASE / "reference_dataset" / "lupus_cortex_fixed_reference_30.csv"))
LOG_DIR = Path(os.environ.get("LUPUS_V4_LOG_DIR") or (BASE / "logs"))

MODEL_VERSION = ("rf+lstm+ensemble v4 mac "

                 "(RF 18/18, LSTM 18/18, ensemble frozen §13: "
                 "11 val-fitted weights + 7 equal-weight defaults)")

# Aggregate model-performance evidence (§14b): common chronological test set,
# 11 components with validation data. RF/ensemble figures are same-day
# reconstruction, NOT one-day-ahead forecasting (leakage audit 2026-12-13);
# LSTM/persistence are the clean one-day-ahead comparison. The 7
# no-validation components (C08, C11, C18, C19, C20, C28, C30a) have no
# ensemble test score and use the 0.5/0.5 equal-weight default.
MODEL_PERFORMANCE = {
    "ensemble_r2": 0.978,
    "rf_r2": 0.973,
    "lstm_r2": 0.975,
    "persistence_r2": 0.975,
    "test_rows": 182952,
    "n_validation_components": 11,
    "n_no_validation_components": 7,
    "framing": ("RF/ensemble R\u00b2 is same-day reconstruction of the observed "
                "value, not one-day-ahead forecasting; LSTM and persistence "
                "are the clean one-day-ahead comparison."),
}
N_FEATURES = 18

# LSTM serving: features in exact training order (lstm.py LSTM_FEATURES),
# 30-day sequences. The stats file has no value_fused median, so the
# value_lag1 training median is the documented proxy for value_fused.
LSTM_FEATURES = ["value_fused", "value_lag1", "value_roll7", "doy_sin", "doy_cos"]
LSTM_SEQ_LEN = 30

# The 18 components with a trained v4 RF model (checkpoints.json "rf" keys).
RF_COMPONENTS = [
    "C01", "C02", "C03", "C04", "C05", "C06", "C07", "C08", "C09", "C10",
    "C11", "C15", "C17", "C18", "C19", "C20", "C28", "C30a",
]

# Model features in exact training order (features.py FEATURES, 18).
FEATURES = [
    "value_lag1", "value_lag3", "value_lag7", "value_roll7", "value_roll30",
    "value_lag1_missing", "value_lag3_missing", "value_lag7_missing",
    "value_roll7_missing", "value_roll30_missing",
    "doy_sin", "doy_cos", "month", "latitude", "longitude",
    "reference_value", "threshold_low", "threshold_high",
]
LAG_ROLL_FEATURES = ["value_lag1", "value_lag3", "value_lag7", "value_roll7", "value_roll30"]

# Canonical metadata: id -> (name, unit, direction). Copied from the v3 service,
# extended with C14/C16 (derived-only entries, not canonical components).
CANONICAL_META = {
    "C01": ("PM2.5", "µg/m³", "lower_is_better"),
    "C02": ("PM10", "µg/m³", "lower_is_better"),
    # Units match the fixed reference CSV, the frontend component list and
    # the training medians (C03 ~19.6, C04 ~59.5, C05 ~11.0 µg/m³,
    # C06 ~0.68 mg/m³) — the old ppb/ppm labels contradicted all three.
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

# Static measured-only components (same values/notes as the v3 service).
# These have no trained RF model but have valid static measurements.
STUDY_BBOX = {"lat_min": 22.80, "lat_max": 24.80, "lon_min": 89.24, "lon_max": 91.31}


def _domain_status(lat: float, lon: float) -> dict:
    inside = (STUDY_BBOX["lat_min"] <= lat <= STUDY_BBOX["lat_max"]
              and STUDY_BBOX["lon_min"] <= lon <= STUDY_BBOX["lon_max"])
    return {"in_study_area": inside, "study_bbox": STUDY_BBOX,
            "warning": None if inside else (
                "Out of study area: models were trained on 22.80-24.80N, "
                "89.24-91.31E (Bangladesh). Scores outside are unvalidated "
                "extrapolation (spatial transfer untested), not a measured "
                "global assessment.")}


STATIC_MEASURED = {
    "C29b": (2.5, "Static Copernicus DEM slope; 40 samples, measured-only (no temporal model)"),
    "C30b": (20.7, "Bangladesh 2025 HKH climate readiness; 16 cells, national static value"),
}

app = FastAPI(title="Lupus Cortex Model Service v4", version="4.0.0")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

_stats: dict | None = None        # cid -> {medians, clips, feature_cols}
_ref: dict = {}                    # canonical_id -> reference row
_checkpoints: dict | None = None   # checkpoints.json content (or None if absent)
_model_cache: dict = {"cid": None, "model": None}  # one model at a time
_model_lock = threading.Lock()


# ---------- Loading (lazy, tolerant of missing optional files) ----------

def _load_stats() -> dict:
    """Per-component preprocessing stats (medians + clips + feature_cols)."""
    global _stats
    if _stats is None:
        if not STATS_PATH.exists():
            raise RuntimeError(f"Preprocessing stats not found: {STATS_PATH}")
        with open(STATS_PATH) as f:
            raw = json.load(f)
        # The stats file carries one non-component entry (__dead_features__).
        _stats = {k: v for k, v in raw.items() if not str(k).startswith("_")}
    return _stats


def _load_ref() -> dict:
    """Fixed reference CSV rows by component_id. Missing file -> empty (no crash)."""
    global _ref
    if not _ref and REF_PATH.exists():
        with open(REF_PATH) as f:
            for row in csv.DictReader(f):
                _ref[row["component_id"]] = row
    return _ref


def _load_checkpoints() -> dict | None:
    """checkpoints.json (evaluation evidence). Missing file -> None."""
    global _checkpoints
    if _checkpoints is None:
        if CHECKPOINTS_PATH.exists():
            with open(CHECKPOINTS_PATH) as f:
                _checkpoints = json.load(f)
        else:
            _checkpoints = {}
    return _checkpoints or None


def _model_inventory() -> tuple[list[str], list[str]]:
    """(present, missing) RF model component IDs, by file existence."""
    present = [cid for cid in RF_COMPONENTS
               if (MODELS_DIR / f"rf_model_{cid}.joblib").exists()]
    missing = [cid for cid in RF_COMPONENTS if cid not in present]
    return present, missing


def _lstm_inventory() -> tuple[list[str], list[str]]:
    """(present, missing) LSTM model component IDs, by .keras file existence."""
    present = [cid for cid in RF_COMPONENTS
               if (MODELS_DIR / f"lstm_model_{cid}.keras").exists()]
    missing = [cid for cid in RF_COMPONENTS if cid not in present]
    return present, missing


def _lstm_status() -> str:
    """LSTM branch status from the .keras files on disk (no TF import)."""
    present, _missing = _lstm_inventory()
    if len(present) == len(RF_COMPONENTS):
        return "operational (18 models)"
    return f"partial — {len(present)}/18 .keras files on disk"


def _lstm_trained_count() -> int:
    """LSTM models with status=='done' in checkpoints.json."""
    ck = _load_checkpoints()
    if ck is None:
        return 0
    lstm = ck.get("lstm", {})
    return sum(1 for e in lstm.values()
               if isinstance(e, dict) and e.get("status") == "done")


def _validation_summary() -> tuple[list[str], list[str]]:
    """(below_persistence, no_val) RF component IDs, from checkpoints metrics."""
    ck = _load_checkpoints()
    below, no_val = [], []
    if ck is None:
        return below, no_val
    for cid in RF_COMPONENTS:
        entry = (ck.get("rf", {}) or {}).get(cid, {})
        metrics = entry.get("metrics", {}) if isinstance(entry, dict) else {}
        val = metrics.get("val", {}) or {}
        pers = metrics.get("val_persistence", {}) or {}
        vr, pr = val.get("R2"), pers.get("R2")
        if vr is None or (isinstance(vr, float) and math.isnan(vr)):
            no_val.append(cid)
        elif pr is not None and not (isinstance(pr, float) and math.isnan(pr)) and vr < pr:
            below.append(cid)
    return below, no_val


def _validation_for(cid: str) -> dict | None:
    """Per-component validation evidence (val R² vs persistence), or None."""
    ck = _load_checkpoints()
    if ck is None:
        return None
    entry = (ck.get("rf", {}) or {}).get(cid, {})
    metrics = entry.get("metrics", {}) if isinstance(entry, dict) else {}
    if not metrics:
        return None

    def _num(d: dict, key: str):
        v = (d or {}).get(key)
        if v is None or (isinstance(v, float) and math.isnan(v)):
            return None
        return v

    val, pers = metrics.get("val", {}) or {}, metrics.get("val_persistence", {}) or {}
    return {
        "val_r2": _num(val, "R2"),
        "val_mae": _num(val, "MAE"),
        "val_rmse": _num(val, "RMSE"),
        "val_n": _num(val, "n"),
        "persistence_r2": _num(pers, "R2"),
        "below_persistence": (
            _num(val, "R2") is not None and _num(pers, "R2") is not None
            and _num(val, "R2") < _num(pers, "R2")
        ),
    }


# ---------- Ensemble weights (§13 frozen) & LSTM serving ----------

_ensemble_cache: dict | None = None   # cid -> {"rf", "lstm", "source"}
_ensemble_status: str = "not loaded"
_lstm_scalers_cache: dict | None = None
_lstm_models: dict[str, object] = {}
_tf_module = None
_TF_IMPORT_ERROR: str | None = None


def _resolve_hybrid_config() -> Path | None:
    """hybrid_config.json: env var first, then run-folder candidates."""
    if HYBRID_CONFIG_PATH and str(HYBRID_CONFIG_PATH) and HYBRID_CONFIG_PATH.exists():
        return HYBRID_CONFIG_PATH
    candidates = [
        BASE / "artifacts_v4mac" / "hybrid_config.json",
        MODELS_DIR.parent.parent / "artifacts_v4mac" / "hybrid_config.json",
        MODELS_DIR.parent / "hybrid_config.json",
        Path("hybrid_config.json"),
    ]
    for p in candidates:
        if p.exists():
            return p
    return None


def _load_ensemble_weights() -> dict:
    """Frozen §13 ensemble weights, loaded from hybrid_config.json (never hardcoded).

    The 11 validation-fitted components keep their inverse-MAE weights
    (source 'val-fitted (frozen §13)'). Components with no validation window
    get the documented 0.5/0.5 equal-weight default (FIX 2, ordered
    2026-11-06) — a fixed default, NOT fitted on test — flagged as such.
    Missing/unreadable config -> {} (callers fall back to the RF value alone).
    """
    global _ensemble_cache, _ensemble_status
    if _ensemble_cache is not None:
        return _ensemble_cache
    weights: dict = {}
    cfg_path = _resolve_hybrid_config()
    if cfg_path is None:
        _ensemble_status = ("unavailable — hybrid_config.json not found; "
                            "ensemble falls back to the RF value")
        _ensemble_cache = {}
        return _ensemble_cache
    try:
        cfg = json.loads(cfg_path.read_text())
        ens = cfg.get("ensemble", {}) or {}
        frozen = bool(ens.get("frozen", False))
        src = "val-fitted (frozen §13)" if frozen else "val-fitted"
        for cid, w in (ens.get("weights", {}) or {}).items():
            if cid in RF_COMPONENTS:
                weights[cid] = {"rf": float(w["rf"]), "lstm": float(w["lstm"]),
                                "source": src}
        defaults = [c for c in RF_COMPONENTS if c not in weights]
        for cid in defaults:
            weights[cid] = {"rf": 0.5, "lstm": 0.5,
                            "source": "equal-weight default (no validation data; NOT fitted on test)"}
        _ensemble_status = (f"frozen §13 — {len(weights) - len(defaults)} val-fitted weights"
                            + (f" + {len(defaults)} equal-weight defaults "
                               f"({', '.join(defaults)})" if defaults else ""))
    except Exception as e:
        _ensemble_status = (f"unavailable — hybrid_config.json unreadable ({e}); "
                            "ensemble falls back to the RF value")
        weights = {}
    _ensemble_cache = weights
    return weights


def _ensemble_summary() -> tuple[list[str], list[str]]:
    """(equal_weight_default_components, val_fitted_components), from loaded weights."""
    weights = _load_ensemble_weights()
    defaults = [c for c, w in weights.items()
                if str(w.get("source", "")).startswith("equal-weight")]
    fitted = [c for c in weights if c not in defaults]
    return defaults, fitted


def _load_lstm_scalers() -> dict:
    """Per-component StandardScalers (lstm_scalers.joblib). Missing -> {}."""
    global _lstm_scalers_cache
    if _lstm_scalers_cache is not None:
        return _lstm_scalers_cache
    scalers: dict = {}
    p = MODELS_DIR / "lstm_scalers.joblib"
    if p.is_file():
        try:
            loaded = joblib.load(p)
            scalers = loaded if isinstance(loaded, dict) else {}
        except Exception as e:
            print(f"WARNING: could not load lstm_scalers.joblib: {e}")
    _lstm_scalers_cache = scalers
    return scalers


def _load_lstm_model(cid: str):
    """Load one LSTM .keras model (cached; all 18 together are ~7 MB).

    TensorFlow is imported lazily on first use so /health stays fast and the
    service still runs (RF-only) where TF is absent. A TF import failure is
    recorded once in _TF_IMPORT_ERROR; a single corrupt model file only
    disables that component.
    """
    global _tf_module, _TF_IMPORT_ERROR
    if cid in _lstm_models:
        return _lstm_models[cid]
    if _TF_IMPORT_ERROR is not None:
        return None
    path = MODELS_DIR / f"lstm_model_{cid}.keras"
    if not path.exists():
        _lstm_models[cid] = None
        return None
    if _tf_module is None:
        try:
            os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
            import tensorflow as tf
        except Exception as e:
            _TF_IMPORT_ERROR = f"tensorflow could not be imported: {e}"
            return None
        _tf_module = tf
    try:
        model = _tf_module.keras.models.load_model(str(path))
    except Exception as e:
        print(f"WARNING: could not load LSTM model {cid}: {e}")
        _lstm_models[cid] = None
        return None
    _lstm_models[cid] = model
    return model


def _predict_lstm(cid: str, date: str,
                  extracted_value: float | None = None) -> tuple[float | None, str | None]:
    """(value, error_note). Any failure -> (None, honest reason), never a guess.

    The 30-day input sequence is median-conditioned: value_fused, value_lag1
    and value_roll7 use the per-component TRAINING MEDIANS (the stats file
    has no value_fused median, so the value_lag1 median is the proxy),
    clipped to the training clips; doy_sin/cos come from the calendar days
    ending at the requested date. The sequence is scaled by the component's
    fitted StandardScaler (the model outputs raw values — the scaler scales
    inputs only). A global TF import failure returns (None, None): it is
    reported once in the data_quality notes, not on every component.

    When an extracted value is supplied (values upgrade), the sequence is
    constant around that value instead (value_fused = value_lag1 =
    value_roll7 = extracted value, clipped) — one extracted mean carries
    no day-to-day shape, so none is invented.
    """
    if _TF_IMPORT_ERROR is not None:
        return None, None
    path = MODELS_DIR / f"lstm_model_{cid}.keras"
    if not path.exists():
        return None, f"No LSTM model file for {cid}"
    scalers = _load_lstm_scalers()
    scaler = scalers.get(cid)
    if scaler is None:
        return None, f"No LSTM scaler for {cid}"
    model = _load_lstm_model(cid)
    if model is None:
        if _TF_IMPORT_ERROR is not None:
            return None, None
        return None, f"LSTM model for {cid} could not be loaded"
    try:
        stats = _load_stats()
    except Exception as e:
        return None, f"Preprocessing stats unavailable: {e}"
    entry = stats.get(cid)
    if entry is None:
        return None, f"No preprocessing stats for {cid}"
    medians = entry.get("medians", {})
    clips = entry.get("clips", {})
    lag_med = medians.get("value_lag1")
    roll_med = medians.get("value_roll7")
    if lag_med is None or roll_med is None:
        return None, f"No training medians for {cid}"

    def _clip(v, col):
        clip = clips.get(col)
        if isinstance(clip, dict) and clip.get("lo") is not None and clip.get("hi") is not None:
            return min(max(v, clip["lo"]), clip["hi"])
        return v

    if extracted_value is not None and math.isfinite(extracted_value):
        fused = _clip(extracted_value, "value_lag1")
        lag = _clip(extracted_value, "value_lag1")
        roll = _clip(extracted_value, "value_roll7")
    else:
        fused = _clip(lag_med, "value_lag1")
        lag = _clip(lag_med, "value_lag1")
        roll = _clip(roll_med, "value_roll7")
    try:
        end = datetime.strptime(date, "%Y-%m-%d").date()
    except Exception:
        return None, f"Bad date for LSTM sequence: {date}"
    seq = []
    for i in range(LSTM_SEQ_LEN):
        d = end - timedelta(days=LSTM_SEQ_LEN - 1 - i)
        doy = d.timetuple().tm_yday
        seq.append([fused, lag, roll,
                    math.sin(2 * math.pi * doy / 365.25),
                    math.cos(2 * math.pi * doy / 365.25)])
    x = np.asarray(seq, dtype=float).reshape(1, LSTM_SEQ_LEN, len(LSTM_FEATURES))
    try:
        xs = scaler.transform(x.reshape(-1, len(LSTM_FEATURES)))
        xs = xs.reshape(1, LSTM_SEQ_LEN, len(LSTM_FEATURES))
    except Exception as e:
        return None, f"LSTM scaling failed for {cid}: {e}"
    xs = np.nan_to_num(xs, nan=0.0, posinf=0.0, neginf=0.0)
    try:
        y = model.predict(xs, verbose=0)
    except Exception as e:
        return None, f"LSTM prediction failed for {cid}: {e}"
    value = float(np.asarray(y).reshape(-1)[0])
    if value != value or value in (float("inf"), float("-inf")):
        return None, f"LSTM prediction for {cid} was not finite"
    return value, None


def _blend(rf_value: float | None, lstm_value: float | None,
           weights: dict) -> tuple[float | None, str]:
    """(value, model_used). Same rule as §13 FrozenEnsemble.blend: weighted
    average, renormalized over the models that actually produced a finite
    value. model_used is 'ensemble' (both), 'rf', 'lstm', or 'none'."""
    parts = []
    if rf_value is not None and math.isfinite(rf_value):
        parts.append((weights.get("rf", 0.5), rf_value, "rf"))
    if lstm_value is not None and math.isfinite(lstm_value):
        parts.append((weights.get("lstm", 0.5), lstm_value, "lstm"))
    if not parts:
        return None, "none"
    total = sum(w for w, _, _ in parts)
    if total <= 0:
        return None, "none"
    value = sum(w * v for w, v, _ in parts) / total
    if not math.isfinite(value):
        return None, "none"
    return value, ("ensemble" if len(parts) == 2 else parts[0][2])


def _lstm_validation_for(cid: str) -> dict | None:
    """Per-component LSTM validation evidence (val R² vs persistence), or None.

    The 7 no-validation components have only n_train_sequences in
    checkpoints.json (no 'val' key) — val_r2 stays None, honestly.
    """
    ck = _load_checkpoints()
    if ck is None:
        return None
    entry = (ck.get("lstm", {}) or {}).get(cid, {})
    metrics = entry.get("metrics", {}) if isinstance(entry, dict) else {}
    if not metrics:
        return None

    def _num(d: dict, key: str):
        v = (d or {}).get(key)
        if v is None or (isinstance(v, float) and math.isnan(v)):
            return None
        return v

    val, pers = metrics.get("val", {}) or {}, metrics.get("val_persistence", {}) or {}
    return {
        "val_r2": _num(val, "R2"),
        "val_mae": _num(val, "MAE"),
        "val_rmse": _num(val, "RMSE"),
        "val_n": _num(val, "n"),
        "persistence_r2": _num(pers, "R2"),
        "n_train_sequences": metrics.get("n_train_sequences"),
        "below_persistence": (
            _num(val, "R2") is not None and _num(pers, "R2") is not None
            and _num(val, "R2") < _num(pers, "R2")
        ),
    }


def _lstm_validation_summary() -> tuple[list[str], list[str]]:
    """(lstm_below_persistence, lstm_no_val) component IDs, from checkpoints."""
    ck = _load_checkpoints()
    below, no_val = [], []
    if ck is None:
        return below, no_val
    for cid in RF_COMPONENTS:
        entry = (ck.get("lstm", {}) or {}).get(cid, {})
        metrics = entry.get("metrics", {}) if isinstance(entry, dict) else {}
        val = metrics.get("val", {}) or {}
        pers = metrics.get("val_persistence", {}) or {}
        vr, pr = val.get("R2"), pers.get("R2")
        if vr is None or (isinstance(vr, float) and math.isnan(vr)):
            no_val.append(cid)
        elif pr is not None and not (isinstance(pr, float) and math.isnan(pr)) and vr < pr:
            below.append(cid)
    return below, no_val


# ---------- Features & prediction ----------

def _features_for(lat: float, lon: float, date: str, entry: dict,
                  extracted_value: float | None = None) -> np.ndarray:
    """18-feature inference vector (exact training order).

    No live history exists at request time, so lag/roll features use the
    per-component TRAINING MEDIANS and missing flags are 1. doy_sin/cos and
    month come from the requested date; latitude/longitude from the request;
    reference/threshold features from the training medians. Lag/roll
    features are clipped to the training clips.

    When an extracted value is supplied (values upgrade), every lag/roll
    feature is that value (clipped) and the missing flags are 0 — the
    prediction is then conditioned on the extracted observation for this
    place/date instead of the training median.
    """
    medians = entry.get("medians", {})
    clips = entry.get("clips", {})
    dt = datetime.strptime(date, "%Y-%m-%d")
    doy = dt.timetuple().tm_yday
    has_extracted = extracted_value is not None and math.isfinite(extracted_value)
    lag_roll = (extracted_value if has_extracted else None)
    feats = {
        "value_lag1": lag_roll if has_extracted else medians.get("value_lag1", 0),
        "value_lag3": lag_roll if has_extracted else medians.get("value_lag3", 0),
        "value_lag7": lag_roll if has_extracted else medians.get("value_lag7", 0),
        "value_roll7": lag_roll if has_extracted else medians.get("value_roll7", 0),
        "value_roll30": lag_roll if has_extracted else medians.get("value_roll30", 0),
        "value_lag1_missing": 0 if has_extracted else 1,
        "value_lag3_missing": 0 if has_extracted else 1,
        "value_lag7_missing": 0 if has_extracted else 1,
        "value_roll7_missing": 0 if has_extracted else 1,
        "value_roll30_missing": 0 if has_extracted else 1,
        "doy_sin": math.sin(2 * math.pi * doy / 365.25),
        "doy_cos": math.cos(2 * math.pi * doy / 365.25),
        "month": dt.month,
        "latitude": lat,
        "longitude": lon,
        "reference_value": medians.get("reference_value", 0),
        "threshold_low": medians.get("threshold_low", 0),
        "threshold_high": medians.get("threshold_high", 0),
    }
    # Clip lag/roll features to the training clips.
    for col in LAG_ROLL_FEATURES:
        clip = clips.get(col)
        if isinstance(clip, dict) and clip.get("lo") is not None and clip.get("hi") is not None:
            feats[col] = min(max(feats[col], clip["lo"]), clip["hi"])
    order = entry.get("feature_cols") or FEATURES
    if list(order) != FEATURES:
        raise RuntimeError(f"stats feature_cols do not match the 18 training features: {order}")
    return np.array([[feats[k] for k in FEATURES]], dtype=float)


def _load_model(cid: str):
    """Load one RF model (memory-mapped, plain-load fallback), one at a time.

    The cache holds a single model; switching evicts the previous one
    (del + gc) so the ~12 GB model set never sits in RAM at once.
    Asserts the model was trained on exactly the 18 features.
    """
    with _model_lock:
        if _model_cache["cid"] == cid and _model_cache["model"] is not None:
            return _model_cache["model"]
        if _model_cache["model"] is not None:
            _model_cache["model"] = None
            _model_cache["cid"] = None
            gc.collect()
        path = MODELS_DIR / f"rf_model_{cid}.joblib"
        if not path.exists():
            raise FileNotFoundError(f"RF model file not found: {path}")
        try:
            model = joblib.load(path, mmap_mode="r")
        except Exception:
            model = joblib.load(path)
        n_feat = getattr(model, "n_features_in_", None)
        if n_feat != N_FEATURES:
            raise RuntimeError(
                f"RF model {cid} was trained on {n_feat} features, expected {N_FEATURES}")
        _model_cache["cid"] = cid
        _model_cache["model"] = model
        return model


def _predict_rf(cid: str, lat: float, lon: float, date: str,
                extracted_value: float | None = None) -> tuple[float | None, str | None]:
    """(value, error_note). Any failure -> (None, honest reason), never a guess."""
    try:
        stats = _load_stats()
    except Exception as e:
        return None, f"Preprocessing stats unavailable: {e}"
    entry = stats.get(cid)
    if entry is None:
        return None, f"No preprocessing stats for {cid}"
    try:
        X = _features_for(lat, lon, date, entry, extracted_value=extracted_value)
    except Exception as e:
        return None, f"Feature construction failed for {cid}: {e}"
    try:
        model = _load_model(cid)
        value = float(model.predict(X)[0])
    except FileNotFoundError as e:
        return None, str(e)
    except Exception as e:
        return None, f"RF prediction failed for {cid}: {e}"
    if value != value or value in (float("inf"), float("-inf")):
        return None, f"RF prediction for {cid} was not finite"
    return value, None


# ---------- Scoring & report building (mirrors v3) ----------

def _piecewise(value: float, points: list[tuple[float, float]]) -> float:
    """Linear interpolation over (value, score) anchors, clamped [0,100]."""
    if value <= points[0][0]:
        return max(0.0, min(100.0, points[0][1]))
    for (x0, y0), (x1, y1) in zip(points, points[1:]):
        if value <= x1:
            return max(0.0, min(100.0, y0 + (y1 - y0) * (value - x0) / max(1e-9, x1 - x0)))
    return max(0.0, min(100.0, points[-1][1]))


# Scoring v2.0 comfort/context anchors (value -> score). Heat bands are
# true comfort bands: C09 optimum 24-28C, C08 LST optimum 25-32C;
# dangerous heat scores low (v1.0 inverted this, pinning normal
# temperatures at the floor and scoring 40C near-maximum).
_COMFORT_ANCHORS = {
    "C08": [(-10, 0), (10, 35), (20, 70), (25, 100), (32, 100), (38, 70), (45, 30), (55, 0)],
    "C09": [(-10, 0), (10, 40), (18, 75), (24, 100), (28, 100), (32, 75), (35, 45), (38, 20), (42, 0)],
    "C10": [(0, 0), (30, 60), (40, 100), (60, 100), (80, 60), (100, 20)],
    "C13": [(0, 60), (20, 100), (50, 100), (70, 60), (100, 20)],
    "C15": [(0, 45), (2, 85), (5, 100), (20, 90), (50, 55), (100, 20), (300, 0)],
    "C17": [(0, 0), (0.1, 60), (0.25, 100), (0.4, 75), (0.6, 35)],
    "C18": [(0, 40), (0.05, 80), (0.1, 100), (0.4, 80), (1, 30)],
    "C20": [(-3, 0), (-1.5, 40), (0, 100), (1.5, 40), (3, 0)],
    "C21": [(0, 50), (500, 85), (2000, 100), (5000, 90), (20000, 55), (100000, 10)],
    "C22": [(0, 100), (10, 85), (25, 45), (50, 15), (100, 0)],
    "C28": [(0, 50), (0.5, 85), (2, 100), (10, 65), (50, 25), (100, 10)],
    "C29a": [(-50, 20), (2, 70), (10, 100), (100, 90), (1000, 60), (8848, 10)],
    "C29b": [(0, 100), (5, 85), (20, 40), (45, 10), (90, 0)],
}


def _score(value: float | None, direction: str, ref: dict | None,
           cid: str | None = None) -> float | None:
    """Scoring v2.0: full [0,100] reachable for every component.

    Threshold components anchor reference_min->0/100, threshold_low,
    threshold_high and reference_max piecewise (v1.0 clamped to
    [25,90]/[45,85], compressing HWI to ~[34,88]). Comfort/context
    components use _COMFORT_ANCHORS. Historical scores change.
    """
    if value is None or value != value:
        return None
    if cid in _COMFORT_ANCHORS:
        return _piecewise(value, _COMFORT_ANCHORS[cid])
    try:
        t_low = float(ref["threshold_low"]) if ref and ref.get("threshold_low") else None
        t_high = float(ref["threshold_high"]) if ref and ref.get("threshold_high") else None
        rmin = float(ref["reference_min"]) if ref and ref.get("reference_min") else 0
        rmax = float(ref["reference_max"]) if ref and ref.get("reference_max") else 100
    except (ValueError, TypeError):
        t_low, t_high, rmin, rmax = None, None, 0, 100
    if direction == "higher_is_better":
        if t_low is None or t_high is None:
            return _piecewise(value, [(rmin, 0), (rmax, 100)])
        return _piecewise(value, [(rmin, 0), (t_low, 40), (t_high, 85), (rmax, 100)])
    if direction == "lower_is_better":
        if t_low is None or t_high is None:
            return _piecewise(value, [(rmin, 100), (rmax, 0)])
        return _piecewise(value, [(rmin, 100), (t_low, 85), (t_high, 40), (rmax, 0)])
    # Generic context/optimal: 100 at band centre, 65 at band edges, 0 far out.
    if t_low is not None and t_high is not None:
        centre = (t_low + t_high) / 2
        half = max(1e-9, (t_high - t_low) / 2)
        return max(0.0, min(100.0, 100 - 35 * abs(value - centre) / half))
    return 55.0


_UNAVAILABLE_NOTES = {
    "C12": "No trained RF model (ineligible — too few distinct dates in the 2015–2025 master); land cover is annual data, used directly for analysis, not served as a prediction.",
    "C13": "No trained RF model (ineligible — too few distinct dates); built-up percentage is derived from annual land-cover data.",
    "C21": "No trained RF model (ineligible — too few distinct dates); population density is static/annual data.",
    "C22": "No trained RF model (ineligible — too few distinct dates); vulnerable-age population is static/annual data.",
    "C23": "No trained RF model; run extraction first — the backend derives this from cached OpenStreetMap counts.",
    "C24": "No trained RF model; run extraction first — the backend derives this from cached OpenStreetMap counts.",
    "C25": "No trained RF model; run extraction first — the backend derives this from cached OpenStreetMap counts.",
    "C26": "No trained RF model; run extraction first — the backend derives this from cached OpenStreetMap green-space counts.",
    "C27": "No trained RF model; run extraction first — the backend derives this from cached OpenStreetMap counts.",
    "C29a": "No trained RF model; run extraction first — the backend fills elevation from the Open-Meteo DEM.",
}


def _component_result(cid: str, lat: float, lon: float, date: str,
                      c15_value: float | None = None,
                      extracted: dict | None = None,
                      c13_value: float | None = None) -> dict:
    """One component's served value + score.

    Values upgrade: when `extracted` carries a value for this component
    (from the stored extraction bundle matching lat/lon/date, or the
    request's extracted_values), trained components condition their RF
    lag/roll features and LSTM sequence on it (missing flags 0) and the
    result is labelled value_source='extracted:<source>'; static /
    non-trained components serve the extracted value directly for
    scoring. Without an extracted value, trained components stay
    median-conditioned (value_source='median-conditioned'). If the
    models cannot produce a value but an extracted value exists, the
    extracted value itself is served (availability 'derived',
    model_used 'extracted-value') rather than reporting unavailable.
    """
    name, unit, direction = CANONICAL_META[cid]
    ref = _load_ref().get(cid)
    availability, value, note = "unavailable", None, None
    validation = None
    rf_value = lstm_value = ensemble_value = None
    model_used = None
    ensemble_weights = None
    lstm_validation = None
    ext_value = None
    if isinstance(extracted, dict):
        ext_value = _as_float(extracted.get("value"))
    value_source = "median-conditioned" if cid in RF_COMPONENTS else "static/unavailable"
    served_extracted = False

    if cid in RF_COMPONENTS:
        # Served value = frozen §13 ensemble (RF + LSTM). RF and LSTM values
        # are exposed alongside; if one model fails, the blend renormalizes
        # over the model that did produce a value; if the ensemble weights
        # are unavailable entirely, the RF value is served alone (disclosed).
        rf_value, err = _predict_rf(cid, lat, lon, date, extracted_value=ext_value)
        lstm_value, lstm_err = _predict_lstm(cid, date, extracted_value=ext_value)
        lstm_validation = _lstm_validation_for(cid)
        weights = _load_ensemble_weights()
        w = weights.get(cid)
        ensemble_note = None
        if w is None:
            value, model_used = rf_value, "rf"
            ensemble_note = ("Ensemble weights unavailable (hybrid_config.json not found "
                             "or unreadable); RF value served.")
        else:
            ensemble_weights = {"rf": w["rf"], "lstm": w["lstm"], "source": w["source"]}
            value, model_used = _blend(rf_value, lstm_value, w)
            if model_used == "ensemble":
                ensemble_value = value
            if str(w["source"]).startswith("equal-weight"):
                ensemble_note = ("Ensemble uses the documented 0.5/0.5 equal-weight default "
                                 "(no validation window for this component; NOT fitted on test).")
        notes = []
        if ext_value is not None:
            value_source = f"extracted:{extracted.get('source') or 'bundle'}"
            notes.append(
                f"Conditioned on extracted value {ext_value} {unit} from "
                f"{extracted.get('source') or 'extraction bundle'}"
                + (f" (actual {extracted.get('actual_date')})"
                   if extracted.get("actual_date") else "")
                + "; RF lag/roll features = extracted value, missing flags 0, "
                  "LSTM sequence constant around it.")
            if extracted.get("fallback"):
                notes.append(f"Extraction fallback: {extracted['fallback']}.")
        if value is None and ext_value is not None:
            # Models unavailable (e.g. model files absent): serve the
            # extracted observation itself, labelled — never unavailable
            # while a real extracted value exists.
            value = ext_value
            served_extracted = True
            availability = "derived"
            model_used = "extracted-value"
            notes.append("Model prediction unavailable; extracted value "
                         "served directly for scoring.")
        else:
            availability = "available" if value is not None else "unavailable"
        validation = _validation_for(cid)
        if err and not served_extracted:
            notes.append(err)
        if lstm_err and not served_extracted:
            notes.append(lstm_err)
        if validation and validation["below_persistence"]:
            vr, pr = validation["val_r2"], validation["persistence_r2"]
            notes.append(f"RF validation R² {vr:.3f} is below the persistence baseline "
                         f"{pr:.3f} — the RF prediction is weaker than carrying the last "
                         "observed value forward.")
        if lstm_validation and lstm_validation.get("below_persistence"):
            vr, pr = lstm_validation["val_r2"], lstm_validation["persistence_r2"]
            notes.append(f"LSTM validation R² {vr:.3f} is below the persistence baseline "
                         f"{pr:.3f} — the LSTM prediction is weaker than carrying the last "
                         "observed value forward.")
        if lstm_validation and lstm_validation.get("val_r2") is None:
            notes.append("No LSTM validation metrics (no Aug–Sep 2025 validation window); "
                         "LSTM trained on the train split only.")
        if ensemble_note and not served_extracted:
            notes.append(ensemble_note)
        note = " ".join(notes) if notes else None
    elif cid == "C16":
        # Derived only, from the C15 value (extracted when present, else
        # the ensemble prediction). Index = min(1, precip_mm_day / 50):
        # 50 mm/day is the reference band's high threshold, so the index
        # reaches 1 only at extreme daily rainfall. (The old code served
        # the raw mm value against 0.3/0.7 index thresholds.)
        base = ext_value if ext_value is not None else c15_value
        if base is not None:
            value = round(min(1.0, max(0.0, base / 50.0)), 4)
            availability = "derived"
            value_source = ("extracted:" + str(extracted.get("source") or "bundle")
                            if ext_value is not None else "derived:C15-prediction")
            note = (f"Derived extreme-rainfall index min(1, C15/50) from "
                    f"C15 = {base} mm/day.")
    elif cid == "C14":
        # Derived from C13 built-up percentage (extracted/static value
        # when the values layer supplied one).
        base = ext_value if ext_value is not None else c13_value
        if base is not None:
            frac = base / 100.0 if base > 1 else base
            value = round(min(1.0, max(0.0, frac)), 4)
            availability = "derived"
            value_source = ("extracted:" + str(extracted.get("source") or "bundle")
                            if ext_value is not None else "derived:C13")
            note = f"Derived impervious fraction from C13 built-up = {base}%."
        else:
            note = "Derived from C13 (built-up percentage); no C13 value available."
    elif ext_value is not None:
        # Static / non-trained component with an extracted value (OSM,
        # WorldPop, elevation, static reference, ...): serve it for
        # scoring, labelled by how it was obtained.
        value = ext_value
        served_extracted = True
        status = str(extracted.get("status") or "")
        availability = ("measured" if status == "ok" else
                        "proxy" if extracted.get("fallback") == "static-reference"
                        else "derived")
        value_source = f"extracted:{extracted.get('source') or 'bundle'}"
        note = extracted.get("detail") or (
            f"Extracted value from {extracted.get('source') or 'bundle'}"
            + (f" (actual {extracted.get('actual_date')})"
               if extracted.get("actual_date") else "") + ".")
        if extracted.get("unit"):
            unit = str(extracted["unit"])
    elif cid in STATIC_MEASURED and _domain_status(lat, lon)["in_study_area"]:
        value, note = STATIC_MEASURED[cid]
        availability = "measured"  # Static measured-only, no predictive model
        value_source = "static-measured"
    else:
        note = _UNAVAILABLE_NOTES.get(
            cid, "No trained RF model and no other validated source in this service.")

    score = _score(value, direction, ref, cid)
    if served_extracted and isinstance(extracted, dict) \
            and _as_float(extracted.get("score")) is not None:
        # Derivation-supplied score (e.g. C23 ways/km² proxy, whose raw
        # density does not sit on the km/km² reference thresholds).
        score = max(0.0, min(100.0, _as_float(extracted.get("score"))))
    result = {
        "id": cid, "name": name, "value": value, "unit": unit,
        "score": round(score, 1) if score is not None else None,
        "label": score_label(score),
        "availability": availability,
        "value_source": value_source,
        "reference": {"threshold_low": ref.get("threshold_low") if ref else None,
                      "threshold_high": ref.get("threshold_high") if ref else None,
                      "source": ref.get("source_organization") if ref else None,
                      "basis": ref.get("scientific_basis") if ref else None},
        "note": note,
        "model_version": MODEL_VERSION,
    }
    if ext_value is not None:
        result["extracted_value"] = ext_value
        result["extracted_source"] = extracted.get("source")
        result["actual_date"] = extracted.get("actual_date")
        result["extraction_fallback"] = extracted.get("fallback")
    if validation is not None:
        result["validation"] = validation
    if cid in RF_COMPONENTS:
        # Full-model transparency: the served value plus both branch values.
        result["rf_value"] = rf_value
        result["lstm_value"] = lstm_value
        result["ensemble_value"] = ensemble_value
        result["model_used"] = model_used
        if ensemble_weights is not None:
            result["ensemble_weights"] = ensemble_weights
        if lstm_validation is not None:
            result["lstm_validation"] = lstm_validation
    return result


def _unavailable_component(cid: str, note: str) -> dict:
    """Schema-shaped unavailable result (analysis must render, not 500)."""
    name, unit, direction = CANONICAL_META.get(cid, (cid, "", "context_dependent"))
    return {
        "id": cid, "name": name, "value": None, "unit": unit,
        "score": None, "label": score_label(None),
        "availability": "unavailable",
        "value_source": "unavailable",
        "reference": {"threshold_low": None, "threshold_high": None,
                      "source": None, "basis": None},
        "note": note,
        "model_version": MODEL_VERSION,
    }


def _safe_component_result(cid: str, lat: float, lon: float, date: str,
                           c15_value: float | None = None,
                           extracted: dict | None = None,
                           c13_value: float | None = None) -> dict:
    """One component failing (model file, stats, LSTM) must not sink
    the whole report: it is reported unavailable with the reason and
    every other component still renders its score."""
    try:
        return _component_result(cid, lat, lon, date, c15_value=c15_value,
                                 extracted=extracted, c13_value=c13_value)
    except Exception as e:  # noqa: BLE001 - resilience by design
        return _unavailable_component(
            cid, f"Component computation failed ({type(e).__name__}: {e}); "
                 "reported unavailable, never invented. Other components "
                 "use the extracted/median-conditioned fallback.")


def _data_quality_notes(n_avail: int, present: list[str],
                        extracted_cids: list[str] | None = None,
                        extraction_match: dict | None = None) -> list[str]:
    """Honest disclosure notes for every report."""
    below, no_val = _validation_summary()
    lstm_below, lstm_no_val = _lstm_validation_summary()
    defaults, _fitted = _ensemble_summary()
    extracted_cids = extracted_cids or []
    median_cids = [c for c in RF_COMPONENTS if c not in extracted_cids]
    notes = []
    if extracted_cids:
        notes.append(
            f"Extracted values condition {len(extracted_cids)} component(s) "
            f"({', '.join(extracted_cids)}): RF lag/roll features = extracted "
            "value with missing flags 0, LSTM sequence constant around it, "
            "static components scored on the extracted value. Each such "
            "component is labelled value_source='extracted:<source>' with "
            "its actual date and any fallback (walk-back window, cache, "
            "static reference).")
        if extraction_match:
            notes.append(
                "Extraction match: " + str(extraction_match.get("detail") or
                                             extraction_match.get("kind") or ""))
    if median_cids:
        notes.append(
            "Inference for " + ", ".join(median_cids) + " uses training "
            "medians for lag/roll features (no extracted value for this "
            "place/date); missing flags = 1; reference/threshold features "
            "from per-component training medians. Those predictions are "
            "median-conditioned estimates, not forecasts from observed "
            "recent history.")
    notes.append(
        "Served value per trained component: frozen §13 ensemble (RF + LSTM). "
        "LSTM sequences are median-conditioned unless an extracted value "
        "conditions them (see above); day-of-year comes from the 30 calendar "
        "days ending at the requested date. RF and LSTM values are shown per "
        "component. Where models are unavailable but an extracted value "
        "exists, the extracted value is served directly (model_used="
        "'extracted-value').")
    if defaults:
        notes.append(
            "Ensemble weights: 11 components use validation-fitted inverse-MAE "
            "weights (frozen §13); " + ", ".join(defaults) + " use the documented "
            "0.5/0.5 equal-weight default (no validation window; NOT fitted on "
            "test). Ensemble test R² 0.978 on the common 182,952-row chronological "
            "test set (11 components with validation data; RF 0.973, LSTM 0.975, "
            "persistence 0.975).")
    if not _load_ensemble_weights():
        notes.append(
            "Ensemble weights unavailable (hybrid_config.json not found or "
            "unreadable); RF values served for all trained components.")
    if below:
        ck = _load_checkpoints() or {}
        parts = []
        for cid in below:
            m = (ck.get("rf", {}) or {}).get(cid, {}).get("metrics", {})
            vr = (m.get("val") or {}).get("R2")
            pr = (m.get("val_persistence") or {}).get("R2")
            parts.append(f"{cid} ({vr:.3f} vs {pr:.3f})" if vr is not None and pr is not None else cid)
        notes.append(
            "RF validation R² is below the persistence baseline for "
            + ", ".join(parts)
            + " — these predictions are weaker than carrying the last observed value forward.")
    if lstm_below:
        ck = _load_checkpoints() or {}
        parts = []
        for cid in lstm_below:
            m = (ck.get("lstm", {}) or {}).get(cid, {}).get("metrics", {})
            vr = (m.get("val") or {}).get("R2")
            pr = (m.get("val_persistence") or {}).get("R2")
            parts.append(f"{cid} ({vr:.3f} vs {pr:.3f})" if vr is not None and pr is not None else cid)
        notes.append(
            "LSTM validation R² is below the persistence baseline for "
            + ", ".join(parts)
            + " — these LSTM predictions are weaker than carrying the last observed value forward.")
    if no_val:
        notes.append(
            "No RF validation metrics for " + ", ".join(no_val)
            + " (no Aug–Sep 2025 validation window); served on the train-split fit only.")
    if lstm_no_val:
        notes.append(
            "No LSTM validation metrics for " + ", ".join(lstm_no_val)
            + " (no Aug–Sep 2025 validation window); LSTM trained on the train split only.")
    if _TF_IMPORT_ERROR is not None:
        notes.append(
            "LSTM unavailable at runtime: " + _TF_IMPORT_ERROR
            + "; RF values served for all trained components.")
    notes.append("Fixed reference thresholds guide interpretation only; they are not training targets.")
    if len(present) < len(RF_COMPONENTS):
        notes.append(
            f"Only {len(present)}/{len(RF_COMPONENTS)} RF model files are present in "
            f"{MODELS_DIR}; missing models are reported unavailable, never invented.")
    notes.append(
        "Coverage counts the 30 canonical components; C14/C16 are additional "
        "derived-only entries (C16 = min(1, C15/50) from the extracted or "
        "predicted C15; C14 = C13 built-up fraction when a C13 value exists).")
    return notes


def _build_report(lat: float, lon: float, name: str, date: str,
                  extracted_values: dict | None = None) -> dict:
    _load_ref()
    _load_checkpoints()
    report = report_skeleton()
    report["analysis_id"] = f"lc-{uuid.uuid4().hex[:12]}"
    report["model_version"] = MODEL_VERSION
    report["location"] = {"lat": lat, "lon": lon, "name": name}
    report["domain"] = _domain_status(lat, lon)
    report["scoring_version"] = SCORING_VERSION
    now = datetime.now(timezone.utc).isoformat()
    report["time"] = {"analysis_utc": now, "analyzed_at": now,
                      "observation_period": "2015-01-01 to 2025-12-31"}

    # Values upgrade: extracted values from the request win; otherwise
    # the stored extraction matching rounded lat/lon + date (falling
    # back to the latest extraction for this location, disclosed).
    stored_values, extraction_match = _stored_values_for(lat, lon, date)
    values = dict(stored_values or {})
    request_values = _normalize_extracted_values(extracted_values)
    values.update(request_values)
    if request_values:
        extraction_match = {
            "kind": "request",
            "detail": (f"{len(request_values)} extracted value(s) supplied "
                       "in the analyze request"
                       + (f"; {len(stored_values)} more from the stored "
                          "extraction for this location/date."
                          if stored_values else ".")),
        }
    extracted_cids = sorted(values)

    # C15 first: C16 derives from its value. Every component is
    # guarded: partial failure renders unavailable rows + the scores
    # that did compute, never a hard error.
    c15 = _safe_component_result("C15", lat, lon, date,
                                 extracted=values.get("C15"))
    c15_extracted = _as_float((values.get("C15") or {}).get("value"))
    c15_value = c15_extracted if c15_extracted is not None else (
        c15["value"] if c15["availability"] in ("available", "derived") else None)
    comps = {}
    for cid in CANONICAL_COMPONENTS:
        comps[cid] = c15 if cid == "C15" else _safe_component_result(
            cid, lat, lon, date, extracted=values.get(cid))
    # Derived-only extras (not canonical components).
    c13_value = comps.get("C13", {}).get("value")
    comps["C14"] = _safe_component_result(
        "C14", lat, lon, date, extracted=values.get("C14"),
        c13_value=c13_value)
    comps["C16"] = _safe_component_result(
        "C16", lat, lon, date, c15_value=c15_value,
        extracted=values.get("C16"))
    report["components"] = comps

    n_avail = sum(1 for cid in CANONICAL_COMPONENTS
                  if comps[cid]["availability"] in ("available", "derived", "proxy", "measured"))
    present, _missing = _model_inventory()
    report["data_quality"] = {
        "coverage_pct": round(100 * n_avail / len(CANONICAL_COMPONENTS), 1),
        "n_components_available": n_avail,
        "n_components_total": len(CANONICAL_COMPONENTS),
        "n_components_extracted": len(
            [c for c in extracted_cids if c in CANONICAL_COMPONENTS]),
        "extracted_components": extracted_cids,
        "extraction_match": extraction_match,
        "notes": _data_quality_notes(n_avail, present, extracted_cids,
                                     extraction_match),
    }

    # Indices — DETAILED index-wise analysis (same as v3).
    indices = {}
    index_details = {}
    for ikey in INDICES:
        idef = INDEX_DEFS[ikey]
        try:
            detail = build_index_detail(ikey, idef, comps, lat, lon)
        except Exception as e:  # noqa: BLE001 - one index must not sink the report
            detail = {
                "score": None, "label": "Unavailable", "status": "unavailable",
                "components": [{"id": cid,
                                "name": comps.get(cid, {}).get("name", cid),
                                "value": comps.get(cid, {}).get("value"),
                                "unit": comps.get(cid, {}).get("unit"),
                                "score": comps.get(cid, {}).get("score"),
                                "label": comps.get(cid, {}).get("label"),
                                "availability": comps.get(cid, {}).get(
                                    "availability", "unavailable"),
                                "note": comps.get(cid, {}).get("note")}
                               for cid in idef["components"]],
                "warnings": [], "interventions": [], "examples": [],
                "prediction": None,
                "error": f"Index detail failed ({type(e).__name__}: {e})",
            }
        index_details[ikey] = detail
        indices[ikey] = {
            "key": ikey,
            "name": idef["name"],
            "category": idef["category"],
            "description": idef["description"],
            "target": idef["target"],
            "score": detail["score"],
            "label": detail["label"],
            "status": detail["status"],
            "components": idef["components"],
            "n_components_scored": sum(1 for c in detail["components"] if c["score"] is not None),
            "n_components_proxy": sum(1 for c in detail["components"] if c["availability"] == "proxy"),
            "n_components_unavailable": sum(1 for c in detail["components"] if c["availability"] == "unavailable"),
            "method": "mean of available component scores",
            "detail": detail,  # Full index-wise breakdown
        }
    report["indices"] = indices

    # Scoring v2.1: Overall (all 9 indices) and HWI (only the 6 wellbeing
    # indices AQHI/UHVI/GEAI/WSII/HAI/SCI) are separate aggregates with
    # separate renormalisation and Partial coverage. Never set equal.
    def _aggregate(weights, builder, partial_name):
        wsum = wtot = 0.0
        available, missing = [], []
        for ikey, w in weights.items():
            s = indices[ikey]["score"]
            if s is not None:
                wsum += w * s; wtot += w; available.append(ikey)
            else:
                missing.append(ikey)
        score = round(wsum / wtot, 1) if wtot else None
        total = sum(weights.values())
        cov = round(100 * wtot / total, 1) if total else 0
        if score is not None and cov < 100:
            label = f"Partial {partial_name} ({cov}% weight coverage)"
        elif score is not None:
            label = score_label(score)
        else:
            label = "Unavailable"
        try:
            detail = builder(score, label, indices, weights)
        except Exception as e:  # noqa: BLE001 - score itself already computed
            detail = {"score": score, "label": label,
                      "error": f"{partial_name} detail failed ({type(e).__name__}: {e})"}
        detail.setdefault("score", score)
        detail.setdefault("label", label)
        detail.update({"weight_coverage_pct": cov, "available_indices": available,
                       "missing_indices": missing, "is_partial": cov < 100,
                       "status": label, "version": HWI_VERSION,
                       "weights": dict(weights)})
        return score, label, detail

    hwi, hwi_label, hwi_detail = _aggregate(HWI_WEIGHTS, build_hwi_detail, "HWI")
    report["hwi"] = hwi_detail
    overall, overall_label, overall_detail = _aggregate(
        OVERALL_WEIGHTS, build_overall_detail, "Overall")
    report["overall"] = overall_detail
    report["overall_score"] = overall

    # Warnings aggregated from index details (naming specific components).
    warnings = []
    for ikey, detail in index_details.items():
        for w in detail.get("warnings") or []:
            warnings.append({
                "severity": w["severity"],
                "index": ikey,
                "index_name": detail["name"],
                "component": w["component_id"],
                "component_name": w["component_name"],
                "message": w["message"],
                "confidence": "model-based",
            })
    if not report["domain"]["in_study_area"]:
        warnings.append({"severity": "high", "index": None,
                         "index_name": None, "component": None,
                         "component_name": None,
                         "message": report["domain"]["warning"],
                         "confidence": "domain-check"})
    report["warnings"] = warnings

    # Index-wise detailed analysis.
    report["index_analysis"] = index_details

    # Aggregate interventions by stakeholder level across all indices.
    agg = {"individual": [], "community": [], "industrial": [], "government": []}
    for ikey, detail in index_details.items():
        for level in agg:
            for item in (detail.get("interventions") or {}).get(level, []):
                agg[level].append(f"[{ikey}] {item}")
    report["recommendations"] = agg

    # Detailed examples aggregated.
    all_examples = []
    for ikey, detail in index_details.items():
        for ex in detail.get("examples") or []:
            all_examples.append({"index": ikey, **ex})
    report["case_studies"] = all_examples

    # Predictions per index.
    report["index_predictions"] = {k: v.get("prediction") for k, v in index_details.items()}

    report["analysis"] = {
        "summary": f"Overall {overall} ({overall_label}), HWI {hwi} ({hwi_label}) at {name}. "
                   f"{n_avail}/{len(CANONICAL_COMPONENTS)} canonical components scored. "
                   f"{len(warnings)} warning(s).",
        "findings": [f"{c['name']}: {c['label']} (score {c['score']})"
                     for cid, c in comps.items()
                     if c["label"] in ("Poor", "Harmful")][:10],
        "risks": [w["component_name"] for w in warnings[:5]],
    }
    report["forecasts"] = {
        "horizon": "next 7 days (short-term only)",
        "values": [], "uncertainty": "not calibrated",
        "note": "Training data spans 2015–2025; long-term forecasts are not validated. See index_predictions for scenario-based outlooks.",
    }
    # Historical Trends: real 90-day daily history (Open-Meteo archive +
    # air quality, fetched server-side in parallel, ~8 s timeout,
    # payload-cached per lat/lon/window). Dynamic components
    # (C01-C06/C09/C10/C15) are scored with the same _score /
    # CANONICAL_META / fixed-reference rows as the current report;
    # every other component is held_static at its current score.
    # Failure degrades to an empty history with a note — it must never
    # sink the report or invent values. See history.py.
    try:
        _hist_timeout = float(os.environ.get("LUPUS_HISTORY_TIMEOUT_S", "8"))
    except (TypeError, ValueError):
        _hist_timeout = 8.0
    try:
        report["history"] = build_history(
            lat, lon, date,
            {cid: comps[cid].get("score") for cid in CANONICAL_COMPONENTS},
            _score, CANONICAL_META, _load_ref(), INDEX_DEFS,
            OVERALL_WEIGHTS, HWI_WEIGHTS, CANONICAL_COMPONENTS,
            today=_today_dhaka().date(),
            timeout=max(1.0, min(30.0, _hist_timeout)))
    except Exception as e:  # noqa: BLE001 - history must not sink the report
        _h_start, _h_end, _h_req, _h_capped = history_range(
            date, _today_dhaka().date())
        report["history"] = empty_history(
            f"Historical trends unavailable ({type(e).__name__}: {e}); "
            "no history was fabricated.",
            {"start": _h_start.isoformat(), "end": _h_end.isoformat(),
             "days": 90, "requested_end": _h_req.isoformat(),
             "capped_to_today": _h_capped},
            CANONICAL_COMPONENTS, INDICES,
            [cid for cid in CANONICAL_COMPONENTS
             if cid not in DYNAMIC_COMPONENTS])
    ck = _load_checkpoints() or {}
    master = ck.get("master", {}) if isinstance(ck, dict) else {}
    lstm_present, _lstm_missing = _lstm_inventory()
    artifacts: dict[str, Any] = {
        "rf_models_dir": str(MODELS_DIR),
        "rf_model_files": [f"rf_model_{cid}.joblib" for cid in present],
        "lstm_model_files": [f"lstm_model_{cid}.keras" for cid in lstm_present],
        "lstm_scalers_file": "lstm_scalers.joblib",
        "lstm_status": _lstm_status(),
        "ensemble_status": _ensemble_status,
        "ensemble_weights_source": (
            str(_resolve_hybrid_config()) if _resolve_hybrid_config() is not None
            else "hybrid_config.json not found"),
    }
    if master.get("size_bytes") is not None:
        artifacts["master_size_bytes"] = master["size_bytes"]
    if master.get("sha256_prefix"):
        artifacts["master_sha256_prefix"] = master["sha256_prefix"]
    # Structured aggregate performance for the dashboard Performance tab.
    # Same numbers as the docstring / data-quality notes / provenance
    # limitations above, in machine-readable form (the tab previously had
    # only note text to read, so it could not render the aggregate).
    report["model_performance"] = dict(MODEL_PERFORMANCE)
    report["provenance"] = {
        "model_artifacts": artifacts,
        "data_sources": ["master 2015–2025 (30 components)",
                         "fixed_reference_30.csv (32 canonical entries)"]
                        + (["Open-Meteo archive + air-quality daily history "
                            "(90 days; dynamic C01-C06/C09/C10/C15, other "
                            "components held static at current score)"]
                           if report["history"].get("timestamps") else []),
        "limitations": report["data_quality"]["notes"] + [
            "Ensemble test evidence (§14b, R² 0.978) covers the 11 components with "
            "validation data on the common test set; the 7 no-validation components "
            "use the 0.5/0.5 equal-weight default and have no ensemble test score.",
            "LSTM sequences are median-conditioned unless an extracted value "
            "conditions them (constant around that value; no day-to-day shape "
            "is invented from a single extracted mean).",
            "Components without an extracted value use median-feature "
            "inference: predictions conditioned on training medians, not on "
            "observed recent history. Extracted/static-reference values are "
            "labelled per component (value_source, actual_date, fallback).",
        ],
    }

    errors = validate_report(report)
    if errors:
        # Render what computed (partial extraction / partial models)
        # with the validation problems disclosed, instead of a 500.
        report["data_quality"]["notes"] = list(
            report["data_quality"].get("notes") or []) + [
            "Report validation problems (scores shown are the ones that "
            f"computed): {errors}"]
        report["validation_errors"] = errors
    return report


def _degraded_report(lat: float, lon: float, name: str, date: str,
                     error: Exception) -> dict:
    """Last-resort schema-shaped report when report building itself
    fails: every component explicitly unavailable, no invented score,
    HTTP 200 so the dashboard renders the honest state."""
    report = report_skeleton()
    report["analysis_id"] = f"lc-{uuid.uuid4().hex[:12]}"
    report["model_version"] = MODEL_VERSION
    report["location"] = {"lat": lat, "lon": lon, "name": name}
    now = datetime.now(timezone.utc).isoformat()
    report["time"] = {"analysis_utc": now, "analyzed_at": now,
                      "observation_period": "2015-01-01 to 2025-12-31"}
    note = (f"Analysis degraded ({type(error).__name__}: {error}); "
            "no score invented. Retry when the model service is healthy.")
    report["components"] = {
        cid: _unavailable_component(cid, note)
        for cid in list(CANONICAL_COMPONENTS) + ["C14", "C16"]}
    report["indices"] = {
        ikey: {"key": ikey, "name": INDEX_DEFS[ikey]["name"],
               "category": INDEX_DEFS[ikey]["category"],
               "description": INDEX_DEFS[ikey]["description"],
               "target": INDEX_DEFS[ikey]["target"],
               "score": None, "label": "Unavailable",
               "status": "unavailable",
               "components": INDEX_DEFS[ikey]["components"],
               "n_components_scored": 0, "n_components_proxy": 0,
               "n_components_unavailable": len(INDEX_DEFS[ikey]["components"]),
               "method": "mean of available component scores",
               "detail": None}
        for ikey in INDICES}
    report["index_analysis"] = {}
    report["index_predictions"] = {ikey: None for ikey in INDICES}
    report["hwi"] = {"score": None, "label": "Unavailable",
                     "method": report["hwi"].get("method"),
                     "weight_coverage_pct": 0, "available_indices": [],
                     "missing_indices": list(HWI_WEIGHTS),
                     "is_partial": True}
    report["overall"] = {"score": None, "label": "Unavailable",
                         "method": report["overall"].get("method"),
                         "weight_coverage_pct": 0, "available_indices": [],
                         "missing_indices": list(OVERALL_WEIGHTS),
                         "is_partial": True}
    report["overall_score"] = None
    report["data_quality"] = {
        "coverage_pct": 0.0, "n_components_available": 0,
        "n_components_total": len(CANONICAL_COMPONENTS),
        "notes": [note,
                  "Median-conditioned analysis normally renders despite "
                  "partial extraction; this degraded report means the "
                  "model service itself failed."]}
    report["analysis"] = {"summary": f"Analysis unavailable at {name}. {note}",
                          "findings": [], "risks": []}
    report["forecasts"] = {"horizon": "next 7 days (short-term only)",
                           "values": [], "uncertainty": "not calibrated",
                           "note": note}
    # Same frontend history shape as a normal report, honestly empty.
    _h_start, _h_end, _h_req, _h_capped = history_range(
        date, _today_dhaka().date())
    report["history"] = empty_history(
        f"Historical trends unavailable: {note}",
        {"start": _h_start.isoformat(), "end": _h_end.isoformat(),
         "days": 90, "requested_end": _h_req.isoformat(),
         "capped_to_today": _h_capped},
        CANONICAL_COMPONENTS, INDICES,
        [cid for cid in CANONICAL_COMPONENTS
         if cid not in DYNAMIC_COMPONENTS])
    report["model_performance"] = dict(MODEL_PERFORMANCE)
    report["provenance"] = {"model_artifacts": {},
                            "data_sources": [],
                            "limitations": [note]}
    return report


def _append_jsonl(path: Path, record: dict) -> None:
    """Append one JSON line; logging must never break a response."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(record, default=str) + "\n")
    except Exception:
        pass


def _log_analysis(report: dict, lat: float, lon: float, name: str, date: str) -> None:
    _append_jsonl(LOG_DIR / "analysis_log.jsonl", {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "lat": lat, "lon": lon, "name": name, "date": date,
        "model_version": MODEL_VERSION,
        "analysis_id": report.get("analysis_id"),
        "components": {
            cid: {"value": c.get("value"), "rf_value": c.get("rf_value"),
                  "lstm_value": c.get("lstm_value"),
                  "ensemble_value": c.get("ensemble_value"),
                  "model_used": c.get("model_used"),
                  "availability": c.get("availability"),
                  "value_source": c.get("value_source"),
                  "extracted_value": c.get("extracted_value")}
            for cid, c in report.get("components", {}).items()
        },
    })


# ---------- Request models ----------

class AnalyzeRequest(BaseModel):
    lat: float
    lon: float
    name: str = "Selected location"
    date: str | None = None
    # Values upgrade: optional per-component extracted values, either
    # {cid: number} or {cid: {value, source, actual_date, fallback,
    # unit, status, detail, score}}. When omitted, the stored
    # extraction matching rounded lat/lon + date is used if present.
    extracted_values: dict | None = None
    extraction_id: str | None = None

    @field_validator("lat")
    @classmethod
    def _lat(cls, v):
        if not -90 <= v <= 90: raise ValueError("latitude out of range")
        return v

    @field_validator("lon")
    @classmethod
    def _lon(cls, v):
        if not -180 <= v <= 180: raise ValueError("longitude out of range")
        return v


# ---------- Routes ----------

@app.get("/")
def root():
    present, missing = _model_inventory()
    lstm_present, lstm_missing = _lstm_inventory()
    return {
        "service": "Lupus Cortex Model Service v4",
        "schema_version": SCHEMA_VERSION,
        "model_version": MODEL_VERSION,
        "status": "ok" if not missing and not lstm_missing else "degraded",
        "rf_models_available": len(present),
        "rf_models_missing": missing,
        "lstm_models_available": len(lstm_present),
        "lstm_models_missing": lstm_missing,
        "ensemble_status": _ensemble_status,
        "endpoints": ["/health", "/predict", "/api/analyze", "/api/dashboard",
                      "/api/extract", "/api/scenario", "/api/verify-key",
                      "/api/proxy/openaq", "/api/proxy/worldpop", "/api/overpass",
                      "/api/proxy/power", "/api/proxy/airquality", "/api/report/live",
                      "/api/chat"],
        "docs": "/docs",
    }


@app.get("/health")
def health():
    present, missing = _model_inventory()
    lstm_present, lstm_missing = _lstm_inventory()
    stats_ok = STATS_PATH.exists()
    rf_branch = (f"operational ({len(present)} models)" if not missing
                 else f"degraded ({len(present)}/{len(RF_COMPONENTS)} models)")
    if not stats_ok:
        rf_branch = f"degraded — preprocessing stats missing: {STATS_PATH}"
    weights = _load_ensemble_weights()
    return {
        "status": "ok" if not missing and stats_ok else "degraded",
        "schema_version": SCHEMA_VERSION,
        "model_version": MODEL_VERSION,
        "branches": {
            "rf": rf_branch,
            "lstm": _lstm_status() + f" (trained {_lstm_trained_count()}/18 in checkpoints)",
            "ensemble": _ensemble_status,
        },
        "rf_models_available": len(present),
        "rf_models": present,
        "rf_models_missing": missing,
        "lstm_models_available": len(lstm_present),
        "lstm_models": lstm_present,
        "lstm_models_missing": lstm_missing,
        "ensemble_weights_available": len(weights),
        "stats_file_present": stats_ok,
        "checkpoints_present": CHECKPOINTS_PATH.exists(),
        "hybrid_config_present": _resolve_hybrid_config() is not None,
    }


@app.post("/predict")
def predict(req: AnalyzeRequest):
    date = req.date or "2025-12-15"
    rf_out, lstm_out, ens_out = {}, {}, {}
    stored_values, _match = _stored_values_for(req.lat, req.lon, date)
    values = dict(stored_values or {})
    values.update(_normalize_extracted_values(req.extracted_values))
    weights = _load_ensemble_weights()
    for cid in RF_COMPONENTS:
        ext = _as_float((values.get(cid) or {}).get("value"))
        rf_value, _err = _predict_rf(cid, req.lat, req.lon, date,
                                     extracted_value=ext)
        lstm_value, _lerr = _predict_lstm(cid, date, extracted_value=ext)
        rf_out[cid] = rf_value
        lstm_out[cid] = lstm_value
        w = weights.get(cid)
        if w is None:
            ens_out[cid] = rf_value
        else:
            ens_value, _used = _blend(rf_value, lstm_value, w)
            ens_out[cid] = ens_value
    return {"schema_version": SCHEMA_VERSION, "model_version": MODEL_VERSION,
            "predictions": rf_out,
            "lstm_predictions": lstm_out,
            "ensemble_predictions": ens_out,
            "ensemble_weights": {c: {"rf": w["rf"], "lstm": w["lstm"],
                                     "source": w["source"]}
                                 for c, w in weights.items()},
            "value_sources": {
                c: (f"extracted:{values[c].get('source') or 'bundle'}"
                    if c in values else "median-conditioned")
                for c in rf_out},
            "units": {c: CANONICAL_META[c][1] for c in rf_out}}


@app.post("/api/analyze")
def analyze(req: AnalyzeRequest):
    date = req.date or "2025-12-15"
    try:
        report = _build_report(req.lat, req.lon, req.name, date,
                               extracted_values=req.extracted_values)
    except Exception as e:  # noqa: BLE001 - render honest degraded report
        report = _degraded_report(req.lat, req.lon, req.name, date, e)
    _log_analysis(report, req.lat, req.lon, req.name, date)
    return report


class LiveReportRequest(AnalyzeRequest):
    # Perf: index='AQHI'|'HWI'|... searches only that tab's sources on
    # demand; report=the /api/analyze report the client already holds, so
    # narrating it does not re-run the model. Both optional: omitted =
    # full report, model re-run (old behaviour).
    index: str | None = None
    report: dict | None = None


@app.post("/api/report/live")
def live_report(req: LiveReportRequest):
    """Fresh natural-language report: model scores + randomised live web
    search (nothing cached/canned). See live_report.py. Per-index when
    req.index is given — the dashboard's on-demand tab path."""
    from live_report import build_live_report, INDEX_TOPICS
    if req.index is not None and req.index != "HWI" and req.index not in INDEX_TOPICS:
        raise HTTPException(status_code=422, detail=f"unknown index {req.index!r}")
    report = req.report if (isinstance(req.report, dict)
                            and isinstance(req.report.get("indices"), dict)
                            and req.report["indices"]) else None
    if report is None:
        date = req.date or "2025-12-15"
        try:
            report = _build_report(req.lat, req.lon, req.name, date,
                                   extracted_values=req.extracted_values)
        except Exception as e:
            report = _degraded_report(req.lat, req.lon, req.name, date, e)
    try:
        return build_live_report(report, only_index=req.index)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


class ChatHistoryMessage(BaseModel):
    # Accepts both shapes the frontend may send: {role, content} and the
    # chatbot stub's {type, content} (text also accepted for content).
    role: str | None = Field(default=None, max_length=20)
    type: str | None = Field(default=None, max_length=20)
    content: str | None = Field(default=None, max_length=4000)
    text: str | None = Field(default=None, max_length=4000)


class ChatRequest(BaseModel):
    """AI Chat: free-text question about a report the client holds.

    No LLM exists in this service — chat.py is a rule/template intent
    engine grounded in the supplied report (plus optional Scenario Lab
    result). Live web search runs only when the question explicitly
    asks for external evidence / a case study. Caps: message 2000
    chars, history 20 messages of 4000 chars (the engine further
    trims to the last 12 / 2000 chars). report/scenario are optional:
    without a scored report the answer honestly prompts the user to
    run an analysis instead of inventing values.
    """
    message: str = Field(..., min_length=1, max_length=2000)
    history: list[ChatHistoryMessage] = Field(default_factory=list,
                                              max_length=20)
    report: dict | None = None
    scenario: dict | None = None

    @field_validator("message")
    @classmethod
    def _message(cls, v):
        v = v.strip()
        if not v:
            raise ValueError("message must not be empty")
        return v


@app.post("/api/chat")
def chat(req: ChatRequest):
    """Conversational answer grounded in the supplied report.

    Returns {answer, sources, grounded_in, suggestions, method}.
    sources is non-empty only for external/case-study questions, where
    live_report's strict-relevance live search is reused and cited.
    """
    from chat import answer_chat
    history = [{"role": item.role or item.type or "user",
                "content": item.content or item.text or ""}
               for item in req.history]
    scenario = req.scenario
    if scenario is None and isinstance(req.report, dict):
        scenario = req.report.get("scenario")
    return answer_chat(req.message, history=history, report=req.report,
                       scenario=scenario if isinstance(scenario, dict)
                       else None)


@app.post("/api/dashboard")
def dashboard(req: AnalyzeRequest):
    """Alias of /api/analyze. Returns schema v3."""
    return analyze(req)


@app.post("/api/verify-key")
def verify_key(payload: dict):
    """Verify a provider API key server-side. The key value is used for
    this one upstream check only — never logged, never stored.
    OpenAQ/CAMS cannot be checked from the browser (CORS preflight /
    no CORS), so the frontend delegates here; Earthdata stays
    browser-direct. Returns the frontend's verify-result shape."""
    import urllib.request
    import urllib.error
    provider = str(payload.get("provider", ""))
    value = str(payload.get("value", ""))
    if not value:
        return {"ok": False, "status": "invalid", "error": "Empty key.", "transient": False}
    if provider == "openaq":
        req = urllib.request.Request(
            "https://api.openaq.org/v3/locations?limit=1",
            headers={"X-API-Key": value, "Accept": "application/json"})
    elif provider == "cams":
        import re as _re
        _v = value.strip()
        _uuid = _re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", _v)
        _legacy = ":" in _v and not _v.startswith(":") and not _v.endswith(":")
        if not (_uuid or _legacy):
            return {"ok": False, "status": "invalid",
                    "error": "CAMS ADS key must be a personal access token (UUID) or legacy uid:key.", "transient": False}
        # Real ADS auth check (live-tested 2026-12-23): the retrieve
        # jobs list requires authentication -- a dummy token returns
        # 401 "Authentication failed", a valid personal access token
        # returns 200. This moves CAMS Pending -> Verified/invalid
        # without submitting a retrieve job or downloading data. The
        # token is sent once as PRIVATE-TOKEN, never logged/stored.
        # Legacy uid:key: the token part after the colon is sent.
        token = _v.split(":", 1)[1] if _legacy and not _uuid else _v
        req = urllib.request.Request(
            "https://ads.atmosphere.copernicus.eu/api/retrieve/v1/jobs?limit=1",
            headers={"PRIVATE-TOKEN": token, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=25) as res:
                code = res.status
        except urllib.error.HTTPError as e:
            code = e.code
        except Exception:
            return {"ok": True, "status": "pending", "error": "",
                    "transient": True}
        if code == 200:
            return {"ok": True, "status": "verified", "error": "",
                    "transient": False}
        if code in (401, 403):
            return {"ok": False, "status": "invalid", "transient": False,
                    "error": "CAMS ADS rejected the token (HTTP %d). "
                             "Regenerate it in ADS and try again." % code}
        return {"ok": True, "status": "pending", "error": "",
                "transient": True}
    else:
        return {"ok": False, "status": "invalid",
                "error": "Unknown provider.", "transient": False}
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            code = res.status
    except urllib.error.HTTPError as e:
        code = e.code
    except Exception:
        return {"ok": False, "status": "invalid", "transient": True,
                "error": "Backend could not reach the provider. Try again."}
    if code == 200:
        return {"ok": True, "status": "verified", "error": "", "transient": False}
    if code in (401, 403):
        return {"ok": False, "status": "invalid", "transient": False,
                "error": "Provider rejected the key (HTTP %d). Check the key and try again." % code}
    return {"ok": False, "status": "invalid", "transient": True,
            "error": "Provider returned HTTP %d — key could not be verified. Try again." % code}


# ---------- Extraction proxies (OpenAQ / WorldPop) ----------
# Browser-direct calls fail CORS: OpenAQ's gateway answers the
# X-API-Key preflight (OPTIONS) with 401 and no Allow-Methods/Headers,
# and WorldPop sends no Access-Control-Allow-Origin at all (www also
# 301-redirects to hub.worldpop.org). These endpoints make the upstream
# call server-side instead. The OpenAQ key is supplied per-request,
# used for that request's upstream call(s) only, and is never logged
# or stored. Responses mirror /api/verify-key: HTTP 200 with
# {ok, status, error, transient} so the frontend can show a graceful
# needs-key / queued / error state instead of "Failed to fetch".

def _proxy_error(status, error, transient, upstream_status=None):
    out = {"ok": False, "status": status, "error": error,
           "transient": bool(transient)}
    if upstream_status is not None:
        out["upstream_status"] = upstream_status
    return out


def _openaq_get(path, value):
    """One server-side OpenAQ GET. Returns (code, parsed_json_or_None).
    Raises nothing; network failure is (None, None) after retries.
    The key travels only in the X-API-Key header and never appears
    in any message."""
    import urllib.request
    import urllib.error
    req = urllib.request.Request(
        "https://api.openaq.org/v3" + path,
        headers={"X-API-Key": value, "Accept": "application/json"})
    for _attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=20) as res:
                return res.status, json.loads(
                    res.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            return e.code, None
        except Exception:
            continue  # transient network/truncation: retry
    return None, None


def _openaq_key(payload):
    return str(payload.get("value") or payload.get("api_key")
               or payload.get("key") or "").strip()


def _openaq_rejected(code):
    if code in (401, 403):
        return _proxy_error(
            "invalid",
            "OpenAQ rejected the key (HTTP %d). Check the key and try again." % code,
            False, code)
    if code is None:
        return _proxy_error(
            "error", "Backend could not reach OpenAQ. Try again.", True)
    return _proxy_error(
        "error", "OpenAQ returned HTTP %d. Try again." % code, True, code)


@app.post("/api/proxy/openaq/locations")
def proxy_openaq_locations(payload: dict):
    """Proxy GET /v3/locations?coordinates=lat,lng&radius&limit."""
    value = _openaq_key(payload)
    if not value:
        return _proxy_error("invalid", "Empty OpenAQ key.", False)
    try:
        lat = float(payload.get("lat"))
        lng = float(payload.get("lng", payload.get("lon")))
    except (TypeError, ValueError):
        return _proxy_error("error", "lat/lng are required numbers.", False)
    if not (-90 <= lat <= 90 and -180 <= lng <= 180):
        return _proxy_error("error", "lat/lng out of range.", False)
    try:
        radius = int(payload.get("radius", 25000))
        limit = int(payload.get("limit", 10))
    except (TypeError, ValueError):
        return _proxy_error("error", "radius/limit must be integers.", False)
    radius = max(100, min(radius, 25000))
    limit = max(1, min(limit, 10))
    code, data = _openaq_get(
        "/locations?coordinates=%s,%s&radius=%d&limit=%d"
        % (lat, lng, radius, limit), value)
    if code != 200 or not isinstance(data, dict):
        return _openaq_rejected(code)
    results = data.get("results") if isinstance(data.get("results"), list) else []
    return {"ok": True, "status": "ok" if results else "not-found",
            "results": results}


@app.post("/api/proxy/openaq/latest")
def proxy_openaq_latest(payload: dict):
    """Proxy GET /v3/locations/{location_id}/latest?limit=100."""
    value = _openaq_key(payload)
    if not value:
        return _proxy_error("invalid", "Empty OpenAQ key.", False)
    try:
        location_id = int(payload.get("location_id"))
    except (TypeError, ValueError):
        return _proxy_error("error", "location_id is a required integer.", False)
    if location_id <= 0:
        return _proxy_error("error", "location_id must be positive.", False)
    code, data = _openaq_get(
        "/locations/%d/latest?limit=100" % location_id, value)
    if code != 200 or not isinstance(data, dict):
        return _openaq_rejected(code)
    results = data.get("results") if isinstance(data.get("results"), list) else []
    return {"ok": True, "status": "ok" if results else "not-found",
            "results": results}


@app.post("/api/proxy/openaq")
def proxy_openaq(payload: dict):
    """Aggregated C01-C06 leg: locations within radius + latest
    measurements at the nearest few, in one request so the key is
    supplied once. Returns {ok, status, locations, counts, raw}."""
    loc = proxy_openaq_locations(payload)
    if not loc.get("ok"):
        return loc
    locations = loc.get("results") or []
    if not locations:
        return {"ok": True, "status": "not-found", "locations": 0,
                "counts": {}, "raw": []}
    value = _openaq_key(payload)
    counts, raw = {}, []
    for entry in locations[:5]:
        loc_id = entry.get("id") if isinstance(entry, dict) else None
        if loc_id is None:
            continue
        code, data = _openaq_get("/locations/%s/latest?limit=100" % loc_id, value)
        if code in (401, 403):
            return _openaq_rejected(code)
        if code != 200 or not isinstance(data, dict):
            continue  # one station failing must not sink the leg
        for m in data.get("results") or []:
            param = (m.get("parameter") or {}).get("name")
            if not param:
                continue
            counts[param] = counts.get(param, 0) + 1
            raw.append({"parameter": param, "value": m.get("value"),
                        "unit": m.get("unit"),
                        "datetime": (m.get("datetime") or {}).get("utc"),
                        "location_id": m.get("locationId")})
    return {"ok": True, "status": "ok", "locations": len(locations),
            "counts": counts, "raw": raw}


_worldpop_cache: dict = {}  # iso3 -> (epoch, result); catalogue is static
_WORLDPOP_CACHE_TTL = 6 * 3600


def _worldpop_catalogue(iso3):
    """Server-side WorldPop catalogue lookup (hub host; www 301s there
    and neither sends CORS headers). Returns the trimmed shape the
    frontend needs — dataset count + years, not the full payload."""
    import re as _re
    import time as _time
    import urllib.request
    import urllib.error
    iso3 = str(iso3 or "").strip().upper()
    if not _re.fullmatch(r"[A-Z]{3}", iso3):
        return _proxy_error("error", "iso3 must be a 3-letter country code.", False)
    cached = _worldpop_cache.get(iso3)
    if cached and _time.time() - cached[0] < _WORLDPOP_CACHE_TTL:
        return cached[1]
    # The hub answers chunked with Connection: close and the body is
    # intermittently truncated mid-JSON (observed 2026-12-22: most
    # BGD reads cut at 8-32 KB of the full 38,629 bytes; roughly
    # 1 in 6-10 reads completes through this network). Race concurrent
    # reads per round and take the first that parses — a complete
    # read is unambiguous because it parses as JSON.
    import concurrent.futures

    def _fetch_once():
        req = urllib.request.Request(
            "https://hub.worldpop.org/rest/data/pop/wpgp?iso3=" + iso3,
            headers={"Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=15) as res:
                return res.status, json.loads(
                    res.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            return e.code, None
        except Exception:
            return None, None  # truncated / network

    code, data = None, None
    for _round in range(5):
        pool = concurrent.futures.ThreadPoolExecutor(max_workers=8)
        try:
            futures = [pool.submit(_fetch_once) for _ in range(8)]
            for fut in concurrent.futures.as_completed(futures):
                c, d = fut.result()
                if d is not None:
                    code, data = c, d
                    break
                if c is not None and c != 200:
                    code = c
        finally:
            pool.shutdown(wait=False, cancel_futures=True)
        if data is not None:
            break
    if data is None:
        if code is not None:
            return _proxy_error(
                "error", "WorldPop returned HTTP %d. Try again." % code,
                True, code)
        return _proxy_error("error",
                            "Backend could not reach WorldPop. Try again.", True)
    sets = data.get("data") if isinstance(data.get("data"), list) else []
    years = sorted({str(d.get("popyear")) for d in sets
                    if isinstance(d, dict) and d.get("popyear")})
    result = {"ok": True, "status": "ok" if sets else "not-found",
              "iso3": iso3, "datasets": len(sets), "years": years}
    if sets:
        _worldpop_cache[iso3] = (_time.time(), result)
    return result


@app.post("/api/proxy/worldpop")
def proxy_worldpop_post(payload: dict):
    """Proxy WorldPop wpgp catalogue for {iso3}. No key involved."""
    return _worldpop_catalogue(payload.get("iso3"))


@app.get("/api/proxy/worldpop")
def proxy_worldpop_get(iso3: str = ""):
    return _worldpop_catalogue(iso3)


# ---------- Overpass proxy + queued extraction legs ----------
# Live diagnosis 2026-12-23 (study bbox 22.80,89.24-24.80,91.31):
# overpass-api.de at capacity (502 "all query workers busy" / read
# timeouts), overpass.kumi.systems HTTP 200 with an HTML runtime-error
# page (no JSON), maps.mail.ru working with CORS "*" and a current
# OSM base (sequential counts: C23 209,638 highway ways, C25 1,187
# hospitals, C27 401 police/fire features). Parallel heavy counts get
# 504s, so counts run sequentially with mirror fallback. The frontend
# also had a query bug: C24's first clause carried no bbox (planet-wide
# query). Current OSM data exists for the study area; "no 2025
# study-area data" was false — counts are labelled with extraction
# date + OSM-base timestamp instead.
OVERPASS_ENDPOINTS = [
    e.strip() for e in os.environ.get(
        "LUPUS_OVERPASS_ENDPOINTS",
        "https://maps.mail.ru/osm/tools/overpass/api/interpreter,"
        "https://overpass-api.de/api/interpreter,"
        "https://overpass.kumi.systems/api/interpreter").split(",")
    if e.strip()]
# Whitelisted clauses only — arbitrary Overpass QL is never accepted
# from a client (no open proxy / SSRF surface). Every clause gets the
# bbox appended server-side.
OVERPASS_CLAUSES = {
    "C23": ['way["highway"]'],
    "C24": ['nwr["public_transport"]', 'nwr["highway"="bus_stop"]'],
    "C25": ['nwr["amenity"="hospital"]'],
    # C26 green-space features (same leisure classes as the validated
    # 5 km grid extraction, extract_osm_grid_5km.py).
    "C26": ['nwr["leisure"~"^(park|garden|nature_reserve|playground)$"]'],
    "C27": ['nwr["amenity"~"^(police|fire_station)$"]'],
}


def _valid_bbox(bbox) -> list[float] | None:
    """bbox = [minLng, minLat, maxLng, maxLat] (frontend order)."""
    try:
        vals = [float(v) for v in bbox]
    except (TypeError, ValueError):
        return None
    if len(vals) != 4:
        return None
    min_lng, min_lat, max_lng, max_lat = vals
    if not (-180 <= min_lng < max_lng <= 180
            and -90 <= min_lat < max_lat <= 90):
        return None
    # Public mirrors choke on huge areas; cap at ~4x4 degrees.
    if (max_lng - min_lng) > 4 or (max_lat - min_lat) > 4:
        return None
    return vals


def _overpass_query(cid: str, bbox: list[float]) -> str:
    min_lng, min_lat, max_lng, max_lat = bbox
    box = f"({min_lat},{min_lng},{max_lat},{max_lng})"
    clauses = "".join(f"{c}{box};" for c in OVERPASS_CLAUSES[cid])
    return f"[out:json][timeout:30];({clauses});out count;"


def _overpass_count(cid: str, bbox: list[float],
                    timeout_each: float = 35.0) -> dict:
    """Sequential mirror fallback. Returns a status dict; upstream
    failure is status 'queued' (retryable), never an exception/500.
    HTML-with-200 and remark-bearing responses are rejected."""
    import urllib.request
    import urllib.error
    import urllib.parse
    attempts = []
    query = _overpass_query(cid, bbox)
    for endpoint in OVERPASS_ENDPOINTS:
        host = endpoint.split("/")[2] if "://" in endpoint else endpoint
        req = urllib.request.Request(
            endpoint,
            data=urllib.parse.urlencode({"data": query}).encode(),
            headers={"User-Agent": "LupusCortex-model-service/4.0",
                     "Accept": "application/json",
                     "Content-Type": "application/x-www-form-urlencoded"})
        try:
            with urllib.request.urlopen(req, timeout=timeout_each) as res:
                body = res.read().decode("utf-8", "replace")
                code = res.status
        except urllib.error.HTTPError as e:
            attempts.append(f"{host}: HTTP {e.code}")
            continue
        except Exception as e:  # noqa: BLE001 - try next mirror
            attempts.append(f"{host}: {type(e).__name__}")
            continue
        try:
            data = json.loads(body)
        except (ValueError, TypeError):
            attempts.append(f"{host}: non-JSON response (HTTP {code})")
            continue
        elements = data.get("elements") if isinstance(data, dict) else None
        total = None
        if isinstance(elements, list) and elements:
            total = (elements[0].get("tags") or {}).get("total")
        if data.get("remark") or total is None:
            attempts.append(f"{host}: Overpass error response")
            continue
        count = int(total)
        return {
            "status": "ok" if count else "not-found",
            "count": count,
            "osm_base_timestamp": (data.get("osm3s") or {}).get(
                "timestamp_osm_base"),
            "extracted_at": datetime.now(timezone.utc).isoformat(),
            "endpoint": endpoint,
            "attempts": attempts,
        }
    return {"status": "queued", "count": None, "attempts": attempts,
            "extracted_at": datetime.now(timezone.utc).isoformat()}


@app.post("/api/overpass")
def overpass_proxy(payload: dict):
    """Current-OSM feature count for C23-C27 (whitelisted).
    Upstream failure returns HTTP 200 status 'queued', not an error.
    Counts are cached (file + memory, 7-day TTL); a fresh cached count
    is served with fallback='osm-cache' instead of re-querying."""
    cid = str(payload.get("component_id") or payload.get("id") or "")
    if cid not in OVERPASS_CLAUSES:
        raise HTTPException(
            status_code=422,
            detail=f"component_id must be one of {sorted(OVERPASS_CLAUSES)}")
    bbox = _valid_bbox(payload.get("bbox"))
    if bbox is None:
        raise HTTPException(
            status_code=422,
            detail="bbox must be [minLng, minLat, maxLng, maxLat], "
                   "ordered, within range, at most 4x4 degrees")
    result = _osm_count_cached(cid, bbox)
    result["component_id"] = cid
    result["detail"] = _osm_detail(cid, result)
    if result.get("count") is not None:
        derived = _osm_derived_entry(cid, result["count"], bbox, result)
        result["value"] = derived["value"]
        result["unit"] = derived["unit"]
        result["derived"] = derived
    return result


def _osm_detail(cid: str, result: dict) -> str:
    if result.get("count") is None:
        return ("Overpass mirrors unreachable from the backend ("
                + "; ".join(result.get("attempts") or ["no attempt"])
                + ") — queued for retry. Retrieval failure, not a "
                  "no-data result; current OSM data exists for the area.")
    when = f"extracted {str(result.get('extracted_at'))[:10]}"
    if result.get("osm_base_timestamp"):
        when += f" (OSM base {result['osm_base_timestamp']})"
    return (f"Current OpenStreetMap {when} via backend proxy "
            f"({result.get('endpoint')}): {result['count']} matching "
            "features in the area"
            + (" (served from the OSM count cache)" if result.get("fallback")
               else "")
            + ". Analysis derives the component value from this count "
              "with the validated count->index formula (C23: labelled "
              "highway-ways/km² proxy).")


# ---------- Values layer: alternative sources, caches, extraction store ----------
# Extraction carries VALUES. When the browser bundle has no numeric
# value for a component (queued / needs-key / not-found / evidence
# only), the backend fills it from a no-key alternative source and
# labels exactly what happened:
#   C08/C09/C10/C15  NASA POWER daily point (TS/T2M/RH2M/PRECTOTCORR)
#   C01-C06, C07     Open-Meteo air quality (CAMS-based, no key)
#   C17              Open-Meteo soil moisture (archive, then forecast)
#   C29a             Open-Meteo elevation
#   C23-C27          OpenStreetMap counts (cached, retry, derived index)
#   C20              SPI approximation from POWER precipitation climatology
#   C19              flood passthrough (CMR granule evidence, no value)
#   everything else  labelled static-reference value (not measured),
#                    incl. UNDRR C30a/C30b
# Every filled entry is {value, unit, source, actual_date,
# actual_start, actual_end, fallback, status, detail}. `fallback` is
# None for a direct value, else a short machine-readable label
# ('alternative-source', 'walk-back', 'osm-cache', 'osm-cache-stale',
# 'static-reference', combinations joined with '+').

CACHE_DIR = Path(os.environ.get("LUPUS_V4_CACHE_DIR") or LOG_DIR)
_file_caches: dict[str, dict] = {}
_cache_lock = threading.Lock()


def _as_float(x) -> float | None:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def _parse_date(s) -> datetime | None:
    s = str(s or "").strip()
    for fmt in ("%Y-%m-%d", "%Y%m%d"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            continue
    return None


def _today_dhaka() -> datetime:
    # Asia/Dhaka is UTC+6 year-round (no DST).
    return (datetime.now(timezone.utc) + timedelta(hours=6)).replace(tzinfo=None)


def _http_get_json(url: str, timeout: float = 30.0):
    """(http_code|None, parsed_json|None, error|None). Retries once on
    network failure; HTTP errors are returned, not raised."""
    import urllib.request
    import urllib.error
    last_err = None
    for _attempt in range(2):
        req = urllib.request.Request(
            url, headers={"Accept": "application/json",
                          "User-Agent": "LupusCortex-model-service/4.0"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                return res.status, json.loads(
                    res.read().decode("utf-8", "replace")), None
        except urllib.error.HTTPError as e:
            return e.code, None, f"HTTP {e.code}"
        except Exception as e:  # noqa: BLE001 - retry, then report
            last_err = f"{type(e).__name__}: {e}"
    return None, None, last_err


def _cache_load(name: str) -> dict:
    with _cache_lock:
        if name not in _file_caches:
            data = {}
            path = CACHE_DIR / f"{name}.json"
            if path.exists():
                try:
                    loaded = json.loads(path.read_text())
                    if isinstance(loaded, dict):
                        data = loaded
                except Exception:
                    data = {}
            _file_caches[name] = data
        return _file_caches[name]


def _cache_get(name: str, key: str, ttl_seconds: float):
    entry = _cache_load(name).get(key)
    if isinstance(entry, dict) and entry.get("stored_at") is not None:
        age = time.time() - float(entry["stored_at"])
        if age <= ttl_seconds:
            return entry.get("data"), age
    return None, None


def _cache_get_stale(name: str, key: str):
    entry = _cache_load(name).get(key)
    if isinstance(entry, dict) and entry.get("data") is not None:
        return entry["data"]
    return None


def _cache_put(name: str, key: str, data) -> None:
    cache = _cache_load(name)
    with _cache_lock:
        cache[key] = {"stored_at": time.time(), "data": data}
        try:
            CACHE_DIR.mkdir(parents=True, exist_ok=True)
            tmp = CACHE_DIR / f"{name}.json.tmp"
            tmp.write_text(json.dumps(cache))
            tmp.replace(CACHE_DIR / f"{name}.json")
        except Exception:
            pass  # cache is an optimisation; never break a response


# ----- NASA POWER daily point -----

POWER_COMPONENT_PARAMS = {  # component -> (POWER parameter, unit, status)
    "C08": ("TS", "°C", "derived"),        # earth skin temp = LST proxy
    "C09": ("T2M", "°C", "ok"),
    "C10": ("RH2M", "%", "ok"),
    "C15": ("PRECTOTCORR", "mm/day", "ok"),
}
POWER_PARAM_COMPONENTS = {v[0]: k for k, v in POWER_COMPONENT_PARAMS.items()}
_POWER_FILL = -999.0


def _power_fetch(lat: float, lon: float, start: datetime, end: datetime,
                 parameters: list[str]):
    """One POWER daily-point call (cached). Returns (means, actual)
    where actual[param] = {start, end, n, mean, min, max} over valid
    (non-fill) days, or (None, error_str)."""
    import urllib.parse
    key = (f"{lat:.3f},{lon:.3f}|{start:%Y%m%d}|{end:%Y%m%d}|"
           + ",".join(parameters))
    # Historical windows are immutable; recent ones still update.
    ttl = 30 * 86400 if end < _today_dhaka() - timedelta(days=30) else 6 * 3600
    cached, _age = _cache_get("power_cache", key, ttl)
    if cached is not None:
        return cached, None
    query = urllib.parse.urlencode({
        "parameters": ",".join(parameters), "community": "RE",
        "longitude": lon, "latitude": lat,
        "start": start.strftime("%Y%m%d"), "end": end.strftime("%Y%m%d"),
        "format": "JSON"})
    code, data, err = _http_get_json(
        "https://power.larc.nasa.gov/api/temporal/daily/point?" + query,
        timeout=40)
    if code != 200 or not isinstance(data, dict):
        return None, err or f"HTTP {code}"
    params = ((data.get("properties") or {}).get("parameter") or {})
    actual = {}
    for param in parameters:
        series = params.get(param) or {}
        valid = sorted(
            (d, float(v)) for d, v in series.items()
            if _as_float(v) is not None and float(v) > _POWER_FILL + 1)
        if valid:
            vals = [v for _d, v in valid]
            actual[param] = {
                "start": f"{valid[0][0][:4]}-{valid[0][0][4:6]}-{valid[0][0][6:]}",
                "end": f"{valid[-1][0][:4]}-{valid[-1][0][4:6]}-{valid[-1][0][6:]}",
                "n_days": len(vals),
                "mean": round(sum(vals) / len(vals), 4),
                "min": min(vals), "max": max(vals),
            }
    if actual:
        _cache_put("power_cache", key, actual)
    return actual, None


def _power_daily(lat: float, lon: float, start_s, end_s,
                 parameters: list[str] | None = None) -> dict:
    """NASA POWER daily means with walk-back.

    Returns {ok, status, source, requested:{start,end}, actual_start,
    actual_end, fallback, means:{param:mean}, parameters:{param:{...}},
    component_values:{cid:entry}, detail}. If the requested window is
    future or contains no valid days, the window is shifted back
    (length preserved, end capped at today) until valid data is found
    — fallback='walk-back' and the ACTUAL dates are reported. A window
    that is only partly valid (POWER lag) returns the valid part with
    actual dates and no walk-back."""
    parameters = [str(p).strip().upper() for p in (parameters or
                  ["T2M", "RH2M", "PRECTOTCORR", "TS"]) if str(p).strip()]
    parameters = [p for p in parameters if re.fullmatch(r"[A-Z0-9_]{2,20}", p)][:12]
    if not parameters:
        return {"ok": False, "status": "error", "error": "No valid POWER parameters.",
                "transient": False}
    today = _today_dhaka().replace(hour=0, minute=0, second=0, microsecond=0)
    end = _parse_date(end_s) or today
    start = _parse_date(start_s) or (end - timedelta(days=30))
    if start > end:
        start, end = end, start
    requested = {"start": start.strftime("%Y-%m-%d"),
                 "end": end.strftime("%Y-%m-%d")}
    length = max(1, (end - start).days + 1)
    # First attempt: requested window capped at today.
    attempts = []
    cur_end = min(end, today)
    cur_start = start if start <= today else today - timedelta(days=length - 1)
    if cur_start > cur_end:
        cur_start = cur_end - timedelta(days=length - 1)
    actual, last_err = None, None
    for step in range(13):  # walk back up to ~a year of windows
        attempts.append((cur_start.strftime("%Y-%m-%d"),
                         cur_end.strftime("%Y-%m-%d")))
        actual, last_err = _power_fetch(lat, lon, cur_start, cur_end, parameters)
        if actual:
            break
        shift = max(7, length)
        cur_end = cur_end - timedelta(days=shift)
        cur_start = cur_start - timedelta(days=shift)
        if cur_end < today - timedelta(days=730):
            break
    if not actual:
        return {"ok": False, "status": "error", "transient": True,
                "source": "NASA POWER",
                "error": (f"NASA POWER returned no valid daily data for "
                          f"{requested['start']}..{requested['end']} or any "
                          f"walk-back window ({last_err or 'empty'})."),
                "requested": requested, "attempts": attempts}
    walked = attempts[0] != (requested["start"], requested["end"]) \
        or len(attempts) > 1
    # Partial validity (lag) is not a walk-back; a shifted window is.
    fallback = "walk-back" if len(attempts) > 1 or start > today else None
    actual_start = min(a["start"] for a in actual.values())
    actual_end = max(a["end"] for a in actual.values())
    component_values = {}
    for param, info in actual.items():
        cid = POWER_PARAM_COMPONENTS.get(param)
        if cid:
            _p, unit, status = POWER_COMPONENT_PARAMS[cid]
            component_values[cid] = {
                "value": info["mean"], "unit": unit,
                "source": f"NASA POWER {param}",
                "actual_date": f"{info['start']}..{info['end']}",
                "actual_start": info["start"], "actual_end": info["end"],
                "fallback": fallback, "status": status,
                "detail": (f"NASA POWER daily {param} mean over "
                           f"{info['n_days']} valid day(s) "
                           f"{info['start']}..{info['end']}"
                           + (" (walk-back: requested "
                              f"{requested['start']}..{requested['end']} had "
                              "no valid data)" if fallback else "")
                           + ("; earth skin temperature used as the LST "
                              "proxy" if cid == "C08" else "") + "."),
            }
    return {
        "ok": True, "status": "ok", "source": "NASA POWER",
        "lat": lat, "lon": lon, "requested": requested,
        "actual_start": actual_start, "actual_end": actual_end,
        "actual_date": f"{actual_start}..{actual_end}",
        "fallback": fallback, "attempts": attempts,
        "means": {p: a["mean"] for p, a in actual.items()},
        "parameters": actual, "component_values": component_values,
        "detail": (f"NASA POWER daily point means; requested "
                   f"{requested['start']}..{requested['end']}, actual valid "
                   f"{actual_start}..{actual_end}"
                   + (" (walk-back to most recent available window)"
                      if fallback else "") + "."),
    }


@app.post("/api/proxy/power")
def proxy_power(payload: dict):
    """NASA POWER daily point proxy (no key needed).

    Body {lat, lon|lng, start, end, parameters?}. Dates YYYY-MM-DD.
    Returns per-parameter means + actual valid dates; an empty/future
    range walks back to the most recent available window."""
    try:
        lat = float(payload.get("lat"))
        lon = float(payload.get("lon", payload.get("lng")))
    except (TypeError, ValueError):
        return _proxy_error("error", "lat/lon are required numbers.", False)
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return _proxy_error("error", "lat/lon out of range.", False)
    params = payload.get("parameters")
    if isinstance(params, str):
        params = params.split(",")
    return _power_daily(lat, lon, payload.get("start"), payload.get("end"),
                        params if isinstance(params, list) else None)


# ----- Open-Meteo air quality / soil / elevation (no key) -----

OM_AQ_COMPONENT_VARS = {  # component -> Open-Meteo hourly variable
    "C01": "pm2_5", "C02": "pm10", "C03": "nitrogen_dioxide",
    "C04": "ozone", "C05": "sulphur_dioxide", "C06": "carbon_monoxide",
    "C07": "aerosol_optical_depth",
}


def _om_hourly_means(url: str, variables: list[str], cache_key: str,
                     ttl: float, cutoff: datetime | None):
    """Fetch an Open-Meteo hourly payload; return per-variable
    {mean, n_hours, start, end, latest, latest_time} over valid hours
    at or before cutoff, or (None, error)."""
    cached, _age = _cache_get("openmeteo_cache", cache_key, ttl)
    if cached is not None:
        return cached, None
    code, data, err = _http_get_json(url, timeout=40)
    if code != 200 or not isinstance(data, dict) or "hourly" not in data:
        return None, err or f"HTTP {code}"
    hourly = data.get("hourly") or {}
    times = hourly.get("time") or []
    out = {}
    for var in variables:
        series = hourly.get(var) or []
        valid = []
        for t, v in zip(times, series):
            fv = _as_float(v)
            if fv is None:
                continue
            if cutoff is not None:
                try:
                    when = datetime.strptime(str(t)[:16], "%Y-%m-%dT%H:%M")
                except ValueError:
                    continue
                if when > cutoff:
                    continue
            valid.append((str(t), fv))
        if valid:
            vals = [v for _t, v in valid]
            out[var] = {
                "mean": round(sum(vals) / len(vals), 4),
                "n_hours": len(vals),
                "start": valid[0][0][:10], "end": valid[-1][0][:10],
                "latest": valid[-1][1], "latest_time": valid[-1][0],
            }
    if out:
        _cache_put("openmeteo_cache", cache_key, out)
    return out, None


def _openmeteo_airquality(lat: float, lon: float, start_s=None,
                          end_s=None) -> dict:
    """Open-Meteo air-quality means for C01-C07 at a point.

    With start/end: mean over that range (capped to the last 92 days
    of the range). Without: mean over the last 7 days up to now.
    An empty/future range walks back in 30-day steps. C06 is
    converted µg/m³ -> mg/m³ to match the component unit."""
    import urllib.parse
    variables = list(OM_AQ_COMPONENT_VARS.values())
    today = _today_dhaka().replace(hour=0, minute=0, second=0, microsecond=0)
    end = _parse_date(end_s)
    start = _parse_date(start_s)
    requested = None
    if start is not None or end is not None:
        end = end or today
        start = start or (end - timedelta(days=30))
        if start > end:
            start, end = end, start
        requested = {"start": start.strftime("%Y-%m-%d"),
                     "end": end.strftime("%Y-%m-%d")}
        if (end - start).days > 91:
            start = end - timedelta(days=91)
    means, fallback, attempts = None, None, []
    if requested is None:
        query = urllib.parse.urlencode({
            "latitude": lat, "longitude": lon,
            "hourly": ",".join(variables), "past_days": 7,
            "forecast_days": 1, "timezone": "Asia/Dhaka"})
        means, err = _om_hourly_means(
            "https://air-quality-api.open-meteo.com/v1/air-quality?" + query,
            variables, f"aq|{lat:.3f},{lon:.3f}|last7d", 3600,
            _today_dhaka())
        attempts.append("last-7-days")
    else:
        length = max(1, (end - start).days + 1)
        cur_start, cur_end = start, end
        err = None
        for step in range(7):
            attempts.append((cur_start.strftime("%Y-%m-%d"),
                             cur_end.strftime("%Y-%m-%d")))
            query = urllib.parse.urlencode({
                "latitude": lat, "longitude": lon,
                "hourly": ",".join(variables),
                "start_date": cur_start.strftime("%Y-%m-%d"),
                "end_date": cur_end.strftime("%Y-%m-%d"),
                "timezone": "Asia/Dhaka"})
            ttl = 30 * 86400 if cur_end < today - timedelta(days=30) else 3600
            means, err = _om_hourly_means(
                "https://air-quality-api.open-meteo.com/v1/air-quality?" + query,
                variables,
                f"aq|{lat:.3f},{lon:.3f}|{cur_start:%Y%m%d}|{cur_end:%Y%m%d}",
                ttl, _today_dhaka() if cur_end >= today else None)
            if means:
                if step > 0 or cur_start > today:
                    fallback = "walk-back"
                break
            cur_end = cur_end - timedelta(days=max(30, length))
            cur_start = cur_start - timedelta(days=max(30, length))
    if not means:
        return {"ok": False, "status": "error", "transient": True,
                "source": "Open-Meteo air quality",
                "error": f"Open-Meteo air quality returned no valid hours ({err}).",
                "requested": requested, "attempts": attempts}
    component_values = {}
    for cid, var in OM_AQ_COMPONENT_VARS.items():
        info = means.get(var)
        if not info:
            continue
        value, unit = info["mean"], CANONICAL_META[cid][1]
        if cid == "C06":
            value = round(value / 1000.0, 4)  # µg/m³ -> mg/m³
        component_values[cid] = {
            "value": value, "unit": unit,
            "source": f"Open-Meteo air quality ({var})",
            "actual_date": f"{info['start']}..{info['end']}",
            "actual_start": info["start"], "actual_end": info["end"],
            "fallback": fallback, "status": "ok",
            "detail": (f"Open-Meteo (CAMS) hourly {var} mean over "
                       f"{info['n_hours']} valid hour(s) "
                       f"{info['start']}..{info['end']}"
                       + (" (walk-back to most recent available window)"
                          if fallback else "")
                       + ("; converted µg/m³ to mg/m³" if cid == "C06"
                          else "") + "."),
        }
    actual_start = min(v["actual_start"] for v in component_values.values())
    actual_end = max(v["actual_end"] for v in component_values.values())
    return {
        "ok": True, "status": "ok", "source": "Open-Meteo air quality",
        "lat": lat, "lon": lon, "requested": requested,
        "actual_start": actual_start, "actual_end": actual_end,
        "actual_date": f"{actual_start}..{actual_end}",
        "fallback": fallback, "attempts": attempts,
        "means": {var: means[var]["mean"] for var in means},
        "component_values": component_values,
        "detail": ("Open-Meteo air-quality hourly means at the point; "
                   f"actual {actual_start}..{actual_end}"
                   + (" (walk-back)" if fallback else "") + "."),
    }


@app.post("/api/proxy/airquality")
def proxy_airquality(payload: dict):
    """Open-Meteo air-quality proxy (no key). Body {lat, lon|lng,
    start?, end?}. Returns C01-C07 component values (means + actual
    dates); empty/future ranges walk back."""
    try:
        lat = float(payload.get("lat"))
        lon = float(payload.get("lon", payload.get("lng")))
    except (TypeError, ValueError):
        return _proxy_error("error", "lat/lon are required numbers.", False)
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return _proxy_error("error", "lat/lon out of range.", False)
    return _openmeteo_airquality(lat, lon, payload.get("start"),
                                 payload.get("end"))


def _openmeteo_soil(lat: float, lon: float, start_s, end_s) -> dict | None:
    """C17 soil moisture entry: archive API for the requested range,
    else the forecast API's recent past days (labelled walk-back)."""
    import urllib.parse
    var = "soil_moisture_0_to_7cm"
    today = _today_dhaka().replace(hour=0, minute=0, second=0, microsecond=0)
    end = _parse_date(end_s) or today
    start = _parse_date(start_s) or (end - timedelta(days=30))
    if (end - start).days > 91:
        start = end - timedelta(days=91)
    query = urllib.parse.urlencode({
        "latitude": lat, "longitude": lon, "hourly": var,
        "start_date": start.strftime("%Y-%m-%d"),
        "end_date": min(end, today).strftime("%Y-%m-%d"),
        "timezone": "Asia/Dhaka"})
    means, _err = _om_hourly_means(
        "https://archive-api.open-meteo.com/v1/archive?" + query, [var],
        f"soil|{lat:.3f},{lon:.3f}|{start:%Y%m%d}|{end:%Y%m%d}",
        30 * 86400 if end < today - timedelta(days=30) else 6 * 3600,
        _today_dhaka())
    fallback = None
    if not means or var not in means:
        query = urllib.parse.urlencode({
            "latitude": lat, "longitude": lon, "hourly": var,
            "past_days": 7, "forecast_days": 1, "timezone": "Asia/Dhaka"})
        means, _err = _om_hourly_means(
            "https://api.open-meteo.com/v1/forecast?" + query, [var],
            f"soil|{lat:.3f},{lon:.3f}|last7d", 3600, _today_dhaka())
        fallback = "walk-back"
    if not means or var not in means:
        return None
    info = means[var]
    return {
        "value": info["mean"], "unit": "m³/m³",
        "source": "Open-Meteo soil moisture (0-7 cm)",
        "actual_date": f"{info['start']}..{info['end']}",
        "actual_start": info["start"], "actual_end": info["end"],
        "fallback": fallback, "status": "ok",
        "detail": (f"Open-Meteo hourly soil_moisture_0_to_7cm mean over "
                   f"{info['n_hours']} valid hour(s) "
                   f"{info['start']}..{info['end']}"
                   + (" (archive had no data for the requested range; "
                      "most recent 7 days used)" if fallback else "") + "."),
    }


def _openmeteo_elevation(lat: float, lon: float) -> dict | None:
    """C29a elevation entry from the Open-Meteo elevation API."""
    key = f"elev|{lat:.3f},{lon:.3f}"
    cached, _age = _cache_get("openmeteo_cache", key, 90 * 86400)
    if cached is not None:
        return cached
    code, data, _err = _http_get_json(
        f"https://api.open-meteo.com/v1/elevation?latitude={lat}&longitude={lon}",
        timeout=20)
    if code != 200 or not isinstance(data, dict):
        return None
    elevations = data.get("elevation") or []
    value = _as_float(elevations[0]) if elevations else None
    if value is None:
        return None
    entry = {
        "value": value, "unit": "m", "source": "Open-Meteo elevation (DEM)",
        "actual_date": "static", "actual_start": None, "actual_end": None,
        "fallback": None, "status": "ok",
        "detail": "Open-Meteo elevation API (Copernicus DEM) at the point.",
    }
    _cache_put("openmeteo_cache", key, entry)
    return entry


# ----- OSM derived values + count cache -----

# Validated 5 km-grid formulas (extract_osm_grid_5km.py): index =
# min(100, count_per_22.9km²_cell * factor). Counts here come from the
# extraction bbox, so they are first normalised to a 22.9 km² cell.
_OSM_CELL_KM2 = 22.9
_OSM_INDEX_FACTOR = {"C24": 10, "C25": 20, "C26": 20, "C27": 10}


def _bbox_area_km2(bbox: list[float]) -> float:
    min_lng, min_lat, max_lng, max_lat = bbox
    mid_lat = math.radians((min_lat + max_lat) / 2)
    return max(0.01, (max_lat - min_lat) * 111.32
               * (max_lng - min_lng) * 111.32 * math.cos(mid_lat))


def _osm_derived_entry(cid: str, count: int, bbox: list[float],
                       result: dict | None = None) -> dict:
    """Component value entry derived from an OSM feature count."""
    result = result or {}
    area = _bbox_area_km2(bbox)
    when = str(result.get("osm_base_timestamp") or
               result.get("extracted_at") or "")[:10] or "current"
    base = {
        "source": "OpenStreetMap (Overpass count)",
        "actual_date": when, "actual_start": when, "actual_end": when,
        "fallback": result.get("fallback"), "status": "derived",
        "count": count, "bbox_area_km2": round(area, 2),
    }
    if cid == "C23":
        density = count / area
        # Log-scaled proxy score: 1 way/km² -> 25, 100 ways/km² -> 90.
        score = max(10.0, min(95.0, 25 + 65 * math.log10(max(density, 0.01)) / 2))
        return {**base, "value": round(density, 3),
                "unit": "highway ways/km² (proxy for km/km²)",
                "score": round(score, 1),
                "detail": (f"{count} highway ways in {area:.1f} km² = "
                           f"{density:.2f} ways/km² (OSM base {when}). "
                           "Count-based proxy for road density km/km² "
                           "(way lengths are not fetched); score is "
                           "log-scaled 1 way/km²=25 to 100 ways/km²=90.")}
    factor = _OSM_INDEX_FACTOR[cid]
    per_cell = count * _OSM_CELL_KM2 / area
    value = round(min(100.0, per_cell * factor), 1)
    return {**base, "value": value, "unit": "index_0_100",
            "detail": (f"{count} matching OSM features in {area:.1f} km² "
                       f"(OSM base {when}); normalised to a 22.9 km² cell "
                       f"({per_cell:.2f}) and indexed with the validated "
                       f"formula min(100, count x {factor}) = {value}.")}


def _osm_count_cached(cid: str, bbox: list[float],
                      timeout_each: float = 25.0) -> dict:
    """Overpass count with file+memory cache (7-day TTL). A fresh
    cached count is served without querying (fallback='osm-cache');
    on upstream failure a stale cached count is served labelled
    'osm-cache-stale' rather than queueing."""
    key = cid + "|" + ",".join(f"{v:.4f}" for v in bbox)
    cached, age = _cache_get("osm_cache", key, 7 * 86400)
    if cached is not None and cached.get("count") is not None:
        out = dict(cached)
        out["fallback"] = "osm-cache"
        out["cache_age_hours"] = round(age / 3600, 1)
        return out
    result = _overpass_count(cid, bbox, timeout_each=timeout_each)
    if result.get("count") is not None:
        _cache_put("osm_cache", key, result)
        return result
    stale = _cache_get_stale("osm_cache", key)
    if stale is not None and stale.get("count") is not None:
        out = dict(stale)
        out["fallback"] = "osm-cache-stale"
        out["attempts"] = result.get("attempts")
        return out
    return result


# ----- Static-reference fallback + SPI approximation -----

# fixed_reference_30.csv reference_value column, for when the CSV is
# not readable at runtime. Used ONLY as a labelled static reference.
_STATIC_REFERENCE_VALUES = {
    "C01": 15, "C02": 45, "C03": 25, "C04": 100, "C05": 40, "C06": 4,
    "C07": 0.2, "C08": 30, "C09": 28, "C10": 60, "C11": 0.5, "C12": 30,
    "C13": 40, "C15": 5, "C17": 0.25, "C18": 0.1, "C19": 0, "C20": 0,
    "C21": 5000, "C22": 15, "C23": 5, "C24": 60, "C25": 60, "C26": 60,
    "C27": 50, "C28": 2.0, "C29a": 10, "C29b": 2, "C30a": 0.3, "C30b": 50,
}


def _static_reference_entry(cid: str, reason: str) -> dict:
    """Labelled static-reference value (NOT a measurement). UNDRR C30
    and the other no-point-source components land here."""
    if cid in STATIC_MEASURED:
        value, note = STATIC_MEASURED[cid]
        return {"value": value, "unit": CANONICAL_META[cid][1],
                "source": "static measured (national/study-area)",
                "actual_date": "static", "actual_start": None,
                "actual_end": None, "fallback": "static-reference",
                "status": "derived",
                "detail": f"{note}. {reason}"}
    ref = _load_ref().get(cid) or {}
    value = _as_float(ref.get("reference_value"))
    if value is None:
        value = _STATIC_REFERENCE_VALUES.get(cid)
    org = ref.get("source_organization") or "fixed reference"
    if cid in ("C30a", "C30b"):
        source = f"UNDRR static reference ({org})"
    else:
        source = f"static reference ({org})"
    return {"value": value, "unit": CANONICAL_META[cid][1],
            "source": source, "actual_date": "static",
            "actual_start": None, "actual_end": None,
            "fallback": "static-reference", "status": "derived",
            "detail": (f"Static reference value {value} "
                       f"{CANONICAL_META[cid][1]} from the fixed reference "
                       f"table ({org}) — labelled reference, NOT a "
                       f"measurement for this place/date. {reason}")}


def _spi_entry(lat: float, lon: float, precip_mean: float | None,
               actual_end: str | None) -> dict | None:
    """C20 drought SPI approximation: z-score of the window's mean
    daily precipitation against the same calendar month's 2015-2025
    POWER climatology at this point. Labelled approximation — the
    validated SPI is derived from IMERG with a fitted distribution."""
    if precip_mean is None:
        return None
    month = 12
    parsed = _parse_date(actual_end)
    if parsed is not None:
        month = parsed.month
    series = _power_precip_series(lat, lon)
    if not series:
        return None
    monthly: dict[tuple[int, int], list[float]] = {}
    for day, val in series.items():
        monthly.setdefault((int(day[:4]), int(day[4:6])), []).append(val)
    same_month = [sum(v) / len(v) for (y, m), v in monthly.items()
                  if m == month and len(v) >= 28]
    if len(same_month) < 5:
        return None
    mean = sum(same_month) / len(same_month)
    var = sum((x - mean) ** 2 for x in same_month) / len(same_month)
    std = math.sqrt(var)
    if std <= 0:
        return None
    z = max(-3.0, min(3.0, (precip_mean - mean) / std))
    return {"value": round(z, 3), "unit": "std_dev",
            "source": "NASA POWER precipitation climatology (SPI approx)",
            "actual_date": actual_end, "actual_start": None,
            "actual_end": actual_end, "fallback": "derived-approx",
            "status": "derived",
            "detail": (f"SPI approximation: window mean precipitation "
                       f"{precip_mean} mm/day vs {month:02d} climatology "
                       f"{mean:.3f}±{std:.3f} mm/day (POWER 2015-2025, "
                       f"{len(same_month)} years) = z {z:.2f}. "
                       "Approximation, not the fitted-distribution SPI.")}


def _power_precip_series(lat: float, lon: float) -> dict | None:
    """Daily PRECTOTCORR 2015-2025 at a point (cached 30 days)."""
    import urllib.parse
    key = f"precip-series|{lat:.3f},{lon:.3f}"
    cached, _age = _cache_get("power_cache", key, 30 * 86400)
    if cached is not None:
        return cached
    query = urllib.parse.urlencode({
        "parameters": "PRECTOTCORR", "community": "RE",
        "longitude": lon, "latitude": lat, "start": "20150101",
        "end": "20251231", "format": "JSON"})
    code, data, _err = _http_get_json(
        "https://power.larc.nasa.gov/api/temporal/daily/point?" + query,
        timeout=60)
    if code != 200 or not isinstance(data, dict):
        return None
    series = (((data.get("properties") or {}).get("parameter") or {})
              .get("PRECTOTCORR") or {})
    valid = {d: float(v) for d, v in series.items()
             if _as_float(v) is not None and float(v) > _POWER_FILL + 1}
    if valid:
        _cache_put("power_cache", key, valid)
    return valid or None


# ----- Bundle value parsing + extraction store -----

# OpenAQ unit conversions into component units (µg/m³; C06 mg/m³).
_AQ_PPB_TO_UG = {"C03": 1.88, "C04": 1.96, "C05": 2.62}  # NO2/O3/SO2 @25°C


def _convert_aq_value(cid: str, value: float, unit: str | None) -> float:
    unit = str(unit or "").lower()
    if cid == "C06":  # target mg/m³
        if "µg" in unit or "ug" in unit:
            return value / 1000.0
        if unit == "ppb":
            return value * 0.001145
        if unit == "ppm":
            return value * 1.145
        return value
    if unit == "ppb" and cid in _AQ_PPB_TO_UG:
        return value * _AQ_PPB_TO_UG[cid]
    if unit == "ppm" and cid in _AQ_PPB_TO_UG:
        return value * _AQ_PPB_TO_UG[cid] * 1000
    return value


def _entry_from_raw(cid: str, entry: dict, bbox) -> dict | None:
    """Numeric value entry from one bundle component entry, accepting:
    entry.value/mean, entry.count (OSM), entry.raw as a measurement
    list (OpenAQ) or a dict with value/mean/count."""
    source = entry.get("source_actual") or entry.get("source") or "extraction bundle"
    # Frontend bundle schema 1.1: value is a component value only when
    # value_unit equals the component unit. Granule/dataset counts and
    # OSM features/km2 density are labelled metadata, never a value.
    _vu = str(entry.get("value_unit") or "")
    _metadata_value = _vu in ("granules", "datasets", "features/km²",
                              "features/km2")
    for field in (() if _metadata_value else ("value", "mean", "extracted_value")):
        v = _as_float(entry.get(field))
        if v is not None:
            return {"value": v, "unit": entry.get("unit") or CANONICAL_META[cid][1],
                    "source": source,
                    "actual_date": entry.get("actual_date") or entry.get("date"),
                    "actual_start": entry.get("actual_start"),
                    "actual_end": entry.get("actual_end"),
                    "fallback": entry.get("fallback"), "status": "ok",
                    "detail": entry.get("evidence") or f"Bundle value from {source}."}
    raw = entry.get("raw")
    if isinstance(raw, list) and raw:
        vals, dates = [], []
        for m in raw:
            if not isinstance(m, dict):
                continue
            v = _as_float(m.get("value"))
            if v is None:
                continue
            vals.append(_convert_aq_value(cid, v, m.get("unit")))
            when = m.get("datetime") or m.get("date")
            if when:
                dates.append(str(when)[:10])
        if vals:
            return {"value": round(sum(vals) / len(vals), 4),
                    "unit": CANONICAL_META[cid][1],
                    "source": source if "OpenAQ" in str(source) else "OpenAQ (bundle)",
                    "actual_date": max(dates) if dates else None,
                    "actual_start": min(dates) if dates else None,
                    "actual_end": max(dates) if dates else None,
                    "fallback": None, "status": "ok",
                    "detail": (f"Mean of {len(vals)} bundle measurement(s) "
                               f"from {source}, converted to "
                               f"{CANONICAL_META[cid][1]}.")}
    count = _as_float(entry.get("count"))
    if count is None and isinstance(raw, dict):
        count = _as_float(raw.get("count"))
        if count is None:
            for field in ("value", "mean"):
                v = _as_float(raw.get(field))
                if v is not None:
                    return {"value": v,
                            "unit": raw.get("unit") or CANONICAL_META[cid][1],
                            "source": source,
                            "actual_date": raw.get("actual_date"),
                            "actual_start": raw.get("actual_start"),
                            "actual_end": raw.get("actual_end"),
                            "fallback": raw.get("fallback"), "status": "ok",
                            "detail": entry.get("evidence") or "Bundle raw value."}
    if count is not None and cid in OVERPASS_CLAUSES and bbox:
        derived = _osm_derived_entry(cid, int(count), bbox,
                                     {"osm_base_timestamp":
                                      (raw or {}).get("osm_base_timestamp")
                                      if isinstance(raw, dict) else None})
        derived["source"] = "OpenStreetMap (bundle count)"
        return derived
    return None


def _normalize_extracted_values(raw) -> dict:
    """{cid: number|entry-dict} -> {cid: value-entry} (canonical +
    C14/C16 only, numeric values only)."""
    out = {}
    if not isinstance(raw, dict):
        return out
    for cid, item in raw.items():
        cid = str(cid)
        if cid not in CANONICAL_META:
            continue
        if isinstance(item, dict):
            # Skip labelled metadata (granule/dataset counts, OSM density).
            if str(item.get("value_unit") or "") in (
                    "granules", "datasets", "features/km²", "features/km2"):
                continue
            v = _as_float(item.get("value"))
            if v is None:
                continue
            entry = dict(item)
            entry["value"] = v
            entry.setdefault("source", "request")
            entry.setdefault("unit", CANONICAL_META[cid][1])
            entry.setdefault("status", "ok")
            out[cid] = entry
        else:
            v = _as_float(item)
            if v is not None:
                out[cid] = {"value": v, "unit": CANONICAL_META[cid][1],
                            "source": "request", "actual_date": None,
                            "fallback": None, "status": "ok",
                            "detail": "Value supplied in the request."}
    return out


_extraction_store: dict | None = None  # key -> stored extraction record


def _extraction_key(lat: float, lon: float, date: str) -> str:
    return f"{lat:.2f},{lon:.2f}|{date}"


def _load_extraction_store() -> dict:
    global _extraction_store
    if _extraction_store is None:
        _extraction_store = {}
        path = LOG_DIR / "last_extractions.json"
        if path.exists():
            try:
                loaded = json.loads(path.read_text())
                if isinstance(loaded, dict):
                    _extraction_store = loaded
            except Exception:
                _extraction_store = {}
    return _extraction_store


def _store_extraction(lat: float, lon: float, date: str, values: dict,
                      statuses: dict, extraction_id) -> str:
    """Store the last extraction in memory + file, keyed by rounded
    lat/lon + date, so a later /api/analyze for the same place/date
    conditions on these values. Keeps the 50 most recent records."""
    store = _load_extraction_store()
    key = _extraction_key(lat, lon, date)
    store[key] = {
        "lat": lat, "lon": lon, "date": date,
        "extraction_id": extraction_id,
        "stored_at": datetime.now(timezone.utc).isoformat(),
        "values": values, "component_statuses": statuses,
    }
    if len(store) > 50:
        for old in sorted(store, key=lambda k: store[k].get("stored_at", ""))[:-50]:
            del store[old]
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        tmp = LOG_DIR / "last_extractions.json.tmp"
        tmp.write_text(json.dumps(store))
        tmp.replace(LOG_DIR / "last_extractions.json")
    except Exception:
        pass
    return key


def _stored_values_for(lat: float, lon: float, date: str):
    """(values, match_info) for analysis: exact rounded lat/lon + date
    first, else the latest extraction for the same rounded location
    (disclosed in match_info), else ({}, None)."""
    store = _load_extraction_store()
    exact = store.get(_extraction_key(lat, lon, date))
    if exact and exact.get("values"):
        return exact["values"], {
            "kind": "exact", "key": _extraction_key(lat, lon, date),
            "detail": (f"Stored extraction {exact.get('extraction_id')} for "
                       f"{lat:.2f},{lon:.2f} on {date} "
                       f"(stored {str(exact.get('stored_at'))[:10]}).")}
    prefix = f"{lat:.2f},{lon:.2f}|"
    same_place = [(k, v) for k, v in store.items()
                  if k.startswith(prefix) and v.get("values")]
    if same_place:
        key, record = max(same_place,
                          key=lambda kv: kv[1].get("stored_at", ""))
        return record["values"], {
            "kind": "same-location-latest", "key": key,
            "detail": (f"No stored extraction for {date}; using the latest "
                       f"extraction for this location (bundle date "
                       f"{record.get('date')}, stored "
                       f"{str(record.get('stored_at'))[:10]}). Component "
                       "actual_dates show the true observation windows.")}
    return {}, None



# Queued legs the browser cannot run. Each gets an honest backend
# status transition in /api/extract — processed (OSM), needs-key
# (Earthdata token missing/expired/invalid), or queued with the exact
# reason. Nothing is dropped and nothing is reported as Error.
_QUEUED_HANDLERS = {
    "C09": "MERRA-2 (GES DISC)",
    "C10": "MERRA-2 (GES DISC)",
    "C19": "MODIS/VIIRS flood products (event-based)",
    "C30a": "UNDRR Sendai Framework composite",
}


_FLOOD_COLLECTIONS = (("MCDWD_L3_NRT", "6.1"), ("VCDWD_L3_NRT", "2"))


def _cmr_granule_count(short_name, version, bbox, temporal=None):
    """CMR granule count (CMR-Hits header) + latest granule date."""
    import urllib.parse
    import urllib.request
    params = {"short_name": short_name, "version": version,
              "page_size": "1",
              "bounding_box": ",".join(str(x) for x in bbox)}
    if temporal:
        params["temporal"] = temporal
    else:
        params["sort_key"] = "-start_date"
    url = ("https://cmr.earthdata.nasa.gov/search/granules.json?"
           + urllib.parse.urlencode(params))
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=25) as res:
        hits = int(res.headers.get("CMR-Hits") or 0)
        body = json.loads(res.read().decode("utf-8", "replace"))
    entries = (body.get("feed") or {}).get("entry") or []
    latest = str(entries[0].get("time_start") or "")[:10] if entries else None
    return hits, latest


def _flood_evidence(bbox, dates):
    """C19 evidence leg: NASA LANCE MODIS/VIIRS flood granules in CMR.

    Live-checked 2026-12-23, study bbox: MCDWD_L3_NRT v6.1 and
    VCDWD_L3_NRT v2 exist in CMR but are NRT-retention only (recent
    days; Jan-2025 = 0 hits, latest MCDWD 2026-12-15 / VCDWD
    2026-12-21). Status is ok only when granules exist in range,
    else not-found naming the latest available date -- never queued
    forever, never faked. Granule presence is extraction evidence,
    not a flood-extent value."""
    start = str((dates or {}).get("start") or "")
    end = str((dates or {}).get("end") or "")
    temporal = (f"{start}T00:00:00Z,{end}T23:59:59Z"
                if start and end else None)
    parts, total, latest_all = [], 0, None
    for short_name, version in _FLOOD_COLLECTIONS:
        hits, _ = _cmr_granule_count(short_name, version, bbox, temporal)
        _, latest = _cmr_granule_count(short_name, version, bbox)
        total += hits
        if latest and (latest_all is None or latest > latest_all):
            latest_all = latest
        parts.append(f"{short_name} v{version}: {hits} granules in range"
                     + (f", latest {latest}" if latest else ""))
    detail = ("NASA LANCE flood products via CMR — " + "; ".join(parts)
              + ". NRT products are retained only for recent days in CMR, "
                "so historical ranges honestly return 0. Granule "
                "presence is extraction evidence, not a flood-extent "
                "value; analysis uses the median-conditioned fallback.")
    return {"status": "ok" if total else "not-found",
            "handler": "NASA LANCE flood (CMR)", "detail": detail,
            "count": total, "latest_available": latest_all}


def _bundle_area_dates(payload: dict):
    """(lat, lon, bbox, start, end) from a bundle, with honest defaults:
    bbox centre when no point, last 30 days when no dates."""
    area = payload.get("area") or {}
    bbox = _valid_bbox(area.get("bbox"))
    lat = _as_float(area.get("lat"))
    lon = _as_float(area.get("lng", area.get("lon")))
    if (lat is None or lon is None) and bbox:
        lon = (bbox[0] + bbox[2]) / 2
        lat = (bbox[1] + bbox[3]) / 2
    if lat is not None and lon is not None and bbox is None:
        bbox = [lon - 0.05, lat - 0.05, lon + 0.05, lat + 0.05]
    dates = payload.get("dates") or {}
    end = str(dates.get("end") or "")[:10] or _today_dhaka().strftime("%Y-%m-%d")
    start = str(dates.get("start") or "")[:10] or (
        (_parse_date(end) or _today_dhaka()) - timedelta(days=30)
    ).strftime("%Y-%m-%d")
    return lat, lon, bbox, start, end


def _process_extraction_bundle(payload: dict) -> dict:
    """Values-first bundle processing.

    1. Accept numeric values already in the bundle (entry.value,
       OpenAQ raw measurement lists, OSM counts, top-level
       values/extracted_values).
    2. Fill every missing canonical component from alternative
       sources: NASA POWER (C08/C09/C10/C15), Open-Meteo air quality
       (C01-C07), Open-Meteo soil/elevation (C17/C29a), cached OSM
       counts with retry (C23-C27), POWER-climatology SPI (C20),
       flood CMR passthrough (C19, evidence only), and labelled
       static-reference values for the rest (incl. UNDRR C30).
    3. Derive C14 (from C13) and C16 (from C15).
    4. Store the extraction (memory + file) keyed by rounded
       lat/lon + bundle end date for later analysis.

    Returns component_statuses for ALL canonical components + C14/C16,
    each {status: ok|derived (flood passthrough may be
    ok|not-found|queued), value, unit, source, actual_date,
    actual_start, actual_end, fallback, detail, handler}, plus the
    extracted_values map analysis consumes."""
    manifest = payload.get("manifest") or {}
    key_statuses = manifest.get("key_statuses") or {}
    earthdata = str(key_statuses.get("earthdata") or "missing")
    cams = str(key_statuses.get("cams") or "missing")
    lat, lon, bbox, start, end = _bundle_area_dates(payload)
    components = payload.get("components")
    if not isinstance(components, list):
        components = []
    incoming: dict[str, dict] = {}
    for entry in components:
        if isinstance(entry, dict) and entry.get("id"):
            incoming[str(entry["id"])] = entry

    values: dict[str, dict] = {}
    # Top-level values map (frontend may send values/extracted_values).
    for field in ("values", "extracted_values"):
        values.update(_normalize_extracted_values(payload.get(field)))
    # Per-component bundle values.
    for cid, entry in incoming.items():
        if cid in CANONICAL_META and cid not in values:
            parsed = _entry_from_raw(cid, entry, bbox)
            if parsed is not None:
                values[cid] = parsed

    def _fill(cid: str, entry: dict | None, alternative: bool = True):
        if entry is None or cid in values:
            return
        entry = dict(entry)
        _inc = incoming.get(cid) or {}
        if alternative and (str(_inc.get("status") or "") not in ("", "ok")
                            or _inc.get("fallback")):
            fb = entry.get("fallback")
            entry["fallback"] = ("alternative-source" if not fb
                                 else f"alternative-source+{fb}")
        values[cid] = entry

    missing = lambda: [c for c in CANONICAL_COMPONENTS if c not in values]

    if lat is not None and lon is not None:
        # NASA POWER: C08/C09/C10/C15 (+ precip for the C20 SPI approx).
        power_cids = [c for c in ("C08", "C09", "C10", "C15") if c in missing()]
        if power_cids or "C20" in missing():
            params = [POWER_COMPONENT_PARAMS[c][0] for c in power_cids]
            if "C20" in missing() and "PRECTOTCORR" not in params:
                params.append("PRECTOTCORR")
            power = _power_daily(lat, lon, start, end, params)
            if power.get("ok"):
                for cid, entry in (power.get("component_values") or {}).items():
                    _fill(cid, entry)
                if "C20" in missing():
                    precip = (power.get("means") or {}).get("PRECTOTCORR")
                    _fill("C20", _spi_entry(lat, lon, precip,
                                            power.get("actual_end")))
        # Open-Meteo air quality: C01-C07 (when OpenAQ gave no values).
        if any(c in missing() for c in OM_AQ_COMPONENT_VARS):
            aq = _openmeteo_airquality(lat, lon, start, end)
            if aq.get("ok"):
                for cid, entry in (aq.get("component_values") or {}).items():
                    _fill(cid, entry)
        if "C17" in missing():
            _fill("C17", _openmeteo_soil(lat, lon, start, end))
        if "C29a" in missing():
            _fill("C29a", _openmeteo_elevation(lat, lon))

    # OSM C23-C27: sequential counts, cache-first, one retry round for
    # failures (C24 included — its planet-wide-clause bug is fixed by
    # server-side bbox on every clause).
    osm_failed = []
    if bbox is not None:
        for cid in ("C23", "C24", "C25", "C26", "C27"):
            if cid not in missing():
                continue
            result = _osm_count_cached(cid, bbox)
            if result.get("count") is not None:
                _fill(cid, _osm_derived_entry(cid, result["count"], bbox, result))
            else:
                osm_failed.append((cid, result))
        for cid, _first in osm_failed:  # retry round (mirrors are flaky)
            time.sleep(1)
            result = _osm_count_cached(cid, bbox)
            if result.get("count") is not None:
                entry = _osm_derived_entry(cid, result["count"], bbox, result)
                entry["detail"] += " (succeeded on backend retry)"
                _fill(cid, entry)

    # Flood: CMR granule evidence passthrough, converted to a labelled
    # derived extent so the final table never shows queued/not-found:
    # 0 granules in range -> 0.0 (with the NRT-retention caveat);
    # granules present -> 0.1 presence proxy (the reference low
    # threshold; granule counts are not an extent fraction). CMR
    # unreachable -> labelled static reference with the reason.
    flood_status = None
    if "C19" not in values:
        incoming_status = str((incoming.get("C19") or {}).get("status") or "")
        if bbox is not None:
            try:
                flood_status = _flood_evidence(bbox, {"start": start, "end": end})
            except Exception:
                flood_status = None
        if flood_status is not None and flood_status.get("count") is not None:
            count = flood_status["count"]
            values["C19"] = {
                "value": 0.0 if count == 0 else 0.1, "unit": "fraction",
                "source": "NASA LANCE flood (CMR) evidence",
                "actual_date": flood_status.get("latest_available"),
                "actual_start": start, "actual_end": end,
                "fallback": "flood-passthrough", "status": "derived",
                "count": count,
                "detail": (flood_status.get("detail") or "") + (
                    " Derived extent 0.0: no flood granules in range "
                    "(NRT retention caveat above — absence of granules "
                    "is not proof of no flooding)."
                    if count == 0 else
                    " Derived extent 0.1 presence proxy: flood granules "
                    "present in range; granule count is not an extent "
                    "fraction.")}
            flood_status = None
        elif flood_status is None:
            entry = _static_reference_entry(
                "C19", "Flood CMR check could not reach NASA CMR in this "
                       "run; labelled static reference until a later "
                       "extraction checks granule evidence.")
            entry["fallback"] = "static-reference+flood-passthrough"
            values["C19"] = entry

    # Everything still missing: labelled static reference (incl. UNDRR
    # C30a/C30b, C11-C13, C18, C21, C22, C28, and any alternative
    # source that was unreachable in this run).
    for cid in missing():
        if cid == "C19":
            continue  # flood passthrough above
        reason = ("No point value source is wired for this component; "
                  "analysis scores the labelled static reference."
                  if cid in ("C11", "C12", "C13", "C18", "C21", "C22",
                             "C28", "C30a", "C30b", "C29b")
                  else "Alternative source unreachable in this run; "
                       "analysis scores the labelled static reference "
                       "until a later extraction fills a real value.")
        _fill(cid, _static_reference_entry(cid, reason), alternative=False)

    # Derived C14 / C16 from the filled C13 / C15 values.
    if "C14" not in values and _as_float((values.get("C13") or {}).get("value")) is not None:
        c13 = values["C13"]["value"]
        frac = c13 / 100.0 if c13 > 1 else c13
        values["C14"] = {
            "value": round(min(1.0, max(0.0, frac)), 4), "unit": "fraction",
            "source": f"derived from C13 ({values['C13'].get('source')})",
            "actual_date": values["C13"].get("actual_date"),
            "actual_start": values["C13"].get("actual_start"),
            "actual_end": values["C13"].get("actual_end"),
            "fallback": values["C13"].get("fallback"), "status": "derived",
            "detail": f"Impervious fraction derived from C13 built-up = {c13}%."}
    if "C16" not in values and _as_float((values.get("C15") or {}).get("value")) is not None:
        c15 = values["C15"]["value"]
        values["C16"] = {
            "value": round(min(1.0, max(0.0, c15 / 50.0)), 4), "unit": "index",
            "source": f"derived from C15 ({values['C15'].get('source')})",
            "actual_date": values["C15"].get("actual_date"),
            "actual_start": values["C15"].get("actual_start"),
            "actual_end": values["C15"].get("actual_end"),
            "fallback": values["C15"].get("fallback"), "status": "derived",
            "detail": f"Extreme-rainfall index min(1, C15/50) from C15 = {c15} mm/day."}

    statuses: dict[str, dict] = {}
    for cid in list(CANONICAL_COMPONENTS) + ["C14", "C16"]:
        entry = values.get(cid)
        if entry is not None:
            statuses[cid] = {
                "status": entry.get("status") or "ok",
                "value": entry.get("value"), "unit": entry.get("unit"),
                "source": entry.get("source"),
                "actual_date": entry.get("actual_date"),
                "actual_start": entry.get("actual_start"),
                "actual_end": entry.get("actual_end"),
                "fallback": entry.get("fallback"),
                "detail": entry.get("detail"),
                "handler": entry.get("source"),
            }
            if entry.get("count") is not None:
                statuses[cid]["count"] = entry["count"]
        elif cid == "C19" and flood_status is not None:
            statuses[cid] = {
                "status": flood_status.get("status") or "not-found",
                "value": None, "unit": CANONICAL_META[cid][1],
                "source": flood_status.get("handler"),
                "actual_date": flood_status.get("latest_available"),
                "actual_start": None,
                "actual_end": flood_status.get("latest_available"),
                "fallback": "flood-passthrough",
                "detail": flood_status.get("detail"),
                "handler": flood_status.get("handler"),
                "count": flood_status.get("count"),
            }
        else:  # only when lat/lon were missing entirely
            statuses[cid] = {
                "status": "queued", "value": None,
                "unit": CANONICAL_META[cid][1], "source": None,
                "actual_date": None, "actual_start": None, "actual_end": None,
                "fallback": None, "handler": "backend",
                "detail": ("Bundle carries no usable lat/lon, so no "
                           "alternative source could be queried.")}

    stored_key = None
    if lat is not None and lon is not None:
        stored_key = _store_extraction(lat, lon, end, values, statuses,
                                       payload.get("extraction_id"))
    n_values = len([c for c in CANONICAL_COMPONENTS if c in values])
    return {
        "component_statuses": statuses,
        "extracted_values": values,
        "values": values,
        "n_components_with_values": n_values,
        "n_components_total": len(CANONICAL_COMPONENTS),
        "stored_key": stored_key,
        "area": {"lat": lat, "lon": lon, "bbox": bbox},
        "dates": {"start": start, "end": end},
        "queued": [cid for cid, st in statuses.items()
                   if st["status"] == "queued"],
        "needs_key": [cid for cid, st in statuses.items()
                      if st["status"] == "needs-key"],
        # CAMS verification is the backend ADS jobs auth check in
        # /api/verify-key; pending only until that check runs.
        "key_status": {"cams": cams},
        "cams_detail": ("CAMS ADS key is verified server-side against "
                        "the ADS retrieve jobs endpoint; pending only "
                        "until that check runs."),
        "earthdata_status": earthdata,
        "earthdata_detail": (
            "C09/C10 no longer wait on the Earthdata token: NASA POWER "
            "fills them (labelled alternative source) while MERRA-2 "
            f"stays queued (token {earthdata})."),
    }


@app.post("/api/extract")
def extract(payload: dict):
    """Accept a data-extractor bundle (kind 'lupus-cortex-extraction').

    Values-first processing (see _process_extraction_bundle): bundle
    values are accepted, missing values are filled from NASA POWER /
    Open-Meteo / cached OSM / labelled static references, flood stays
    a CMR-evidence passthrough, and the extraction is stored in
    memory + file keyed by rounded lat/lon + date so /api/analyze
    conditions on it. The bundle and its processing are also appended
    to extractions.jsonl. Key values are never sent by the frontend
    and never stored here."""
    if not isinstance(payload, dict):
        raise HTTPException(status_code=422, detail="bundle must be an object")
    processed = _process_extraction_bundle(payload)
    _append_jsonl(LOG_DIR / "extractions.jsonl", {
        "received_at": datetime.now(timezone.utc).isoformat(),
        "bundle": payload,
        "backend_processing": processed,
    })
    return {"accepted": True,
            "extraction_id": payload.get("extraction_id"),
            **processed}


@app.post("/api/scenario")
def scenario(payload: dict):
    """Use Case / Scenario Lab.

    Accepts the frontend shape {lat, lon, name, date, extracted_values,
    scenario: {description, changes}} (top-level description/changes
    also accepted). Returns the full baseline report at top level (so
    the dashboard renders it like any analysis) plus a `scenario`
    comparison: documented assumption deltas applied to component
    scores, indices recomputed, Overall (9) and HWI (6) separate.
    """
    lat = float(payload.get("lat", 23.8103))
    lon = float(payload.get("lon", 90.4125))
    scen_in = payload.get("scenario") if isinstance(payload.get("scenario"), dict) else {}
    name = (payload.get("name") or scen_in.get("requested_location_name")
            or "Scenario location")
    description = str(scen_in.get("description") or payload.get("description") or "")
    changes = scen_in.get("changes") or payload.get("changes") or {}
    date = payload.get("date") or payload.get("date_end") or "2025-12-15"
    try:
        baseline = _build_report(lat, lon, name, date,
                                 extracted_values=payload.get("extracted_values"))
    except Exception as e:  # noqa: BLE001 - degraded baseline, not a 500
        baseline = _degraded_report(lat, lon, name, date, e)
    result = build_scenario_result(
        baseline, description, changes, INDEX_DEFS,
        OVERALL_WEIGHTS, HWI_WEIGHTS, score_label)
    baseline["scenario"] = result
    baseline["scenario_changes"] = changes
    return baseline
