'use strict';
const C=require('./renderer/core');
const norm=s=>String(s||'').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]/gu,'');
const issueKey=s=>{
 const m=String(s||'').match(/^(?:annual\s*)?#?\s*(-?\d+)(?:\.(\d+))?([a-z]*)$/i);
 return m?String(Number(m[1]))+(m[2]!==undefined?'.'+m[2]:'')+(m[3]||'').toLowerCase():String(s||'').toLowerCase();
};
function createLookup(fetchImpl=globalThis.fetch) {
 const cache=new Map();
 async function get(base,params) {
  const u=new URL(base);
  for(const [k,v] of Object.entries(params||{}))if(v!==undefined&&v!==null&&v!=='')u.searchParams.set(k,String(v));
  const key=u.toString();
  if(cache.has(key))return cache.get(key);
  const promise=(async()=>{
   let r;
   try {r=await fetchImpl(key,{headers:{'User-Agent':'ComicRenamer/1.0 (Windows desktop comic metadata organizer)',Accept:'application/json'},signal:AbortSignal.timeout(9000)});}
   catch(e){throw new Error('Could not reach '+u.hostname+'.');}
   if(!r.ok)throw new Error(u.hostname+' returned HTTP '+r.status+'.');
   try{return await r.json();}catch{throw new Error('Invalid response from '+u.hostname+'.');}
  })();
  cache.set(key,promise);
  try{return await promise;}catch(e){cache.delete(key);throw e;}
 }
 async function cv(endpoint,params,key) {
  const b=await get('https://comicvine.gamespot.com/api/'+endpoint+'/',Object.assign({api_key:key,format:'json'},params));
  if(b.status_code!==1)throw new Error('Comic Vine: '+(b.error||'request failed'));
  return b.results||[];
 }
 function searchSeries(meta) {
  if(/^annual(?:\s|$)/i.test(meta.issue||'')&&!/annual$/i.test(meta.series||''))return meta.series+' Annual';
  return meta.series||'';
 }
 function numericIssue(meta) {
  const s=String(meta.issue||'').trim();
  const m=s.match(/^(?:annual\s*)?#?\s*(-?\d+(?:\.\d+)?[a-z]*)$/i);
  return m?m[1]:'';
 }
 function scoreVolume(v,meta,query) {
  const name=norm(v.name),q=norm(query);
  let score=name===q?100:name.includes(q)||q.includes(name)?35:0;
  if(v.aliases&&String(v.aliases).split('\n').some(a=>norm(a)===q))score=Math.max(score,90);
  const pub=v.publisher&&v.publisher.name;
  if(meta.publisher&&pub)score+=norm(C.normalizePublisher(pub))===norm(C.normalizePublisher(meta.publisher))?25:-40;
  const y=+String(meta.date||'').slice(0,4),start=+v.start_year||0;
  if(y&&start) {
   if(y===start)score+=issueKey(numericIssue(meta))==='1'?40:15;
   else if(y<start-1)score-=100;
   else score+=Math.max(0,15-(y-start));
  }
  return score;
 }
 async function comicVine(meta,settings,queryOverride) {
  const query=queryOverride||searchSeries(meta);
  if(!query)return [];
  const key=settings.comicVineKey;
  let volumes=await cv('search',{query,resources:'volume',limit:15,field_list:'id,name,aliases,start_year,publisher,count_of_issues'},key);
  if(!volumes.length)volumes=await cv('volumes',{filter:'name:'+query,limit:15,field_list:'id,name,aliases,start_year,publisher,count_of_issues'},key);
  volumes=volumes.slice().sort((a,b)=>scoreVolume(b,meta,query)-scoreVolume(a,meta,query));
  const chosen=volumes.slice(0,5),num=numericIssue(meta);
  if(!chosen.length)return [];
  let issues=[];
  if(num) {
   issues=await cv('issues',{filter:'volume:'+chosen.map(v=>v.id).join('|')+',issue_number:'+issueKey(num),limit:100,
    field_list:'id,name,issue_number,cover_date,store_date,volume'},key);
  }
  const out=[];
  for(const v of chosen) {
   const matches=issues.filter(i=>i.volume&&String(i.volume.id)===String(v.id)&&issueKey(i.issue_number)===issueKey(num));
   for(const i of matches) {
    const cover=C.normalizeDate(i.cover_date),store=C.normalizeDate(i.store_date);
    const date=settings.dateSource==='cover_date'?(cover||store):(store||cover);
    const annual=/^annual(?:\s|$)/i.test(meta.issue||'')&&/ annual$/i.test(v.name);
    const y=+String(meta.date||'').slice(0,4);
    let score=scoreVolume(v,meta,query);
    if(y&&date&&Math.abs(+date.slice(0,4)-y)>1)score-=100;
    out.push({source:'ComicVine',id:i.id,score,label:v.name+' #'+i.issue_number+(v.start_year?' ('+v.start_year+')':''),
      coverDate:cover,storeDate:store,
      meta:{series:annual?v.name.replace(/ annual$/i,''):v.name,issue:annual?'Annual '+i.issue_number:String(i.issue_number),
       volume:meta.volume||'',publisher:C.normalizePublisher(v.publisher&&v.publisher.name),date,title:i.name||''}});
   }
  }
  // Collected editions and one-shots may not correspond to a numbered issue.
  if(!num)for(const v of chosen) {
   out.push({source:'ComicVine',id:v.id,score:scoreVolume(v,meta,query),seriesOnly:true,
    label:v.name+(v.start_year?' ('+v.start_year+')':''),
    meta:{series:v.name,issue:meta.issue||'',volume:meta.volume||'',publisher:C.normalizePublisher(v.publisher&&v.publisher.name),date:meta.date||'',title:meta.title||''}});
  }
  return out.sort((a,b)=>b.score-a.score);
 }
 function wikiClean(s) {
  return C.decode(String(s||'').replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi,'').replace(/<ref[^>]*\/>/gi,'')
   .replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g,'$1').replace(/<br\s*\/?>/gi,'\n')
   .replace(/\{\{(?:plainlist|ubl|unbulleted list|flatlist)\|([\s\S]*?)\}\}/gi,(_,v)=>v.split('|')[0])
   .replace(/\{\{[^{}]*\}\}/g,'').replace(/<[^>]+>/g,'').replace(/''/g,'').replace(/^\s*\*\s*/gm,'')).trim();
 }
 async function wikipedia(meta,queryOverride) {
  const query=queryOverride||meta.series;
  const b=await get('https://en.wikipedia.org/w/api.php',{action:'query',generator:'search',gsrsearch:query+' comics',gsrlimit:5,
   prop:'revisions',rvprop:'content',rvslots:'main',rvsection:0,format:'json',redirects:1});
  const pages=Object.values((b.query&&b.query.pages)||{}).sort((a,b)=>(a.index||0)-(b.index||0));
  const out=[];
  for(const p of pages) {
   const text=p.revisions&&p.revisions[0]&&p.revisions[0].slots&&p.revisions[0].slots.main&&p.revisions[0].slots.main['*']||'';
   if(!/\{\{\s*infobox[^\n]*(comic|graphic novel|superhero|superhero team)/i.test(text)&&!/comic/i.test(text.slice(0,1500)))continue;
   const field=k=>{const m=text.match(new RegExp('^\\s*\\|\\s*'+k+'\\s*=([^\\n]*)','im'));return m?wikiClean(m[1]):'';};
   let pub=field('publisher')||field('publishers');
   pub=pub.split(/\n|,\s*(?=[A-Z])/)[0].trim();
   if(!pub)continue;
   const title=(field('title')||p.title.replace(/\s*\((?:comics?|comic book|comic strip|graphic novel|manga)\)\s*$/i,'')).trim();
   const start=field('date')||field('publish_date')||field('published')||field('debut');
   const ym=start.match(/\b(18|19|20|21)\d{2}\b/);
   const exact=norm(title)===norm(query)||norm(p.title.replace(/\s*\([^)]*\)\s*$/,''))===norm(query);
   let date=meta.date||'';
   // Series start dates describe the series, not every individual issue.
   if(!date&&(!meta.issue||issueKey(meta.issue)==='1')&&ym) {
    date=ym[0];
    const months=['january','february','march','april','may','june','july','august','september','october','november','december'];
    const mm=start.match(new RegExp('\\b('+months.join('|')+')\\s+(?:(\\d{1,2}),?\\s+)?(\\d{4})','i'));
    if(mm)date=C.date(mm[3],months.indexOf(mm[1].toLowerCase())+1,mm[2]);
   }
   out.push({source:'Wikipedia',seriesOnly:true,score:exact?100:40,label:p.title,
    meta:{series:queryOverride||meta.series||title,issue:meta.issue||'',volume:meta.volume||'',publisher:C.normalizePublisher(pub),date,title:meta.title||''}});
  }
  return out;
 }
 async function openLibrary(meta,queryOverride) {
  const query=queryOverride||meta.series;
  const b=await get('https://openlibrary.org/search.json',{title:query,limit:10,fields:'key,title,publisher,first_publish_year,subject'});
  const out=[];
  for(const d of b.docs||[]) {
   const subjects=(d.subject||[]).join(' ');
   const pubs=d.publisher||[];
   const known=pubs.map(p=>C.publisher(p)).find(Boolean);
   if(!known&&!/comic|graphic novel|manga|superhero/i.test(subjects))continue;
   const pub=known||pubs[0]||'';
   if(!pub)continue;
   const exact=norm(d.title)===norm(query);
   out.push({source:'OpenLibrary',seriesOnly:true,score:exact?90:35,label:d.title+(d.first_publish_year?' ('+d.first_publish_year+')':''),
    meta:{series:queryOverride||meta.series||d.title,issue:meta.issue||'',volume:meta.volume||'',publisher:C.normalizePublisher(pub),
     date:meta.date||((!meta.issue||issueKey(meta.issue)==='1')&&d.first_publish_year?String(d.first_publish_year):''),title:meta.title||''}});
  }
  return out.sort((a,b)=>b.score-a.score);
 }
 async function metron(meta,queryOverride) {
  const query=queryOverride||searchSeries(meta);
  const b=await get('https://metron.cloud/api/series/',{name:query});
  const rows=Array.isArray(b)?b:(b.results||[]);
  return rows.slice(0,5).map(v=>({source:'Metron',seriesOnly:true,score:norm(v.name)===norm(query)?100:40,label:v.name,
   meta:{series:meta.series,issue:meta.issue||'',volume:meta.volume||'',publisher:C.normalizePublisher(typeof v.publisher==='string'?v.publisher:v.publisher&&v.publisher.name),
    date:meta.date||'',title:meta.title||''}}));
 }
 let metronUnavailableUntil=0;
 async function fallback(meta,queryOverride) {
  const errors=[];
  const settled=await Promise.allSettled([wikipedia(meta,queryOverride),openLibrary(meta,queryOverride)]);
  let results=[];
  for(const r of settled){if(r.status==='fulfilled')results.push(...r.value);else errors.push(r.reason.message);}
  results.sort((a,b)=>b.score-a.score);
  if(!results.length&&Date.now()>metronUnavailableUntil) {
   try{results=await metron(meta,queryOverride);}catch(e){metronUnavailableUntil=Date.now()+30*60*1000;errors.push('Metron requires authentication or is unavailable.');}
  }
  return {results,errors};
 }
 async function search(meta,settings,queryOverride) {
  if(!meta.series&&!queryOverride)return {results:[],errors:['Enter a series name to search.']};
  let errors=[];
  if(settings.comicVineKey) {
   try {
    const results=await comicVine(meta,settings,queryOverride);
    if(results.length)return {results,errors};
    errors.push('No matching Comic Vine issue found; showing free fallback results.');
   }catch(e){errors.push(e.message);}
  }
  const f=await fallback(meta,queryOverride);
  return {results:f.results,errors:errors.concat(f.errors)};
 }
 async function batchSearch(query,settings) {
  query=String(query||'').trim();
  if(!query)return {results:[],errors:['Enter a series name to search.']};
  const errors=[];let results=[];
  if(settings.comicVineKey) {
   try {
    const params={limit:20,field_list:'id,name,aliases,start_year,publisher,count_of_issues'};
    let volumes=await cv('search',Object.assign({query,resources:'volume'},params),settings.comicVineKey);
    if(!volumes.length)volumes=await cv('volumes',Object.assign({filter:'name:'+query},params),settings.comicVineKey);
    // Do not favor the existing publisher: the user may be correcting a wrong one.
    const meta={series:query};
    results=volumes.slice().sort((a,b)=>scoreVolume(b,meta,query)-scoreVolume(a,meta,query)).slice(0,12).map(v=>({
     source:'ComicVine',id:v.id,volumeId:v.id,seriesOnly:true,score:scoreVolume(v,meta,query),
     label:v.name+(v.start_year?' ('+v.start_year+')':''),
     meta:{series:v.name,publisher:C.normalizePublisher(v.publisher&&v.publisher.name),date:'',issue:'',volume:'',title:''}
    }));
    if(!results.length)errors.push('No Comic Vine series found; showing free fallback results.');
   }catch(e){errors.push(e.message);}
  }
  if(!results.length) {
   const f=await fallback({series:query},query);
   errors.push(...f.errors);
   const words=query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w=>w.length>1);
   const relevant=f.results.filter(r=>r.score>=90||words.some(w=>String(r.label).toLowerCase().includes(w)));
   results=(relevant.length?relevant:f.results).map(r=>{
    let series=r.meta.series;
    if(r.source==='Wikipedia'||r.source==='OpenLibrary') {
     series=String(r.label||series).replace(/\s+\(\d{4}\)$/,'').replace(/\s+\((?:comics?|comic book|comic strip|graphic novel|manga|\d{4} comics?)\)\s*$/i,'').trim();
    }
    return Object.assign({},r,{meta:Object.assign({},r.meta,{series})});
   });
  }
  return {results,errors};
 }
 async function volumeDates(volumeId,items,settings) {
  if(!settings.comicVineKey)throw new Error('Enter a Comic Vine API key in Settings to re-fetch issue dates.');
  if(!/^\d+$/.test(String(volumeId||'')))throw new Error('Choose a Comic Vine series to re-fetch issue dates.');
  const wanted=new Set(items.map(r=>issueKey(numericIssue(r.meta))).filter(Boolean));
  const found=new Map();
  for(let offset=0;wanted.size;offset+=100) {
   const issues=await cv('issues',{filter:'volume:'+volumeId,limit:100,offset,
    field_list:'id,name,issue_number,cover_date,store_date,volume'},settings.comicVineKey);
   for(const i of issues) {
    if(i.volume&&String(i.volume.id)!==String(volumeId))continue;
    const k=issueKey(i.issue_number);
    if(!wanted.has(k))continue;
    const cover=C.normalizeDate(i.cover_date),store=C.normalizeDate(i.store_date);
    const d=settings.dateSource==='cover_date'?(cover||store):(store||cover);
    if(d&&!found.has(k))found.set(k,d);
   }
   if(issues.length<100||[...wanted].every(k=>found.has(k)))break;
  }
  const dates={},missing=[];
  for(const r of items) {
   const d=found.get(issueKey(numericIssue(r.meta)));
   if(d)dates[r.id]=d;else missing.push(r.id);
  }
  return {dates,missing};
 }
 async function testKey(key) {
  await cv('volumes',{limit:1,field_list:'id,name'},key);
  return true;
 }
 return {search,testKey,batchSearch,volumeDates};
}
function mergeOnline(meta,source,candidate) {
 const out=Object.assign({},meta);
 if(candidate.source==='ComicVine') {
  // Preserve complete embedded metadata; use Comic Vine to fill or refine partial dates.
  for(const f of C.FIELDS) {
   const v=candidate.meta[f];
   if(v===undefined||v===null||v==='')continue;
   if(source==='ComicInfo.xml') {
    if(!out[f])out[f]=v;
    else if(f==='date'&&v.length>out[f].length&&v.startsWith(out[f].slice(0,4)))out[f]=v;
   } else out[f]=v;
  }
  return out;
 }
 for(const f of ['publisher','date']) {
  if(!out[f]&&candidate.meta[f])out[f]=candidate.meta[f];
 }
 return out;
}
module.exports={createLookup,mergeOnline,norm,issueKey};
