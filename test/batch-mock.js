'use strict';
module.exports=function createMock() {
 const calls=[];
 const state={failComicVine:false,failDates:false,emptyComicVine:false};
 async function fetch(url) {
  const u=new URL(url);calls.push(u);
  let body;
  if(u.hostname==='comicvine.gamespot.com') {
   if(state.failComicVine)throw new Error('offline');
   if(u.pathname.includes('/search/')||u.pathname.includes('/volumes/')) {
    body={status_code:1,results:state.emptyComicVine?[]:[
     {id:100,name:'Saga',start_year:'2012',publisher:{name:'Image Comics'}},
     {id:200,name:'Saga',start_year:'2020',publisher:{name:'Other Publisher'}}
    ]};
   }else {
    if(state.failDates)throw new Error('offline');
    const volume=Number((u.searchParams.get('filter')||'').split(':')[1]);
    body={status_code:1,results:[
     {id:1,issue_number:'1',store_date:'2012-03-14',cover_date:'2012-03-01',volume:{id:volume}},
     {id:2,issue_number:'2',store_date:'2012-04-11',cover_date:'2012-04-01',volume:{id:volume}},
     {id:3,issue_number:'3',store_date:'2012-05-09',cover_date:'2012-05-01',volume:{id:volume}}
    ]};
   }
  }else if(u.hostname==='en.wikipedia.org') {
   body={query:{pages:{1:{title:'Saga (comics)',index:1,revisions:[{slots:{main:{'*':'{{Infobox comic book title\n| title = Saga\n| publisher = [[Image Comics]]\n| date = March 2012\n}}'}}}]}}}};
  }else if(u.hostname==='openlibrary.org') {
   body={docs:[{title:'Saga',publisher:['Image Comics'],first_publish_year:2012,subject:['Comic books']}]};
  }else throw new Error('Unexpected URL '+u.hostname);
  return {ok:true,json:async()=>body};
 }
 return {fetch,calls,state};
};
