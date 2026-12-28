'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path'),vm=require('vm');
const C=require('../app/renderer/core');
const source=fs.readFileSync(path.join(__dirname,'../app/renderer/app.js'),'utf8');

function fixture() {
 const body={tagName:'BODY'},html={scrollHeight:1000,clientHeight:800,scrollWidth:1200,scrollLeft:0,scrollTop:0};
 let elements={},height=2000;
 const focusCalls=[];
 function element(id='',classes=[],tagName='DIV') {
  const el={id,tagName,dataset:{},parentElement:null,clientHeight:500,scrollHeight:2000,clientWidth:800,scrollWidth:800,
   classList:Object.assign([...classes],{contains:c=>classes.includes(c)}),value:'',disabled:false};
  let top=0,left=0;
  Object.defineProperties(el,{
   scrollTop:{get:()=>top,set:v=>{top=Math.max(0,Math.min(v,Math.max(0,el.scrollHeight-el.clientHeight)));}},
   scrollLeft:{get:()=>left,set:v=>{left=Math.max(0,Math.min(v,Math.max(0,el.scrollWidth-el.clientWidth)));}}
  });
  el.focus=opts=>{focusCalls.push(opts);document.activeElement=el;};
  return el;
 }
 const app=element('app');
 app.contains=el=>Object.values(elements).includes(el);
 const document={body,documentElement:html,scrollingElement:html,activeElement:body,
  querySelector:s=>s==='#app'?app:(elements[s]||null),
  querySelectorAll:()=>Object.values(elements)};
 const window={scrollX:0,scrollY:0,scrollTo({left,top}){this.scrollX=left;this.scrollY=top;}};
 function rebuild() {
  const main=element('','', 'MAIN'),card=element('',['previewcard'],'SECTION'),wrap=element('',['tablewrap']);
  main.parentElement=app;card.parentElement=main;wrap.parentElement=card;
  const loading=ctx.filter==='conflict'&&ctx.conflictGroups===null;
  wrap.scrollHeight=loading?500:height;wrap.scrollWidth=1400;
  const check=element();check.dataset.select='1';
  elements={'#app main':main,'#app section.previewcard':card,'.tablewrap':wrap,'#app [data-select="1"]':check};
  document.activeElement=body;
 }
 Object.defineProperty(app,'innerHTML',{set(){rebuild();}});
 const rows=[{id:1,name:'Batman.cbz',path:'/comics/Batman.cbz',status:'Conflict',meta:{},proposed:'Batman.cbz',canRename:false}];
 const ctx={C,S:{rows,settings:Object.assign({},C.DEFAULTS),root:'/comics'},document,window,CSS:{escape:s=>String(s)},
  installInfo:null,selected:new Set(),busy:false,filter:'conflict',query:'',modal:null,progress:null,conflictGroups:[],
  $:s=>document.querySelector(s),esc:s=>String(s==null?'':s),slug:s=>String(s).toLowerCase(),
  TAB_LABELS:{all:'All comics',ready:'Ready to rename',missing:'Missing metadata',conflict:'Conflicts',unchanged:'Unchanged'},
  visible:()=>rows,activeSelection:()=>[],dis:()=>'',parentLabel:()=>'',progressText:()=>'',statusClass:()=>'',stat:()=>'',
  renderConflictsHTML:()=>'<div class="conflicts-toolbar"></div>',
  toast:()=>{},accept:()=>{},H:{call:async()=>null}};
 vm.createContext(ctx);
 const start=source.indexOf('let renderedFilter=null');
 const end=source.indexOf('function showModal(');
 assert.ok(start>=0&&end>start);
 vm.runInContext(source.slice(start,end),ctx);
 const actStart=source.indexOf('async function act(');
 const actEnd=source.indexOf('const TAB_LABELS=');
 vm.runInContext(source.slice(actStart,actEnd),ctx);
 ctx.render();
 return {ctx,document,window,focusCalls,wrap:()=>elements['.tablewrap'],get:s=>elements[s],setHeight:h=>{height=h;}};
}

test('render preserves list, ancestor, horizontal, and window scroll positions',()=>{
 const f=fixture();
 f.wrap().scrollTop=640;f.wrap().scrollWidth=1400;f.wrap().scrollLeft=120;
 f.get('#app main').scrollTop=80;
 f.window.scrollY=100;
 f.ctx.render();
 assert.equal(f.wrap().scrollTop,640);
 assert.equal(f.wrap().scrollLeft,120);
 assert.equal(f.get('#app main').scrollTop,80);
 assert.equal(f.window.scrollY,100);
});

test('render clamps scroll when content shrinks and resets on a different tab',()=>{
 const f=fixture();
 f.wrap().scrollTop=1200;
 f.setHeight(900);f.ctx.render();
 assert.equal(f.wrap().scrollTop,400);
 f.ctx.filter='ready';f.ctx.render();
 assert.equal(f.wrap().scrollTop,0);
});

test('render retains scroll while conflict details reload',()=>{
 const f=fixture();
 f.wrap().scrollTop=700;
 f.ctx.conflictGroups=null;f.ctx.render();
 assert.equal(f.wrap().scrollTop,0);
 f.ctx.render();
 f.ctx.conflictGroups=[];f.ctx.render();
 assert.equal(f.wrap().scrollTop,700);

 f.ctx.conflictGroups=null;f.ctx.render();
 f.ctx.filter='all';f.ctx.render();
 f.ctx.conflictGroups=[];f.ctx.render();
 assert.equal(f.wrap().scrollTop,0);
});

test('render restores checkbox focus without scrolling',()=>{
 const f=fixture();
 f.wrap().scrollTop=500;
 f.document.activeElement=f.get('#app [data-select="1"]');
 f.ctx.render();
 assert.equal(f.document.activeElement,f.get('#app [data-select="1"]'));
 assert.equal(f.focusCalls.at(-1).preventScroll,true);
 assert.equal(f.wrap().scrollTop,500);
});

test('new folder scans reset scroll while canceled picks and appended files preserve it',async()=>{
 const f=fixture();
 const run=async(method,args,result)=>{
  f.ctx.H.call=async()=>result;
  await f.ctx.act(method,args);
 };
 f.wrap().scrollTop=300;
 await run('pickFolder',{}, {rows:f.ctx.S.rows});
 assert.equal(f.wrap().scrollTop,300);
 await run('scan',{paths:['/more'],append:true},{rows:f.ctx.S.rows,warnings:[]});
 assert.equal(f.wrap().scrollTop,300);
 await run('scan',{root:'/other'},{rows:f.ctx.S.rows,warnings:[]});
 assert.equal(f.wrap().scrollTop,0);
 f.wrap().scrollTop=300;
 await run('pickFolder',{}, {rows:f.ctx.S.rows,warnings:[]});
 assert.equal(f.wrap().scrollTop,0);
});

test('Conflicts toolbar is sticky with an opaque background and no intervening scroll container',()=>{
 const css=fs.readFileSync(path.join(__dirname,'../app/renderer/style.css'),'utf8');
 const rule=css.match(/\.conflicts-view \.conflicts-toolbar\s*\{([^}]+)\}/);
 assert.ok(rule);
 assert.match(rule[1],/position:sticky/);
 assert.match(rule[1],/top:0/);
 assert.match(rule[1],/z-index:5/);
 assert.match(rule[1],/background:var\(--card\)/);
 assert.match(css,/\.conflicts-view\{[^}]*overflow-x:clip/);
 assert.doesNotMatch(css,/\.conflicts-view\{[^}]*overflow(?:-x|-y)?:(?:hidden|auto|scroll)/);
});
