# Lupus Cortex Scoring v2.0 (2026-12-23)

Rakat-approved full rescale. Historical v1.0 scores are NOT comparable.

- Component scores: full [0,100] reachable. Threshold components anchor
  reference_min / threshold_low (40 or 85) / threshold_high (85 or 40) /
  reference_max piecewise-linearly.
- Comfort bands: air temperature optimum 24-28°C (=100), 35°C=45, 40°C=10;
  land-surface temperature optimum 25-32°C (=100), 45°C=30. Humidity,
  precipitation, soil moisture, SPI and context components use documented
  anchors in `model_api_v4.py` (`_COMFORT_ANCHORS`).
- HWI v2.0 weights (all nine indices, sum 1.00): AQHI .18, UHVI .16,
  GEAI .10, WSII .12, TAI .10, HAI .12, CRI .08, SCI .08, DRI .06.
  Missing indices renormalize over available weights; label shows
  Partial + missing indices + weight coverage.
- Labels continuous: >=81 Perfect, >=61 Well managed, >=41 Needs
  improvement, >=21 Poor, else Harmful. No fractional gaps.
- Out-of-study-area (outside 22.80-24.80N, 89.24-91.31E) reports carry
  `domain.in_study_area=false` + warning: unvalidated extrapolation,
  spatial transfer untested. Bangladesh static values serve in-domain only.
- API: `scoring_version`, `hwi.version/status/weights`, `domain` in report.

## Scoring v2.1 (2026-12-23) — Overall (9) split from HWI (6)

Rakat correction: Overall and HWI are different aggregates, never equal
by construction (v2.0 wrongly set Overall = HWI over all nine).

- **Overall Score** = weighted mean of ALL NINE indices, v2.0 weights
  (AQHI .18, UHVI .16, GEAI .10, WSII .12, TAI .10, HAI .12, CRI .08,
  SCI .08, DRI .06; sum 1.00).
- **HWI** = weighted mean of ONLY the SIX wellbeing indices AQHI, UHVI,
  GEAI, WSII, HAI, SCI. Weights are their v2.0 weights renormalized over
  0.76: AQHI .236842, UHVI .210526, GEAI .131579, WSII .157895,
  HAI .157895, SCI .105263 (sum 1.00). TAI/CRI/DRI never enter HWI.
- Missing indices renormalize within each aggregate separately; Partial
  label + weight coverage reported separately for Overall (of 9) and
  HWI (of 6). Missing TAI/CRI/DRI moves Overall only; missing HAI moves
  both.
- API: `overall_score`, `overall{score,label,weights,contributions,
  weight_coverage_pct,missing_indices}`, `hwi{...}` (6 weights),
  `scoring_version`/`hwi.version` = "2.1". v2.0 HWI values equal the old
  Overall and are not comparable with v2.1 HWI.
