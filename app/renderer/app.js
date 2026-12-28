'use strict';
const C=window.ComicCore,H=window.ComicHost;
let S={rows:[],settings:Object.assign({},C.DEFAULTS),root:'',canUndo:false};
let installInfo=null,installWorking=false;
let selected=new Set(),busy=false,filter='all',query='',modal=null,draft=null,progress=null,toastTimer;
const coverClientCache=new Map();
let hoverTimer=null,hoverRowId=null,conflictGroups=null,conflictsLoading=false,conflictGeneration=0;
const $=s=>document.querySelector(s);
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const slug=s=>String(s).toLowerCase().replace(/[^a-z0-9]/g,'');
function toast(msg,bad=false){const t=$('#toast');t.textContent=msg;t.className=bad?'bad':'';clearTimeout(toastTimer);toastTimer=setTimeout(()=>t.classList.add('hidden'),bad?8000:4500);}
function accept(v,reset=false) {
 if(v&&v.rows) {
  const old=new Set(S.rows.map(r=>r.id));
  S=v;
  if(reset)selected=new Set();
  for(const id of [...selected])if(!S.rows.some(r=>r.id===id))selected.delete(id);
  for(const r of S.rows)if(!old.has(r.id)||reset){if(r.canRename)selected.add(r.id);}
  conflictGroups=null;conflictGeneration++;
  if(filter==='conflict'&&S.rows.some(r=>r.status==='Conflict'))loadConflictDetails();
 }
}
async function act(method,args={},opts={}) {
 if(busy)return null;
 busy=true;progress=null;render();
 try {
  const v=await H.call(method,args);
  const newScan=v&&v.rows&&(
   (method==='pickFolder'&&Array.isArray(v.warnings))||
   (method==='scan'&&!args.append&&(!!args.root||Array.isArray(args.paths)))
  );
  if(newScan){resetRenderScroll=true;pendingRenderScroll=null;}
  accept(v,!!opts.reset);
  if(v&&v.warnings&&v.warnings.length)toast(v.warnings.length+' folder(s) could not be read.',true);
  return v;
 }catch(e){toast(e.message.replace(/^Error invoking remote method.*?: /,''),true);return null;}
 finally{busy=false;progress=null;render();}
}
const TAB_LABELS={all:'All comics',ready:'Ready to rename',missing:'Missing metadata',conflict:'Conflicts',unchanged:'Unchanged'};
function visible(){return C.visibleRows(S.rows,filter,query);}
function activeSelection(){return C.selectedRows(S.rows,selected,filter,query);}
const dis=()=>busy?'disabled':'';
function parentLabel(p){const parts=p.split(/[\\/]/);return parts.length>1?parts[parts.length-2]:'';}
function statusClass(s){return s==='Ready'?'green':s==='Conflict'?'red':s.startsWith('Missing')?'amber':'neutral';}
function stat(f,label,n,color){
 const count=C.tabRows(S.rows,f).filter(r=>selected.has(r.id)).length;
 return `<button class="stat ${filter===f?'active':''}" data-filter="${f}" role="tab" aria-selected="${filter===f}"><span class="stat-label"><span><i class="${color}"></i>${label}</span>${S.rows.length?`<small>${count} selected</small>`:''}</span><b>${n}</b></button>`;
}
function formatBytes(b){b=Number(b)||0;if(!b)return '0 B';if(b<1024)return b+' B';if(b<1024*1024)return (b/1024).toFixed(1)+' KB';return (b/1024/1024).toFixed(1)+' MB';}
function progressText(){
 if(!progress)return 'Working…';
 if(progress.type==='scan')return 'Reading '+progress.current+' / '+progress.total+' — '+progress.name;
 if(progress.type==='rename')return 'Renaming '+progress.current+' / '+progress.total+' — '+progress.name+'…';
 if(progress.type==='gcd')return 'Extracting GCD database ('+progress.current+'%) — '+progress.name+'…';
 return 'Looking up '+progress.current+' / '+progress.total+' — '+progress.name+'…';
}
function cacheSize(bytes) {
 bytes=Number(bytes)||0;
 if(!bytes)return '0 KB';
 if(bytes<1024)return '<1 KB';
 if(bytes<1024*1024)return Math.round(bytes/1024)+' KB';
 return (bytes/1024/1024).toFixed(2)+' MB';
}
function cacheHTML() {
 const c=S.lookupCache||{bytes:0};
 return '<span id="cacheSize" class="muted">'+esc(cacheSize(c.bytes))+' on disk</span><button type="button" data-a="clearLookupCache" '+(busy?'disabled':'')+'>Clear Cache</button>';
}
let renderedFilter=null,resetRenderScroll=false,pendingRenderScroll=null;
function scrollClamp(value,max){return Math.max(0,Math.min(value||0,Math.max(0,max||0)));}
function scrollElementSelector(el) {
 if(el.id)return '#'+CSS.escape(el.id);
 if(el.classList&&el.classList.contains('tablewrap'))return '.tablewrap';
 if(el.tagName==='MAIN')return '#app main';
 if(el.classList&&el.classList.length) {
  const selector='#app '+el.tagName.toLowerCase()+'.'+CSS.escape(el.classList[0]);
  if(document.querySelector(selector)===el)return selector;
 }
 return null;
}
function captureRenderScroll() {
 const entries=[],seen=new Set();
 const add=el=>{
  const selector=scrollElementSelector(el);
  if(!selector||seen.has(selector))return;
  seen.add(selector);
  entries.push({selector,top:el.scrollTop,left:el.scrollLeft});
 };
 const wrap=$('.tablewrap');
 if(wrap) {
  add(wrap);
  for(let p=wrap.parentElement;p&&p!==document.body&&p!==document.documentElement;p=p.parentElement)add(p);
 }
 for(const el of document.querySelectorAll('#app *')) {
  if(el.scrollTop||el.scrollLeft)add(el);
 }
 return {entries,x:window.scrollX||0,y:window.scrollY||0};
}
function restoreRenderScroll(state,reset=false) {
 for(const entry of state.entries) {
  const el=$(entry.selector);if(!el)continue;
  el.scrollTop=reset?0:scrollClamp(entry.top,el.scrollHeight-el.clientHeight);
  el.scrollLeft=reset?0:scrollClamp(entry.left,el.scrollWidth-el.clientWidth);
 }
 const doc=document.scrollingElement||document.documentElement;
 const x=reset?0:scrollClamp(state.x,doc.scrollWidth-doc.clientWidth);
 const y=reset?0:scrollClamp(state.y,doc.scrollHeight-doc.clientHeight);
 if((window.scrollX||0)!==x||(window.scrollY||0)!==y)window.scrollTo({left:x,top:y,behavior:'instant'});
}
function captureRenderFocus() {
 const el=document.activeElement;
 if(!el||!$('#app').contains(el)||el===document.body)return null;
 let selector=null;
 if(el.id)selector='#app #'+CSS.escape(el.id);
 else if(el.dataset.select)selector='#app [data-select="'+CSS.escape(el.dataset.select)+'"]';
 else if(el.dataset.conflictCard)selector='#app [data-conflict-card="'+CSS.escape(el.dataset.conflictCard)+'"]';
 else if(el.dataset.filter)selector='#app [data-filter="'+CSS.escape(el.dataset.filter)+'"]';
 else if(el.dataset.a) {
  selector='#app [data-a="'+CSS.escape(el.dataset.a)+'"]';
  for(const [key,attr] of [['id','data-id'],['conflictKey','data-conflict-key']]) {
   if(el.dataset[key]!==undefined)selector+='['+attr+'="'+CSS.escape(el.dataset[key])+'"]';
  }
 }
 if(!selector)return null;
 let start=null,end=null,direction=null;
 try {
  if(typeof el.selectionStart==='number'){start=el.selectionStart;end=el.selectionEnd;direction=el.selectionDirection;}
 }catch{}
 return {selector,start,end,direction};
}
function restoreRenderFocus(state) {
 if(!state||modal)return;
 const el=$(state.selector);
 if(!el||el.disabled)return;
 el.focus({preventScroll:true});
 if(state.start!==null&&typeof el.setSelectionRange==='function') {
  try{el.setSelectionRange(state.start,state.end===null?state.start:state.end,state.direction||'none');}catch{}
 }
}

function render() {
 const pathValue=$('#folderPath')?$('#folderPath').value:S.root;
 const resetScroll=resetRenderScroll||(renderedFilter!==null&&renderedFilter!==filter);
 const savedScroll=resetScroll?captureRenderScroll():(pendingRenderScroll||captureRenderScroll());
 const savedFocus=captureRenderFocus();
 resetRenderScroll=false;
 renderedFilter=filter;
 pendingRenderScroll=null;
 const rows=visible(),ready=S.rows.filter(r=>r.status==='Ready').length;
 const missing=S.rows.filter(r=>r.status.startsWith('Missing')).length;
 const conflicts=S.rows.filter(r=>r.status==='Conflict').length;
 const unchanged=S.rows.filter(r=>r.status==='Unchanged').length;
 const chosen=activeSelection(),renameable=chosen.filter(r=>r.canRename);
 const all=rows.length>0&&rows.every(r=>selected.has(r.id));
 const scopeLabel=TAB_LABELS[filter]||'All comics';
 $('#app').innerHTML=`
 <header>
  <div class="brand"><img src="logo.png" alt=""><div><h1>Comic Renamer <span>v1.1.6</span></h1><p>Organize your comic library</p></div></div>
  <nav><button data-a="undo" ${dis()} ${!S.canUndo?'disabled':''}>↶ Undo Last Batch</button><button data-a="settings" ${dis()}>⚙ Settings</button></nav>
 </header>
 <main>
  ${installInfo&&installInfo.supported&&!installInfo.runningInstalled&&!installInfo.dismissed?`<section class="install-banner"><div><b>Use Comic Renamer your way</b><span>Run portable without changing anything, or install to Windows with Start Menu and Desktop shortcuts.</span></div><div class="inline"><button data-a="runPortable">Run Portable</button><button class="primary" data-a="installApp">Install to Windows</button><button class="close" data-a="runPortable" aria-label="Dismiss installation banner">×</button></div></section>`:''}
  <section class="library">
   <div class="sectionhead"><div><h2>Your library</h2><p>Open a local folder or network share, or drag comic books and folders into this window.</p></div>
    <label class="check"><input type="checkbox" id="recursive" ${S.settings.recursive?'checked':''} ${dis()}> Include subfolders</label></div>
   <div class="folderbar"><div class="pathinput"><span>▤</span><input id="folderPath" type="text" value="${esc(S.root||pathValue||'')}" placeholder="C:\Comics or \\server\share\Comics" aria-label="Folder path" ${dis()}></div>
    <button data-a="scanPath" ${dis()}>Scan Path</button><button class="primary" data-a="pick" ${dis()}>Choose Folder</button><button data-a="files" ${dis()}>Add Files</button></div>
  </section>
  <section class="stats" role="tablist" aria-label="Comic status">
   ${stat('all','All comics',S.rows.length,'neutral')}
   ${stat('ready','Ready to rename',ready,'green')}
   ${stat('missing','Missing metadata',missing,'amber')}
   ${stat('conflict','Conflicts',conflicts,'red')}
   ${stat('unchanged','Unchanged',unchanged,'neutral')}
  </section>
  <section class="previewcard">
   <div class="tablehead"><div><h2>Rename preview <span class="dry">DRY RUN</span></h2><p>${S.settings.writeComicInfo?'Files stay untouched until you choose Rename Selected. Renaming also writes ComicInfo.xml into CBZ files.':'Files stay untouched until you choose Rename Selected.'}</p></div>
    <div class="tools"><input id="search" type="search" placeholder="Filter comics…" value="${esc(query)}" aria-label="Filter comics">
     <button data-a="lookup" ${dis()} ${!chosen.length?'disabled':''}>Look Up Online${chosen.length?' ('+chosen.length+')':''}</button>
     <button class="${chosen.length>=2?'primary batch-fix-button':''}" data-a="batch" ${dis()} ${!chosen.length?'disabled':''}>Batch Fix Match${chosen.length?' ('+chosen.length+')':''}</button></div></div>
   ${S.rows.length?`<div class="selectionbar"><span id="selectionScope"><b>${chosen.length} selected</b> in ${esc(scopeLabel)}${query?' matching “'+esc(query)+'”':''}<span class="muted"> — ${filter==='all'?'Selection and actions cover all comics.':'Selection and actions affect only this tab.'}</span></span><div class="inline"><button class="link" data-a="selectScope" ${dis()} ${!rows.length||all?'disabled':''}>Select All</button><button class="link" data-a="deselectScope" ${dis()} ${!chosen.length?'disabled':''}>Deselect All</button></div></div>`:''}
   <div id="lookupProgress" class="lookup-progress ${busy&&progress&&(progress.type==='lookup'||progress.type==='rename'||progress.type==='gcd')?'':'hidden'}" role="status" aria-live="polite">
    <div class="inline between"><b id="lookupProgressText">${esc(progressText())}</b><button class="link" data-a="cancel">Cancel</button></div>
    <progress id="lookupProgressBar" max="${progress&&progress.total||1}" value="${progress&&progress.current||0}"></progress>
    <div id="lookupProgressNotice" class="hint">${esc(progress&&progress.notice||'')}</div>
   </div>
   <div class="tablewrap ${filter==='conflict'?'conflicts-wrap':''}">
   ${S.rows.length?(filter==='conflict'&&rows.length?renderConflictsHTML(rows):`
    <table><colgroup><col style="width:42px"><col style="width:25%"><col style="width:28%"><col style="width:10%"><col style="width:10%"><col style="width:9%"><col style="width:12%"><col style="width:82px"></colgroup>
    <thead><tr><th><input type="checkbox" id="selectAll" aria-label="Select all visible comics" title="Select or deselect comics in ${esc(scopeLabel)}" ${all?'checked':''} ${dis()}></th><th>Original Filename</th><th>Proposed New Name</th><th>Metadata Source</th><th>Publisher</th><th>Original Date</th><th>Status</th><th></th></tr></thead>
    <tbody>${rows.map(r=>`
     <tr class="${selected.has(r.id)?'selected':''}">
      <td><input type="checkbox" data-select="${r.id}" aria-label="Select ${esc(r.name)}" ${selected.has(r.id)?'checked':''} ${dis()}></td>
      <td><div class="original has-cover" data-cover-id="${r.id}" title="${esc(r.path)}">${esc(r.name)}</div>${r.path.slice(0,r.path.length-r.name.length-1)!==S.root?`<div class="sub nested">${esc(parentLabel(r.path))}</div>`:''}</td>
      <td>${r.proposedFolder?`<div class="proposed-folder" title="${esc(r.target||r.proposed)}">📁 ${esc(r.proposedFolder)}/</div>`:''}<div class="proposed" title="${esc(r.proposed)}">${esc(r.proposedName||r.proposed)}</div></td>
      <td><span class="badge ${slug(r.source)}" title="${esc(r.warning)}">${esc(r.source)}</span></td>
      <td>${r.meta.publisher?esc(r.meta.publisher):'<span class="muted">—</span>'}</td>
      <td class="date">${r.meta.date?esc(r.meta.date):'<span class="muted">—</span>'}</td>
      <td><span class="status ${statusClass(r.status)}" title="${esc(r.detail)}"><i></i>${esc(r.status)}</span>${r.error?'<div class="error">'+esc(r.error)+'</div>':''}</td>
      <td><div class="row-actions"><button class="edit" data-a="edit" data-id="${r.id}" ${dis()}>Edit</button><button class="edit" data-a="reveal" data-id="${r.id}" title="Show in Folder" aria-label="Show in Folder" ${dis()}>Reveal</button></div></td>
     </tr>`).join('')}</tbody></table>
     ${!rows.length?'<div class="noresults">No comics match this filter.</div>':''}`)
   :`<div class="empty"><img src="logo.png" alt=""><h2>Bring your comic collection into order</h2><p>Drop .cbz, .cbr, .cb7, .cbt, .pdf or .epub files here.<br>Comic Renamer reads embedded metadata first, then the filename.</p><button class="primary" data-a="pick" ${dis()}>Choose a Comic Folder</button></div>`}
   </div>
   <div class="tablefoot"><span>${rows.length} of ${S.rows.length} comics shown</span><div class="inline"><button class="edit" data-a="removeRenamed" title="Remove already-renamed comics from this list (files stay on disk)" ${dis()} ${!S.rows.some(r=>r.status==='Unchanged'||r.renamedInSession)?'disabled':''}>Remove Renamed</button>${S.rows.length?'<button class="link" data-a="rescan" '+dis()+'>Rescan</button><button class="link" data-a="clear" '+dis()+'>Clear list</button>':''}</div></div>
  </section>
 </main>
 <footer><div class="footinfo">${busy?`<span class="spinner"></span><span id="progressText">${esc(progressText())}</span>${progress&&['scan','lookup'].includes(progress.type)?'<button class="link" data-a="cancel">Cancel</button>':''}`:`<b>${chosen.length} selected</b><span class="muted">${filter==='all'?'across all comics':'in '+esc(scopeLabel)}</span><span class="muted">·</span><span>${renameable.length} can be renamed</span><span class="muted footnote">Existing files are never overwritten</span>`}</div>
 <div class="footactions"><span class="template"><span class="muted">Format</span> ${esc(S.settings.template)}</span><button class="primary big" data-a="rename" ${dis()} ${!renameable.length?'disabled':''}>Rename Selected (${renameable.length})</button></div></footer>
`;
 const header=$('#selectAll');if(header)header.indeterminate=chosen.length>0&&!all;
 restoreRenderScroll(savedScroll,resetScroll);
 restoreRenderFocus(savedFocus);
 restoreRenderScroll(savedScroll,resetScroll);
 // Conflict details reload asynchronously after changes. Keep the intended
 // position while the temporary loading message makes the list shorter.
 if(!resetScroll&&filter==='conflict'&&rows.length&&conflictGroups===null)pendingRenderScroll=savedScroll;
 else if(resetScroll&&filter==='conflict'&&rows.length&&conflictGroups===null)pendingRenderScroll=null;
}


function showModal(type,title,subtitle,body,foot,wide=false) {
 modal=type;
 $('#modal').className='';
 $('#modal').innerHTML=`<div class="dialog ${wide?'wide':''} ${type==='settings'?'drawer':''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
 <div class="dialoghead"><div><h2>${esc(title)}</h2><p title="${esc(subtitle)}">${esc(subtitle)}</p></div><button class="close" data-a="close" aria-label="Close">×</button></div>
 <div class="dialogbody">${body}</div><div class="dialogfoot"><div id="modalError" class="error"></div>${foot}</div></div>`;
}
function closeModal(){if(busy||(modal==='batch'&&draft&&draft.working))return;modal=null;draft=null;$('#modal').className='hidden';$('#modal').innerHTML='';}
function modalError(e){const el=$('#modalError');if(el)el.textContent=e.message||String(e);else toast(String(e),true);}
function field(id,label,value,placeholder='',extra='') {
 return `<label class="field"><span>${label}</span><input id="${id}" type="text" value="${esc(value)}" placeholder="${esc(placeholder)}" ${extra}></label>`;
}
function publisherChips(){return `<div class="chips publishers">${C.PUBLISHERS.map(p=>`<button type="button" class="chip" data-pub="${esc(p)}">${esc(p)}</button>`).join('')}</div>`;}
function publisherMemoryHTML() {
 const n=S.publisherMemoryCount||0;
 return `<div class="inline between"><p class="hint" style="margin:0">${n?n+' series '+(n===1?'has':'have')+' a saved publisher.':'Publishers you save in Edit or Batch Fix Match are remembered for future scans.'}</p><button data-a="clearPublisherMemory" ${!n||busy?'disabled':''}>Clear saved publisher memory</button></div>`;
}
function gcdStatusHTML() {
 const g=S.gcdStatus||{connected:false,seriesCount:0,issueCount:0};
 const pill=g.connected?'<span class="gcd-pill ok">Connected — '+g.seriesCount.toLocaleString()+' series, '+g.issueCount.toLocaleString()+' issues</span>':'<span class="gcd-pill off">Not configured</span>';
 return `<div class="gcd-status"><b>Local GCD SQLite</b>${pill}</div>
  ${g.connected?`<div class="hint" style="margin:0;word-break:break-all">${esc(g.dbPath)}</div>`:'<div class="hint" style="margin:0">Download the free SQLite dump from comics.org for instant, unlimited offline lookups with zero rate limits.</div>'}
  <div class="inline" style="flex-wrap:wrap">
   <button type="button" data-a="openGcdDownload">Open comics.org/download ↗</button>
   <button type="button" class="primary" data-a="pickGcdFile" ${busy?'disabled':''}>Import .zip or .db</button>
   ${g.connected?`<button type="button" class="warn" data-a="disconnectGcd" ${busy?'disabled':''}>Disconnect</button>`:''}
  </div>`;
}
function openSettings() {
 draft={settings:Object.assign({},S.settings)};
 const s=draft.settings;
 showModal('settings','Settings','Customize filenames, folder organization, and metadata lookup.',`
 <div class="settingsgrid">
 <section>
 <h3>Filename & folder format</h3>
 ${field('sTemplate','Template (use / or \\ to organize into folders)',s.template)}
 <div class="chips">${C.VALID_TOKENS.map(t=>`<button type="button" class="chip token" data-token="${t}">{${t}}</button>`).join('')}<button type="button" class="link" data-a="resetTemplate">Reset</button></div>
 <div class="preset-row"><span class="muted" style="font-size:12px;align-self:center">Presets:</span>${C.FOLDER_PRESETS.map(p=>`<button type="button" class="chip" data-preset="${esc(p.template)}">${esc(p.label)}</button>`).join('')}</div>
 <label class="field"><span>Output base folder (optional — where relative folders are created)</span><div class="inline"><input id="sOutputDir" type="text" value="${esc(s.outputDir||'')}" placeholder="Blank = inside scanned folder"><button type="button" data-a="pickOutputFolder">Choose Folder</button>${s.outputDir?'<button type="button" data-a="clearOutputFolder">Clear</button>':''}</div></label>
 <details class="settings-sub"><summary>Fallback folder names when metadata is missing</summary>
  <div class="fallback-grid">
   ${field('sUnkPub','Unknown Publisher',s.unknownPublisherFolder||'_Unknown Publisher')}
   ${field('sUnkYear','Unknown Year',s.unknownYearFolder||'_Unknown Year')}
   ${field('sUnkDecade','Unknown Decade',s.unknownDecadeFolder||'_Unknown Decade')}
  </div>
 </details>
 <div class="live"><div class="eyebrow">LIVE PREVIEW</div><div id="settingsPreview"></div><div id="settingsPreview2" class="muted"></div></div>
 <div class="grid2">
 <label class="field"><span>Issue number padding</span><select id="sPadding">${[1,2,3,4,5,6].map(n=>`<option value="${n}" ${s.padding===n?'selected':''}>${n} digit${n===1?'':'s'} — ${'1'.padStart(n,'0')}</option>`).join('')}</select></label>
 <label class="field"><span>Publication date format</span><select id="sDate"><option value="YYYY-MM-DD" ${s.dateFormat==='YYYY-MM-DD'?'selected':''}>YYYY-MM-DD — full date</option><option value="YYYY" ${s.dateFormat==='YYYY'?'selected':''}>YYYY — year only</option></select></label>
 </div>
 <h3 class="spaced">Scanning & renaming</h3>
 <label class="settingcheck"><input type="checkbox" id="sRecursive" ${s.recursive?'checked':''}><span><b>Include subfolders</b><small>Scan nested folders on local and network drives.</small></span></label>
 <label class="settingcheck"><input type="checkbox" id="sIncomplete" ${s.allowIncomplete?'checked':''}><span><b>Allow renaming with missing metadata</b><small>Use a clean, shorter filename when the publisher or date is unknown.</small></span></label>
 <label class="settingcheck"><input type="checkbox" id="sRemoveEmpty" ${s.removeEmptyFolders?'checked':''}><span><b>Remove empty source folders after moving</b><small>Clean up emptied subfolders after organizing files (never deletes the scanned root).</small></span></label>
 <label class="settingcheck"><input type="checkbox" id="sWriteComicInfo" ${s.writeComicInfo?'checked':''}><span><b>Write ComicInfo.xml on rename</b><small>Save metadata inside .cbz files when renaming. Other formats are only renamed.</small></span></label>
 </section>
 <section>
 <h3>Local Grand Comics Database (comics.org)</h3>
 <div id="gcdBox" class="gcd-box">${gcdStatusHTML()}</div>
 <h3 class="spaced">Online metadata</h3>
 <label class="settingcheck"><input type="checkbox" id="sOnline" ${s.online?'checked':''}><span><b>Look up metadata when scanning</b><small>Otherwise, use Look Up Online whenever you need it.</small></span></label>
 <label class="field"><span>Comic Vine API key</span><div class="inline"><input id="sKey" type="password" autocomplete="off" value="${esc(s.comicVineKey)}" placeholder="Optional — enter your free API key"><button type="button" data-a="toggleKey">Show</button></div></label>
 <div class="inline between"><button type="button" data-a="testKey">Test API Key</button><button type="button" class="link" data-a="help">Get a free Comic Vine key ↗</button></div>
 <div id="keyResult" class="hint"></div>
 <label class="field"><span>Comic Vine publication date</span><select id="sDateSource"><option value="store_date" ${s.dateSource==='store_date'?'selected':''}>Store release date (fallback: cover date)</option><option value="cover_date" ${s.dateSource==='cover_date'?'selected':''}>Cover date (fallback: store release date)</option></select></label>
 <h3 class="spaced">Lookup cache</h3>
 <label class="settingcheck"><input type="checkbox" id="sSaveLookupCache" ${s.saveLookupCache!==false?'checked':''}><span><b>Save lookup cache to disk</b><small>Reuse online metadata after restarting. Turn off to keep the cache in memory only.</small></span></label>
 <div id="lookupCache" class="inline between cachebar">${cacheHTML()}</div>
 <div class="grid2">
 <label class="field"><span>Metron username (optional)</span><input id="sMetronUser" type="text" autocomplete="off" value="${esc(s.metronUser||'')}"></label>
 <label class="field"><span>Metron password or token</span><input id="sMetronPassword" type="password" placeholder="Token: leave username blank" autocomplete="off" value="${esc(s.metronPassword||'')}"></label>
 </div>
 <h3 class="spaced">Saved publishers</h3>
 <div id="publisherMemory">${publisherMemoryHTML()}</div>
 <h3 class="spaced">Install or run portable</h3>
 <div id="installSettings">${installSettingsHTML()}</div>
 </section>
 </div>`,
 '<button data-a="close">Cancel</button><button class="primary" data-a="saveSettings">Save Settings</button>',true);
 updateSettings();
 const d=draft;
 H.call('cacheInfo').then(c=>{if(modal==='settings'&&draft===d){S.lookupCache=c;const el=$('#lookupCache');if(el)el.innerHTML=cacheHTML();}}).catch(()=>{});
}
function updateSettings() {
 if(modal!=='settings')return;
 const s=draft.settings;
 s.template=$('#sTemplate').value;s.padding=+$('#sPadding').value;s.dateFormat=$('#sDate').value;
 s.outputDir=$('#sOutputDir').value;
 s.unknownPublisherFolder=$('#sUnkPub').value;
 s.unknownYearFolder=$('#sUnkYear').value;
 s.unknownDecadeFolder=$('#sUnkDecade').value;
 s.recursive=$('#sRecursive').checked;s.allowIncomplete=$('#sIncomplete').checked;
 s.removeEmptyFolders=$('#sRemoveEmpty').checked;
 s.online=$('#sOnline').checked;
 s.comicVineKey=$('#sKey').value;s.dateSource=$('#sDateSource').value;
 s.saveLookupCache=$('#sSaveLookupCache').checked;s.writeComicInfo=$('#sWriteComicInfo').checked;
 s.metronUser=$('#sMetronUser').value;s.metronPassword=$('#sMetronPassword').value;
 const p1=C.renderPath({series:'Batman',issue:'1',volume:'3',publisher:'DC Comics',date:'2016-06-15',title:'I Am Gotham'},s,'.cbz');
 const p2=C.renderPath({series:'Watchmen',issue:'',publisher:'',date:''},s,'.cbz');
 const prefix=s.outputDir&&!p1.absolutePrefix?s.outputDir.replace(/[\\/]+$/,'')+'/':'';
 $('#settingsPreview').textContent=prefix+p1.displayPath;
 $('#settingsPreview2').textContent=prefix+p2.displayPath;
}
function openEdit(id) {
 const r=S.rows.find(x=>x.id===Number(id));if(!r)return;
 draft={id:r.id,meta:Object.assign({},r.meta),source:'Manual',results:[],ext:r.name.slice(r.name.lastIndexOf('.'))};
 const m=draft.meta;
 showModal('edit','Fix Match / Edit Metadata',r.name,`
 <div class="searchline"><input id="eQuery" type="text" value="${esc(m.series)}" aria-label="Search series" placeholder="Search for a comic series"><button data-a="searchMatch">Search Online</button></div>
 <div id="matchResults" class="matches"><span class="muted">Search ${S.settings.comicVineKey?'Comic Vine':'Wikipedia and Open Library'}, or edit the metadata below.</span></div>
 <div class="editgrid">
 ${field('e_series','Series',m.series)}
 ${field('e_issue','Issue',m.issue,'1, 1.5, Annual 2, TPB 1')}
 ${field('e_volume','Volume',m.volume,'Optional')}
 </div>
 ${field('e_publisher','Publisher',m.publisher,'Enter or choose a publisher')}
 ${publisherChips()}
 <div class="grid2">
 ${field('e_date','Original publication date',m.date,'YYYY-MM-DD, YYYY-MM or YYYY')}
 ${field('e_title','Story title',m.title,'Optional')}
 </div>
 <div class="live"><div class="eyebrow">FILENAME PREVIEW</div><div id="editPreview"></div></div>
 ${activeSelection().some(x=>x.id!==r.id)?`<div class="applybatch"><b>Also apply to other selected comics</b><div class="inline"><label class="check"><input type="checkbox" id="applySeries"> Series</label><label class="check"><input type="checkbox" id="applyPublisher"> Publisher</label><span class="muted">${activeSelection().length} selected comics</span></div></div>`:''}
 `,
 '<button class="link left" data-a="resetMeta">Reset to File Metadata</button><button data-a="close">Cancel</button><button class="primary" data-a="saveEdit">Save Metadata</button>',true);
 updateEdit();
}
function updateEdit() {
 if(modal!=='edit')return;
 for(const f of C.FIELDS)draft.meta[f]=$('#e_'+f).value;
 $('#editPreview').textContent=C.render(draft.meta,S.settings,draft.ext);
}
async function searchMatch() {
 const d=draft;updateEdit();
 const box=$('#matchResults');box.innerHTML='<span class="muted">Searching online…</span>';
 try {
  const res=await H.call('search',{id:d.id,meta:d.meta,query:$('#eQuery').value.trim()});
  if(draft!==d)return;
  d.results=res.results;
  box.innerHTML=(res.results.length?res.results.map((r,i)=>`<button class="match" data-match="${i}"><span><b>${esc(r.label)}</b><small>${esc([r.meta.publisher,r.meta.date,r.meta.title].filter(Boolean).join(' · '))}</small></span><span class="badge ${slug(r.source)}">${esc(r.source)}</span></button>`).join(''):'<span class="muted">No matches found. You can enter the metadata manually.</span>')+
   (res.errors&&res.errors.length?'<div class="hint">'+esc(res.errors.join(' '))+'</div>':'');
 }catch(e){if(draft===d)box.textContent=e.message;}
}
function openBatch() {
 const rows=activeSelection();if(!rows.length)return;
 const ids=rows.map(r=>r.id);
 const series=[...new Set(rows.map(r=>r.meta.series||''))];
 const common=series.every(x=>x.toLowerCase()===series[0].toLowerCase())?series[0]:'';
 const pubs=[...new Set(rows.map(r=>r.meta.publisher||''))];
 const commonPub=pubs.length===1?pubs[0]:'';
 const groups=new Map();
 for(const r of rows){const k=(r.meta.series||'Unknown series')+' — '+(r.meta.publisher||'Unknown publisher');groups.set(k,(groups.get(k)||0)+1);}
 const summary=[...groups].slice(0,4).map(([k,n])=>`<span class="detected">${esc(k)} <b>×${n}</b></span>`).join('')+(groups.size>4?`<span class="detected">+${groups.size-4} more</span>`:'');
 draft={ids,results:[],chosen:null,source:'Manual',sources:{publisher:'Manual',series:'Manual'},dates:null,datesVolume:null,working:false};
 showModal('batch','Batch Fix Match','Fixing '+ids.length+' selected comic'+(ids.length===1?'':'s')+'. Each comic keeps its own issue number and date unless you choose otherwise.',`
 <div class="searchline"><input id="bQuery" type="text" value="${esc(common)}" aria-label="Search series online" placeholder="Search for the correct comic series"><button class="primary" data-a="batchSearch">Search Online</button></div>
 <div id="batchResults" class="batch-results"><span class="muted">${S.settings.comicVineKey?'Search Comic Vine, with Wikipedia and Open Library as fallback.':'Search Wikipedia and Open Library — no API key needed.'}</span></div>
 <div class="detected-row"><span class="eyebrow">CURRENTLY DETECTED</span>${summary}</div>
 <div class="batch-fix-grid">
  <section>
   <label class="check batch-option"><input type="checkbox" id="bUse_publisher" checked> Apply Publisher</label>
   <input id="b_publisher" type="text" aria-label="Publisher" value="${esc(commonPub)}" placeholder="Choose or enter a publisher">
   <div class="batch-chips">${publisherChips()}</div>
   <label class="check batch-option"><input type="checkbox" id="bUse_series"> Apply Series</label>
   <input id="b_series" type="text" aria-label="Series" value="${esc(common)}" placeholder="Choose or enter a series">
   ${S.settings.comicVineKey?`<label class="check batch-option batch-refetch"><input type="checkbox" id="bRefetch" disabled> Re-fetch original issue dates from Comic Vine</label><div id="bDateInfo" class="hint">Choose a Comic Vine result to enable date lookup.</div>`:''}
   <details class="batch-more"><summary>Other manual changes</summary>
    <div class="batchfield"><label class="check"><input type="checkbox" id="bUse_volume"> Volume</label><input id="b_volume" type="text" placeholder="Volume"></div>
    <div class="batchfield"><label class="check"><input type="checkbox" id="bUse_date"> Publication date</label><input id="b_date" type="text" placeholder="YYYY-MM-DD, YYYY-MM or YYYY"></div>
   </details>
  </section>
  <section class="batch-preview"><div class="eyebrow">LIVE FILENAME PREVIEW</div><div id="batchPreview"></div></section>
 </div>
 <p class="hint">Only checked fields will change. Files are not renamed until you choose Rename Selected.</p>
 `,`<button data-a="close">Cancel</button><button class="primary" data-a="saveBatch">Apply to ${ids.length} Selected</button>`,true);
 $('#modal .dialog').classList.add('batch-dialog');
 updateBatch();
}
function batchContext() {
 const r=draft.chosen;
 if(!r||r.source!=='ComicVine')return {};
 return {series:r.meta.series||'',publisher:r.meta.publisher||'',startYear:r.startYear||0};
}
function batchOptions() {
 const changes={},sources={};
 for(const f of ['series','publisher','volume','date'])if($('#bUse_'+f).checked) {
  changes[f]=$('#b_'+f).value.trim();
  sources[f]=draft.sources[f]||'Manual';
 }
 const refetch=!!($('#bRefetch')&&$('#bRefetch').checked);
 return {ids:draft.ids,changes,sources,refetchDates:refetch,volumeId:draft.chosen&&draft.chosen.source==='ComicVine'?draft.chosen.volumeId:null,context:batchContext()};
}
function updateBatch() {
 if(modal!=='batch'||!draft)return;
 const o=batchOptions();
 const rows=S.rows.filter(r=>draft.ids.includes(r.id));
 const proposed=new Map();
 for(const r of S.rows) {
  let m=r.meta;
  if(draft.ids.includes(r.id)) {
   m=Object.assign({},r.meta,o.changes);
   if(o.refetchDates&&draft.dates&&draft.dates.dates[r.id])m.date=draft.dates.dates[r.id];
  }
  const ext=r.name.slice(r.name.lastIndexOf('.'));
  proposed.set(r.id,{meta:m,name:C.render(m,S.settings,ext)});
 }
 const dir=p=>p.slice(0,Math.max(p.lastIndexOf('/'),p.lastIndexOf('\\'))).toLowerCase();
 const counts=new Map();
 for(const r of S.rows){const k=dir(r.path)+'/'+proposed.get(r.id).name.toLowerCase();counts.set(k,(counts.get(k)||0)+1);}
 let conflicts=0;
 const previews=rows.map(r=>{
  const p=proposed.get(r.id),k=dir(r.path)+'/'+p.name.toLowerCase();
  let conflict=counts.get(k)>1||S.rows.some(x=>x.id!==r.id&&dir(x.path)===dir(r.path)&&x.name.toLowerCase()===p.name.toLowerCase());
  if(!conflict&&r.status==='Conflict'&&p.name.toLowerCase()===r.proposed.toLowerCase()&&r.detail==='A file with this name already exists.')conflict=true;
  if(conflict)conflicts++;
  const status=conflict?'Conflict':p.name===r.name?'Unchanged':!p.meta.publisher&&!p.meta.date?'Missing Publisher & Date':!p.meta.publisher?'Missing Publisher':!p.meta.date?'Missing Date':'Ready';
  return {r,p,status};
 });
 $('#batchPreview').innerHTML=previews.slice(0,5).map(({r,p,status})=>`<div class="batch-preview-item"><div class="muted">${esc(r.name)}</div><div class="proposed">${esc(p.name)}</div><div class="batch-preview-meta"><span>${esc(p.meta.publisher||'Unknown publisher')}</span><span class="status ${statusClass(status)}"><i></i>${esc(status)}</span></div></div>`).join('')+
  `<div class="hint">Showing ${Math.min(5,rows.length)} of ${rows.length} selected comics.${conflicts?' '+conflicts+' potential conflict'+(conflicts===1?'':'s')+'.':''}</div>`;
 document.querySelectorAll('#modal [data-pub]').forEach(b=>b.classList.toggle('active-pub',$('#bUse_publisher').checked&&b.dataset.pub===C.normalizePublisher($('#b_publisher').value)));
}
function setBatchWorking(on) {
 if(modal!=='batch'||!draft)return;
 draft.working=on;
 document.querySelectorAll('#modal button, #modal input').forEach(el=>{
  if(on){el.dataset.wasDisabled=el.disabled?'1':'0';el.disabled=true;}
  else {el.disabled=el.dataset.wasDisabled==='1';delete el.dataset.wasDisabled;}
 });
}
async function searchBatch() {
 if(modal!=='batch'||draft.working)return;
 const d=draft,q=$('#bQuery').value.trim();
 if(!q)return modalError('Enter a series name to search.');
 modalError('');
 $('#batchResults').innerHTML='<span class="muted">Searching online…</span>';
 setBatchWorking(true);
 try {
  const res=await H.call('batchSearch',{ids:d.ids,query:q});
  if(draft!==d)return;
  d.results=res.results;
  $('#batchResults').innerHTML=(res.results.length?res.results.map((r,i)=>`<button class="match ${d.chosen===r?'chosen':''}" data-batch-match="${i}"><span><b>${esc(r.label)}</b><small>${esc(r.meta.publisher||'Unknown publisher')}</small></span><span class="badge ${slug(r.source)}">${esc(r.source)}</span></button>`).join(''):'<span class="muted">No matches found. Try another search or choose a publisher below.</span>')+
   (res.errors&&res.errors.length?'<div class="hint">'+esc(res.errors.join(' '))+'</div>':'');
 }catch(e){if(draft===d)$('#batchResults').textContent=e.message;}
 finally{if(draft===d)setBatchWorking(false);}
}
async function fetchBatchDates() {
 const d=draft;
 if(!d.chosen||d.chosen.source!=='ComicVine')return false;
 if(d.dates&&d.datesVolume===d.chosen.volumeId)return true;
 $('#bDateInfo').textContent='Fetching each issue’s original publication date…';
 setBatchWorking(true);
 try {
  const res=await H.call('batchDates',{ids:d.ids,volumeId:d.chosen.volumeId,context:batchContext()});
  if(draft!==d)return false;
  d.dates=res;d.datesVolume=d.chosen.volumeId;
  $('#bDateInfo').textContent='Found dates for '+Object.keys(res.dates).length+' of '+d.ids.length+' comics.'+(res.missing.length?' Missing dates will keep their current values.':'');
  return true;
 }catch(e){
  if(draft===d){$('#bRefetch').checked=false;$('#bDateInfo').textContent='Could not fetch dates. Current dates are unchanged.';modalError(e);}
  return false;
 }finally{if(draft===d){setBatchWorking(false);updateBatch();}}
}
function chooseBatchMatch(i) {
 const r=draft.results[i];if(!r)return;
 draft.chosen=r;draft.dates=null;draft.datesVolume=null;draft.source=r.source;
 $('#b_publisher').value=r.meta.publisher||'';
 $('#b_series').value=r.meta.series||'';
 $('#bUse_publisher').checked=true;
 $('#bUse_series').checked=true;
 draft.sources={publisher:r.source,series:r.source};
 if($('#bRefetch')) {
  $('#bRefetch').disabled=r.source!=='ComicVine';
  const manualDate=$('#bUse_date')&&$('#bUse_date').checked;
  $('#bRefetch').checked=r.source==='ComicVine'&&!manualDate;
  $('#bDateInfo').textContent=r.source==='ComicVine'?'Each issue will get its own date from the chosen Comic Vine series. Uncheck to keep current dates.':'Choose a Comic Vine result to enable date lookup.';
 }
 document.querySelectorAll('[data-batch-match]').forEach(b=>b.classList.toggle('chosen',+b.dataset.batchMatch===i));
 modalError('');updateBatch();
}
async function saveBatch() {
 if(draft.working)return;
 const d=draft,o=batchOptions();
 if(!Object.keys(o.changes).length&&!o.refetchDates)return modalError('Choose at least one field to apply.');
 if('series'in o.changes&&!o.changes.series)return modalError('Series cannot be empty.');
 if('publisher'in o.changes&&!o.changes.publisher)return modalError('Enter or choose a publisher, or uncheck Apply Publisher.');
 if('date'in o.changes&&!C.validInputDate(o.changes.date))return modalError('Enter a valid publication date.');
 if(o.refetchDates&&'date'in o.changes)return modalError('Choose either a manual publication date or Comic Vine issue dates.');
 modalError('');
 setBatchWorking(true);
 let v;
 try{v=await H.call('batchFix',o);}
 catch(e){if(draft===d){setBatchWorking(false);modalError(e);}return;}
 setBatchWorking(false);accept(v);render();closeModal();
 toast('Updated '+v.updated+' selected comic'+(v.updated===1?'':'s')+'.'+(o.refetchDates?' Re-fetched '+v.datesUpdated+' issue date(s).':'')+(v.datesMissing?' '+v.datesMissing+' kept their existing date.':''));
}

function report(v,verb,count) {
 if(!v)return;
 if(v.metadataWarnings&&v.metadataWarnings.length){toast(count+' '+verb+'. ComicInfo.xml could not be written for '+v.metadataWarnings.length+' file(s): '+v.metadataWarnings.join('; '),true);return;}
 if(v.errors&&v.errors.length)toast(count+' '+verb+'. '+v.errors.length+' skipped: '+v.errors.map(e=>e.name+' — '+e.error).join('; '),true);
 else toast(count+' '+verb+'.');
}
async function saveEdit() {
 updateEdit();const d=draft;
 if(!d.meta.series.trim())return modalError('Series is required.');
 if(!C.validInputDate(d.meta.date.trim()))return modalError('Enter a valid date: YYYY-MM-DD, YYYY-MM, or YYYY.');
 const changes={};
 if($('#applySeries')&&$('#applySeries').checked)changes.series=d.meta.series;
 if($('#applyPublisher')&&$('#applyPublisher').checked)changes.publisher=d.meta.publisher;
 const ids=activeSelection().map(r=>r.id).filter(id=>id!==d.id);
 const v=await act('edit',{id:d.id,meta:d.meta,source:d.source});
 if(!v)return;
 if(ids.length&&Object.keys(changes).length){if(!await act('batch',{ids,changes}))return;}
 closeModal();toast('Metadata saved. Review the updated preview.');
}
async function handle(a,el) {
 if(a==='cancel'){await H.call('cancel');return;}
 if(busy)return;
 if(a==='close')return closeModal();
 if(a==='pick'||a==='scanPath'||a==='rescan'||a==='files') {
  const path=$('#folderPath').value;
  let v;
  if(a==='pick')v=await act('pickFolder',{}, {reset:false});
  if(a==='scanPath')v=await act('scan',{root:path});
  if(a==='rescan')v=await act('scan',{});
  if(a==='files')v=await act('pickFiles');
  if(v&&a!=='files')$('#folderPath').value=v.root||'';
  return;
 }
 if(a==='removeRenamed'){
  const v=await act('removeRenamed');
  if(v){if(!visible().length&&S.rows.length&&filter!=='all'){filter='all';render();}toast('Removed '+v.removed+' comic'+(v.removed===1?'':'s')+' from this list. Files stay on disk.');}
  return;
 }
 if(a==='clear'){await act('clear',{}, {reset:true});$('#folderPath').value='';return;}
 if(a==='selectScope'||a==='deselectScope'){C.setSelection(S.rows,selected,filter,query,a==='selectScope');render();return;}
 if(a==='clearPublisherMemory'){
  const v=await act('clearPublisherMemory');
  if(v){const box=$('#publisherMemory');if(box)box.innerHTML=publisherMemoryHTML();toast('Saved publisher memory cleared.');}
  return;
 }
 if(a==='clearLookupCache'){
  const v=await act('clearLookupCache');
  if(v){const el=$('#lookupCache');if(el)el.innerHTML=cacheHTML();toast('Lookup cache cleared.');}
  return;
 }
 if(a==='settings')return openSettings();
 if(a==='edit')return openEdit(el.dataset.id);
 if(a==='batch')return openBatch();
 if(a==='lookup') {
  const ids=activeSelection().map(r=>r.id);if(!ids.length)return;
  const v=await act('lookup',{ids});
  if(v)toast('Matched '+v.matched+' comic(s).'+(v.lookupErrors.length?' '+v.lookupErrors.join(' '):''),!!v.lookupErrors.length&&!v.matched);
  return;
 }
 if(a==='rename') {
  const rows=activeSelection().filter(r=>r.canRename);
  if(!rows.length)return;
  draft={ids:rows.map(r=>r.id),expected:Object.fromEntries(rows.map(r=>[r.id,r.proposed]))};
  showModal('rename','Rename '+rows.length+' comic'+(rows.length===1?'':'s')+'?',S.settings.writeComicInfo?'Review the changes below. ComicInfo.xml will be written to CBZ files. Undo restores the original filenames.':'Review the changes below. You can undo this batch afterward.',
   '<div class="confirmlist">'+rows.map(r=>`<div><span>${esc(r.name)}</span><b>→ ${esc(r.proposed)}</b></div>`).join('')+'</div>',
   '<button data-a="close">Cancel</button><button class="primary" data-a="confirmRename">Rename Selected</button>');
  return;
 }
 if(a==='confirmRename'){const d=draft;closeModal();const v=await act('rename',d);if(v){if(v.renamed>0&&filter!=='all'&&visible().length===0&&S.rows.length>0){filter='all';render();}report(v,'renamed',v.renamed);}return;}
 if(a==='undo'){const v=await act('undo');if(v)report(v,'restored',v.restored);return;}
 if(a==='resetTemplate'){$('#sTemplate').value=C.DEFAULTS.template;updateSettings();return;}
 if(a==='toggleKey'){const k=$('#sKey');k.type=k.type==='password'?'text':'password';el.textContent=k.type==='password'?'Show':'Hide';return;}
 if(a==='help'){await H.call('openHelp');return;}
 if(a==='openGcdDownload'){await H.call('openGcdDownload');return;}
 if(a==='pickOutputFolder'){
  const r=await H.call('pickOutputFolder');
  if(r&&r.path&&modal==='settings'){$('#sOutputDir').value=r.path;updateSettings();}
  return;
 }
 if(a==='clearOutputFolder'){if(modal==='settings'){$('#sOutputDir').value='';updateSettings();}return;}
 if(a==='pickGcdFile'){
  const v=await act('pickGcdFile');
  if(v&&v.imported){const box=$('#gcdBox');if(box)box.innerHTML=gcdStatusHTML();toast('Local GCD database connected ('+v.gcdInfo.seriesCount.toLocaleString()+' series).');}
  return;
 }
 if(a==='disconnectGcd'){
  const v=await act('disconnectGcd');
  if(v){const box=$('#gcdBox');if(box)box.innerHTML=gcdStatusHTML();toast('Local GCD database disconnected.');}
  return;
 }
 if(a==='trashConflict'){
  const id=+el.dataset.id;
  const v=await act('trashConflict',{id});
  if(v){
   clearResolvedSelection(v);
   const where=v.method==='backup-folder'?'_Deleted_Duplicates ('+v.folder+')':'Recycle Bin';
   toast('Moved '+v.trashed+' to '+where+'.');
  }
  return;
 }
 if(a==='trashConflicts'){
  const ids=activeSelection().filter(r=>r.status==='Conflict').map(r=>r.id);
  if(!ids.length)return;
  const v=await act('trashConflicts',{ids});
  if(v){
   clearResolvedSelection(v);
   const parts=[];
   if(v.recycleBinCount)parts.push('Moved '+v.recycleBinCount+' comic'+(v.recycleBinCount===1?'':'s')+' to Recycle Bin.');
   if(v.backupFolderCount)parts.push('Moved '+v.backupFolderCount+' comic'+(v.backupFolderCount===1?'':'s')+' to _Deleted_Duplicates'+(v.backupFolders.length===1?' ('+v.backupFolders[0]+')':' folders beside the original files')+'.');
   if(v.protectedCopies.length)parts.push('One copy per group was kept safe ('+v.protectedCopies.length+' protected).');
   if(v.errors.length)parts.push(v.errors.length+' could not be deleted: '+v.errors[0].error);
   toast(parts.join(' ')||'No comics were deleted.',!!v.errors.length);
  }
  return;
 }
 if(a==='keepBothConflict'){
  const ck=el.dataset.conflictKey;
  const keepId=el.dataset.keepId?+el.dataset.keepId:undefined;
  const v=await act('keepBothConflict',{conflictKey:ck,keepId});
  if(v){clearResolvedSelection(v);toast('Added distinguishing suffix to '+v.updated+' file(s).');}
  return;
 }
 if(a==='keepBothConflicts'){
  const ids=activeSelection().filter(r=>r.status==='Conflict').map(r=>r.id);
  if(!ids.length)return;
  const v=await act('keepBothConflicts',{ids});
  if(v){
   clearResolvedSelection(v);
   let msg=v.resolvedGroups?'Kept all copies in '+v.resolvedGroups+' conflict group'+(v.resolvedGroups===1?'':'s')+' and added distinguishing suffixes to '+v.updated+' file(s).':'No conflict groups were resolved.';
   if(v.skippedGroups)msg+=' Skipped '+v.skippedGroups+' group(s) with only one scanned copy; edit that comic to resolve its destination conflict.';
   toast(msg,!v.resolvedGroups);
  }
  return;
 }
 if(a==='testKey'){
  $('#keyResult').textContent='Testing…';
  try{await H.call('testKey',{key:$('#sKey').value});if(modal==='settings')$('#keyResult').textContent='Comic Vine API key works.';}
  catch(e){if(modal==='settings')$('#keyResult').textContent=e.message;}return;
 }
 if(a==='saveSettings'){
  updateSettings();const old=S.settings.recursive,s=draft.settings;
  const v=await act('saveSettings',s);if(!v)return;
  closeModal();
  if(old!==v.settings.recursive&&S.rows.length)await act('scan',{});
  toast('Settings saved.');return;
 }
 if(a==='searchMatch')return searchMatch();
 if(a==='saveEdit')return saveEdit();
 if(a==='resetMeta'){const id=draft.id;const v=await act('reset',{id});if(v)closeModal();return;}
 if(a==='saveBatch')return saveBatch();
 if(a==='batchSearch')return searchBatch();
}
document.addEventListener('click',async e=>{
 const el=e.target.closest('button');if(!el||el.disabled)return;
 if(el.dataset.filter){filter=el.dataset.filter;if(filter==='conflict'&&S.rows.some(r=>r.status==='Conflict'))loadConflictDetails();render();return;}
 if(el.dataset.preset){$('#sTemplate').value=el.dataset.preset;updateSettings();return;}
 if(el.dataset.token){const t=$('#sTemplate'),start=t.selectionStart,end=t.selectionEnd;t.setRangeText('{'+el.dataset.token+'}',start,end,'end');t.focus();updateSettings();return;}
 if(el.dataset.pub){
  if(modal==='edit'){$('#e_publisher').value=el.dataset.pub;draft.source='Manual';updateEdit();}
  if(modal==='batch'){$('#b_publisher').value=el.dataset.pub;$('#bUse_publisher').checked=true;draft.sources.publisher='Manual';updateBatch();}
  return;
 }
 if(el.dataset.batchMatch!==undefined){chooseBatchMatch(+el.dataset.batchMatch);return;}
 if(el.dataset.match!==undefined){
  const r=draft.results[+el.dataset.match];
  draft.meta=Object.assign({},draft.meta,r.meta);draft.source=r.source;
  for(const f of C.FIELDS)$('#e_'+f).value=draft.meta[f]||'';
  document.querySelectorAll('.match').forEach(x=>x.classList.toggle('chosen',x===el));
  updateEdit();return;
 }
 if(el.dataset.a)try{await handle(el.dataset.a,el);}catch(err){modalError(err);}
});
document.addEventListener('click',e=>{
 if(busy||modal||e.defaultPrevented)return;
 const target=e.target instanceof Element?e.target:null;
 if(!target)return;
 const card=target.closest('.conflict-card[data-conflict-card]');
 if(!card)return;
 if(target.closest('button,input,select,textarea,a,label,[role="button"],[role="link"],[data-a],[contenteditable="true"]'))return;
 const id=Number(card.dataset.conflictCard);
 C.setSelection(S.rows,selected,filter,query,!selected.has(id),id);
 render();
});
document.addEventListener('input',e=>{
 if(e.target.id==='search'){query=e.target.value;render();return;}
 if(modal==='settings'&&e.target.closest('#modal'))updateSettings();
 if(modal==='edit'&&e.target.id.startsWith('e_')){draft.source='Manual';updateEdit();}
 if(modal==='batch'&&e.target.id.startsWith('b_')){const f=e.target.id.slice(2);$('#bUse_'+f).checked=true;draft.sources[f]='Manual';updateBatch();}
});
document.addEventListener('change',async e=>{
 const t=e.target;
 if(modal==='batch'&&t.closest('#modal')) {
   if(t.id==='bRefetch'&&t.checked){await fetchBatchDates();}
   updateBatch();return;
 }
 if(t.dataset.select){C.setSelection(S.rows,selected,filter,query,t.checked,+t.dataset.select);render();}
 else if(t.id==='selectAll'){C.setSelection(S.rows,selected,filter,query,t.checked);render();}
 else if(t.id==='recursive'){
  const v=await act('saveSettings',{recursive:t.checked});
  if(v&&(S.rows.length||S.root))await act('scan',{});
 }
});
document.addEventListener('keydown',e=>{
 if(e.key==='Escape'&&modal){closeModal();return;}
 if(e.key==='Enter'&&e.target.id==='folderPath'){e.preventDefault();handle('scanPath');}
 if(e.key==='Enter'&&e.target.id==='bQuery'){e.preventDefault();searchBatch();}
 if(e.key==='Enter'&&e.target.id==='eQuery'){e.preventDefault();searchMatch();}
 if(e.key==='F5'){e.preventDefault();if(!busy&&!modal&&(S.rows.length||S.root))act('scan',{});}
});
let dragDepth=0;
window.addEventListener('dragenter',e=>{e.preventDefault();dragDepth++;if(!busy&&!modal)$('#drop').classList.remove('hidden');});
window.addEventListener('dragover',e=>{e.preventDefault();e.dataTransfer.dropEffect='copy';});
window.addEventListener('dragleave',e=>{e.preventDefault();if(--dragDepth<=0){dragDepth=0;$('#drop').classList.add('hidden');}});
window.addEventListener('drop',async e=>{
 e.preventDefault();dragDepth=0;$('#drop').classList.add('hidden');
 if(busy||modal)return;
 const paths=[...e.dataTransfer.files].map(f=>H.pathForFile(f)).filter(Boolean);
 if(paths.length)await act('scan',{paths,append:S.rows.length>0});
});
H.onProgress(p=>{progress=p;const el=$('#progressText');if(el)el.textContent=progressText();
 const banner=$('#lookupProgress');
 if(banner) {
  banner.classList.toggle('hidden',p.type!=='lookup'&&p.type!=='rename'&&p.type!=='gcd');
  $('#lookupProgressText').textContent=progressText();
  $('#lookupProgressNotice').textContent=p.notice||'';
  const bar=$('#lookupProgressBar');bar.max=p.total||1;bar.value=p.current||0;
 }
 const bd=$('#bDateInfo');if(modal==='batch'&&draft&&draft.working&&bd&&p.notice)bd.textContent=p.notice;
 const info=$('.footinfo');if(info&&!info.querySelector('[data-a=cancel]')){const b=document.createElement('button');b.className='link';b.dataset.a='cancel';b.textContent='Cancel';info.appendChild(b);}
});
(async()=>{await act('state');})();

function installSettingsHTML() {
 if(!installInfo||!installInfo.supported)return '<p class="hint">Install to Windows is available in the packaged Windows app.</p>';
 if(installInfo.runningInstalled)return `<p class="hint">Comic Renamer is installed in ${esc(installInfo.target)}.</p><button class="warn" data-a="uninstallApp">Uninstall from Windows</button>`;
 return `<p class="hint">You are running Comic Renamer portable. Install it to ${esc(installInfo.target)} to add Start Menu and Desktop shortcuts and an uninstaller.</p><div class="inline"><button data-a="runPortable">Run Portable</button><button class="primary" data-a="installApp">${installInfo.installed?'Update Installed Copy':'Install to Windows'}</button>${installInfo.installed?'<button data-a="launchInstalled">Launch Installed Copy</button>':''}</div>`;
}
function refreshInstallUI() {
 render();
 const el=$('#installSettings');if(el)el.innerHTML=installSettingsHTML();
}
async function installAction(a) {
 if(installWorking||busy)return;
 installWorking=true;
 try {
  if(a==='runPortable') {
   installInfo=await H.call('runPortable');refreshInstallUI();
   toast('Running portable. No installation changes were made.');
  }else if(a==='installApp') {
   toast('Installing Comic Renamer to Windows…');
   installInfo=await H.call('installApp');refreshInstallUI();
   if(modal)closeModal();
   showModal('installed','Comic Renamer is installed',installInfo.target,
    '<p>Start Menu and Desktop shortcuts have been added. You can uninstall Comic Renamer from Settings or Windows Installed apps.</p>',
    '<button data-a="close">Continue Portable</button><button class="primary" data-a="launchInstalled">Launch Installed Copy</button>');
  }else if(a==='launchInstalled')await H.call('launchInstalled');
  else if(a==='uninstallApp')await H.call('uninstallApp');
 }catch(e){toast(e.message,true);}
 finally{installWorking=false;}
}
document.addEventListener('click',async e=>{
 const el=e.target.closest('button');if(!el||el.disabled)return;
 const a=el.dataset.a;
 if(['runPortable','installApp','launchInstalled','uninstallApp'].includes(a)){await installAction(a);return;}
 if(a==='reveal'){try{await H.call('reveal',{id:+el.dataset.id});}catch(err){toast(err.message,true);}}
});
H.call('installStatus').then(v=>{installInfo=v;refreshInstallUI();}).catch(()=>{});


function clearResolvedSelection(v) {
 for(const id of v.resolvedIds||[]) {
   const r=S.rows.find(x=>x.id===id);
   if(r&&r.status!=='Conflict')selected.delete(id);
 }
 render();
}
async function loadConflictDetails() {
 if(conflictsLoading)return;
 conflictsLoading=true;
 let generation=conflictGeneration;
 try {
  for(let attempt=0;attempt<20;attempt++) {
   generation=conflictGeneration;
   try {
    const res=await H.call('conflictDetails');
    if(generation!==conflictGeneration)continue;
    conflictGroups=res&&res.groups?res.groups:[];
    break;
   }catch(e) {
    if(generation!==conflictGeneration||(e&&/Another operation is in progress/.test(e.message||''))) {
     await new Promise(resolve=>setTimeout(resolve,100));
     continue;
    }
    conflictGroups=[];break;
   }
  }
 }finally{conflictsLoading=false;if(filter==='conflict')render();}
}
function renderConflictsHTML(visibleConflictRows) {
 const allChecked=visibleConflictRows.length>0&&visibleConflictRows.every(r=>selected.has(r.id));
 const count=visibleConflictRows.filter(r=>selected.has(r.id)).length;
 const countLabel=count?' ('+count+')':'';
 const disabled=busy||!count?'disabled':'';
 const headerBar=`<div class="conflicts-toolbar"><label class="check"><input type="checkbox" id="selectAll" aria-label="Select all visible conflicts" ${allChecked?'checked':''} ${dis()}> Select all conflicts (${visibleConflictRows.length})</label><span class="muted">Click a card to select it. At least one copy is always kept.</span><div class="conflicts-batch-actions"><button type="button" class="warn" data-a="trashConflicts" ${disabled}>Delete Selected${countLabel}</button><button type="button" class="primary" data-a="keepBothConflicts" ${disabled}>Keep Both (Selected)${countLabel}</button></div></div>`;
 if(conflictGroups===null) {
  if(!conflictsLoading)loadConflictDetails();
  return '<div class="conflicts-view">'+headerBar+'<div class="noresults">Loading conflict thumbnails, file sizes, and page counts…</div></div>';
 }
 const visibleIds=new Set(visibleConflictRows.map(r=>r.id));
 const groups=conflictGroups.filter(g=>g.items.some(i=>visibleIds.has(i.id)));
 if(!groups.length)return '<div class="conflicts-view">'+headerBar+'<div class="noresults">No conflicts match this filter.</div></div>';
 return '<div class="conflicts-view">'+headerBar+groups.map(g=>{
  const canDelete=g.items.length>1;
  return `<div class="conflict-group">
   <div class="conflict-group-head">
    <div class="conflict-group-title">
     <b title="${esc(g.target||g.proposed)}">${esc(g.proposed)}</b>
     <span>${g.items.length} conflicting file${g.items.length===1?'':'s'} — ${esc(g.detail||'')}</span>${g.target&&g.target!==g.proposed?`<span class="conflict-target" title="${esc(g.target)}">Destination: ${esc(g.target)}</span>`:''}
    </div>
    <div class="conflict-group-actions">
     <span class="conflict-badge ${esc(g.classification)}">${esc(g.classificationLabel)}</span>
     ${g.items.length>=2?`<button type="button" class="primary" data-a="keepBothConflict" data-conflict-key="${esc(g.conflictKey)}" data-keep-id="${g.suggestedKeepId||''}" ${dis()}>Keep Both (Add Suffix)</button>`:''}
    </div>
   </div>
   <div class="conflict-cards">${g.items.map(item=>{
    const isSuggested=item.id===g.suggestedKeepId&&g.items.length>=2;
    return `<div class="conflict-card ${isSuggested?'suggested':''} ${selected.has(item.id)?'selected':''}" data-conflict-card="${item.id}">
     <div class="conflict-thumb">${item.dataUrl?`<img src="${item.dataUrl}" alt="Cover of ${esc(item.name)}">`:'No preview'}</div>
     <div class="conflict-card-body">
      <div class="conflict-card-top">
       <label class="check" style="align-items:flex-start;white-space:normal"><input type="checkbox" data-select="${item.id}" aria-label="Select ${esc(item.name)}" ${selected.has(item.id)?'checked':''} ${dis()}><span class="conflict-card-name" title="${esc(item.path)}">${esc(item.name)}</span></label>
       ${isSuggested?'<span class="keep-pill">Suggested Keep</span>':''}
      </div>
      <div class="conflict-metrics">
       <span>${esc(formatBytes(item.size))}</span>
       <span>${item.pageCount?item.pageCount+' pages':'Pages unknown'}</span>
       <span>${esc((item.format||'').toUpperCase().replace(/^\./,''))}</span>
      </div>
      ${item.tags&&item.tags.length?`<div class="conflict-tags">${item.tags.map(t=>`<span class="conflict-tag">${esc(t)}</span>`).join('')}</div>`:''}
      <div class="conflict-card-actions">
       <button type="button" data-a="edit" data-id="${item.id}" ${dis()}>Edit</button>
       <button type="button" data-a="reveal" data-id="${item.id}" ${dis()}>Reveal</button>
       <button type="button" class="warn" data-a="trashConflict" data-id="${item.id}" ${(!canDelete||busy)?'disabled':''} title="${canDelete?'Move this duplicate to the Windows Recycle Bin, or to _Deleted_Duplicates if the Recycle Bin is unavailable':'At least one copy must be kept'}">Delete to Recycle Bin</button>
      </div>
     </div>
    </div>`;
   }).join('')}${g.diskFile?`<div class="conflict-card"><div class="conflict-thumb">On Disk</div><div class="conflict-card-body"><div class="conflict-card-name">${esc(g.diskFile.name)}</div><div class="conflict-metrics"><span>${esc(formatBytes(g.diskFile.size))}</span><span>Existing file</span></div><div class="hint" style="margin:0">Already exists at destination path.</div></div></div>`:''}</div>
  </div>`;
 }).join('')+'</div>';
}

function hideCoverPopover() {
 clearTimeout(hoverTimer);hoverTimer=null;hoverRowId=null;
 const pop=$('#coverPopover');
 if(pop){pop.classList.add('hidden');pop.innerHTML='';}
}
function positionPopover(pop,rect) {
 const pw=230,ph=pop.offsetHeight||360,pad=12;
 let left=rect.right+12;
 if(left+pw+pad>window.innerWidth)left=Math.max(pad,rect.left-pw-12);
 let top=rect.top-20;
 if(top+ph+pad>window.innerHeight)top=Math.max(pad,window.innerHeight-ph-pad);
 if(top<pad)top=pad;
 pop.style.left=Math.round(left)+'px';
 pop.style.top=Math.round(top)+'px';
}
async function showCoverForElement(el) {
 const id=Number(el.dataset.coverId);
 const row=S.rows.find(r=>r.id===id);
 if(!row)return;
 hoverRowId=id;
 const cacheKey=id+'|'+row.path;
 const pop=$('#coverPopover');
 if(!pop)return;
 const rect=el.getBoundingClientRect();
 const renderPop=info=>{
  if(hoverRowId!==id)return;
  pop.innerHTML=(info.dataUrl?`<img src="${info.dataUrl}" alt="Page 1 cover">`:'<div class="cover-empty">No cover image found</div>')+
   `<div class="cover-meta"><div class="cover-title">${esc(info.name||row.name)}</div><div class="cover-stats"><span>${esc(formatBytes(info.size))}</span><span>${info.pageCount?info.pageCount+' pages':'Pages unknown'}</span></div></div>`;
  pop.classList.remove('hidden');
  positionPopover(pop,rect);
 };
 if(coverClientCache.has(cacheKey)){renderPop(coverClientCache.get(cacheKey));return;}
 try {
  const info=await H.call('cover',{id});
  if(coverClientCache.size>=200)coverClientCache.delete(coverClientCache.keys().next().value);
  coverClientCache.set(cacheKey,info);
  renderPop(info);
 }catch{}
}
document.addEventListener('mouseover',e=>{
 const el=e.target.closest&&e.target.closest('.original[data-cover-id]');
 if(!el)return;
 const id=Number(el.dataset.coverId);
 if(hoverRowId===id)return;
 clearTimeout(hoverTimer);
 hoverTimer=setTimeout(()=>showCoverForElement(el),180);
});
document.addEventListener('mouseout',e=>{
 const el=e.target.closest&&e.target.closest('.original[data-cover-id]');
 if(!el)return;
 if(e.relatedTarget&&el.contains(e.relatedTarget))return;
 hideCoverPopover();
});
document.addEventListener('scroll',()=>hideCoverPopover(),true);
