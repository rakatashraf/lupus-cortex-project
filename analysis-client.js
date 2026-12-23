(function () {
  'use strict';

  const state = { status: 'idle', analysis: null, request: null, error: null };
  let requestSeq = 0; // monotonic id: only the latest response may render
  /* Backend base: explicit window override first, then the URL saved from
   * the extractor's API-keys popup (localStorage), then the local model
   * backend default. The local backend runs on the Mac at 127.0.0.1:8100;
   * the public Pages site cannot reach localhost, so paste a public
   * backend URL in the popup when one exists. */
  function storedApiBase() {
    try { return String(localStorage.getItem('lupus_cortex_api_base') || '').replace(/\/$/, ''); } catch (_) { return ''; }
  }
  const apiBase = String(window.LUPUS_CORTEX_API_BASE || '').replace(/\/$/, '') || storedApiBase() || 'http://127.0.0.1:8100';

  function emit(name, detail) { window.dispatchEvent(new CustomEvent(name, { detail })); }

  /* The model backend serves canonical report schema v3 (model_api_v4,
   * built on the v4 Jupyter-trained RF models). The dashboard renders the
   * v3 report fields, so the client accepts 3.0 here. */
  const REQUIRED_SCHEMA_VERSION = '3.0';

  function valid(report) {
    if (!report || typeof report !== 'object' || report.schema_version !== REQUIRED_SCHEMA_VERSION) return false;
    const location = report.location || {};
    const lat = Number(location.lat);
    const lon = Number(location.lon ?? location.lng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) return false;
    if (!report.analysis_id || !report.model_version) return false;
    if (!report.time || typeof report.time !== 'object') return false;
    if (!report.data_quality || typeof report.data_quality !== 'object') return false;
    if (!report.components || typeof report.components !== 'object' || Array.isArray(report.components)) return false;
    if (!report.indices || typeof report.indices !== 'object' || Array.isArray(report.indices)) return false;
    if (!report.hwi || typeof report.hwi !== 'object') return false;
    if (!report.analysis || typeof report.analysis !== 'object') return false;
    return ['history', 'forecasts', 'warnings', 'recommendations', 'provenance'].every(key => Object.hasOwn(report, key));
  }

  async function request(location, options = {}) {
    const lat = Number(location?.lat);
    const lng = Number(location?.lng ?? location?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      state.status = 'error'; state.error = 'A valid latitude and longitude are required.';
      emit('cortex:analysis-error', { ...state });
      return null;
    }
    const scenario = options.scenario || null;
    /* Extraction hand-off: after an extraction the extractor passes
     * {extracted_values, bundle}; Refresh/place-select pass nothing, so
     * fall back to the last bundle in this browser when it matches the
     * requested point. Without date+extracted_values the backend
     * defaults to 2025-12-15 median-conditioned scores (stale UI). */
    const bundle = options.bundle || window.LUPUS_LAST_BUNDLE || null;
    const bundlePoint = bundle && (bundle.area || bundle.point || bundle.location) || null;
    const bundlePointMatches = !!bundlePoint && Number.isFinite(Number(bundlePoint.lat)) && (Math.abs(Number(bundlePoint.lat) - lat) < 0.01 && Math.abs(Number(bundlePoint.lng ?? bundlePoint.lon) - lng) < 0.01);
    /* User-typed custom range (extractor) wins over any preset/stale
     * bundle date. A cached bundle is only reused when it was
     * extracted for exactly the requested range — otherwise its
     * values/date would silently override what the user typed. */
    const dates = options.dates || location?.dates || null;
    const bundleDatesMatch = !dates || !!(bundle && bundle.dates && bundle.dates.start === dates.start && bundle.dates.end === dates.end);
    const bundleMatches = bundlePointMatches && bundleDatesMatch;
    const extractedValues = options.extracted_values || (bundleMatches ? (window.LUPUS_EXTRACTED_VALUES || null) : null);
    const date = (dates && (dates.end || dates.start)) || options.date || location?.date || (bundleMatches && bundle && bundle.dates && (bundle.dates.end || bundle.dates.start)) || null;
    if (!extractedValues && state.status === 'awaiting_model' && state.request && state.request.lat === lat && state.request.lon === lng && Boolean(state.request.scenario) === Boolean(scenario)) return null;
    const seq = ++requestSeq;
    state.status = 'awaiting_model'; state.error = null;
    state.request = {
      lat, lon: lng, name: location?.name || 'Selected location',
      requested_at: new Date().toISOString(),
      scenario,
      ...(date ? { date } : {}),
      ...(dates && dates.start ? { date_start: dates.start } : {}),
      ...(dates && dates.end ? { date_end: dates.end } : {}),
      ...(extractedValues ? { extracted_values: extractedValues } : {})
    };
    emit('cortex:analysis-request', { ...state.request });
    emit('cortex:analysis-state', { ...state });
    if (!apiBase) {
      state.status = 'error'; state.error = 'Analysis unavailable: model backend is not configured.';
      emit('cortex:analysis-error', { ...state }); emit('cortex:analysis-state', { ...state });
      return null;
    }
    try {
      const endpoint = `${apiBase}${scenario ? '/api/scenario' : '/api/analyze'}`;
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state.request) });
      if (!response.ok) throw new Error(`Analysis request failed (${response.status}).`);
      const report = await response.json();
      if (seq !== requestSeq) return null; // superseded by a newer place/request
      const rLat = Number(report.location?.lat), rLon = Number(report.location?.lon ?? report.location?.lng);
      if (Number.isFinite(rLat) && (Math.abs(rLat - lat) > 0.05 || Math.abs(rLon - lng) > 0.05)) return null;
      return ingest(report);
    } catch (error) {
      if (seq !== requestSeq) return null;
      state.status = 'error'; state.error = error.message;
      emit('cortex:analysis-error', { ...state });
      return null;
    }
  }

  function ingest(report) {
    if (!valid(report)) throw new Error(`The model response must follow Lupus Cortex schema ${REQUIRED_SCHEMA_VERSION}.`);
    state.analysis = report; state.status = 'ready'; state.error = null;
    emit('cortex:analysis-ready', report);
    emit('cortex:analysis-state', { ...state });
    return report;
  }

  async function fetchLiveReport(indexKey) {
    /* Fresh every call: randomised live search on the backend, report
     * text is never cached in the browser. Per-index on demand: pass one
     * index key (or 'HWI') when its tab opens — the backend then runs only
     * that index's searches instead of all nine upfront (~25 s). The
     * already-computed model report rides along (trimmed) so the backend
     * does not re-run the model just to narrate its scores. */
    const r = state.request || {};
    const a = state.analysis || null;
    const report = a ? {
      location: a.location, indices: a.indices, hwi: a.hwi, overall: a.overall, overall_score: a.overall_score,
      scoring_version: a.scoring_version,
      components: Object.fromEntries(Object.entries(a.components || {}).map(
        ([k, c]) => [k, { name: c?.name, score: c?.score, value: c?.value, unit: c?.unit }])),
    } : null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(`${apiBase}/api/report/live`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...r, index: indexKey || null, report }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`Live report failed (${res.status}).`);
      return res.json();
    } finally { clearTimeout(timer); }
  }
  /* ---- AI chat -------------------------------------------------------
   * POST /api/chat {message, history, report, scenario}
   *   -> {answer, sources, suggestions, grounded_in}
   * The chat is grounded in the already-computed model report: a trimmed
   * copy rides along (same idea as fetchLiveReport) so the backend never
   * re-runs the model just to answer questions about its scores. The
   * browser invents no environmental values of its own. */
  function capList(value, max) {
    return Array.isArray(value) ? value.slice(0, max) : value;
  }

  /* needs / actions / trends / scenario may live on the snapshot, on the
   * report itself, or nested under report.analysis depending on which
   * surface produced them — take the first place that actually has one. */
  function snapshotExtra(key) {
    const a = state.analysis || {};
    const candidates = [state[key], a[key], a.analysis && a.analysis[key],
      key === 'scenario' && state.request && state.request.scenario];
    return candidates.find(v => v !== undefined && v !== null && v !== '') ?? null;
  }

  function trimmedChatReport() {
    const a = state.analysis;
    if (!a) return null;
    const report = {
      analysis_id: a.analysis_id, model_version: a.model_version,
      schema_version: a.schema_version, scoring_version: a.scoring_version,
      location: a.location, time: a.time, data_quality: a.data_quality,
      indices: Object.fromEntries(Object.entries(a.indices || {}).map(
        ([k, v]) => [k, v && typeof v === 'object'
          ? { name: v.name, score: v.score, label: v.label, coverage: v.coverage ?? v.coverage_pct }
          : v])),
      hwi: a.hwi, overall: a.overall, overall_score: a.overall_score,
      components: Object.fromEntries(Object.entries(a.components || {}).map(
        ([k, c]) => [k, { name: c?.name, score: c?.score, value: c?.value, unit: c?.unit, availability: c?.availability }])),
      analysis: a.analysis ? {
        summary: a.analysis.summary,
        findings: capList(a.analysis.findings, 12),
        risks: capList(a.analysis.risks, 12),
      } : null,
      warnings: capList(a.warnings, 12),
      recommendations: a.recommendations,
      history: a.history ? { trend: a.history.trend, anomalies: capList(a.history.anomalies, 8) } : null,
      forecasts: a.forecasts ? { horizon: a.forecasts.horizon, note: a.forecasts.note, uncertainty: a.forecasts.uncertainty } : null,
      provenance: a.provenance ? { limitations: capList(a.provenance.limitations, 8) } : null,
    };
    for (const key of ['needs', 'actions', 'trends']) {
      const extra = snapshotExtra(key);
      if (extra !== null) report[key] = capList(extra, 20);
    }
    return report;
  }

  function sanitizedHistory(history) {
    if (!Array.isArray(history)) return [];
    return history
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .slice(-12)
      .map(m => ({ role: m.role, content: m.content.slice(0, 2000) }));
  }

  async function fetchChat(message, history) {
    const text = String(message || '').trim();
    if (!text) throw new Error('Type a question first.');
    if (!apiBase) throw new Error('Chat unavailable: model backend is not configured.');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90000);
    let res;
    try {
      res = await fetch(`${apiBase}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          history: sanitizedHistory(history),
          report: trimmedChatReport(),
          scenario: snapshotExtra('scenario'),
        }),
        signal: ctrl.signal,
      });
    } catch (error) {
      if (error && error.name === 'AbortError') throw new Error('The chat service took too long to answer. Please try again.');
      throw new Error('Could not reach the chat service. Check that the model backend is running, then retry.');
    } finally { clearTimeout(timer); }
    let data = null;
    try { data = await res.json(); } catch (_) { /* non-JSON error page */ }
    if (!res.ok) {
      const detail = data && (data.detail || data.error || data.message);
      throw new Error(typeof detail === 'string' && detail ? detail : `Chat request failed (${res.status}).`);
    }
    if (!data || typeof data.answer !== 'string' || !data.answer.trim()) {
      throw new Error('The chat service returned an empty answer. Please try again.');
    }
    return {
      answer: data.answer,
      sources: Array.isArray(data.sources) ? data.sources : [],
      suggestions: Array.isArray(data.suggestions) ? data.suggestions.filter(s => typeof s === 'string' && s.trim()).slice(0, 4) : [],
      grounded_in: data.grounded_in ?? null,
    };
  }
  window.CortexAnalysis = { request, ingest, fetchLiveReport, fetchChat, snapshot: () => ({ ...state }) };
  window.addEventListener('cortex:place-selected', event => request(event.detail));
}());
