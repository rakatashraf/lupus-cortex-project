// Lupus Cortex — one-page official certificate (Use Cases only).
// Replaces the former multi-page report: no button is injected
// anywhere except inside the Use Case scenario result, after a scenario
// analysis has returned. The certificate uses the main website logo
// exactly as rendered in the site header (cloned from the .logo element;
// only its colour/size may be adjusted by CSS), faintly watermarked.
// One A4 page, natural language, no study-area/coverage/source detail.
(function () {
  'use strict';
  var HWI_KEYS = ['AQHI', 'UHVI', 'GEAI', 'WSII', 'HAI', 'SCI'];
  function esc(v){return String(v==null?'':v).replace(/[&<>\"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  function num(v){var n=Number(v);return Number.isFinite(n)?n:null;}
  function fmt(v){var n=num(v);if(n==null)return'—';var r=Math.round(n*10)/10;return Number.isInteger(r)?String(r):r.toFixed(1);}
  function signed(v){var n=num(v);if(n==null)return'—';var r=Math.round(n*10)/10;return(r>0?'+':'')+(Number.isInteger(r)?String(r):r.toFixed(1));}

  // Exact main-website logo: clone the header .logo artwork verbatim.
  function siteLogoHtml(cls){
    try{
      var el=document.querySelector('.logo');
      if(el){
        var clone=el.cloneNode(true);
        clone.removeAttribute('id');
        clone.setAttribute('class',(cls||'lxc-logo'));
        clone.setAttribute('aria-hidden','true');
        // Strip any interactive behaviour; artwork untouched.
        var links=clone.querySelectorAll?clone.querySelectorAll('a'):[];
        for(var i=0;i<links.length;i++){links[i].removeAttribute('href');}
        return clone.outerHTML;
      }
    }catch(e){}
    return '<span class="'+(cls||'lxc-logo')+' lxc-logo-text">LUPUS CORTEX</span>';
  }

  function certNo(report){
    var loc=report.location||{};
    var seed=[loc.lat,loc.lon||loc.lng,(report.scenario||{}).description||''].join('|');
    var h=0;for(var i=0;i<seed.length;i++){h=((h<<5)-h+seed.charCodeAt(i))|0;}
    var d=new Date();
    return 'LC-'+d.getFullYear()+'-'+String(Math.abs(h)%1000000).padStart(6,'0');
  }

  function recommendation(s){
    var ov=s.overall||{},hw=s.hwi||{};
    var od=num(ov.delta)||0,hd=num(hw.delta)||0,os=num(ov.scenario);
    if(od<0||hd<0)return 'On the evidence above, the proposal in its present form is not recommended for approval, because it would reduce the overall or wellbeing score of the selected area. A revised proposal that removes this reduction should be submitted for a fresh assessment.';
    if(os!=null&&os<41)return 'On the evidence above, approval is not recommended at this stage. The selected area remains in a poor condition even with the proposal, and stronger improvement measures should be included before permission is granted.';
    return 'On the evidence above, the proposed work at the selected area is recommended for approval and permission, subject to the conditions below. The proposal improves, or at minimum does not reduce, the overall and human wellbeing condition of the area.';
  }

  function buildCertificateHtml(report,logoHtml){
    var s=report.scenario||(report.analysis&&report.analysis.scenario)||{};
    var loc=report.location||{};
    var lat=num(loc.lat),lon=num(loc.lon!=null?loc.lon:loc.lng);
    var place=loc.name||'Selected area';
    var coords=(lat!=null&&lon!=null)?lat.toFixed(4)+', '+lon.toFixed(4):'—';
    var today=new Date().toLocaleDateString('en-GB',{day:'numeric',month:'long',year:'numeric'});
    var ov=s.overall||{},hw=s.hwi||{};
    var rows=(s.indices||[]).slice();
    var scored=rows.filter(function(r){return num(r.scenario)!=null;});
    var strongest=scored.slice().sort(function(a,b){return b.scenario-a.scenario;})[0];
    var weakest=scored.slice().sort(function(a,b){return a.scenario-b.scenario;})[0];
    var gains=rows.filter(function(r){return num(r.delta)>0;}).sort(function(a,b){return b.delta-a.delta;}).slice(0,3);
    var findings='The strongest condition after the proposed work is '+(strongest?esc(strongest.name)+' ('+fmt(strongest.scenario)+' out of 100)':'—')
      +', and the condition needing the most care is '+(weakest?esc(weakest.name)+' ('+fmt(weakest.scenario)+' out of 100)':'—')+'.'
      +(gains.length?' The clearest improvements are in '+gains.map(function(r){return esc(r.name)+' ('+signed(r.delta)+')';}).join(', ')+'.':'');
    var table=rows.map(function(r){
      return '<tr><td>'+esc(r.key)+' — '+esc(r.name)+'</td><td>'+(HWI_KEYS.indexOf(r.key)>=0?'Overall + HWI':'Overall')+'</td><td>'+fmt(r.baseline)+'</td><td>'+fmt(r.scenario)+'</td><td>'+signed(r.delta)+'</td></tr>';
    }).join('');
    var logo=logoHtml||siteLogoHtml('lxc-logo');
    var wm=logoHtml?logoHtml.replace('lxc-logo','lxc-watermark-logo'):siteLogoHtml('lxc-watermark-logo');
    return '<article class="lxc-cert"><div class="lxc-watermark" aria-hidden="true">'+wm+'</div>'
      +'<header class="lxc-head">'+logo+'<div><div class="lxc-brand">LUPUS CORTEX</div>'
      +'<div class="lxc-tag">Urban Intelligence for Planning and Permission Decisions</div></div></header>'
      +'<h1>Certificate of Area Assessment<br>and Recommendation for Approval</h1>'
      +'<p class="lxc-meta">Certificate No. <b>'+certNo(report)+'</b> &nbsp;·&nbsp; Date: <b>'+today+'</b></p>'
      +'<p>This is to certify that the area at <b>'+esc(place)+'</b> (coordinate <b>'+coords+'</b>) was assessed by Lupus Cortex for the following proposed work:</p>'
      +'<p class="lxc-proposal">“'+esc(String(s.description||'Proposed work as described by the applicant.').slice(0,280))+'”</p>'
      +'<p>At present, the area scores <b>'+fmt(ov.baseline)+' out of 100 overall</b> and <b>'+fmt(hw.baseline)+' out of 100 for human wellbeing</b>. '
      +'With the proposed work carried out as described, the scores become <b>'+fmt(ov.scenario)+' overall ('+signed(ov.delta)+')</b> and '
      +'<b>'+fmt(hw.scenario)+' for human wellbeing ('+signed(hw.delta)+')</b>. The overall score covers all nine indices; the human wellbeing score covers air quality, heat, green environment, water, healthcare and social wellbeing.</p>'
      +'<table><thead><tr><th>Index</th><th>Counts in</th><th>Present</th><th>With proposal</th><th>Change</th></tr></thead><tbody>'+table+'</tbody></table>'
      +'<p>'+findings+'</p>'
      +'<p class="lxc-rec"><b>Recommendation.</b> '+recommendation(s)+'</p>'
      +'<p><b>Conditions.</b> The work must be carried out as described above and must follow all applicable laws, plans and departmental requirements of the approving authority. '
      +'If the proposal, its size or its location changes, a fresh assessment and certificate are required. This certificate supports an approval or permission decision; the final decision and permission rest with the competent government authority.</p>'
      +'<div class="lxc-sign"><div><span></span>Assessed and issued by<br><b>Lupus Cortex</b></div>'
      +'<div><span></span>Approval / permission of the authority<br>Name, signature and seal</div></div>'
      +'<footer>lupuscortexdata.tech · Certificate '+certNo(report)+'</footer></article>';
  }

  var CSS='@page{size:A4;margin:11mm}'
    +'#lxcOverlay{position:fixed;inset:0;background:rgba(10,25,22,.72);z-index:99999;overflow:auto;padding:18px}'
    +'.lxc-toolbar{max-width:190mm;margin:0 auto 10px;display:flex;gap:10px;justify-content:flex-end}'
    +'.lxc-toolbar button{padding:10px 18px;border-radius:10px;border:1px solid #0e7c66;background:#0e7c66;color:#fff;font-weight:700;cursor:pointer}'
    +'.lxc-toolbar .lxc-close{background:#fff;color:#0e7c66}'
    +'.lxc-cert{position:relative;max-width:188mm;min-height:262mm;margin:0 auto;background:#fff;color:#17302a;'
    +'font-family:Georgia,"Times New Roman",serif;font-size:11.5pt;line-height:1.42;padding:14mm 15mm 11mm;box-sizing:border-box;'
    +'border:2.5px solid #0e7c66;outline:1px solid #b7d8cf;outline-offset:-7px}'
    +'.lxc-watermark{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;opacity:.10;filter:brightness(0);pointer-events:none;overflow:hidden}'
    +'.lxc-watermark-logo{width:125mm;height:auto;max-height:125mm}'
    +'.lxc-head{display:flex;align-items:center;gap:14px;border-bottom:1.5px solid #0e7c66;padding-bottom:9px;position:relative}'
    +'.lxc-logo{height:52px;width:auto;max-width:180px;object-fit:contain;filter:brightness(0);opacity:.88}'
    +'.lxc-logo-text{font-weight:700;color:#0e7c66}'
    +'.lxc-brand{font-size:19pt;font-weight:700;letter-spacing:2.5px;color:#0b5c4c}'
    +'.lxc-tag{font-size:9.5pt;font-style:italic;color:#47635b}'
    +'.lxc-cert h1{text-align:center;font-size:16.5pt;line-height:1.3;margin:13px 0 4px;color:#0b5c4c}'
    +'.lxc-meta{text-align:center;margin:0 0 10px;font-size:10pt}'
    +'.lxc-cert p{margin:7px 0;position:relative}'
    +'.lxc-proposal{font-style:italic;border-left:3px solid #14b8a6;padding:4px 10px;background:#f2faf7}'
    +'.lxc-cert table{width:100%;border-collapse:collapse;font-size:9.3pt;margin:9px 0;position:relative}'
    +'.lxc-cert th,.lxc-cert td{border:1px solid #c4ddd5;padding:3.2px 6px;text-align:left}'
    +'.lxc-cert th{background:#e7f4f0;color:#0b5c4c}'
    +'.lxc-cert td:nth-child(n+3),.lxc-cert th:nth-child(n+3){text-align:center}'
    +'.lxc-rec{background:#f2faf7;border:1px solid #b7d8cf;padding:8px 11px}'
    +'.lxc-sign{display:flex;justify-content:space-between;gap:40px;margin-top:26px;font-size:10pt;position:relative}'
    +'.lxc-sign div{flex:1}.lxc-sign span{display:block;border-bottom:1px solid #17302a;height:34px;margin-bottom:6px}'
    +'.lxc-cert footer{text-align:center;font-size:8.5pt;color:#6b837b;margin-top:14px}'
    +'@media print{body>*{display:none!important}#lxcOverlay{display:block!important;position:static;background:none;padding:0;overflow:visible}'
    +'.lxc-toolbar{display:none!important}.lxc-cert{max-width:none;min-height:0;height:246mm;margin:0;padding:8mm 10mm 6mm;font-size:10.4pt;line-height:1.32;page-break-inside:avoid;break-inside:avoid;-webkit-print-color-adjust:exact;print-color-adjust:exact}'
    +'.lxc-cert h1{font-size:15pt;margin:8px 0 3px}.lxc-brand{font-size:17pt}.lxc-logo{height:44px}.lxc-head{padding-bottom:6px}'
    +'.lxc-cert table{font-size:8.6pt;margin:6px 0}.lxc-cert th,.lxc-cert td{padding:2.2px 5px}.lxc-meta{margin-bottom:6px}'
    +'.lxc-rec{padding:6px 9px}.lxc-sign{margin-top:16px}.lxc-cert footer{margin-top:8px}}';

  function ensureStyle(){
    if(document.getElementById('lxcStyle'))return;
    var st=document.createElement('style');st.id='lxcStyle';st.textContent=CSS;
    document.head.appendChild(st);
  }
  var lastScenarioReport=null;
  function openCertificate(report){
    ensureStyle();
    var old=document.getElementById('lxcOverlay');if(old)old.remove();
    var overlay=document.createElement('div');overlay.id='lxcOverlay';
    overlay.setAttribute('role','dialog');overlay.setAttribute('aria-label','Lupus Cortex certificate');
    overlay.innerHTML='<div class="lxc-toolbar"><button type="button" class="lxc-close" id="lxcCloseBtn">Close</button>'
      +'<button type="button" id="lxcPrintBtn">Print / Save as PDF</button></div>'
      +buildCertificateHtml(report);
    document.body.appendChild(overlay);
    document.body.style.overflow='hidden';
    document.getElementById('lxcCloseBtn').onclick=function(){overlay.remove();document.body.style.overflow='';};
    document.getElementById('lxcPrintBtn').onclick=function(){window.print();};
    overlay.onclick=function(e){if(e.target===overlay){overlay.remove();document.body.style.overflow='';}};
    return overlay;
  }
  // Button ONLY inside the Use Case scenario result — nowhere else.
  function injectButton(){
    if(!lastScenarioReport)return null;
    var host=document.querySelector('#recommendationsList .scenario-report');
    if(!host||document.getElementById('lxcCertBtn'))return null;
    ensureStyle();
    var btn=document.createElement('button');
    btn.id='lxcCertBtn';btn.type='button';
    btn.textContent='Generate Certificate for Approval';
    btn.setAttribute('aria-label','Generate one-page certificate for approval or permission');
    btn.style.cssText='margin:14px 0 4px;padding:11px 20px;border-radius:12px;border:1px solid #0e7c66;background:#0e7c66;color:#fff;font-weight:700;font-size:14px;cursor:pointer';
    btn.onclick=function(){openCertificate(lastScenarioReport);};
    host.appendChild(btn);
    return btn;
  }
  if(typeof window!=='undefined'&&window.addEventListener){
    window.addEventListener('cortex:analysis-ready',function(e){
      var r=e&&e.detail;var rep=(r&&r.analysis&&r.indices==null)?r.analysis:r;
      if(rep&&(rep.scenario||(rep.analysis&&rep.analysis.scenario))){
        lastScenarioReport=rep;
        [0,400,1200].forEach(function(ms){setTimeout(injectButton,ms);});
      }
    });
  }
  var api={buildCertificateHtml:buildCertificateHtml,openCertificate:openCertificate,
    injectButton:injectButton,siteLogoHtml:siteLogoHtml,_internals:{recommendation:recommendation,certNo:certNo,CSS:CSS,HWI_KEYS:HWI_KEYS}};
  if(typeof window!=='undefined')window.LupusCertificate=api;
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
}());
