'use strict';
const C=require('./renderer/core');
const norm=s=>String(s||'').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]/gu,'');
const issueKey=s=>{
 const m=String(s||'').match(/^(?:annual\s*)?#?\s*(-?\d+)(?:\.(\d+))?([a-z]*)$/i);
 return m?String(Number(m[1]))+(m[2]!==undefined?'.'+m[2]:'')+(m[3]||'').toLowerCase():String(s||'').toLowerCase();
};
const samePub=(a,b)=>!!a&&!!b&&norm(C.normalizePublisher(a))===norm(C.normalizePublisher(b));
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
  if(meta.publisher&&pub)score+=samePub(pub,meta.publisher)?25:-40;
  if(meta.rememberedPublisher&&pub)score+=samePub(pub,meta.rememberedPublisher)?35:-35;
  const kind=C.publisherKind(pub);
  // Publisher and volume-size preferences break ties without making unrelated titles exact matches.
  if(score>0) {
   if(kind==='primary')score+=6;
   else if(kind==='foreign'&&!samePub(pub,meta.publisher)&&!samePub(pub,meta.rememberedPublisher))score-=14;
   else if(kind==='book')score-=8;
   const count=Number(v.count_of_issues)||0;
   const n=parseFloat(numericIssue(meta));
   if(count>0) {
    if(Number.isFinite(n)&&n>0) {
     if(count<n)score-=count===1||count<n/2?60:40;
     else score+=3;
    }
    score+=Math.min(3,Math.log10(count+1));
   }
  }
  const y=+String(meta.date||'').slice(0,4),start=+v.start_year||0;
  if(y&&start) {
   if(y===start)score+=issueKey(numericIssue(meta))==='1'?40:15;
   else if(y<start-1)score-=100;
   else score+=Math.max(0,15-(y-start));
  }
  return score;
 }
 async function findVolumes(query,key) {
  const params={limit:25,field_list:'id,name,aliases,start_year,publisher,count_of_issues'};
  const settled=await Promise.allSettled([
   cv('volumes',Object.assign({filter:'name:'+query},params),key),
   cv('search',Object.assign({query,resources:'volume'},params),key)
  ]);
  if(settled.every(r=>r.status==='rejected'))throw settled[0].reason;
  const merged=new Map();
  for(const r of settled)if(r.status==='fulfilled'&&Array.isArray(r.value)) {
   for(const v of r.value) {
    if(!v||v.id===undefined||v.id===null)continue;
    const id=String(v.id);
    merged.set(id,merged.has(id)?Object.assign({},v,merged.get(id)):v);
   }
  }
  return [...merged.values()];
 }
 async function comicVine(meta,settings,queryOverride) {
  const query=queryOverride||searchSeries(meta);
  if(!query)return [];
  const key=settings.comicVineKey;
  let volumes=await findVolumes(query,key);
  volumes=volumes.slice().sort((a,b)=>scoreVolume(b,meta,query)-scoreVolume(a,meta,query));
  const chosen=volumes.slice(0,10),num=numericIssue(meta);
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
 function yearOf(meta) {
  const m=String(meta&&meta.date||'').match(/\b((?:18|19|20|21)\d{2})\b/);
  return m?+m[1]:0;
 }
 function fallbackPublisherScore(pub,meta) {
  const kind=C.publisherKind(pub);
  let score=kind==='primary'?8:kind==='foreign'?-14:kind==='book'?-35:0;
  if(meta.rememberedPublisher)score+=samePub(pub,meta.rememberedPublisher)?35:-35;
  else if(meta.publisher)score+=samePub(pub,meta.publisher)?10:0;
  return score;
 }
 function yearScore(y,start,end,firstIssue) {
  if(!y||!start)return 0;
  if(y<start-1)return -60;
  if(end&&y>end+1)return -45;
  if(end)return 18;
  if(y===start)return firstIssue?20:12;
  if(Math.abs(y-start)<=1)return 8;
  return Math.max(-15,5-Math.floor((y-start)/3));
 }
 async function wikipedia(meta,queryOverride) {
  const query=queryOverride||meta.series;
  const b=await get('https://en.wikipedia.org/w/api.php',{action:'query',generator:'search',gsrsearch:query+' comics',gsrlimit:5,
   prop:'revisions',rvprop:'content',rvslots:'main',rvsection:0,format:'json',redirects:1});
  const pages=Object.values((b.query&&b.query.pages)||{}).sort((a,b)=>(a.index||0)-(b.index||0));
  const out=[];
  const y=yearOf(meta),firstIssue=!meta.issue||issueKey(meta.issue)==='1';
  for(const p of pages) {
   const text=p.revisions&&p.revisions[0]&&p.revisions[0].slots&&p.revisions[0].slots.main&&p.revisions[0].slots.main['*']||'';
   if(!/\{\{\s*infobox[^\n]*(comic|graphic novel|superhero|superhero team)/i.test(text)&&!/comic/i.test(text.slice(0,1500)))continue;
   const rawField=k=>{
    const lines=text.split(/\r?\n/);
    const re=new RegExp('^\\s*\\|\\s*'+k+'\\s*=(.*)$','i');
    for(let i=0;i<lines.length;i++) {
     const m=lines[i].match(re);if(!m)continue;
     let value=m[1];
     for(let j=i+1;j<lines.length;j++) {
      if(/^\s*\|/.test(lines[j])||/^\s*\}\}/.test(lines[j])||!lines[j].trim())break;
      value+='\n'+lines[j];
     }
     return value;
    }
    return '';
   };
   const clean=v=>wikiClean(String(v||'')
    .replace(/\{\{\s*(?:start date|end date|start date and age|end date and age)\s*\|([^}]*)\}\}/gi,(_,a)=>a.split('|').filter(x=>/^\d+$/.test(x.trim())).join('-'))
    .replace(/\{\{\s*(?:plainlist|unbulleted list|flatlist|ubl|hlist)\s*\|/gi,'')
    .replace(/\{\{[^{}]*\}\}/g,'')
    .replace(/[ \t]*\n[ \t]*[*#]+[ \t]*/g,'\n')
    .replace(/\|/g,'\n'));
   const field=k=>clean(rawField(k));
   const rawPub=rawField('publisher')||rawField('publishers');
   if(!rawPub)continue;
   const publishers=clean(rawPub).split(/\n|;\s*|,\s*(?=[A-Z])/).map(x=>x.trim()).filter(Boolean);
   if(!publishers.length)continue;
   const title=(field('title')||p.title.replace(/\s*\((?:comics?|comic book|comic strip|graphic novel|manga)\)\s*$/i,'')).trim();
   const start=field('date')||field('publish_date')||field('published')||field('debut');
   const years=start.match(/\b(?:18|19|20|21)\d{2}\b/g)||[];
   const titleYears=String(p.title||'').match(/\(([^)]*)\)\s*$/);
   const disambiguation=titleYears?(titleYears[1].match(/\b(?:18|19|20|21)\d{2}\b/g)||[]):[];
   const ym=years.length?[years[0]]:disambiguation.length?[disambiguation[0]]:null;
   const seriesStart=ym?+ym[0]:0;
   const ongoing=/present|current|ongoing|now/i.test(start);
   const seriesEnd=!ongoing&&years.length>1?+years[years.length-1]:0;
   const exact=norm(title)===norm(query)||norm(p.title.replace(/\s*\([^)]*\)\s*$/,''))===norm(query);
   let date=meta.date||'';
   // Series start dates describe the series, not every individual issue.
   if(!date&&firstIssue&&ym) {
    date=ym[0];
    const months=['january','february','march','april','may','june','july','august','september','october','november','december'];
    const mm=start.match(new RegExp('\\b('+months.join('|')+')\\s+(?:(\\d{1,2}),?\\s+)?(\\d{4})','i'));
    if(mm)date=C.date(mm[3],months.indexOf(mm[1].toLowerCase())+1,mm[2]);
   }
   const candidates=[];
   for(let i=0;i<publishers.length;i++) {
    const entry=publishers[i];
    const entryYears=entry.match(/\b(?:18|19|20|21)\d{2}\b/g)||[];
    const pub=entry.replace(/\s*\([^)]*(?:18|19|20|21)\d{2}[^)]*\)\s*/g,' ').replace(/\s+/g,' ').trim();
    if(!pub)continue;
    let ps=seriesStart,pe=seriesEnd;
    if(entryYears.length) {
     ps=+entryYears[0];
     pe=entryYears.length>1?+entryYears[entryYears.length-1]:0;
     if(!pe&&!/present|current|ongoing/i.test(entry)&&i+1<publishers.length) {
      const next=publishers[i+1].match(/\b(?:18|19|20|21)\d{2}\b/);
      if(next)pe=+next[0];
     }
    }
    let score=(exact?100:40)+fallbackPublisherScore(pub,meta);
    if(y)score+=yearScore(y,ps,pe,firstIssue);
    if(i>0&&!y&&!meta.rememberedPublisher)score-=i;
    if(!exact)score=Math.min(score,89);
    candidates.push({source:'Wikipedia',seriesOnly:true,score,label:p.title,
     meta:{series:queryOverride||meta.series||title,issue:meta.issue||'',volume:meta.volume||'',publisher:C.normalizePublisher(pub),date,title:meta.title||''}});
   }
   candidates.sort((a,b)=>b.score-a.score);
   // Preserve the original single result when there is no year or saved publisher.
   if(y||meta.rememberedPublisher)out.push(...candidates);
   else if(candidates.length)out.push(candidates[0]);
  }
  return out.sort((a,b)=>b.score-a.score);
 }
 async function openLibrary(meta,queryOverride) {
  const query=queryOverride||meta.series;
  const b=await get('https://openlibrary.org/search.json',{title:query,limit:10,fields:'key,title,publisher,first_publish_year,publish_year,subject'});
  const out=[];
  const y=yearOf(meta),firstIssue=!meta.issue||issueKey(meta.issue)==='1';
  for(const d of b.docs||[]) {
   const subjects=(d.subject||[]).join(' ');
   const pubs=d.publisher||[];
   const known=pubs.map(p=>C.publisher(p)).find(Boolean);
   if(!known&&!/comic|graphic novel|manga|superhero/i.test(subjects))continue;
   const rank=p=>fallbackPublisherScore(p,meta)+(C.publisher(p)?4:0);
   const ranked=pubs.filter(Boolean).map((p,i)=>({p,i})).sort((a,b)=>rank(b.p)-rank(a.p)||a.i-b.i);
   const pub=ranked.length?ranked[0].p:'';
   if(!pub)continue;
   const exact=norm(d.title)===norm(query);
   let score=(exact?90:35)+fallbackPublisherScore(pub,meta);
   if(y) {
    const first=+d.first_publish_year||0;
    const published=(Array.isArray(d.publish_year)?d.publish_year:[]).map(Number);
    let adjustment=yearScore(y,first,0,firstIssue);
    if(published.includes(y)&&(!first||y>=first-1))adjustment=Math.max(adjustment,first===y?12:10);
    else if(published.some(v=>Math.abs(v-y)<=1)&&(!first||y>=first-1))adjustment=Math.max(adjustment,4);
    score+=adjustment;
   }
   if(/comic|graphic novel|manga|superhero/i.test(subjects))score+=2;
   if(!exact)score=Math.min(score,89);
   out.push({source:'OpenLibrary',seriesOnly:true,score,label:d.title+(d.first_publish_year?' ('+d.first_publish_year+')':''),
    meta:{series:queryOverride||meta.series||d.title,issue:meta.issue||'',volume:meta.volume||'',publisher:C.normalizePublisher(pub),
     date:meta.date||(firstIssue&&d.first_publish_year?String(d.first_publish_year):''),title:meta.title||''}});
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
    const volumes=await findVolumes(query,settings.comicVineKey);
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
