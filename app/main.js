'use strict';
const {app,BrowserWindow,dialog,ipcMain,shell,Menu,net,nativeImage}=require('electron');
const path=require('path');
const {createHost}=require('./host');
const {createInstaller}=require('./installer');
const SHOT=process.env.CR_SHOT_SCRIPT||null;
let win,host,installer;
if(process.env.CR_USERDATA)app.setPath('userData',process.env.CR_USERDATA);
function resizeCover(buf) {
 try {
  const img=nativeImage.createFromBuffer(buf);
  if(img.isEmpty())return null;
  const sz=img.getSize();
  const out=sz.width>320?img.resize({width:320,quality:'good'}):img;
  return {dataUrl:'data:image/jpeg;base64,'+out.toJPEG(82).toString('base64'),mimeType:'image/jpeg'};
 }catch{return null;}
}
function createWindow() {
 win=new BrowserWindow({width:+process.env.CR_W||1440,height:+process.env.CR_H||900,minWidth:900,minHeight:620,
  backgroundColor:'#101216',title:'Comic Renamer',autoHideMenuBar:true,show:!SHOT||!!process.env.CR_SHOW,
  icon:path.join(__dirname,'icon.png'),
  webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 win.webContents.on('will-navigate',e=>e.preventDefault());
 win.on('close',e=>{if(host&&host.isBusy()){e.preventDefault();dialog.showMessageBox(win,{type:'info',message:'Please wait for the current operation to finish.',detail:'You can cancel a scan or online lookup from the main window.'});}});
 win.loadFile(path.join(__dirname,'renderer','index.html'));
 if(SHOT)win.webContents.once('did-finish-load',()=>require(SHOT)(win,{app,host}).catch(e=>{console.error('SHOT FAILED',e);app.exit(1);}));
}
app.whenReady().then(()=>{
 Menu.setApplicationMenu(null);
 host=createHost({
  dataDir:path.join(app.getPath('userData'),'data'),
  cacheFile:path.join(app.getPath('userData'),'lookup-cache.json'),
  fetch:(u,o)=>net.fetch(u,o),
  resizeCover,
  trashItem:p=>shell.trashItem(p),
  progress:p=>{if(win&&!win.isDestroyed())win.webContents.send('cr:progress',p);},
  pickFolder:async()=>{
   if(process.env.CR_PICK)return process.env.CR_PICK;
   const r=await dialog.showOpenDialog(win,{title:'Choose your comic book folder',properties:['openDirectory','dontAddToRecent']});
   return r.canceled||!r.filePaths.length?null:r.filePaths[0];
  },
  pickOutputFolder:async()=>{
   if(process.env.CR_PICK_OUT)return process.env.CR_PICK_OUT;
   const r=await dialog.showOpenDialog(win,{title:'Choose output base folder',properties:['openDirectory','createDirectory','dontAddToRecent']});
   return r.canceled||!r.filePaths.length?null:r.filePaths[0];
  },
  pickFiles:async()=>{
   const r=await dialog.showOpenDialog(win,{title:'Add comic books',properties:['openFile','multiSelections','dontAddToRecent'],
    filters:[{name:'Comic books',extensions:['cbz','cbr','cb7','cbt','pdf','epub']}]});
   return r.canceled?[]:r.filePaths;
  },
  pickGcdFile:async()=>{
   if(process.env.CR_PICK_GCD)return process.env.CR_PICK_GCD;
   const r=await dialog.showOpenDialog(win,{title:'Import Grand Comics Database (.zip or .db)',properties:['openFile','dontAddToRecent'],
    filters:[{name:'GCD SQLite Database or ZIP',extensions:['db','sqlite','sqlite3','zip']}]});
   return r.canceled||!r.filePaths.length?null:r.filePaths[0];
  }
 });
 installer=createInstaller({
  dataDir:path.join(app.getPath('userData'),'data'),
  startMenu:path.join(app.getPath('appData'),'Microsoft','Windows','Start Menu','Programs'),
  desktop:app.getPath('desktop'),home:app.getPath('home'),
  version:app.getVersion(),packaged:app.isPackaged
 });
 if(SHOT&&process.env.CR_TEST_INSTALLER)installer=require(process.env.CR_TEST_INSTALLER);
 ipcMain.handle('cr:call',async(_e,method,args)=>{
  try {
   if(method==='reveal'){const p=await host.call('filePath',args);shell.showItemInFolder(p);return {ok:true,v:true};}
   if(method==='installStatus')return {ok:true,v:installer.status()};
   if(method==='runPortable')return {ok:true,v:installer.dismiss()};
   if(['installApp','launchInstalled','uninstallApp'].includes(method)) {
    if(host.isBusy())throw new Error('Wait for the current operation to finish.');
    if(method==='installApp')return {ok:true,v:await installer.install()};
    if(method==='launchInstalled'){installer.launch();setTimeout(()=>app.quit(),200);return {ok:true,v:true};}
    const answer=await dialog.showMessageBox(win,{type:'question',buttons:['Cancel','Uninstall'],defaultId:0,cancelId:0,title:'Uninstall Comic Renamer',message:'Uninstall Comic Renamer from Windows?',detail:'Your comic files and saved settings will be kept.'});
    if(answer.response!==1)return {ok:true,v:false};
    await installer.uninstall();setTimeout(()=>app.quit(),200);return {ok:true,v:true};
   }
   if(method==='openHelp'){await shell.openExternal('https://comicvine.gamespot.com/api/');return {ok:true,v:true};}
   if(method==='openGcdDownload'){await shell.openExternal('https://www.comics.org/download/');return {ok:true,v:true};}
   return {ok:true,v:await host.call(String(method),args)};
  }catch(e){return {ok:false,v:(e&&e.message)||String(e)};}
 });
 createWindow();
});
app.on('window-all-closed',()=>{if(host)host.close();app.quit();});
