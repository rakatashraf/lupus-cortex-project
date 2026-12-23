// ===== URBAN HEALTH DASHBOARD =====

const urbanIndices = [
  {
    key: 'AQHI',
    name: 'Air Quality Health Index',
    category: 'Atmospheric Exposure',
    description: 'Tracks particulate, gaseous, and aerosol exposure affecting population health.',
    target: 78
  },
  {
    key: 'UHVI',
    name: 'Urban Heat Vulnerability Index',
    category: 'Heat & Climate',
    description: 'Combines thermal exposure, urban form, greenery, and population vulnerability.',
    target: 76
  },
  {
    key: 'GEAI',
    name: 'Green Environment Accessibility Index',
    category: 'Ecological Condition',
    description: 'Measures vegetation condition, green-space coverage, and green-space access.',
    target: 78
  },
  {
    key: 'WSII',
    name: 'Water Security & Infrastructure Index',
    category: 'Water & Infrastructure',
    description: 'Assesses water availability, hydrological extremes, flood and drought exposure, and terrain.',
    target: 75
  },
  {
    key: 'TAI',
    name: 'Transport Accessibility Index',
    category: 'Access Systems',
    description: 'Measures road-network availability and public-transport access.',
    target: 78
  },
  {
    key: 'HAI',
    name: 'Healthcare Accessibility Index',
    category: 'Access Systems',
    description: 'Measures access to hospitals, critical infrastructure, and the population served.',
    target: 78
  },
  {
    key: 'CRI',
    name: 'Climate Resilience Index',
    category: 'Climate Resilience',
    description: 'Combines hydrological hazards, terrain, soil moisture, and disaster readiness.',
    target: 76
  },
  {
    key: 'SCI',
    name: 'Social / Urban Vulnerability Index',
    category: 'Social Vulnerability',
    description: 'Measures social exposure through population, urban form, access, services, and activity.',
    target: 74
  },
  {
    key: 'DRI',
    name: 'Disaster Readiness Index',
    category: 'Disaster Readiness',
    description: 'Measures preparedness alongside flood, heat, terrain, infrastructure, and population exposure.',
    target: 76
  }
];

let dashboardCharts = {
  radar: null,
  line: null
};

function clampScore(value, min = 0, max = 100) {
  return Math.max(min, Math.min(max, value));
}

function hwiLabelFromScore(score) {
  if (score >= 81) return 'Perfect';
  if (score >= 61) return 'Well managed';
  if (score >= 41) return 'Needs improvement';
  if (score >= 21) return 'Poor';
  return 'Harmful';
}

function initDashboard() {
  console.log('📊 Initializing dashboard...');
  requestDeviceLocation();
  window.LupusExtractor?.init?.();
  fetchUrbanHealthData();
}

async function fetchUrbanHealthData() {
  const { lat, lng } = appState.currentLocation;
  
  try {
    appState.isLoading = true;
    updateLoadingState(true);
    
    const analysisState = window.CortexAnalysis?.snapshot?.();
    const snapLoc = analysisState?.analysis?.location;
    const snapMatches = snapLoc && Math.abs(Number(snapLoc.lat) - lat) < 0.01 && Math.abs(Number(snapLoc.lon ?? snapLoc.lng) - lng) < 0.01;
    if (analysisState?.status === 'ready' && analysisState.analysis && snapMatches) {
      renderDashboardFromAnalysis(analysisState.analysis);
    } else {
      renderDashboardUnavailable(analysisState?.status === 'awaiting_model');
      window.CortexAnalysis?.request?.(appState.currentLocation);
    }
    appState.isLoading = false;
    updateLoadingState(false);
    
  } catch (error) {
    console.error('❌ Error fetching health data:', error);
    appState.isLoading = false;
    updateLoadingState(false);
  }
}

function renderDashboard(data) {
  // Update overall score
  const scoreEl = document.getElementById('overallScore');
  const statusEl = document.getElementById('scoreStatus');
  
  // Scoring v2.1: Overall (all 9 indices) is a different aggregate from
  // HWI (6 wellbeing indices) — never display one as the other.
  const overall = data.overall && Number.isFinite(Number(data.overall.score)) ? data.overall
    : (data.overall_score != null && Number.isFinite(Number(data.overall_score)) ? { score: Number(data.overall_score) } : null);
  if (scoreEl) scoreEl.textContent = overall ? overall.score : '—';
  const coverage = Number(data.data_quality?.coverage_pct ?? data.data_quality?.coverage);
  if (statusEl) statusEl.textContent = overall
    ? ((overall.label || overall.status || statusFromScore(Number(overall.score)))
      + (overall.is_partial ? ` — Partial, missing ${(overall.missing_indices || []).join(', ') || 'some indices'} (${overall.weight_coverage_pct ?? '—'}% weight)` : '')
      + ` · all 9 indices${Number.isFinite(coverage) ? ` · Data coverage: ${coverage}%` : ''}`)
    : (Number.isFinite(coverage) ? `Data coverage: ${coverage}%` : 'Data coverage unavailable');

  const hwi = data.hwi && Number.isFinite(Number(data.hwi.score)) ? data.hwi : null;
  const hwiScoreEl = document.getElementById('hwiScore');
  const hwiStatusEl = document.getElementById('hwiStatus');
  const hwiCard = document.getElementById('hwiScoreCard');
  if (hwiScoreEl) hwiScoreEl.textContent = hwi ? hwi.score : '—';
  if (hwiStatusEl) hwiStatusEl.textContent = hwi ? ((hwi.label || hwi.status || statusFromScore(Number(hwi.score))) + (hwi.is_partial ? ` — Partial, missing ${(hwi.missing_indices || []).join(', ') || 'some indices'} (${hwi.weight_coverage_pct ?? '—'}% weight)` : '') + (hwi.version ? ` · scoring v${hwi.version}` : '')) : 'Data unavailable';
  if (hwiCard) hwiCard.onclick = () => openIndexDetail('HWI', hwi);
  const overallCard = document.getElementById('overallScore')?.closest('.overall-score-card');
  if (overallCard) {
    overallCard.setAttribute('role', 'button');
    overallCard.setAttribute('tabindex', '0');
    overallCard.setAttribute('aria-label', 'Open Overall Score details (all 9 indices)');
    overallCard.onclick = () => openIndexDetail('OVERALL', overall);
    overallCard.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openIndexDetail('OVERALL', overall); } };
  }
  
  // Render indices
  renderIndicesGrid(data.indices);
  
  // Render charts
  renderCharts(data.indices);
}

function renderIndicesGrid(indices) {
  const grid = document.getElementById('indicesGrid');
  if (!grid) return;
  
  grid.innerHTML = '';
  
  Object.values(indices).forEach(index => {
    const card = document.createElement('div');
    const scoreClass = statusToClass(index.status || statusFromScore(index.score));
    const gap = index.score - index.target;
    const progress = Math.min(100, Math.round((index.score / index.target) * 100));
    card.className = `index-card index-card--${scoreClass}`;
    
    card.innerHTML = `
      <div class="index-card-topline">
        <span class="index-status-badge ${scoreClass}">${statusIcon(index.score)} ${index.status}</span>
        <span class="index-key">${index.key}</span>
      </div>
      <h3>${index.name}</h3>
      <div class="index-score-row">
        <div class="index-score ${scoreClass}">${index.score}</div>
        <span class="index-score-denominator">/100</span>
      </div>
      <div class="index-category">${index.category}</div>
      <div class="index-progress-track ${scoreClass}" aria-label="${progress}% of target"><span style="width:${progress}%"></span></div>
      <div class="index-metrics">
        <span>Target <strong>${index.target}</strong></span>
        <span class="${gap >= 0 ? 'is-ahead' : 'is-behind'}">${gap >= 0 ? '+' : ''}${gap} vs target</span>
      </div>
      <div class="index-card-cta">View details →</div>
    `;
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.setAttribute('aria-label', `Open details for ${index.name}`);
    const open = () => openIndexDetail(index.key, index);
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });

    grid.appendChild(card);
  });
}

// ============================================================
// INDEX DETAIL MODAL
// ============================================================
let currentIndexDetail = null;

function openIndexDetail(key, liveIndex) {
  const detail = (window.INDEX_DETAILS || {})[key];
  if (!detail) {
    console.warn('No detail entry for index', key);
    return;
  }
  const hasLive = liveIndex && Number.isFinite(Number(liveIndex.score));
  const score  = hasLive ? liveIndex.score : null;
  const target = detail.target ?? liveIndex?.target ?? 75;
  const status = hasLive ? (liveIndex.status ?? statusFromScore(score)) : 'Awaiting model';
  const progress = hasLive ? Math.min(100, Math.round((score / target) * 100)) : 0;

  currentIndexDetail = { key, detail, score, target, status, progress, liveIndex };

  document.getElementById('indexModalTitle').textContent = detail.name;
  document.getElementById('indexModalCategory').textContent = liveIndex?.category || detail.category || 'Composite Index';

  document.getElementById('indexSummaryRow').innerHTML = renderSummaryRow(score, target, progress, status);

  ensureIndexReportTabs();
  // Default tab
  switchIndexTab('components');

  const modal = document.getElementById('indexDetailModal');
  const panel = modal.querySelector('.index-modal-panel');
  panel.classList.remove('glass-normal', 'glass-advisory', 'glass-warning', 'glass-high-alert', 'glass-critical-alert');
  panel.classList.add(`glass-${statusToClass(status)}`);
  modal.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeIndexDetail() {
  const modal = document.getElementById('indexDetailModal');
  modal.classList.add('hidden');
  document.body.style.overflow = '';
  currentIndexDetail = null;
}

function statusFromScore(s) {
  if (!Number.isFinite(Number(s))) return 'Data unavailable';
  if (s >= 81) return 'Perfect';
  if (s >= 61) return 'Well managed';
  if (s >= 41) return 'Needs improvement';
  if (s >= 21) return 'Poor';
  return 'Harmful';
}

function renderDashboardUnavailable(requested) {
  const grid = document.getElementById('indicesGrid');
  if (grid) grid.innerHTML = urbanIndices.map(index => {
    const detail = (window.INDEX_DETAILS || {})[index.key];
    const components = detail?.components?.map(component => component.name).join(', ') || 'Component definitions pending';
    return `<article class="index-card index-card--framework" data-index-key="${index.key}" tabindex="0" role="button" aria-label="${index.name} framework — open details">
      <div class="index-card-topline"><span class="index-status-badge advisory">Framework</span><span class="index-key">${index.key}</span></div>
      <h3>${index.name}</h3><p class="index-framework-description">${index.description}</p>
      <div class="index-framework-meta"><span>Components</span><p>${components}</p></div>
      <div class="index-card-cta">View framework details →</div>
    </article>`;
  }).join('');
  if (grid) grid.querySelectorAll('.index-card[data-index-key]').forEach(card => {
    const open = () => openIndexDetail(card.dataset.indexKey, null);
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
  ['overallScore', 'hwiScore'].forEach(id => { const element = document.getElementById(id); if (element) element.textContent = '—'; });
  ['scoreStatus', 'hwiStatus'].forEach(id => { const element = document.getElementById(id); if (element) element.textContent = requested ? 'Awaiting model report' : 'Data unavailable'; });
  renderTrendsSection(null);
}

function renderDashboardFromAnalysis(report) {
  const indices = Object.entries(report.indices || {}).reduce((result, [key, value]) => {
    const definition = urbanIndices.find(index => index.key === key) || {};
    if (!Number.isFinite(Number(value?.score))) return result;
    result[key] = { ...definition, ...value, key, score: Number(value.score), status: value.status || statusFromScore(Number(value.score)) };
    return result;
  }, {});
  if (!Object.keys(indices).length) return renderDashboardUnavailable(false);
  const hwiScore = Number(report.hwi?.score);
  const overallScore = Number(report.overall?.score ?? report.overall_score);
  appState.healthData = { indices, overall_score: Number.isFinite(overallScore) ? overallScore : null, overall: Number.isFinite(overallScore) ? report.overall : null, location: report.location, timestamp: report.time?.analyzed_at, data_quality: report.data_quality, hwi: Number.isFinite(hwiScore) ? report.hwi : null };
  setBackendHistory(report.history);
  selectedTrendKeys = null;
  renderDashboard(appState.healthData);
  currentReport = report;
  renderTrendsSection(report);
  resetLiveReportForAnalysis(report); // no upfront search: per-index, on tab open
}

function statusIcon(s) {
  if (s >= 81) return '🟢';
  if (s >= 61) return '🟡';
  if (s >= 41) return '🟠';
  if (s >= 21) return '🔴';
  return '🛑';
}

function statusToClass(s) {
  return ({
    'Normal':         'normal',
    'Advisory':       'advisory',
    'Warning':        'warning',
    'High alert':     'high-alert',
    'Critical alert': 'critical-alert',
    'Perfect':        'normal',
    'Well managed':   'advisory',
    'Needs improvement': 'warning',
    'Poor':           'high-alert',
    'Harmful':        'critical-alert',
  })[s] || 'warning';
}

function renderSummaryRow(score, target, progress, status) {
  const sClass = statusToClass(status);
  const scoreText = Number.isFinite(Number(score)) ? score : '—';
  const scoreFoot = Number.isFinite(Number(score)) ? (score >= target ? 'On / above target' : 'Below target') : 'Awaiting model report';
  return `
    <div class="summary-tile">
      <div class="summary-label">Current Score</div>
      <div class="summary-value ${sClass}">${scoreText}</div>
      <div class="summary-foot">out of 100</div>
    </div>
    <div class="summary-tile">
      <div class="summary-label">Target Score</div>
      <div class="summary-value">${target}</div>
      <div class="summary-foot">benchmark</div>
    </div>
    <div class="summary-tile">
      <div class="summary-label">Progress</div>
      <div class="summary-value">${progress}%</div>
      <div class="progress-bar"><span style="width:${Math.min(100, progress)}%"></span></div>
    </div>
    <div class="summary-tile">
      <div class="summary-label">Status</div>
      <div class="summary-pill ${sClass}">${status}</div>
      <div class="summary-foot">${scoreFoot}</div>
    </div>
  `;
}

function switchIndexTab(tabId) {
  document.querySelectorAll('.index-tab').forEach(btn => {
    const active = btn.dataset.tab === tabId;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  const container = document.getElementById('indexTabContent');
  if (!currentIndexDetail) return;
  const d = currentIndexDetail.detail;

  if (tabId === 'components')      container.innerHTML = renderComponentsTab(d);
  else if (tabId === 'dataSources') container.innerHTML = renderDataSourcesTab(d);
  else if (tabId === 'technology')  container.innerHTML = renderTechnologyTab(d);
  else if (tabId === 'formula')     container.innerHTML = renderFormulaTab(d);
  else if (tabId === 'outlook')     container.innerHTML = renderBackendOutlook();
  else if (tabId === 'suggestions') container.innerHTML = renderSuggestionsTab();
  else if (tabId === 'warnings')    container.innerHTML = renderWarningsTab();
  else if (tabId === 'predictions') container.innerHTML = renderPredictionsTab();
  else if (tabId === 'performance') container.innerHTML = renderPerformanceTab();
  else if (tabId === 'analysis')    container.innerHTML = renderIndexAnalysisTab();
  else if (tabId === 'planning')    container.innerHTML = renderIndexPlanningTab();
  else if (tabId === 'caseStudy')   container.innerHTML = renderIndexCaseStudyTab();
  // Live tabs search on demand, only for the index being viewed. The
  // score-only skeleton renders first (above); sources fill in on return.
  if (['analysis', 'planning', 'caseStudy', 'suggestions', 'warnings'].includes(tabId))
    ensureLiveIndex(currentIndexDetail.key);
}

function componentCondition(score) {
  if (score == null || score === '' || !Number.isFinite(Number(score))) return 'Data unavailable';
  if (score >= 81) return 'Perfect and standard for livelihood and biodiversity';
  if (score >= 61) return 'Good for daily life but can be better';
  if (score >= 41) return 'Needs improvement as soon as possible';
  if (score >= 21) return 'Very poor for human wellbeing';
  return 'Extremely hazardous and can cause loss for biodiversity';
}

function directionAwareComponentScore(component) {
  // Scores are model-owned; frontend only formats an already validated result.
  return (component.score != null && component.score !== '' && Number.isFinite(Number(component.score))) ? Number(component.score) : null;
}

function renderComponentsTab(d) {
  // Backend indices[key].components is a list of canonical id strings; the
  // scored component objects live in indices[key].detail.components (and in
  // the report-level components map). Reading the id strings dropped every
  // live row and fell back to the defined "awaiting model" table even when
  // the index score and analysis values were present. Collect scored
  // objects from every live source, keyed by canonical id.
  const key = currentIndexDetail?.key;
  const report = latestAnalysisReport();
  if (key === 'HWI' || key === 'OVERALL') {
    // Aggregate "components" are domain indices (HWI: the 6 wellbeing
    // indices; Overall: all 9), not C01..C30 registry components. Scores
    // live in report.indices[code].score / aggregate contributions.
    const agg = key === 'HWI' ? report?.hwi : report?.overall;
    const contributions = new Map(
      [...(agg?.contributions || []), ...(currentIndexDetail?.liveIndex?.contributions || [])]
        .filter(c => c && c.index).map(c => [c.index, c]));
    const rows = (d.components || []).map(def => {
      const code = def.name;
      const live = report?.indices?.[code] || {};
      const contrib = contributions.get(code) || {};
      const rawScore = live.score ?? contrib.score;
      const score = (rawScore != null && rawScore !== '' && Number.isFinite(Number(rawScore))) ? Number(rawScore) : null;
      return { ...def, canonicalId: code,
        name: live.name || contrib.index_name || code, score,
        calculation: contrib.weighted_contribution != null
          ? `${def.calculation}; weighted contribution ${contrib.weighted_contribution}`
          : def.calculation };
    });
    if (rows.some(r => r.score != null)) return renderComponentsTable(rows, true);
    return renderComponentsTable(d.components || [], false);
  }
  const definedIds = new Set((d.components || []).map(c => c.canonicalId || c.id).filter(Boolean));
  const liveById = new Map();
  const addLive = (rows) => {
    const list = Array.isArray(rows) ? rows : (rows && typeof rows === 'object' ? Object.values(rows) : []);
    list.forEach(c => {
      if (!c || typeof c !== 'object') return;
      const id = c.canonicalId || c.id;
      if (!id || (definedIds.size && !definedIds.has(id))) return;
      const prev = liveById.get(id) || {};
      liveById.set(id, { ...prev, ...c,
        score: (c.score != null && Number.isFinite(Number(c.score))) ? c.score : prev.score,
        value: c.value ?? prev.value, unit: c.unit || prev.unit,
        name: c.name || prev.name });
    });
  };
  addLive(report?.components);
  addLive(report?.indices?.[key]?.detail?.components);
  addLive(currentIndexDetail?.liveIndex?.detail?.components);
  addLive(currentIndexDetail?.liveIndex?.components);
  const liveRaw = [...liveById.values()];
  if (liveRaw.length) {
    // Live rows carry id/name/value/unit/score only; merge defined metadata
    // (weight/direction/unit/calculation) by canonical id so no cell renders
    // "undefined". Rows with neither id nor name are dropped.
    const definedById = new Map((d.components || []).map(c => [c.canonicalId || c.id || c.name, c]));
    const merged = liveRaw
      .filter(c => c && (c.id || c.canonicalId || c.name))
      .map(c => ({ ...(definedById.get(c.id || c.canonicalId) || {}), ...c,
        canonicalId: c.canonicalId || c.id,
        name: c.name || definedById.get(c.id)?.name || c.id,
        weight: c.weight ?? definedById.get(c.id)?.weight,
        direction: c.direction || definedById.get(c.id)?.direction,
        unit: c.unit || definedById.get(c.id)?.unit,
        calculation: c.calculation || definedById.get(c.id)?.calculation }));
    // Keep every defined component visible; ones without a live score show
    // "Data unavailable" instead of disappearing or "awaiting model".
    const mergedIds = new Set(merged.map(c => c.canonicalId));
    const definedCounts = {};
    (d.components || []).forEach(def => { const id = def.canonicalId || def.id; if (id) definedCounts[id] = (definedCounts[id] || 0) + 1; });
    const liveComponents = [
      ...(d.components || []).map(def => {
        const found = merged.find(c => c.canonicalId === (def.canonicalId || def.id));
        if (!found) return { ...def, canonicalId: def.canonicalId || def.id, score: null };
        return definedCounts[def.canonicalId || def.id] > 1
          ? { ...found, name: def.name, unit: def.unit || found.unit, calculation: def.calculation || found.calculation }
          : found;
      }),
      ...merged.filter(c => !mergedIds.has(c.canonicalId) || !(d.components || []).some(def => (def.canonicalId || def.id) === c.canonicalId)),
    ];
    if (liveComponents.length) return renderComponentsTable(liveComponents, true);
  }
  const defined = d.components || [];
  if (!defined.length) return '<h3 class="tab-heading">Component Breakdown</h3><p class="tab-sub">Component data unavailable. Scores and values are shown only when returned by the model.</p>';
  return renderComponentsTable(defined, false);
}

function renderComponentsTable(components, isLive) {
  const rows = components.map(c => {
    const score = isLive ? directionAwareComponentScore(c) : null;
    const condition = isLive ? componentCondition(score) : 'Awaiting model report';
    const rowClass = isLive ? statusToClass(statusFromScore(score)) : 'warning';
    const scoreCell = isLive
      ? `<strong class="${statusToClass(statusFromScore(score))}">${score ?? 'Data unavailable'}</strong>`
      : '<strong>awaiting model</strong>';
    return `
    <tr>
      <td class="col-name">${c.canonicalId ? c.canonicalId + ' · ' : ''}${c.name || c.canonicalId || 'Component'}</td>
      <td>${Number.isFinite(Number(c.weight)) ? Number(c.weight).toFixed(1) + '%' : 'Equal share'}</td>
      <td>${c.direction || 'Mixed'}</td>
      <td>${scoreCell}</td>
      <td><span class="component-condition ${rowClass}">${condition}</span></td>
      <td>${c.unit || '—'}</td>
      <td>${c.calculation || 'Source-specific normalization'}</td>
      <td>
        <div class="mini-bar ${rowClass}"><span style="width:${Number.isFinite(score) ? score : 0}%"></span></div>
      </td>
    </tr>`;
  }).join('');
  return `
    <h3 class="tab-heading">Component Breakdown</h3>
    <p class="tab-sub">${isLive ? 'Model-returned component scores use source-specific methodology. The frontend does not normalize environmental observations.' : 'Components defined for this index. Scores and values appear here after the model returns them.'}</p>
    <div class="component-legend"><span class="normal">Perfect: 81-100</span><span class="advisory">Good for daily life but can be better: 61-80</span><span class="warning">Needs improvement as soon as possible: 41-60</span><span class="high-alert">Very poor for human wellbeing: 21-40</span><span class="critical-alert">Extremely hazardous and can cause loss for biodiversity: 0-20</span></div>
    <div class="detail-table-wrap">
      <table class="detail-table">
        <thead>
          <tr><th>Component</th><th>Weight</th><th>Direction</th><th>Score</th><th>Condition</th><th>Unit</th><th>Calculation</th><th>Contribution</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

// ---- Model-report tabs: suggestions / warnings / predictions / performance ----
// Every value below comes only from the validated model report. When the
// model has not returned a section, the tab says so — nothing is invented.
function latestAnalysisReport() {
  return window.CortexAnalysis?.snapshot?.().analysis || null;
}

function normalizeReportList(value) {
  if (!value) return [];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) {
    return value.map(item => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') return item.text || item.message || item.title || item.recommendation || Object.values(item).filter(v => typeof v === 'string').join(' — ');
      return String(item);
    }).filter(Boolean);
  }
  if (typeof value === 'object') return Object.entries(value).map(([k, v]) => `${k}: ${typeof v === 'object' ? Object.values(v).filter(x => typeof x === 'string').join(' — ') : v}`);
  return [String(value)];
}

function renderSuggestionsTab() {
  const sec = liveSectionForCurrentIndex();
  if (!sec && liveStateForCurrentIndex() === 'loading') return liveReportLoadingHtml('Suggestions');
  if (sec?.suggestions?.length) return `<h3 class="tab-heading">Suggestions — ${escapeDashboardText(sec.index)}</h3>
    <p class="tab-sub">What to do about ${escapeDashboardText(sec.name || sec.index)} at this place, from this run's analysis and live-searched evidence.</p>
    <ul class="insight-list">${sec.suggestions.map(x => `<li>${escapeDashboardText(x)}</li>`).join('')}</ul>${liveSourcesHtml(sec)}`;
  if (['HWI','OVERALL'].includes(currentIndexDetail?.key) && liveReportData?.master_plan?.stakeholders?.length)
    return renderIndexPlanningTab();
  const items = normalizeReportList(latestAnalysisReport()?.recommendations);
  if (!items.length) return '<h3 class="tab-heading">Suggestions</h3><p class="tab-sub">Suggestions appear here after an analysis — open this tab again once the live search finishes.</p>';
  return '<h3 class="tab-heading">Suggestions</h3><ul class="insight-list">' + items.map(i => `<li>${escapeDashboardText(i)}</li>`).join('') + '</ul>';
}

function renderWarningsTab() {
  const sec = liveSectionForCurrentIndex();
  if (!sec && liveStateForCurrentIndex() === 'loading') return liveReportLoadingHtml('Warnings');
  if (sec) {
    const items = sec.warnings?.length ? sec.warnings
      : [`No specific warning was returned for ${sec.index} in this run. Its score is ${sec.score ?? '—'}/100 (${sec.label || ''}); keep watching the bottleneck${sec.worst ? ' — ' + sec.worst.name + ' at ' + sec.worst.score + '/100' : ''}.`];
    return `<h3 class="tab-heading">Warnings — ${escapeDashboardText(sec.index)}</h3>
      <p class="tab-sub">Risks and watch-outs for ${escapeDashboardText(sec.name || sec.index)} at this place.</p>
      <ul class="insight-list">${items.map(x => `<li>${escapeDashboardText(x)}</li>`).join('')}</ul>${liveSourcesHtml(sec)}`;
  }
  const items = normalizeReportList(latestAnalysisReport()?.warnings);
  if (!items.length) return '<h3 class="tab-heading">Warnings</h3><p class="tab-sub">Warnings appear here after an analysis.</p>';
  return '<h3 class="tab-heading">Warnings</h3><ul class="insight-list">' + items.map(i => `<li>${escapeDashboardText(i)}</li>`).join('') + '</ul>';
}

function renderPredictionsTab() {
  const forecasts = latestAnalysisReport()?.forecasts;
  if (!forecasts || !Object.keys(forecasts).length) return '<h3 class="tab-heading">Predictions</h3><p class="tab-sub">No predictions have been returned by the model yet. Predictions appear here after an analysis.</p>';
  const rows = Object.entries(forecasts).map(([key, value]) => {
    if (Array.isArray(value)) {
      const last = value.length ? value[value.length - 1] : null;
      return `<tr><td><strong>${escapeDashboardText(key)}</strong></td><td>${escapeDashboardText(last ?? '—')}</td><td>${value.length} horizon step(s)</td></tr>`;
    }
    if (value && typeof value === 'object') { const last = value.value ?? value.score ?? value.latest ?? '—'; return `<tr><td><strong>${escapeDashboardText(key)}</strong></td><td>${escapeDashboardText(last)}</td><td>Model horizon forecast</td></tr>`; }
    return `<tr><td><strong>${escapeDashboardText(key)}</strong></td><td>${escapeDashboardText(value ?? '—')}</td><td>—</td></tr>`;
  }).join('');
  return `<h3 class="tab-heading">Predictions</h3>
    <p class="tab-sub">Model forecasts exactly as returned by the model. The frontend does not extrapolate environmental trends.</p>
    <div class="detail-table-wrap">
      <table class="detail-table">
        <thead><tr><th>Index / Component</th><th>Latest predicted value</th><th>Detail</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function componentPerformance(c) {
  // Backend shape (model_api_v4._component_result): per-component validation
  // is NESTED — c.validation (RF) and c.lstm_validation, each
  // {val_r2, val_mae, val_rmse, val_n, persistence_r2, below_persistence} —
  // and the served model is c.model_used. There are no flat
  // c.val_r2 / c.persistence_r2 / c.model fields; reading those rendered
  // every row "Not returned" even though the model had returned the data.
  // Flat names are kept only as a fallback for older reports.
  const rf = (c && typeof c.validation === 'object' && c.validation) || null;
  const lstm = (c && typeof c.lstm_validation === 'object' && c.lstm_validation) || null;
  const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
  return {
    rf, lstm,
    rfR2: num(rf?.val_r2 ?? c?.val_r2 ?? c?.validation_r2 ?? c?.r2_val ?? c?.r2),
    lstmR2: num(lstm?.val_r2),
    persistenceR2: num(rf?.persistence_r2 ?? lstm?.persistence_r2 ?? c?.persistence_r2 ?? c?.baseline_r2 ?? c?.persistence),
    model: c?.model_used || c?.model || c?.algorithm || null,
  };
}

function performanceAssessment(c, perf) {
  const { rf, lstm, rfR2, lstmR2, persistenceR2 } = perf;
  if (!rf && !lstm) {
    // Static / extracted / derived components have no trained model, so
    // there is no validation R² to return — say that, not "Not returned".
    if (c?.availability === 'measured') return 'Measured value \u2014 no trained model';
    if (c?.availability === 'derived' || c?.availability === 'proxy') return 'Derived/extracted value \u2014 no trained model';
    if (c?.availability === 'unavailable') return 'Unavailable in this run';
    return 'No trained model for this component';
  }
  if (rfR2 == null && lstmR2 == null) return 'No validation window \u2014 train-split fit only';
  if (persistenceR2 == null) return 'Validation R\u00b2 returned; no persistence baseline';
  const parts = [];
  if (rfR2 != null) parts.push('RF ' + (rfR2 >= persistenceR2 ? 'above' : 'below') + ' persistence');
  if (lstmR2 != null) parts.push('LSTM ' + (lstmR2 >= persistenceR2 ? 'above' : 'below') + ' persistence');
  return parts.join(' \u00b7 ');
}

function renderPerformanceTab() {
  const report = latestAnalysisReport();
  const components = report?.components;
  const entries = components && typeof components === 'object' && !Array.isArray(components)
    ? Object.entries(components)
    : (Array.isArray(components) ? components.map(c => [c?.id || c?.name || 'Component', c]) : []);
  if (!entries.length) return '<h3 class="tab-heading">Component Performance</h3><p class="tab-sub">Component performance has not been returned by the model yet. Per-component results appear here after an analysis.</p>';
  const fmt = (v) => v == null ? '\u2014' : v.toFixed(3);
  const rows = entries.map(([key, c]) => {
    const perf = componentPerformance(c);
    const name = (c?.id ? c.id + ' \u00b7 ' : '') + (c?.name || key);
    const modelLabel = { ensemble: 'Ensemble (RF + LSTM)', rf: 'RF', lstm: 'LSTM', 'extracted-value': 'Extracted value' }[perf.model] || perf.model || '\u2014';
    return `<tr><td><strong>${escapeDashboardText(name)}</strong></td><td>${escapeDashboardText(modelLabel)}</td><td>${fmt(perf.rfR2)}</td><td>${fmt(perf.lstmR2)}</td><td>${fmt(perf.persistenceR2)}</td><td>${escapeDashboardText(performanceAssessment(c, perf))}</td></tr>`;
  }).join('');
  // Aggregate test evidence, structured in report.model_performance by the
  // backend (older backends only carry it inside data-quality note text, so
  // the line is simply omitted then — never hard-coded here).
  const agg = report?.model_performance;
  const aggLine = (agg && Number.isFinite(Number(agg.ensemble_r2)))
    ? `<p class="tab-sub">Aggregate test evidence (${escapeDashboardText(agg.n_validation_components ?? '')} components with validation data, common ${Number(agg.test_rows).toLocaleString('en-US')}-row chronological test set): ensemble R\u00b2 ${fmt(Number(agg.ensemble_r2))} \u00b7 RF ${fmt(Number(agg.rf_r2))} \u00b7 LSTM ${fmt(Number(agg.lstm_r2))} \u00b7 persistence ${fmt(Number(agg.persistence_r2))}. ${escapeDashboardText(agg.framing || '')}</p>`
    : '';
  return `<h3 class="tab-heading">Component Performance</h3>
    <p class="tab-sub">Per-component validation exactly as returned by the model (RF and LSTM branches, each against the persistence baseline \u2014 carrying the last observed value forward). Components with no validation window or no trained model say so; no value is estimated here. RF/ensemble R\u00b2 measures same-day reconstruction of the observed value, not one-day-ahead forecasting skill.</p>
    ${aggLine}
    <div class="detail-table-wrap">
      <table class="detail-table">
        <thead><tr><th>Component</th><th>Served model</th><th>RF validation R\u00b2</th><th>LSTM validation R\u00b2</th><th>Persistence R\u00b2</th><th>Assessment</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function renderBackendOutlook() {
  const report = window.CortexAnalysis?.snapshot?.().analysis;
  const forecasts = report?.forecasts;
  if (!forecasts || !Object.keys(forecasts).length) return '<h3 class="tab-heading">Forecast</h3><p class="tab-sub">Forecast unavailable. This frontend does not extrapolate environmental trends.</p>';
  const lines = Object.entries(forecasts).map(([k, v]) => {
    const last = Array.isArray(v) ? v[v.length - 1] : (v && typeof v === 'object' ? (v.value ?? v.score ?? v.latest) : v);
    return `<li><strong>${escapeDashboardText(k)}</strong> is forecast to reach ${escapeDashboardText(last ?? '—')} over the model horizon.</li>`;
  }).join('');
  return `<h3 class="tab-heading">Model Forecast</h3><p class="tab-sub">Where each index is heading, in plain language.</p><ul class="insight-list">${lines}</ul>`;
}

function escapeDashboardText(value) {
  return String(value || '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);
}

function outlookLocation() {
  const location = appState?.currentLocation || {};
  const name = location.name || 'the selected area';
  const lat = Number(location.lat), lng = Number(location.lng);
  const coordinates = Number.isFinite(lat) && Number.isFinite(lng) ? `${lat.toFixed(4)}, ${lng.toFixed(4)}` : 'selected coordinate';
  return { name, coordinates, lat };
}

function localTreeGuidance(lat) {
  if (Math.abs(lat) < 24) return 'a locally native shade tree such as Ficus racemosa, where it is approved by the local urban-forest authority';
  if (Math.abs(lat) < 38) return 'a locally native drought-tolerant canopy tree such as Azadirachta indica, where it is native and approved';
  return 'a locally native canopy tree from the municipality\'s approved planting list, such as Acer campestre in suitable temperate settings';
}

function componentImpact(component) {
  const name = component.name;
  if (/PM|NO2|O3|SO2|^CO$|AEROSOL/.test(name)) return { environment: 'air quality and urban vegetation', people: 'respiratory and cardiovascular health, especially for children, older people and outdoor workers', biodiversity: 'pollinator activity and plant growth near roads and emission sources', driver: 'traffic, generators, open burning and other combustion sources' };
  if (/LST|AIR_TEMP|REL_HUMIDITY|BUILTUP|IMPERVIOUS/.test(name)) return { environment: 'urban heat and surface-water balance', people: 'heat stress, dehydration and pressure on health services', biodiversity: 'tree health, urban habitat quality and water availability', driver: 'unshaded hard surfaces, limited cooling and heat exposure' };
  if (/NDVI|GREEN_SPACE|GREEN_ACCESS/.test(name)) return { environment: 'canopy cover, habitat connection and local cooling', people: 'access to shade, recreation and mental restoration', biodiversity: 'native plants, birds and pollinators', driver: 'fragmented green space and limited everyday access to nature' };
  if (/RAIN|FLOOD|DROUGHT|SOIL|WATER|PRECIPITATION/.test(name)) return { environment: 'water security and catchment health', people: 'safe water access, flooding and service disruption', biodiversity: 'wetland function, soil organisms and freshwater habitat', driver: 'runoff, extremes and weak water retention' };
  if (/TRANSPORT|ROAD/.test(name)) return { environment: 'transport emissions and land take', people: 'safe access to jobs, care and daily services', biodiversity: 'roadside habitat fragmentation and noise exposure', driver: 'gaps in safe, low-emission travel options' };
  if (/HOSPITAL|CRIT_INFRA|DISASTER/.test(name)) return { environment: 'service resilience during environmental stress', people: 'timely care and emergency protection', biodiversity: 'the ability to protect sensitive ecosystems during disruption', driver: 'coverage gaps and uneven preparedness' };
  return { environment: 'local environmental performance', people: 'daily wellbeing and access to essential services', biodiversity: 'the quality and resilience of local habitat', driver: 'uneven spatial conditions and service access' };
}

function componentSuggestion(component, location) {
  const impact = componentImpact(component);
  const tree = localTreeGuidance(location.lat || 0);
  const name = component.name;
  if (/PM|NO2|O3|SO2|^CO$|AEROSOL/.test(name)) return `At ${location.name} (${location.coordinates}), reduce ${impact.driver} first: enforce no-idling around schools and clinics, improve cleaner travel and stop open burning. Add a shaded buffer of ${tree} along suitable streets only after confirming utilities and local species suitability. Source control delivers the largest health gain; trees add lower-cost cooling, habitat and exposure-reduction co-benefits but do not replace emission controls.`;
  if (/LST|AIR_TEMP|REL_HUMIDITY|BUILTUP|IMPERVIOUS/.test(name)) return `At ${location.name} (${location.coordinates}), target the hottest paved routes with shade, permeable surfaces and ${tree}. Begin with public facilities, walking routes and areas used by heat-sensitive residents. Combining tree establishment with planned road or drainage maintenance reduces capital cost, while cooling people, supporting habitat and lowering heat-related service demand.`;
  if (/NDVI|GREEN_SPACE|GREEN_ACCESS/.test(name)) return `At ${location.name} (${location.coordinates}), protect existing canopy first, then connect small parks, school grounds and street verges with ${tree}. Prioritise native species and continuous habitat rather than isolated ornamental planting. Reusing public land and linking works to scheduled maintenance can reduce cost while improving shade, wellbeing, pollinator habitat and stormwater retention.`;
  if (/RAIN|FLOOD|DROUGHT|SOIL|WATER|PRECIPITATION/.test(name)) return `At ${location.name} (${location.coordinates}), inspect the local drainage and water path before building new assets. Use rain gardens, planted swales and maintained drainage at the highest-risk points, with native wetland planting where appropriate. These measures can defer expensive pipe expansion, reduce flood disruption for residents and create habitat while improving water retention.`;
  if (/TRANSPORT|ROAD/.test(name)) return `At ${location.name} (${location.coordinates}), audit the most-used walking and transit routes with residents, then fix crossings, shade and last-mile access before major road expansion. Pairing safer walking, cycling and public transport with roadside native planting reduces crash, health and fuel costs while limiting emissions and habitat fragmentation.`;
  return `At ${location.name} (${location.coordinates}), verify the weakest service gap with residents and providers, then target the existing asset that can close it fastest. Coordinating upgrades with routine maintenance reduces cost, protects human wellbeing during environmental stress and avoids avoidable pressure on nearby habitat.`;
}

function renderDataSourcesTab(d) {
  const cards = d.dataSources.map(s => `
    <article class="source-card">
      <header>
        <h4>Satellite / Dataset: ${s.satellite}</h4>
        <span class="source-agency">${s.agency}</span>
      </header>
      <div class="source-grid">
        <div><span class="k">Components</span><span class="v">${s.parameters.join(', ')}</span></div>
        <div><span class="k">Resolution</span><span class="v">${s.resolution}</span></div>
        <div><span class="k">Frequency</span><span class="v">${s.frequency}</span></div>
        <div><span class="k">Parameters</span><span class="v">${s.paramCount}</span></div>
        <div><span class="k">Status</span><span class="v">${s.status || 'Mixed'}</span></div>
      </div>
      <div class="source-params">
        ${s.parameters.map(p => `<span class="param-chip">${p}</span>`).join('')}
      </div>
    </article>`).join('');
  return `
    <h3 class="tab-heading">Data Sources</h3>
    <p class="tab-sub">Source missions and datasets aligned to the workbook, including whether each signal is direct, derived, modeled, or GIS-based.</p>
    <div class="source-grid-wrap">${cards}</div>`;
}

function renderTechnologyTab(d) {
  const t = d.technology;
  return `
    <h3 class="tab-heading">Technology Stack</h3>
    <p class="tab-sub">Algorithms, processing pipelines and AI models powering the computation.</p>
    <div class="tech-grid">
      <div class="tech-card">
        <div class="tech-icon">⚙️</div>
        <h4>Algorithm</h4>
        <p>${t.algorithm}</p>
      </div>
      <div class="tech-card">
        <div class="tech-icon">🔄</div>
        <h4>Processing Method</h4>
        <p>${t.processing}</p>
      </div>
      <div class="tech-card">
        <div class="tech-icon">🧬</div>
        <h4>Data Fusion</h4>
        <p>${t.fusion}</p>
      </div>
      <div class="tech-card">
        <div class="tech-icon">🤖</div>
        <h4>AI Models</h4>
        <ul class="tech-list">${t.aiModels.map(m => `<li>${m}</li>`).join('')}</ul>
      </div>
    </div>`;
}

function renderFormulaTab(d) {
  const f = d.formula;
  const vars = f.variables.map(v => `
    <li><code>${v.symbol}</code> <span>${v.meaning}</span></li>`).join('');
  const wRows = f.weights.map(w => `
    <tr><td>${w.name}</td><td>${(w.w * 100).toFixed(0)}%</td>
        <td><div class="mini-bar accent"><span style="width:${w.w * 100}%"></span></div></td></tr>`).join('');
  return `
    <h3 class="tab-heading">Mathematical Formula</h3>
    <p class="tab-sub">Exact computation, variables, weights and normalisation methodology.</p>

    <div class="formula-box">
      <div class="formula-label">Expression</div>
      <code class="formula-expr">${f.expression}</code>
    </div>

    <h4 class="sub-heading">Variable Definitions</h4>
    <ul class="variable-list">${vars}</ul>

    <h4 class="sub-heading">Component Weights</h4>
    <div class="detail-table-wrap">
      <table class="detail-table">
        <thead><tr><th>Component</th><th>Weight</th><th>Distribution</th></tr></thead>
        <tbody>${wRows}</tbody>
      </table>
    </div>

    <h4 class="sub-heading">Normalization Method</h4>
    <p class="normalization">${f.normalization}</p>`;
}

// Modal event wiring (runs once)
(function wireIndexModal() {
  document.addEventListener('click', (e) => {
    if (e.target.matches('[data-close-modal]')) closeIndexDetail();
    if (e.target.matches('.index-tab'))         switchIndexTab(e.target.dataset.tab);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeIndexDetail();
  });
})();

function renderCharts(indices) {
  renderRadarChart(indices);
  renderLineChart(indices);
}

// Cache the current radar mode across re-renders
let radarMode = 'both'; // 'both' | 'current' | 'gap'

function statusColor(score) {
  if (score >= 81) return '#22c55e';
  if (score >= 61) return '#eab308';
  if (score >= 41) return '#f97316';
  if (score >= 21) return '#ef4444';
  return '#991b1b';
}

function renderRadarChart(indices) {
  const ctx = document.getElementById('radarChart');
  if (!ctx) return;
  if (dashboardCharts.radar) dashboardCharts.radar.destroy();

  const arr = Object.values(indices);
  const labels = arr.map(i => i.key);
  const scores = arr.map(i => i.score);
  const targets = arr.map(i => i.target);
  const gaps = arr.map(i => Math.max(0, i.target - i.score));

  // Build a radial gradient inside the chart area
  const canvasCtx = ctx.getContext('2d');
  const grad = canvasCtx.createRadialGradient(
    ctx.width / 2, ctx.height / 2, 10,
    ctx.width / 2, ctx.height / 2, Math.min(ctx.width, ctx.height) / 2
  );
  grad.addColorStop(0, 'rgba(56, 189, 248, 0.55)');
  grad.addColorStop(1, 'rgba(168, 85, 247, 0.05)');

  const targetGrad = canvasCtx.createRadialGradient(
    ctx.width / 2, ctx.height / 2, 10,
    ctx.width / 2, ctx.height / 2, Math.min(ctx.width, ctx.height) / 2
  );
  targetGrad.addColorStop(0, 'rgba(34, 197, 94, 0.35)');
  targetGrad.addColorStop(1, 'rgba(34, 197, 94, 0.02)');

  const datasets = [];
  if (radarMode === 'both' || radarMode === 'current') {
    datasets.push({
      label: 'Current Score',
      data: scores,
      backgroundColor: grad,
      borderColor: '#38bdf8',
      borderWidth: 2.5,
      pointBackgroundColor: scores.map(s => statusColor(s)),
      pointBorderColor: '#04060f',
      pointBorderWidth: 2,
      pointRadius: 5,
      pointHoverRadius: 8,
      pointHoverBorderWidth: 3,
    });
  }
  if (radarMode === 'both') {
    datasets.push({
      label: 'Target',
      data: targets,
      backgroundColor: targetGrad,
      borderColor: 'rgba(34, 197, 94, 0.9)',
      borderWidth: 2,
      borderDash: [6, 6],
      pointBackgroundColor: 'rgba(34, 197, 94, 1)',
      pointBorderColor: '#04060f',
      pointBorderWidth: 1,
      pointRadius: 3,
    });
  }
  if (radarMode === 'gap') {
    datasets.push({
      label: 'Gap to Target',
      data: gaps,
      backgroundColor: 'rgba(248, 113, 113, 0.25)',
      borderColor: '#f87171',
      borderWidth: 2.5,
      pointBackgroundColor: '#f87171',
      pointBorderColor: '#04060f',
      pointBorderWidth: 2,
      pointRadius: 5,
      pointHoverRadius: 8,
    });
  }

  dashboardCharts.radar = new Chart(ctx, {
    type: 'radar',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: true,
      interaction: { mode: 'nearest', intersect: true },
      onClick: (evt, items) => {
        if (items.length) {
          const i = items[0].index;
          openIndexDetail(arr[i].key, arr[i]);
        }
      },
      onHover: (evt, items) => {
        if (evt?.native?.target) {
          evt.native.target.style.cursor = items.length ? 'pointer' : 'default';
        }
      },
      scales: {
        r: {
          beginAtZero: true,
          max: 100,
          ticks: {
            color: '#9ca3af',
            backdropColor: 'transparent',
            stepSize: 20,
            font: { size: 10 },
          },
          grid: { color: 'rgba(148, 163, 184, 0.15)', lineWidth: 1 },
          angleLines: { color: 'rgba(148, 163, 184, 0.18)' },
          pointLabels: {
            color: '#e5e7eb',
            font: { size: 12, weight: '600', family: 'Inter, system-ui' },
          },
        },
      },
      plugins: {
        legend: {
          position: 'bottom',
          labels: {
            color: '#e5e7eb',
            usePointStyle: true,
            padding: 16,
            font: { size: 12 },
          },
        },
        tooltip: {
          backgroundColor: 'rgba(5,8,22,0.95)',
          borderColor: 'rgba(56,189,248,0.4)',
          borderWidth: 1,
          padding: 12,
          titleFont: { size: 13, weight: '700' },
          callbacks: {
            title: (ctxs) => {
              const i = ctxs[0].dataIndex;
              return `${arr[i].key} — ${arr[i].name}`;
            },
            label: (c) => {
              const i = c.dataIndex;
              if (radarMode === 'gap') {
                return `Gap: ${gaps[i]} pts (current ${scores[i]} → target ${targets[i]})`;
              }
              return `${c.dataset.label}: ${c.parsed.r}`;
            },
            afterBody: () => '\nClick to open index details',
          },
        },
      },
    },
  });

  renderRadarKpis(arr);
  wireRadarModeButtons(indices);
}

function renderRadarKpis(arr) {
  const wrap = document.getElementById('radarKpis');
  if (!wrap) return;
  const avg = Math.round(arr.reduce((a, b) => a + b.score, 0) / arr.length);
  const top = arr.reduce((a, b) => (b.score > a.score ? b : a));
  const weak = arr.reduce((a, b) => (b.score < a.score ? b : a));
  const onTarget = arr.filter(i => i.score >= i.target).length;
  wrap.innerHTML = `
    <div class="kpi"><span class="kpi-k">Avg Score</span><span class="kpi-v" style="color:${statusColor(avg)}">${avg}</span></div>
    <div class="kpi"><span class="kpi-k">Top</span><span class="kpi-v" style="color:#4ade80">${top.key} · ${top.score}</span></div>
    <div class="kpi"><span class="kpi-k">Weakest</span><span class="kpi-v" style="color:#f87171">${weak.key} · ${weak.score}</span></div>
    <div class="kpi"><span class="kpi-k">On Target</span><span class="kpi-v">${onTarget}/${arr.length}</span></div>
  `;
}

function wireRadarModeButtons(indices) {
  document.querySelectorAll('[data-radar-mode]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('[data-radar-mode]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      radarMode = btn.dataset.radarMode;
      renderRadarChart(indices);
    };
  });
}

// ============================================================
// HISTORICAL TRENDS — selectable indices + clickable insights
// ============================================================
const TREND_COLORS = [
  '#38bdf8', '#22c55e', '#fbbf24', '#a78bfa', '#f87171',
  '#34d399', '#f472b6', '#60a5fa', '#facc15',
];

// Persist generated historical series across rerenders / toggles
let historicalSeries = null;       // { [key]: number[] }, returned by the backend
let historicalTimestamps = {};     // { [key]: ISO timestamp[] }
let historicalCompSeries = null;   // { [component key]: number[] }, returned by the backend
let historicalCompTimestamps = {}; // { [component key]: ISO timestamp[] }
let selectedTrendKeys = null;      // Set<string>
let selectedTrendDays = 15;
let currentReport = null;          // last full model report, for the trends section

/* Parse one history series, which may be a plain array of values or an
 * object { values, timestamps }. A top-level shared timestamps array is
 * used when the series carries none. Returns null when the series has no
 * usable numeric values. */
function parseHistorySeries(series, sharedTimestamps) {
  const values = Array.isArray(series) ? series : series?.values;
  const timestamps = Array.isArray(series?.timestamps) ? series.timestamps : (sharedTimestamps || []);
  if (!Array.isArray(values) || !values.length) return null;
  const numeric = values.map(Number);
  if (!numeric.every(Number.isFinite)) return null;
  if (timestamps.length && timestamps.length !== numeric.length) return { values: numeric, timestamps: numeric.map((_, index) => String(index)) };
  return { values: numeric, timestamps: timestamps.length ? timestamps : numeric.map((_, index) => String(index)) };
}

function setBackendHistory(history) {
  historicalSeries = {};
  historicalTimestamps = {};
  historicalCompSeries = {};
  historicalCompTimestamps = {};
  const h = history || {};
  const sharedTs = Array.isArray(h.timestamps) ? h.timestamps : [];
  Object.entries(h.indices || {}).forEach(([key, series]) => {
    const parsed = parseHistorySeries(series, sharedTs);
    if (!parsed) return;
    historicalSeries[key] = parsed.values;
    historicalTimestamps[key] = parsed.timestamps;
  });
  const hwiParsed = parseHistorySeries(h.hwi, sharedTs);
  if (hwiParsed) {
    historicalSeries.HWI = hwiParsed.values;
    historicalTimestamps.HWI = hwiParsed.timestamps;
  }
  Object.entries(h.components || {}).forEach(([key, series]) => {
    const parsed = parseHistorySeries(series, sharedTs);
    if (!parsed) return;
    historicalCompSeries[key] = parsed.values;
    historicalCompTimestamps[key] = parsed.timestamps;
  });
}

function filteredTrendSeries(key) {
  const values = historicalSeries?.[key] || [];
  const timestamps = historicalTimestamps?.[key] || [];
  if (!timestamps.length || !timestamps.every(item => Number.isFinite(Date.parse(item)))) return { values, timestamps };
  const latest = Math.max(...timestamps.map(item => Date.parse(item)));
  const cutoff = latest - selectedTrendDays * 86400000;
  const selected = values.map((value, index) => ({ value, timestamp: timestamps[index] })).filter(item => Date.parse(item.timestamp) >= cutoff);
  return { values: selected.map(item => item.value), timestamps: selected.map(item => item.timestamp) };
}

function ensureHistoricalSeries(indices) {
  // Historical series must arrive in the canonical model response. The frontend
  // deliberately does not synthesize a history when evidence is unavailable.
  if (!historicalSeries) historicalSeries = {};
}

function renderLineChart(indices) {
  const ctx = document.getElementById('lineChart');
  if (!ctx) return;

  ensureHistoricalSeries(indices);
  if (!Object.values(indices).some(index => Array.isArray(historicalSeries[index.key]) && historicalSeries[index.key].length)) {
    const wrap = document.getElementById('trendKpis');
    if (wrap) wrap.innerHTML = '<div class="analysis-empty-state"><span>Historical evidence</span><h3>Data unavailable</h3><p>The model has not returned validated historical series for this analysis.</p></div>';
    return;
  }

  // Default selection on first render: first 3
  if (!selectedTrendKeys) {
    selectedTrendKeys = new Set(Object.keys(indices).slice(0, 3));
  }
  document.querySelectorAll('[data-trend-days]').forEach(button => {
    button.onclick = () => { selectedTrendDays = Number(button.dataset.trendDays); document.querySelectorAll('[data-trend-days]').forEach(item => item.classList.toggle('active', item === button)); drawTrendChart(ctx, indices); };
  });

  renderTrendSelector(indices);
  drawTrendChart(ctx, indices);
}

function renderTrendSelector(indices) {
  const wrap = document.getElementById('trendIndexSelector');
  if (!wrap) return;
  wrap.innerHTML = Object.values(indices).map((idx, i) => {
    const color = TREND_COLORS[i % TREND_COLORS.length];
    const active = selectedTrendKeys.has(idx.key);
    return `
      <button class="trend-chip ${active ? 'active' : ''}"
              data-trend-key="${idx.key}"
              style="--chip:${color}"
              title="${idx.name}">
        <span class="chip-dot" style="background:${color}"></span>
        ${idx.key}
      </button>`;
  }).join('');

  wrap.querySelectorAll('.trend-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.trendKey;
      if (selectedTrendKeys.has(key)) {
        if (selectedTrendKeys.size <= 1) return; // keep at least one
        selectedTrendKeys.delete(key);
      } else {
        selectedTrendKeys.add(key);
      }
      btn.classList.toggle('active');
      drawTrendChart(document.getElementById('lineChart'), indices);
    });
  });
}

function drawTrendChart(ctx, indices) {
  if (dashboardCharts.line) dashboardCharts.line.destroy();

  const canvasCtx = ctx.getContext('2d');
  const keys = Array.from(selectedTrendKeys);
  const single = keys.length === 1;

  const datasets = keys.map((key) => {
    const color = TREND_COLORS[Object.keys(indices).indexOf(key) % TREND_COLORS.length];
    // Vertical gradient fill (stronger when only one line is selected)
    const grad = canvasCtx.createLinearGradient(0, 0, 0, ctx.height || 320);
    grad.addColorStop(0, color + (single ? 'aa' : '55'));
    grad.addColorStop(1, color + '00');
    return {
      label: key,
      data: filteredTrendSeries(key).values,
      borderColor: color,
      backgroundColor: grad,
      borderWidth: single ? 3 : 2.5,
      tension: 0.4,
      pointRadius: single ? 4 : 3,
      pointHoverRadius: 8,
      pointBackgroundColor: color,
      pointBorderColor: '#04060f',
      pointBorderWidth: 2,
      fill: single, // area fill only when one line, otherwise too noisy
    };
  });

  // Reference line at the average of last 12 months of selected indices
  const allVals = keys.flatMap(k => filteredTrendSeries(k).values);
  const refAvg = Math.round(allVals.reduce((a, b) => a + b, 0) / allVals.length);

  dashboardCharts.line = new Chart(ctx, {
    type: 'line',
    data: { labels: filteredTrendSeries(keys[0]).timestamps.map(timestamp => Number.isFinite(Date.parse(timestamp)) ? new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : timestamp), datasets },
    options: {
      responsive: true,
      maintainAspectRatio: true,
      interaction: { mode: 'nearest', intersect: false },
      onClick: (evt, items) => {
        if (items.length) {
          const ds = datasets[items[0].datasetIndex];
          openTrendInsights(indices, ds.label);
        } else {
          openTrendInsights(indices, null);
        }
      },
      onHover: (evt, items) => {
        if (evt?.native?.target) {
          evt.native.target.style.cursor = items.length ? 'pointer' : 'default';
        }
      },
      scales: {
        y: {
          beginAtZero: false,
          suggestedMin: 40,
          suggestedMax: 100,
          ticks: { color: '#9ca3af', stepSize: 10 },
          grid: { color: 'rgba(148, 163, 184, 0.10)' },
          border: { color: 'rgba(148, 163, 184, 0.2)' },
        },
        x: {
          ticks: { color: '#9ca3af', font: { size: 11, weight: '600' } },
          grid: { display: false },
          border: { color: 'rgba(148, 163, 184, 0.2)' },
        },
      },
      plugins: {
        legend: {
          position: 'bottom',
          labels: {
            color: '#e5e7eb',
            usePointStyle: true,
            padding: 14,
            font: { size: 12 },
          },
          onClick: (e, item, legend) => {
            const ds = legend.chart.data.datasets[item.datasetIndex];
            openTrendInsights(indices, ds.label);
          },
        },
        tooltip: {
          backgroundColor: 'rgba(5,8,22,0.95)',
          borderColor: 'rgba(56,189,248,0.4)',
          borderWidth: 1,
          padding: 12,
          titleFont: { size: 13, weight: '700' },
          titleColor: '#7dd3fc',
          callbacks: {
            label: (c) => {
              const name = indices[c.dataset.label]?.name || c.dataset.label;
              return `  ${c.dataset.label} (${name}): ${c.parsed.y}`;
            },
            afterBody: () => '\nClick to open detailed insights',
          },
        },
      },
    },
    plugins: [{
      id: 'avgReferenceLine',
      afterDraw(chart) {
        const { ctx: c, chartArea: ca, scales: { y } } = chart;
        if (!ca) return;
        const yPos = y.getPixelForValue(refAvg);
        c.save();
        c.strokeStyle = 'rgba(168, 85, 247, 0.5)';
        c.setLineDash([4, 4]);
        c.lineWidth = 1;
        c.beginPath();
        c.moveTo(ca.left, yPos);
        c.lineTo(ca.right, yPos);
        c.stroke();
        c.fillStyle = 'rgba(168, 85, 247, 0.85)';
        c.font = '600 10px Inter, system-ui';
        c.fillText(`avg ${refAvg}`, ca.right - 50, yPos - 4);
        c.restore();
      },
    }],
  });

  renderTrendKpis(indices, keys);
}

function renderTrendKpis(indices, keys) {
  const wrap = document.getElementById('trendKpis');
  if (!wrap) return;
  // Compute best/worst trend over last 6 months
  const stats = keys.map((k) => {
    const s = historicalSeries[k];
    const first = s[s.length - 6];
    const last = s[s.length - 1];
    return { key: k, delta: last - first, current: last };
  });
  const rising = stats.reduce((a, b) => (b.delta > a.delta ? b : a));
  const falling = stats.reduce((a, b) => (b.delta < a.delta ? b : a));
  const allAvg = Math.round(
    keys.reduce((acc, k) => acc + historicalSeries[k].reduce((a, b) => a + b, 0), 0)
    / (keys.length * 12)
  );
  wrap.innerHTML = `
    <div class="kpi"><span class="kpi-k">Tracking</span><span class="kpi-v">${keys.length} ${keys.length === 1 ? 'index' : 'indices'}</span></div>
    <div class="kpi"><span class="kpi-k">12-mo Avg</span><span class="kpi-v" style="color:${statusColor(allAvg)}">${allAvg}</span></div>
    <div class="kpi"><span class="kpi-k">Best Trend</span><span class="kpi-v" style="color:#4ade80">${rising.key} ${rising.delta >= 0 ? '↗ +' : '↘ '}${rising.delta}</span></div>
    <div class="kpi"><span class="kpi-k">Weakest Trend</span><span class="kpi-v" style="color:#f87171">${falling.key} ${falling.delta >= 0 ? '↗ +' : '↘ '}${falling.delta}</span></div>
  `;
}

// ============================================================
// COMPARISON & HISTORICAL TRENDS — detailed section below the
// dashboard (index-wise and component-wise). Every number comes
// only from the validated model report; nothing is plotted that
// the report does not contain. When there is no report yet, the
// whole section shows an honest "awaiting model" state.
// ============================================================
let trendsIndexSelected = null; // Set<string> of index keys (+ HWI)
let trendsCompSelected = null;  // component key (canonical id preferred)

function historyChange(series) {
  if (!Array.isArray(series) || series.length < 2) return null;
  return series[series.length - 1] - series[series.length - 2];
}
function formatChange(change) {
  if (change == null) return '—';
  const rounded = Math.round(change * 10) / 10;
  return (rounded >= 0 ? '+' : '') + rounded;
}
function trendDateLabel(ts) {
  if (ts == null || ts === '') return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}
function historyCoverageNote(seriesMap, tsMap) {
  const keys = Object.keys(seriesMap || {}).filter(k => (seriesMap[k] || []).length);
  if (!keys.length) return 'No historical series was returned by the model.';
  const points = keys.reduce((n, k) => n + (seriesMap[k] || []).length, 0);
  const allTs = [];
  keys.forEach(k => (tsMap[k] || []).forEach(t => { const ms = Date.parse(t); if (Number.isFinite(ms)) allTs.push(ms); }));
  if (!allTs.length) return points + ' historical points, as returned by the model.';
  const min = new Date(Math.min.apply(null, allTs));
  const max = new Date(Math.max.apply(null, allTs));
  return 'History covers ' + trendDateLabel(min.toISOString()) + ' → ' + trendDateLabel(max.toISOString()) + ' (' + points + ' points), as returned by the model.';
}
function destroyTrendsCharts() {
  ['lxCompare', 'lxTrendsIndex', 'lxTrendsComp'].forEach(k => {
    if (dashboardCharts[k]) { dashboardCharts[k].destroy(); dashboardCharts[k] = null; }
  });
}

function renderTrendsSection(report) {
  const section = document.getElementById('lxTrendsSection');
  if (!section) return;
  const stateEl = document.getElementById('lxTrendsState');
  const compareBlock = document.getElementById('lxCompareBlock');
  const indexBlock = document.getElementById('lxTrendsIndexBlock');
  const compBlock = document.getElementById('lxTrendsCompBlock');
  const indices = report && report.indices ? report.indices : null;
  const hasIndices = indices && Object.keys(indices).length > 0;
  if (!hasIndices) {
    if (stateEl) stateEl.textContent = 'Awaiting model report — comparison and trend charts appear here after the first analysis. Nothing is plotted until the model returns evidence.';
    [compareBlock, indexBlock, compBlock].forEach(b => { if (b) b.classList.add('hidden'); });
    destroyTrendsCharts();
    return;
  }
  if (stateEl) {
    const q = report.data_quality || {};
    const coverage = q.coverage_pct ?? q.coverage ?? '—';
    stateEl.textContent = 'Analysis ' + (report.analysis_id || '—') + ' · model ' + (report.model_version || '—') + ' · coverage ' + coverage + '% · ' + historyCoverageNote(historicalSeries, historicalTimestamps);
  }
  if (compareBlock) compareBlock.classList.remove('hidden');
  if (indexBlock) indexBlock.classList.remove('hidden');
  if (compBlock) compBlock.classList.remove('hidden');
  renderCompareTable(report);
  renderCompareChart(report);
  renderTrendsIndexBlock(report);
  renderTrendsCompBlock(report);
}

function compareRow(key, name, score, target, series) {
  const change = historyChange(series);
  const status = statusFromScore(score);
  return '<tr><td><strong>' + escapeDashboardText(key) + '</strong> — ' + escapeDashboardText(name) + '</td>' +
    '<td><strong class="' + statusToClass(status) + '">' + score + '</strong></td>' +
    '<td>' + (target == null ? '—' : target) + '</td>' +
    '<td class="' + (change == null ? '' : (change >= 0 ? 'normal' : 'high-alert')) + '">' + formatChange(change) + (change == null ? '' : ' pts') + '</td>' +
    '<td><span class="summary-pill ' + statusToClass(status) + '">' + escapeDashboardText(status) + '</span></td></tr>';
}

function renderCompareTable(report) {
  const body = document.getElementById('lxCompareTableBody');
  if (!body) return;
  const rows = [];
  urbanIndices.forEach(def => {
    const v = report.indices[def.key];
    if (!v || !Number.isFinite(Number(v.score))) return;
    rows.push(compareRow(def.key, def.name, Number(v.score), Number(v.target ?? def.target), historicalSeries[def.key]));
  });
  const hwi = report.hwi;
  if (hwi && Number.isFinite(Number(hwi.score))) {
    rows.push(compareRow('HWI', 'Human Wellbeing Index', Number(hwi.score), null, historicalSeries.HWI));
  }
  body.innerHTML = rows.join('');
}

function renderCompareChart(report) {
  const ctx = document.getElementById('lxCompareChart');
  if (!ctx || typeof Chart === 'undefined') return;
  if (dashboardCharts.lxCompare) dashboardCharts.lxCompare.destroy();
  const items = [];
  urbanIndices.forEach(def => {
    const v = report.indices[def.key];
    if (v && Number.isFinite(Number(v.score))) items.push({ key: def.key, name: def.name, score: Number(v.score), target: Number(v.target ?? def.target) });
  });
  const hwi = report.hwi;
  if (hwi && Number.isFinite(Number(hwi.score))) items.push({ key: 'HWI', name: 'Human Wellbeing Index', score: Number(hwi.score), target: null });
  if (!items.length) return;
  dashboardCharts.lxCompare = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: items.map(i => i.key),
      datasets: [
        { label: 'Current score', data: items.map(i => i.score), backgroundColor: items.map(i => statusColor(i.score)), borderWidth: 1 },
        { label: 'Target', data: items.map(i => i.target), backgroundColor: 'rgba(148, 163, 184, 0.35)', borderColor: '#94a3b8', borderWidth: 1, borderDash: [4, 4] }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: true,
      onClick: (event, elements) => {
        const el = elements && elements[0];
        if (!el) return;
        const key = items[el.index]?.key;
        if (!key) return;
        if (key === 'HWI') { openIndexDetail('HWI', report.hwi); return; }
        openIndexDetail(key, report.indices[key]);
      },
      scales: {
        y: { min: 0, max: 100, title: { display: true, text: 'Score (0–100)', color: '#9ca3af' }, ticks: { color: '#9ca3af' }, grid: { color: 'rgba(148, 163, 184, 0.10)' } },
        x: { ticks: { color: '#e5e7eb' }, grid: { display: false } }
      },
      plugins: {
        legend: { position: 'bottom', labels: { color: '#e5e7eb', usePointStyle: true } },
        tooltip: {
          backgroundColor: 'rgba(5, 8, 22, 0.95)',
          callbacks: {
            title: tooltipItems => { const item = items[tooltipItems[0].dataIndex]; return item.key + ' — ' + item.name; },
            label: ctx2 => ctx2.dataset.label + ': ' + ctx2.parsed.y
          }
        }
      }
    }
  });
}

function renderTrendsIndexBlock(report) {
  const wrap = document.getElementById('lxTrendsIndexSelector');
  const note = document.getElementById('lxTrendsIndexNote');
  const keys = Object.keys(historicalSeries || {}).filter(k => (historicalSeries[k] || []).length);
  if (!trendsIndexSelected || !trendsIndexSelected.size) {
    trendsIndexSelected = new Set(keys.slice(0, 3));
  }
  trendsIndexSelected.forEach(k => { if (!keys.includes(k)) trendsIndexSelected.delete(k); });
  if (!trendsIndexSelected.size && keys.length) trendsIndexSelected = new Set(keys.slice(0, 3));
  if (wrap) {
    wrap.innerHTML = keys.map((k, i) => {
      const color = TREND_COLORS[i % TREND_COLORS.length];
      const active = trendsIndexSelected.has(k);
      return `<button class="trend-chip${active ? ' active' : ''}" data-lx-trend-key="${escapeDashboardText(k)}" style="--chip:${color}"><span class="chip-dot" style="background:${color}"></span>${escapeDashboardText(k)}</button>`;
    }).join('');
    wrap.querySelectorAll('[data-lx-trend-key]').forEach(btn => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.lxTrendKey;
        if (trendsIndexSelected.has(k)) {
          if (trendsIndexSelected.size <= 1) return;
          trendsIndexSelected.delete(k);
        } else {
          trendsIndexSelected.add(k);
        }
        btn.classList.toggle('active');
        drawTrendsIndexChart(report);
      });
    });
  }
  if (note) note.textContent = keys.length ? historyCoverageNote(historicalSeries, historicalTimestamps) : 'The model did not return historical index series for this analysis.';
  drawTrendsIndexChart(report);
}

function drawTrendsIndexChart(report) {
  const ctx = document.getElementById('lxTrendsIndexChart');
  if (!ctx || typeof Chart === 'undefined') return;
  if (dashboardCharts.lxTrendsIndex) dashboardCharts.lxTrendsIndex.destroy();
  const keys = Array.from(trendsIndexSelected || []);
  if (!keys.length) return;
  // The backend returns aligned series; the longest timestamp list is the x axis.
  let labels = [];
  keys.forEach(k => { const ts = historicalTimestamps[k] || []; if (ts.length > labels.length) labels = ts; });
  const datasets = [];
  keys.forEach(k => {
    const color = TREND_COLORS[Object.keys(historicalSeries).indexOf(k) % TREND_COLORS.length];
    datasets.push({ label: k, data: historicalSeries[k], borderColor: color, backgroundColor: color + '22', borderWidth: 2.5, tension: 0.35, pointRadius: 3, pointBackgroundColor: color, fill: false });
    const target = k === 'HWI'
      ? null
      : (report.indices[k] && Number(report.indices[k].target)) || (urbanIndices.find(d => d.key === k) || {}).target;
    if (Number.isFinite(Number(target))) {
      datasets.push({ label: k + ' target', data: historicalSeries[k].map(() => Number(target)), borderColor: color, borderDash: [6, 6], borderWidth: 1.5, pointRadius: 0, fill: false });
    }
  });
  dashboardCharts.lxTrendsIndex = new Chart(ctx, {
    type: 'line',
    data: { labels: labels.map(t => trendDateLabel(t)), datasets },
    options: {
      responsive: true,
      maintainAspectRatio: true,
      interaction: { mode: 'nearest', intersect: false },
      scales: {
        y: { min: 0, max: 100, title: { display: true, text: 'Score (0–100)', color: '#9ca3af' }, ticks: { color: '#9ca3af' }, grid: { color: 'rgba(148, 163, 184, 0.10)' } },
        x: { title: { display: true, text: 'Date', color: '#9ca3af' }, ticks: { color: '#9ca3af' }, grid: { display: false } }
      },
      plugins: {
        legend: { position: 'bottom', labels: { color: '#e5e7eb', usePointStyle: true } },
        tooltip: { backgroundColor: 'rgba(5, 8, 22, 0.95)' }
      }
    }
  });
}

/* Per-component rows for the comparison table and the component trend
 * view, built from report.indices[*].components (latest values) and
 * report.components (model performance). */
function collectReportComponents(report) {
  const out = [];
  const perf = (report.components && typeof report.components === 'object') ? report.components : {};
  Object.entries(report.indices || {}).forEach(([indexKey, idx]) => {
    // indices[key].components is canonical id strings; scored objects are
    // in idx.detail.components. Fall back to report.components by id.
    const detailComps = (idx.detail?.components || []).filter(c => c && typeof c === 'object');
    const rows = detailComps.length ? detailComps
      : (idx.components || []).map(c => (typeof c === 'string' ? (perf[c] || { id: c }) : c));
    rows.forEach(c => {
      const canonicalId = c.canonicalId || c.id || null;
      const name = c.name || c.id || canonicalId || 'Component';
      out.push({
        key: canonicalId || name,
        canonicalId,
        name,
        indexKey,
        indexName: idx.name || indexKey,
        score: (c.score != null && Number.isFinite(Number(c.score))) ? Number(c.score) : null,
        unit: c.unit || '',
        direction: c.direction || '',
        weight: Number.isFinite(Number(c.weight)) ? Number(c.weight) : null,
        perf: perf[canonicalId] || perf[name] || perf[c.id] || null
      });
    });
  });
  return out;
}
function findCompSeries(comp) {
  const candidates = [comp.canonicalId, comp.name].filter(Boolean);
  for (let i = 0; i < candidates.length; i++) {
    if (historicalCompSeries && historicalCompSeries[candidates[i]]) {
      return { key: candidates[i], values: historicalCompSeries[candidates[i]], timestamps: historicalCompTimestamps[candidates[i]] || [] };
    }
  }
  return null;
}
function findCompForecast(report, comp) {
  const fc = report.forecasts || {};
  const candidates = [comp.canonicalId, comp.name, comp.key].filter(Boolean);
  for (let i = 0; i < candidates.length; i++) {
    const v = fc[candidates[i]];
    if (v === undefined) continue;
    if (Array.isArray(v)) return v.length ? 'Latest predicted: ' + v[v.length - 1] + ' (' + v.length + ' horizon step(s))' : 'Returned, empty';
    if (v && typeof v === 'object') { const last = v.value ?? v.score ?? v.latest; return last == null ? 'Returned by model' : 'Latest predicted: ' + last; }
    return String(v);
  }
  return null;
}
function renderCompDetail(comp, report) {
  const rows = [];
  rows.push('<tr><td>Latest score</td><td>' + (comp.score == null ? 'Not returned' : '<strong>' + comp.score + '</strong> ' + escapeDashboardText(comp.unit || '')) + '</td></tr>');
  rows.push('<tr><td>Direction</td><td>' + escapeDashboardText(comp.direction || '—') + '</td></tr>');
  rows.push('<tr><td>Weight in ' + escapeDashboardText(comp.indexKey) + '</td><td>' + (comp.weight == null ? '—' : comp.weight + '%') + '</td></tr>');
  if (comp.perf) {
    const perf = componentPerformance(comp.perf);
    const fmtR2 = (v) => v == null ? 'No validation window' : v.toFixed(3);
    rows.push('<tr><td>RF validation R²</td><td>' + fmtR2(perf.rfR2) + '</td></tr>');
    rows.push('<tr><td>LSTM validation R²</td><td>' + fmtR2(perf.lstmR2) + '</td></tr>');
    rows.push('<tr><td>Persistence R²</td><td>' + (perf.persistenceR2 == null ? '—' : perf.persistenceR2.toFixed(3)) + '</td></tr>');
    rows.push('<tr><td>Assessment</td><td>' + escapeDashboardText(performanceAssessment(comp.perf, perf)) + '</td></tr>');
    rows.push('<tr><td>Model</td><td>' + escapeDashboardText(perf.model || '—') + '</td></tr>');
  }
  const fc = findCompForecast(report, comp);
  if (fc) rows.push('<tr><td>Forecast</td><td>' + escapeDashboardText(fc) + '</td></tr>');
  const s = findCompSeries(comp);
  const note = (!s || s.values.length < 2)
    ? '<p class="tab-sub">No historical series for this component was returned by the model — the chart above is empty; the latest value and forecast (when returned) are shown here.</p>'
    : '<p class="tab-sub">Historical series as returned by the model (' + s.values.length + ' points).</p>';
  return '<h4 class="sub-heading">' + escapeDashboardText((comp.canonicalId ? comp.canonicalId + ' · ' : '') + comp.name) + '</h4>' + note +
    '<div class="detail-table-wrap"><table class="detail-table"><tbody>' + rows.join('') + '</tbody></table></div>';
}

function renderTrendsCompBlock(report) {
  const comps = collectReportComponents(report);
  const body = document.getElementById('lxCompareCompTableBody');
  if (body) {
    body.innerHTML = comps.map(c => {
      const s = findCompSeries(c);
      const change = s ? historyChange(s.values) : null;
      const status = c.score == null ? 'Data unavailable' : statusFromScore(c.score);
      return '<tr><td><strong>' + escapeDashboardText((c.canonicalId ? c.canonicalId + ' · ' : '') + c.name) + '</strong></td>' +
        '<td>' + escapeDashboardText(c.indexKey) + '</td>' +
        '<td>' + (c.score == null ? '—' : '<strong class="' + statusToClass(status) + '">' + c.score + '</strong>') + '</td>' +
        '<td class="' + (change == null ? '' : (change >= 0 ? 'normal' : 'high-alert')) + '">' + formatChange(change) + '</td>' +
        '<td><span class="summary-pill ' + statusToClass(status) + '">' + escapeDashboardText(status) + '</span></td>' +
        '<td>' + escapeDashboardText(c.unit || '—') + '</td></tr>';
    }).join('') || '<tr><td colspan="6">No per-component values were returned by the model for this analysis.</td></tr>';
  }
  const select = document.getElementById('lxTrendsCompSelect');
  if (select) {
    const byIndex = {};
    comps.forEach(c => { (byIndex[c.indexKey] = byIndex[c.indexKey] || []).push(c); });
    select.innerHTML = Object.keys(byIndex).map(ik =>
      '<optgroup label="' + escapeDashboardText(ik) + ' — ' + escapeDashboardText(byIndex[ik][0].indexName) + '">' +
      byIndex[ik].map(c => '<option value="' + escapeDashboardText(c.key) + '">' + escapeDashboardText((c.canonicalId ? c.canonicalId + ' · ' : '') + c.name) + '</option>').join('') +
      '</optgroup>'
    ).join('');
    if (!trendsCompSelected || !comps.some(c => c.key === trendsCompSelected)) {
      const withHistory = comps.find(c => findCompSeries(c));
      trendsCompSelected = withHistory ? withHistory.key : (comps[0] ? comps[0].key : null);
    }
    if (trendsCompSelected) select.value = trendsCompSelected;
    select.onchange = () => { trendsCompSelected = select.value; drawTrendsCompChart(report); };
  }
  const note = document.getElementById('lxTrendsCompNote');
  if (note) {
    const withHist = comps.filter(c => findCompSeries(c)).length;
    note.textContent = withHist
      ? withHist + ' of ' + comps.length + ' components have a historical series in this report; the rest show their latest value and forecast below.'
      : 'The model did not return per-component historical series for this analysis — latest values and forecasts are shown below.';
  }
  drawTrendsCompChart(report);
}

function drawTrendsCompChart(report) {
  const ctx = document.getElementById('lxTrendsCompChart');
  const detail = document.getElementById('lxTrendsCompDetail');
  if (dashboardCharts.lxTrendsComp) { dashboardCharts.lxTrendsComp.destroy(); dashboardCharts.lxTrendsComp = null; }
  const comps = collectReportComponents(report);
  const comp = comps.find(c => c.key === trendsCompSelected) || comps[0];
  if (!comp) {
    if (detail) detail.innerHTML = '<p class="tab-sub">No component selected.</p>';
    return;
  }
  if (detail) detail.innerHTML = renderCompDetail(comp, report);
  if (!ctx || typeof Chart === 'undefined') return;
  const s = findCompSeries(comp);
  if (!s || s.values.length < 2) return; // no chart — the detail panel says so plainly
  dashboardCharts.lxTrendsComp = new Chart(ctx, {
    type: 'line',
    data: {
      labels: s.timestamps.map(t => trendDateLabel(t)),
      datasets: [{ label: (comp.canonicalId || comp.name), data: s.values, borderColor: '#38bdf8', backgroundColor: 'rgba(56, 189, 248, 0.15)', borderWidth: 2.5, tension: 0.35, pointRadius: 3, fill: true }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: true,
      scales: {
        y: { title: { display: true, text: comp.unit || 'Value', color: '#9ca3af' }, ticks: { color: '#9ca3af' }, grid: { color: 'rgba(148, 163, 184, 0.10)' } },
        x: { title: { display: true, text: 'Date', color: '#9ca3af' }, ticks: { color: '#9ca3af' }, grid: { display: false } }
      },
      plugins: {
        legend: { display: false },
        tooltip: { backgroundColor: 'rgba(5, 8, 22, 0.95)' }
      }
    }
  });
}

// ---- Trend Insights Modal ----
function openTrendInsights(indices, focusKey) {
  const keys = focusKey ? [focusKey] : Array.from(selectedTrendKeys);
  const title = focusKey
    ? `${focusKey} — ${indices[focusKey]?.name || ''}`
    : `Comparing ${keys.length} indices`;

  document.getElementById('trendInsightsTitle').textContent = title;
  document.getElementById('trendInsightsBody').innerHTML = renderTrendInsightsBody(indices, keys);

  const modal = document.getElementById('trendInsightsModal');
  modal.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeTrendInsights() {
  document.getElementById('trendInsightsModal').classList.add('hidden');
  document.body.style.overflow = '';
}

function renderTrendInsightsBody(indices, keys) {
  // ----- summary tiles per index
  const summaryCards = keys.map((key) => {
    const series = historicalSeries[key] || [];
    const idx = indices[key];
    const stats = computeSeriesStats(series);
    const sClass = statusToClass(statusFromScore(idx.score));
    const trendArrow = stats.deltaPct > 1 ? '↗' : stats.deltaPct < -1 ? '↘' : '→';
    const trendClass = stats.deltaPct > 1 ? 'normal' : stats.deltaPct < -1 ? 'high-alert' : 'advisory';
    return `
      <article class="trend-card">
        <header>
          <h4>${idx.name} <span class="trend-key">${key}</span></h4>
          <span class="summary-pill ${sClass}">${statusFromScore(idx.score)}</span>
        </header>
        <div class="trend-stats">
          <div><span class="k">Current</span><span class="v ${sClass}">${idx.score}</span></div>
          <div><span class="k">Average</span><span class="v">${stats.avg}</span></div>
          <div><span class="k">Min / Max</span><span class="v">${stats.min} / ${stats.max}</span></div>
          <div><span class="k">Volatility (σ)</span><span class="v">${stats.std}</span></div>
          <div><span class="k">6-mo Δ</span><span class="v ${trendClass}">${trendArrow} ${stats.deltaPct >= 0 ? '+' : ''}${stats.deltaPct}%</span></div>
          <div><span class="k">Trend Slope</span><span class="v ${trendClass}">${stats.slope >= 0 ? '+' : ''}${stats.slope}/mo</span></div>
        </div>

        <h5 class="sub-heading">AI Insights</h5>
        <ul class="insight-list">
          ${buildInsightBullets(idx, stats).map(b => `<li>${b}</li>`).join('')}
        </ul>

        <h5 class="sub-heading">Monthly Breakdown</h5>
        <div class="detail-table-wrap">
          <table class="detail-table compact">
            <thead><tr><th>Month</th>${TREND_MONTHS.map(m => `<th>${m}</th>`).join('')}</tr></thead>
            <tbody>
              <tr>
                <td>Score</td>
                ${series.map(v => `<td class="${statusToClass(statusFromScore(v))}"><strong>${v}</strong></td>`).join('')}
              </tr>
            </tbody>
          </table>
        </div>
      </article>`;
  }).join('');

  // ----- comparison block (only when multiple)
  let comparison = '';
  if (keys.length > 1) {
    const ranked = keys
      .map(k => ({ key: k, score: indices[k].score, delta: computeSeriesStats(historicalSeries[k]).deltaPct }))
      .sort((a, b) => b.score - a.score);
    comparison = `
      <h3 class="tab-heading" style="margin-top:24px">Comparison</h3>
      <div class="detail-table-wrap">
        <table class="detail-table">
          <thead><tr><th>Rank</th><th>Index</th><th>Current</th><th>6-mo Δ</th></tr></thead>
          <tbody>
            ${ranked.map((r, i) => `
              <tr>
                <td>#${i + 1}</td>
                <td><strong>${r.key}</strong> — ${indices[r.key].name}</td>
                <td class="${statusToClass(statusFromScore(r.score))}"><strong>${r.score}</strong></td>
                <td class="${r.delta >= 0 ? 'normal' : 'high-alert'}">${r.delta >= 0 ? '+' : ''}${r.delta}%</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`;
  }

  return `${summaryCards}${comparison}`;
}

function computeSeriesStats(series) {
  const n = series.length;
  const avg = series.reduce((a, b) => a + b, 0) / n;
  const min = Math.min(...series);
  const max = Math.max(...series);
  const variance = series.reduce((a, b) => a + (b - avg) ** 2, 0) / n;
  const std = Math.sqrt(variance);
  // linear regression slope (least squares)
  const xs = series.map((_, i) => i);
  const xMean = (n - 1) / 2;
  const yMean = avg;
  const num = xs.reduce((a, x, i) => a + (x - xMean) * (series[i] - yMean), 0);
  const den = xs.reduce((a, x) => a + (x - xMean) ** 2, 0);
  const slope = den ? num / den : 0;
  const first = series[0], last = series[n - 1];
  const deltaPct = first ? ((last - first) / first) * 100 : 0;
  return {
    avg: avg.toFixed(1),
    min, max,
    std: std.toFixed(1),
    slope: slope.toFixed(2),
    deltaPct: deltaPct.toFixed(1),
  };
}

function buildInsightBullets(idx, stats) {
  const bullets = [];
  const slopeNum = parseFloat(stats.slope);
  const dPct = parseFloat(stats.deltaPct);
  const stdNum = parseFloat(stats.std);

  bullets.push(slopeNum > 0.5
    ? `Steady improvement detected — trend slope of <strong>+${stats.slope}/month</strong> over the period.`
    : slopeNum < -0.5
      ? `Declining trajectory — losing about <strong>${Math.abs(slopeNum).toFixed(2)} points/month</strong>; attention recommended.`
      : `Performance is broadly stable (slope ≈ 0); minor fluctuations only.`);

  bullets.push(stdNum < 3
    ? `Low volatility (σ = ${stats.std}) suggests reliable, well-managed conditions.`
    : stdNum < 6
      ? `Moderate volatility (σ = ${stats.std}); some external drivers are influencing the index.`
      : `High volatility (σ = ${stats.std}); investigate seasonal or event-driven anomalies.`);

  bullets.push(idx.score >= 81
    ? `Currently in the <strong>Normal</strong> band — sustain through ongoing investment in ${idx.category.toLowerCase()}.`
    : idx.score >= 61
      ? `In the <strong>Advisory</strong> band — targeted interventions can restore a Normal score.`
      : idx.score >= 41
        ? `<strong>Warning</strong> — prioritize the lowest-weight components for quickest gains.`
        : idx.score >= 21
          ? `<strong>High alert</strong> — recommend escalation to policy review and a dedicated task force.`
          : `<strong>Critical alert</strong> — initiate immediate response and executive oversight.`);

  bullets.push(dPct >= 3
    ? `Net 6-month change of <strong>+${stats.deltaPct}%</strong> indicates current strategies are working.`
    : dPct <= -3
      ? `Net 6-month change of <strong>${stats.deltaPct}%</strong> — recent corrective actions have not yet reversed the trend.`
      : `Net 6-month change of <strong>${stats.deltaPct}%</strong> — broadly flat; consider revisiting targets.`);

  return bullets;
}

// Wire trend insights modal events + opener button
(function wireTrendInsights() {
  document.addEventListener('click', (e) => {
    if (e.target.matches('[data-close-trends]')) closeTrendInsights();
    if (e.target.matches('#trendInsightsBtn')) {
      const data = appState.healthData;
      if (data) openTrendInsights(data.indices, null);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeTrendInsights();
  });
})();

function updateLoadingState(isLoading) {
  const scoreEl = document.getElementById('overallScore');
  const statusEl = document.getElementById('scoreStatus');
  
  if (isLoading) {
    if (scoreEl) scoreEl.innerHTML = '<div class="loading"></div>';
    if (statusEl) statusEl.textContent = 'Loading data...';
  }
}

// ============================================================
// DEVICE GPS DEFAULT LOCATION
// ============================================================
// On dashboard entry the device GPS is the default location. If location
// is off, denied or unavailable, a banner says so plainly and offers a
// retry — the dashboard never silently treats the default area as the
// device location.
let gpsLocationAttempted = false;

function requestDeviceLocation() {
  if (gpsLocationAttempted) return;
  gpsLocationAttempted = true;
  if (!('geolocation' in navigator)) {
    showGpsBanner('Device location is not available in this browser.');
    return;
  }
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const lat = pos.coords.latitude;
      const lng = pos.coords.longitude;
      hideGpsBanner();
      try {
        const r = await reverseGeocode(lat, lng);
        setLocation(lat, lng, formatPlaceName(r.address, r.display_name));
      } catch (_) {
        setLocation(lat, lng, `Device location (${lat.toFixed(4)}, ${lng.toFixed(4)})`);
      }
      setLocStatus('✔ Using your device location.', 'success');
    },
    (err) => {
      const reason = err.code === 1
        ? 'Location permission was denied.'
        : err.code === 2
          ? 'Device location is unavailable.'
          : 'The location request timed out.';
      showGpsBanner(reason + ' Turn location on to use your device GPS, or pick a place below.');
    },
    { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
  );
}

function showGpsBanner(message) {
  const banner = document.getElementById('lxGpsBanner');
  const text = document.getElementById('lxGpsBannerText');
  if (!banner) return;
  if (text) text.textContent = message + ' The dashboard is showing the default area until you choose a location.';
  banner.classList.remove('hidden');
}

function hideGpsBanner() {
  const banner = document.getElementById('lxGpsBanner');
  if (banner) banner.classList.add('hidden');
}

(function wireGpsBanner() {
  document.addEventListener('DOMContentLoaded', bindGpsBanner);
  if (document.readyState !== 'loading') bindGpsBanner();
  function bindGpsBanner() {
    const retry = document.getElementById('lxGpsRetryBtn');
    if (retry && !retry.dataset.bound) {
      retry.dataset.bound = '1';
      retry.addEventListener('click', () => { gpsLocationAttempted = false; requestDeviceLocation(); });
    }
    const choose = document.getElementById('lxGpsChoosePlaceBtn');
    if (choose && !choose.dataset.bound) {
      choose.dataset.bound = '1';
      choose.addEventListener('click', () => toggleLocationPanel(true));
    }
    const dismiss = document.getElementById('lxGpsDismissBtn');
    if (dismiss && !dismiss.dataset.bound) {
      dismiss.dataset.bound = '1';
      dismiss.addEventListener('click', hideGpsBanner);
    }
  }
})();

// ============================================================
// LOCATION CHANGE — inline panel with geocoding
// ============================================================
// Uses OpenStreetMap Nominatim (free, no API key, same place data
// as Google Maps geocoding). To switch to Google Maps Geocoding,
// replace forwardGeocode() / reverseGeocode() with the Google calls
// using your API key.

const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org';

async function forwardGeocode(query) {
  const url = `${NOMINATIM_BASE}/search?format=json&addressdetails=1&limit=5&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
  if (!res.ok) throw new Error(`Geocoding failed (${res.status})`);
  return res.json(); // array of { lat, lon, display_name, address, ... }
}

async function reverseGeocode(lat, lng) {
  const url = `${NOMINATIM_BASE}/reverse?format=json&addressdetails=1&lat=${lat}&lon=${lng}&zoom=12`;
  const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
  if (!res.ok) throw new Error(`Reverse geocoding failed (${res.status})`);
  return res.json(); // { display_name, address, ... }
}

function formatPlaceName(addressObj, fallbackDisplay) {
  if (!addressObj) return fallbackDisplay || 'Unknown location';
  const a = addressObj;
  const city    = a.city || a.town || a.village || a.municipality || a.suburb || a.county;
  const region  = a.state || a.region;
  const country = a.country;
  return [city, region, country].filter(Boolean).join(', ') || fallbackDisplay || 'Unknown location';
}

function setLocation(lat, lng, displayName) {
  appState.currentLocation.lat = parseFloat(lat);
  appState.currentLocation.lng = parseFloat(lng);
  appState.currentLocation.name = displayName;

  // Clear any previous model history before requesting the canonical location.
  historicalSeries = null;
  historicalCompSeries = null;
  historicalCompTimestamps = {};
  currentReport = null;
  trendsIndexSelected = null;
  trendsCompSelected = null;
  renderTrendsSection(null);
  renderDashboardUnavailable(true); // clear stale Overall/HWI cards for the new place

  const label = document.getElementById('currentLocation');
  if (label) {
    label.textContent = `${displayName} (${appState.currentLocation.lat.toFixed(4)}°, ${appState.currentLocation.lng.toFixed(4)}°)`;
  }
  window.dispatchEvent(new CustomEvent('cortex:place-selected', {
    detail: { ...appState.currentLocation }
  }));
}

function setLocStatus(msg, type = 'info') {
  const el = document.getElementById('locStatus');
  if (!el) return;
  el.textContent = msg || '';
  el.className = `loc-status ${type}` + (msg ? '' : ' empty');
}

function toggleLocationPanel(forceOpen) {
  const panel = document.getElementById('locationPanel');
  const btn = document.getElementById('changeLocationBtn');
  if (!panel || !btn) return;
  const open = typeof forceOpen === 'boolean' ? forceOpen : panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !open);
  panel.setAttribute('aria-hidden', open ? 'false' : 'true');
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  btn.textContent = open ? 'Close' : 'Change Location';
  if (open) {
    setLocStatus('');
    const inp = document.getElementById('placeSearchInput');
    if (inp) setTimeout(() => inp.focus(), 60);
  }
}

function switchLocTab(tabName) {
  document.querySelectorAll('.loc-tab').forEach(t => {
    const active = t.dataset.locTab === tabName;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('.loc-pane').forEach(p => {
    p.classList.toggle('active', p.dataset.pane === tabName);
  });
  setLocStatus('');
  document.getElementById('placeSuggestions')?.classList.add('hidden');
}

// ---- Place name search ----
async function handlePlaceSearch(query) {
  const q = (query ?? document.getElementById('placeSearchInput').value).trim();
  if (q.length < 2) {
    setLocStatus('Please enter at least 2 characters.', 'warn');
    return;
  }
  setLocStatus('Searching…', 'info');
  try {
    const results = await forwardGeocode(q);
    if (!results.length) {
      setLocStatus('No matching place found. Try a different name.', 'warn');
      document.getElementById('placeSuggestions').classList.add('hidden');
      return;
    }
    if (results.length === 1) {
      applyGeocodeResult(results[0]);
    } else {
      renderSuggestions(results);
      setLocStatus(`Found ${results.length} matches — pick one:`, 'info');
    }
  } catch (err) {
    console.error(err);
    setLocStatus('Search failed. Check your internet connection.', 'error');
  }
}

function applyGeocodeResult(r) {
  const name = formatPlaceName(r.address, r.display_name);
  setLocation(r.lat, r.lon, name);
  setLocStatus(`✔ Location set to ${name}`, 'success');
  document.getElementById('placeSuggestions').classList.add('hidden');
  setTimeout(() => toggleLocationPanel(false), 900);
}

function renderSuggestions(results) {
  const container = document.getElementById('placeSuggestions');
  container.innerHTML = results.map((r, i) => `
    <button class="loc-suggestion" data-i="${i}">
      <span class="s-name">${formatPlaceName(r.address, r.display_name)}</span>
      <span class="s-coords">${parseFloat(r.lat).toFixed(3)}°, ${parseFloat(r.lon).toFixed(3)}°</span>
    </button>`).join('');
  container.classList.remove('hidden');
  container.querySelectorAll('.loc-suggestion').forEach((btn, i) => {
    btn.addEventListener('click', () => applyGeocodeResult(results[i]));
  });
}

// Debounced live suggestions while typing
let placeDebounce = null;
function handlePlaceInput(e) {
  const q = e.target.value.trim();
  clearTimeout(placeDebounce);
  if (q.length < 3) {
    document.getElementById('placeSuggestions').classList.add('hidden');
    return;
  }
  placeDebounce = setTimeout(async () => {
    try {
      const results = await forwardGeocode(q);
      if (results.length) renderSuggestions(results.slice(0, 5));
      else document.getElementById('placeSuggestions').classList.add('hidden');
    } catch (_) { /* silent for live typing */ }
  }, 350);
}

// ---- Coordinates ----
async function handleCoordsApply() {
  const lat = parseFloat(document.getElementById('coordLatInput').value);
  const lng = parseFloat(document.getElementById('coordLngInput').value);
  if (Number.isNaN(lat) || Number.isNaN(lng)) {
    setLocStatus('Please enter valid numeric latitude and longitude.', 'warn');
    return;
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    setLocStatus('Latitude must be -90 to 90 and longitude -180 to 180.', 'warn');
    return;
  }
  setLocStatus('Resolving place name…', 'info');
  try {
    const r = await reverseGeocode(lat, lng);
    const name = formatPlaceName(r.address, r.display_name);
    setLocation(lat, lng, name);
    setLocStatus(`✔ Location set to ${name}`, 'success');
    setTimeout(() => toggleLocationPanel(false), 900);
  } catch (err) {
    console.error(err);
    // Still apply, but with generic name
    setLocation(lat, lng, `Location (${lat.toFixed(4)}, ${lng.toFixed(4)})`);
    setLocStatus('Coordinates applied, but reverse geocoding failed.', 'warn');
  }
}

// ---- Wire-up (runs once) ----
(function wireLocationUI() {
  document.addEventListener('DOMContentLoaded', bind);
  if (document.readyState !== 'loading') bind();

  function bind() {
    const btn = document.getElementById('changeLocationBtn');
    if (btn && !btn.dataset.bound) {
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => toggleLocationPanel());
    }

    document.querySelectorAll('.loc-tab').forEach(t => {
      if (t.dataset.bound) return;
      t.dataset.bound = '1';
      t.addEventListener('click', () => switchLocTab(t.dataset.locTab));
    });

    const placeBtn  = document.getElementById('placeSearchBtn');
    const placeInp  = document.getElementById('placeSearchInput');
    const latInp    = document.getElementById('coordLatInput');
    const lngInp    = document.getElementById('coordLngInput');
    const applyBtn  = document.getElementById('coordApplyBtn');

    if (placeBtn && !placeBtn.dataset.bound) {
      placeBtn.dataset.bound = '1';
      placeBtn.addEventListener('click', () => handlePlaceSearch());
    }
    if (placeInp && !placeInp.dataset.bound) {
      placeInp.dataset.bound = '1';
      placeInp.addEventListener('input', handlePlaceInput);
      placeInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') handlePlaceSearch(); });
    }
    if (applyBtn && !applyBtn.dataset.bound) {
      applyBtn.dataset.bound = '1';
      applyBtn.addEventListener('click', handleCoordsApply);
    }
    [latInp, lngInp].forEach(inp => {
      if (inp && !inp.dataset.bound) {
        inp.dataset.bound = '1';
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') handleCoordsApply(); });
      }
    });
  }
})();


/* ---- Live natural-language report, inside the index tabs ----
 * Reference presentation (rakatashraf.github.io/lupus-cortexdata):
 * per-index detail modal with tabs — overview summary tiles, then
 * Components / Data Sources / Technology / Formula, and planner-style
 * Overview / Action Plans / Stakeholders / Analysis. Here the live
 * report lives in each index's own tabs (Analysis Report, Suggestions,
 * Warnings, Planning, Case Study); the HWI tab carries the overall
 * summary + stakeholder master plan. Nothing is rendered on the
 * dashboard itself, and no JSON is shown to the user. The report is
 * searched fresh on every analysis and held only in memory. */
/* Perf (2026-12-23): previously one upfront fetch searched all 9 indices
 * (+9 case studies + plan) before any tab could render (~25 s). Now the
 * score-only skeleton below renders instantly from the model report the
 * browser already holds, and each index searches live only when one of
 * its live tabs is first opened this run (backend only_index mode,
 * providers raced in parallel). Nothing is cached across analyses: a new
 * analysis resets every key to idle, so re-opening a tab searches again. */
let liveReportSeq = 0;
let liveReportData = null;   // merged skeleton + fetched sections/cases/plan
let liveKeyState = {};       // index key|'HWI' -> idle|loading|ready|error
let liveKeyError = {};

function liveSkeletonSection(key, idx, place) {
  const detail = idx?.detail || {};
  const scored = (detail.components || []).filter(c => c && c.score != null)
    .slice().sort((a, b) => a.score - b.score);
  const worst = scored[0] || null, best = scored[scored.length - 1] || null;
  const label = idx?.label || idx?.status || 'Unavailable';
  let narrative = `${key} at ${place} scores ${idx?.score ?? '—'}/100 (${label}).`;
  if (best && worst && best !== worst)
    narrative += ` The strongest component is ${best.name} (${best.score}/100); the bottleneck is ${worst.name} (${worst.score}/100), so improvement effort belongs there first.`;
  return {
    index: key, name: idx?.name, score: idx?.score, label,
    components: scored, best, worst, narrative,
    warnings: (detail.warnings || []).map(w => w?.message).filter(Boolean),
    suggestions: Object.values(detail.interventions || {}).flat().filter(Boolean).slice(0, 4),
    search: null, skeleton: true,
  };
}

function resetLiveReportForAnalysis(report) {
  liveReportSeq += 1;
  liveKeyState = {}; liveKeyError = {};
  document.getElementById('liveReportSection')?.remove(); // old dashboard block
  const place = report?.location?.name || 'the selected place';
  const sections = Object.entries(report?.indices || {})
    .filter(([, v]) => v && Number.isFinite(Number(v.score)))
    .map(([k, v]) => liveSkeletonSection(k, v, place));
  const ranked = sections.slice().sort((a, b) => a.score - b.score);
  const weakest = ranked.slice(0, 3), strongest = ranked.slice(-3);
  const hwi = report?.hwi || {};
  const stakeholders = [['Government authorities', 'Short-term (0-12 months)'],
    ['Government authorities', 'Long-term (1-5+ years)'],
    ['Industries & operators', 'Short-term (0-12 months)'],
    ['Industries & operators', 'Long-term (1-5+ years)'],
    ['Individuals & citizens', 'Short-term (0-12 months)'],
    ['Individuals & citizens', 'Long-term (1-5+ years)']].map(([who, horizon], i) => {
      const f = weakest.length ? weakest[i % weakest.length] : null;
      return { stakeholder: who, horizon,
        what: f ? `Address ${f.index} (${f.score}/100), bottleneck ${f.worst?.name || ''}` : 'Maintain current performance',
        how: f?.suggestions?.[0] || 'See index-wise suggestions and cited live sources.' };
    });
  liveReportData = {
    place, hwi: { score: hwi.score, label: hwi.label,
      weight_coverage_pct: hwi.weight_coverage_pct, missing_indices: hwi.missing_indices },
    overall: { score: report?.overall?.score ?? report?.overall_score, label: report?.overall?.label,
      weight_coverage_pct: report?.overall?.weight_coverage_pct, missing_indices: report?.overall?.missing_indices },
    summary: `${place} scores Overall ${report?.overall?.score ?? report?.overall_score ?? '—'}/100 (all 9 indices) and HWI ${hwi.score ?? '—'}/100 (${hwi.label || ''}, 6 wellbeing indices). Weakest: ${weakest.map(x => `${x.index} ${x.score}`).join(', ')}. Strongest: ${strongest.map(x => `${x.index} ${x.score}`).join(', ')}. Every external claim below was searched live for this run and cited; re-running searches again and may surface different sources.`,
    index_by_index: sections, global_case_studies: [],
    master_plan: { stakeholders, search: null },
    method: 'Randomised live web search per index, on demand when its tab opens; nothing cached.',
  };
  refreshOpenIndexTab();
}

function liveStateForCurrentIndex() {
  return liveKeyState[currentIndexDetail?.key] || 'idle';
}

async function ensureLiveIndex(key) {
  if (!key || !liveReportData) return;
  if (liveKeyState[key] === 'loading' || liveKeyState[key] === 'ready') return;
  const seq = liveReportSeq;
  liveKeyState[key] = 'loading'; liveKeyError[key] = '';
  try {
    const live = await window.CortexAnalysis.fetchLiveReport(key);
    if (seq !== liveReportSeq) return; // superseded by a newer analysis
    for (const sec of live.index_by_index || []) {
      const i = liveReportData.index_by_index.findIndex(x => x.index === sec.index);
      if (i >= 0) liveReportData.index_by_index[i] = sec; else liveReportData.index_by_index.push(sec);
    }
    for (const cs of live.global_case_studies || []) {
      const i = liveReportData.global_case_studies.findIndex(x => x.index === cs.index);
      if (i >= 0) liveReportData.global_case_studies[i] = cs; else liveReportData.global_case_studies.push(cs);
    }
    if (live.master_plan) liveReportData.master_plan = live.master_plan;
    if (live.summary) liveReportData.summary = live.summary;
    if (live.method) liveReportData.method = live.method;
    liveKeyState[key] = 'ready';
  } catch (e) {
    if (seq !== liveReportSeq) return;
    liveKeyState[key] = 'error'; liveKeyError[key] = e.message;
  }
  refreshOpenIndexTab();
}

function refreshOpenIndexTab() {
  const modal = document.getElementById('indexDetailModal');
  if (!modal || modal.classList.contains('hidden') || !currentIndexDetail) return;
  const active = document.querySelector('.index-tab.active')?.dataset.tab;
  if (['analysis', 'planning', 'caseStudy', 'suggestions', 'warnings'].includes(active)) switchIndexTab(active);
}

function ensureIndexReportTabs() {
  const first = document.querySelector('.index-tab');
  if (!first || document.querySelector('.index-tab[data-tab="analysis"]')) return;
  const bar = first.parentElement;
  [['analysis', 'Analysis Report'], ['planning', 'Planning'], ['caseStudy', 'Case Study']]
    .forEach(([tab, label]) => {
      const b = document.createElement('button');
      b.className = 'index-tab'; b.dataset.tab = tab; b.type = 'button';
      b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', 'false');
      b.textContent = label; bar.appendChild(b);
    });
}

function liveSectionForCurrentIndex() {
  const key = currentIndexDetail?.key;
  if (!key || key === 'HWI' || key === 'OVERALL' || !liveReportData) return null;
  return (liveReportData.index_by_index || []).find(s => s.index === key) || null;
}
function liveCaseForCurrentIndex() {
  const key = currentIndexDetail?.key;
  if (!key || !liveReportData) return null;
  return (liveReportData.global_case_studies || []).find(c => c.index === key) || null;
}
function liveReportLoadingHtml(title) {
  if (liveStateForCurrentIndex() === 'error')
    return `<h3 class="tab-heading">${title}</h3><p class="tab-sub">The live search could not be completed (${escapeDashboardText(liveKeyError[currentIndexDetail?.key] || '')}). Scores are unaffected — re-run the analysis and this tab will search the internet again, fresh.</p>`;
  return `<h3 class="tab-heading">${title}</h3><p class="tab-sub">Searching the internet live for this place and these scores — fresh sources every run, nothing cached. This tab fills in as soon as the search returns…</p>`;
}
function liveSourcesHtml(sec) {
  const esc = escapeDashboardText;
  const results = sec?.search?.results || [];
  if (!results.length) {
    if (liveStateForCurrentIndex() === 'loading' || liveStateForCurrentIndex() === 'idle')
      return '<p class="tab-sub">Searching the internet live for this index — fresh sources every run, nothing cached. Evidence and sources fill in here in a few seconds…</p>';
    if (liveStateForCurrentIndex() === 'error')
      return `<p class="tab-sub">The live search could not be completed (${escapeDashboardText(liveKeyError[currentIndexDetail?.key] || '')}); the score-based content above stands. Re-run the analysis to search again.</p>`;
    return '<p class="tab-sub">No live source returned for this index in this run; nothing has been invented to fill the gap.</p>';
  }
  return `<h4 class="sub-heading">Sources searched live for this run</h4>
    <p class="tab-sub">Query: “${esc(sec.search.query || '')}”</p>
    <ul class="insight-list">${results.map(r => `<li><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a> (${esc(r.provider)})</li>`).join('')}</ul>`;
}

function renderIndexAnalysisTab() {
  const key = currentIndexDetail?.key;
  if (!liveReportData && liveStateForCurrentIndex() !== 'idle') return liveReportLoadingHtml('Analysis Report');
  if (!liveReportData) return '<h3 class="tab-heading">Analysis Report</h3><p class="tab-sub">Run an analysis first — this tab then writes the natural-language report for this index from a fresh live internet search.</p>';
  const esc = escapeDashboardText;
  if (key === 'HWI' || key === 'OVERALL') {
    const h = (key === 'HWI' ? liveReportData.hwi : liveReportData.overall) || {};
    const ranked = [...(liveReportData.index_by_index || [])].filter(s => s.score != null).sort((a, b) => a.score - b.score);
    return `<h3 class="tab-heading">${key === 'HWI' ? 'Human Wellbeing Index Analysis (6 wellbeing indices)' : 'Overall Analysis (all 9 indices)'}</h3>
      <p>${esc(liveReportData.summary)}</p>
      <p>The ${key === 'HWI' ? 'HWI' : 'overall'} score is <strong>${h.score ?? '—'}/100 (${esc(h.label || '')})</strong>${h.weight_coverage_pct != null ? `, calculated from ${h.weight_coverage_pct}% of the index weight${h.missing_indices?.length ? ' — ' + h.missing_indices.join(', ') + ' unavailable and excluded, with the remaining weights renormalised' : ''}` : ''}.</p>
      ${ranked.length ? `<p>Attention belongs first to ${ranked.slice(0, 3).map(s => `<strong>${esc(s.index)}</strong> (${s.score}/100)`).join(', ')}; the strongest ground is ${ranked.slice(-3).map(s => `<strong>${esc(s.index)}</strong> (${s.score}/100)`).join(', ')}. Open each index tab for its own analysis, warnings, suggestions, planning and case study.</p>` : ''}
      <p class="tab-sub">${esc(liveReportData.method)}</p>`;
  }
  const sec = liveSectionForCurrentIndex();
  if (!sec) return '<h3 class="tab-heading">Analysis Report</h3><p class="tab-sub">This index was not part of the latest live report. Re-run the analysis to search again.</p>';
  return `<h3 class="tab-heading">Analysis Report — ${esc(sec.index)} ${esc(sec.name || '')}</h3>
    <p>${esc(sec.narrative)}</p>
    ${sec.best && sec.worst ? `<p>In short: <strong>${esc(sec.best.name)}</strong> is carrying this index at ${sec.best.score}/100, while <strong>${esc(sec.worst.name)}</strong> at ${sec.worst.score}/100 is holding it back. Closing that gap is where the next points come from.</p>` : ''}
    ${sec.warnings?.length ? `<h4 class="sub-heading">Warnings</h4><ul class="insight-list">${sec.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
    ${sec.suggestions?.length ? `<h4 class="sub-heading">Suggestions</h4><ul class="insight-list">${sec.suggestions.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    ${liveSourcesHtml(sec)}`;
}

function renderIndexPlanningTab() {
  const key = currentIndexDetail?.key;
  if (!liveReportData && liveStateForCurrentIndex() !== 'idle') return liveReportLoadingHtml('Planning');
  if (!liveReportData) return '<h3 class="tab-heading">Planning</h3><p class="tab-sub">Run an analysis first — planning for this index is written from that run\'s scores and a fresh live search.</p>';
  const esc = escapeDashboardText;
  if (key === 'HWI' || key === 'OVERALL') {
    const rows = (liveReportData.master_plan?.stakeholders || []).map(r =>
      `<tr><td>${esc(r.stakeholder)}</td><td>${esc(r.horizon)}</td><td>${esc(r.what)}</td><td>${esc(r.how)}</td></tr>`).join('');
    const src = liveReportData.master_plan?.search?.results || [];
    return `<h3 class="tab-heading">Overall Strategic Master Plan</h3>
      <p>${esc(liveReportData.summary)}</p>
      <div class="detail-table-wrap"><table class="detail-table">
        <thead><tr><th>Stakeholder</th><th>Horizon</th><th>What to do</th><th>How</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      ${src.length ? `<h4 class="sub-heading">Sources searched live for this run</h4><ul class="insight-list">${src.map(r => `<li><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a> (${esc(r.provider)})</li>`).join('')}</ul>`
        : '<p class="tab-sub">Searching the internet live for this plan — sources fill in here in a few seconds…</p>'}`;
  }
  const sec = liveSectionForCurrentIndex();
  const cs = liveCaseForCurrentIndex();
  if (!sec) return '<h3 class="tab-heading">Planning</h3><p class="tab-sub">This index was not part of the latest live report. Re-run the analysis to search again.</p>';
  const sug = sec.suggestions || [];
  return `<h3 class="tab-heading">Planning — ${esc(sec.index)}</h3>
    <p>${esc(sec.index)} stands at ${sec.score ?? '—'}/100 (${esc(sec.label || '')})${sec.worst ? `, held back most by ${esc(sec.worst.name)} (${sec.worst.score}/100)` : ''}. The plan below is sequenced for this place from this run's evidence.</p>
    <h4 class="sub-heading">Immediate actions</h4>
    <ul class="insight-list">${(sug.slice(0, 2).length ? sug.slice(0, 2) : ['Verify the bottleneck on the ground with residents and service providers before committing capital.']).map(x => `<li>${esc(x)}</li>`).join('')}</ul>
    <h4 class="sub-heading">Short-term plan</h4>
    <ul class="insight-list">${(sug.slice(2).length ? sug.slice(2) : sug.slice(0, 1)).map(x => `<li>${esc(x)}</li>`).join('') || '<li>Re-measure after the immediate actions and compare against this baseline.</li>'}</ul>
    <h4 class="sub-heading">Long-term direction</h4>
    <p>${cs?.how_planned ? esc(cs.how_planned) : `Keep ${esc(sec.index)} on the municipal monitoring cycle, re-running this analysis each season so progress is measured against the same baseline.`}</p>
    ${liveSourcesHtml(sec)}`;
}

function renderIndexCaseStudyTab() {
  const key = currentIndexDetail?.key;
  if (!liveReportData && liveStateForCurrentIndex() !== 'idle') return liveReportLoadingHtml('Case Study');
  if (!liveReportData) return '<h3 class="tab-heading">Case Study</h3><p class="tab-sub">Run an analysis first — a global case study matched to this index is searched live at that moment.</p>';
  const esc = escapeDashboardText;
  if (key === 'HWI' || key === 'OVERALL') {
    const cases = liveReportData.global_case_studies || [];
    return `<h3 class="tab-heading">Global Case Studies — Overview</h3>
      <p>Each index's case study is searched live when you open that index's Case Study tab — fresh every run, nothing cached.${cases.length ? ' Matched so far this run:' : ''}</p>
      <ul class="insight-list">${cases.map(c => `<li><strong>${esc(c.index)}</strong>${c.matched_bottleneck ? ' (' + esc(c.matched_bottleneck) + ')' : ''}: ${c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.title)}</a> (${esc(c.provider)})` : esc(c.note || 'No live source this run.')}</li>`).join('')}</ul>`;
  }
  const c = liveCaseForCurrentIndex();
  if (!c) {
    const sec = liveSectionForCurrentIndex();
    if (liveStateForCurrentIndex() === 'error') return liveReportLoadingHtml('Case Study');
    return `<h3 class="tab-heading">Case Study — ${esc(key)}</h3><p class="tab-sub">Searching the internet live for a global case study matched to this index${sec?.worst ? ` and its bottleneck, ${esc(sec.worst.name)} (${sec.worst.score}/100)` : ''} — fresh every run, nothing cached. It fills in here in a few seconds…</p>`;
  }
  if (!c.url) return `<h3 class="tab-heading">Case Study — ${esc(c.index)}</h3><p>${esc(c.note || 'No relevant live source returned this run; no case study invented.')}</p>`;
  return `<h3 class="tab-heading">Case Study — ${esc(c.index)}${c.matched_bottleneck ? ' · ' + esc(c.matched_bottleneck) : ''}</h3>
    <p><strong>${esc(c.title)}</strong> — found by live search for this run and matched to this index's bottleneck.</p>
    <p><strong>The exact problem:</strong> ${esc(c.exact_problem)}</p>
    <p><strong>How they detected it:</strong> ${esc(c.how_detected)}</p>
    <p><strong>How they planned to solve it:</strong> ${esc(c.how_planned)}</p>
    <p><strong>Planning timeline:</strong> ${esc(c.timeline)}</p>
    <p><strong>Measurable result:</strong> ${esc(c.measurable_result)}</p>
    <p class="tab-sub">Source: <a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.title)}</a> (${esc(c.provider)}, searched live)</p>`;
}
