const {contextBridge,ipcRenderer,webUtils}=require('electron');
contextBridge.exposeInMainWorld('ComicHost',{
 platform:process.platform,
 call:async(method,args={})=>{const j=await ipcRenderer.invoke('cr:call',method,args);if(!j.ok)throw new Error(j.v);return j.v;},
 pathForFile:file=>webUtils.getPathForFile(file),
 onProgress:cb=>ipcRenderer.on('cr:progress',(_e,p)=>cb(p))
});
