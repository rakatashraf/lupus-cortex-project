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
import threading
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import joblib
import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, field_validator

from report_schema_v3 import (
    SCHEMA_VERSION, CANONICAL_COMPONENTS, INDICES, INDEX_DEFS,
    HWI_WEIGHTS, HWI_VERSION, score_label, report_skeleton, validate_report,
)
from index_detail import build_index_detail, build_hwi_detail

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
    "C03": ("NO₂", "ppb", "lower_is_better"),
    "C04": ("O₃", "ppm", "lower_is_better"),
    "C05": ("SO₂", "ppb", "lower_is_better"),
    "C06": ("CO", "ppb", "lower_is_better"),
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


def _predict_lstm(cid: str, date: str) -> tuple[float | None, str | None]:
    """(value, error_note). Any failure -> (None, honest reason), never a guess.

    The 30-day input sequence is median-conditioned: value_fused, value_lag1
    and value_roll7 use the per-component TRAINING MEDIANS (the stats file
    has no value_fused median, so the value_lag1 median is the proxy),
    clipped to the training clips; doy_sin/cos come from the calendar days
    ending at the requested date. The sequence is scaled by the component's
    fitted StandardScaler (the model outputs raw values — the scaler scales
    inputs only). A global TF import failure returns (None, None): it is
    reported once in the data_quality notes, not on every component.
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

def _features_for(lat: float, lon: float, date: str, entry: dict) -> np.ndarray:
    """18-feature inference vector (exact training order).

    No live history exists at request time, so lag/roll features use the
    per-component TRAINING MEDIANS and missing flags are 1. doy_sin/cos and
    month come from the requested date; latitude/longitude from the request;
    reference/threshold features from the training medians. Lag/roll
    features are clipped to the training clips.
    """
    medians = entry.get("medians", {})
    clips = entry.get("clips", {})
    dt = datetime.strptime(date, "%Y-%m-%d")
    doy = dt.timetuple().tm_yday
    feats = {
        "value_lag1": medians.get("value_lag1", 0),
        "value_lag3": medians.get("value_lag3", 0),
        "value_lag7": medians.get("value_lag7", 0),
        "value_roll7": medians.get("value_roll7", 0),
        "value_roll30": medians.get("value_roll30", 0),
        "value_lag1_missing": 1,
        "value_lag3_missing": 1,
        "value_lag7_missing": 1,
        "value_roll7_missing": 1,
        "value_roll30_missing": 1,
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


def _predict_rf(cid: str, lat: float, lon: float, date: str) -> tuple[float | None, str | None]:
    """(value, error_note). Any failure -> (None, honest reason), never a guess."""
    try:
        stats = _load_stats()
    except Exception as e:
        return None, f"Preprocessing stats unavailable: {e}"
    entry = stats.get(cid)
    if entry is None:
        return None, f"No preprocessing stats for {cid}"
    try:
        X = _features_for(lat, lon, date, entry)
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

def _score(value: float | None, direction: str, ref: dict | None) -> float | None:
    """Direction-aware 0-100 scoring using reference thresholds where available."""
    if value is None or value != value:
        return None
    try:
        t_low = float(ref["threshold_low"]) if ref and ref.get("threshold_low") else None
        t_high = float(ref["threshold_high"]) if ref and ref.get("threshold_high") else None
        rmin = float(ref["reference_min"]) if ref and ref.get("reference_min") else 0
        rmax = float(ref["reference_max"]) if ref and ref.get("reference_max") else 100
    except (ValueError, TypeError):
        t_low, t_high, rmin, rmax = None, None, 0, 100

    if direction == "higher_is_better":
        if t_low is None:
            return max(0.0, min(100.0, 100 * (value - rmin) / max(1e-9, rmax - rmin)))
        if value <= t_low: return 25.0
        if value >= t_high: return 90.0
        return 25 + 65 * (value - t_low) / max(1e-9, t_high - t_low)
    if direction == "lower_is_better":
        if t_low is None:
            return max(0.0, min(100.0, 100 * (1 - (value - rmin) / max(1e-9, rmax - rmin))))
        if value <= t_low: return 90.0
        if value >= t_high: return 25.0
        return 90 - 65 * (value - t_low) / max(1e-9, t_high - t_low)
    # context_dependent / optimal_range: score by distance from reference band centre
    if t_low is not None and t_high is not None:
        centre = (t_low + t_high) / 2
        half = max(1e-9, (t_high - t_low) / 2)
        dist = abs(value - centre) / half
        return max(10.0, 85 - 40 * min(dist, 2) / 2)
    return 55.0


_UNAVAILABLE_NOTES = {
    "C12": "No trained RF model (ineligible — too few distinct dates in the 2015–2025 master); land cover is annual data, used directly for analysis, not served as a prediction.",
    "C13": "No trained RF model (ineligible — too few distinct dates); built-up percentage is derived from annual land-cover data.",
    "C21": "No trained RF model (ineligible — too few distinct dates); population density is static/annual data.",
    "C22": "No trained RF model (ineligible — too few distinct dates); vulnerable-age population is static/annual data.",
    "C23": "No trained RF model; no live OSM feed in this service (the v3 service served these from OSM extracts).",
    "C24": "No trained RF model; no live OSM feed in this service (the v3 service served these from OSM extracts).",
    "C25": "No trained RF model; no live OSM feed in this service (the v3 service served these from OSM extracts).",
    "C26": "No trained RF model (ineligible — too few distinct dates); green-space accessibility is derived from annual land-cover data.",
    "C27": "No trained RF model; no live OSM feed in this service (the v3 service served these from OSM extracts).",
    "C29a": "No trained RF model (ineligible — too few distinct dates); elevation is static terrain data.",
}


def _component_result(cid: str, lat: float, lon: float, date: str,
                      c15_value: float | None = None) -> dict:
    name, unit, direction = CANONICAL_META[cid]
    ref = _load_ref().get(cid)
    availability, value, note = "unavailable", None, None
    validation = None
    rf_value = lstm_value = ensemble_value = None
    model_used = None
    ensemble_weights = None
    lstm_validation = None

    if cid in RF_COMPONENTS:
        # Served value = frozen §13 ensemble (RF + LSTM). RF and LSTM values
        # are exposed alongside; if one model fails, the blend renormalizes
        # over the model that did produce a value; if the ensemble weights
        # are unavailable entirely, the RF value is served alone (disclosed).
        rf_value, err = _predict_rf(cid, lat, lon, date)
        lstm_value, lstm_err = _predict_lstm(cid, date)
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
        availability = "available" if value is not None else "unavailable"
        validation = _validation_for(cid)
        notes = []
        if err:
            notes.append(err)
        if lstm_err:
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
        if ensemble_note:
            notes.append(ensemble_note)
        note = " ".join(notes) if notes else None
    elif cid == "C16":
        # Derived only: 95th-percentile exceedance from the C15 ensemble prediction.
        if c15_value is not None:
            value = c15_value
            availability = "derived"
            note = "Derived: 95th-percentile exceedance (from C15 ensemble prediction)"
    elif cid == "C14":
        note = "Derived from C13 (built-up percentage); C13 has no trained RF model, so C14 cannot be derived."
    elif cid in STATIC_MEASURED:
        value, note = STATIC_MEASURED[cid]
        availability = "measured"  # Static measured-only, no predictive model
    else:
        note = _UNAVAILABLE_NOTES.get(
            cid, "No trained RF model and no other validated source in this service.")

    score = _score(value, direction, ref)
    result = {
        "id": cid, "name": name, "value": value, "unit": unit,
        "score": round(score, 1) if score is not None else None,
        "label": score_label(score),
        "availability": availability,
        "reference": {"threshold_low": ref.get("threshold_low") if ref else None,
                      "threshold_high": ref.get("threshold_high") if ref else None,
                      "source": ref.get("source_organization") if ref else None,
                      "basis": ref.get("scientific_basis") if ref else None},
        "note": note,
        "model_version": MODEL_VERSION,
    }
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
        "reference": {"threshold_low": None, "threshold_high": None,
                      "source": None, "basis": None},
        "note": note,
        "model_version": MODEL_VERSION,
    }


def _safe_component_result(cid: str, lat: float, lon: float, date: str,
                           c15_value: float | None = None) -> dict:
    """One component failing (model file, stats, LSTM) must not sink
    the whole report: it is reported unavailable with the reason and
    every other component still renders its median-conditioned score."""
    try:
        return _component_result(cid, lat, lon, date, c15_value=c15_value)
    except Exception as e:  # noqa: BLE001 - resilience by design
        return _unavailable_component(
            cid, f"Component computation failed ({type(e).__name__}: {e}); "
                 "reported unavailable, never invented. Other components "
                 "use the median-conditioned fallback.")


def _data_quality_notes(n_avail: int, present: list[str]) -> list[str]:
    """Honest disclosure notes for every report."""
    below, no_val = _validation_summary()
    lstm_below, lstm_no_val = _lstm_validation_summary()
    defaults, _fitted = _ensemble_summary()
    notes = [
        "Inference uses training medians for lag/roll features (no live recent "
        "history at request time); missing flags = 1; reference/threshold "
        "features from per-component training medians. Predictions are "
        "median-conditioned estimates, not forecasts from observed recent history.",
        "Served value per trained component: frozen §13 ensemble (RF + LSTM). "
        "LSTM sequences are likewise median-conditioned (training medians for "
        "value_fused/value_lag1/value_roll7; day-of-year from the 30 calendar "
        "days ending at the requested date). RF and LSTM values are shown per "
        "component.",
    ]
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
        "derived-only entries (C16 derived from the C15 ensemble prediction; C14 "
        "unavailable — no C13 model).")
    return notes


def _build_report(lat: float, lon: float, name: str, date: str) -> dict:
    _load_ref()
    _load_checkpoints()
    report = report_skeleton()
    report["analysis_id"] = f"lc-{uuid.uuid4().hex[:12]}"
    report["model_version"] = MODEL_VERSION
    report["location"] = {"lat": lat, "lon": lon, "name": name}
    now = datetime.now(timezone.utc).isoformat()
    report["time"] = {"analysis_utc": now, "analyzed_at": now,
                      "observation_period": "2015-01-01 to 2025-12-31"}

    # C15 first: C16 derives from its prediction. Every component is
    # guarded: partial failure renders unavailable rows + the scores
    # that did compute (median-conditioned), never a hard error.
    c15 = _safe_component_result("C15", lat, lon, date)
    c15_value = c15["value"] if c15["availability"] == "available" else None
    comps = {}
    for cid in CANONICAL_COMPONENTS:
        comps[cid] = c15 if cid == "C15" else _safe_component_result(cid, lat, lon, date)
    # Derived-only extras (not canonical components).
    comps["C14"] = _safe_component_result("C14", lat, lon, date)
    comps["C16"] = _safe_component_result("C16", lat, lon, date, c15_value=c15_value)
    report["components"] = comps

    n_avail = sum(1 for cid in CANONICAL_COMPONENTS
                  if comps[cid]["availability"] in ("available", "derived", "proxy", "measured"))
    present, _missing = _model_inventory()
    report["data_quality"] = {
        "coverage_pct": round(100 * n_avail / len(CANONICAL_COMPONENTS), 1),
        "n_components_available": n_avail,
        "n_components_total": len(CANONICAL_COMPONENTS),
        "notes": _data_quality_notes(n_avail, present),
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

    # HWI with full detail (same partial-coverage logic as v3).
    wsum, wtot = 0.0, 0.0
    total_weight = sum(HWI_WEIGHTS.values())
    available_indices = []
    missing_indices = []
    for ikey, w in HWI_WEIGHTS.items():
        s = indices[ikey]["score"]
        if s is not None:
            wsum += w * s
            wtot += w
            available_indices.append(ikey)
        else:
            missing_indices.append(ikey)
    hwi = round(wsum / wtot, 1) if wtot else None
    coverage_pct = round(100 * wtot / total_weight, 1) if total_weight else 0
    if hwi is not None and coverage_pct < 100:
        hwi_label = f"Partial HWI ({coverage_pct}% weight coverage)"
    elif hwi is not None:
        hwi_label = score_label(hwi)
    else:
        hwi_label = "Unavailable"
    try:
        hwi_detail = build_hwi_detail(hwi, hwi_label, indices, HWI_WEIGHTS)
    except Exception as e:  # noqa: BLE001 - HWI score itself already computed
        hwi_detail = {"score": hwi, "label": hwi_label,
                      "error": f"HWI detail failed ({type(e).__name__}: {e})"}
    hwi_detail.setdefault("score", hwi)
    hwi_detail.setdefault("label", hwi_label)
    hwi_detail["weight_coverage_pct"] = coverage_pct
    hwi_detail["available_indices"] = available_indices
    hwi_detail["missing_indices"] = missing_indices
    hwi_detail["is_partial"] = coverage_pct < 100
    report["hwi"] = hwi_detail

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
        "summary": f"HWI {hwi} ({hwi_label}) at {name}. "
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
    report["provenance"] = {
        "model_artifacts": artifacts,
        "data_sources": ["master 2015–2025 (30 components)",
                         "fixed_reference_30.csv (32 canonical entries)"],
        "limitations": report["data_quality"]["notes"] + [
            "Ensemble test evidence (§14b, R² 0.978) covers the 11 components with "
            "validation data on the common test set; the 7 no-validation components "
            "use the 0.5/0.5 equal-weight default and have no ensemble test score.",
            "LSTM sequences are median-conditioned (no live history); LSTM values "
            "are estimates in the same regime as the RF median-feature inference.",
            "Median-feature inference: predictions are conditioned on training medians, not on observed recent history.",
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
                  "availability": c.get("availability")}
            for cid, c in report.get("components", {}).items()
        },
    })


# ---------- Request models ----------

class AnalyzeRequest(BaseModel):
    lat: float
    lon: float
    name: str = "Selected location"
    date: str | None = None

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
                      "/api/proxy/openaq", "/api/proxy/worldpop", "/api/overpass"],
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
    weights = _load_ensemble_weights()
    for cid in RF_COMPONENTS:
        rf_value, _err = _predict_rf(cid, req.lat, req.lon, date)
        lstm_value, _lerr = _predict_lstm(cid, date)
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
            "units": {c: CANONICAL_META[c][1] for c in rf_out}}


@app.post("/api/analyze")
def analyze(req: AnalyzeRequest):
    date = req.date or "2025-12-15"
    try:
        report = _build_report(req.lat, req.lon, req.name, date)
    except Exception as e:  # noqa: BLE001 - render honest degraded report
        report = _degraded_report(req.lat, req.lon, req.name, date, e)
    _log_analysis(report, req.lat, req.lon, req.name, date)
    return report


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
    """Current-OSM feature count for C23/C24/C25/C27 (whitelisted).
    Upstream failure returns HTTP 200 status 'queued', not an error."""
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
    result = _overpass_count(cid, bbox)
    result["component_id"] = cid
    result["detail"] = _osm_detail(cid, result)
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
            "features in the area. Feature count is extraction "
            "evidence, not a validated component value; analysis uses "
            "its median-conditioned/static fallback for this component.")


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


def _process_extraction_bundle(payload: dict) -> dict:
    """Per-component backend status transitions for one bundle."""
    manifest = payload.get("manifest") or {}
    key_statuses = manifest.get("key_statuses") or {}
    earthdata = str(key_statuses.get("earthdata") or "missing")
    cams = str(key_statuses.get("cams") or "missing")
    area = payload.get("area") or {}
    bbox = _valid_bbox(area.get("bbox"))
    statuses: dict[str, dict] = {}
    components = payload.get("components")
    if not isinstance(components, list):
        components = []
    for entry in components:
        if not isinstance(entry, dict):
            continue
        cid = str(entry.get("id") or "")
        if not cid:
            continue
        incoming = str(entry.get("status") or "")
        if cid in ("C09", "C10"):
            if earthdata in ("missing", "expired", "invalid"):
                statuses[cid] = {
                    "status": "needs-key", "handler": _QUEUED_HANDLERS[cid],
                    "detail": (
                        f"MERRA-2 queued for backend, but the Earthdata "
                        f"token is {earthdata} — regenerate the token and "
                        "enter it in the API keys popup. No value invented; "
                        "analysis uses the median-conditioned fallback.")}
            else:
                statuses[cid] = {
                    "status": "queued", "handler": _QUEUED_HANDLERS[cid],
                    "detail": (
                        "MERRA-2 queued for backend: GES DISC is not "
                        "browser-callable and this service holds no "
                        "Earthdata token value (key values never leave "
                        "the browser), so the leg stays queued until the "
                        "token is provisioned server-side. Analysis uses "
                        "the median-conditioned fallback.")}
        elif cid == "C19" and incoming in ("queued", "unavailable", "error"):
            # Backend flood evidence leg (CMR LANCE granules).
            if bbox is None:
                statuses[cid] = {
                    "status": "queued", "handler": _QUEUED_HANDLERS[cid],
                    "detail": ("Flood leg queued for backend CMR check, "
                               "but the bundle carries no valid bbox.")}
            else:
                try:
                    statuses[cid] = _flood_evidence(
                        bbox, payload.get("dates") or {})
                except Exception:
                    statuses[cid] = {
                        "status": "queued",
                        "handler": _QUEUED_HANDLERS[cid],
                        "detail": ("Flood CMR check could not reach NASA "
                                   "CMR in this run — queued for retry, "
                                   "not a no-data result. Analysis uses "
                                   "the median-conditioned fallback.")}
        elif cid == "C30a":
            statuses[cid] = {
                "status": "queued", "handler": _QUEUED_HANDLERS[cid],
                "detail": ("Disaster exposure queued: UNDRR Sendai "
                           "Framework Monitor is national self-reporting "
                           "with no public API for study-area values "
                           "(checked 2026-12-23: UNDRR Datahub API "
                           "returns 403, INFORM Risk Index service "
                           "unavailable) — queued with exact reason, "
                           "not faked. Analysis uses the "
                           "median-conditioned fallback.")}
        elif cid in OVERPASS_CLAUSES and incoming in (
                "queued", "unavailable", "error"):
            # Backend actually processes the OSM retry, sequentially.
            if bbox is None:
                statuses[cid] = {
                    "status": "queued", "handler": "OpenStreetMap (Overpass)",
                    "detail": ("OSM leg queued for backend Overpass retry, "
                               "but the bundle carries no valid bbox.")}
            else:
                result = _overpass_count(cid, bbox)
                statuses[cid] = {
                    "status": result["status"],
                    "handler": "OpenStreetMap (Overpass)",
                    "detail": _osm_detail(cid, result),
                    "count": result.get("count"),
                    "osm_base_timestamp": result.get("osm_base_timestamp"),
                    "extracted_at": result.get("extracted_at"),
                    "endpoint": result.get("endpoint"),
                }
        elif incoming == "queued":
            statuses[cid] = {
                "status": "queued", "handler": "backend",
                "detail": ("Queued for backend; no handler wired for "
                           "this leg yet — queued, not dropped.")}
        elif incoming == "needs-key":
            statuses[cid] = {
                "status": "needs-key", "handler": "backend",
                "detail": entry.get("evidence") or
                          "Needs the matching API key in the popup."}
        else:
            statuses[cid] = {
                "status": incoming or "recorded", "handler": "recorded",
                "detail": entry.get("evidence") or "Recorded as extracted."}
    return {
        "component_statuses": statuses,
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
    }


@app.post("/api/extract")
def extract(payload: dict):
    """Accept a data-extractor bundle (kind 'lupus-cortex-extraction').

    Queued legs are processed into honest per-component status
    transitions (see _process_extraction_bundle): OSM legs are retried
    server-side via Overpass mirrors, MERRA-2 reports needs-key while
    the Earthdata token is missing/expired/invalid, flood/UNDRR stay
    queued with reasons, CAMS stays pending by design. The bundle and
    its transitions are stored as one JSON line in extractions.jsonl.
    Key values are never sent by the frontend and never stored here.
    """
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
    """Scenario analysis: baseline report + documented assumption deltas."""
    lat = float(payload.get("lat", 23.8103))
    lon = float(payload.get("lon", 90.4125))
    name = payload.get("name", "Scenario location")
    changes = payload.get("changes", {})
    date = payload.get("date") or "2025-12-15"
    try:
        baseline = _build_report(lat, lon, name, date)
    except Exception as e:  # noqa: BLE001 - degraded baseline, not a 500
        baseline = _degraded_report(lat, lon, name, date, e)
    return {
        "schema_version": SCHEMA_VERSION,
        "baseline": baseline,
        "scenario_changes": changes,
        "note": ("Scenario deltas are assumption-based, not model-predicted. "
                 "Supported variables: green_space_change_pct, emission_change_pct. "
                 "Unsupported variables are reported, not invented."),
        "assumptions": ["Linear response assumed for documented deltas only.",
                        "Baseline predictions use median-feature inference (see report data_quality notes)."],
    }
