'use strict';
const fs=require('fs'),path=require('path'),assert=require('assert');
const {net}=require('electron');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
module.exports=async(win,{app,host})=>{
 const result={errors:[],checks:[]};
 const ev=e=>win.webContents.executeJavaScript(e,true);
 const until=async(e,ms=30000)=>{const t=Date.now();while(Date.now()-t<ms){if(await ev(e))return;await sleep(50);}throw new Error('Timeout: '+e);};
 const click=async sel=>{await ev('document.querySelector('+JSON.stringify(sel)+').click();1');await sleep(120);};
 const json=body=>new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});
 let release;const gate=new Promise(r=>release=r);let limited=false;
 win.webContents.on('console-message',e=>{if(e.level==='error'||e.level===3)result.errors.push(e.message);});
 try {
  await sleep(700);await until('!busy');
  assert.match(await ev("document.querySelector('header h1').innerText"),/v\d+\.\d+\.\d+/);
  await click('[data-a=pick]');await until('!busy&&S.rows.length===6');
  await click('[data-a=settings]');
  assert.equal(await ev("$('#sSaveLookupCache').checked"),true);
  assert.equal(await ev("$('#sWriteComicInfo').checked"),false);
  assert.equal(await ev("$('#cacheSize').textContent"),'0 KB on disk');
  result.checks.push('Settings show default cache and ComicInfo options');
  await click('[data-a=close]');

  net.fetch=async url=>{
   const u=new URL(url);
   if(u.hostname==='comicvine.gamespot.com') {
    await gate;
    if(!limited){limited=true;return new Response('{}',{status:429});}
    if(u.pathname.includes('/volumes/')||u.pathname.includes('/search/')) {
     const f=u.searchParams.get('filter')||u.searchParams.get('query')||'';
     if(/Action/i.test(f))return json({status_code:1,results:[{id:1,name:'Action Comics',start_year:'1938',publisher:{name:'DC Comics'},count_of_issues:904}]});
     if(/Saga/i.test(f))return json({status_code:1,results:[{id:2,name:'Saga',start_year:'2012',publisher:{name:'Image Comics'},count_of_issues:70}]});
     return json({status_code:1,results:[]});
    }
    const f=u.searchParams.get('filter')||'';
    const id=Number((f.match(/volume:(\d+)/)||[])[1]);
    return json({status_code:1,results:[1,2,3].map(n=>({id:id*100+n,issue_number:String(n),name:'',cover_date:id===1?'':'2012-03-0'+n,store_date:id===1?'':'2012-03-0'+n,volume:{id}}))});
   }
   if(u.hostname==='www.comics.org') {
    if(u.pathname.includes('/series/name/'))return json({results:[{api_url:'https://www.comics.org/api/series/97/',name:'Action Comics',country:'us',language:'en',year_began:1938,active_issues:Array(100).fill(''),publisher:'https://www.comics.org/api/publisher/54/'}],next:null});
    if(u.pathname.includes('/publisher/'))return json({name:'DC'});
    if(u.pathname.includes('/overview/'))return json({results:[1,2,3].map(n=>({issue_id:n,number:String(n),key_date:'1938-0'+(n+5)+'-00',on_sale_date:'1938-0'+(n+3)+'-18'})),next:null});
   }
   if(u.hostname==='en.wikipedia.org')return json({query:{pages:{}}});
   if(u.hostname==='openlibrary.org')return json({docs:[]});
   return new Response('{}',{status:401});
  };
  await host.call('saveSettings',{comicVineKey:'test-key'});
  await ev("H.call('state').then(v=>{accept(v);selected=new Set(S.rows.map(r=>r.id));render();});1");
  await click('[data-a=lookup]');
  await until("!$('#lookupProgress').classList.contains('hidden')");
  assert.match(await ev("$('#lookupProgressText').textContent"),/Looking up 1 \/ 6 — Action Comics/);
  release();
  await until("!busy");
  assert.equal(await ev("$('#lookupProgress').classList.contains('hidden')"),true);
  const rows=await ev('S.rows.map(r=>({name:r.name,source:r.source,meta:r.meta}))');
  assert.equal(rows.filter(r=>r.source==='ComicVine + GCD').length,3,JSON.stringify(rows));
  assert.equal(rows.filter(r=>r.source==='ComicVine').length,2,JSON.stringify(rows));
  result.checks.push('Live lookup progress and multi-source metadata');

  await ev("$('#toast').classList.add('hidden');1");
  await sleep(300);
  fs.writeFileSync(path.join(process.env.CR_SHOTS_DIR,'08-v113-main.png'),(await win.webContents.capturePage()).toPNG());

  await click('[data-a=settings]');
  await sleep(200);
  assert.notEqual(await ev("$('#cacheSize').textContent"),'0 KB on disk');
  fs.writeFileSync(path.join(process.env.CR_SHOTS_DIR,'07-v113-settings.png'),(await win.webContents.capturePage()).toPNG());

  await click('#sWriteComicInfo');
  await click('#sSaveLookupCache');
  await ev("$('#sMetronUser').value='reader';$('#sMetronUser').dispatchEvent(new Event('input',{bubbles:true}));1");
  await click('[data-a=saveSettings]');await until('!modal&&!busy');
  let state=await host.call('state');
  assert.equal(state.settings.writeComicInfo,true);
  assert.equal(state.settings.saveLookupCache,false);
  assert.equal(state.settings.metronUser,'reader');
  assert.equal(state.lookupCache.bytes,0);
  result.checks.push('Settings save cache, ComicInfo and Metron preferences');

  await click('[data-a=settings]');
  await click('#sSaveLookupCache');
  await click('[data-a=saveSettings]');await until('!modal&&!busy');
  state=await host.call('state');assert.ok(state.lookupCache.bytes>0);
  await click('[data-a=settings]');
  await click('[data-a=clearLookupCache]');await until('!busy');
  assert.equal(await ev("$('#cacheSize').textContent"),'0 KB on disk');
  assert.equal(await ev('modal'),'settings');
  await click('[data-a=close]');
  result.checks.push('Clear Cache removes saved lookup data');

  await ev("selected=new Set(S.rows.filter(r=>r.meta.series==='Saga').map(r=>r.id));render();1");
  await click('[data-a=batch]');
  await click('[data-a=batchSearch]');await until('!draft.working');
  await click('[data-batch-match="0"]');
  assert.equal(await ev("$('#bRefetch').checked"),true);
  assert.equal(await ev("$('#bRefetch').disabled"),false);
  await click('#bRefetch');
  assert.equal(await ev("$('#bRefetch').checked"),false);
  await click('[data-a=close]');
  result.checks.push('Batch Fix Match checks date retrieval by default and allows unchecking');
  assert.deepEqual(result.errors,[]);
  result.ok=true;
 }catch(e){release();result.error=e.stack;console.error(e);}
 fs.writeFileSync('/tmp/comic-v113-e2e.json',JSON.stringify(result,null,2));
 app.exit(result.ok?0:1);
};
