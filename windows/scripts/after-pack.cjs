'use strict';
// Comic Renamer does not use WebGPU. Omit its large shader compiler to keep
// the single executable below the 100 MB upload limit.
const fs=require('fs'),path=require('path');
exports.default=async context=>{
 if(context.electronPlatformName!=='win32')return;
 const p=path.join(context.appOutDir,'dxcompiler.dll');
 if(fs.existsSync(p))fs.unlinkSync(p);
};
