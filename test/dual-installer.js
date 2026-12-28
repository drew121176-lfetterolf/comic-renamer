'use strict';
const fs=require('fs'),path=require('path');
const {createInstaller}=require('../app/installer');
const root=process.env.CR_DUAL_ROOT;
const source=path.join(root,'Comic-Renamer-1.1.1.exe');
fs.writeFileSync(source,'test portable executable');
module.exports=createInstaller({
 env:{LOCALAPPDATA:path.join(root,'Local'),PORTABLE_EXECUTABLE_FILE:source},
 dataDir:path.join(root,'data'),startMenu:path.join(root,'Start'),desktop:path.join(root,'Desktop'),
 version:'1.1.1',supported:true,powershell:async()=>{}
});
