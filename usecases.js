// Use Cases / Scenario Lab: describe a planning change, get a proper
// baseline-vs-scenario analysis. Backend owns every number; this file
// only collects intent and renders the result in natural language.
(function () {
  'use strict';
  const byId = id => document.getElementById(id);
  const escapeHtml = v => String(v ?? '').replace(/[&<>\"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmt = v => (v === null || v === undefined || !Number.isFinite(Number(v)) ? 'Unavailable' : Number(v).toFixed(1));
  const signed = v => (v === null || v === undefined ? '—' : `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(1)}`);
  const EXAMPLES = [
    'Increase green space by 20% and plant trees along roads',
    'Reduce industrial emissions by 30%',
    'Build a new hospital and improve public transport by 25%',
    'Improve drainage and flood protection, upgrade waste management',
  ];

  function renderWaiting(message) {
    const container = byId('recommendationsContainer');
    const list = byId('recommendationsList');
    if (!container || !list) return;
    container.classList.remove('hidden');
    list.innerHTML = `<div class="analysis-empty-state"><span>Scenario analysis</span><h3>${escapeHtml(message)}</h3><p>Supported themes: green space, emissions, traffic, public transport, roads, healthcare, flood protection, water &amp; sanitation, cooling, waste, housing, disaster preparedness. Add a size like “by 20%” for a sized estimate.</p></div>`;
  }

  function parseCoordinates(value) {
    const values = String(value || '').split(',').map(i => Number(i.trim()));
    if (values.length !== 2 || !Number.isFinite(values[0]) || !Number.isFinite(values[1])) return null;
    const [lat, lon] = values;
    return lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 ? { lat, lon } : null;
  }

  function initUseCases() {
    const button = byId('analyzeScenarioBtn');
    if (button) button.onclick = analyzeScenario;
    const desc = byId('usecaseDescription');
    if (desc && !byId('usecaseExamples')) {
      const wrap = document.createElement('div');
      wrap.id = 'usecaseExamples';
      wrap.innerHTML = '<p style="margin:8px 0 4px"><b>Try an example:</b></p>' +
        EXAMPLES.map(e => `<button type="button" class="quick-btn usecase-example" style="margin:2px">${escapeHtml(e)}</button>`).join('');
      desc.insertAdjacentElement('afterend', wrap);
      wrap.querySelectorAll('.usecase-example').forEach(btn => {
        btn.onclick = () => { desc.value = btn.textContent; desc.focus(); };
      });
    }
    const req = window.CortexAnalysis?.snapshot?.().request;
    const locInput = byId('usecaseLocation');
    if (locInput && !locInput.value && req && Number.isFinite(req.lat)) {
      locInput.value = `${req.lat}, ${req.lon}`;
      const nameInput = byId('usecaseLocationName');
      if (nameInput && !nameInput.value && req.name) nameInput.value = req.name;
    }
  }

  function analyzeScenario() {
    const coordinates = parseCoordinates(byId('usecaseLocation')?.value);
    const description = byId('usecaseDescription')?.value.trim();
    const name = byId('usecaseLocationName')?.value.trim() || 'Scenario location';
    if (!coordinates) { renderWaiting('Enter valid coordinates, for example 23.8103, 90.4125.'); return; }
    if (!description) { renderWaiting('Describe the scenario, for example “Increase green space by 20%”.'); return; }
    if (!window.CortexAnalysis?.request) {
      renderWaiting('Analysis service is not loaded yet. Open the dashboard first, then try again.');
      return;
    }
    const baseline = window.CortexAnalysis.snapshot?.().analysis;
    const scenario = { mode: 'scenario', baseline_analysis_id: baseline?.analysis_id || null,
      changes: {}, description, requested_location_name: name };
    window.CortexAnalysis.request({ ...coordinates, lng: coordinates.lon, name }, { scenario });
    renderWaiting('Analyzing your scenario… baseline first, then the documented changes are applied.');
  }

  function aggCard(title, agg, note) {
    if (!agg) return '';
    const arrow = agg.delta > 0 ? '▲' : agg.delta < 0 ? '▼' : '—';
    return `<article style="flex:1;min-width:220px;border:1px solid var(--border,#ccc);border-radius:12px;padding:14px">
      <h4>${escapeHtml(title)}</h4>
      <p style="font-size:1.4em;margin:6px 0"><b>${fmt(agg.baseline)}</b> → <b>${fmt(agg.scenario)}</b> <span>${arrow} ${signed(agg.delta)}</span></p>
      <p>${escapeHtml(agg.baseline_label || '')} → ${escapeHtml(agg.scenario_label || '')}</p>
      <p><small>${escapeHtml(note)}${agg.weight_coverage_pct < 100 ? ` · Partial (${agg.weight_coverage_pct}% weight coverage)` : ''}</small></p></article>`;
  }

  function renderScenarioReport(report) {
    const scenario = report?.scenario || report?.analysis?.scenario;
    if (!scenario) return;
    const container = byId('recommendationsContainer');
    const list = byId('recommendationsList');
    if (!container || !list) return;
    const place = report?.location?.name || 'Scenario location';
    const applied = scenario.applied_changes || [];
    const unsupported = scenario.unsupported || [];
    const rows = scenario.indices || [];
    const compChanges = scenario.component_changes || [];
    const recs = scenario.recommendations || {};
    const recHtml = ['individual', 'community', 'industrial', 'government']
      .filter(t => Array.isArray(recs[t]) && recs[t].length)
      .map(t => `<h5 style="text-transform:capitalize;margin:10px 0 4px">${t}</h5><ul>${recs[t].slice(0, 5).map(r => `<li>${escapeHtml(r)}</li>`).join('')}</ul>`).join('');
    container.classList.remove('hidden');
    list.innerHTML = `<section class="scenario-report">
      <h3>Scenario result — ${escapeHtml(place)}</h3>
      <p><b>Your scenario:</b> ${escapeHtml(scenario.description || '')}</p>
      <p>${escapeHtml(scenario.human_wellbeing_effect || '')}</p>
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        ${aggCard('Overall score (all 9 indices)', scenario.overall, 'Every index counts')}
        ${aggCard('Human Wellbeing Index — HWI (6 indices)', scenario.hwi, 'AQHI, UHVI, GEAI, WSII, HAI, SCI only')}
      </div>
      <h4>Index by index</h4>
      <table style="width:100%;border-collapse:collapse">
        <thead><tr><th align="left">Index</th><th>Counts in HWI</th><th>Baseline</th><th>Scenario</th><th>Change</th></tr></thead>
        <tbody>${rows.map(r => `<tr><td><b>${escapeHtml(r.key)}</b> — ${escapeHtml(r.name)}</td>
          <td align="center">${r.in_hwi ? 'Yes' : 'Overall only'}</td>
          <td align="center">${fmt(r.baseline)}</td><td align="center">${fmt(r.scenario)}</td>
          <td align="center">${signed(r.delta)}</td></tr>`).join('')}</tbody></table>
      <h4>What was applied</h4>
      ${applied.length ? `<ul>${applied.map(a => `<li><b>${escapeHtml(a.rule.replace(/_/g, ' '))}</b> (${fmt(a.magnitude_pct)}%) — ${escapeHtml(a.source)}</li>`).join('')}</ul>`
        : '<p>No documented change could be applied, so this is the baseline analysis only.</p>'}
      ${unsupported.length ? `<p><b>Not applied:</b> ${unsupported.map(escapeHtml).join(' ')}</p>` : ''}
      ${compChanges.length ? `<h4>Component scores that moved</h4><ul>${compChanges.slice(0, 12).map(c =>
        `<li>${escapeHtml(c.name)} (${escapeHtml(c.id)}): ${fmt(c.baseline_score)} → ${fmt(c.scenario_score)} (${signed(c.delta)})</li>`).join('')}</ul>` : ''}
      ${recHtml ? `<h4>Recommended actions for this place</h4>${recHtml}` : ''}
      <p><small>${(scenario.assumptions || []).map(escapeHtml).join(' ')}</small></p>
    </section>`;
    container.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  window.initUseCases = initUseCases;
  // Auto-init: the app never calls initUseCases, so wire it ourselves.
  // initUseCases is idempotent (onclick reassignment + chip guard), so
  // calling it on DOM ready, on nav clicks, and when the section's
  // elements appear late is safe.
  function autoInit() { initUseCases(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoInit);
  } else {
    autoInit();
  }
  document.addEventListener('click', () => setTimeout(autoInit, 0), true);
  if (!byId('analyzeScenarioBtn') && window.MutationObserver) {
    const observer = new MutationObserver(() => {
      if (byId('analyzeScenarioBtn')) { autoInit(); observer.disconnect(); }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 30000);
  }
  window.addEventListener('cortex:analysis-ready', e => renderScenarioReport(e.detail));
  window.addEventListener('cortex:analysis-error', e => {
    if (window.CortexAnalysis?.snapshot?.().request?.scenario) {
      renderWaiting(`Scenario analysis failed: ${e.detail?.error || 'backend unavailable'}. Check the model backend is running, then try again.`);
    }
  });
}());
