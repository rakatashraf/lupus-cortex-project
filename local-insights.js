(function () {
  'use strict';

  const GUIDANCE = {
    air: { label: 'WHO Global Air Quality Guidelines (2021)', url: 'https://www.who.int/publications/i/item/9789240034228/', sdg: 'SDG 3.9, 11.6, 13.2' },
    heat: { label: 'WHO Heat-Health Action Plans', url: 'https://www.who.int/kazakhstan/publications/i/item/9789289062930', sdg: 'SDG 3.d, 11.5, 13.1' },
    water: { label: 'WHO Guidelines for Drinking-water Quality', url: 'https://www.who.int/teams/environment-climate-change-and-health/water-sanitation-and-health/water-safety-and-quality/drinking-water-quality-guidelines', sdg: 'SDG 6.1, 6.3, 6.4, 11.5' },
    flood: { label: 'Sendai Framework for Disaster Risk Reduction', url: 'https://www.undrr.org/implementing-sendai-framework/what-sf', sdg: 'SDG 11.5, 13.1, 6.6' },
    green: { label: 'WHO Urban Health Initiative', url: 'https://www.who.int/initiatives/urban-health-initiative', sdg: 'SDG 3.4, 11.7, 13.1, 15.5' },
    mobility: { label: 'WHO Global Plan for Road Safety 2021-2030', url: 'https://www.who.int/publications/m/item/global-plan-for-the-decade-of-action-for-road-safety-2021-2030', sdg: 'SDG 3.6, 11.2, 13.2' }
  };

  const CASES = {
    air: [
      { place: 'London, United Kingdom', environment: 'Dense, traffic-exposed urban area', problem: 'Road-transport emissions worsened roadside air pollution.', solution: 'The Ultra Low Emission Zone required cleaner vehicles and paired pricing with public transport.', program: 'ULEZ remains an all-day London-wide emissions-control programme.', url: 'https://tfl.gov.uk/modes/driving/ultra-low-emission-zone' },
      { place: 'Bogota, Colombia', environment: 'High-density basin city', problem: 'Traffic exposure and limited safe active travel affected neighbourhood health.', solution: 'The city used car-free corridors and protected cycling networks to shift short trips.', program: 'Ciclovia and cycling-network expansion continue as recurring mobility programmes.', url: 'https://www.bogota.gov.co/' }
    ],
    heat: [
      { place: 'Ahmedabad, India', environment: 'Hot, rapidly urbanising city', problem: 'Extreme heat created preventable health risk, especially for outdoor workers and older people.', solution: 'The heat action plan linked forecasts, public alerts, clinical preparedness and outreach.', program: 'Seasonal heat preparedness and public-risk communication are maintained each year.', url: 'https://www.who.int/publications/i/item/9789289062930' },
      { place: 'Medellin, Colombia', environment: 'Dense tropical urban corridors', problem: 'Hard surfaces and sparse shade intensified street-level heat.', solution: 'Green corridors added shade trees and planted routes where people walk and travel.', program: 'The city continues integrated greening and maintenance through its urban environmental programmes.', url: 'https://www.c40knowledgehub.org/s/article/Medellin-s-Green-Corridors?language=en_US' }
    ],
    water: [
      { place: 'Windhoek, Namibia', environment: 'Water-stressed, semi-arid city', problem: 'Recurring scarcity placed pressure on limited potable-water supplies.', solution: 'The city developed a multi-barrier potable water-reclamation approach with strict controls.', program: 'Diversified supply and water-quality monitoring remain central to water security.', url: 'https://www.who.int/teams/environment-climate-change-and-health/water-sanitation-and-health/water-safety-and-quality/drinking-water-quality-guidelines' },
      { place: 'Singapore', environment: 'Dense city with constrained freshwater catchment', problem: 'Limited land and water catchment made supply resilience essential.', solution: 'A diversified water strategy combined catchment management, reuse, desalination and demand control.', program: 'National water-security programmes continue to manage quality and supply resilience.', url: 'https://www.pub.gov.sg/' }
    ],
    flood: [
      { place: 'Rotterdam, Netherlands', environment: 'Low-lying, flood-prone urban district', problem: 'Intense rain overloaded conventional drainage and threatened public space.', solution: 'Water squares temporarily store stormwater while functioning as public spaces when dry.', program: 'Rotterdam WeatherWise continues climate-adaptive street and neighbourhood upgrades.', url: 'https://rotterdamsweerwoord.nl/content/uploads/2023/06/RWW_Programmakader-2030_ENG.pdf' },
      { place: 'Singapore', environment: 'Tropical high-rainfall urban catchment', problem: 'Heavy rainfall and dense development increased local flooding risk.', solution: 'Blue-green streets and waterways were designed to slow, store and clean runoff.', program: 'The Active, Beautiful, Clean Waters programme continues watershed improvements.', url: 'https://www.pub.gov.sg/abcwaters' }
    ],
    green: [
      { place: 'Singapore', environment: 'High-density tropical city', problem: 'Urban growth placed pressure on habitat, shade and access to nearby nature.', solution: 'Nature parks, connected green routes and building greenery were planned as a network.', program: 'City in Nature continues park connectivity, restoration and community stewardship.', url: 'https://www.nparks.gov.sg/who-we-are/city-in-nature-key-strategies' },
      { place: 'Medellin, Colombia', environment: 'Dense tropical urban corridors', problem: 'Hot road corridors lacked canopy and ecological continuity.', solution: 'Green corridors combined native planting, shade and community-facing public-realm upgrades.', program: 'Greening is maintained as part of wider urban resilience work.', url: 'https://www.c40knowledgehub.org/s/article/Medellin-s-Green-Corridors?language=en_US' }
    ],
    mobility: [
      { place: 'Bogota, Colombia', environment: 'Dense, mixed-use metropolitan area', problem: 'Unsafe or unaffordable trips reduced access to jobs, education and services.', solution: 'Open-street programming and connected cycle routes created space for walking and cycling.', program: 'Ciclovia continues regularly while active-travel infrastructure is expanded.', url: 'https://www.bogota.gov.co/' },
      { place: 'London, United Kingdom', environment: 'High-density multimodal city', problem: 'Car-dependent short trips added exposure, congestion and crash risk.', solution: 'Road pricing and transit investment were paired with safer walking and cycling routes.', program: 'TfL continues ULEZ enforcement and network investment.', url: 'https://tfl.gov.uk/modes/driving/ultra-low-emission-zone' }
    ]
  };

  const NEEDS = {
    air: { icon: 'Air', title: 'Cleaner air and lower traffic exposure', immediate: 'Issue health advice for sensitive groups during poor-air days and identify high-exposure streets.', short: 'Measure roadside particulate and nitrogen dioxide levels; prioritise clean school and clinic access routes.', long: 'Adopt clean-mobility, freight and land-use measures that lower population exposure.', roles: ['Public health team: publish risk messages and track respiratory presentations.', 'Transport agency: reduce vehicle exposure on priority corridors.', 'Residents and schools: report idling hotspots and use lower-exposure travel options.'] },
    heat: { icon: 'Heat', title: 'Heat safety, shade and cooling access', immediate: 'Activate heat alerts, welfare checks and cooling access for high-risk residents.', short: 'Map shade gaps, water points and heat-sensitive facilities around the selected point.', long: 'Build a heat-health action plan with tree canopy, cool materials and resilient health services.', roles: ['Health service: prepare heat protocols and surveillance.', 'Planning and parks teams: deliver shade, cooling routes and maintenance.', 'Community groups: check isolated residents and share alert information.'] },
    water: { icon: 'Water', title: 'Safe water and drought resilience', immediate: 'Verify safe-water access and communicate practical storage and hygiene advice.', short: 'Inspect local supply, leakage and quality risks from source to household.', long: 'Implement a catchment-to-consumer water safety plan and diversify resilient supply.', roles: ['Water utility: test, manage and disclose supply risks.', 'Health regulator: independently verify water-safety performance.', 'Residents: report service breaks and protect household storage.'] },
    flood: { icon: 'Flood', title: 'Rainfall and flood preparedness', immediate: 'Identify safe routes, emergency contacts and households needing assisted evacuation.', short: 'Clear drainage constraints and map runoff paths, critical facilities and safe assembly points.', long: 'Use blue-green infrastructure, flood-safe siting and community early warning.', roles: ['Disaster office: lead early warning, drills and incident coordination.', 'Public works: maintain drainage and build risk-reducing infrastructure.', 'Residents: keep drains clear and act on alerts.'] },
    green: { icon: 'Green', title: 'Nearby green space and ecological cooling', immediate: 'Identify safe shaded routes and the nearest accessible green refuge.', short: 'Audit canopy, access barriers and local opportunities for native planting.', long: 'Connect parks, streets and buildings with locally suitable blue-green infrastructure.', roles: ['Parks team: select native, climate-suitable planting and maintain it.', 'Planning agency: protect connected green space in local plans.', 'Residents: co-design, steward and monitor neighbourhood greenery.'] },
    mobility: { icon: 'Access', title: 'Safe, affordable access to daily services', immediate: 'Identify unsafe crossings, missing footpaths and barriers to essential services.', short: 'Audit walking, cycling and transit access with people who use the area.', long: 'Deliver a safe-system street network and reliable low-emission public transport.', roles: ['Transport agency: redesign streets for safe speeds and universal access.', 'Local government: connect land-use decisions with essential-service access.', 'Residents: validate priority routes and participate in safety audits.'] }
  };

  function localProfile(detail) {
    const lat = Number(detail.lat); const lng = Number(detail.lng);
    return { lat, lng, needs: [] };
  }

  function escape(value) { return String(value).replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]); }
  function link(guidance) { return `<a href="${guidance.url}" target="_blank" rel="noopener">${guidance.label}</a> <span> | ${guidance.sdg}</span>`; }
  function actionList(items, guidance) { return `<ul>${items.map(item => `<li><span class="action-check">+</span><div>${escape(item)}<small>Aligned with ${link(guidance)}</small></div></li>`).join('')}</ul>`; }

  function render(detail) {
    const panel = document.getElementById('communityPanel');
    if (!panel) return;
    const profile = localProfile(detail);
    panel.innerHTML = `<section class="local-insights" aria-live="polite">
      <div class="local-insights__heading"><div><span class="eyebrow">Spatial intelligence | coordinate-centred</span><h2>${escape(detail.name || 'Selected location')}</h2><p><span class="coordinate-dot"></span>${profile.lat.toFixed(5)}, ${profile.lng.toFixed(5)}</p></div><span class="local-insights__badge">Awaiting evidence</span></div>
      <div class="empty-plan"><span>Analysis requested</span><h3>Community needs will appear when the model returns its evidence-based report.</h3><p>This frontend does not calculate local risk scores or select case studies from coordinates alone. The future model report will supply priorities, forecasts, guidelines and source provenance for this exact area.</p></div>
    </section>`;
    panel.querySelectorAll('[data-need]').forEach(button => button.addEventListener('click', () => showNeed(panel, button.dataset.need, profile)));
  }

  function showNeed(panel, key, profile) {
    const need = NEEDS[key]; const guidance = GUIDANCE[key]; const cases = CASES[key] || [];
    const immediate = need.immediate.split('. ').filter(Boolean); const short = need.short.split('. ').filter(Boolean); const long = need.long.split('. ').filter(Boolean);
    panel.querySelectorAll('[data-need]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.need === key)));
    const existingModal = document.getElementById('needPlanModal');
    if (existingModal) existingModal.remove();
    const modal = document.createElement('div');
    modal.id = 'needPlanModal';
    modal.className = 'need-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'needPlanModalTitle');
    modal.innerHTML = `<div class="need-modal__scrim" data-close-modal></div><article class="need-modal__window"><button class="need-modal__close" type="button" data-close-modal aria-label="Close priority briefing">Close <span>&times;</span></button><div class="need-modal__scroll"><div class="need-plan"><div class="need-plan__title"><span class="plan-kicker">Selected priority</span><h3 id="needPlanModalTitle">${need.title}</h3><p>Reference guidance only. Location-specific priorities require a returned model report.</p></div>
      <div class="plan-timeline"><span><b>Now</b> Protect people</span><i></i><span><b>Next</b> Verify and design</span><i></i><span><b>Future</b> Transform systems</span></div>
      <div class="need-plan__grid"><section><h4><span>01</span> Immediate</h4><p>Days to weeks</p>${actionList(immediate, guidance)}</section><section><h4><span>02</span> Short term</h4><p>Weeks to months</p>${actionList(short, guidance)}</section><section><h4><span>03</span> Long term</h4><p>Months to years</p>${actionList(long, guidance)}</section></div>
      <section class="need-roles"><div class="section-label"><span>Delivery map</span><h4>Who does what</h4></div>${actionList(need.roles, guidance)}</section>
      <section class="need-cases"><div class="section-label"><span>Comparable practice</span><h4>What other places did</h4></div><p>Examples share relevant climate, density or hazard characteristics. They inspire questions, not copy-and-paste solutions.</p>${cases.map((item, index) => `<details ${index === 0 ? 'open' : ''}><summary><span>0${index + 1}</span><div><b>${escape(item.place)}</b><small>${escape(item.environment)}</small></div><i>View</i></summary><div class="case-body"><p><b>Problem</b>${escape(item.problem)}</p><p><b>Response</b>${escape(item.solution)}</p><p><b>Prevention today</b>${escape(item.program)}</p><a href="${item.url}" target="_blank" rel="noopener">Read source programme <span>↗</span></a></div></details>`).join('')}</section>
      <p class="need-plan__source">Guidance basis: ${link(guidance)}. SDG target references are from the United Nations Sustainable Development Goals framework.</p>
    </div></div></article>`;
    document.body.appendChild(modal);
    const close = () => { modal.remove(); document.removeEventListener('keydown', onKeyDown); };
    const onKeyDown = event => { if (event.key === 'Escape') close(); };
    modal.querySelectorAll('[data-close-modal]').forEach(element => element.addEventListener('click', close));
    document.addEventListener('keydown', onKeyDown);
    modal.querySelector('.need-modal__close').focus();
    panel.querySelector('.local-insights__detail').innerHTML = `<div class="empty-plan empty-plan--selected"><span>Briefing opened</span><h3>${need.title}</h3><p>Use the popup to review actions, delivery owners, guidelines and case studies.</p></div>`;
  }

  const style = document.createElement('style');
  style.textContent = `.local-insights{color:#eaf7f4;animation:insight-rise .42s ease both}.local-insights h2,.local-insights h3,.local-insights h4{margin:0;color:#fff;overflow-wrap:anywhere}.local-insights p{line-height:1.5;overflow-wrap:anywhere}.local-insights__heading{display:flex;gap:14px;justify-content:space-between;align-items:flex-start;padding:2px 1px 13px;border-bottom:1px solid rgba(148,226,209,.16)}.local-insights .eyebrow,.section-label span,.plan-kicker{font-size:.65rem;letter-spacing:.14em;text-transform:uppercase;color:#7ee0c2}.local-insights__heading h2{font-family:Georgia,serif;font-size:1.34rem;margin-top:3px}.local-insights__heading p,.local-insights__note,.need-plan__source{font-size:.78rem;color:#b7cfca}.local-insights__heading i{display:inline-block;width:3px;height:3px;margin:0 7px 2px;border-radius:50%;background:#86e7ce}.coordinate-dot{display:inline-block;width:7px;height:7px;margin-right:5px;border-radius:50%;background:#81e7c7;box-shadow:0 0 0 4px rgba(129,231,199,.14)}.local-insights__badge{padding:6px 9px;border:1px solid rgba(245,189,90,.55);border-radius:999px;background:rgba(245,189,90,.12);font-size:.65rem;letter-spacing:.05em;text-transform:uppercase;color:#ffe0a4;white-space:nowrap}.local-insights__guide{display:grid;grid-template-columns:auto 1fr auto 1fr auto 1fr;gap:7px;align-items:center;margin:14px 0;padding:9px;border-radius:12px;background:linear-gradient(110deg,rgba(115,221,192,.11),rgba(71,137,177,.08));border:1px solid rgba(142,240,208,.14)}.local-insights__guide>span{display:grid;width:20px;height:20px;place-items:center;border-radius:50%;background:#7ee0c2;color:#12333b;font-size:.62rem;font-weight:800}.local-insights__guide p{margin:0;font-size:.67rem;color:#b9d7d1}.local-insights__guide b{display:block;color:#ecfffb}.local-insights__note{margin:12px 0}.local-insights__section-head{display:flex;align-items:center;justify-content:space-between;gap:9px;margin:15px 0 8px}.local-insights__section-head span{font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em}.local-insights__section-head small{font-size:.64rem;color:#9ab8b2;text-align:right}.local-insights__cards{display:grid;gap:8px}.local-need{display:grid;grid-template-columns:25px 37px minmax(0,1fr) auto auto;gap:7px;align-items:center;text-align:left;border:1px solid rgba(142,240,208,.18);border-radius:14px;padding:10px;background:linear-gradient(115deg,rgba(31,78,75,.49),rgba(11,29,40,.72));color:#e9fffa;cursor:pointer;transition:transform .2s ease,border-color .2s ease,background .2s ease}.local-need:hover,.local-need[aria-pressed=true]{border-color:#8ef0d0;background:linear-gradient(115deg,rgba(34,103,93,.7),rgba(14,54,62,.77));transform:translateX(3px)}.local-need__rank{font-size:.62rem;color:#79b8aa;font-weight:700}.local-need__icon{display:grid;place-items:center;width:31px;height:31px;border:1px solid rgba(142,240,208,.25);border-radius:10px;color:#a7f3dd;font-size:.58rem;text-transform:uppercase}.local-need__copy{min-width:0}.local-need strong{display:block;font-size:.78rem;line-height:1.22;overflow-wrap:anywhere}.local-need small{display:block;margin-top:3px;color:#b6cfca;font-size:.64rem}.priority-meter{display:block;height:3px;margin-top:7px;overflow:hidden;border-radius:999px;background:rgba(255,255,255,.13)}.priority-meter i{display:block;height:100%;border-radius:inherit;background:linear-gradient(90deg,#76ddc2,#f5c776)}.local-need>b{font-size:.98rem;color:#ffe09a;white-space:nowrap}.local-need>b em{font-style:normal;font-size:.57rem;color:#bcd1cb}.local-need__arrow{font-size:.59rem;color:#91e9d2;text-transform:uppercase;letter-spacing:.06em}.local-insights__detail{margin-top:12px}.empty-plan{padding:16px;border:1px dashed rgba(142,240,208,.25);border-radius:14px;background:rgba(10,31,40,.34)}.empty-plan--selected{border-style:solid;background:rgba(56,115,105,.16)}.empty-plan span{font-size:.63rem;letter-spacing:.12em;text-transform:uppercase;color:#7ee0c2}.empty-plan h3{font-family:Georgia,serif;font-size:1.05rem;margin:5px 0}.empty-plan p{margin:0;font-size:.75rem;color:#b7cfca}.need-modal{position:fixed;z-index:10000;inset:0;display:grid;place-items:center;padding:18px;animation:modal-enter .25s ease both}.need-modal__scrim{position:absolute;inset:0;background:rgba(1,12,18,.67);backdrop-filter:blur(7px)}.need-modal__window{position:relative;display:flex;width:min(1060px,100%);max-height:min(840px,calc(100vh - 36px));border:1px solid rgba(154,235,215,.35);border-radius:22px;background:linear-gradient(140deg,rgba(18,62,67,.97),rgba(5,22,34,.98));box-shadow:0 28px 85px rgba(0,0,0,.52);overflow:hidden}.need-modal__scroll{width:100%;padding:24px;overflow:auto;overscroll-behavior:contain}.need-modal__close{position:absolute;z-index:2;right:16px;top:15px;display:flex;align-items:center;gap:6px;border:1px solid rgba(157,239,217,.35);border-radius:999px;padding:6px 8px 6px 11px;background:rgba(8,31,40,.9);color:#dffcf4;font-size:.69rem;cursor:pointer}.need-modal__close:hover{background:#1d5e60}.need-modal__close span{font-size:1.05rem;line-height:.7}.need-plan{padding:2px;color:#eaf7f4}.need-plan__title{padding-right:80px}.need-plan__title h3{font-family:Georgia,serif;font-size:1.5rem;margin-top:4px}.need-plan__title p,.need-cases>p{margin:5px 0;color:#b7cfca;font-size:.78rem}.plan-timeline{display:flex;align-items:center;gap:9px;margin:17px 0;padding:10px 0;border-top:1px solid rgba(142,240,208,.14);border-bottom:1px solid rgba(142,240,208,.14)}.plan-timeline span{font-size:.68rem;color:#b8d5ce}.plan-timeline b{display:block;color:#f6fffc;text-transform:uppercase;font-size:.63rem;letter-spacing:.06em}.plan-timeline i{height:1px;flex:1;background:linear-gradient(90deg,#79dfc3,rgba(121,223,195,.15))}.need-plan__grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.need-plan__grid section{min-width:0;padding:13px;border:1px solid rgba(142,240,208,.12);border-radius:12px;background:rgba(255,255,255,.045)}.need-plan h4{font-size:.86rem;color:#9df2da}.need-plan h4>span{margin-right:5px;color:#f5c776;font-size:.65rem}.need-plan__grid section>p{margin:3px 0 8px;font-size:.65rem;color:#93b9b0}.need-plan ul{margin:7px 0;padding:0;list-style:none}.need-plan li{display:flex;gap:7px;min-width:0;margin:9px 0;font-size:.75rem;line-height:1.42;overflow-wrap:anywhere}.need-plan li>div{min-width:0}.action-check{display:grid;flex:0 0 14px;height:14px;place-items:center;margin-top:2px;border-radius:5px;background:rgba(126,224,194,.18);color:#99edd6;font-size:.72rem}.need-plan li small{display:block;margin-top:4px;color:#a6c8c0;font-size:.61rem;overflow-wrap:anywhere}.need-plan a{color:#91e9d2;overflow-wrap:anywhere}.need-roles,.need-cases{margin-top:18px}.section-label h4{margin-top:3px;font-family:Georgia,serif;font-size:1.07rem}.need-roles ul{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.need-roles li{margin:0;padding:10px;border-left:2px solid #83ddc5;background:rgba(255,255,255,.035)}.need-cases details{margin:9px 0;overflow:hidden;border:1px solid rgba(142,240,208,.16);border-radius:11px;background:rgba(255,255,255,.035)}.need-cases summary{display:flex;gap:9px;align-items:center;padding:11px;cursor:pointer;list-style:none}.need-cases summary::-webkit-details-marker{display:none}.need-cases summary>span{display:grid;flex:0 0 22px;height:22px;place-items:center;border-radius:7px;background:rgba(126,224,194,.17);color:#96ead2;font-size:.62rem;font-weight:700}.need-cases summary div{min-width:0;flex:1}.need-cases summary b{display:block;font-size:.8rem;color:#fff;overflow-wrap:anywhere}.need-cases summary small{display:block;margin-top:2px;color:#afcbc4;font-size:.65rem;overflow-wrap:anywhere}.need-cases summary i{font-size:.62rem;font-style:normal;color:#91e9d2}.case-body{padding:0 12px 12px;border-top:1px solid rgba(142,240,208,.12)}.case-body p{display:grid;grid-template-columns:105px minmax(0,1fr);gap:9px;margin:9px 0;font-size:.74rem;overflow-wrap:anywhere}.case-body p b{color:#9debd6}.case-body a{display:inline-block;margin-top:4px;font-size:.7rem}.need-plan__source{margin:16px 0 0;padding-top:11px;border-top:1px solid rgba(142,240,208,.14)}@keyframes insight-rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}@keyframes modal-enter{from{opacity:0;transform:scale(.98)}to{opacity:1;transform:none}}
.cm-summary{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 4px}.cm-chip{padding:5px 10px;border-radius:999px;border:1px solid rgba(142,240,208,.25);background:rgba(255,255,255,.05);color:#dffcf4;font-size:.68rem;cursor:pointer}.cm-chip[aria-pressed=true]{background:#7ee0c2;color:#12333b;font-weight:700;border-color:#7ee0c2}.cm-chip b{margin-left:4px}.cm-sev{padding:3px 8px;border-radius:999px;font-size:.6rem;font-weight:800;text-transform:uppercase;letter-spacing:.05em;white-space:nowrap}.cm-sev--high,.cm-sev--critical{background:rgba(244,114,114,.18);color:#fca5a5;border:1px solid rgba(244,114,114,.5)}.cm-sev--medium,.cm-sev--moderate{background:rgba(245,189,90,.15);color:#ffe0a4;border:1px solid rgba(245,189,90,.5)}.cm-sev--low,.cm-sev--good{background:rgba(126,224,194,.14);color:#99edd6;border:1px solid rgba(126,224,194,.45)}.local-need--top{border-color:rgba(245,199,118,.65)}.cm-search{width:100%;box-sizing:border-box;margin:10px 0 2px;padding:9px 12px;border-radius:10px;border:1px solid rgba(142,240,208,.3);background:rgba(8,31,40,.65);color:#eafffa;font-size:.8rem}.cm-search::placeholder{color:#8fb3ab}.cm-tabs{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}.cm-action{display:flex;gap:9px;padding:10px 11px;margin:7px 0;border:1px solid rgba(142,240,208,.14);border-radius:11px;background:rgba(255,255,255,.035)}.cm-action p{margin:0;font-size:.78rem}.cm-tag{flex:0 0 auto;height:fit-content;padding:2px 7px;border-radius:6px;background:rgba(126,224,194,.16);color:#99edd6;font-size:.6rem;font-weight:800;letter-spacing:.04em}.cm-more{margin:6px 0;padding:7px 12px;border-radius:999px;border:1px solid rgba(142,240,208,.35);background:transparent;color:#91e9d2;font-size:.7rem;cursor:pointer}.cm-hidden{display:none!important}.cm-tierhead{margin:14px 0 4px;font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#c9f5e9}.cm-tierhead small{color:#9ab8b2;text-transform:none;letter-spacing:0;font-weight:400}
@media(max-width:760px){.local-insights__heading{display:block}.local-insights__badge{display:inline-block;margin-top:7px}.local-insights__guide{grid-template-columns:auto 1fr}.local-insights__guide>span:nth-of-type(n+2){margin-top:5px}.local-insights__guide p{margin-bottom:5px}.need-modal{padding:9px}.need-modal__window{max-height:calc(100vh - 18px);border-radius:16px}.need-modal__scroll{padding:18px 14px}.need-plan__title{padding-right:68px}.need-plan__title h3{font-size:1.24rem}.need-plan__grid,.need-roles ul{grid-template-columns:1fr}.plan-timeline{gap:5px}.plan-timeline span{font-size:.6rem}.local-need{grid-template-columns:22px 33px minmax(0,1fr) auto}.local-need__arrow{display:none}.case-body p{grid-template-columns:1fr;gap:2px}}`;
  document.head.appendChild(style);
  window.addEventListener('cortex:place-selected', event => render(event.detail));
  window.addEventListener('cortex:analysis-ready', event => {
    const report = event.detail || {};
    const panel = document.getElementById('communityPanel');
    if (!panel) return;
    const location = report.location || {};
    const warnings = Array.isArray(report.warnings) ? report.warnings.slice() : [];

    // Severity order: highest first (reference site sorts needs by
    // worst score; here severity is the honest signal returned).
    const SEV_RANK = { critical: 0, high: 1, medium: 2, moderate: 2, low: 3, good: 4 };
    const sevOf = w => String(w.severity || '').toLowerCase();
    warnings.sort((a, b) => (SEV_RANK[sevOf(a)] ?? 5) - (SEV_RANK[sevOf(b)] ?? 5));
    const sevCounts = {};
    warnings.forEach(w => { const k = sevOf(w) || 'unrated'; sevCounts[k] = (sevCounts[k] || 0) + 1; });

    // Recommendations: tiered object of strings (current backend),
    // array-of-objects tolerated. "[AQHI] ..." prefix becomes a tag.
    const TIERS = [
      ['individual', 'Individual'],
      ['community', 'Community'],
      ['industrial', 'Industrial'],
      ['government', 'Government / municipal'],
    ];
    const rec = report.recommendations;
    const tiers = TIERS.map(([key, label]) => {
      let items = [];
      if (rec && !Array.isArray(rec) && Array.isArray(rec[key])) items = rec[key];
      else if (Array.isArray(rec) && key === 'community') items = rec;
      const seen = new Set(); const actions = [];
      items.forEach(item => {
        const raw = typeof item === 'string' ? item
          : (item && (item.text || item.action || item.title || item.description)) || '';
        if (!raw || seen.has(raw)) return;
        seen.add(raw);
        const m = raw.match(/^\[([A-Za-z0-9 /-]+)\]\s*/);
        actions.push({ tag: m ? m[1].trim() : '', text: m ? raw.slice(m[0].length) : raw });
      });
      return { key, label, actions };
    }).filter(tier => tier.actions.length);
    const actionCount = tiers.reduce((sum, tier) => sum + tier.actions.length, 0);

    const sevChip = w => sevOf(w)
      ? `<span class="cm-sev cm-sev--${escape(sevOf(w))}">${escape(sevOf(w))}</span>` : '';
    const needCards = warnings.length ? warnings.map((warning, index) => `
      <article class="local-need${index < 3 ? ' local-need--top' : ''}" data-sev="${escape(sevOf(warning))}" data-search="${escape((warning.component_name || '') + ' ' + (warning.message || '') + ' ' + (warning.index || '')).toLowerCase()}">
        <span class="local-need__rank">${String(index + 1).padStart(2, '0')}</span>
        <span class="local-need__icon">${escape(warning.index || 'Risk')}</span>
        <div class="local-need__copy">
          <strong>${escape(warning.component_name || warning.title || warning.index_name || 'Community need')}</strong>
          <small>${escape(warning.message || warning.summary || 'No explanatory text returned.')}</small>
        </div>
        ${sevChip(warning)}
      </article>`).join('')
      : '<div class="empty-plan"><span>No warnings returned</span><h3>No urgent community needs flagged</h3><p>The model report contains no location-specific warnings for this run.</p></div>';

    const sevFilters = warnings.length ? `<div class="cm-summary" role="group" aria-label="Filter needs by severity">
      <button type="button" class="cm-chip" data-sev-filter="all" aria-pressed="true">All needs<b>${warnings.length}</b></button>
      ${Object.keys(sevCounts).sort((a, b) => (SEV_RANK[a] ?? 5) - (SEV_RANK[b] ?? 5)).map(k =>
        `<button type="button" class="cm-chip" data-sev-filter="${escape(k)}" aria-pressed="false">${escape(k)}<b>${sevCounts[k]}</b></button>`).join('')}
    </div>` : '';

    const tierTabs = tiers.length ? `<div class="cm-tabs" role="tablist" aria-label="Filter actions by who acts">
      <button type="button" class="cm-chip" data-tier-filter="all" aria-pressed="true">Everyone<b>${actionCount}</b></button>
      ${tiers.map(tier => `<button type="button" class="cm-chip" data-tier-filter="${tier.key}" aria-pressed="false">${escape(tier.label)}<b>${tier.actions.length}</b></button>`).join('')}
    </div>` : '';

    const actionHtml = tiers.length ? tiers.map(tier => `
      <div data-tier="${tier.key}">
        <div class="cm-tierhead">${escape(tier.label)} <small>· ${tier.actions.length} returned</small></div>
        ${tier.actions.map((action, index) => `
        <article class="cm-action${index >= 5 ? ' cm-extra cm-hidden' : ''}" data-search="${escape((action.tag + ' ' + action.text)).toLowerCase()}">
          ${action.tag ? `<span class="cm-tag">${escape(action.tag)}</span>` : ''}
          <p>${escape(action.text)}</p>
        </article>`).join('')}
        ${tier.actions.length > 5 ? `<button type="button" class="cm-more" data-show-more>Show all ${tier.actions.length} ${escape(tier.label.toLowerCase())} actions</button>` : ''}
      </div>`).join('')
      : '<div class="empty-plan"><span>No actions returned</span><h3>Data unavailable</h3><p>Recommendations will appear when supplied by the analysis model.</p></div>';

    panel.innerHTML = `<section class="local-insights" aria-live="polite">
      <div class="local-insights__heading"><div><span class="eyebrow">Model-backed spatial intelligence</span><h2>${escape(location.name || 'Selected location')}</h2><p><span class="coordinate-dot"></span>${Number(location.lat).toFixed(5)}, ${Number(location.lon ?? location.lng).toFixed(5)}</p></div><span class="local-insights__badge">Evidence received</span></div>
      <input class="cm-search" type="search" placeholder="Search needs and actions…" aria-label="Search community needs and recommended actions">
      <div class="local-insights__section-head"><span>Community needs</span><small>${warnings.length} warning${warnings.length === 1 ? '' : 's'} returned · highest severity first</small></div>
      ${sevFilters}
      <div class="local-insights__cards">${needCards}</div>
      <div class="local-insights__section-head"><span>Recommended actions</span><small>${actionCount} from the model report · pick who acts</small></div>
      ${tierTabs}
      ${actionHtml}
      <p class="local-insights__note cm-noresults cm-hidden">Nothing matches that search.</p>
    </section>`;

    // Interactions: severity filter, tier tabs, search, show-all.
    let sevFilter = 'all'; let tierFilter = 'all'; let query = '';
    const expanded = new Set();
    function apply() {
      let visible = 0;
      panel.querySelectorAll('.local-need[data-sev]').forEach(card => {
        const show = (sevFilter === 'all' || card.dataset.sev === sevFilter)
          && (!query || card.dataset.search.includes(query));
        card.classList.toggle('cm-hidden', !show); if (show) visible++;
      });
      panel.querySelectorAll('[data-tier]').forEach(block => {
        const tierShow = tierFilter === 'all' || block.dataset.tier === tierFilter;
        block.classList.toggle('cm-hidden', !tierShow);
        if (!tierShow) return;
        block.querySelectorAll('.cm-action').forEach((card, index) => {
          const capped = index >= 5 && !expanded.has(block.dataset.tier) && !query;
          const show = !capped && (!query || card.dataset.search.includes(query));
          card.classList.toggle('cm-hidden', !show); if (show) visible++;
        });
        const more = block.querySelector('[data-show-more]');
        if (more) more.classList.toggle('cm-hidden', expanded.has(block.dataset.tier) || !!query);
      });
      panel.querySelector('.cm-noresults').classList.toggle('cm-hidden', visible > 0);
    }
    panel.querySelectorAll('[data-sev-filter]').forEach(btn => btn.addEventListener('click', () => {
      sevFilter = btn.dataset.sevFilter;
      panel.querySelectorAll('[data-sev-filter]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
      apply();
    }));
    panel.querySelectorAll('[data-tier-filter]').forEach(btn => btn.addEventListener('click', () => {
      tierFilter = btn.dataset.tierFilter;
      panel.querySelectorAll('[data-tier-filter]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
      apply();
    }));
    panel.querySelectorAll('[data-show-more]').forEach(btn => btn.addEventListener('click', () => {
      expanded.add(btn.closest('[data-tier]').dataset.tier); apply();
    }));
    panel.querySelector('.cm-search').addEventListener('input', event => {
      query = event.target.value.trim().toLowerCase(); apply();
    });
  });

  // Without this, a failed analysis (backend down) leaves the panel on
  // "Awaiting evidence" forever.
  window.addEventListener('cortex:analysis-error', event => {
    const panel = document.getElementById('communityPanel');
    if (!panel) return;
    const message = (event.detail && event.detail.error) || 'Analysis unavailable.';
    panel.innerHTML = `<section class="local-insights" aria-live="polite">
      <div class="local-insights__heading"><div><span class="eyebrow">Coordinate-centred intelligence</span><h2>Community needs unavailable</h2></div><span class="local-insights__badge">No evidence</span></div>
      <div class="empty-plan"><span>Analysis failed</span><h3>Model backend not reached</h3><p>${escape(message)} Start the backend, then select the place again — community needs and actions will appear here.</p></div>
    </section>`;
  });
}());
