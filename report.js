// Lupus Cortex — locally developed report generation (frontend only).
// Injects a "Generate Report" button, renders a printable A4 report from
// the last model report already in the browser, and prints to PDF via
// window.print() + @media print. No backend call, no new numbers: every
// value below is read from the report the dashboard already received
// (window.CortexAnalysis.snapshot().analysis, or the last
// 'cortex:analysis-ready' event). Missing sections say so; nothing is
// invented, and no cost figure is ever shown (the backend returns none).
//
// Data shapes (verified against dashboard.js / local-insights.js /
// usecases.js at head f94b52e):
//   report.overall {score,label,is_partial,missing_indices,
//     weight_coverage_pct,weights,version} + report.overall_score
//   report.hwi     {same shape; 6 wellbeing indices only, scoring v2.1}
//   report.indices {KEY:{key,name,category,target,score,label,status,
//     n_components_scored,n_components_proxy,n_components_unavailable}}
//   report.warnings [{severity,index,index_name,component,
//     component_name,message,confidence}]
//   report.recommendations {individual|community|industrial|government:
//     ["[KEY] text", ...]}  (flat array tolerated)
//   report.history {timestamps, indices:{KEY:{values}|[...]},
//     hwi:{values}, overall:{values}, source, note,
//     dynamic_components, held_static_components}
//   report.scenario (use cases) {description, human_wellbeing_effect,
//     overall/hwi {baseline,scenario,delta,baseline_label,
//     scenario_label,weight_coverage_pct}, indices [{key,name,in_hwi,
//     baseline,scenario,delta}], applied_changes [{rule,magnitude_pct,
//     source}], unsupported [str], component_changes [{id,name,
//     baseline_score,scenario_score,delta}], recommendations, assumptions}
//   report.location {lat,lon,name} · report.time {analyzed_at,
//     analysis_utc, observation_period} · report.data_quality
//     {coverage_pct,n_components_available,n_components_total,
//     n_components_extracted,extraction_match,notes}
//   report.domain {in_study_area,study_bbox,warning}
//   report.provenance {data_sources,limitations}
//   report.components {CID:{name,availability,value_source,actual_date,
//     extraction_fallback,score}}
(function () {
  'use strict';

  var INDICES = [
    { key: 'AQHI', name: 'Air Quality Health Index', target: 78 },
    { key: 'UHVI', name: 'Urban Heat Vulnerability Index', target: 76 },
    { key: 'GEAI', name: 'Green Environment Accessibility Index', target: 78 },
    { key: 'WSII', name: 'Water Security & Infrastructure Index', target: 75 },
    { key: 'TAI', name: 'Transport Accessibility Index', target: 78 },
    { key: 'HAI', name: 'Healthcare Accessibility Index', target: 78 },
    { key: 'CRI', name: 'Climate Resilience Index', target: 76 },
    { key: 'SCI', name: 'Social / Urban Vulnerability Index', target: 74 },
    { key: 'DRI', name: 'Disaster Readiness Index', target: 76 }
  ];
  // Scoring v2.1: Overall = all 9; HWI = only these 6 (TAI/CRI/DRI never).
  var HWI_KEYS = ['AQHI', 'UHVI', 'GEAI', 'WSII', 'HAI', 'SCI'];
  var OVERALL_WEIGHTS = { AQHI: 0.18, UHVI: 0.16, GEAI: 0.10, WSII: 0.12, TAI: 0.10, HAI: 0.12, CRI: 0.08, SCI: 0.08, DRI: 0.06 };
  var HWI_WEIGHTS = { AQHI: 0.236842, UHVI: 0.210526, GEAI: 0.131579, WSII: 0.157895, HAI: 0.157895, SCI: 0.105263 };
  var TIERS = [
    ['individual', 'Individual'],
    ['community', 'Community'],
    ['industrial', 'Industrial'],
    ['government', 'Government / municipal']
  ];
  var SEV_RANK = { critical: 0, high: 1, medium: 2, moderate: 2, low: 3, good: 4 };

  // ---------- small helpers ----------
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function fmt(v, dp) {
    var n = num(v);
    if (n == null) return '—';
    var r = Math.round(n * 10) / 10;
    return (dp === 0 || Number.isInteger(r)) ? String(Math.round(r)) : r.toFixed(1);
  }
  function signed(v) {
    var n = num(v);
    if (n == null) return '—';
    var r = Math.round(n * 10) / 10;
    return (r > 0 ? '+' : '') + (Number.isInteger(r) ? String(r) : r.toFixed(1));
  }
  function labelFromScore(s) {
    var n = num(s);
    if (n == null) return 'Unavailable';
    if (n >= 81) return 'Perfect';
    if (n >= 61) return 'Well managed';
    if (n >= 41) return 'Needs improvement';
    if (n >= 21) return 'Poor';
    return 'Harmful';
  }
  function fmtDate(v) {
    if (!v) return '—';
    var d = new Date(v);
    if (Number.isNaN(d.getTime())) return String(v);
    return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function fmtDay(v) {
    if (!v) return '—';
    var d = new Date(v);
    if (Number.isNaN(d.getTime())) return String(v);
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }
  function asList(v) { return Array.isArray(v) ? v : []; }
  function textOf(item) {
    if (item == null) return '';
    if (typeof item === 'string') return item;
    return item.text || item.action || item.message || item.title || item.description || '';
  }

  // ---------- logo (inline SVG, no external asset) ----------
  // Geometric mark: cortex ring of nodes around a leaf/pulse core.
  function logoSvg(size, cls) {
    var s = size || 44;
    return '<svg class="' + (cls || 'lxr-logo') + '" width="' + s + '" height="' + s + '" viewBox="0 0 64 64" role="img" aria-label="Lupus Cortex logo" xmlns="http://www.w3.org/2000/svg">'
      + '<circle cx="32" cy="32" r="29" fill="none" stroke="#0e7c66" stroke-width="3"/>'
      + '<circle cx="32" cy="32" r="21" fill="none" stroke="#14b8a6" stroke-width="1.6" stroke-dasharray="4 5"/>'
      + '<path d="M32 14 C42 22 44 32 32 50 C20 32 22 22 32 14 Z" fill="#0e7c66" opacity="0.88"/>'
      + '<path d="M32 20 L32 45" stroke="#e6fff7" stroke-width="2.4" stroke-linecap="round"/>'
      + '<path d="M32 30 L39 25 M32 37 L25 32" stroke="#e6fff7" stroke-width="2" stroke-linecap="round"/>'
      + '<circle cx="32" cy="6" r="3.4" fill="#f59e0b"/><circle cx="57" cy="40" r="3" fill="#14b8a6"/><circle cx="8" cy="42" r="3" fill="#0e7c66"/>'
      + '</svg>';
  }
  function watermarkHtml() {
    // position:fixed repeats on every printed page in browsers.
    return '<div class="lxr-watermark" aria-hidden="true"><div class="lxr-watermark-inner">'
      + logoSvg(210, 'lxr-watermark-logo')
      + '<div class="lxr-watermark-text">LUPUS CORTEX</div>'
      + '</div></div>';
  }

  // ---------- report access ----------
  var lastReport = null;
  function currentReport() {
    try {
      var snap = window.CortexAnalysis && window.CortexAnalysis.snapshot && window.CortexAnalysis.snapshot();
      if (snap && snap.analysis) return snap.analysis;
    } catch (e) { /* fall through to cached event report */ }
    return lastReport;
  }

  // ---------- section builders (pure: report -> html string) ----------
  function aggregateOf(report, kind) {
    var agg = kind === 'hwi' ? report.hwi : report.overall;
    if (agg && num(agg.score) != null) return agg;
    if (kind === 'overall' && num(report.overall_score) != null) return { score: Number(report.overall_score) };
    return agg && typeof agg === 'object' ? agg : null;
  }
  function partialNote(agg) {
    if (!agg) return '';
    var missing = asList(agg.missing_indices);
    if (agg.is_partial || missing.length || (num(agg.weight_coverage_pct) != null && Number(agg.weight_coverage_pct) < 100)) {
      return 'Partial — ' + (missing.length ? 'missing ' + missing.join(', ') + '; ' : '')
        + fmt(agg.weight_coverage_pct) + '% of index weight available, remaining weights renormalised.';
    }
    return '';
  }
  function scoreCard(title, subtitle, agg) {
    var score = agg ? num(agg.score) : null;
    var label = agg && (agg.label || agg.status) ? String(agg.label || agg.status) : labelFromScore(score);
    // Backend Partial labels already embed coverage; keep, and add detail.
    var note = partialNote(agg);
    return '<div class="lxr-card"><div class="lxr-card-title">' + esc(title) + '</div>'
      + '<div class="lxr-card-sub">' + esc(subtitle) + '</div>'
      + '<div class="lxr-card-score">' + (score == null ? '—' : fmt(score)) + '<span>/100</span></div>'
      + '<div class="lxr-card-label">' + esc(score == null ? 'Data unavailable' : label) + '</div>'
      + (note ? '<div class="lxr-card-note">' + esc(note) + '</div>' : '')
      + '</div>';
  }

  function indicesSection(report) {
    var indices = report.indices || {};
    var rows = INDICES.map(function (def) {
      var idx = indices[def.key] || {};
      var score = num(idx.score);
      var inHwi = HWI_KEYS.indexOf(def.key) !== -1;
      var target = num(idx.target) != null ? Number(idx.target) : def.target;
      var gap = score == null ? null : score - target;
      var comp = '';
      if (num(idx.n_components_scored) != null) {
        comp = fmt(idx.n_components_scored, 0) + ' scored'
          + (num(idx.n_components_proxy) ? ', ' + fmt(idx.n_components_proxy, 0) + ' proxy' : '')
          + (num(idx.n_components_unavailable) ? ', ' + fmt(idx.n_components_unavailable, 0) + ' unavailable' : '');
      }
      return '<tr><td><strong>' + def.key + '</strong> — ' + esc(idx.name || def.name) + '</td>'
        + '<td class="lxr-c">' + (score == null ? 'Unavailable' : fmt(score)) + '</td>'
        + '<td>' + esc(score == null ? 'Unavailable' : (idx.label || idx.status || labelFromScore(score))) + '</td>'
        + '<td class="lxr-c">' + fmt(target, 0) + '</td>'
        + '<td class="lxr-c">' + (gap == null ? '—' : signed(gap)) + '</td>'
        + '<td class="lxr-c">' + (inHwi ? 'Yes — HWI weight ' + HWI_WEIGHTS[def.key].toFixed(3) : 'Overall only') + '</td>'
        + '<td class="lxr-c">' + fmt(OVERALL_WEIGHTS[def.key] * 100, 0) + '%</td>'
        + '<td>' + esc(comp || '—') + '</td></tr>';
    }).join('');
    var anyScore = INDICES.some(function (d) { return num((indices[d.key] || {}).score) != null; });
    return '<section class="lxr-section"><h2>Nine indices</h2>'
      + '<p class="lxr-note">Overall counts all nine indices. HWI counts only AQHI, UHVI, GEAI, WSII, HAI and SCI — TAI, CRI and DRI are Overall-only and never enter HWI (scoring v2.1).</p>'
      + (anyScore ? '' : '<p class="lxr-empty">No index scores were returned in this run.</p>')
      + '<table class="lxr-table"><thead><tr><th>Index</th><th>Score /100</th><th>Label</th><th>Target</th><th>vs target</th><th>Counts in HWI</th><th>Overall weight</th><th>Components</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table></section>';
  }

  function communitySection(report) {
    var warnings = asList(report.warnings).slice();
    warnings.sort(function (a, b) {
      var ra = SEV_RANK[String((a && a.severity) || '').toLowerCase()];
      var rb = SEV_RANK[String((b && b.severity) || '').toLowerCase()];
      return (ra == null ? 5 : ra) - (rb == null ? 5 : rb);
    });
    if (!warnings.length) {
      return '<section class="lxr-section"><h2>Community needs</h2>'
        + '<p class="lxr-empty">No warnings were returned for this place in this run, so no urgent community needs are flagged here. That is the model report as returned — not a claim that no needs exist.</p></section>';
    }
    var items = warnings.map(function (w, i) {
      w = w || {};
      var title = w.component_name || w.title || w.index_name || 'Community need';
      var sev = String(w.severity || '').toLowerCase();
      return '<li><span class="lxr-rank">' + String(i + 1).padStart(2, '0') + '</span> '
        + '<strong>' + esc(title) + '</strong>'
        + (w.index ? ' <span class="lxr-tag">' + esc(w.index) + '</span>' : '')
        + (sev ? ' <span class="lxr-sev lxr-sev--' + esc(sev) + '">' + esc(sev) + '</span>' : '')
        + '<br><span>' + esc(w.message || w.summary || 'No explanatory text returned.') + '</span></li>';
    }).join('');
    return '<section class="lxr-section"><h2>Community needs</h2>'
      + '<p class="lxr-note">' + warnings.length + ' warning(s) returned by the model, highest severity first.</p>'
      + '<ol class="lxr-needs">' + items + '</ol></section>';
  }

  function tierActions(report) {
    var rec = report.recommendations;
    return TIERS.map(function (pair) {
      var key = pair[0], label = pair[1];
      var items = [];
      if (rec && !Array.isArray(rec) && Array.isArray(rec[key])) items = rec[key];
      else if (Array.isArray(rec) && key === 'community') items = rec;
      var seen = {}, actions = [];
      items.forEach(function (item) {
        var raw = textOf(item);
        if (!raw || seen[raw]) return;
        seen[raw] = true;
        var m = raw.match(/^\[([A-Za-z0-9 /-]+)\]\s*/);
        actions.push({ tag: m ? m[1].trim() : '', text: m ? raw.slice(m[0].length) : raw });
      });
      return { key: key, label: label, actions: actions };
    }).filter(function (t) { return t.actions.length; });
  }
  function actionsSection(report) {
    var tiers = tierActions(report);
    if (!tiers.length) {
      return '<section class="lxr-section"><h2>Recommended actions</h2>'
        + '<p class="lxr-empty">No recommendations were returned in this run.</p></section>';
    }
    var total = tiers.reduce(function (s, t) { return s + t.actions.length; }, 0);
    var html = tiers.map(function (tier) {
      return '<h3>' + esc(tier.label) + ' <small>(' + tier.actions.length + ')</small></h3><ul class="lxr-actions">'
        + tier.actions.map(function (a) {
          return '<li>' + (a.tag ? '<span class="lxr-tag">' + esc(a.tag) + '</span> ' : '') + esc(a.text) + '</li>';
        }).join('') + '</ul>';
    }).join('');
    return '<section class="lxr-section"><h2>Recommended actions by who acts</h2>'
      + '<p class="lxr-note">' + total + ' action(s) from the model report. No cost estimate is included — the backend returns none, so none is invented here.</p>'
      + html + '</section>';
  }

  // History series: array, {values}, or [{timestamp,value|score}].
  function parseSeries(series, sharedTs) {
    var values = Array.isArray(series) ? series : (series && series.values);
    var timestamps = series && Array.isArray(series.timestamps) ? series.timestamps.slice() : null;
    if (!Array.isArray(values) || !values.length) return null;
    if (values[0] && typeof values[0] === 'object') {
      timestamps = values.map(function (p) { return p.timestamp != null ? p.timestamp : (p.date != null ? p.date : (p.time != null ? p.time : null)); });
      values = values.map(function (p) { return p.value != null ? p.value : (p.score != null ? p.score : null); });
    }
    var numeric = values.map(function (v) { return num(v); });
    if (!numeric.some(function (v) { return v != null; })) return null;
    if (!timestamps || !timestamps.length) timestamps = Array.isArray(sharedTs) ? sharedTs.slice() : [];
    return { values: numeric, timestamps: timestamps };
  }
  function kpis(values) {
    var finite = values.filter(function (v) { return v != null; });
    if (!finite.length) return null;
    var latest = finite[finite.length - 1];
    return {
      count: finite.length, first: finite[0], latest: latest,
      average: finite.reduce(function (a, b) { return a + b; }, 0) / finite.length,
      change: finite.length > 1 ? latest - finite[0] : null
    };
  }
  function historySection(report) {
    var h = report.history || {};
    var sharedTs = Array.isArray(h.timestamps) ? h.timestamps : [];
    var series = {};
    Object.keys(h.indices || {}).forEach(function (k) {
      var p = parseSeries(h.indices[k], sharedTs);
      if (p) series[k] = p;
    });
    var overallP = parseSeries(h.overall != null ? h.overall : h.overall_score, sharedTs);
    if (overallP) series.OVERALL = overallP;
    var hwiP = parseSeries(h.hwi, sharedTs);
    if (hwiP) series.HWI = hwiP;
    var order = ['OVERALL', 'HWI'].concat(INDICES.map(function (d) { return d.key; }))
      .filter(function (k) { return series[k]; });
    var held = asList(h.held_static_components).map(function (c) {
      return c && typeof c === 'object' ? (c.id || c.key || c.name || '') : String(c);
    }).filter(Boolean);
    var dynamic = asList(h.dynamic_components).map(function (c) {
      return c && typeof c === 'object' ? (c.id || c.key || c.name || '') : String(c);
    }).filter(Boolean);
    var head = '<section class="lxr-section"><h2>Historical trends summary</h2>';
    if (!order.length) {
      return head + '<p class="lxr-empty">No historical series was returned in this run'
        + (h.note ? ' — ' + esc(h.note) : '') + ' No history is fabricated to fill this section.</p></section>';
    }
    var allTs = [];
    order.forEach(function (k) {
      series[k].timestamps.forEach(function (t) { if (t && Number.isFinite(Date.parse(t))) allTs.push(t); });
    });
    allTs.sort(function (a, b) { return Date.parse(a) - Date.parse(b); });
    var range = allTs.length
      ? 'History covers ' + fmtDay(allTs[0]) + ' → ' + fmtDay(allTs[allTs.length - 1]) + '.'
      : 'No dates were returned with the history series.';
    var rows = order.map(function (k) {
      var kpi = kpis(series[k].values);
      var name = k === 'OVERALL' ? 'Overall (all 9 indices)'
        : k === 'HWI' ? 'HWI (6 wellbeing indices)'
        : k + ' — ' + ((INDICES.filter(function (d) { return d.key === k; })[0] || {}).name || k);
      return '<tr><td><strong>' + esc(name) + '</strong></td>'
        + '<td class="lxr-c">' + fmt(kpi.latest) + '</td>'
        + '<td class="lxr-c">' + fmt(kpi.average) + '</td>'
        + '<td class="lxr-c">' + (kpi.change == null ? '—' : signed(kpi.change)) + '</td>'
        + '<td class="lxr-c">' + kpi.count + '</td></tr>';
    }).join('');
    return head
      + '<p class="lxr-note">' + esc(range) + ' Change is first → latest returned point in the window; missing points stay missing and are excluded, never interpolated.'
      + (h.source ? ' Source: ' + esc(h.source) + '.' : '')
      + (h.note ? ' ' + esc(h.note) : '') + '</p>'
      + (held.length
        ? '<p class="lxr-warnbox"><strong>Held-static label:</strong> ' + held.length + ' component(s) (' + esc(held.join(', '))
          + ') are held at their current report score for every day of this window. Their flat contribution is a held value, not measured stability; movement above comes only from the dynamic components'
          + (dynamic.length ? ' (' + esc(dynamic.join(', ')) + ')' : '') + '.</p>'
        : '')
      + '<table class="lxr-table"><thead><tr><th>Series</th><th>Latest</th><th>Average</th><th>Change (first → latest)</th><th>Points</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table></section>';
  }

  function scenarioSection(report) {
    var sc = report.scenario || (report.analysis && report.analysis.scenario);
    if (!sc) return ''; // graceful: section only when a scenario ran
    function aggCard(title, agg, note) {
      if (!agg) return '';
      var d = num(agg.delta);
      var arrow = d == null ? '—' : d > 0 ? '▲' : d < 0 ? '▼' : '—';
      return '<div class="lxr-card"><div class="lxr-card-title">' + esc(title) + '</div>'
        + '<div class="lxr-card-sub">' + esc(note) + '</div>'
        + '<div class="lxr-card-score" style="font-size:26px">' + fmt(agg.baseline) + ' → ' + fmt(agg.scenario)
        + ' <span>' + arrow + ' ' + signed(agg.delta) + '</span></div>'
        + '<div class="lxr-card-label">' + esc(agg.baseline_label || '') + ' → ' + esc(agg.scenario_label || '') + '</div>'
        + (num(agg.weight_coverage_pct) != null && Number(agg.weight_coverage_pct) < 100
          ? '<div class="lxr-card-note">Partial (' + fmt(agg.weight_coverage_pct) + '% weight coverage)</div>' : '')
        + '</div>';
    }
    var rows = asList(sc.indices).map(function (r) {
      r = r || {};
      return '<tr><td><strong>' + esc(r.key || '') + '</strong> — ' + esc(r.name || '') + '</td>'
        + '<td class="lxr-c">' + (r.in_hwi ? 'Yes' : 'Overall only') + '</td>'
        + '<td class="lxr-c">' + fmt(r.baseline) + '</td>'
        + '<td class="lxr-c">' + fmt(r.scenario) + '</td>'
        + '<td class="lxr-c">' + signed(r.delta) + '</td></tr>';
    }).join('');
    var applied = asList(sc.applied_changes);
    var unsupported = asList(sc.unsupported);
    var compChanges = asList(sc.component_changes);
    var assumptions = asList(sc.assumptions).map(textOf).filter(Boolean);
    return '<section class="lxr-section"><h2>Use-case scenario comparison</h2>'
      + '<p><strong>Your scenario:</strong> ' + esc(sc.description || '—') + '</p>'
      + (sc.human_wellbeing_effect ? '<p>' + esc(sc.human_wellbeing_effect) + '</p>' : '')
      + '<div class="lxr-cards">'
      + aggCard('Overall score (all 9 indices)', sc.overall, 'Every index counts')
      + aggCard('Human Wellbeing Index — HWI (6 indices)', sc.hwi, 'AQHI, UHVI, GEAI, WSII, HAI, SCI only')
      + '</div>'
      + (rows ? '<h3>Index by index</h3><table class="lxr-table"><thead><tr><th>Index</th><th>Counts in HWI</th><th>Baseline</th><th>Scenario</th><th>Change</th></tr></thead><tbody>' + rows + '</tbody></table>' : '')
      + '<h3>What was applied</h3>'
      + (applied.length
        ? '<ul class="lxr-actions">' + applied.map(function (a) {
            a = a || {};
            return '<li><strong>' + esc(String(a.rule || '').replace(/_/g, ' ')) + '</strong> (' + fmt(a.magnitude_pct) + '%) — ' + esc(a.source || '') + '</li>';
          }).join('') + '</ul>'
        : '<p class="lxr-empty">No documented change could be applied, so this is the baseline analysis only.</p>')
      + (unsupported.length ? '<p><strong>Not applied:</strong> ' + unsupported.map(function (u) { return esc(textOf(u) || u); }).join(' ') + '</p>' : '')
      + (compChanges.length
        ? '<h3>Component scores that moved</h3><ul class="lxr-actions">' + compChanges.map(function (c) {
            c = c || {};
            return '<li>' + esc(c.name || '') + ' (' + esc(c.id || '') + '): ' + fmt(c.baseline_score) + ' → ' + fmt(c.scenario_score) + ' (' + signed(c.delta) + ')</li>';
          }).join('') + '</ul>'
        : '')
      + (assumptions.length ? '<p class="lxr-note"><strong>Assumptions:</strong> ' + assumptions.map(esc).join(' ') + '</p>' : '')
      + '</section>';
  }

  function sourcesSection(report) {
    var dq = report.data_quality || {};
    var prov = report.provenance || {};
    var domain = report.domain || null;
    var overall = aggregateOf(report, 'overall');
    var hwi = aggregateOf(report, 'hwi');
    var lines = [];
    var coverage = num(dq.coverage_pct != null ? dq.coverage_pct : dq.coverage);
    lines.push('<li><strong>Data coverage:</strong> ' + (coverage == null ? 'unavailable' : fmt(coverage) + '%')
      + (num(dq.n_components_available) != null && num(dq.n_components_total) != null
        ? ' (' + fmt(dq.n_components_available, 0) + ' of ' + fmt(dq.n_components_total, 0) + ' canonical components scored)' : '')
      + (num(dq.n_components_extracted) != null ? '; ' + fmt(dq.n_components_extracted, 0) + ' component(s) from extracted values' : '')
      + '.</li>');
    if (dq.extraction_match && dq.extraction_match.detail) {
      lines.push('<li><strong>Extraction match:</strong> ' + esc(dq.extraction_match.detail) + '</li>');
    }
    var oNote = partialNote(overall), hNote = partialNote(hwi);
    lines.push('<li><strong>Overall (9):</strong> ' + (oNote ? esc(oNote) : 'full weight coverage.') + '</li>');
    lines.push('<li><strong>HWI (6):</strong> ' + (hNote ? esc(hNote) : 'full weight coverage.') + '</li>');
    if (domain) {
      if (domain.in_study_area === false) {
        lines.push('<li class="lxr-alert"><strong>Out of study area:</strong> '
          + esc(domain.warning || 'Models were trained on 22.80–24.80N, 89.24–91.31E (Bangladesh). Scores outside are unvalidated extrapolation (spatial transfer untested), not a measured global assessment.')
          + '</li>');
      } else if (domain.in_study_area === true) {
        lines.push('<li><strong>Study area:</strong> inside the trained area (22.80–24.80N, 89.24–91.31E).</li>');
      }
    }
    // Honest per-component labels: availability / value_source / fallback.
    var comps = report.components || {};
    var bySource = {}, fallbacks = [];
    Object.keys(comps).forEach(function (cid) {
      var c = comps[cid] || {};
      var src = String(c.value_source || c.availability || 'unlabelled');
      var bucket = src.indexOf('extracted:') === 0 ? 'extracted' : src;
      bySource[bucket] = (bySource[bucket] || 0) + 1;
      if (c.extraction_fallback || c.fallback) {
        fallbacks.push(cid + ' (' + esc(c.name || cid) + '): fallback — ' + esc(c.extraction_fallback || c.fallback)
          + (c.actual_date ? ', actual date ' + esc(c.actual_date) : ''));
      }
    });
    var srcKeys = Object.keys(bySource);
    if (srcKeys.length) {
      lines.push('<li><strong>Component value sources:</strong> '
        + srcKeys.sort().map(function (k) { return esc(k) + ' × ' + bySource[k]; }).join(', ')
        + '. Median-conditioned values are model inference conditioned on training medians, not observed recent history; extracted values carry their real source and date.</li>');
    }
    if (fallbacks.length) {
      lines.push('<li><strong>Labelled fallbacks (' + fallbacks.length + '):</strong><ul>'
        + fallbacks.map(function (f) { return '<li>' + f + '</li>'; }).join('') + '</ul></li>');
    }
    asList(prov.data_sources).forEach(function (s) {
      lines.push('<li><strong>Source:</strong> ' + esc(textOf(s) || s) + '</li>');
    });
    asList(dq.notes).concat(asList(prov.limitations)).forEach(function (n) {
      var t = textOf(n) || n;
      if (t) lines.push('<li>' + esc(t) + '</li>');
    });
    return '<section class="lxr-section"><h2>Sources, coverage &amp; honest labels</h2>'
      + '<ul class="lxr-sources">' + lines.join('') + '</ul>'
      + '<p class="lxr-note">Scores use scoring v' + esc(report.scoring_version || (hwi && hwi.version) || '2.1')
      + ' (Overall = all 9 indices; HWI = 6 wellbeing indices). Earlier-version scores are not comparable. '
      + 'This report is generated locally in the browser from the model report above; it adds no new measurements.</p></section>';
  }

  function buildReportHtml(report, opts) {
    opts = opts || {};
    report = report || {};
    var loc = report.location || {};
    var lat = num(loc.lat), lon = num(loc.lon != null ? loc.lon : loc.lng);
    var place = loc.name || opts.place || 'Selected location';
    var analyzed = (report.time && (report.time.analyzed_at || report.time.analysis_utc)) || null;
    var generated = opts.generatedAt || new Date().toISOString();
    var scoring = report.scoring_version || (report.hwi && report.hwi.version) || '2.1';
    var overall = aggregateOf(report, 'overall');
    var hwi = aggregateOf(report, 'hwi');
    var domain = report.domain || {};
    var summary = report.analysis && report.analysis.summary;

    return '<article class="lxr-report">'
      + watermarkHtml()
      + '<header class="lxr-cover">'
      + '<div class="lxr-brand">' + logoSvg(52)
      + '<div><div class="lxr-wordmark">LUPUS CORTEX</div>'
      + '<div class="lxr-tagline">Urban intelligence · human wellbeing</div></div></div>'
      + '<h1>Urban Health &amp; Human Wellbeing Report</h1>'
      + '<div class="lxr-place">' + esc(place) + '</div>'
      + '<table class="lxr-meta"><tbody>'
      + '<tr><th>Coordinates</th><td>' + (lat == null || lon == null ? '—' : lat.toFixed(5) + ', ' + lon.toFixed(5)) + '</td>'
      + '<th>Analysis date</th><td>' + esc(fmtDate(analyzed)) + '</td></tr>'
      + '<tr><th>Report generated</th><td>' + esc(fmtDate(generated)) + '</td>'
      + '<th>Scoring</th><td>v' + esc(scoring) + ' — Overall (9 indices) · HWI (6 wellbeing indices)</td></tr>'
      + ((report.time && report.time.observation_period)
        ? '<tr><th>Observation period</th><td>' + esc(report.time.observation_period) + '</td>'
          + '<th>Analysis ID</th><td>' + esc(report.analysis_id || '—') + '</td></tr>'
        : '')
      + '</tbody></table>'
      + (domain.in_study_area === false
        ? '<p class="lxr-warnbox"><strong>Out of study area.</strong> '
          + esc(domain.warning || 'Scores outside 22.80–24.80N, 89.24–91.31E are unvalidated extrapolation.') + '</p>'
        : '')
      + (summary ? '<p class="lxr-summary">' + esc(summary) + '</p>' : '')
      + '</header>'
      + '<section class="lxr-section"><h2>Headline scores</h2><div class="lxr-cards">'
      + scoreCard('Overall Score', 'All 9 indices', overall)
      + scoreCard('Human Wellbeing Index (HWI)', '6 wellbeing indices: AQHI, UHVI, GEAI, WSII, HAI, SCI', hwi)
      + '</div><p class="lxr-note">Overall and HWI are different aggregates and are never interchangeable: Overall includes transport, climate resilience and disaster readiness; HWI does not.</p></section>'
      + indicesSection(report)
      + communitySection(report)
      + actionsSection(report)
      + historySection(report)
      + scenarioSection(report)
      + sourcesSection(report)
      + '<footer class="lxr-footer-fixed">Lupus Cortex · ' + esc(place)
      + ' · generated ' + esc(fmtDay(generated)) + ' · scoring v' + esc(scoring) + '</footer>'
      + '</article>';
  }

  // ---------- styles (screen overlay + print A4) ----------
  var CSS = [
    '#lxGenerateReportBtn{cursor:pointer}',
    '#lxReportOverlay{position:fixed;inset:0;z-index:99999;background:rgba(4,20,28,.72);overflow:auto;padding:18px}',
    '#lxReportOverlay .lxr-toolbar{max-width:820px;margin:0 auto 12px;display:flex;gap:10px;justify-content:flex-end}',
    '#lxReportOverlay .lxr-toolbar button{padding:10px 18px;border-radius:10px;border:1px solid #14b8a6;background:#0e7c66;color:#fff;font-weight:700;cursor:pointer}',
    '#lxReportOverlay .lxr-toolbar button.lxr-close{background:#fff;color:#0b2b33}',
    '.lxr-report{position:relative;max-width:820px;margin:0 auto;background:#fff;color:#12262e;font-family:Georgia,"Times New Roman",serif;padding:44px 48px 64px;box-shadow:0 18px 60px rgba(0,0,0,.45);-webkit-print-color-adjust:exact;print-color-adjust:exact}',
    '.lxr-report *{box-sizing:border-box}',
    '.lxr-watermark{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:0;overflow:hidden}',
    '.lxr-watermark-inner{transform:rotate(-32deg);text-align:center;opacity:.07}',
    '.lxr-watermark-text{font-family:Helvetica,Arial,sans-serif;font-weight:800;letter-spacing:.35em;font-size:44px;color:#0e7c66;margin-top:6px;white-space:nowrap}',
    '.lxr-report header,.lxr-report section,.lxr-report footer{position:relative;z-index:1}',
    '.lxr-brand{display:flex;align-items:center;gap:14px;border-bottom:3px solid #0e7c66;padding-bottom:14px}',
    '.lxr-wordmark{font-family:Helvetica,Arial,sans-serif;font-weight:800;letter-spacing:.28em;font-size:22px;color:#0b4f42}',
    '.lxr-tagline{font-family:Helvetica,Arial,sans-serif;font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#5b7a82}',
    '.lxr-cover h1{font-size:30px;line-height:1.15;margin:22px 0 6px;color:#0b2b33}',
    '.lxr-place{font-size:20px;color:#0e7c66;font-weight:700;margin-bottom:14px}',
    '.lxr-meta{width:100%;border-collapse:collapse;font-family:Helvetica,Arial,sans-serif;font-size:12.5px;margin:10px 0}',
    '.lxr-meta th{text-align:left;color:#5b7a82;font-weight:600;padding:5px 10px 5px 0;white-space:nowrap}',
    '.lxr-meta td{padding:5px 18px 5px 0}',
    '.lxr-summary{font-size:15px;line-height:1.55}',
    '.lxr-section{margin-top:30px}',
    '.lxr-section h2{font-family:Helvetica,Arial,sans-serif;font-size:17px;letter-spacing:.04em;color:#0b4f42;border-bottom:1.5px solid #cfe8e1;padding-bottom:6px;margin:0 0 12px}',
    '.lxr-section h3{font-family:Helvetica,Arial,sans-serif;font-size:14px;color:#0b2b33;margin:16px 0 6px}',
    '.lxr-note{font-size:13px;color:#47636c;line-height:1.5}',
    '.lxr-empty{font-size:14px;color:#47636c;background:#f2f7f5;border:1px dashed #b9d8cf;border-radius:8px;padding:12px 14px;line-height:1.5}',
    '.lxr-warnbox{font-size:13.5px;line-height:1.55;background:#fff7e8;border:1px solid #f0c36d;border-radius:8px;padding:12px 14px}',
    '.lxr-cards{display:flex;gap:16px;flex-wrap:wrap}',
    '.lxr-card{flex:1;min-width:240px;border:1.5px solid #0e7c66;border-radius:14px;padding:18px;background:#f4fbf8}',
    '.lxr-card-title{font-family:Helvetica,Arial,sans-serif;font-weight:800;font-size:15px;color:#0b4f42}',
    '.lxr-card-sub{font-family:Helvetica,Arial,sans-serif;font-size:11.5px;color:#5b7a82;margin:3px 0 8px}',
    '.lxr-card-score{font-size:46px;font-weight:800;color:#0b2b33;line-height:1}',
    '.lxr-card-score span{font-size:16px;color:#5b7a82;font-weight:400}',
    '.lxr-card-label{font-family:Helvetica,Arial,sans-serif;font-weight:700;margin-top:6px}',
    '.lxr-card-note{font-size:12.5px;color:#8a5a00;margin-top:6px;line-height:1.45}',
    '.lxr-table{width:100%;border-collapse:collapse;font-family:Helvetica,Arial,sans-serif;font-size:12.5px}',
    '.lxr-table th{text-align:left;background:#e8f4f0;color:#0b4f42;padding:7px 8px;border-bottom:2px solid #0e7c66}',
    '.lxr-table td{padding:7px 8px;border-bottom:1px solid #e2ece9;vertical-align:top}',
    '.lxr-c{text-align:center!important}',
    '.lxr-needs{list-style:none;padding:0;margin:0}',
    '.lxr-needs li{padding:10px 12px;border:1px solid #e2ece9;border-radius:10px;margin:8px 0;line-height:1.5;font-size:14px;background:rgba(255,255,255,.75)}',
    '.lxr-rank{font-family:Helvetica,Arial,sans-serif;font-weight:800;color:#0e7c66}',
    '.lxr-tag{font-family:Helvetica,Arial,sans-serif;font-size:10.5px;font-weight:800;background:#dff3ec;color:#0b4f42;border-radius:999px;padding:2px 8px}',
    '.lxr-sev{font-family:Helvetica,Arial,sans-serif;font-size:10.5px;font-weight:800;text-transform:uppercase;border-radius:999px;padding:2px 8px;background:#fde8e8;color:#9b2226}',
    '.lxr-sev--medium,.lxr-sev--moderate{background:#fdf0d5;color:#8a5a00}',
    '.lxr-sev--low,.lxr-sev--good{background:#dff3ec;color:#0b4f42}',
    '.lxr-actions{line-height:1.55;font-size:14px;padding-left:20px}',
    '.lxr-actions li{margin:5px 0}',
    '.lxr-sources{line-height:1.55;font-size:13.5px;padding-left:20px}',
    '.lxr-sources li{margin:6px 0}',
    '.lxr-alert{color:#9b2226}',
    '.lxr-footer-fixed{display:none}',
    '@page{size:A4;margin:16mm 14mm 18mm;@bottom-right{content:"Page " counter(page) " of " counter(pages);font-family:Helvetica,Arial,sans-serif;font-size:9pt;color:#5b7a82}}',
    '@media print{',
    '  html,body{background:#fff!important}',
    '  body>*:not(#lxReportOverlay){display:none!important}',
    '  #lxReportOverlay{position:static;overflow:visible;padding:0;background:#fff}',
    '  #lxReportOverlay .lxr-toolbar{display:none!important}',
    '  .lxr-report{max-width:none;margin:0;padding:0 0 12mm;box-shadow:none;font-size:11pt}',
    '  .lxr-watermark{position:fixed;inset:0;z-index:0}',
    '  .lxr-footer-fixed{display:block;position:fixed;bottom:0;left:0;right:0;z-index:2;font-family:Helvetica,Arial,sans-serif;font-size:8.5pt;color:#5b7a82;border-top:1px solid #cfe8e1;padding-top:4px;background:rgba(255,255,255,.85)}',
    '  .lxr-section{break-inside:auto}',
    '  .lxr-card,.lxr-needs li,.lxr-warnbox{break-inside:avoid}',
    '  .lxr-table tr{break-inside:avoid}',
    '  .lxr-section h2,.lxr-section h3{break-after:avoid}',
    '}'
  ].join('\n');

  function ensureStyle() {
    if (document.getElementById('lxReportStyle')) return;
    var style = document.createElement('style');
    style.id = 'lxReportStyle';
    style.textContent = CSS;
    (document.head || document.body).appendChild(style);
  }

  // ---------- overlay ----------
  function closeReport() {
    var overlay = document.getElementById('lxReportOverlay');
    if (overlay && overlay.remove) overlay.remove();
    else if (overlay && overlay.parentElement) overlay.parentElement.removeChild(overlay);
    if (document.body) document.body.style.overflow = '';
  }
  function openReport(report) {
    ensureStyle();
    closeReport();
    var overlay = document.createElement('div');
    overlay.id = 'lxReportOverlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', 'Lupus Cortex report');
    var body = report
      ? buildReportHtml(report)
      : '<article class="lxr-report">' + watermarkHtml()
        + '<header class="lxr-cover"><div class="lxr-brand">' + logoSvg(52)
        + '<div><div class="lxr-wordmark">LUPUS CORTEX</div></div></div>'
        + '<h1>No analysis yet</h1><p class="lxr-empty">Run an analysis for a place first — select a location and wait for the model report — then choose Generate Report again. '
        + 'The report is built locally from that model report; nothing is generated without one.</p></header></article>';
    overlay.innerHTML = '<div class="lxr-toolbar">'
      + '<button type="button" class="lxr-close" id="lxReportCloseBtn">Close</button>'
      + (report ? '<button type="button" id="lxReportPrintBtn">Print / Save as PDF</button>' : '')
      + '</div>' + body;
    document.body.appendChild(overlay);
    if (document.body) document.body.style.overflow = 'hidden';
    var closeBtn = document.getElementById('lxReportCloseBtn');
    if (closeBtn) closeBtn.onclick = closeReport;
    var printBtn = document.getElementById('lxReportPrintBtn');
    if (printBtn) printBtn.onclick = function () { window.print(); };
    overlay.onclick = function (e) { if (e.target === overlay) closeReport(); };
    return overlay;
  }
  function generateReport() {
    return openReport(currentReport());
  }

  // ---------- button injection ----------
  function findAnchor() {
    var byId = function (id) { return document.getElementById(id); };
    var overall = byId('overallScore');
    var card = overall && overall.closest ? overall.closest('.overall-score-card') : null;
    if (card && card.parentElement) return { parent: card.parentElement, before: null };
    var hwiCard = byId('hwiScoreCard');
    if (hwiCard && hwiCard.parentElement) return { parent: hwiCard.parentElement, before: null };
    var grid = byId('indicesGrid');
    if (grid && grid.parentElement) return { parent: grid.parentElement, before: grid };
    var community = byId('communityPanel');
    if (community && community.parentElement) return { parent: community.parentElement, before: community };
    var header = document.querySelector && document.querySelector('header, nav, .header, .navbar');
    if (header) return { parent: header, before: null };
    return document.body ? { parent: document.body, before: null, floating: true } : null;
  }
  function injectButton() {
    if (document.getElementById('lxGenerateReportBtn')) return document.getElementById('lxGenerateReportBtn');
    var anchor = findAnchor();
    if (!anchor) return null;
    ensureStyle();
    var btn = document.createElement('button');
    btn.id = 'lxGenerateReportBtn';
    btn.type = 'button';
    btn.className = 'lx-generate-report-btn';
    btn.textContent = 'Generate Report';
    btn.setAttribute('aria-label', 'Generate printable Lupus Cortex report for the current analysis');
    btn.style.cssText = 'margin:12px 0;padding:11px 20px;border-radius:12px;border:1px solid #14b8a6;'
      + 'background:#0e7c66;color:#fff;font-weight:700;font-size:14px;cursor:pointer;'
      + (anchor.floating ? 'position:fixed;right:18px;bottom:18px;z-index:99998;box-shadow:0 10px 30px rgba(0,0,0,.35);' : '');
    btn.onclick = generateReport;
    if (anchor.before && anchor.parent.insertBefore) anchor.parent.insertBefore(btn, anchor.before);
    else anchor.parent.appendChild(btn);
    return btn;
  }

  function init() {
    injectButton();
    // Dashboard DOM may render after this script; retry a few times.
    [600, 1800, 4000].forEach(function (ms) {
      if (typeof setTimeout === 'function') setTimeout(injectButton, ms);
    });
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('cortex:analysis-ready', function (e) {
      var detail = e && e.detail;
      lastReport = (detail && detail.analysis && detail.indices == null) ? detail.analysis : detail;
      injectButton();
    });
    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
      else init();
    }
  }

  var api = {
    buildReportHtml: buildReportHtml,
    generateReport: generateReport,
    openReport: openReport,
    closeReport: closeReport,
    injectButton: injectButton,
    currentReport: currentReport,
    logoSvg: logoSvg,
    _internals: {
      esc: esc, fmt: fmt, signed: signed, labelFromScore: labelFromScore,
      parseSeries: parseSeries, kpis: kpis, tierActions: tierActions,
      aggregateOf: aggregateOf, partialNote: partialNote,
      INDICES: INDICES, HWI_KEYS: HWI_KEYS, CSS: CSS
    }
  };
  if (typeof window !== 'undefined') window.LupusReport = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
}());
