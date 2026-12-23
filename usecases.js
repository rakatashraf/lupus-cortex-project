// Use Cases / Scenario Lab v2 — audience-friendly guided scenarios.
//
// Flow: pick a use-case card (grouped by audience) or build your own
// from theme chips + a size slider, check/edit the plain-language
// scenario text, then analyse. The backend owns every number: this
// file only collects intent and renders the baseline-vs-scenario
// comparison it returns. Contract unchanged:
//   CortexAnalysis.request({lat, lon, lng, name},
//     {scenario: {mode:'scenario', baseline_analysis_id, changes:{},
//                 description, requested_location_name}})
// Results are assumption-based planning estimates. No costs, no
// timelines and no stakeholders are invented anywhere in this UI.
(function () {
  'use strict';
  const byId = id => document.getElementById(id);
  const escapeHtml = v => String(v ?? '').replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmt = v => (v === null || v === undefined || !Number.isFinite(Number(v))
    ? 'Unavailable' : Number(v).toFixed(1));
  const signed = v => (v === null || v === undefined || !Number.isFinite(Number(v))
    ? '—' : `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(1)}`);
  const clampPct = v => Math.max(0, Math.min(100, Number(v) || 0));

  // The 12 themes the backend scenario rules understand. `phrase`
  // wording deliberately contains the backend keyword and the size,
  // so the composed text parses exactly as shown to the user.
  const THEMES = [
    { id: 'green_space', label: 'Green space & trees', phrase: s => `Increase green space by ${s}% and plant trees` },
    { id: 'emission_reduction', label: 'Cleaner air / fewer emissions', phrase: s => `Reduce industrial emissions by ${s}%` },
    { id: 'traffic_reduction', label: 'Less traffic', phrase: s => `Reduce traffic by ${s}%` },
    { id: 'public_transport', label: 'Public transport', phrase: s => `Improve public transport by ${s}%` },
    { id: 'road_improvement', label: 'Roads, footpaths & cycle lanes', phrase: s => `Deliver road improvement, footpath and cycle lane upgrades by ${s}%` },
    { id: 'healthcare', label: 'Healthcare access', phrase: s => `Build a new hospital and expand healthcare by ${s}%` },
    { id: 'flood_protection', label: 'Flood protection & drainage', phrase: s => `Improve flood protection and drainage by ${s}%` },
    { id: 'water_sanitation', label: 'Water & sanitation', phrase: s => `Improve water supply and sanitation by ${s}%` },
    { id: 'cooling', label: 'Shade & cooling', phrase: s => `Expand shade and cooling centre provision by ${s}%` },
    { id: 'waste_management', label: 'Waste & recycling', phrase: s => `Upgrade waste management and recycling by ${s}%` },
    { id: 'housing_upgrade', label: 'Housing upgrade', phrase: s => `Deliver housing upgrade and affordable housing by ${s}%` },
    { id: 'disaster_preparedness', label: 'Disaster preparedness', phrase: s => `Strengthen disaster preparedness and early warning by ${s}%` },
  ];
  const themeById = id => THEMES.find(t => t.id === id);
  const themeLabel = id => themeById(id)?.label || String(id || '').replace(/_/g, ' ');

  const AUDIENCES = [
    { id: 'planners', label: 'Urban planners' },
    { id: 'government', label: 'Policymakers / Government' },
    { id: 'community', label: 'Community / NGO' },
    { id: 'industry', label: 'Industry' },
  ];

  // Each card fills the guided builder: themes + size + scenario text.
  // Cards ask a decision question; they promise no outcome, cost or date.
  const USE_CASES = [
    { audience: 'planners', title: 'A greener, cooler neighbourhood',
      question: 'What if this area had more parks, trees and shade?',
      helps: 'Helps decide where green and cooling investment matters most.',
      themes: ['green_space', 'cooling'], size: 20 },
    { audience: 'planners', title: 'Easier daily travel',
      question: 'What if buses, footpaths and cycle lanes worked better here?',
      helps: 'Helps decide how people move around the area day to day.',
      themes: ['public_transport', 'road_improvement'], size: 25 },
    { audience: 'planners', title: 'Streets that handle heavy rain',
      question: 'What if drainage and flood protection were stronger here?',
      helps: 'Helps decide flood and water priorities for this place.',
      themes: ['flood_protection', 'water_sanitation'], size: 30 },

    { audience: 'government', title: 'Cleaner air for the city',
      question: 'What if emissions and traffic both came down?',
      helps: 'Helps decide air-quality policy levers and their combined effect.',
      themes: ['emission_reduction', 'traffic_reduction'], size: 30 },
    { audience: 'government', title: 'Healthcare people can reach',
      question: 'What if care were closer and transport to it easier?',
      helps: 'Helps decide health-access priorities for underserved areas.',
      themes: ['healthcare', 'public_transport'], size: 25 },
    { audience: 'government', title: 'Safer, better housing',
      question: 'What if housing improved and warnings came earlier?',
      helps: 'Helps decide settlement-upgrade and preparedness priorities.',
      themes: ['housing_upgrade', 'disaster_preparedness'], size: 25 },

    { audience: 'community', title: 'Cool places to gather',
      question: 'What if our community had more shade and green space?',
      helps: 'Helps a community argue for shade, trees and shared green space.',
      themes: ['cooling', 'green_space'], size: 20 },
    { audience: 'community', title: 'Clean water, clean streets',
      question: 'What if water, sanitation and waste collection improved?',
      helps: 'Helps a community or NGO set basic-services priorities.',
      themes: ['water_sanitation', 'waste_management'], size: 25 },
    { audience: 'community', title: 'Ready when disaster strikes',
      question: 'What if warnings, shelters and nearby care were stronger?',
      helps: 'Helps a community plan preparedness before an emergency.',
      themes: ['disaster_preparedness', 'healthcare'], size: 25 },

    { audience: 'industry', title: 'A cleaner factory footprint',
      question: 'What if our emissions and waste both came down?',
      helps: 'Helps industry see the local wellbeing effect of cleaner operations.',
      themes: ['emission_reduction', 'waste_management'], size: 30 },
    { audience: 'industry', title: 'A greener industrial estate',
      question: 'What if the estate around us were greener and cooler?',
      helps: 'Helps industry weigh green buffers and shade around a site.',
      themes: ['green_space', 'cooling'], size: 20 },
    { audience: 'industry', title: 'Workers can get here easily',
      question: 'What if transport improved and traffic eased?',
      helps: 'Helps industry judge access for workers and deliveries.',
      themes: ['public_transport', 'traffic_reduction'], size: 20 },
  ];

  const state = { themes: new Set(), size: 20, lastComposed: '', activeCard: null };

  function composeDescription(themeIds, size) {
    const s = Math.max(1, Math.min(100, Math.round(Number(size) || 20)));
    const parts = (themeIds || []).map(id => themeById(id)?.phrase(s)).filter(Boolean);
    return parts.length ? `${parts.join('. ')}.` : '';
  }

  function buildScenarioRequest(coordinates, name, description, baseline) {
    return {
      location: { ...coordinates, lng: coordinates.lon, name },
      options: { scenario: { mode: 'scenario',
        baseline_analysis_id: baseline?.analysis_id || null,
        changes: {}, description, requested_location_name: name } },
    };
  }

  function parseCoordinates(value) {
    const values = String(value || '').split(',').map(i => Number(i.trim()));
    if (values.length !== 2 || !Number.isFinite(values[0]) || !Number.isFinite(values[1])) return null;
    const [lat, lon] = values;
    return lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 ? { lat, lon } : null;
  }

  // ---------- plain-language verdict (derived only from returned deltas)
  function verdictFor(scenario) {
    const applied = scenario?.applied_changes || [];
    const ov = scenario?.overall?.delta, hw = scenario?.hwi?.delta;
    if (!applied.length) {
      return { headline: 'No scenario change was applied',
        body: 'Nothing in the description matched a documented change, so the scores below are the baseline for this place only. Pick a use-case card or theme chips above, or reword the scenario using a supported theme.' };
    }
    if (hw === null || hw === undefined || ov === null || ov === undefined) {
      return { headline: 'Changes applied, but scores are incomplete',
        body: 'The documented changes were applied to component scores, but baseline index scores are unavailable, so no wellbeing verdict can be stated for this place.' };
    }
    const sizeWord = d => (Math.abs(d) >= 3 ? 'a clear' : Math.abs(d) >= 1 ? 'a modest'
      : Math.abs(d) > 0 ? 'a small' : 'no measurable');
    const dirWord = d => (d > 0 ? 'improvement' : d < 0 ? 'worsening' : 'change');
    let headline = hw === 0 && ov === 0
      ? 'No measurable change under these assumptions'
      : `Under these assumptions: ${sizeWord(hw)} ${dirWord(hw)} in wellbeing (HWI)`;
    let body = `Human wellbeing (HWI, 6 indices) moves ${signed(hw)} points and Overall (all 9 indices) moves ${signed(ov)} points. `
      + 'Higher is better on both scores. This is an assumption-based planning estimate, not a prediction of what will happen.';
    if ((hw === 0) !== (ov === 0) || (hw !== 0 && ov !== 0 && Math.sign(hw) !== Math.sign(ov))) {
      const outside = (scenario.indices || [])
        .filter(r => !r.in_hwi && r.delta).map(r => r.key);
      body += ` Overall and HWI differ because Overall also counts Transport (TAI), Climate Resilience (CRI) and Disaster Readiness (DRI), which HWI leaves out`
        + (outside.length ? ` — here ${outside.join(', ')} moved.` : '.');
    }
    const moved = (scenario.indices || []).filter(r => r.delta)
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    if (moved.length) {
      body += ` Biggest index move: ${moved[0].key} (${moved[0].name}) ${signed(moved[0].delta)} points.`;
    }
    return { headline, body };
  }

  // ---------- styles (scoped, injected once)
  const CSS = `
  .uc2{margin:14px 0;font-size:15px;line-height:1.45}
  .uc2 h3{margin:0 0 4px}.uc2 h4{margin:16px 0 6px}
  .uc2-sub{opacity:.85;margin:0 0 10px}
  .uc2-filters,.uc2-chips{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}
  .uc2-chip{border:1px solid var(--border,#9db4c0);background:transparent;color:inherit;
    border-radius:999px;padding:5px 12px;cursor:pointer;font:inherit;font-size:.92em}
  .uc2-chip[aria-pressed="true"]{background:#0f766e;border-color:#0f766e;color:#fff}
  .uc2-group{margin:14px 0 4px}
  .uc2-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px}
  .uc2-card{border:1px solid var(--border,#9db4c0);border-radius:12px;padding:12px;
    display:flex;flex-direction:column;gap:6px;text-align:left;background:transparent;color:inherit;font:inherit}
  .uc2-card.uc2-active{outline:2px solid #0f766e;outline-offset:1px}
  .uc2-card h5{margin:0;font-size:1.02em}.uc2-card p{margin:0}
  .uc2-card .uc2-helps{opacity:.85;font-size:.92em}
  .uc2-tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:auto}
  .uc2-tag{font-size:.78em;border:1px solid var(--border,#9db4c0);border-radius:999px;padding:1px 8px}
  .uc2-use{align-self:flex-start;background:#0f766e;color:#fff;border:0;border-radius:8px;
    padding:7px 14px;cursor:pointer;font:inherit}
  .uc2-builder{border:1px solid var(--border,#9db4c0);border-radius:12px;padding:12px;margin-top:14px}
  .uc2-size{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:8px 0}
  .uc2-size input[type=range]{flex:1;min-width:160px}
  .uc2-note{font-size:.9em;opacity:.88}
  .uc2-badge{display:inline-block;background:#fef3c7;color:#92400e;border:1px solid #f59e0b;
    border-radius:8px;padding:4px 10px;font-size:.9em;margin:6px 0}
  .uc2-verdict{border-left:4px solid #0f766e;padding:8px 12px;margin:10px 0;
    background:rgba(15,118,110,.08);border-radius:0 10px 10px 0}
  .uc2-bars{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin:10px 0}
  .uc2-agg{border:1px solid var(--border,#9db4c0);border-radius:12px;padding:12px}
  .uc2-bar-row{display:grid;grid-template-columns:74px 1fr 52px;align-items:center;gap:8px;margin:5px 0}
  .uc2-track{height:14px;border-radius:7px;background:rgba(127,150,160,.25);overflow:hidden}
  .uc2-fill{height:100%;border-radius:7px}
  .uc2-base{background:#94a3b8}.uc2-scen{background:#0f766e}
  .uc2-delta{font-weight:700}.uc2-pos{color:#0f766e}.uc2-neg{color:#b91c1c}.uc2-zero{opacity:.75}
  .uc2-tabs{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 4px}
  .uc2-table{width:100%;border-collapse:collapse}
  .uc2-table th,.uc2-table td{padding:6px 8px;border-bottom:1px solid var(--border,#cbd5e1);text-align:left;vertical-align:middle}
  .uc2-dbar{position:relative;height:12px;min-width:90px;background:rgba(127,150,160,.18);border-radius:6px}
  .uc2-dbar i{position:absolute;top:0;height:100%;border-radius:6px}
  .uc2-dbar .uc2-mid{position:absolute;left:50%;top:-2px;width:1px;height:16px;background:currentColor;opacity:.5}
  .uc2-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
  .uc2-hidden{display:none!important}`;
  function ensureStyles() {
    if (byId('uc2Styles') || !document.createElement) return;
    const style = document.createElement('style');
    style.id = 'uc2Styles'; style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------- gallery + guided builder
  function galleryHtml() {
    const filters = [{ id: 'all', label: 'All audiences' }, ...AUDIENCES]
      .map((a, i) => `<button type="button" class="uc2-chip uc2-filter" data-audience="${a.id}" aria-pressed="${i === 0}">${escapeHtml(a.label)}</button>`).join('');
    const groups = AUDIENCES.map(aud => {
      const cards = USE_CASES.map((uc, idx) => ({ uc, idx }))
        .filter(({ uc }) => uc.audience === aud.id)
        .map(({ uc, idx }) => `<article class="uc2-card" data-card="${idx}">
            <h5>${escapeHtml(uc.title)}</h5>
            <p>${escapeHtml(uc.question)}</p>
            <p class="uc2-helps">${escapeHtml(uc.helps)}</p>
            <div class="uc2-tags">${uc.themes.map(t => `<span class="uc2-tag">${escapeHtml(themeLabel(t))}</span>`).join('')}
              <span class="uc2-tag">Size ${uc.size}%</span></div>
            <button type="button" class="uc2-use" data-use="${idx}">Use this scenario</button>
          </article>`).join('');
      return `<section class="uc2-group" data-group="${aud.id}">
        <h4>${escapeHtml(aud.label)}</h4><div class="uc2-grid">${cards}</div></section>`;
    }).join('');
    const chips = THEMES.map(t =>
      `<button type="button" class="uc2-chip uc2-theme" data-theme="${t.id}" aria-pressed="false">${escapeHtml(t.label)}</button>`).join('');
    return `<div class="uc2" id="uc2Panel">
      <h3>Start from a use case</h3>
      <p class="uc2-sub">Pick a card for your audience — it fills in the guided scenario below.
        Then check the place, edit the words if you like, and analyse.
        Scores compare this place today (baseline) with the change you describe.</p>
      <div class="uc2-filters" role="group" aria-label="Filter use cases by audience">${filters}</div>
      ${groups}
      <section class="uc2-builder" aria-label="Guided scenario builder">
        <h4 style="margin-top:0">Build your own scenario</h4>
        <p class="uc2-note"><b>1.</b> Choose one or more changes:</p>
        <div class="uc2-chips" role="group" aria-label="Scenario themes">${chips}</div>
        <p class="uc2-note"><b>2.</b> How big is the change?</p>
        <div class="uc2-size">
          <label for="uc2Size">Size</label>
          <input type="range" id="uc2Size" min="5" max="60" step="5" value="20"
            aria-label="Scenario size in percent">
          <output id="uc2SizeOut" for="uc2Size"><b>20%</b></output>
          <select id="uc2SizeSelect" aria-label="Size preset">
            <option value="10">Small (10%)</option>
            <option value="20" selected>Moderate (20%)</option>
            <option value="40">Large (40%)</option>
            <option value="custom">Custom (slider)</option>
          </select>
        </div>
        <p class="uc2-note">A bigger percentage means a stronger assumed change — it is an
          assumption you choose, not a forecast. <b>3.</b> The scenario text below updates
          automatically; edit it freely, or write your own from scratch.</p>
        <p id="uc2Summary" class="uc2-note" aria-live="polite">No change selected yet.</p>
        <p id="uc2ComposeNote" class="uc2-note uc2-hidden">You edited the scenario text yourself,
          so the guided choices will not overwrite it.
          <button type="button" class="uc2-chip" id="uc2ApplyGuided">Replace with guided version</button></p>
        <button type="button" class="uc2-chip" id="uc2Clear">Clear guided choices</button>
      </section>
    </div>`;
  }

  function syncBuilder() {
    document.querySelectorAll?.('.uc2-theme').forEach(btn => {
      btn.setAttribute('aria-pressed', String(state.themes.has(btn.dataset.theme)));
    });
    const slider = byId('uc2Size'), out = byId('uc2SizeOut'), select = byId('uc2SizeSelect');
    if (slider) slider.value = String(state.size);
    if (out) out.innerHTML = `<b>${state.size}%</b>`;
    if (select) select.value = [10, 20, 40].includes(state.size) ? String(state.size) : 'custom';
    const summary = byId('uc2Summary');
    if (summary) {
      summary.textContent = state.themes.size
        ? `Selected: ${[...state.themes].map(themeLabel).join(' · ')} — size ${state.size}%.`
        : 'No change selected yet.';
    }
    document.querySelectorAll?.('.uc2-card').forEach(card => {
      card.classList.toggle('uc2-active', Number(card.dataset.card) === state.activeCard);
    });
  }

  // Auto-compose only while the text is empty or still our last composed
  // version; a hand-edited description is never silently overwritten.
  function applyGuided(force) {
    const desc = byId('usecaseDescription');
    if (!desc) return;
    const composed = composeDescription([...state.themes], state.size);
    const note = byId('uc2ComposeNote');
    if (!force && desc.value.trim() && desc.value !== state.lastComposed) {
      note?.classList.remove('uc2-hidden');
      return;
    }
    note?.classList.add('uc2-hidden');
    desc.value = composed;
    state.lastComposed = composed;
  }

  function useCard(idx) {
    const uc = USE_CASES[idx];
    if (!uc) return;
    state.themes = new Set(uc.themes);
    state.size = uc.size;
    state.activeCard = idx;
    syncBuilder();
    applyGuided(true); // explicit card click always fills the scenario
    byId('usecaseDescription')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function wirePanel(panel) {
    panel.querySelectorAll('.uc2-filter').forEach(btn => {
      btn.onclick = () => {
        panel.querySelectorAll('.uc2-filter').forEach(b =>
          b.setAttribute('aria-pressed', String(b === btn)));
        panel.querySelectorAll('.uc2-group').forEach(g =>
          g.classList.toggle('uc2-hidden',
            btn.dataset.audience !== 'all' && g.dataset.group !== btn.dataset.audience));
      };
    });
    panel.querySelectorAll('[data-use]').forEach(btn => {
      btn.onclick = () => useCard(Number(btn.dataset.use));
    });
    panel.querySelectorAll('.uc2-theme').forEach(btn => {
      btn.onclick = () => {
        const id = btn.dataset.theme;
        state.themes.has(id) ? state.themes.delete(id) : state.themes.add(id);
        state.activeCard = null;
        syncBuilder(); applyGuided(false);
      };
    });
    const slider = byId('uc2Size'), select = byId('uc2SizeSelect');
    if (slider) slider.oninput = () => {
      state.size = Number(slider.value); syncBuilder(); applyGuided(false);
    };
    if (select) select.onchange = () => {
      if (select.value !== 'custom') {
        state.size = Number(select.value); syncBuilder(); applyGuided(false);
      }
    };
    const applyBtn = byId('uc2ApplyGuided');
    if (applyBtn) applyBtn.onclick = () => applyGuided(true);
    const clearBtn = byId('uc2Clear');
    if (clearBtn) clearBtn.onclick = () => {
      state.themes.clear(); state.activeCard = null; state.size = 20;
      syncBuilder(); applyGuided(true);
    };
  }

  // Last analysed place, from the freshest source available. The
  // in-memory snapshot is empty after a page refresh, so fall back to
  // the extractor's last bundle (window, then its localStorage copy).
  const LAST_PLACE_KEY = 'lupus_cortex_last_place';
  function rememberPlace(place) {
    if (!place) return;
    try { localStorage.setItem(LAST_PLACE_KEY, JSON.stringify(place)); } catch (_) { /* ignore */ }
  }
  function lastAnalysedPlace() {
    const snap = window.CortexAnalysis?.snapshot?.() || {};
    let bundle = window.LUPUS_LAST_BUNDLE || null;
    let remembered = null;
    try {
      remembered = JSON.parse(localStorage.getItem(LAST_PLACE_KEY) || 'null');
      if (!bundle) bundle = JSON.parse(localStorage.getItem('lupus_cortex_pending_bundle') || 'null');
    } catch (_) { bundle = bundle || null; }
    const bundlePoint = bundle && (bundle.area || bundle.point || bundle.location);
    const candidates = [snap.analysis?.location, snap.request, remembered, bundlePoint];
    for (const c of candidates) {
      const lat = Number(c?.lat), lon = Number(c?.lon ?? c?.lng);
      if (Number.isFinite(lat) && lat >= -90 && lat <= 90
          && Number.isFinite(lon) && lon >= -180 && lon <= 180) {
        return { lat, lon, name: c.name || bundle?.area?.name || '' };
      }
    }
    return null;
  }

  // Prefill coordinates + name from the last analysed place. A value
  // the user typed themselves is never overwritten; a value we
  // prefilled earlier follows the newest analysed place.
  function prefillLocation() {
    const locInput = byId('usecaseLocation');
    if (!locInput) return;
    const place = lastAnalysedPlace();
    if (!place) return;
    rememberPlace(place);
    const coords = `${place.lat}, ${place.lon}`;
    if (!locInput.value.trim() || locInput.value === locInput.dataset.prefilledCoords) {
      locInput.value = coords;
      locInput.dataset.prefilledCoords = coords;
    }
    const nameInput = byId('usecaseLocationName');
    if (nameInput && place.name
        && (!nameInput.value.trim() || nameInput.value === nameInput.dataset.prefilledName)) {
      nameInput.value = place.name;
      nameInput.dataset.prefilledName = place.name;
    }
  }

  function initUseCases() {
    ensureStyles();
    const button = byId('analyzeScenarioBtn');
    if (button) button.onclick = analyzeScenario;
    const desc = byId('usecaseDescription');
    if (desc && !byId('uc2Panel')) {
      const wrap = document.createElement('div');
      wrap.innerHTML = galleryHtml();
      const panel = wrap.firstElementChild;
      desc.insertAdjacentElement('beforebegin', panel);
      wirePanel(panel);
      syncBuilder();
    }
    prefillLocation();
  }

  function analyzeScenario() {
    prefillLocation(); // fill from last analysed place if still empty
    const coordinates = parseCoordinates(byId('usecaseLocation')?.value);
    let description = byId('usecaseDescription')?.value.trim();
    const name = byId('usecaseLocationName')?.value.trim() || 'Scenario location';
    if (!description && state.themes.size) { // guided-only path
      applyGuided(true);
      description = byId('usecaseDescription')?.value.trim();
    }
    if (!coordinates) { renderWaiting('Enter valid coordinates, for example 23.8103, 90.4125.'); return; }
    if (!description) {
      renderWaiting('Pick a use-case card or theme chips above, or describe the scenario in your own words.');
      return;
    }
    if (!window.CortexAnalysis?.request) {
      renderWaiting('Analysis service is not loaded yet. Open the dashboard first, then try again.');
      return;
    }
    const baseline = window.CortexAnalysis.snapshot?.().analysis;
    const { location, options } = buildScenarioRequest(coordinates, name, description, baseline);
    window.CortexAnalysis.request(location, options);
    renderWaiting('Analyzing your scenario… first the baseline for this place, then your described changes are applied under the stated assumptions.');
  }

  function renderWaiting(message) {
    const container = byId('recommendationsContainer');
    const list = byId('recommendationsList');
    if (!container || !list) return;
    ensureStyles();
    container.classList.remove('hidden');
    list.innerHTML = `<div class="uc2 analysis-empty-state"><span>Scenario analysis</span>
      <h3>${escapeHtml(message)}</h3>
      <p>Supported changes: ${THEMES.map(t => escapeHtml(t.label.toLowerCase())).join(', ')}.
      Add a size like “by 20%” for a sized estimate. Results are assumption-based
      planning estimates — not predictions, costs or timelines.</p></div>`;
  }

  // ---------- report rendering
  const deltaClass = d => (d > 0 ? 'uc2-pos' : d < 0 ? 'uc2-neg' : 'uc2-zero');
  const deltaChip = d => `<span class="uc2-delta ${deltaClass(d)}">${d > 0 ? '▲' : d < 0 ? '▼' : '—'} ${signed(d)}</span>`;

  function aggBars(title, agg, note) {
    if (!agg) return '';
    const row = (label, value, cls) => `<div class="uc2-bar-row">
      <span>${label}</span>
      <span class="uc2-track" role="img" aria-label="${escapeHtml(title)} ${label} ${fmt(value)} out of 100">
        <span class="uc2-fill ${cls}" style="display:block;width:${clampPct(value)}%"></span></span>
      <b>${fmt(value)}</b></div>`;
    return `<article class="uc2-agg"><h4 style="margin-top:0">${escapeHtml(title)}</h4>
      ${row('Today', agg.baseline, 'uc2-base')}
      ${row('Scenario', agg.scenario, 'uc2-scen')}
      <p>Change: ${deltaChip(agg.delta)} points
        (${escapeHtml(agg.baseline_label || '—')} → ${escapeHtml(agg.scenario_label || '—')})</p>
      <p class="uc2-note">${escapeHtml(note)} Scale 0–100, higher is better.${
        agg.weight_coverage_pct < 100
          ? ` Partial: ${agg.weight_coverage_pct}% weight coverage (some indices unavailable).` : ''}</p>
    </article>`;
  }

  function indexTable(rows) {
    const sorted = [...rows].sort((a, b) =>
      Math.abs(b.delta ?? -1) - Math.abs(a.delta ?? -1));
    const dbar = d => {
      if (d === null || d === undefined) return '<span class="uc2-note">Unavailable</span>';
      const w = Math.min(50, Math.abs(d) * 10); // 1 point = 10% of half-track, capped at ±5
      const style = d >= 0
        ? `left:50%;width:${w}%;background:#0f766e`
        : `left:${50 - w}%;width:${w}%;background:#b91c1c`;
      return `<span class="uc2-dbar" role="img" aria-label="change ${signed(d)} points" style="display:block">
        <span class="uc2-mid"></span><i style="${style}"></i></span>`;
    };
    return `<table class="uc2-table">
      <thead><tr><th>Index (biggest change first)</th><th>Counts in</th>
        <th>Today</th><th>Scenario</th><th>Change</th><th aria-label="Change bar"></th></tr></thead>
      <tbody>${sorted.map(r => `<tr>
        <td><b>${escapeHtml(r.key)}</b> — ${escapeHtml(r.name)}</td>
        <td>${r.in_hwi ? 'Overall + HWI' : 'Overall only'}</td>
        <td>${fmt(r.baseline)}</td><td>${fmt(r.scenario)}</td>
        <td>${deltaChip(r.delta)}</td><td>${dbar(r.delta)}</td></tr>`).join('')}
      </tbody></table>
      <p class="uc2-note">HWI counts only AQHI, UHVI, GEAI, WSII, HAI and SCI.
      Overall counts all nine indices, including TAI, CRI and DRI.
      Change bars are scaled (full half-bar = 5 points or more); the numbers are exact.</p>`;
  }

  function appliedHtml(scenario) {
    const applied = scenario.applied_changes || [];
    const unsupported = scenario.unsupported || [];
    return `<div class="uc2-cols">
      <section><h4>Applied to the scenario</h4>
        ${applied.length ? `<ul>${applied.map(a =>
          `<li><b>${escapeHtml(themeLabel(a.rule))}</b> — size ${fmt(a.magnitude_pct)}%
           <span class="uc2-note">(${escapeHtml(a.source || 'documented rule')})</span></li>`).join('')}</ul>`
          : '<p>No documented change could be applied, so this is the baseline analysis only.</p>'}
      </section>
      <section><h4>Not applied</h4>
        ${unsupported.length ? `<ul>${unsupported.map(u => `<li>${escapeHtml(u)}</li>`).join('')}</ul>`
          : '<p>Everything described was applied under a documented rule.</p>'}
      </section></div>`;
  }

  function actionsHtml(recs) {
    const tiers = [['individual', 'For individuals'], ['community', 'For the community'],
      ['industrial', 'For industry'], ['government', 'For government']];
    const blocks = tiers.filter(([t]) => Array.isArray(recs?.[t]) && recs[t].length)
      .map(([t, label]) => `<h4>${label}</h4>
        <ul>${recs[t].slice(0, 5).map(r => `<li>${escapeHtml(r)}</li>`).join('')}</ul>
        ${recs[t].length > 5 ? `<p class="uc2-note">Showing 5 of ${recs[t].length} actions for this group.</p>` : ''}`)
      .join('');
    return blocks || '<p>No recommended actions were returned for this place.</p>';
  }

  function reportHtml(report) {
    const scenario = report?.scenario || report?.analysis?.scenario;
    if (!scenario) return '';
    const place = report?.location?.name || 'Scenario location';
    const verdict = verdictFor(scenario);
    const compChanges = scenario.component_changes || [];
    const tabs = [['overview', 'Verdict & scores'], ['indices', 'Index detail'],
      ['applied', 'Applied & assumptions'], ['actions', 'Recommended actions']];
    return `<section class="uc2 scenario-report">
      <h3>Scenario result — ${escapeHtml(place)}</h3>
      <p><b>Your scenario:</b> ${escapeHtml(scenario.description || '')}</p>
      <p><span class="uc2-badge">Assumption-based planning estimate — not a model prediction,
        measured outcome, cost or timeline.</span></p>
      <div class="uc2-tabs" role="tablist" aria-label="Scenario result sections">
        ${tabs.map(([id, label], i) => `<button type="button" class="uc2-chip uc2-tab"
          data-tab="${id}" role="tab" aria-pressed="${i === 0}">${escapeHtml(label)}</button>`).join('')}
      </div>
      <div data-panel="overview">
        <div class="uc2-verdict"><h4 style="margin-top:0">${escapeHtml(verdict.headline)}</h4>
          <p>${escapeHtml(verdict.body)}</p>
          ${scenario.human_wellbeing_effect
            ? `<p class="uc2-note">${escapeHtml(scenario.human_wellbeing_effect)}</p>` : ''}</div>
        <div class="uc2-bars">
          ${aggBars('Overall score (all 9 indices)', scenario.overall, 'Every index counts.')}
          ${aggBars('Human Wellbeing Index — HWI (6 indices)', scenario.hwi,
            'AQHI, UHVI, GEAI, WSII, HAI, SCI only.')}
        </div>
        ${appliedHtml(scenario)}
      </div>
      <div data-panel="indices" class="uc2-hidden">
        <h4>Index by index</h4>${indexTable(scenario.indices || [])}
        ${compChanges.length ? `<details><summary>Component scores that moved (${compChanges.length})</summary>
          <ul>${compChanges.slice(0, 12).map(c =>
            `<li>${escapeHtml(c.name)} (${escapeHtml(c.id)}): ${fmt(c.baseline_score)} → ${fmt(c.scenario_score)} (${signed(c.delta)})</li>`).join('')}</ul>
          ${compChanges.length > 12 ? `<p class="uc2-note">Showing the 12 biggest moves of ${compChanges.length}.</p>` : ''}
          </details>` : ''}
      </div>
      <div data-panel="applied" class="uc2-hidden">
        ${appliedHtml(scenario)}
        <h4>Assumptions behind these numbers</h4>
        <ul>${(scenario.assumptions || []).map(a => `<li>${escapeHtml(a)}</li>`).join('')}</ul>
        <p class="uc2-note">No cost, budget or delivery timeline is estimated here —
          those need local costing and planning outside this tool.</p>
      </div>
      <div data-panel="actions" class="uc2-hidden">
        <h4>Recommended actions for this place</h4>
        ${actionsHtml(scenario.recommendations || {})}
      </div>
    </section>`;
  }

  function renderScenarioReport(report) {
    const html = reportHtml(report);
    if (!html) return;
    const container = byId('recommendationsContainer');
    const list = byId('recommendationsList');
    if (!container || !list) return;
    ensureStyles();
    container.classList.remove('hidden');
    list.innerHTML = html;
    list.querySelectorAll('.uc2-tab').forEach(btn => {
      btn.onclick = () => {
        list.querySelectorAll('.uc2-tab').forEach(b =>
          b.setAttribute('aria-pressed', String(b === btn)));
        list.querySelectorAll('[data-panel]').forEach(p =>
          p.classList.toggle('uc2-hidden', p.dataset.panel !== btn.dataset.tab));
      };
    });
    container.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  window.initUseCases = initUseCases;
  // Exposed for tests and debugging; the app itself needs only initUseCases.
  window.CortexUseCases = { THEMES, AUDIENCES, USE_CASES, composeDescription,
    buildScenarioRequest, verdictFor, galleryHtml, reportHtml, state,
    lastAnalysedPlace, prefillLocation };
  // Auto-init: the app never calls initUseCases, so wire it ourselves.
  // initUseCases is idempotent (onclick reassignment + panel guard), so
  // calling it on DOM ready, on nav clicks, and when the section's
  // elements appear late is safe.
  function autoInit() { initUseCases(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoInit);
  } else {
    autoInit();
  }
  document.addEventListener('click', () => setTimeout(autoInit, 0), true);
  // The Use Cases inputs can mount after first load (and the last-place
  // sources can arrive late), so keep prefilling briefly after load.
  let prefillTries = 0;
  const prefillTimer = setInterval(() => {
    prefillLocation();
    if (++prefillTries >= 30 || byId('usecaseLocation')?.value.trim()) {
      clearInterval(prefillTimer);
    }
  }, 1000);
  if (!byId('analyzeScenarioBtn') && window.MutationObserver) {
    const observer = new MutationObserver(() => {
      if (byId('analyzeScenarioBtn')) { autoInit(); observer.disconnect(); }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 30000);
  }
  window.addEventListener('cortex:analysis-request', () => prefillLocation());
  window.addEventListener('cortex:analysis-ready', e => {
    const loc = e.detail?.location;
    if (loc && Number.isFinite(Number(loc.lat))) {
      rememberPlace({ lat: Number(loc.lat), lon: Number(loc.lon ?? loc.lng), name: loc.name || '' });
    }
    prefillLocation();
    renderScenarioReport(e.detail);
  });
  window.addEventListener('cortex:analysis-error', e => {
    if (window.CortexAnalysis?.snapshot?.().request?.scenario) {
      renderWaiting(`Scenario analysis failed: ${e.detail?.error || 'backend unavailable'}. Check the model backend is running, then try again.`);
    }
  });
}());
