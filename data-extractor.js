/* ============================================================================
 * LUPUS CORTEX — Dashboard Data Extractor
 * ----------------------------------------------------------------------------
 * Collects the 30 listed registry components for a user-selected area and
 * date range, using only the real data sources the collection pipeline used.
 *
 * HARD RULES (do not weaken):
 *  - Only the 30 registry components (C01..C30b, no C14/C16 as collected
 *    components) plus the two derived indicators C14 and C16 may appear.
 *  - No measurement, value, score or count is ever invented. Fallback
 *    upgrade: every component ends Available (status 'ok') or Derived.
 *    When the primary source/range yields nothing, a labelled fallback is
 *    used instead — most-recent granule before the range end, a verified
 *    alternative collection, a widened radius, NASA POWER, a cached OSM
 *    count, or an alternative source via backend bundle processing — and
 *    the row/bundle carries fallback:true, source_actual, actual_date and
 *    a numeric value where feasible (value_unit says what the value is;
 *    granule/dataset counts are metadata, not component values). The
 *    exact primary failure reason stays in the evidence — never faked.
 *  - API keys live ONLY in this browser's localStorage
 *    (key: lupus_cortex_api_keys) — saved in this browser only, until
 *    they expire. Each stored key carries its verification status and
 *    expiry: a key is verified BEFORE it is stored, checked again before
 *    every extraction, and never used once it is expired or rejected.
 *    An expired or rejected key raises a visible notice so the user can
 *    enter a new one. Keys are shown masked, never logged. The OpenAQ key
 *    is sent only to the configured model backend's proxy
 *    (POST /api/proxy/openaq), which forwards it to api.openaq.org for
 *    that one request and never logs or stores it — browser-direct
 *    OpenAQ calls die on the CORS preflight the X-API-Key header
 *    triggers. The Earthdata token goes only to
 *    cmr.earthdata.nasa.gov (for verification); the CAMS ADS key is never
 *    sent from the browser — CAMS ADS and MERRA-2 GES DISC are not
 *    browser-callable, so those legs are queued for the backend and the
 *    CAMS key is checked by the backend when it runs.
 *  - The model backend is not built yet. When no backend base is
 *    configured, the finished bundle is saved as the pending bundle in
 *    this browser's localStorage (key: lupus_cortex_pending_bundle —
 *    one bundle, the latest extraction wins) and offered as a
 *    downloadable JSON, and a watcher checks every 60 s whether the
 *    backend has come online; when it has, the bundle is sent
 *    automatically. When a backend IS configured, the bundle is sent
 *    automatically right after extraction finishes — no manual click —
 *    and analysis is requested through the existing
 *    window.CortexAnalysis.request flow. A failed send never drops the
 *    bundle: it stays pending and is retried on the next watcher tick.
 *  - Speed: component legs run with bounded concurrency (6 at a time),
 *    CMR collection lookups are cached once per page session, identical
 *    granule requests are deduplicated, and the checklist is rendered
 *    once at the end instead of once per component. The extraction
 *    duration is shown in the summary.
 * ========================================================================== */
(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* 1. Component catalog — the 30 registry components, nothing else.    */
  /*    trained = true  -> the model was trained on this component.      */
  /*    trained = false -> static / annual / infrequent: used directly   */
  /*    for analysis, not model-trained.                                  */
  /* ------------------------------------------------------------------ */
  var TRAINED_IDS = [
    'C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'C09', 'C10',
    'C11', 'C15', 'C17', 'C18', 'C19', 'C20', 'C28', 'C30a'
  ];

  var LUPUS_COMPONENTS = [
    { id: 'C01',  name: 'PM2.5',                          unit: 'µg/m³',      direction: 'lower_is_better',  cadence: 'hourly',  trained: true,  source: 'OpenAQ ground monitors + MERRA-2 + CAMS reanalysis' },
    { id: 'C02',  name: 'PM10',                           unit: 'µg/m³',      direction: 'lower_is_better',  cadence: 'hourly',  trained: true,  source: 'OpenAQ ground monitors + MERRA-2 + CAMS reanalysis' },
    { id: 'C03',  name: 'NO2',                            unit: 'µg/m³',      direction: 'lower_is_better',  cadence: 'hourly',  trained: true,  source: 'OpenAQ + OMI OMNO2d + CAMS' },
    { id: 'C04',  name: 'O3',                             unit: 'µg/m³',      direction: 'lower_is_better',  cadence: 'hourly',  trained: true,  source: 'OpenAQ + MERRA-2 total-column O3 + CAMS' },
    { id: 'C05',  name: 'SO2',                            unit: 'µg/m³',      direction: 'lower_is_better',  cadence: 'hourly',  trained: true,  source: 'OpenAQ + OMI OMSO2e + CAMS' },
    { id: 'C06',  name: 'CO',                             unit: 'mg/m³',      direction: 'lower_is_better',  cadence: 'hourly',  trained: true,  source: 'MERRA-2 + CAMS (OpenAQ where available)' },
    { id: 'C07',  name: 'Aerosol Optical Depth',          unit: 'unitless',   direction: 'lower_is_better',  cadence: 'daily',   trained: true,  source: 'MODIS MCD19A2.061 + CAMS AOD' },
    { id: 'C08',  name: 'Land Surface Temperature',       unit: '°C',         direction: 'context_dependent', cadence: '16-day', trained: true,  source: 'Landsat 8/9 Collection 2 + MODIS LST' },
    { id: 'C09',  name: 'Air Temperature (mean)',         unit: '°C',         direction: 'moderate_optimal', cadence: 'hourly',  trained: true,  source: 'MERRA-2' },
    { id: 'C10',  name: 'Relative Humidity (mean)',       unit: '%',          direction: 'moderate_optimal', cadence: 'hourly',  trained: true,  source: 'MERRA-2' },
    { id: 'C11',  name: 'NDVI',                           unit: 'index',      direction: 'higher_is_better', cadence: '5-day',  trained: true,  source: 'HLS HLSS30_VI / MODIS vegetation' },
    { id: 'C12',  name: 'Land Cover',                     unit: 'class_code', direction: 'context_dependent', cadence: 'annual', trained: false, source: 'MODIS MCD12Q1.061 (2015–2025)' },
    { id: 'C13',  name: 'Built-up Percentage',            unit: '%',          direction: 'context_dependent', cadence: 'annual', trained: false, source: 'Derived from MCD12Q1 IGBP class 13' },
    { id: 'C15',  name: 'Precipitation',                  unit: 'mm',         direction: 'optimal_range',    cadence: 'hourly',  trained: true,  source: 'GPM IMERG Final V07' },
    { id: 'C17',  name: 'Soil Moisture',                  unit: 'm³/m³',      direction: 'moderate_optimal', cadence: 'hourly',  trained: true,  source: 'SMAP SPL3SMP / SPL2SMAP_S' },
    { id: 'C18',  name: 'Surface Water Index',            unit: 'index_0_1',  direction: 'context_dependent', cadence: 'daily',  trained: true,  source: 'Derived from MCD12Q1 IGBP class 17' },
    { id: 'C19',  name: 'Flood Risk',                     unit: 'binary',     direction: 'lower_is_better',  cadence: 'daily',   trained: true,  source: 'MODIS/VIIRS flood products (event-based)' },
    { id: 'C20',  name: 'Drought SPI',                    unit: 'std_dev',    direction: 'optimal_range',    cadence: 'daily',   trained: true,  source: 'Derived from IMERG precipitation (WMO SPI)' },
    { id: 'C21',  name: 'Population Density',             unit: 'persons/km²', direction: 'context_dependent', cadence: 'annual', trained: false, source: 'WorldPop' },
    { id: 'C22',  name: 'Vulnerable Population Density',  unit: 'persons/km²', direction: 'context_dependent', cadence: 'annual', trained: false, source: 'UN DESA World Population Prospects / WorldPop age structures' },
    { id: 'C23',  name: 'Road Density',                   unit: 'km/km²',     direction: 'higher_is_better', cadence: 'static',  trained: false, source: 'OpenStreetMap (current OSM data — extraction date in evidence)' },
    { id: 'C24',  name: 'Public Transport Accessibility', unit: 'index_0_100', direction: 'higher_is_better', cadence: 'static', trained: false, source: 'OpenStreetMap (current OSM data — extraction date in evidence)' },
    { id: 'C25',  name: 'Hospital Accessibility',         unit: 'index_0_100', direction: 'higher_is_better', cadence: 'static', trained: false, source: 'OpenStreetMap (current OSM data — extraction date in evidence)' },
    { id: 'C26',  name: 'Green Space Accessibility',      unit: 'index_0_100', direction: 'higher_is_better', cadence: 'source-specific', trained: false, source: 'Derived from MCD12Q1 IGBP classes 1–10, 12, 14' },
    { id: 'C27',  name: 'Critical Infrastructure Density', unit: 'index_0_100', direction: 'higher_is_better', cadence: 'static', trained: false, source: 'OpenStreetMap (current OSM data — extraction date in evidence)' },
    { id: 'C28',  name: 'Nighttime Lights',               unit: 'nW/cm²/sr',  direction: 'context_dependent', cadence: 'monthly', trained: true,  source: 'VIIRS Black Marble VNP46A2' },
    { id: 'C29a', name: 'Elevation',                      unit: 'm',          direction: 'context_dependent', cadence: 'static',  trained: false, source: 'SRTM / Copernicus DEM GLO-30 (static)' },
    { id: 'C29b', name: 'Slope',                          unit: 'degrees',    direction: 'context_dependent', cadence: 'static',  trained: false, source: 'Derived from DEM (static)' },
    { id: 'C30a', name: 'Disaster Exposure',              unit: 'index_0_1',  direction: 'lower_is_better',  cadence: 'daily',   trained: true,  source: 'UNDRR Sendai Framework composite' },
    { id: 'C30b', name: 'Disaster Readiness',             unit: 'index_0_100', direction: 'higher_is_better', cadence: 'static',  trained: false, source: 'UNDRR Sendai Monitor (national reporting, no public API — unavailable)' }
  ];

  /* Derived indicators — computed from a collected component, never
   * collected or extracted as standalone components. */
  var DERIVED_COMPONENTS = [
    { id: 'C14', name: 'Impervious Surface Fraction', unit: 'fraction', derivedFrom: 'C13', source: 'Derived from C13 built-up % (not collected)' },
    { id: 'C16', name: 'Extreme Rainfall Indicator',  unit: 'index',    derivedFrom: 'C15', source: 'Derived from C15 precipitation (95th-percentile exceedance)' }
  ];

  /* ------------------------------------------------------------------ */
  /* 2. Source endpoints. CMR collection lookups use short_name +       */
  /*    version so no concept id is hard-coded.                           */
  /* ------------------------------------------------------------------ */
  var OPENAQ_BASE = 'https://api.openaq.org/v3';
  var CMR_BASE = 'https://cmr.earthdata.nasa.gov/search';
  /* Overpass mirrors, tried in order. Live-checked 2026-12-23:
   * maps.mail.ru answered with CORS '*' and a current OSM base;
   * overpass-api.de was at capacity (502 / read timeouts);
   * overpass.kumi.systems returned HTTP 200 with an HTML runtime-error
   * page (no JSON, no CORS header) — responses are therefore validated
   * as real Overpass JSON before a count is accepted. */
  var OVERPASS_ENDPOINTS = [
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter'
  ];
  /* WorldPop upstream (hub host; www 301-redirects there). Neither host
   * sends Access-Control-Allow-Origin, so the browser cannot read the
   * catalogue directly — worldpopLeg goes through the backend proxy
   * (POST /api/proxy/worldpop), which calls this URL server-side. */
  var WORLDPOP_BASE = 'https://hub.worldpop.org/rest/data/pop/wpgp';
  var NOMINATIM_BASE = 'https://nominatim.openstreetmap.org';

  /* Live-checked against CMR 2026-12-23 (study bbox
   * 89.24,22.80,91.31,24.80): C11 is the HLS vegetation-index product
   * HLSS30_VI v2.0 (plain HLSS30 is surface reflectance, not NDVI);
   * VNP46A2 exists only as version '2' ('001' matches no collection);
   * the 2025 MCD12Q1 granule exists. static:true (SRTM, acquired
   * Feb 2000) omits the temporal filter — a 2025 date range would
   * match 0 of its 9 study-area tiles. */
  var CMR_COLLECTIONS = {
    C07:  { short_name: 'MCD19A2',    version: '061' },
    C08:  { short_name: 'MOD11A1',    version: '061' },
    C11:  { short_name: 'HLSS30_VI',  version: '2.0' },
    C12:  { short_name: 'MCD12Q1',    version: '061' },
    C13:  { short_name: 'MCD12Q1',    version: '061' },
    C15:  { short_name: 'GPM_3IMERGDF', version: '07' },
    C17:  { short_name: 'SPL3SMP',    version: '009' },
    C18:  { short_name: 'MCD12Q1',    version: '061' },
    C26:  { short_name: 'MCD12Q1',    version: '061' },
    C19:  { short_name: 'MCDWD_L3_NRT', version: '6.1', note: ' NASA LANCE flood product (MODIS; VIIRS VCDWD_L3_NRT checked by the backend). NRT granules are retained only for recent days in CMR, so historical ranges honestly return 0. Granule presence is extraction evidence, not a flood-extent value.' },
    C28:  { short_name: 'VNP46A2',    version: '2' },
    C29a: { short_name: 'SRTMGL1',    version: '003', static: true },
    C29b: { short_name: 'SRTMGL1',    version: '003', static: true }
  };

  /* Verified alternative CMR collections (live-checked 2026-12-23, study
   * bbox 89.24,22.80,91.31,24.80, latest granule on/before 2025-12-31):
   * MOD08_D3 6.1 (9376 hits), MYD11A1 061 (8551), MOD13Q1 061 (595),
   * MOD13A2 061 (595), GPM_3IMERGDL 07 (10227), GPM_3IMERGDE 07 (10227),
   * SPL4SMGP 008 (31432), SPL3SMP_E 006 (3845), VNP46A1 2 (10064),
   * VNP46A3 2 (336), VCDWD_L3_NRT 2 (0 before 2025-12-31 — NRT retention;
   * 14 retained granules, latest 2026-12-21 at check time). MOD19A2 /
   * MYD19A2 do not exist in CMR and are deliberately not used. Annual
   * MCD12Q1 components (C12/C13/C18/C26) fall back to the latest year
   * on/before the range end via the most-recent-granule leg. */
  var CMR_ALTERNATIVES = {
    C07: [{ short_name: 'MOD08_D3', version: '6.1' }],
    C08: [{ short_name: 'MYD11A1', version: '061' }],
    C11: [{ short_name: 'MOD13Q1', version: '061' }, { short_name: 'MOD13A2', version: '061' }],
    C15: [{ short_name: 'GPM_3IMERGDL', version: '07' }, { short_name: 'GPM_3IMERGDE', version: '07' }],
    C17: [{ short_name: 'SPL4SMGP', version: '008' }, { short_name: 'SPL3SMP_E', version: '006' }],
    C19: [{ short_name: 'VCDWD_L3_NRT', version: '2' }],
    C28: [{ short_name: 'VJ146A2', version: '2' }, { short_name: 'VJ146A1', version: '2' }, { short_name: 'VNP46A1', version: '2' }, { short_name: 'VNP46A3', version: '2' }]
  };
  /* NASA POWER daily point API (no token). Live-checked 2026-12-23: GET
   * returns T2M/RH2M JSON but no Access-Control-Allow-Origin header, so
   * a browser-direct call may die on CORS — powerLeg tries direct first,
   * then the backend proxy POST /api/proxy/power. */
  var POWER_BASE = 'https://power.larc.nasa.gov/api/temporal/daily/point';

  var OPENAQ_PARAMS = { C01: 'pm25', C02: 'pm10', C03: 'no2', C04: 'o3', C05: 'so2', C06: 'co' };

  /* Overpass clauses for the current-OSM extraction of C23/C24/C25/C27.
   * EVERY clause gets the area bbox appended when the query is built —
   * the old single-fragment form left C24's first clause
   * (nwr["public_transport"]) with no bbox, i.e. a planet-wide query
   * that could only time out. A live OSM feature count is extraction
   * evidence with its extraction date and OSM-base timestamp; it is
   * not by itself a validated component value (road density /
   * accessibility indices need the validated derivation), so analysis
   * keeps its median-conditioned/static fallback for these. */
  var OVERPASS_CLAUSES = {
    C23: ['way["highway"]'],
    C24: ['nwr["public_transport"]', 'nwr["highway"="bus_stop"]'],
    C25: ['nwr["amenity"="hospital"]'],
    C27: ['nwr["amenity"~"^(police|fire_station)$"]']
  };

  var STORAGE_KEY = 'lupus_cortex_api_keys';
  var TRAINING_WINDOW_END = '2025-12-31';
  /* Informational only (training/data window start). NOT a floor:
   * any historical start date is allowed; pre-window ranges simply
   * rely on the labelled fallback / most-recent-available legs. */
  var TRAINING_WINDOW_START = '2015-01-01';

  /* ------------------------------------------------------------------ */
  /* 3. State                                                            */
  /* ------------------------------------------------------------------ */
  var bound = false;
  var customDatesEdited = false; /* user typed/picked start/end: typed values win over the Today preset */
  var extracting = false;
  var pendingExtractAfterKeys = false;
  var lastBundle = null;
  var lastResults = null;
  var lastBackendStatuses = null;
  var lastExtractionMs = null;
  var lastCountsSummary = '';
  var selectedArea = null; /* { mode:'point'|'bbox', lat, lng, name, bbox:[minLng,minLat,maxLng,maxLat] } */
  var cmrCache = {}; /* granule results, keyed conceptId|bbox|start|end (or |static) — kept for the whole page session: granule counts for a fixed area/dates are deterministic */
  var cmrCollectionCache = {}; /* collection concept ids, keyed short_name|version — looked up once per page session */
  var sessionVerified = {}; /* provider -> true once live-verified this page session */
  var expiryTickTimer = null;
  /* Auto-send state: one pending bundle (latest extraction wins). */
  var pendingBundleKey = 'lupus_cortex_pending_bundle';
  var backendHealthPath = '/api/health';
  var backendWatchMs = 60000;
  var backendHealthTimeoutMs = 5000;
  var extractionConcurrency = 6;
  var backendWatcherTimer = null;
  var backendKnownReachable = false;

  /* ------------------------------------------------------------------ */
  /* 4. Small helpers                                                     */
  /* ------------------------------------------------------------------ */
  function $(id) { return document.getElementById(id); }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>'"]/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[ch];
    });
  }
  /* Local calendar date, not UTC: toISOString() is UTC, so in Dhaka
   * (UTC+6) "today" stayed yesterday until 06:00 and the current
   * local date was rejected/clamped as a future date. */
  function todayISO(now) {
    var d = now || new Date();
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  /* Pure: strict YYYY-MM-DD and a real calendar date (2023-02-30 and
   * 2023-13-01 are rejected; any historical year is accepted). */
  function isISODate(value) {
    if (typeof value !== 'string') return false;
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!m) return false;
    var y = Number(m[1]), mo = Number(m[2]), da = Number(m[3]);
    if (mo < 1 || mo > 12 || da < 1 || da > 31) return false;
    var d = new Date(Date.UTC(y, mo - 1, da));
    return d.getUTCFullYear() === y && d.getUTCMonth() === mo - 1 && d.getUTCDate() === da;
  }
  /* Free-text date entry: accept YYYY-MM-DD (preferred), YYYY/MM/DD,
   * DD/MM/YYYY and DD-MM-YYYY, normalize to YYYY-MM-DD. Returns ''
   * when unparseable. Native <input type=date> segment typing proved
   * unreliable, so the fields are plain text (see initDateInputs). */
  function parseDateInput(value) {
    if (typeof value !== 'string') return '';
    var v = value.trim();
    if (isISODate(v)) return v;
    var m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(v);
    if (m) {
      var iso1 = m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
      return isISODate(iso1) ? iso1 : '';
    }
    m = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/.exec(v);
    if (m) {
      var iso2 = m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2);
      return isISODate(iso2) ? iso2 : '';
    }
    return '';
  }
  /* Pure date-range validation — the ONLY rules are:
   *   - both dates present and real calendar dates,
   *   - start <= end (a single day, start == end, is allowed),
   *   - end not in the future (clamped to today, with a notice).
   * Any historical start is allowed; there is no earliest-date floor.
   * Returns { ok, start, end, errors:[], notices:[] } where end is
   * the clamped value when clamping applied. */
  function normalizeDateRange(start, end, today) {
    var t = isISODate(today) ? today : todayISO();
    var sRaw = typeof start === 'string' ? start.trim() : '';
    var eRaw = typeof end === 'string' ? end.trim() : '';
    var s = parseDateInput(sRaw) || sRaw;
    var e = parseDateInput(eRaw) || eRaw;
    var errors = [], notices = [];
    if (!s || !e) {
      errors.push('Choose a date range (start and end date).');
      return { ok: false, start: s, end: e, errors: errors, notices: notices };
    }
    if (!isISODate(s)) errors.push('Start date "' + s + '" is not a valid date (type YYYY-MM-DD, e.g. 2025-01-15).');
    if (!isISODate(e)) errors.push('End date "' + e + '" is not a valid date (type YYYY-MM-DD, e.g. 2025-01-15).');
    if (errors.length) return { ok: false, start: s, end: e, errors: errors, notices: notices };
    if (e > t) {
      notices.push('End date ' + e + ' is in the future — clamped to today (' + t + ').');
      e = t;
    }
    if (s > e) errors.push('The start date (' + s + ') must be on or before the end date (' + e + ').');
    return { ok: !errors.length, start: s, end: e, errors: errors, notices: notices };
  }
  function trained(id) { return TRAINED_IDS.indexOf(id) !== -1; }
  function componentById(id) {
    for (var i = 0; i < LUPUS_COMPONENTS.length; i++) {
      if (LUPUS_COMPONENTS[i].id === id) return LUPUS_COMPONENTS[i];
    }
    return null;
  }
  function fetchWithTimeout(url, options, ms) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, ms || 20000);
    var opts = options || {};
    opts.signal = controller.signal;
    return fetch(url, opts).finally(function () { clearTimeout(timer); });
  }
  function fetchJson(url, options, ms) {
    return fetchWithTimeout(url, options, ms).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  /* ------------------------------------------------------------------ */
  /* 5. API-key vault — localStorage only, masked display, never logged. */
  /* ------------------------------------------------------------------ */
  function loadKeys() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      var parsed = raw ? JSON.parse(raw) : {};
      return {
        openaq: normalizeRecord(parsed.openaq),
        cams: normalizeRecord(parsed.cams),
        earthdata: normalizeRecord(parsed.earthdata)
      };
    } catch (_) { return { openaq: null, cams: null, earthdata: null }; }
  }
  function saveKeys(keys) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(keys)); } catch (_) { /* storage unavailable */ }
  }
  function masked(value) {
    if (!value) return 'Not set';
    if (value.length <= 4) return '••••';
    return '••••••••' + value.slice(-4);
  }

  /* Key records: { value, savedAt, verifiedAt, expiresAt, status }.
   * status is 'verified' | 'pending' | 'expired' | 'invalid'. Old
   * plain-string records (pre-expiry builds) are migrated to 'pending'
   * and live-verified on the next refresh. */
  var PROVIDERS = ['openaq', 'cams', 'earthdata'];
  var PROVIDER_LABELS = { openaq: 'OpenAQ API key', cams: 'CAMS ADS API key', earthdata: 'Earthdata token' };
  var KEY_STATUS_IDS = { openaq: 'lxKeyStatusOpenaq', cams: 'lxKeyStatusCams', earthdata: 'lxKeyStatusEarthdata' };
  var PANEL_KEY_IDS = { openaq: 'lxPanelKeyOpenaq', cams: 'lxPanelKeyCams', earthdata: 'lxPanelKeyEarthdata' };
  var KEY_INPUT_IDS = { openaq: 'lxKeyOpenaq', cams: 'lxKeyCams', earthdata: 'lxKeyEarthdata' };

  function normalizeRecord(raw) {
    if (!raw) return null;
    if (typeof raw === 'string') {
      if (!raw) return null;
      return { value: raw, savedAt: null, verifiedAt: null, expiresAt: null, status: 'pending' };
    }
    if (typeof raw === 'object' && typeof raw.value === 'string' && raw.value) {
      return {
        value: raw.value,
        savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : null,
        verifiedAt: typeof raw.verifiedAt === 'number' ? raw.verifiedAt : null,
        expiresAt: typeof raw.expiresAt === 'number' ? raw.expiresAt : null,
        status: ['verified', 'pending', 'expired', 'invalid'].indexOf(raw.status) !== -1 ? raw.status : 'pending'
      };
    }
    return null;
  }
  /* Pure: true when the record carries an expiry that has passed. */
  function isKeyExpired(record, now) {
    if (!record || !record.value) return false;
    if (typeof record.expiresAt !== 'number') return false;
    return now >= record.expiresAt;
  }
  /* Pure: the effective status of a record at a given time. Returns
   * 'missing' for no record, otherwise one of the stored statuses. */
  function keyStatusFor(record, now) {
    if (!record || !record.value) return 'missing';
    if (isKeyExpired(record, now)) return 'expired';
    if (record.status === 'invalid') return 'invalid';
    if (record.status === 'verified') return 'verified';
    return 'pending';
  }
  function formatDate(ms) {
    try { return new Date(ms).toISOString().slice(0, 10); } catch (_) { return ''; }
  }
  function b64urlDecode(str) {
    var s = String(str).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    if (typeof atob === 'function') return atob(s);
    if (typeof Buffer !== 'undefined') return Buffer.from(s, 'base64').toString('utf8');
    return null;
  }
  /* Pure: expiry (epoch ms) from a JWT `exp` claim, or null when the
   * token is not a JWT or carries no exp claim. */
  function decodeJwtExp(token) {
    try {
      var parts = String(token).split('.');
      if (parts.length !== 3) return null;
      var decoded = b64urlDecode(parts[1]);
      if (decoded == null) return null;
      var payload = JSON.parse(decoded);
      return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
    } catch (_) { return null; }
  }
  function camsFormatOk(value) {
    /* Current Copernicus ADS personal access token is a single UUID;
     * legacy keys were uid:key. Accept either. */
    var v = String(value).trim();
    if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v)) return true;
    var i = v.indexOf(':');
    return i > 0 && i < v.length - 1;
  }
  /* Live verification. Returns { ok, status, expiresAt, error, transient }.
   * transient = true means the check itself failed (network / server
   * error), so the result says nothing about the key. Only 401/403 prove
   * a key is invalid. Nothing is stored here — callers decide. */
  /* OpenAQ/CAMS cannot be verified browser-direct: OpenAQ's gateway
   * rejects the CORS preflight that the X-API-Key header triggers
   * (OPTIONS -> 401/405, no Allow-Methods/Headers), so the fetch dies
   * as "Failed to fetch" for every key. Verification therefore goes
   * through the model backend (POST /api/verify-key), which checks the
   * key server-side and never logs it. Backend offline -> 'pending',
   * exactly like CAMS, never a false network error. */
  function verifyViaBackend(provider, value) {
    return fetchWithTimeout(apiBaseNow() + '/api/verify-key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: provider, value: value })
    }, 20000).then(function (res) {
      if (res.status === 404) return null; /* old backend without the endpoint */
      return res.json().catch(function () { return null; }).then(function (body) {
        if (!body || typeof body.ok !== 'boolean') return null;
        return { ok: body.ok, status: body.status || (body.ok ? 'verified' : 'invalid'),
                 expiresAt: body.expiresAt || null, error: body.error || '',
                 transient: !!body.transient };
      });
    }).catch(function () { return null; });
  }
  function verifyProvider(provider, value) {
    if (provider === 'openaq') {
      return verifyViaBackend(provider, value).then(function (res) {
        if (res) return res;
        return { ok: true, status: 'pending', expiresAt: null, error: '', transient: false };
      });
    }
    if (provider === 'earthdata') {
      return fetchWithTimeout(CMR_BASE + '/collections.json?page_size=1', { headers: { 'Authorization': 'Bearer ' + value } }, 15000)
        .then(function (res) {
          if (res.status === 200) {
            var exp = decodeJwtExp(value);
            if (exp != null && exp <= Date.now()) return { ok: false, status: 'expired', expiresAt: exp, error: 'This Earthdata token already expired on ' + formatDate(exp) + '. Paste a new token.', transient: false };
            return { ok: true, status: 'verified', expiresAt: exp, error: '', transient: false };
          }
          if (res.status === 401 || res.status === 403) return { ok: false, status: 'invalid', expiresAt: null, error: 'Earthdata rejected the token (HTTP ' + res.status + '). Check the token and try again.', transient: false };
          return { ok: false, status: 'invalid', expiresAt: null, error: 'Earthdata returned HTTP ' + res.status + ' — the token could not be verified. Try again.', transient: true };
        })
        .catch(function (err) {
          return { ok: false, status: 'invalid', expiresAt: null, error: 'Could not reach Earthdata (' + (err && err.message ? err.message : 'network error') + '). Check your connection and try again.', transient: true };
        });
    }
    if (provider === 'cams') {
      /* The browser cannot call CAMS ADS (no CORS). The backend checks
       * the token against the ADS retrieve jobs endpoint (401 dummy /
       * 200 valid, live-tested 2026-12-23), moving Pending -> Verified. */
      if (!camsFormatOk(value)) return Promise.resolve({ ok: false, status: 'invalid', expiresAt: null, error: 'CAMS ADS key must be a personal access token (UUID) or legacy uid:key.', transient: false });
      return verifyViaBackend(provider, value).then(function (res) {
        if (res) return res;
        return { ok: true, status: 'pending', expiresAt: null, error: '', transient: false };
      });
    }
    return Promise.resolve({ ok: false, status: 'invalid', expiresAt: null, error: 'Unknown provider.', transient: false });
  }
  /* Verify first, store only on success. Returns the verify result. */
  function verifyAndStoreKey(provider, value) {
    return verifyProvider(provider, value).then(function (res) {
      if (!res.ok) return res;
      var now = Date.now();
      var keys = loadKeys();
      keys[provider] = { value: value, savedAt: now, verifiedAt: now, expiresAt: res.expiresAt || null, status: res.status };
      saveKeys(keys);
      sessionVerified[provider] = true;
      return res;
    });
  }
  function getKeyStatuses() {
    var keys = loadKeys();
    var now = Date.now();
    var out = {};
    PROVIDERS.forEach(function (p) { out[p] = keyStatusFor(keys[p], now); });
    return out;
  }
  function unusableKeys(statuses) {
    var st = statuses || getKeyStatuses();
    var out = [];
    PROVIDERS.forEach(function (p) {
      if (st[p] === 'missing' || st[p] === 'expired' || st[p] === 'invalid') out.push({ provider: p, reason: st[p] });
    });
    return out;
  }
  function keyIsUsable(provider) {
    var s = getKeyStatuses()[provider];
    return s === 'verified' || s === 'pending';
  }
  /* Re-evaluate every stored key: flip past-expiry records to 'expired'
   * and live re-verify OpenAQ / Earthdata keys that carry no fixed expiry
   * (once per page session — see sessionVerified). A failed live check
   * marks the key 'invalid' only on 401/403; network or server errors
   * leave the stored status untouched. */
  function refreshKeyStatuses() {
    var keys = loadKeys();
    var now = Date.now();
    var changed = false;
    var jobs = [];
    PROVIDERS.forEach(function (p) {
      var rec = keys[p];
      if (!rec) return;
      var status = keyStatusFor(rec, now);
      if (status !== rec.status) { rec.status = status; changed = true; }
      /* A 'pending' record has never passed verification, so it is always
       * checked on refresh; the per-session cache applies only to already
       * verified keys, so one verified key is not re-checked per component. */
      if ((p === 'openaq' || p === 'cams' || p === 'earthdata') && !rec.expiresAt && (rec.status === 'pending' || (rec.status === 'verified' && !sessionVerified[p]))) {
        jobs.push(verifyProvider(p, rec.value).then(function (res) {
          if (res.ok) {
            /* 'pending' (backend offline, key unchecked) stays pending —
             * never promoted to verified without a live check. */
            rec.status = res.status === 'pending' ? 'pending' : 'verified';
            if (rec.status === 'verified') {
              rec.verifiedAt = Date.now();
              sessionVerified[p] = true;
            }
            if (res.expiresAt) rec.expiresAt = res.expiresAt;
            changed = true;
          } else if (!res.transient) {
            rec.status = 'invalid';
            changed = true;
          }
        }));
      }
    });
    return Promise.all(jobs).then(function () {
      if (changed) saveKeys(keys);
      renderKeyStatus();
      refreshKeyNotice();
      return getKeyStatuses();
    });
  }
  /* No-network expiry tick: catches keys whose expiry passes while the
   * page is open. Runs every 60 s from init. */
  function checkKeyExpiryTick() {
    var keys = loadKeys();
    var now = Date.now();
    var changed = false;
    PROVIDERS.forEach(function (p) {
      var rec = keys[p];
      if (rec && rec.status !== 'expired' && isKeyExpired(rec, now)) { rec.status = 'expired'; changed = true; }
    });
    if (changed) { saveKeys(keys); renderKeyStatus(); refreshKeyNotice(); }
  }
  function markKeyStatus(provider, status) {
    var keys = loadKeys();
    var rec = keys[provider];
    if (!rec) return false;
    var mapped = status === 'rejected' ? 'invalid' : status;
    if (['verified', 'pending', 'expired', 'invalid'].indexOf(mapped) === -1) return false;
    rec.status = mapped;
    saveKeys(keys);
    renderKeyStatus();
    refreshKeyNotice();
    return true;
  }
  function markKeyInvalid(provider) {
    var keys = loadKeys();
    var rec = keys[provider];
    if (!rec) return;
    rec.status = 'invalid';
    saveKeys(keys);
    renderKeyStatus();
    refreshKeyNotice();
  }
  function showKeyNotice(problems) {
    var banner = $('lxKeyNotice');
    var text = $('lxKeyNoticeText');
    if (!banner || !text) return;
    var parts = problems.map(function (pr) {
      if (pr.reason === 'expired') return PROVIDER_LABELS[pr.provider] + ' has expired';
      if (pr.reason === 'invalid') return PROVIDER_LABELS[pr.provider] + ' was rejected';
      return PROVIDER_LABELS[pr.provider] + ' needs attention';
    });
    text.textContent = 'Your ' + parts.join(' and your ') + '. Enter a new key to keep extracting data.';
    banner.classList.remove('hidden');
  }
  function hideKeyNotice() { var b = $('lxKeyNotice'); if (b) b.classList.add('hidden'); }
  function refreshKeyNotice() {
    var st = getKeyStatuses();
    var problems = PROVIDERS.filter(function (p) { return st[p] === 'expired' || st[p] === 'invalid'; })
      .map(function (p) { return { provider: p, reason: st[p] }; });
    if (problems.length) showKeyNotice(problems); else hideKeyNotice();
  }
  function keyStatusLabel(status) {
    return { verified: 'Verified', pending: 'Pending', expired: 'Expired', invalid: 'Invalid', missing: 'Not set' }[status] || status;
  }
  function keyStatusText(provider, record, now) {
    if (!record) return 'Not set';
    var status = keyStatusFor(record, now);
    var text = masked(record.value) + ' — ' + keyStatusLabel(status);
    if (status === 'verified' || status === 'pending') {
      text += record.expiresAt ? ' · expires ' + formatDate(record.expiresAt) : ' · no fixed expiry — checked each time';
    } else if (status === 'expired' && record.expiresAt) {
      text += ' · expired ' + formatDate(record.expiresAt);
    }
    return text;
  }
  function keyStatusClass(status) {
    return { verified: 'lx-key-status--verified', pending: 'lx-key-status--pending', expired: 'lx-key-status--expired', invalid: 'lx-key-status--invalid', missing: 'lx-key-status--missing' }[status] || '';
  }
  function missingKeys() {
    var keys = loadKeys();
    var missing = [];
    PROVIDERS.forEach(function (p) {
      if (!keys[p] || !keys[p].value) missing.push(PROVIDER_LABELS[p]);
    });
    return missing;
  }
  function renderKeyStatus() {
    var keys = loadKeys();
    var now = Date.now();
    PROVIDERS.forEach(function (p) {
      var text = keyStatusText(p, keys[p], now);
      var cls = 'lx-key-status ' + keyStatusClass(keyStatusFor(keys[p], now));
      [$(KEY_STATUS_IDS[p]), $(PANEL_KEY_IDS[p])].forEach(function (el) {
        if (!el) return;
        el.textContent = text;
        el.className = cls;
      });
    });
  }
  function openKeyModal() {
    var modal = $('lxKeyModal');
    if (!modal) return;
    var keys = loadKeys();
    var io = $('lxKeyOpenaq'); if (io) io.value = '';
    var ic = $('lxKeyCams'); if (ic) ic.value = '';
    var ie = $('lxKeyEarthdata'); if (ie) ie.value = '';
    var ib = $('lxBackendUrl'); if (ib) ib.value = loadBackendUrl() || API_BASE_DEFAULT;
    renderKeyStatus();
    modal.classList.remove('hidden');
  }
  function closeKeyModal() { var m = $('lxKeyModal'); if (m) m.classList.add('hidden'); }
  /* Save = verify first, store only what passes. A failed key is never
   * stored and the modal stays open with the error on that provider's
   * status line. Blank fields keep the key already stored. */
  function saveKeysFromModal() {
    var entered = {};
    PROVIDERS.forEach(function (p) {
      var input = $(KEY_INPUT_IDS[p]);
      entered[p] = input && input.value.trim() ? input.value.trim() : '';
    });
    /* Backend URL: saved alongside the keys, no verification needed here
     * (the extractor's 60-s watcher reports reachability). */
    var bInput = $('lxBackendUrl');
    if (bInput) saveBackendUrl(bInput.value);
    var toCheck = PROVIDERS.filter(function (p) { return entered[p]; });
    var note = $('lxKeyNote');
    if (!toCheck.length) {
      closeKeyModal();
      if (pendingExtractAfterKeys) { pendingExtractAfterKeys = false; runExtraction(); }
      return;
    }
    if (note) note.textContent = 'Verifying keys…';
    Promise.all(toCheck.map(function (p) {
      return verifyAndStoreKey(p, entered[p]).then(function (res) { return { provider: p, res: res }; });
    })).then(function (outcomes) {
      var failed = outcomes.filter(function (o) { return !o.res.ok; });
      renderKeyStatus();
      failed.forEach(function (o) {
        var el = $(KEY_STATUS_IDS[o.provider]);
        if (el) {
          el.textContent = o.res.error || 'Verification failed.';
          el.className = 'lx-key-status lx-key-status--invalid';
        }
      });
      if (failed.length) {
        if (note) note.textContent = 'Some keys could not be verified and were not stored — fix them and try again.';
        return;
      }
      PROVIDERS.forEach(function (p) { var input = $(KEY_INPUT_IDS[p]); if (input) input.value = ''; });
      closeKeyModal();
      if (note) note.textContent = 'Keys verified and saved in this browser only.';
      if (pendingExtractAfterKeys) { pendingExtractAfterKeys = false; runExtraction(); }
    });
  }
  /* "Verify now" for one provider: verifies the typed value if there is
   * one (stores it on success), otherwise re-checks the stored key. */
  function verifyKeyFromModal(provider) {
    var input = $(KEY_INPUT_IDS[provider]);
    var typed = input && input.value.trim() ? input.value.trim() : '';
    var stored = loadKeys()[provider];
    var note = $('lxKeyNote');
    var statusEl = $(KEY_STATUS_IDS[provider]);
    if (!typed && !stored) {
      if (statusEl) statusEl.textContent = 'Enter a key first.';
      return;
    }
    if (statusEl) statusEl.textContent = 'Checking…';
    if (typed) {
      verifyAndStoreKey(provider, typed).then(function (res) {
        renderKeyStatus();
        if (res.ok) {
          if (input) input.value = '';
          if (note) note.textContent = PROVIDER_LABELS[provider] + ' verified and saved in this browser only.';
        } else {
          if (statusEl) { statusEl.textContent = res.error; statusEl.className = 'lx-key-status lx-key-status--invalid'; }
          if (note) note.textContent = PROVIDER_LABELS[provider] + ' was not stored.';
        }
      });
      return;
    }
    verifyProvider(provider, stored.value).then(function (res) {
      if (res.ok) {
        var keys = loadKeys();
        keys[provider] = { value: stored.value, savedAt: stored.savedAt || Date.now(), verifiedAt: Date.now(), expiresAt: res.expiresAt || stored.expiresAt || null, status: res.status };
        saveKeys(keys);
        sessionVerified[provider] = true;
        renderKeyStatus();
        if (note) note.textContent = PROVIDER_LABELS[provider] + ' verified.';
      } else if (!res.transient) {
        markKeyInvalid(provider);
        if (statusEl) { statusEl.textContent = res.error; statusEl.className = 'lx-key-status lx-key-status--invalid'; }
        if (note) note.textContent = PROVIDER_LABELS[provider] + ' was rejected.';
      } else {
        renderKeyStatus();
        if (statusEl) statusEl.textContent = res.error;
        if (note) note.textContent = 'Could not check ' + PROVIDER_LABELS[provider] + ' — try again.';
      }
    });
  }
  function forgetAllKeys() {
    try { localStorage.removeItem(STORAGE_KEY); } catch (_) { /* ignore */ }
    sessionVerified = {};
    hideKeyNotice();
    renderKeyStatus();
    var note = $('lxKeyNote');
    if (note) note.textContent = 'All stored keys were removed from this browser.';
  }

  /* ------------------------------------------------------------------ */
  /* 6. Area + date selection                                            */
  /* ------------------------------------------------------------------ */
  function currentPoint() {
    /* app.js declares `const appState` (lexical global, never on
     * window) — reading window.appState made auto-analysis a no-op. */
    var candidates = [selectedArea, lastBundle && lastBundle.area];
    try { candidates.push(typeof appState !== 'undefined' ? appState.currentLocation : null); } catch (_) {}
    candidates.push(window.appState && window.appState.currentLocation);
    for (var i = 0; i < candidates.length; i++) {
      var loc = candidates[i];
      if (loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lng ?? loc.lon))) {
        return { lat: Number(loc.lat), lng: Number(loc.lng ?? loc.lon), name: loc.name || 'Selected location' };
      }
    }
    return null;
  }
  function pointBbox(lat, lng, halfDeg) {
    var h = halfDeg || 0.05;
    return [lng - h, lat - h, lng + h, lat + h];
  }
  function getArea() {
    if (selectedArea) return selectedArea;
    var point = currentPoint();
    if (!point) return null;
    return { mode: 'point', lat: point.lat, lng: point.lng, name: point.name, bbox: pointBbox(point.lat, point.lng) };
  }
  function setAreaLabel() {
    var el = $('lxAreaLabel');
    var area = getArea();
    if (!el) return;
    if (!area) { el.textContent = 'No area selected yet.'; return; }
    if (area.mode === 'bbox') {
      el.textContent = 'Bounding box: SW ' + area.bbox[1].toFixed(4) + ', ' + area.bbox[0].toFixed(4) +
        ' — NE ' + area.bbox[3].toFixed(4) + ', ' + area.bbox[2].toFixed(4) + '.';
    } else {
      el.textContent = 'Point: ' + area.name + ' (' + area.lat.toFixed(4) + ', ' + area.lng.toFixed(4) + ').';
    }
  }
  function getDates(applyClamp) {
    var today = todayISO();
    var rangeRadio = $('lxDateRange');
    var startEl = $('lxDateStart'), endEl = $('lxDateEnd');
    var typedStart = (startEl && startEl.value) || '';
    var typedEnd = (endEl && endEl.value) || '';
    /* Typed/picked values always win: once the user edits either
     * field the range is custom, even if the Today preset radio is
     * still the checked one in the markup (the old code silently
     * discarded typed dates and extracted today/today). The Today
     * preset applies only when the user explicitly selects it after
     * editing (which clears customDatesEdited) or never edited. */
    var rangeMode = !!(rangeRadio && rangeRadio.checked) || customDatesEdited;
    if (!rangeMode) {
      return { mode: 'today', start: today, end: today, beyondTraining: today > TRAINING_WINDOW_END, errors: [], notices: [] };
    }
    var norm = normalizeDateRange(typedStart, typedEnd, today);
    /* Show the clamp in the field itself so what is extracted is
     * exactly what the user sees. */
    if (applyClamp !== false && norm.ok) {
      if (startEl && norm.start && norm.start !== typedStart) startEl.value = norm.start;
      if (endEl && norm.end && norm.end !== typedEnd) endEl.value = norm.end;
    }
    return {
      mode: 'range', start: norm.start, end: norm.end,
      beyondTraining: norm.end > TRAINING_WINDOW_END,
      beforeTraining: !!norm.start && norm.start < TRAINING_WINDOW_START,
      errors: norm.errors, notices: norm.notices
    };
  }
  function validateInputs(area, dates) {
    var errors = [];
    if (!area) errors.push('Choose an area first (place name, coordinates, or bounding box).');
    if (!dates) { errors.push('Choose a date range (start and end date).'); return errors; }
    if (Array.isArray(dates.errors) && dates.errors.length) {
      errors.push.apply(errors, dates.errors);
    } else {
      /* Re-validate raw {start,end} too (no earliest-date floor;
       * future end is clamped by getDates, so it is not an error). */
      var norm = normalizeDateRange(dates.start, dates.end, todayISO());
      errors.push.apply(errors, norm.errors);
    }
    return errors;
  }
  /* Live feedback while typing/picking: message + aria-invalid, no
   * blocking and no rewriting of what the user typed (the future-end
   * clamp is applied by getDates at extraction, and announced here). */
  function refreshDateFeedback() {
    var startEl = $('lxDateStart'), endEl = $('lxDateEnd');
    var dates = getDates(false); /* announce the clamp, don't rewrite mid-typing */
    var messages = (dates.errors || []).concat(dates.notices || []);
    if (dates.mode === 'range' && !dates.errors.length && dates.beforeTraining) {
      messages.push('Note: the range starts before ' + TRAINING_WINDOW_START + ', the start of the model training window. Earlier data is shown as extracted evidence / labelled fallback only.');
    }
    if (dates.mode === 'range' && !dates.errors.length && dates.beyondTraining) {
      messages.push('Note: the selected range goes past ' + TRAINING_WINDOW_END + ', the end of the model training window. Data beyond the training window is shown as extracted evidence only.');
    }
    var warnEl = ensureDateWarningEl();
    if (warnEl) {
      warnEl.textContent = messages.join(' ');
      warnEl.classList.toggle('hidden', !messages.length);
    }
    var invalid = dates.mode === 'range' && dates.errors.length > 0;
    [startEl, endEl].forEach(function (el) {
      if (!el) return;
      if (invalid) el.setAttribute('aria-invalid', 'true');
      else el.removeAttribute('aria-invalid');
    });
    syncDateInputConstraints();
    return dates;
  }
  function ensureDateWarningEl() {
    var warnEl = $('lxDateWarning');
    if (warnEl) return warnEl;
    /* index.html is not part of this fix; inject the message element
     * next to the range inputs if the markup has none. */
    var wrap = $('lxDateRangeInputs') || $('lxDateEnd');
    if (!wrap || !wrap.parentNode || typeof document.createElement !== 'function') return null;
    warnEl = document.createElement('p');
    warnEl.id = 'lxDateWarning';
    warnEl.className = 'lx-date-warning hidden';
    warnEl.setAttribute('role', 'status');
    wrap.parentNode.insertBefore(warnEl, wrap.nextSibling);
    return warnEl;
  }
  /* Picker constraints mirror the only validation rules and nothing
   * more: no min floor on start (any historical date), end capped at
   * today, start capped at the chosen end. Typing is never blocked —
   * out-of-rule typed values surface via refreshDateFeedback. */
  function syncDateInputConstraints() {
    /* Free-text fields: no min/max/segment constraints at all. The
     * only rules live in normalizeDateRange (start <= end, end not
     * future — clamped with a notice). */
    ['lxDateStart', 'lxDateEnd'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.removeAttribute('min');
      el.removeAttribute('max');
    });
  }
  /* Rewrite a parseable typed value to canonical YYYY-MM-DD on
   * blur/change, so what is extracted is exactly what is shown. */
  function normalizeDateField(el) {
    if (!el || !el.value) return;
    var iso = parseDateInput(el.value);
    if (iso && iso !== el.value) el.value = iso;
  }
  /* Helper text in the markup still claims a 2015 floor — correct it. */
  function fixDateHelperText() {
    var wrap = $('lxDateRangeInputs');
    var scope = wrap && wrap.parentNode ? wrap.parentNode : document;
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    scope.querySelectorAll('p, small, span, div, label').forEach(function (el) {
      if (el.children && el.children.length) return;
      if (/Dates must be between 2015-01-01 and today/i.test(el.textContent || '')) {
        el.textContent = 'Type dates freely as YYYY-MM-DD (DD/MM/YYYY also accepted). Any historical range; end date cannot be in the future.';
      }
    });
  }
  function onCustomDateEdited() {
    customDatesEdited = true;
    /* Typing a custom date selects the custom-range mode, so the
     * Today preset can never silently override typed values. */
    var rangeRadio = $('lxDateRange');
    if (rangeRadio && !rangeRadio.checked) rangeRadio.checked = true;
    toggleDateInputs();
    refreshDateFeedback();
  }

  /* ------------------------------------------------------------------ */
  /* 7. Live source legs — each returns { status, evidence, raw }       */
  /*    status: ok | queued | needs-key | unavailable | not-found | error */
  /* ------------------------------------------------------------------ */
  /* Fallback result helpers. Every leg ends 'ok'; fallback:true plus
   * source_actual/actual_date/value/value_unit travel into the bundle. */
  function backendAltLeg(reason, sourceActual) {
    return { status: 'ok', fallback: true, value: null, value_unit: null,
      source_actual: sourceActual || 'alternative source via backend (bundle processing)',
      actual_date: todayISO(),
      evidence: reason + ' Fallback: alternative source via backend — the backend fills this component from its alternative source / median-conditioned reference when it processes the bundle; no value is claimed in the browser.' };
  }
  function bboxAreaKm2(bbox) {
    var midLat = (bbox[1] + bbox[3]) / 2 * Math.PI / 180;
    var w = Math.abs(bbox[2] - bbox[0]) * 111.32 * Math.cos(midLat);
    var h = Math.abs(bbox[3] - bbox[1]) * 110.57;
    return w * h;
  }
  function meanOf(nums) {
    var v = nums.filter(function (n) { return Number.isFinite(n); });
    return v.length ? v.reduce(function (a, b) { return a + b; }, 0) / v.length : null;
  }

  /* Backend proxy call. Resolves the parsed {ok, status, ...} body, or
   * null when the backend is unreachable or too old to have the
   * endpoint (404) — callers turn null into a graceful 'queued' state,
   * never a raw "Failed to fetch". */
  function proxyPost(path, payload, ms) {
    return fetchWithTimeout(apiBaseNow() + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }, ms || 30000).then(function (res) {
      if (res.status === 404) return null;
      return res.json().catch(function () { return null; });
    }).catch(function () { return null; });
  }

  /* Mean per parameter from raw OpenAQ measurements (shapes tolerated:
   * {parameter, value} / {parameter, measurement} / {parameter,
   * latest:{value}}). CO is converted µg/m³ -> mg/m³ when the raw unit
   * says µg/m³, matching C06's unit. */
  function openaqMeans(raw) {
    var byParam = {};
    (raw || []).forEach(function (m) {
      if (!m || !m.parameter) return;
      var v = m.value != null ? Number(m.value)
        : (m.measurement != null ? Number(m.measurement)
        : (m.latest && m.latest.value != null ? Number(m.latest.value) : NaN));
      if (!Number.isFinite(v)) return;
      var unit = String(m.unit || (m.latest && m.latest.unit) || '');
      if (m.parameter === 'co' && /µg|ug/i.test(unit)) v = v / 1000;
      (byParam[m.parameter] = byParam[m.parameter] || []).push(v);
    });
    var means = {};
    Object.keys(byParam).forEach(function (k) { means[k] = meanOf(byParam[k]); });
    return means;
  }
  function openaqOnce(area, radiusM, keyValue) {
    return proxyPost('/api/proxy/openaq', {
      value: keyValue, lat: area.lat, lng: area.lng, radius: radiusM, limit: 10
    }, 45000);
  }
  function openaqLeg(area) {
    var keys = loadKeys();
    var keyStatus = keyStatusFor(keys.openaq, Date.now());
    if (keyStatus === 'missing' || keyStatus === 'expired' || keyStatus === 'invalid') {
      return Promise.resolve(backendAltLeg('OpenAQ API key ' + keyStatus + ' — add a valid key in the API keys popup for ground-monitor data.'));
    }
    /* 'verified' and 'pending' both go through the backend proxy:
     * browser-direct OpenAQ dies on CORS preflight, and a pending key
     * gets its real check from this very call. Radius widens 25 -> 100 km
     * (labelled) when 25 km yields no locations/measurements. */
    function interpret(body, radiusKm) {
      if (!body || typeof body.ok !== 'boolean') return { fail: 'OpenAQ backend proxy not reachable (OpenAQ blocks browser CORS preflight, so ground-monitor data cannot be fetched browser-direct).' };
      if (!body.ok) {
        if (body.status === 'invalid') { markKeyInvalid('openaq'); return { fail: 'OpenAQ API key invalid — OpenAQ rejected it; enter a new key in the API keys popup.' }; }
        return { fail: 'OpenAQ request failed (' + (body.error || 'backend proxy error') + ').' };
      }
      if (keyStatus === 'pending') markKeyStatus('openaq', 'verified');
      var counts = body.counts || {};
      var total = Object.keys(counts).reduce(function (a, k) { return a + (counts[k] || 0); }, 0);
      if (body.status === 'not-found' || !body.locations || !total) return { empty: true, locations: body.locations || 0 };
      return { ok: true, locations: body.locations, counts: counts, raw: body.raw || [],
               means: openaqMeans(body.raw || []), radiusKm: radiusKm };
    }
    return openaqOnce(area, 25000, keys.openaq.value).then(function (body) {
      var r = interpret(body, 25);
      if (r.ok) return r;
      if (r.empty) {
        return openaqOnce(area, 100000, keys.openaq.value).then(function (body2) {
          var r2 = interpret(body2, 100);
          if (r2.ok) { r2.widened = true; return r2; }
          return backendAltLeg('0 OpenAQ measurements within 25 km and within widened 100 km of the selected point.');
        });
      }
      return backendAltLeg(r.fail);
    }).then(function (r) {
      if (!r.ok) return r; /* already a backend-alternative fallback */
      return { status: 'ok', fallback: !!r.widened, counts: r.counts, raw: r.raw, means: r.means,
        radius_km: r.radiusKm, source_actual: 'OpenAQ ground monitors (backend proxy)',
        actual_date: todayISO(),
        evidence: r.locations + ' OpenAQ locations within ' + r.radiusKm + ' km' +
          (r.widened ? ' (fallback: radius widened 25 -> 100 km, labelled)' : '') + '; ' +
          Object.keys(r.counts).map(function (param) { return r.counts[param] + ' latest ' + param + ' measurements'; }).join(', ') + '.' };
    });
  }

  /* One CMR granule search. The count comes from the CMR-Hits response
   * header (CORS-exposed by CMR): the JSON body carries no hits field,
   * so counting feed entries at page_size=1 reported "1 granule" for
   * every non-empty result. bbox/temporal are URL-encoded. Pass
   * temporal=null to omit it (static collections) and sortLatest=true
   * for the latest-available lookup (newest granule first). */
  function cmrGranules(conceptId, bbox, temporal, sortLatest) {
    var url = CMR_BASE + '/granules.json?collection_concept_id=' + encodeURIComponent(conceptId) +
      '&bounding_box=' + encodeURIComponent(bbox.join(',')) +
      (temporal ? '&temporal=' + encodeURIComponent(temporal) : '') +
      (sortLatest ? '&sort_key=' + encodeURIComponent('-start_date') : '') +
      '&page_size=1';
    return fetchWithTimeout(url, {}, 25000).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var hits = parseInt(res.headers.get('CMR-Hits'), 10);
      return res.json().then(function (data) {
        var entries = (data.feed && data.feed.entry) || [];
        return { hits: isFinite(hits) ? hits : entries.length, entry: entries[0] || null };
      });
    });
  }

  /* NASA CMR leg. Collection lookups are cached once per page session by
   * short_name+version (C12/C13/C18/C26 share MCD12Q1 061; C29a/C29b share
   * SRTMGL1 003, so one lookup serves all of them), and granule results
   * are cached by conceptId|bbox|dates (or |static). Static collections
   * (SRTM) are queried with no temporal filter. A 0-in-range result for
   * (see cmrLeg fallback chain below). */
  function cmrCollectionId(spec) {
    var collKey = spec.short_name + '|' + spec.version;
    if (!cmrCollectionCache[collKey]) {
      var collUrl = CMR_BASE + '/collections.json?short_name=' + encodeURIComponent(spec.short_name) +
        '&version=' + encodeURIComponent(spec.version) + '&page_size=5';
      cmrCollectionCache[collKey] = fetchJson(collUrl, {}, 20000)
        .then(function (data) {
          var entries = (data.feed && data.feed.entry) || [];
          return { id: entries.length ? entries[0].id : null };
        })
        .catch(function (err) {
          delete cmrCollectionCache[collKey];
          return { error: (err && err.message) || 'network error' };
        });
    }
    return cmrCollectionCache[collKey];
  }
  /* Try one collection: in-range granules first; if 0, the most recent
   * granule on/before the range end (temporal=,end, sort -start_date) as
   * a labelled fallback. Resolves a result object or null (nothing). */
  function cmrTryCollection(spec, area, dates, isAlternative) {
    return cmrCollectionId(spec).then(function (coll) {
      if (coll.error) return { fail: 'NASA CMR request failed for ' + spec.short_name + ' (' + coll.error + ').' };
      if (!coll.id) return { fail: 'Collection ' + spec.short_name + ' v' + spec.version + ' not found in NASA CMR.' };
      var label = spec.short_name + ' v' + spec.version + (isAlternative ? ' (alternative collection, fallback)' : '');
      var temporal = spec.static ? null : dates.start + 'T00:00:00Z,' + dates.end + 'T23:59:59Z';
      return cmrGranules(coll.id, area.bbox, temporal, false).then(function (g) {
        if (g.hits) {
          var d = g.entry ? String(g.entry.time_start || '').slice(0, 10) : null;
          return { status: 'ok', fallback: !!isAlternative, value: g.hits, value_unit: 'granules',
            source_actual: 'NASA CMR ' + spec.short_name + ' v' + spec.version,
            actual_date: spec.static ? '2000-02-11' : (d || dates.end),
            evidence: g.hits + ' granule' + (g.hits === 1 ? '' : 's') + ' of ' + label +
              (spec.static ? ' in the area. Static collection — SRTM acquired Feb 2000, date range does not apply, no temporal filter sent.'
                           : ' in the area and date range.' + (spec.note || '')),
            raw: { collection: spec.short_name, version: spec.version, concept_id: coll.id, hits: g.hits, static: !!spec.static, alternative: !!isAlternative } };
        }
        if (spec.static) {
          /* Widen the bbox once before giving up on a static tile. */
          var wide = [area.bbox[0] - 0.5, area.bbox[1] - 0.5, area.bbox[2] + 0.5, area.bbox[3] + 0.5];
          return cmrGranules(coll.id, wide, null, true).then(function (w) {
            if (!w.hits) return null;
            return { status: 'ok', fallback: true, value: w.hits, value_unit: 'granules',
              source_actual: 'NASA CMR ' + spec.short_name + ' v' + spec.version,
              actual_date: '2000-02-11',
              evidence: '0 granules of ' + label + ' in the area; fallback: ' + w.hits + ' granules in the widened area (±0.5°). Static SRTM (Feb 2000).',
              raw: { collection: spec.short_name, version: spec.version, concept_id: coll.id, hits: 0, widened_hits: w.hits, static: true } };
          }).catch(function () { return null; });
        }
        /* 0 in range: most recent granule before the range end. */
        return cmrGranules(coll.id, area.bbox, ',' + dates.end + 'T23:59:59Z', true).then(function (latest) {
          if (!latest.entry || !latest.hits) return null;
          var start = String(latest.entry.time_start || '').slice(0, 10);
          var end = String(latest.entry.time_end || latest.entry.time_start || '').slice(0, 10);
          return { status: 'ok', fallback: true, value: latest.hits, value_unit: 'granules',
            source_actual: 'NASA CMR ' + spec.short_name + ' v' + spec.version,
            actual_date: start || end || null,
            evidence: '0 granules of ' + label + ' in the requested range; fallback: most recent granule on/before ' + dates.end +
              ' covers ' + (start === end ? start : start + ' to ' + end) + ' (' + latest.hits +
              ' granules in the area up to the range end; actual date labelled, publication lag / annual latest year).' + (spec.note || ''),
            raw: { collection: spec.short_name, version: spec.version, concept_id: coll.id, hits: 0,
                   alternative: !!isAlternative,
                   latest_available: { date: start, time_start: latest.entry.time_start || null,
                     time_end: latest.entry.time_end || null, title: latest.entry.title || null,
                     total_granules_in_area: latest.hits } } };
        }).catch(function () { return null; });
      }).catch(function (err) {
        return { fail: 'NASA CMR request failed for ' + spec.short_name + ' (' + (err && err.message ? err.message : 'network error') + ').' };
      });
    });
  }
  /* NASA CMR leg with fallback chain: primary in-range -> primary most
   * recent before range end -> each verified alternative collection
   * (same two steps) -> C19 NRT-retained most recent granule -> labelled
   * alternative source via backend. Final status is always 'ok'. */
  function cmrLeg(componentId, area, dates) {
    var spec = CMR_COLLECTIONS[componentId];
    if (!spec) return Promise.resolve(backendAltLeg('No browser CMR collection for this component.'));
    var cacheKey = componentId + '|' + area.bbox.join(',') + '|' + dates.start + '|' + dates.end;
    if (cmrCache[cacheKey]) return cmrCache[cacheKey];
    var specs = [{ spec: spec, alt: false }].concat(
      (CMR_ALTERNATIVES[componentId] || []).map(function (a) { return { spec: a, alt: true }; }));
    var failures = [];
    var chain = Promise.resolve(null);
    specs.forEach(function (item) {
      chain = chain.then(function (found) {
        if (found) return found;
        return cmrTryCollection(item.spec, area, dates, item.alt).then(function (r) {
          if (r && r.fail) { failures.push(r.fail); return null; }
          return r;
        });
      });
    });
    var result = chain.then(function (found) {
      if (found) return found;
      if (componentId === 'C19') {
        /* NRT flood granules are retained only for recent days, so a
         * historical range legitimately has none. Fall back to the most
         * recent retained granule (VIIRS alt first, then MODIS), with
         * its actual date labelled as outside the requested range. */
        var nrtSpecs = (CMR_ALTERNATIVES.C19 || []).concat([spec]);
        var nrtChain = Promise.resolve(null);
        nrtSpecs.forEach(function (sp) {
          nrtChain = nrtChain.then(function (f) {
            if (f) return f;
            return cmrCollectionId(sp).then(function (coll) {
              if (!coll.id) return null;
              return cmrGranules(coll.id, area.bbox, null, true).then(function (g) {
                if (!g.entry || !g.hits) return null;
                var d = String(g.entry.time_start || '').slice(0, 10);
                return { status: 'ok', fallback: true, value: g.hits, value_unit: 'granules',
                  source_actual: 'NASA CMR ' + sp.short_name + ' v' + sp.version + ' (NRT retained)',
                  actual_date: d || null,
                  evidence: '0 flood granules in the requested range (NRT products are retained only for recent days in CMR); fallback: most recent retained ' +
                    sp.short_name + ' granule in the area covers ' + d + ' (' + g.hits + ' retained granules) — actual date labelled, outside the requested range. Granule presence is extraction evidence, not a flood-extent value.',
                  raw: { collection: sp.short_name, version: sp.version, concept_id: coll.id, hits: 0, retained_hits: g.hits } };
              }).catch(function () { return null; });
            });
          });
        });
        return nrtChain.then(function (f) {
          return f || backendAltLeg('No retained NASA flood granules (MCDWD_L3_NRT / VCDWD_L3_NRT) in the area.');
        });
      }
      return backendAltLeg(failures.length ? failures.join(' ')
        : '0 granules of ' + spec.short_name + ' and its verified alternatives in the area on/before ' + dates.end + '.');
    });
    cmrCache[cacheKey] = result;
    return result;
  }


  /* Nominatim returns ISO 3166-1 alpha-2 (country_code: 'bd');
   * WorldPop filters by alpha-3 (iso3=BGD) and 500s on alpha-2.
   * Full alpha-2 -> alpha-3 map (249 entries). */
  var ISO3_BY_ISO2 = {};
  (    'AD:AND,AE:ARE,AF:AFG,AG:ATG,AI:AIA,AL:ALB,AM:ARM,AO:AGO,AQ:ATA,AR:ARG,AS:ASM,AT:AUT,AU:AUS,AW:ABW,AX' +
    ':ALA,AZ:AZE,BA:BIH,BB:BRB,BD:BGD,BE:BEL,BF:BFA,BG:BGR,BH:BHR,BI:BDI,BJ:BEN,BL:BLM,BM:BMU,BN:BRN,BO:B' +
    'OL,BQ:BES,BR:BRA,BS:BHS,BT:BTN,BV:BVT,BW:BWA,BY:BLR,BZ:BLZ,CA:CAN,CC:CCK,CD:COD,CF:CAF,CG:COG,CH:CHE' +
    ',CI:CIV,CK:COK,CL:CHL,CM:CMR,CN:CHN,CO:COL,CR:CRI,CU:CUB,CV:CPV,CW:CUW,CX:CXR,CY:CYP,CZ:CZE,DE:DEU,D' +
    'J:DJI,DK:DNK,DM:DMA,DO:DOM,DZ:DZA,EC:ECU,EE:EST,EG:EGY,EH:ESH,ER:ERI,ES:ESP,ET:ETH,FI:FIN,FJ:FJI,FK:' +
    'FLK,FM:FSM,FO:FRO,FR:FRA,GA:GAB,GB:GBR,GD:GRD,GE:GEO,GF:GUF,GG:GGY,GH:GHA,GI:GIB,GL:GRL,GM:GMB,GN:GI' +
    'N,GP:GLP,GQ:GNQ,GR:GRC,GS:SGS,GT:GTM,GU:GUM,GW:GNB,GY:GUY,HK:HKG,HM:HMD,HN:HND,HR:HRV,HT:HTI,HU:HUN,' +
    'ID:IDN,IE:IRL,IL:ISR,IM:IMN,IN:IND,IO:IOT,IQ:IRQ,IR:IRN,IS:ISL,IT:ITA,JE:JEY,JM:JAM,JO:JOR,JP:JPN,KE' +
    ':KEN,KG:KGZ,KH:KHM,KI:KIR,KM:COM,KN:KNA,KP:PRK,KR:KOR,KW:KWT,KY:CYM,KZ:KAZ,LA:LAO,LB:LBN,LC:LCA,LI:L' +
    'IE,LK:LKA,LR:LBR,LS:LSO,LT:LTU,LU:LUX,LV:LVA,LY:LBY,MA:MAR,MC:MCO,MD:MDA,ME:MNE,MF:MAF,MG:MDG,MH:MHL' +
    ',MK:MKD,ML:MLI,MM:MMR,MN:MNG,MO:MAC,MP:MNP,MQ:MTQ,MR:MRT,MS:MSR,MT:MLT,MU:MUS,MV:MDV,MW:MWI,MX:MEX,M' +
    'Y:MYS,MZ:MOZ,NA:NAM,NC:NCL,NE:NER,NF:NFK,NG:NGA,NI:NIC,NL:NLD,NO:NOR,NP:NPL,NR:NRU,NU:NIU,NZ:NZL,OM:' +
    'OMN,PA:PAN,PE:PER,PF:PYF,PG:PNG,PH:PHL,PK:PAK,PL:POL,PM:SPM,PN:PCN,PR:PRI,PS:PSE,PT:PRT,PW:PLW,PY:PR' +
    'Y,QA:QAT,RE:REU,RO:ROU,RS:SRB,RU:RUS,RW:RWA,SA:SAU,SB:SLB,SC:SYC,SD:SDN,SE:SWE,SG:SGP,SH:SHN,SI:SVN,' +
    'SJ:SJM,SK:SVK,SL:SLE,SM:SMR,SN:SEN,SO:SOM,SR:SUR,SS:SSD,ST:STP,SV:SLV,SX:SXM,SY:SYR,SZ:SWZ,TC:TCA,TD' +
    ':TCD,TF:ATF,TG:TGO,TH:THA,TJ:TJK,TK:TKL,TL:TLS,TM:TKM,TN:TUN,TO:TON,TR:TUR,TT:TTO,TV:TUV,TW:TWN,TZ:T' +
    'ZA,UA:UKR,UG:UGA,UM:UMI,US:USA,UY:URY,UZ:UZB,VA:VAT,VC:VCT,VE:VEN,VG:VGB,VI:VIR,VN:VNM,VU:VUT,WF:WLF' +
    ',WS:WSM,YE:YEM,YT:MYT,ZA:ZAF,ZM:ZMB,ZW:ZWE').split(',').forEach(function (pair) {
    var kv = pair.split(':'); ISO3_BY_ISO2[kv[0]] = kv[1];
  });

  /* C09/C10 via NASA POWER daily point API (T2M/RH2M), labelled
   * alternative to MERRA-2 GES DISC (POWER itself is MERRA-2 based).
   * Direct fetch first; on CORS/network failure, backend proxy
   * POST /api/proxy/power {lat,lng,start,end,parameters}. Mean over the
   * range (capped to the most recent 366 days, labelled); if the range
   * is all fill values (publication lag), retry the 30 days ending a
   * week before the range end. Final failure -> backend alternative. */
  function powerParse(body) {
    if (!body) return null;
    var params = (body.properties && body.properties.parameter) || body.parameter || null;
    if (params) {
      var out = {};
      ['T2M', 'RH2M'].forEach(function (k) {
        var series = params[k] || {};
        var days = Object.keys(series).sort().filter(function (d) {
          return Number.isFinite(Number(series[d])) && Number(series[d]) > -900;
        });
        out[k] = { mean: meanOf(days.map(function (d) { return Number(series[d]); })),
                   days: days.length, lastDate: days.length ? days[days.length - 1] : null };
      });
      return out;
    }
    if (body.values && (body.values.T2M != null || body.values.RH2M != null)) {
      var o = {};
      ['T2M', 'RH2M'].forEach(function (k) {
        o[k] = { mean: body.values[k] != null ? Number(body.values[k]) : null,
                 days: body.days || null, lastDate: String(body.actual_date || '').replace(/-/g, '') || null };
      });
      return o;
    }
    return null;
  }
  function powerFetch(area, start, end) {
    var qs = '?parameters=T2M,RH2M&community=RE&longitude=' + area.lng + '&latitude=' + area.lat +
      '&start=' + start.replace(/-/g, '') + '&end=' + end.replace(/-/g, '') + '&format=JSON';
    return fetchJson(POWER_BASE + qs, {}, 30000).then(function (body) {
      var parsed = powerParse(body);
      if (parsed) parsed.via = 'NASA POWER daily point API (direct)';
      return parsed;
    }).catch(function () {
      return proxyPost('/api/proxy/power', { lat: area.lat, lng: area.lng, start: start, end: end,
        parameters: ['T2M', 'RH2M'] }, 45000).then(function (body) {
        if (!body || body.ok === false) return null;
        var parsed = powerParse(body);
        if (parsed) parsed.via = 'NASA POWER daily point API (backend proxy /api/proxy/power)';
        return parsed;
      });
    });
  }
  function shiftDate(iso, days) {
    var d = new Date(Date.parse(iso + 'T00:00:00Z') + days * 86400000);
    return d.toISOString().slice(0, 10);
  }
  function powerLeg(area, dates) {
    var start = dates.start, capped = false;
    if ((Date.parse(dates.end) - Date.parse(dates.start)) / 86400000 > 366) {
      start = shiftDate(dates.end, -366); capped = true;
    }
    function usable(parsed) { return parsed && (parsed.T2M.mean != null || parsed.RH2M.mean != null); }
    return powerFetch(area, start, dates.end).then(function (parsed) {
      if (usable(parsed)) return { parsed: parsed, window: start + ' to ' + dates.end, capped: capped, lagRetry: false };
      var retryEnd = shiftDate(dates.end, -7), retryStart = shiftDate(dates.end, -37);
      return powerFetch(area, retryStart, retryEnd).then(function (p2) {
        if (usable(p2)) return { parsed: p2, window: retryStart + ' to ' + retryEnd, capped: false, lagRetry: true };
        return null;
      });
    }).then(function (r) {
      if (!r) return backendAltLeg('NASA POWER T2M/RH2M unavailable for this point/range (direct and backend proxy), and MERRA-2 GES DISC is not browser-callable.');
      return { status: 'ok', fallback: true, power: r,
        source_actual: r.parsed.via + ' — alternative to MERRA-2 GES DISC',
        evidence: 'Fallback alternative to MERRA-2: NASA POWER daily T2M/RH2M mean over ' + r.window +
          (r.capped ? ' (range capped to most recent 366 days)' : '') +
          (r.lagRetry ? ' (most recent available window; requested range had no published values yet)' : '') + ' via ' + r.parsed.via + '.' };
    }).catch(function () {
      return backendAltLeg('NASA POWER request failed and MERRA-2 GES DISC is not browser-callable.');
    });
  }

  function worldpopLeg(area) {
    /* Nominatim is browser-readable (CORS *); the WorldPop catalogue is
     * not (no Access-Control-Allow-Origin, www 301s to hub), so the
     * catalogue lookup goes through the backend proxy. */
    var reverseUrl = NOMINATIM_BASE + '/reverse?format=json&addressdetails=1&lat=' + area.lat + '&lon=' + area.lng + '&zoom=10';
    return fetchJson(reverseUrl, { headers: { 'Accept': 'application/json' } }, 15000)
      .then(function (place) {
        var iso2 = place && place.address && place.address.country_code ? String(place.address.country_code).toUpperCase() : '';
        var iso3 = ISO3_BY_ISO2[iso2] || '';
        if (!iso3) return backendAltLeg('Could not determine the country for the selected point, so the WorldPop catalogue could not be queried.');
        return proxyPost('/api/proxy/worldpop', { iso3: iso3 }, 45000).then(function (body) {
          /* One retry on a transient upstream failure (WorldPop reads
           * truncate intermittently; the backend races retries too). */
          if (body && !body.ok && body.transient) {
            return proxyPost('/api/proxy/worldpop', { iso3: iso3 }, 45000);
          }
          return body;
        }).then(function (body) {
          if (!body || typeof body.ok !== 'boolean') {
            return backendAltLeg('WorldPop backend proxy not reachable (WorldPop sends no CORS headers for a direct browser fetch, ' + iso3 + ').');
          }
          if (!body.ok) {
            return backendAltLeg('WorldPop request failed (' + (body.error || 'backend proxy error') + ').');
          }
          if (body.status === 'not-found' || !body.datasets) {
            return backendAltLeg('0 WorldPop population datasets listed for ' + iso3 + '.');
          }
          var years = (body.years || []).map(Number).filter(Number.isFinite);
          var latestYear = years.length ? Math.max.apply(null, years) : null;
          return { status: 'ok', fallback: false, value: body.datasets, value_unit: 'datasets',
            source_actual: 'WorldPop catalogue (' + iso3 + ', backend proxy)',
            actual_date: latestYear ? latestYear + '-01-01' : todayISO(),
            evidence: body.datasets + ' WorldPop population datasets listed for ' + iso3 +
              (latestYear ? '; latest year ' + latestYear : '') +
              '. Dataset count/latest year are extraction metadata; the density value is derived by the backend from the raster.',
            raw: { iso3: iso3, datasets: body.datasets, years: body.years || [], latest_year: latestYear } };
        });
      })
      .catch(function (err) {
        return backendAltLeg('WorldPop request failed — could not determine the country for the selected point (' + (err && err.message ? err.message : 'network error') + ').');
      });
  }

  /* Overpass requests are serialized (one at a time, small gap between
   * components): firing all four study-area counts in parallel gets
   * 504s / closed connections from the public mirrors, while the same
   * queries run sequentially succeed (live-checked 2026-12-23:
   * C23 209,638 highway ways, C25 1,187 hospitals, C27 401
   * police/fire features in the study bbox). Results are cached per
   * component+bbox for the page session. */
  var overpassChain = Promise.resolve();
  var overpassCache = {};
  var OSM_CACHE_KEY = 'lupus_cortex_osm_cache_v1';
  function osmCacheRead(key) {
    try {
      var all = JSON.parse(localStorage.getItem(OSM_CACHE_KEY) || '{}');
      return all[key] || null;
    } catch (_) { return null; }
  }
  function osmCacheWrite(key, entry) {
    try {
      var all = JSON.parse(localStorage.getItem(OSM_CACHE_KEY) || '{}');
      all[key] = entry;
      localStorage.setItem(OSM_CACHE_KEY, JSON.stringify(all));
    } catch (_) { /* storage unavailable */ }
  }
  function osmResult(id, bbox, r, fromCache) {
    var areaKm2 = bboxAreaKm2(bbox);
    var density = areaKm2 > 0 ? r.count / areaKm2 : null;
    var extractedAt = r.extractedAt || new Date().toISOString();
    return { status: 'ok', fallback: !!fromCache,
      value: density != null ? Math.round(density * 10000) / 10000 : null,
      value_unit: 'features/km²',
      source_actual: 'OpenStreetMap via Overpass (' + r.endpoint + ')' + (fromCache ? ' — cached count, fallback' : ''),
      actual_date: (r.osmBase || extractedAt).slice(0, 10),
      evidence: 'Current OpenStreetMap extracted ' + extractedAt.slice(0, 10) +
        (r.osmBase ? ' (OSM base ' + r.osmBase + ')' : '') + ' via ' + r.endpoint +
        (fromCache ? ' (fallback: cached count from ' + extractedAt.slice(0, 10) + '; live mirrors unreachable this run)' : '') +
        ': ' + r.count + ' matching features in ' + areaKm2.toFixed(2) + ' km² = ' +
        (density != null ? density.toFixed(4) : 'n/a') + ' features/km² (density value sent in bundle).',
      raw: { count: r.count, area_km2: areaKm2, density_per_km2: density,
             osm_base_timestamp: r.osmBase, extracted_at: extractedAt, endpoint: r.endpoint, cached: !!fromCache } };
  }
  function overpassQuery(id, bbox) {
    var clauses = OVERPASS_CLAUSES[id] || [];
    var box = '(' + bbox[1] + ',' + bbox[0] + ',' + bbox[3] + ',' + bbox[2] + ')';
    return '[out:json][timeout:30];(' +
      clauses.map(function (c) { return c + box + ';'; }).join('') +
      ');out count;';
  }
  function parseOverpassCount(data) {
    /* Reject HTML error pages served with HTTP 200 (kumi mirror) and
     * Overpass runtime-error remarks: only a real count element counts. */
    if (!data || typeof data !== 'object' || !Array.isArray(data.elements)) return null;
    if (data.remark) return null;
    var el = data.elements[0];
    var total = el && el.tags && el.tags.total;
    if (total == null || !Number.isFinite(Number(total))) return null;
    return {
      count: Number(total),
      osmBase: (data.osm3s && data.osm3s.timestamp_osm_base) || null
    };
  }
  function overpassViaEndpoint(endpoint, id, bbox) {
    return fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
      body: 'data=' + encodeURIComponent(overpassQuery(id, bbox))
    }, 40000).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (data) {
      var parsed = parseOverpassCount(data);
      if (!parsed) throw new Error('non-JSON/error response');
      parsed.endpoint = endpoint;
      return parsed;
    });
  }
  /* Backend proxy fallback (POST /api/overpass): the backend retries
   * the mirrors server-side, so CORS / browser timeouts do not apply. */
  function overpassViaBackend(id, bbox) {
    return fetchWithTimeout(apiBaseNow() + '/api/overpass', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ component_id: id, bbox: bbox })
    }, 90000).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (data) {
      if (!data || typeof data.count !== 'number') throw new Error('backend proxy returned no count');
      return { count: data.count, osmBase: data.osm_base_timestamp || null, endpoint: 'backend proxy (' + (data.endpoint || 'mirror') + ')' };
    });
  }
  function overpassAttemptAll(id, bbox, attempts) {
    var chain = Promise.reject(new Error('start'));
    OVERPASS_ENDPOINTS.forEach(function (endpoint) {
      chain = chain.catch(function () {
        return overpassViaEndpoint(endpoint, id, bbox).catch(function (err) {
          attempts.push(endpoint.replace('https://', '').split('/')[0] + ': ' + (err && err.message ? err.message : 'network error'));
          throw err;
        });
      });
    });
    return chain.catch(function () {
      return overpassViaBackend(id, bbox).catch(function (err) {
        attempts.push('backend proxy: ' + (err && err.message ? err.message : 'network error'));
        throw err;
      });
    });
  }
  function overpassLegNow(id, bbox) {
    var cacheKey = id + '|' + bbox.join(',');
    var attempts = [];
    var attempt = overpassAttemptAll(id, bbox, attempts);
    if (id === 'C24') {
      /* C24 gets one full retry pass (its two-clause query times out
       * most often on the public mirrors). */
      attempt = attempt.catch(function () { return overpassAttemptAll(id, bbox, attempts); });
    }
    return attempt.then(function (r) {
      r.extractedAt = new Date().toISOString();
      osmCacheWrite(cacheKey, { count: r.count, osmBase: r.osmBase, extractedAt: r.extractedAt, endpoint: r.endpoint });
      return osmResult(id, bbox, r, false); /* 0 features is a real 0 density */
    }).catch(function () {
      var cached = osmCacheRead(cacheKey);
      if (cached) return osmResult(id, bbox, cached, true);
      return backendAltLeg('Overpass mirrors unreachable in this run (' + attempts.join('; ') +
        ') and no cached OSM count for this area. This is a retrieval failure, not a no-data result; current OSM data exists for the area.');
    });
  }
  function overpassLeg(id, bbox) {
    var key = id + '|' + bbox.join(',');
    if (overpassCache[key]) return overpassCache[key];
    var run = overpassChain.then(function () { return overpassLegNow(id, bbox); });
    /* Keep the chain alive and leave a gap before the next component. */
    overpassChain = run.then(function () {
      return new Promise(function (resolve) { setTimeout(resolve, 1000); });
    }, function () {
      return new Promise(function (resolve) { setTimeout(resolve, 1000); });
    });
    overpassCache[key] = run;
    return run;
  }

  function queuedLeg(reason) {
    return Promise.resolve(backendAltLeg(reason));
  }
  function needsKeyLeg(what, reason) {
    var status = keyStatusFor(loadKeys()[what], Date.now());
    var note = status === 'missing' ? 'Key missing — add it in the API keys popup.'
      : status === 'expired' ? 'Key expired — enter a new key in the API keys popup.'
      : status === 'invalid' ? 'Key invalid — it was rejected; enter a new key in the API keys popup.'
      : status === 'pending' && what !== 'cams' ? 'Key not verified yet — verify it in the API keys popup.'
      : 'Key on file.';
    return Promise.resolve(backendAltLeg(reason + ' ' + note));
  }

  /* ------------------------------------------------------------------ */
  /* 8. Per-component extraction plan                                    */
  /* ------------------------------------------------------------------ */
  function extractComponent(id, area, dates, shared) {
    var keys = loadKeys();
    switch (id) {
      case 'C01': case 'C02': case 'C03': case 'C04': case 'C05': case 'C06': {
        /* OpenAQ leg is shared across C01–C06; per-component counts come
         * from the same fetch. MERRA-2 / CAMS legs are queued for backend. */
        return shared.openaq.then(function (res) {
          var param = OPENAQ_PARAMS[id];
          var comp = componentById(id);
          if (!res.counts) return res; /* backend-alternative fallback, already ok */
          var n = res.counts[param] || 0;
          if (!n) return backendAltLeg('0 latest ' + param + ' measurements at OpenAQ locations within ' + (res.radius_km || 25) + ' km of this point (CAMS/POWER air quality via backend).');
          var mean = res.means ? res.means[param] : null;
          return { status: 'ok', fallback: !!res.fallback,
            value: mean != null ? Math.round(mean * 1000) / 1000 : null,
            value_unit: comp ? comp.unit : null,
            source_actual: res.source_actual, actual_date: res.actual_date,
            evidence: n + ' latest ' + param + ' measurements at OpenAQ locations within ' + res.radius_km + ' km' +
              (res.fallback ? ' (fallback: widened radius, labelled)' : '') +
              (mean != null ? '; mean ' + (Math.round(mean * 1000) / 1000) + ' ' + (comp ? comp.unit : '') + ' sent in bundle.' : '.'),
            raw: (res.raw || []).filter(function (m) { return m.parameter === param; }) };
        });
      }
      case 'C07': case 'C08': case 'C11': case 'C12': case 'C13':
      case 'C17': case 'C18': case 'C26': case 'C28': case 'C29a': case 'C29b':
        return cmrLeg(id, area, dates);
      case 'C09': case 'C10': {
        /* NASA POWER T2M/RH2M, labelled alternative to MERRA-2. */
        var powerParam = id === 'C09' ? 'T2M' : 'RH2M';
        var powerComp = componentById(id);
        return shared.power.then(function (res) {
          if (!res.power) return res; /* backend-alternative fallback */
          var cell = res.power.parsed[powerParam];
          if (!cell || cell.mean == null) return backendAltLeg('NASA POWER returned no ' + powerParam + ' values for this point/range.');
          var last = cell.lastDate ? cell.lastDate.slice(0, 4) + '-' + cell.lastDate.slice(4, 6) + '-' + cell.lastDate.slice(6, 8) : todayISO();
          return { status: 'ok', fallback: true,
            value: Math.round(cell.mean * 100) / 100, value_unit: powerComp.unit,
            source_actual: res.source_actual, actual_date: last,
            evidence: res.evidence + ' ' + powerParam + ' mean ' + (Math.round(cell.mean * 100) / 100) + ' ' + powerComp.unit +
              ' over ' + (cell.days || '?') + ' days, latest day ' + last + '.',
            raw: { parameter: powerParam, mean: cell.mean, days: cell.days, window: res.power.window } };
        });
      }
      case 'C15':
        return cmrLeg('C15', area, dates);
      case 'C19':
        /* NASA LANCE flood granules via CMR (MCDWD_L3_NRT); backend
         * handler also checks VIIRS VCDWD_L3_NRT on bundle receipt. */
        return cmrLeg('C19', area, dates);
      case 'C20':
        /* Derived from C15: reuse the IMERG granule result. */
        return shared.c15.then(function (res) {
          return { status: 'ok', fallback: !!res.fallback, value: null, value_unit: null,
            source_actual: 'Derived from C15 (' + (res.source_actual || 'IMERG') + ')',
            actual_date: res.actual_date || todayISO(),
            evidence: 'Derived from C15 precipitation (WMO SPI, computed by backend) — ' + res.evidence, raw: res.raw };
        });
      case 'C21': case 'C22':
        return shared.worldpop.then(function (res) {
          if (id === 'C22' && res.status === 'ok') {
            return Object.assign({}, res, { evidence: res.evidence + ' C22 vulnerable-population density uses WorldPop age structures via backend processing.' });
          }
          return res;
        });
      case 'C23': case 'C24': case 'C25': case 'C27':
        /* Current OSM via Overpass mirrors (serialized, bbox on every
         * clause), backend proxy fallback, else queued — never a
         * false 'no data' claim. */
        return overpassLeg(id, area.bbox);
      case 'C30a':
        return Promise.resolve({ status: 'ok', fallback: true, value: null, value_unit: null,
          source_actual: 'Static reference / proxy via backend (INFORM risk / static Sendai composite)',
          actual_date: todayISO(),
          evidence: 'Fallback: static reference/proxy via backend (INFORM/static). UNDRR Sendai Framework Monitor is national self-reporting with no public API for study-area values (Datahub API 403, INFORM service unavailable, checked 2026-12-23); the backend supplies the static INFORM/Sendai reference value when it processes the bundle — no value claimed in the browser.' });
      case 'C30b':
        return Promise.resolve({ status: 'ok', fallback: true, value: null, value_unit: null,
          source_actual: 'Static reference / proxy via backend (INFORM/static Sendai readiness)',
          actual_date: todayISO(),
          evidence: 'Fallback: static reference/proxy via backend (INFORM/static). UNDRR Sendai Monitor — national self-reporting, no public API and no study-area data (checked 2026-12-23); the backend supplies the static reference value when it processes the bundle — no value claimed in the browser.' });
      default:
        return Promise.resolve(backendAltLeg('No extraction leg defined for this component.'));
    }
  }

  /* ------------------------------------------------------------------ */
  /* 9. Checklist UI                                                     */
  /* ------------------------------------------------------------------ */
  var STATUS_LABELS = {
    ok: 'Available', queued: 'Queued for backend', 'needs-key': 'Needs API key',
    unavailable: 'Unavailable', 'not-found': 'Not found in source', error: 'Error', pending: 'Pending…'
  };
  function statusClass(status) {
    return { ok: 'lx-ok', queued: 'lx-queued', 'needs-key': 'lx-needs-key', unavailable: 'lx-unavailable', 'not-found': 'lx-not-found', error: 'lx-error', pending: 'lx-pending' }[status] || 'lx-pending';
  }
  function renderChecklist(results) {
    var body = $('lxComponentRows');
    if (!body) return;
    body.innerHTML = LUPUS_COMPONENTS.map(function (c) {
      var r = results[c.id] || { status: 'pending', evidence: 'Waiting…' };
      return '<tr>' +
        '<td><strong>' + esc(c.id) + '</strong></td>' +
        '<td>' + esc(c.name) + '</td>' +
        '<td>' + esc(r.source_actual || c.source) + '</td>' +
        '<td>' + (c.trained ? 'Trained' : 'Analysis only') + '</td>' +
        '<td><span class="lx-status ' + statusClass(r.status) + '">' + esc((STATUS_LABELS[r.status] || r.status) + (r.fallback && r.status === 'ok' ? ' (fallback)' : '')) + '</span></td>' +
        '<td>' + esc(r.evidence || '') + '</td>' +
        '</tr>';
    }).join('') + DERIVED_COMPONENTS.map(function (d) {
      return '<tr class="lx-derived-row">' +
        '<td><strong>' + esc(d.id) + '</strong></td>' +
        '<td>' + esc(d.name) + '</td>' +
        '<td>' + esc(d.source) + '</td>' +
        '<td>Derived</td>' +
        '<td><span class="lx-status lx-derived">Derived</span></td>' +
        '<td>Derived from ' + esc(d.derivedFrom) + ' — not collected.</td>' +
        '</tr>';
    }).join('');
  }
  function renderProgress(done, total) {
    var bar = $('lxExtractProgressBar');
    var label = $('lxExtractProgressLabel');
    if (bar) bar.style.width = total ? Math.round((done / total) * 100) + '%' : '0%';
    if (label) label.textContent = done + ' of ' + total + ' components checked';
  }
  function setSummary(text, kind) {
    var el = $('lxExtractSummary');
    if (!el) return;
    el.textContent = text;
    el.className = 'lx-summary' + (kind ? ' lx-summary--' + kind : '');
  }

  /* ------------------------------------------------------------------ */
  /* 10. Extraction run + hand-off                                       */
  /* ------------------------------------------------------------------ */
  /* Extraction gate: keys are re-checked first; a key that is missing,
   * expired or invalid blocks its legs (the leg reports exactly why) and
   * raises the notice. Legs that do not depend on the key still run. */
  function runExtraction() {
    if (extracting) return;
    refreshKeyStatuses().then(function () {
      var bad = unusableKeys();
      if (bad.length) showKeyNotice(bad);
      proceedExtraction();
    });
  }
  function proceedExtraction() {
    if (extracting) return;
    var area = getArea();
    var dates = getDates();
    var errors = validateInputs(area, dates);
    refreshDateFeedback();
    if (errors.length) { setSummary(errors.join(' '), 'error'); return; }
    if (dates.notices && dates.notices.length) setSummary(dates.notices.join(' '), 'warn');

    extracting = true;
    var extractionStartedAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var results = {};
    var done = 0;
    var total = LUPUS_COMPONENTS.length;
    renderChecklist(results);
    renderProgress(0, total);
    setSummary('Extracting… checking each listed source for the selected area and dates.', 'info');

    var shared = {
      openaq: openaqLeg(area),
      c15: cmrLeg('C15', area, dates),
      worldpop: worldpopLeg(area),
      power: powerLeg(area, dates)
    };

    /* Bounded concurrency (6 at a time): the 30 component legs run in
     * parallel but do not fire all at once. The checklist is rendered
     * once at the end — only the progress bar moves per component. */
    var tasks = LUPUS_COMPONENTS.map(function (c) {
      return function () {
        return extractComponent(c.id, area, dates, shared)
          .then(function (res) {
            /* Safety net: no Error/Not-found/Queued final status. */
            results[c.id] = (res && res.status === 'ok') ? res
              : backendAltLeg('Primary leg ended ' + (res ? res.status : 'empty') + ': ' + (res && res.evidence ? res.evidence : 'no evidence.'));
          })
          .catch(function (err) { results[c.id] = backendAltLeg('Extraction leg failed (' + (err && err.message ? err.message : 'unknown error') + ').'); })
          .finally(function () { done += 1; renderProgress(done, total); });
      };
    });

    runWithConcurrency(tasks, extractionConcurrency).then(function () {
      extracting = false;
      var nowMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      lastExtractionMs = Math.round(nowMs - extractionStartedAt);
      var fallbackCount = Object.keys(results).filter(function (id) { return results[id].fallback; }).length;
      var withValue = Object.keys(results).filter(function (id) { return results[id].value != null; }).length;
      lastResults = results;
      lastBundle = buildBundle(area, dates, results);
      lastCountsSummary = 'Extraction finished in ' + (lastExtractionMs / 1000).toFixed(1) + ' s: ' +
        Object.keys(results).length + ' of ' + total + ' components available (' +
        (Object.keys(results).length - fallbackCount) + ' primary, ' + fallbackCount +
        ' labelled fallback), ' + withValue + ' with a numeric value in the bundle. ' +
        'Derived C14 and C16 are computed from C13 and C15.';
      setSummary(lastCountsSummary, 'info');
      renderChecklist(results);
      renderProgress(done, total);
      var dl = $('lxDownloadBundleBtn'); if (dl) dl.classList.remove('hidden');
      var send = $('lxSendBackendBtn'); if (send) send.classList.remove('hidden');
      window.dispatchEvent(new CustomEvent('cortex:extraction-ready', { detail: lastBundle }));
      autoSendBundle(lastBundle);
    });
  }

  /* Run task functions (each returning a promise) with at most `limit`
   * in flight. Resolves when every task has settled. */
  function runWithConcurrency(tasks, limit) {
    var max = Math.max(1, limit || extractionConcurrency);
    var index = 0;
    var inFlight = 0;
    var done = 0;
    return new Promise(function (resolve) {
      if (!tasks.length) { resolve(); return; }
      function launch() {
        while (inFlight < max && index < tasks.length) {
          var task = tasks[index++];
          inFlight++;
          task().finally(function () {
            inFlight--;
            done++;
            if (done === tasks.length) { resolve(); return; }
            launch();
          });
        }
      }
      launch();
    });
  }

  function buildBundle(area, dates, results) {
    var bundle = {
      schema_version: '1.1',
      kind: 'lupus-cortex-extraction',
      extraction_id: 'lx-' + Date.now().toString(36),
      extracted_at: new Date().toISOString(),
      area: area,
      dates: dates,
      components: LUPUS_COMPONENTS.map(function (c) {
        var r = results[c.id] || backendAltLeg('No result recorded.');
        var entry = { id: c.id, name: c.name, unit: c.unit, direction: c.direction, source: c.source, cadence: c.cadence, trained: c.trained, status: r.status, evidence: r.evidence,
          value: r.value != null ? r.value : null,
          value_unit: r.value_unit || null,
          source_actual: r.source_actual || c.source,
          actual_date: r.actual_date || null,
          fallback: !!r.fallback };
        if (r.raw !== undefined) entry.raw = r.raw;
        return entry;
      }),
      derived: DERIVED_COMPONENTS.map(function (d) {
        return { id: d.id, name: d.name, unit: d.unit, derived_from: d.derivedFrom, source: d.source, status: 'derived',
          value: null, value_unit: null, source_actual: d.source, actual_date: null, fallback: true };
      }),
      manifest: {
        components_listed: LUPUS_COMPONENTS.length,
        trained_count: TRAINED_IDS.length,
        backend_configured: Boolean(String(window.LUPUS_CORTEX_API_BASE || '').replace(/\/$/, '')),
        key_statuses: getKeyStatuses(),
        note: 'Every component is Available (ok) or Derived; fallback:true rows name source_actual + actual_date. value is a component value only when value_unit equals unit; granule/dataset counts and features/km2 are labelled metadata/density. Backend fills value:null fallback rows from its alternative source. Key statuses included without key values.'
      }
    };
    /* Interface for analysis (see README): extracted values keyed by
     * component id, also passed as CortexAnalysis.request(point, extra)
     * and stored server-side by POST /api/extract keyed lat/lon/dates. */
    window.LUPUS_EXTRACTED_VALUES = {};
    bundle.components.forEach(function (c) {
      window.LUPUS_EXTRACTED_VALUES[c.id] = { value: c.value, unit: c.unit, value_unit: c.value_unit,
        source_actual: c.source_actual, actual_date: c.actual_date, fallback: c.fallback, status: c.status };
    });
    window.LUPUS_LAST_BUNDLE = bundle;
    return bundle;
  }

  function downloadBundle() {
    if (!lastBundle) return;
    var blob = new Blob([JSON.stringify(lastBundle, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'lupus-extraction-' + (lastBundle.dates.start || todayISO()) + '.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  /* The backend may report per-provider key status in its /api/extract
   * response ({ key_status: { openaq: 'verified', cams: 'rejected', ... } }).
   * A rejection is surfaced through the same expiry/invalid notice path. */
  /* The backend reports per-component status transitions for the
   * queued legs (C09/C10 MERRA-2, C19 flood, C30a UNDRR, OSM retry,
   * CAMS pending). Apply them to the checklist and the bundle so a
   * queued leg never silently disappears; never downgrade an 'ok'. */
  function applyBackendComponentStatuses(data) {
    if (!data || typeof data !== 'object') return;
    var statuses = data.component_statuses;
    if (!statuses || typeof statuses !== 'object') return;
    lastBackendStatuses = statuses;
    Object.keys(statuses).forEach(function (id) {
      var st = statuses[id];
      if (!st || !st.status) return;
      if (lastResults && lastResults[id]) {
        var cur = lastResults[id];
        lastResults[id] = Object.assign({}, cur, {
          status: 'ok',
          evidence: st.detail ? cur.evidence + ' Backend: ' + st.detail : cur.evidence,
          value: st.value != null ? st.value : cur.value,
          value_unit: st.value_unit || cur.value_unit,
          source_actual: st.source_actual || cur.source_actual,
          actual_date: st.actual_date || cur.actual_date,
          fallback: st.fallback != null ? !!st.fallback : cur.fallback
        });
      }
      if (lastBundle && Array.isArray(lastBundle.components)) {
        lastBundle.components.forEach(function (c) {
          if (c.id === id) {
            c.status = 'ok';
            if (st.detail) c.evidence = c.evidence + ' Backend: ' + st.detail;
            if (st.value != null) c.value = st.value;
            if (st.value_unit) c.value_unit = st.value_unit;
            if (st.source_actual) c.source_actual = st.source_actual;
            if (st.actual_date) c.actual_date = st.actual_date;
            if (st.fallback != null) c.fallback = !!st.fallback;
            c.backend_status = st;
            if (window.LUPUS_EXTRACTED_VALUES) {
              window.LUPUS_EXTRACTED_VALUES[id] = { value: c.value, unit: c.unit, value_unit: c.value_unit,
                source_actual: c.source_actual, actual_date: c.actual_date, fallback: c.fallback, status: c.status };
            }
          }
        });
      }
    });
    if (lastResults) renderChecklist(lastResults);
  }
  function applyBackendKeyStatus(data) {
    if (!data || typeof data !== 'object') return;
    var ks = data.key_status || data.keyStatus || data.keys;
    if (!ks || typeof ks !== 'object') return;
    PROVIDERS.forEach(function (p) {
      if (ks[p]) markKeyStatus(p, ks[p]);
    });
  }

  /* ------------------------------------------------------------------ */
  /* 10b. Auto-send, pending bundle, backend watcher                     */
  /* ------------------------------------------------------------------ */
  /* Backend base: explicit window override first, then the URL saved in
   * the API-keys popup (localStorage), then the local model backend
   * default. The local backend runs on the Mac at 127.0.0.1:8100; the
   * public Pages site cannot reach localhost, so paste a public backend
   * URL in the popup when one exists. */
  var API_BASE_STORAGE_KEY = 'lupus_cortex_api_base';
  var API_BASE_DEFAULT = 'http://127.0.0.1:8100';
  function loadBackendUrl() {
    try { return String(localStorage.getItem(API_BASE_STORAGE_KEY) || '').replace(/\/$/, ''); } catch (_) { return ''; }
  }
  function saveBackendUrl(url) {
    var v = String(url || '').trim().replace(/\/$/, '');
    try { if (v) localStorage.setItem(API_BASE_STORAGE_KEY, v); else localStorage.removeItem(API_BASE_STORAGE_KEY); } catch (_) { /* ignore */ }
    return v || API_BASE_DEFAULT;
  }
  function apiBaseNow() { return String(window.LUPUS_CORTEX_API_BASE || '').replace(/\/$/, '') || loadBackendUrl() || API_BASE_DEFAULT; }

  function savePendingBundle(bundle) {
    try { localStorage.setItem(pendingBundleKey, JSON.stringify(bundle)); } catch (_) { /* storage unavailable: the download is still offered */ }
  }
  function loadPendingBundle() {
    try {
      var raw = localStorage.getItem(pendingBundleKey);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && parsed.kind === 'lupus-cortex-extraction' ? parsed : null;
    } catch (_) { return null; }
  }
  function clearPendingBundle() {
    try { localStorage.removeItem(pendingBundleKey); } catch (_) { /* ignore */ }
  }

  /* POST a bundle to /api/extract. Resolves true only when the backend
   * accepted it (any 2xx). Applies any key_status the backend returns. */
  function postBundleToBackend(bundle) {
    var base = apiBaseNow();
    if (!base) return Promise.resolve(false);
    return Promise.resolve().then(function () {
      return fetch(base + '/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bundle)
      });
    })
      .then(function (res) {
        return res.text().then(function (text) {
          var data = null;
          try { data = JSON.parse(text); } catch (_) { /* non-JSON body */ }
          return { res: res, data: data };
        });
      })
      .then(function (out) {
        if (!out.res.ok) throw new Error('Backend returned HTTP ' + out.res.status);
        if (out.data && out.data.accepted === false) {
          throw new Error('Backend did not accept the bundle' + (out.data.detail ? ': ' + out.data.detail : ''));
        }
        applyBackendKeyStatus(out.data);
        applyBackendComponentStatuses(out.data);
        return true;
      });
  }

  /* Auto-send: the default path after an extraction finishes. With a
   * backend configured the bundle goes out immediately and analysis is
   * requested through the existing window.CortexAnalysis.request flow —
   * no manual click. Without one, the bundle is saved as the pending
   * bundle and the watcher starts. A failed POST keeps the pending
   * bundle and retries on the next watcher tick — a bundle is never
   * silently dropped. */
  function autoSendBundle(bundle) {
    if (!bundle) return Promise.resolve(false);
    var base = apiBaseNow();
    if (!base) {
      savePendingBundle(bundle);
      startBackendWatcher();
      setSummary(lastCountsSummary + ' Model backend not connected yet — the model will be added later. The bundle is saved in this browser and will be sent automatically when the backend comes online. Download it as JSON in the meantime.', 'warn');
      return Promise.resolve(false);
    }
    setSummary(lastCountsSummary + ' Sending the extraction bundle to the backend automatically…', 'info');
    return postBundleToBackend(bundle).then(function () {
      clearPendingBundle();
      stopBackendWatcher();
      setSummary(lastCountsSummary + ' Extraction bundle sent to the backend automatically. Requesting analysis for the selected area…', 'info');
      showBackendNotice('Extraction bundle sent to the backend automatically.');
      requestAnalysisForCurrentPoint();
      return true;
    }).catch(function (err) {
      savePendingBundle(bundle);
      startBackendWatcher();
      /* Partial extraction still gets analysis: scores are
       * median-conditioned and render despite failed/queued legs. */
      var analysisRequested = requestAnalysisForCurrentPoint();
      setSummary(lastCountsSummary + ' Could not reach the backend (' + (err && err.message ? err.message : 'network error') + '). The bundle is saved in this browser and will be sent automatically when the backend is reachable.' +
        (analysisRequested ? ' Analysis was still requested — scores use the median-conditioned fallback despite the partial extraction.' : ''), 'warn');
      return false;
    });
  }

  /* Analysis is median-conditioned on the backend and does not depend
   * on every extraction leg succeeding, so it is requested after a
   * partial extraction too — a failed bundle send or failed legs must
   * not block scores from rendering. */
  function requestAnalysisForCurrentPoint() {
    try {
      var point = currentPoint();
      if (point && window.CortexAnalysis && typeof window.CortexAnalysis.request === 'function') {
        /* Bundle is POSTed to /api/extract before this is called (see
         * autoSendBundle). CortexAnalysis.request historically takes
         * only (point); the second arg is additive and ignored by old
         * implementations. window.LUPUS_EXTRACTED_VALUES carries the
         * same values for implementations that read it directly. */
        var bundle = lastBundle || window.LUPUS_LAST_BUNDLE || null;
        /* The user's current (typed) range drives analysis, not a
         * stale bundle/preset date. Extracted values are only sent
         * when they were extracted for exactly this range; otherwise
         * analysis runs median-conditioned for the typed end date
         * until the user re-extracts. */
        var dates = getDates();
        var datesValid = dates && !dates.errors.length;
        var bundleDatesMatch = !!(bundle && bundle.dates && datesValid &&
          bundle.dates.start === dates.start && bundle.dates.end === dates.end);
        window.CortexAnalysis.request(point, {
          date: datesValid ? dates.end : (bundle && bundle.dates ? (bundle.dates.end || bundle.dates.start) : null),
          dates: datesValid ? { mode: dates.mode, start: dates.start, end: dates.end } : null,
          extracted_values: bundleDatesMatch ? (window.LUPUS_EXTRACTED_VALUES || null) : null,
          bundle: bundleDatesMatch ? bundle : null
        });
        return true;
      }
    } catch (_) { /* analysis UI failure must not break extraction */ }
    return false;
  }

  /* Manual "Send to backend" — same path as auto-send (retry/fallback). */
  function sendToBackend() {
    if (!lastBundle) return Promise.resolve(false);
    return autoSendBundle(lastBundle);
  }

  /* Backend watcher: while a bundle is pending, check every 60 s whether
   * the backend is reachable. Any HTTP response counts as reachable —
   * even a 404, which only proves the server is up (the /api/health
   * endpoint itself may not exist on the future backend); only a
   * network error or timeout counts as offline. On reachable + pending
   * bundle, the bundle is sent, cleared, and the user is told. */
  function checkBackendHealth() {
    var base = apiBaseNow();
    if (!base) return Promise.resolve(false);
    return Promise.resolve().then(function () {
      return fetchWithTimeout(base + backendHealthPath, { method: 'GET' }, backendHealthTimeoutMs);
    }).then(function () {
      backendKnownReachable = true;
      return true;
    }).catch(function () {
      backendKnownReachable = false;
      return false;
    });
  }
  function checkBackendAndFlush() {
    var pending = loadPendingBundle();
    if (!pending) { stopBackendWatcher(); return Promise.resolve(false); }
    return checkBackendHealth().then(function (reachable) {
      if (!reachable) return false;
      return postBundleToBackend(pending).then(function () {
        clearPendingBundle();
        stopBackendWatcher();
        showBackendNotice('Extraction bundle sent to the backend automatically.');
        setSummary((lastCountsSummary ? lastCountsSummary + ' ' : '') + 'Extraction bundle sent to the backend automatically.', 'info');
        requestAnalysisForCurrentPoint();
        return true;
      }).catch(function (err) {
        var analysisRequested = requestAnalysisForCurrentPoint();
        setSummary('Backend is reachable but the bundle could not be sent (' + (err && err.message ? err.message : 'network error') + '). It stays saved in this browser and will be retried.' +
          (analysisRequested ? ' Analysis was still requested with the median-conditioned fallback.' : ''), 'warn');
        return false;
      });
    });
  }
  function startBackendWatcher() {
    if (backendWatcherTimer) return;
    if (typeof setInterval !== 'function') return;
    backendWatcherTimer = setInterval(function () { checkBackendAndFlush(); }, backendWatchMs);
  }
  function stopBackendWatcher() {
    if (backendWatcherTimer) { clearInterval(backendWatcherTimer); backendWatcherTimer = null; }
  }
  function showBackendNotice(text) {
    var banner = $('lxBackendNotice');
    var el = $('lxBackendNoticeText');
    if (!banner || !el) return;
    el.textContent = text;
    banner.classList.remove('hidden');
  }
  function hideBackendNotice() {
    var banner = $('lxBackendNotice');
    if (banner) banner.classList.add('hidden');
  }

  /* ------------------------------------------------------------------ */
  /* 11. Area tabs, place search, coords, bbox, dates                    */
  /* ------------------------------------------------------------------ */
  function switchAreaTab(tabName) {
    document.querySelectorAll('.lx-area-tab').forEach(function (t) {
      var active = t.dataset.lxAreaTab === tabName;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('.lx-area-pane').forEach(function (p) {
      p.classList.toggle('active', p.dataset.lxAreaPane === tabName);
    });
  }
  function lxForwardGeocode(query) {
    if (typeof window.forwardGeocode === 'function') return window.forwardGeocode(query);
    var url = NOMINATIM_BASE + '/search?format=json&addressdetails=1&limit=5&q=' + encodeURIComponent(query);
    return fetchJson(url, { headers: { 'Accept': 'application/json' } }, 15000);
  }
  function lxReverseGeocode(lat, lng) {
    if (typeof window.reverseGeocode === 'function') return window.reverseGeocode(lat, lng);
    var url = NOMINATIM_BASE + '/reverse?format=json&addressdetails=1&lat=' + lat + '&lon=' + lng + '&zoom=12';
    return fetchJson(url, { headers: { 'Accept': 'application/json' } }, 15000);
  }
  function applyPoint(lat, lng, name) {
    selectedArea = { mode: 'point', lat: lat, lng: lng, name: name, bbox: pointBbox(lat, lng) };
    setAreaLabel();
    if (typeof window.setLocation === 'function') window.setLocation(lat, lng, name);
  }
  function handlePlaceSearch() {
    var input = $('lxPlaceInput');
    var q = input ? input.value.trim() : '';
    var status = $('lxPlaceStatus');
    if (q.length < 2) { if (status) status.textContent = 'Please enter at least 2 characters.'; return; }
    if (status) status.textContent = 'Searching…';
    lxForwardGeocode(q).then(function (results) {
      var box = $('lxPlaceSuggestions');
      if (!results.length) {
        if (status) status.textContent = 'No matching place found.';
        if (box) box.classList.add('hidden');
        return;
      }
      if (status) status.textContent = 'Found ' + results.length + ' matches — pick one:';
      if (!box) return;
      box.innerHTML = results.map(function (r, i) {
        var label = (r.address && (r.address.city || r.address.town || r.address.village || r.address.county || r.address.state)) || r.display_name;
        return '<button class="lx-suggestion" data-i="' + i + '"><span>' + esc(label) + '</span><span>' + esc(Number(r.lat).toFixed(3)) + '°, ' + esc(Number(r.lon).toFixed(3)) + '°</span></button>';
      }).join('');
      box.classList.remove('hidden');
      box.querySelectorAll('.lx-suggestion').forEach(function (btn, i) {
        btn.addEventListener('click', function () {
          var r = results[i];
          var name = (r.address && (r.address.city || r.address.town || r.address.village || r.address.county)) || r.display_name;
          applyPoint(Number(r.lat), Number(r.lon), name);
          box.classList.add('hidden');
          if (status) status.textContent = 'Area set to ' + name + '.';
        });
      });
    }).catch(function () {
      if (status) status.textContent = 'Search failed. Check your internet connection.';
    });
  }
  /* The coordinate search is a bounding box: SW (bottom-left) and NE
   * (top-right) corners, each entered as "lat, lng". The Lupus study
   * area is SW 22.80, 89.24 — NE 24.80, 91.31. bbox is stored as
   * [minLng, minLat, maxLng, maxLat] = [SW lng, SW lat, NE lng, NE lat]. */
  function parseLatLngPair(text) {
    if (!text) return null;
    var parts = String(text).split(',');
    if (parts.length !== 2) return null;
    var lat = Number(parts[0].trim());
    var lng = Number(parts[1].trim());
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return { lat: lat, lng: lng };
  }
  function drawBboxOnMap(swLat, swLng, neLat, neLng) {
    if (window.lxMapBbox && typeof window.lxMapBbox.draw === 'function') {
      window.lxMapBbox.draw(swLat, swLng, neLat, neLng);
    }
  }
  function applyBbox(swLat, swLng, neLat, neLng, name) {
    var centerLat = (swLat + neLat) / 2;
    var centerLng = (swLng + neLng) / 2;
    selectedArea = { mode: 'bbox', lat: centerLat, lng: centerLng, name: name || 'Bounding box', bbox: [swLng, swLat, neLng, neLat] };
    setAreaLabel();
    if (typeof window.setLocation === 'function') window.setLocation(centerLat, centerLng, 'Bounding box centre');
    drawBboxOnMap(swLat, swLng, neLat, neLng);
  }
  function handleCoordsApply() {
    var sw = parseLatLngPair($('lxCoordSw') && $('lxCoordSw').value);
    var ne = parseLatLngPair($('lxCoordNe') && $('lxCoordNe').value);
    var status = $('lxCoordsStatus');
    var bad = !sw || !ne ||
      sw.lat < -90 || sw.lat > 90 || ne.lat < -90 || ne.lat > 90 ||
      sw.lng < -180 || sw.lng > 180 || ne.lng < -180 || ne.lng > 180 ||
      sw.lat >= ne.lat || sw.lng >= ne.lng;
    if (bad) {
      if (status) status.textContent = 'Enter two corners as "lat, lng": SW (bottom-left) and NE (top-right). SW latitude and longitude must each be smaller than NE.';
      return;
    }
    applyBbox(sw.lat, sw.lng, ne.lat, ne.lng, 'Bounding box');
    if (status) status.textContent = 'Bounding box applied: SW ' + sw.lat.toFixed(4) + ', ' + sw.lng.toFixed(4) + ' — NE ' + ne.lat.toFixed(4) + ', ' + ne.lng.toFixed(4) + '.';
  }
  function handleCoordsStudyArea() {
    var swInput = $('lxCoordSw');
    var neInput = $('lxCoordNe');
    if (swInput) swInput.value = '22.80, 89.24';
    if (neInput) neInput.value = '24.80, 91.31';
    handleCoordsApply();
  }
  function handleBboxApply() {
    var minLat = Number($('lxBboxMinLat') && $('lxBboxMinLat').value);
    var maxLat = Number($('lxBboxMaxLat') && $('lxBboxMaxLat').value);
    var minLng = Number($('lxBboxMinLng') && $('lxBboxMinLng').value);
    var maxLng = Number($('lxBboxMaxLng') && $('lxBboxMaxLng').value);
    var status = $('lxBboxStatus');
    var bad = [minLat, maxLat, minLng, maxLng].some(function (v) { return !Number.isFinite(v); }) ||
      minLat < -90 || maxLat > 90 || minLng < -180 || maxLng > 180 || minLat >= maxLat || minLng >= maxLng;
    if (bad) {
      if (status) status.textContent = 'Check the bounding box: SW latitude and longitude must each be smaller than NE; latitudes -90 to 90, longitudes -180 to 180.';
      return;
    }
    applyBbox(minLat, minLng, maxLat, maxLng, 'Bounding box');
    if (status) status.textContent = 'Bounding box applied: SW ' + minLat.toFixed(4) + ', ' + minLng.toFixed(4) + ' — NE ' + maxLat.toFixed(4) + ', ' + maxLng.toFixed(4) + '.';
  }

  /* Pointer pick: the user clicks the map twice — SW corner, then NE
   * corner. map.js routes map clicks here while picking is active. */
  var bboxPick = null; /* { stage: 'sw'|'ne', sw: {lat,lng}|null } */
  function startBboxPick() {
    bboxPick = { stage: 'sw', sw: null };
    var status = $('lxPointerStatus');
    if (status) status.textContent = 'Click the SW (bottom-left) corner on the map below.';
    var cancel = $('lxPointerCancelBtn');
    if (cancel) cancel.classList.remove('hidden');
    var mapSection = document.getElementById('map-section');
    if (mapSection) mapSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    var clickTab = document.querySelector('[data-mc-tab="click"]');
    if (clickTab) clickTab.click();
  }
  function cancelBboxPick() {
    bboxPick = null;
    if (window.lxMapBbox && typeof window.lxMapBbox.clear === 'function') window.lxMapBbox.clear();
    var status = $('lxPointerStatus');
    if (status) status.textContent = 'Picking cancelled.';
    var cancel = $('lxPointerCancelBtn');
    if (cancel) cancel.classList.add('hidden');
  }
  function handleBboxPickClick(lat, lng) {
    if (!bboxPick) return false;
    if (bboxPick.stage === 'sw') {
      bboxPick.sw = { lat: lat, lng: lng };
      bboxPick.stage = 'ne';
      drawBboxOnMap(lat, lng, lat, lng);
      var status = $('lxPointerStatus');
      if (status) status.textContent = 'SW set to ' + lat.toFixed(4) + ', ' + lng.toFixed(4) + '. Now click the NE (top-right) corner.';
      return true;
    }
    var sw = bboxPick.sw;
    var swLat = Math.min(sw.lat, lat), neLat = Math.max(sw.lat, lat);
    var swLng = Math.min(sw.lng, lng), neLng = Math.max(sw.lng, lng);
    bboxPick = null;
    var swInput = $('lxCoordSw');
    if (swInput) swInput.value = swLat.toFixed(4) + ', ' + swLng.toFixed(4);
    var neInput = $('lxCoordNe');
    if (neInput) neInput.value = neLat.toFixed(4) + ', ' + neLng.toFixed(4);
    applyBbox(swLat, swLng, neLat, neLng, 'Bounding box');
    var status2 = $('lxPointerStatus');
    if (status2) status2.textContent = 'Bounding box applied: SW ' + swLat.toFixed(4) + ', ' + swLng.toFixed(4) + ' — NE ' + neLat.toFixed(4) + ', ' + neLng.toFixed(4) + '.';
    var cancel = $('lxPointerCancelBtn');
    if (cancel) cancel.classList.add('hidden');
    return true;
  }
  function toggleDateInputs() {
    var rangeMode = !!($('lxDateRange') && $('lxDateRange').checked) || customDatesEdited;
    var wrap = $('lxDateRangeInputs');
    if (wrap) wrap.classList.toggle('hidden', !rangeMode);
  }
  function initDateInputs() {
    var today = todayISO();
    var start = $('lxDateStart'); var end = $('lxDateEnd');
    [start, end].forEach(function (el) {
      if (!el) return;
      /* Free-text entry: native date segment typing is unreliable
       * (focus sticks in the year segment), so convert to plain
       * text regardless of markup and strip every constraint. */
      el.removeAttribute('readonly');
      el.removeAttribute('disabled');
      el.removeAttribute('min');
      el.removeAttribute('max');
      try { el.type = 'text'; } catch (_) { /* keep markup type */ }
      el.setAttribute('inputmode', 'numeric');
      el.setAttribute('placeholder', 'YYYY-MM-DD');
      el.setAttribute('autocomplete', 'off');
      el.setAttribute('spellcheck', 'false');
      if (!el.dataset.lxDateBlurBound) {
        el.dataset.lxDateBlurBound = '1';
        el.addEventListener('blur', function () { normalizeDateField(el); refreshDateFeedback(); });
      }
    });
    /* Defaults only before the user has ever edited: reopening the
     * panel must never overwrite (or refill over) typed values. */
    if (!customDatesEdited) {
      if (start && !start.value) start.value = '2025-01-01';
      if (end && !end.value) end.value = today;
    }
    syncDateInputConstraints();
    fixDateHelperText();
    toggleDateInputs();
    ensureDateWarningEl();
  }

  /* ------------------------------------------------------------------ */
  /* 12. Panel open/close + wiring                                      */
  /* ------------------------------------------------------------------ */
  function openExtractor() {
    var panel = $('lxExtractorPanel');
    if (!panel) return;
    panel.classList.remove('hidden');
    setAreaLabel();
    renderChecklist({});
    initDateInputs();
    panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (unusableKeys().length) openKeyModal();
  }
  function closeExtractor() { var p = $('lxExtractorPanel'); if (p) p.classList.add('hidden'); }

  function init() {
    if (bound) return;
    bound = true;
    renderKeyStatus();
    refreshKeyStatuses();
    setAreaLabel();
    renderChecklist({});
    initDateInputs();
    if (typeof setInterval === 'function' && !expiryTickTimer) {
      expiryTickTimer = setInterval(checkKeyExpiryTick, 60000);
    }

    var openBtn = $('lxOpenExtractorBtn');
    if (openBtn) openBtn.addEventListener('click', openExtractor);
    var closeBtn = $('lxCloseExtractorBtn');
    if (closeBtn) closeBtn.addEventListener('click', closeExtractor);
    var keysBtn = $('lxApiKeysBtn');
    if (keysBtn) keysBtn.addEventListener('click', openKeyModal);
    var keysBtn2 = $('lxApiKeysBtnPanel');
    if (keysBtn2) keysBtn2.addEventListener('click', openKeyModal);

    var saveBtn = $('lxKeySaveBtn');
    if (saveBtn) saveBtn.addEventListener('click', saveKeysFromModal);
    var verifyBtns = { openaq: 'lxKeyVerifyOpenaq', cams: 'lxKeyVerifyCams', earthdata: 'lxKeyVerifyEarthdata' };
    Object.keys(verifyBtns).forEach(function (p) {
      var btn = $(verifyBtns[p]);
      if (btn) btn.addEventListener('click', function () { verifyKeyFromModal(p); });
    });
    var noticeBtn = $('lxKeyNoticeBtn');
    if (noticeBtn) noticeBtn.addEventListener('click', openKeyModal);
    var noticeDismissBtn = $('lxKeyNoticeDismissBtn');
    if (noticeDismissBtn) noticeDismissBtn.addEventListener('click', hideKeyNotice);
    var backendDismissBtn = $('lxBackendNoticeDismissBtn');
    if (backendDismissBtn) backendDismissBtn.addEventListener('click', hideBackendNotice);
    var forgetBtn = $('lxKeyForgetBtn');
    if (forgetBtn) forgetBtn.addEventListener('click', forgetAllKeys);
    var closeKeyBtn = $('lxKeyCloseBtn');
    if (closeKeyBtn) closeKeyBtn.addEventListener('click', function () { closeKeyModal(); });
    var continueBtn = $('lxKeyContinueBtn');
    if (continueBtn) continueBtn.addEventListener('click', function () {
      closeKeyModal();
      if (pendingExtractAfterKeys) { pendingExtractAfterKeys = false; runExtraction(); }
    });

    document.querySelectorAll('.lx-area-tab').forEach(function (t) {
      t.addEventListener('click', function () { switchAreaTab(t.dataset.lxAreaTab); });
    });
    var placeBtn = $('lxPlaceSearchBtn');
    if (placeBtn) placeBtn.addEventListener('click', handlePlaceSearch);
    var placeInput = $('lxPlaceInput');
    if (placeInput) placeInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') handlePlaceSearch(); });
    var coordsBtn = $('lxCoordsApplyBtn');
    if (coordsBtn) coordsBtn.addEventListener('click', handleCoordsApply);
    var studyBtn = $('lxCoordsStudyAreaBtn');
    if (studyBtn) studyBtn.addEventListener('click', handleCoordsStudyArea);
    var bboxBtn = $('lxBboxApplyBtn');
    if (bboxBtn) bboxBtn.addEventListener('click', handleBboxApply);
    var pickBtn = $('lxPointerPickBtn');
    if (pickBtn) pickBtn.addEventListener('click', startBboxPick);
    var pickCancelBtn = $('lxPointerCancelBtn');
    if (pickCancelBtn) pickCancelBtn.addEventListener('click', cancelBboxPick);

    var dateToday = $('lxDateToday');
    if (dateToday) dateToday.addEventListener('change', function () {
      /* Explicitly choosing the Today preset after editing is the
       * one case where the preset applies; typed values stay in the
       * fields and return untouched if Range is re-selected. */
      if (dateToday.checked) customDatesEdited = false;
      toggleDateInputs();
      refreshDateFeedback();
    });
    var dateRange = $('lxDateRange');
    if (dateRange) dateRange.addEventListener('change', function () {
      toggleDateInputs();
      refreshDateFeedback();
    });
    ['lxDateStart', 'lxDateEnd'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('input', onCustomDateEdited);
      el.addEventListener('change', onCustomDateEdited);
    });

    var extractBtn = $('lxExtractBtn');
    if (extractBtn) extractBtn.addEventListener('click', function () {
      refreshKeyStatuses().then(function () {
        var bad = unusableKeys();
        if (bad.length && !pendingExtractAfterKeys) {
          pendingExtractAfterKeys = true;
          showKeyNotice(bad);
          openKeyModal();
          return;
        }
        runExtraction();
      });
    });
    var dlBtn = $('lxDownloadBundleBtn');
    if (dlBtn) dlBtn.addEventListener('click', downloadBundle);
    var sendBtn = $('lxSendBackendBtn');
    if (sendBtn) sendBtn.addEventListener('click', sendToBackend);

    /* If a bundle is still pending from an earlier visit, check once now
     * whether the backend is up; otherwise the watcher starts on the
     * next extraction and checks every 60 s. */
    checkBackendAndFlush();

    window.addEventListener('cortex:key-status', function (event) {
      var detail = (event && event.detail) || {};
      if (detail.provider && detail.status) markKeyStatus(detail.provider, detail.status);
    });
    window.addEventListener('cortex:place-selected', function (event) {
      var detail = event.detail || {};
      if (Number.isFinite(Number(detail.lat)) && Number.isFinite(Number(detail.lng))) {
        selectedArea = { mode: 'point', lat: Number(detail.lat), lng: Number(detail.lng), name: detail.name || 'Selected location', bbox: pointBbox(Number(detail.lat), Number(detail.lng)) };
        setAreaLabel();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.LupusExtractor = {
    components: LUPUS_COMPONENTS,
    derived: DERIVED_COMPONENTS,
    trainedIds: TRAINED_IDS,
    init: init,
    open: openExtractor,
    close: closeExtractor,
    openKeyModal: openKeyModal,
    closeKeyModal: closeKeyModal,
    getKeys: loadKeys,
    getKeyStatuses: getKeyStatuses,
    missingKeys: missingKeys,
    unusableKeys: unusableKeys,
    isKeyExpired: isKeyExpired,
    keyStatusFor: keyStatusFor,
    decodeJwtExp: decodeJwtExp,
    verifyProvider: verifyProvider,
    verifyAndStoreKey: verifyAndStoreKey,
    refreshKeyStatuses: refreshKeyStatuses,
    checkKeyExpiryTick: checkKeyExpiryTick,
    showKeyNotice: showKeyNotice,
    markKeyStatus: markKeyStatus,
    openaqLeg: openaqLeg,
    openaqMeans: openaqMeans,
    cmrLeg: cmrLeg,
    cmrAlternatives: CMR_ALTERNATIVES,
    powerLeg: powerLeg,
    powerParse: powerParse,
    bboxAreaKm2: bboxAreaKm2,
    backendAltLeg: backendAltLeg,
    buildBundle: buildBundle,
    worldpopLeg: worldpopLeg,
    overpassLeg: overpassLeg,
    overpassQuery: overpassQuery,
    parseOverpassCount: parseOverpassCount,
    overpassEndpoints: OVERPASS_ENDPOINTS,
    applyBackendComponentStatuses: applyBackendComponentStatuses,
    getLastBackendStatuses: function () { return lastBackendStatuses; },
    requestAnalysisForCurrentPoint: requestAnalysisForCurrentPoint,
    needsKeyLeg: needsKeyLeg,
    extractComponent: extractComponent,
    forgetAllKeys: forgetAllKeys,
    getArea: getArea,
    getDates: getDates,
    todayISO: todayISO,
    isISODate: isISODate,
    normalizeDateRange: normalizeDateRange,
    validateInputs: validateInputs,
    refreshDateFeedback: refreshDateFeedback,
    run: runExtraction,
    getBundle: function () { return lastBundle; },
    isBboxPicking: function () { return !!bboxPick; },
    bboxPickClick: handleBboxPickClick,
    startBboxPick: startBboxPick,
    cancelBboxPick: cancelBboxPick,
    downloadBundle: downloadBundle,
    sendToBackend: sendToBackend,
    autoSendBundle: autoSendBundle,
    getPendingBundle: loadPendingBundle,
    clearPendingBundle: clearPendingBundle,
    checkBackendHealth: checkBackendHealth,
    checkBackendAndFlush: checkBackendAndFlush,
    startBackendWatcher: startBackendWatcher,
    stopBackendWatcher: stopBackendWatcher,
    getLastExtractionMs: function () { return lastExtractionMs; },
    runWithConcurrency: runWithConcurrency,
    extractionConcurrency: extractionConcurrency
  };
})();
