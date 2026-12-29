(function(){"use strict";const S=acquireVsCodeApi(),c={folder:'<svg viewBox="0 0 16 16"><path d="M2 4a1 1 0 011-1h3.4l1.2 1.5H13a1 1 0 011 1v6.5a1 1 0 01-1 1H3a1 1 0 01-1-1V4z"/></svg>',folderOpen:'<svg viewBox="0 0 16 16"><path d="M2 4a1 1 0 011-1h3.2l1.2 1.4H13a1 1 0 011 1V7H4l-1.5 5H2V4z"/><path d="M3.5 7h10.8l-1.3 5.5H2.2L3.5 7z"/></svg>',file:'<svg viewBox="0 0 16 16"><path d="M4 2h5.5L13 5.5V14H4V2z"/><path d="M9.5 2v3.5H13"/></svg>',code:'<svg viewBox="0 0 16 16"><path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M9 3l-2 10"/></svg>',tree:'<svg viewBox="0 0 16 16"><rect x="6" y="2" width="4" height="3" rx="0.6"/><rect x="2" y="11" width="4" height="3" rx="0.6"/><rect x="10" y="11" width="4" height="3" rx="0.6"/><path d="M8 5v3M4 11V8h8v3"/></svg>',sparkle:'<svg viewBox="0 0 16 16"><path d="M8 1.8l1.3 3.9 3.9 1.3-3.9 1.3L8 12.2 6.7 8.3 2.8 7l3.9-1.3L8 1.8z"/></svg>',bot:'<svg viewBox="0 0 16 16"><rect x="3" y="5" width="10" height="8" rx="1.8"/><path d="M8 2.5V5M6 8.8h.2M9.8 8.8h.2M6 11h4"/></svg>',layers:'<svg viewBox="0 0 16 16"><path d="M8 2.5L13.5 5.5 8 8.5 2.5 5.5 8 2.5z"/><path d="M2.5 8.5L8 11.5l5.5-3"/><path d="M2.5 11.2L8 14l5.5-2.8"/></svg>',layout:'<svg viewBox="0 0 16 16"><rect x="2" y="2.5" width="12" height="11" rx="1.2"/><path d="M6.5 2.5v11M6.5 8H14"/></svg>',play:'<svg viewBox="0 0 16 16"><path d="M4.5 3l8 5-8 5V3z"/></svg>',stop:'<svg viewBox="0 0 16 16"><rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" stroke="none"/></svg>',wrench:'<svg viewBox="0 0 16 16"><path d="M10.5 3.2a3 3 0 00-3.8 3.8L3 10.7 5.3 13l3.7-3.7a3 3 0 003.8-3.8l-1.7 1.7-1.8-.5-.5-1.8 1.7-1.7z"/></svg>',cube:'<svg viewBox="0 0 16 16"><path d="M8 2l5.2 3v6L8 14 2.8 11V5L8 2z"/><path d="M8 8v6M8 8l5.2-3M8 8L2.8 5"/></svg>',pulse:'<svg viewBox="0 0 16 16"><path d="M1.5 8.5h3l1.6-4.5 2.6 8 1.8-3.5h4"/></svg>',rocket:'<svg viewBox="0 0 16 16"><path d="M10.5 2.5c2 0 3 1 3 3-1 2.4-2.8 4.4-5.2 5.6l-2.4-2.4C7.1 6.3 9.1 4.5 10.5 2.5z"/><path d="M5.9 8.7L3.2 9.5 6.5 12.8l.8-2.7M3 13l1.8-1.8"/></svg>',sliders:'<svg viewBox="0 0 16 16"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/><circle cx="5.5" cy="4.5" r="1.4" fill="currentColor"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor"/><circle cx="7" cy="11.5" r="1.4" fill="currentColor"/></svg>',refresh:'<svg viewBox="0 0 16 16"><path d="M13 8a5 5 0 11-1.4-3.5L13 5.8"/><path d="M13 2.5v3.3H9.7"/></svg>',swap:'<svg viewBox="0 0 16 16"><path d="M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13"/></svg>',chip:'<svg viewBox="0 0 16 16"><rect x="4.5" y="4.5" width="7" height="7" rx="1"/><path d="M6.5 2v2.5M9.5 2v2.5M6.5 11.5V14M9.5 11.5V14M2 6.5h2.5M2 9.5h2.5M11.5 6.5H14M11.5 9.5H14"/></svg>',beaker:'<svg viewBox="0 0 16 16"><path d="M6 2.5h4M7 2.5v4l-3.4 5.8a1 1 0 00.86 1.5h7.08a1 1 0 00.86-1.5L9 6.5v-4"/><path d="M5.2 10h5.6"/></svg>',compass:'<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.8"/><path d="M10.4 5.6L9.1 9.1 5.6 10.4 6.9 6.9l3.5-1.3z"/></svg>',searchDoc:'<svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.3"/><path d="M10.3 10.3L13.8 13.8"/></svg>',shield:'<svg viewBox="0 0 16 16"><path d="M8 2l5 2v4c0 3.2-2.2 5.2-5 6-2.8-.8-5-2.8-5-6V4l5-2z"/></svg>',check:'<svg viewBox="0 0 16 16"><path d="M3.2 8.4l3.1 3.1 6.5-6.8"/></svg>',close:'<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>'};let r={lang:"zh",mode:"design",engineId:"dsh",engineLabel:"DSH",archProjectName:"",archProjectDesc:"",hasActiveTasks:!1,analyzeRtl:{label:"",desc:"",running:!1,cached:!1},runtime:{status:"",version:""},projectSelection:{current:null,groups:[],totalCount:0},sources:{synthLabel:"",simLabel:"",xdcCount:0,synthNodes:[],simNodes:[],xdcFiles:[],loaded:!1},bdTree:{synthTop:"",simTop:"",synthNodes:[],simNodes:[],statusText:""},tasks:[]};const d={secProjectSource:!1,ps_xpr:null,ps_tcl:null,ps_source:null,secSources:!0,srcSynth:!1,srcSim:!1,srcXdc:!1,secBd:!0,bdSynth:!0,bdSim:!1,nodes:{}},s=(e,t)=>r.lang==="zh"?e:t,a=e=>String(e??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");function v(e){S.postMessage(e)}function $(e,t,o){if(!Array.isArray(e)||!e.length)return"";const i=o>=4?"l4":o===3?"l3":"l2";let p="";for(const l of e){const n=!!(l.hasChildren&&Array.isArray(l.children)&&l.children.length>0),w=!!d.nodes[l.id],u=n?w?"\u25BE":"\u25B8":"",m=l.nodeType==="file"?c.file:l.nodeType==="folder"?c.folder:c.cube,B=l.badge?`<span class="aw-kind-badge ${l.badgeKind==="sim"?"sim":"synth"}">${a(l.badge)}</span>`:"",C=t==="src"&&l.nodeType==="module"?`<span class="aw-inline-actions">
             <button class="aw-mini-act" data-act="openBdScope" data-node-id="${a(l.id)}" data-tree="${a(t)}" title="${a(s("\u5728 BlockView \u6253\u5F00","Open in BlockView"))}">${c.tree}</button>
           </span>`:"";p+=`
        <div class="aw-row ${i}" data-act="nodeClick" data-tree="${a(t)}" data-node-id="${a(l.id)}" data-has-kids="${n?"1":"0"}" title="${a(l.tooltip||l.label)}">
          <span class="aw-chev" data-act="toggleNode" data-node-id="${a(l.id)}">${u}</span>
          <span class="aw-ico">${m}</span>
          <span class="aw-label">${a(l.label)}</span>
          ${B}
          ${l.desc?`<span class="aw-desc">${a(l.desc)}</span>`:""}
          ${C}
        </div>
      `,n&&w&&(p+=$(l.children,t,o+1))}return p}function x(){const e=r.archProjectName||s("\u70B9\u51FB\u6253\u5F00\u753B\u5E03","Open Canvas");return`
      <div class="aw-group-title"><span>${a(s("\u8BBE\u8BA1\u5DE5\u4F5C\u6D41","DESIGN WORKFLOW"))}</span></div>
      <div class="aw-row" data-act="cmd" data-cmd="airtl.architecture.open" title="${a(s("\u6253\u5F00\u67B6\u6784\u8BBE\u8BA1\u753B\u5E03","Open Architecture Design"))}">
        <span class="aw-ico accent">${c.layout}</span>
        <span class="aw-label">${a(s("\u2460 \u67B6\u6784\u8BBE\u8BA1","\u2460 Architecture"))}</span>
        <span class="aw-desc">${a(e)}</span>
        <span class="aw-inline-actions">
          <button class="aw-mini-act" data-act="cmd" data-cmd="airtl.architecture.selectProject" title="${a(s("\u5207\u6362\u67B6\u6784\u84DD\u56FE","Switch Blueprint"))}">${c.swap}</button>
          <button class="aw-mini-act" data-act="cmd" data-cmd="airtl.architecture.revealFiles" title="${a(s("\u5B9A\u4F4D\u8BBE\u8BA1\u6587\u4EF6","Reveal Files"))}">${c.folderOpen}</button>
        </span>
      </div>
      <div class="aw-row disabled" aria-disabled="true" data-disabled-item="editCode" title="${a(s("\u5373\u5C06\u5F00\u653E","Coming soon"))}">
        <span class="aw-ico">${c.code}</span>
        <span class="aw-label">${a(s("\u2461 \u7F16\u8F91\u4EE3\u7801","\u2461 Edit Code"))}</span>
        <span class="aw-soon-tag">${a(s("\u5F85\u5F00\u653E","Soon"))}</span>
      </div>
      <div class="aw-row disabled" aria-disabled="true" data-disabled-item="simulation" title="${a(s("\u5373\u5C06\u5F00\u653E","Coming soon"))}">
        <span class="aw-ico">${c.play}</span>
        <span class="aw-label">${a(s("\u2462 \u4EFF\u771F\u8BBE\u8BA1","\u2462 Simulation"))}</span>
        <span class="aw-soon-tag">${a(s("\u5F85\u5F00\u653E","Soon"))}</span>
      </div>
      <div class="aw-row disabled" aria-disabled="true" data-disabled-item="waveformAnalysis" title="${a(s("\u5373\u5C06\u5F00\u653E","Coming soon"))}">
        <span class="aw-ico">${c.pulse}</span>
        <span class="aw-label">${a(s("\u2463 \u4EFF\u771F\u5206\u6790","\u2463 Waveform Analysis"))}</span>
        <span class="aw-soon-tag">${a(s("\u5F85\u5F00\u653E","Soon"))}</span>
      </div>
      <div class="aw-row disabled" aria-disabled="true" data-disabled-item="synthesis" title="${a(s("\u5373\u5C06\u5F00\u653E","Coming soon"))}">
        <span class="aw-ico">${c.wrench}</span>
        <span class="aw-label">${a(s("\u2464 \u903B\u8F91\u7EFC\u5408","\u2464 Synthesis"))}</span>
        <span class="aw-soon-tag">${a(s("\u5F85\u5F00\u653E","Soon"))}</span>
      </div>
      <div class="aw-row disabled" aria-disabled="true" data-disabled-item="implementation" title="${a(s("\u5373\u5C06\u5F00\u653E","Coming soon"))}">
        <span class="aw-ico">${c.layers}</span>
        <span class="aw-label">${a(s("\u2465 \u5E03\u5C40\u5E03\u7EBF","\u2465 Implementation"))}</span>
        <span class="aw-soon-tag">${a(s("\u5F85\u5F00\u653E","Soon"))}</span>
      </div>
      <div class="aw-row disabled" aria-disabled="true" data-disabled-item="output" title="${a(s("\u5373\u5C06\u5F00\u653E","Coming soon"))}">
        <span class="aw-ico">${c.cube}</span>
        <span class="aw-label">${a(s("\u2466 \u4EA7\u7269\u751F\u6210","\u2466 Output / Bitstream"))}</span>
        <span class="aw-soon-tag">${a(s("\u5F85\u5F00\u653E","Soon"))}</span>
      </div>
      <div class="aw-divider"></div>
      <div class="aw-row disabled" aria-disabled="true" data-disabled-item="autoFlow" title="${a(s("\u5373\u5C06\u5F00\u653E","Coming soon"))}">
        <span class="aw-ico">${c.rocket}</span>
        <span class="aw-label">${a(s("\u5168\u6D41\u7A0B\u7F16\u6392","Auto-Flow"))}</span>
        <span class="aw-soon-tag">${a(s("\u5F85\u5F00\u653E","Soon"))}</span>
      </div>
    `}function k(e){return e==="tcl"?s("Tcl \u811A\u672C","Tcl Scripts"):e==="source"?s("HDL \u6E90\u6587\u4EF6","HDL Sources"):s(".xpr \u5DE5\u7A0B",".xpr Projects")}function A(e){return e==="tcl"?"[tcl]":e==="source"?s("[\u6E90\u6587\u4EF6]","[src]"):"[xpr]"}function b(e){return e==="tcl"?c.code:e==="source"?c.cube:c.file}function y(e){return e==="tcl"?s("\u6D4F\u89C8\u9009\u62E9 Tcl \u811A\u672C\u2026","Browse for a Tcl script\u2026"):e==="source"?s("\u6D4F\u89C8\u9009\u62E9 HDL \u6E90\u6587\u4EF6\u2026","Browse for an HDL source\u2026"):s("\u6D4F\u89C8\u9009\u62E9 .xpr \u5DE5\u7A0B\u2026","Browse for a .xpr project\u2026")}function f(e,t){const o="ps_"+e;return d[o]!==null&&d[o]!==void 0?!!d[o]:t>0}function M(){const e=r.projectSelection||{current:null,groups:[],totalCount:0},t=e.current||null,o=t?`${A(t.mode)} ${t.label}`:s("\u672A\u9009\u62E9","Not selected"),i=t?`${s("\u5F53\u524D\u5DE5\u7A0B\u6765\u6E90\uFF1A","Current project source: ")}${t.path}`:s("\u70B9\u51FB\u5C55\u5F00\u6216\u6309\u53F3\u4FA7 \u21C4 \u9009\u62E9 .xpr / Tcl / HDL \u5DE5\u7A0B\u6765\u6E90","Expand or click \u21C4 to select an .xpr / Tcl / HDL project source"),p=Array.isArray(e.groups)&&e.groups.length?e.groups:[{mode:"xpr",count:0,items:[]},{mode:"tcl",count:0,items:[]},{mode:"source",count:0,items:[]}];let l="";if(d.secProjectSource)for(const n of p){const w=f(n.mode,n.count);if(l+=`
          <div class="aw-row l1" data-act="togglePsGroup" data-mode="${a(n.mode)}" data-count="${n.count}">
            <span class="aw-chev">${w?"\u25BE":"\u25B8"}</span>
            <span class="aw-ico">${b(n.mode)}</span>
            <span class="aw-label">${a(k(n.mode))}</span>
            <span class="aw-desc">(${n.count})</span>
          </div>
        `,w){if(Array.isArray(n.items)&&n.items.length)for(const u of n.items){const m=u.path+(u.top?`
top = ${u.top}`:"")+(u.isCurrent?`
${s("\uFF08\u5F53\u524D\u6765\u6E90\uFF09","(current source)")}`:`
${s("\u70B9\u51FB\u9009\u7528\u6B64\u6765\u6E90","Click to use this source")}`);l+=`
                <div class="aw-row l2 ${u.isCurrent?"is-current":""}" data-act="useProjectSource" data-mode="${a(u.mode)}" data-path="${a(u.path)}" title="${a(m)}">
                  <span class="aw-chev"></span>
                  <span class="aw-ico ${u.isCurrent?"success":""}">${u.isCurrent?c.check:b(u.mode)}</span>
                  <span class="aw-label">${a(u.label)}</span>
                  <span class="aw-desc ${u.isCurrent?"ok-pill":""}">${a(u.isCurrent?`${s("\u5F53\u524D","Active")} \xB7 ${u.relPath}`:u.relPath)}</span>
                </div>
              `}else l+=`<div class="aw-empty-note l2-note">${a(s("\uFF08\u5DE5\u4F5C\u533A\u672A\u626B\u63CF\u5230\uFF09","(None found in workspace)"))}</div>`;l+=`
            <div class="aw-row l2 browse-row" data-act="useProjectSource" data-mode="${a(n.mode)}" data-browse="1" title="${a(y(n.mode))}">
              <span class="aw-chev"></span>
              <span class="aw-ico">${c.folderOpen}</span>
              <span class="aw-label">${a(y(n.mode))}</span>
            </div>
          `}}return`
      <div class="aw-row section-head" data-act="toggleSec" data-sec="secProjectSource" title="${a(i)}">
        <span class="aw-chev">${d.secProjectSource?"\u25BE":"\u25B8"}</span>
        <span class="aw-ico accent">${c.folderOpen}</span>
        <span class="aw-label">${a(s("\u5DE5\u7A0B\u6765\u6E90","Project Source"))}</span>
        <span class="aw-desc ${t?"synth-tag":""}">${a(o)}</span>
        <span class="aw-inline-actions">
          <button class="aw-mini-act" data-act="pickProjectSource" title="${a(s("\u5FEB\u901F\u5207\u6362\u5DE5\u7A0B\u6765\u6E90\uFF08.xpr / Tcl / HDL\uFF09","Quick Pick Project Source (.xpr / Tcl / HDL)"))}">${c.swap}</button>
          <button class="aw-mini-act" data-act="cmd" data-cmd="vivadoProjectExplorer.selectTreeSource" title="${a(s("\u91CD\u65B0\u626B\u63CF\u5DE5\u4F5C\u533A\u6765\u6E90","Rescan Workspace Sources"))}">${c.refresh}</button>
        </span>
      </div>
      ${l}
      <div class="aw-divider"></div>
    `}function T(){const e=r.sources||{},t=r.bdTree||{},o=r.analyzeRtl||{},i=o.running?"accent-tag":o.cached?"ok-pill":"";return`
      ${M()}
      <div class="aw-row section-head" data-act="toggleSec" data-sec="secSources">
        <span class="aw-chev">${d.secSources?"\u25BE":"\u25B8"}</span>
        <span class="aw-ico">${c.file}</span>
        <span class="aw-label">${a(s("\u5DE5\u7A0B\u6E90\u7801","Sources"))}</span>
        <span class="aw-inline-actions">
          <button class="aw-mini-act" data-act="pickProjectSource" title="${a(s("\u9009\u62E9/\u5207\u6362\u5DE5\u7A0B\u6765\u6E90\uFF08.xpr / Tcl / HDL\uFF09","Select Project Source (.xpr / Tcl / HDL)"))}">${c.swap}</button>
          <button class="aw-mini-act" data-act="cmd" data-cmd="vivadoProjectExplorer.refresh" title="${a(s("\u5237\u65B0\u6E90\u7801\u6811","Refresh Sources"))}">${c.refresh}</button>
        </span>
      </div>
      ${d.secSources?`
        <div class="aw-row l1" data-act="toggleSec" data-sec="srcSynth">
          <span class="aw-chev">${d.srcSynth?"\u25BE":"\u25B8"}</span>
          <span class="aw-ico teal">${c.chip}</span>
          <span class="aw-label">${a(s("\u7EFC\u5408\u6E90\u7801","Synthesis"))}</span>
          <span class="aw-desc synth-tag">${a(e.synthLabel||s("\u672A\u9009\u62E9","None"))}</span>
          <span class="aw-inline-actions">
            <button class="aw-mini-act" data-act="pickProjectSource" title="${a(s("\u5207\u6362\u5DE5\u7A0B\u6765\u6E90\uFF08.xpr / Tcl / HDL\uFF09","Switch Project Source (.xpr / Tcl / HDL)"))}">${c.swap}</button>
          </span>
        </div>
        ${d.srcSynth?e.synthNodes&&e.synthNodes.length?$(e.synthNodes,"src",2):`<div class="aw-empty-note">${a(s("\u6682\u65E0\u7EFC\u5408\u6E90\u7801\uFF0C\u70B9\u51FB\u53F3\u4FA7 \u21C4 \u9009\u62E9 .xpr / Tcl / RTL","No synthesis sources. Click \u21C4 to select source."))}</div>`:""}

        <div class="aw-row l1" data-act="toggleSec" data-sec="srcSim">
          <span class="aw-chev">${d.srcSim?"\u25BE":"\u25B8"}</span>
          <span class="aw-ico purple">${c.beaker}</span>
          <span class="aw-label">${a(s("\u4EFF\u771F\u6E90\u7801","Simulation"))}</span>
          <span class="aw-desc sim-tag">${a(e.simLabel||s("\u672A\u914D\u7F6E","None"))}</span>
        </div>
        ${d.srcSim?e.simNodes&&e.simNodes.length?$(e.simNodes,"src",2):`<div class="aw-empty-note">${a(s("\u5F53\u524D\u5DE5\u7A0B\u672A\u53D1\u73B0\u72EC\u7ACB\u4EFF\u771F\u9876\u5C42","No simulation top found in current project."))}</div>`:""}

        <div class="aw-row l1" data-act="toggleSec" data-sec="srcXdc">
          <span class="aw-chev">${d.srcXdc?"\u25BE":"\u25B8"}</span>
          <span class="aw-ico">${c.folder}</span>
          <span class="aw-label">${a(s("\u7EA6\u675F\u6587\u4EF6","Constraints"))}</span>
          <span class="aw-desc">${a(String(e.xdcCount||0))}</span>
        </div>
        ${d.srcXdc?e.xdcFiles&&e.xdcFiles.length?$(e.xdcFiles,"src",2):`<div class="aw-empty-note">${a(s("\u65E0\u7EA6\u675F\u6587\u4EF6","No constraint files."))}</div>`:""}
      `:""}

      <div class="aw-divider"></div>

      <div class="aw-row section-head" data-act="toggleSec" data-sec="secBd">
        <span class="aw-chev">${d.secBd?"\u25BE":"\u25B8"}</span>
        <span class="aw-ico">${c.tree}</span>
        <span class="aw-label">${a(s("\u6A21\u5757\u7ED3\u6784\u6811","Block Tree"))}</span>
        ${d.secBd?"":`<span class="aw-desc">${a(s("\u7EFC\u5408 \xB7 \u4EFF\u771F","Synth \xB7 Sim"))}</span>`}
        <span class="aw-inline-actions">
          <button class="aw-mini-act" data-act="cmd" data-cmd="vivadoBD.refresh" title="${a(s("\u5237\u65B0\u6A21\u5757\u7ED3\u6784\u6811","Refresh Block Tree"))}">${c.refresh}</button>
        </span>
      </div>
      ${d.secBd?t.statusText&&!(t.synthNodes?.length||t.simNodes?.length)?`<div class="aw-empty-note">${a(t.statusText)}</div>`:`
            <div class="aw-row l1" data-act="toggleSec" data-sec="bdSynth">
              <span class="aw-chev">${d.bdSynth?"\u25BE":"\u25B8"}</span>
              <span class="aw-ico teal">${c.chip}</span>
              <span class="aw-label">${a(s("\u7EFC\u5408\u89C6\u56FE","Synthesis"))}</span>
              <span class="aw-desc synth-tag">${a(t.synthTop||s("\u672A\u89E3\u6790","Unresolved"))}</span>
              <span class="aw-inline-actions">
                <button class="aw-mini-act" data-act="pickProjectSource" title="${a(s("\u5207\u6362\u5DE5\u7A0B\u6765\u6E90\uFF08.xpr / Tcl / HDL\uFF09","Switch Project Source (.xpr / Tcl / HDL)"))}">${c.swap}</button>
              </span>
            </div>
            ${d.bdSynth?t.synthNodes&&t.synthNodes.length?$(t.synthNodes,"bd",2):`<div class="aw-empty-note">${a(s("\u6682\u65E0\u7EFC\u5408\u7ED3\u6784\u6811","No synthesis hierarchy yet."))}</div>`:""}

            <div class="aw-row l1" data-act="toggleSec" data-sec="bdSim">
              <span class="aw-chev">${d.bdSim?"\u25BE":"\u25B8"}</span>
              <span class="aw-ico purple">${c.beaker}</span>
              <span class="aw-label">${a(s("\u4EFF\u771F\u89C6\u56FE","Simulation"))}</span>
              <span class="aw-desc sim-tag">${a(t.simTop||s("\u65E0\u4EFF\u771F\u9876\u5C42","No Sim Top"))}</span>
            </div>
            ${d.bdSim?t.simNodes&&t.simNodes.length?$(t.simNodes,"bd",2):`<div class="aw-empty-note">${a(s("\u5F53\u524D\u5DE5\u7A0B\u65E0\u72EC\u7ACB\u4EFF\u771F\u7ED3\u6784\u6811","No simulation hierarchy in current project."))}</div>`:""}
          `:""}

      <div class="aw-divider"></div>

      <div class="aw-row" data-act="cmd" data-cmd="vivadoWorkflow.analyzeRtl" title="${a(s("AI \u5168\u91CF\u89E3\u6790\u5F53\u524D\u5DE5\u7A0B RTL \u6A21\u5757","AI Analyze All RTL"))}">
        <span class="aw-ico teal">${c.sparkle}</span>
        <span class="aw-label">${a(s("\u5168\u91CF\u4EE3\u7801\u89E3\u6790","Analyze All RTL"))}</span>
        <span class="aw-desc ${i}">${a(o.desc||s("\u70B9\u51FB\u5F00\u59CB","Click to run"))}</span>
        <span class="aw-inline-actions">
          ${o.running?`<button class="aw-mini-act" data-act="cmd" data-cmd="vivadoWorkflow.stopRtlAnalysis" title="${a(s("\u505C\u6B62\u5206\u6790","Stop Analysis"))}">${c.stop}</button>`:`<button class="aw-mini-act" data-act="cmd" data-cmd="airtl.ai.toggleFullAnalysisSessionMode" title="${a(s("\u5207\u6362\u4F1A\u8BDD\u6A21\u5F0F","Toggle Session Mode"))}">${c.swap}</button>`}
        </span>
      </div>
    `}function L(){const e=Array.isArray(r.tasks)?r.tasks:[],t=e.filter(n=>n.isActive),o=e.filter(n=>!n.isActive);let i="";if(!e.length)i=`
        <div class="aw-empty-note">${a(s("\u5F53\u524D\u5DE5\u7A0B\u6682\u65E0\u540E\u53F0\u4EFB\u52A1","No background tasks for current project"))}</div>
      `;else{for(const n of t){const w=n.total>0?Math.min(100,Math.max(8,Math.round(n.completed/n.total*100))):35;i+=`
          <div class="aw-sys-card" data-act="openTask" data-task-id="${a(n.id)}">
            <div class="aw-sys-card-row">
              <strong style="display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden;text-overflow:ellipsis">
                <span class="aw-ico purple">${c.sparkle}</span>
                <span>${a(n.title)}</span>
              </strong>
              <span style="display:inline-flex;align-items:center;gap:4px;flex-shrink:0">
                <span style="color:var(--aw-purple);font-weight:600">${a(n.progressText||n.statusLabel)}</span>
                ${n.canCancel?`<button class="aw-mini-act" data-act="cancelTask" data-task-id="${a(n.id)}" title="${a(s("\u505C\u6B62\u4EFB\u52A1","Cancel Task"))}">${c.stop}</button>`:n.canRemove?`<button class="aw-mini-act" data-act="removeTask" data-task-id="${a(n.id)}" title="${a(s("\u79FB\u9664\u6392\u961F\u4EFB\u52A1","Remove Queued Task"))}">${c.close}</button>`:""}
              </span>
            </div>
            <div class="aw-sys-card-row" style="color:var(--aw-muted);font-size:10.5px">
              <span style="overflow:hidden;text-overflow:ellipsis">${a(n.detail||n.statusLabel)}</span>
              <span>${a(r.engineLabel)}</span>
            </div>
            <div class="aw-progress"><div class="aw-progress-fill" style="width:${w}%"></div></div>
          </div>
        `}for(const n of o.slice(0,8)){const w=n.status==="completed"||n.status==="ended";i+=`
          <div class="aw-row" data-act="openTask" data-task-id="${a(n.id)}" title="${a(n.tooltip||n.title)}">
            <span class="aw-ico ${w?"success":""}">${c.sparkle}</span>
            <span class="aw-label">${a(n.title)}</span>
            <span class="aw-desc ${w?"ok-pill":""}">${a(n.statusLabel)}</span>
          </div>
        `}}const p=r.runtime?.version?r.runtime.version:r.runtime?.status||s("\u6253\u5F00\u63A7\u5236\u53F0","Open Console"),l=r.runtime?.connected?"ok-pill":"";return`
      <div class="aw-group-title">
        <span>${a(s("\u540E\u53F0\u4EFB\u52A1","BACKGROUND TASKS"))}</span>
        <button class="aw-mini-act" data-act="cmd" data-cmd="airtl.dsh.refreshTasks" title="${a(s("\u5237\u65B0\u540E\u53F0\u4EFB\u52A1","Refresh Tasks"))}">${c.refresh}</button>
      </div>
      ${i}

      <div class="aw-divider"></div>

      <div class="aw-group-title"><span>${a(s("\u5DE5\u4F5C\u53F0\u914D\u7F6E\u4E0E\u8BBE\u7F6E","SETTINGS & RUNTIME"))}</span></div>
      <div class="aw-row" data-act="cmd" data-cmd="airtl.selectAiEngine" title="${a(s("\u5207\u6362\u5168\u5C40 AI \u5F15\u64CE\uFF08\u4FEE\u6539\u540E\u81EA\u52A8\u8BB0\u4F4F\uFF09","Switch Global AI Engine"))}">
        <span class="aw-ico">${c.bot}</span>
        <span class="aw-label">${a(s("\u5168\u5C40 AI \u5F15\u64CE","Global AI Engine"))}</span>
        <span class="aw-desc accent-tag">${a(r.engineLabel)}</span>
        <span class="aw-inline-actions">
          <button class="aw-mini-act" data-act="cmd" data-cmd="airtl.selectAiEngine" title="${a(s("\u5207\u6362\u5F15\u64CE","Switch Engine"))}">${c.swap}</button>
        </span>
      </div>
      <div class="aw-row" data-act="cmd" data-cmd="airtl.dsh.openWebPanel" title="${a(s("\u6253\u5F00 DSH \u63A7\u5236\u53F0 / \u914D\u7F6E API Key \u4E0E\u8FD0\u884C\u73AF\u5883","Open DSH Console & Runtime Settings"))}">
        <span class="aw-ico">${c.chip}</span>
        <span class="aw-label">${a(s("DSH \u63A7\u5236\u53F0\u4E0E\u8FD0\u884C\u73AF\u5883","DSH Console & Runtime"))}</span>
        <span class="aw-desc ${l}">${a(p)}</span>
      </div>
      <div class="aw-row" data-act="cmd" data-cmd="airtl.dsh.openPromptPolicy" title="${a(s("\u67E5\u770B/\u7F16\u8F91 RTL \u89C4\u5219\u4E0E\u63D0\u793A\u8BCD\u7B56\u7565","Open RTL Rules & Prompts"))}">
        <span class="aw-ico">${c.shield}</span>
        <span class="aw-label">${a(s("RTL \u89C4\u5219\u4E0E\u63D0\u793A\u8BCD","RTL Rules & Prompts"))}</span>
        <span class="aw-desc">${a(s("\u914D\u7F6E","Config"))}</span>
      </div>
      <div class="aw-row" data-act="openSettings" title="${a(s("\u6253\u5F00 VS Code \u4E2D\u7684 Airtl \u8BBE\u7F6E","Open Airtl Settings"))}">
        <span class="aw-ico">${c.sliders}</span>
        <span class="aw-label">${a(s("\u6253\u5F00 Airtl \u8BBE\u7F6E","Open Airtl Settings"))}</span>
        <span class="aw-desc">${a(s("\u6269\u5C55\u504F\u597D","Preferences"))}</span>
      </div>
    `}function g(){const e=document.getElementById("app");if(!e)return;const t=r.mode||"design",o=t==="design"?x():t==="review"?T():L();e.innerHTML=`
      <div class="aw-shell">
        <div class="aw-top">
          <div class="aw-mode-grid" role="tablist">
            <button type="button" class="aw-mode-card ${t==="design"?"active-design":""}" data-act="setMode" data-mode="design" role="tab" aria-selected="${t==="design"}">
              <div class="aw-mode-title">${c.compass}<span>${a(s("\u8BBE\u8BA1\u6A21\u5F0F","Design"))}</span></div>
              <div class="aw-mode-sub">${a(s("\u67B6\u6784\xB7\u7F16\u7801\xB7\u5B9E\u73B0","Arch\xB7Code\xB7Build"))}</div>
            </button>
            <button type="button" class="aw-mode-card ${t==="review"?"active-review":""}" data-act="setMode" data-mode="review" role="tab" aria-selected="${t==="review"}">
              <div class="aw-mode-title">${c.searchDoc}<span>${a(s("\u5BA1\u9605\u6A21\u5F0F","Review"))}</span></div>
              <div class="aw-mode-sub">${a(s("\u6E90\u7801\xB7\u7ED3\u6784\xB7\u89E3\u6790","Src\xB7Tree\xB7AI"))}</div>
            </button>
            <button type="button" class="aw-mode-card ${t==="system"?"active-system":""}" data-act="setMode" data-mode="system" role="tab" aria-selected="${t==="system"}">
              <div class="aw-mode-title">${c.sliders}<span>${a(s("\u4EFB\u52A1\u8BBE\u7F6E","System"))}</span>${r.hasActiveTasks?'<span class="aw-task-dot"></span>':""}</div>
              <div class="aw-mode-sub">${a(s("\u4EFB\u52A1\xB7\u914D\u7F6E","Tasks\xB7Config"))}</div>
            </button>
          </div>
          <div class="aw-agent-strip">
            <button type="button" class="aw-agent-left" data-act="cmd" data-cmd="airtl.openAgentPanel" title="${a(s("\u6253\u5F00 Airtl Agent \u5BF9\u8BDD\u9762\u677F","Open Airtl Agent"))}">
              ${c.sparkle}<span>Airtl Agent</span>
            </button>
            <button type="button" class="aw-agent-right" data-act="cmd" data-cmd="airtl.selectAiEngine" title="${a(s("\u5207\u6362\u5168\u5C40 AI \u5F15\u64CE","Switch Global AI Engine"))}">
              <span>${a(r.engineLabel)}</span>${c.swap}
            </button>
          </div>
        </div>
        <div class="aw-body">${o}</div>
      </div>
    `}let h={id:"",ts:0};document.addEventListener("click",e=>{const t=e.target&&e.target.closest?e.target.closest("[data-act]"):null;if(!t||t.classList.contains("disabled"))return;const o=t.getAttribute("data-act");if(e.stopPropagation(),o==="setMode"){const i=t.getAttribute("data-mode")||"design";r.mode!==i&&(r.mode=i,g(),v({type:"setMode",mode:i}));return}if(o==="toggleSec"){const i=t.getAttribute("data-sec");i&&(d[i]=!d[i],g());return}if(o==="togglePsGroup"){const i=t.getAttribute("data-mode")||"",p=Number(t.getAttribute("data-count")||0);i&&(d["ps_"+i]=!f(i,p),g());return}if(o==="pickProjectSource"){v({type:"pickProjectSource"});return}if(o==="useProjectSource"){const i=t.getAttribute("data-mode")||"",p=t.getAttribute("data-browse")==="1",l=t.getAttribute("data-path")||"";i&&v({type:"useProjectSource",mode:i,path:l,browse:p});return}if(o==="toggleNode"){const i=t.getAttribute("data-node-id");i&&(d.nodes[i]=!d.nodes[i],g());return}if(o==="nodeClick"){const i=t.getAttribute("data-tree")||"src",p=t.getAttribute("data-node-id")||"",l=t.getAttribute("data-has-kids")==="1",n=Date.now(),w=h.id===p&&n-h.ts<420;h={id:p,ts:n},l&&!w&&(d.nodes[p]=!d.nodes[p],g()),v({type:"nodeAction",tree:i,nodeId:p,isDoubleClick:w});return}if(o==="openBdScope"){v({type:"openBdScope",tree:t.getAttribute("data-tree")||"src",nodeId:t.getAttribute("data-node-id")||""});return}if(o==="cmd"){const i=t.getAttribute("data-cmd");i&&v({type:"executeCommand",command:i});return}if(o==="openSettings"){v({type:"openSettings"});return}if(o==="openTask"){v({type:"openTask",taskId:t.getAttribute("data-task-id")||""});return}if(o==="cancelTask"){v({type:"cancelTask",taskId:t.getAttribute("data-task-id")||""});return}o==="removeTask"&&v({type:"removeTask",taskId:t.getAttribute("data-task-id")||""})}),window.addEventListener("message",e=>{const t=e.data;!t||typeof t!="object"||(t.type==="state"&&t.state&&typeof t.state=="object"?(r={...r,...t.state},g()):t.type==="switchMode"&&typeof t.mode=="string"&&(r.mode=t.mode,g()))}),g(),v({type:"ready"})})();
