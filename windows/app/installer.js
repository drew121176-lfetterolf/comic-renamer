'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {execFile,spawn}=require('child_process');
const REG='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ComicRenamer';

function powershell(script,env) {
 return new Promise((resolve,reject)=>{
  execFile('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
   {windowsHide:true,timeout:30000,env:Object.assign({},process.env,env)},(err,stdout,stderr)=>{
    if(err)reject(new Error(String(stderr||err.message).trim()));else resolve(stdout);
   });
 });
}
function createInstaller(o) {
 const env=o.env||process.env;
 const dataDir=o.dataDir;
 const local=env.LOCALAPPDATA||path.join(o.home||require('os').homedir(),'AppData','Local');
 const installDir=path.join(local,'Programs','Comic Renamer');
 const target=path.join(installDir,'Comic Renamer.exe');
 const uninstallScript=path.join(installDir,'Uninstall Comic Renamer.ps1');
 const source=env.PORTABLE_EXECUTABLE_FILE||o.execPath||process.execPath;
 const start=path.join(o.startMenu,'Comic Renamer.lnk');
 const desktop=path.join(o.desktop,'Comic Renamer.lnk');
 const pref=path.join(dataDir,'installation.json');
 const run=o.powershell||powershell;
 const supported=o.supported!==undefined?o.supported:(process.platform==='win32'&&!!o.packaged);
 const same=(a,b)=>path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
 let working=false;
 function dismissed(){try{return !!JSON.parse(fs.readFileSync(pref,'utf8')).dismissed;}catch{return false;}}
 function dismiss(){fs.mkdirSync(dataDir,{recursive:true});fs.writeFileSync(pref,JSON.stringify({dismissed:true}));return status();}
 function status() {
  return {supported,runningInstalled:same(source,target),installed:fs.existsSync(target),dismissed:dismissed(),target,source};
 }
 function vars(){return {CR_TARGET:target,CR_DIR:installDir,CR_START:start,CR_DESKTOP:desktop,CR_UNINSTALL:uninstallScript,CR_VERSION:o.version};}
 async function exclusive(fn){if(working)throw new Error('An installation operation is already in progress.');working=true;try{return await fn();}finally{working=false;}}
 async function install() {
  return exclusive(async()=>{
   if(!supported)throw new Error('Installation is available in the packaged Windows app.');
   if(same(source,target))return status();
   fs.mkdirSync(installDir,{recursive:true});
   const tmp=path.join(installDir,'.Comic-Renamer-'+crypto.randomUUID()+'.tmp');
   const backup=path.join(installDir,'.Comic-Renamer-'+crypto.randomUUID()+'.bak');
   let hadPrevious=false,placed=false;
   try {
    await fs.promises.copyFile(source,tmp,fs.constants.COPYFILE_EXCL);
    if(fs.statSync(tmp).size!==fs.statSync(source).size)throw new Error('The installed copy could not be verified.');
    if(fs.existsSync(target)){fs.renameSync(target,backup);hadPrevious=true;}
    fs.renameSync(tmp,target);placed=true;
    const q=v=>"'"+String(v).replace(/'/g,"''")+"'";
    const script=[
     'param([switch]$Silent)',
     "$ErrorActionPreference = 'Stop'",
     'Add-Type -AssemblyName System.Windows.Forms',
     'if (-not $Silent) {',
     " $answer = [System.Windows.Forms.MessageBox]::Show('Uninstall Comic Renamer from Windows? Your comic files and saved settings will be kept.','Comic Renamer','YesNo','Question')",
     " if ($answer -ne 'Yes') { exit 0 }",
     '}',
     "$target = Join-Path $PSScriptRoot 'Comic Renamer.exe'",
     'for ($i=0; $i -lt 30 -and (Test-Path -LiteralPath $target); $i++) {',
     ' try { Remove-Item -LiteralPath $target -Force -ErrorAction Stop } catch { Start-Sleep -Seconds 1 }',
     '}',
     'if (Test-Path -LiteralPath $target) {',
     " [System.Windows.Forms.MessageBox]::Show('Comic Renamer is still running. Close it and try uninstalling again.','Comic Renamer') | Out-Null",
     ' exit 1',
     '}',
     ...[start,desktop].map(p=>'Remove-Item -LiteralPath '+q(p)+' -Force -ErrorAction SilentlyContinue'),
     'Remove-Item -LiteralPath '+q(REG)+' -Recurse -Force -ErrorAction SilentlyContinue',
     'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
     'if ((Test-Path -LiteralPath $PSScriptRoot) -and -not (Get-ChildItem -LiteralPath $PSScriptRoot -Force)) { Remove-Item -LiteralPath $PSScriptRoot -Force }'
    ].join('\r\n');
    fs.writeFileSync(uninstallScript,'\uFEFF'+script+'\r\n','utf8');
    await run([
     "$ErrorActionPreference = 'Stop'",
     '$w = New-Object -ComObject WScript.Shell',
     'foreach ($p in @($env:CR_START, $env:CR_DESKTOP)) {',
     ' $dir = Split-Path -Parent $p',
     ' if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
     ' $s = $w.CreateShortcut($p)',
     ' $s.TargetPath = $env:CR_TARGET',
     ' $s.WorkingDirectory = $env:CR_DIR',
     " $s.IconLocation = $env:CR_TARGET + ',0'",
     " $s.Description = 'Comic Renamer'",
     ' $s.Save()',
     '}',
     "$k = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ComicRenamer'",
     'if (-not (Test-Path -LiteralPath $k)) { New-Item -Path $k -Force | Out-Null }',
     '$u = \'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "\' + $env:CR_UNINSTALL + \'"\'',
     "$values = @{ DisplayName='Comic Renamer'; DisplayVersion=$env:CR_VERSION; Publisher='Lawrence Fetterolf'; DisplayIcon=$env:CR_TARGET; InstallLocation=$env:CR_DIR; UninstallString=$u; QuietUninstallString=($u+' -Silent') }",
     'foreach ($n in $values.Keys) { New-ItemProperty -LiteralPath $k -Name $n -Value $values[$n] -PropertyType String -Force | Out-Null }',
     'New-ItemProperty -LiteralPath $k -Name NoModify -Value 1 -PropertyType DWord -Force | Out-Null',
     'New-ItemProperty -LiteralPath $k -Name NoRepair -Value 1 -PropertyType DWord -Force | Out-Null',
     'New-ItemProperty -LiteralPath $k -Name EstimatedSize -Value ([int][math]::Ceiling((Get-Item -LiteralPath $env:CR_TARGET).Length/1024)) -PropertyType DWord -Force | Out-Null'
    ].join('\r\n'),vars());
    if(hadPrevious)try{fs.unlinkSync(backup);}catch{}
    dismiss();
    return status();
   }catch(e) {
    try{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}catch{}
    if(placed)try{fs.unlinkSync(target);}catch{}
    if(hadPrevious&&fs.existsSync(backup))try{fs.renameSync(backup,target);}catch{}
    if(!hadPrevious&&placed) {
     for(const p of [start,desktop,uninstallScript])try{if(fs.existsSync(p))fs.unlinkSync(p);}catch{}
     try{await run("Remove-Item -LiteralPath '"+REG+"' -Recurse -Force -ErrorAction SilentlyContinue",vars());}catch{}
    }
    throw new Error('Could not install Comic Renamer. Close any running installed copy and try again. '+e.message);
   }
  });
 }
 function cleanEnv() {
  const e=Object.assign({},process.env);
  delete e.PORTABLE_EXECUTABLE_FILE;delete e.PORTABLE_EXECUTABLE_DIR;delete e.PORTABLE_EXECUTABLE_APP_FILENAME;
  return e;
 }
 function launch() {
  if(!fs.existsSync(target))throw new Error('The installed copy was not found.');
  const child=(o.spawn||spawn)(target,[],{detached:true,stdio:'ignore',cwd:installDir,env:cleanEnv()});
  child.on('error',()=>{});child.unref();return true;
 }
 async function uninstall() {
  return exclusive(async()=>{
   if(!supported)throw new Error('Uninstallation is available in the packaged Windows app.');
   if(!fs.existsSync(uninstallScript))throw new Error('The Comic Renamer uninstaller was not found.');
   const child=(o.spawn||spawn)('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File',uninstallScript,'-Silent'],
    {detached:true,stdio:'ignore',windowsHide:true,cwd:o.home||require('os').homedir(),env:cleanEnv()});
   child.on('error',()=>{});child.unref();return true;
  });
 }
 return {status,install,dismiss,launch,uninstall};
}
module.exports={createInstaller};
