'use strict'
// Stages a v2 package from a single tool checkout. HD uses only verified ZIPs.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
const {execFileSync}=require('node:child_process')
const Zip=require('adm-zip')
const core=path.dirname(__dirname)
const desktop=['git-branch-manager','harness-sessions','skill-stats']
const nativeDesktop=['git-branch-manager','harness-sessions']
const tokens=['argo-token','kube-token','npm-token']
const guiOnly=['dev-quotes']
const nativePlugins=['harness-local']
const digest=data=>crypto.createHash('sha256').update(data).digest('hex')
function assert(ok,message){if(!ok)throw Error(message)}
const {validate,validPath}=require('../dist/manifest-v2.cjs')
function unpack(data,expected,dest){
 assert(digest(data)===expected.sha256,'checksum mismatch')
 const zip=new Zip(data),files=new Set()
 let total=0
 for(const e of zip.getEntries()){
   const name=e.entryName.replace(/\/$/,'')
   assert(validPath(name)&&!files.has(name.toLowerCase())&&((e.attr>>>16)&0xf000)!==0xa000,'unsafe archive')
   files.add(name.toLowerCase())
   assert(files.size<=5000&&(total+=e.header.size)<=256*1024*1024,'archive limit')
 }
 const m=validate(JSON.parse(zip.readAsText('plugin.json')),f=>!!zip.getEntry(f))
 assert(m.id===expected.id&&m.version===expected.version,'different manifest')
 if(dest)zip.extractAllTo(dest,false)
 return m
}
function clean(folder){
 const dir=path.resolve(folder)
 const permitted=['v2/out','src-tauri/generated'].map(x=>path.resolve(x))
 assert(permitted.includes(dir)&&(!fs.existsSync(dir)||!fs.lstatSync(dir).isSymbolicLink()),'generated directory required')
 fs.rmSync(dir,{recursive:true,force:true});fs.mkdirSync(dir,{recursive:true})
}
function cp(src,dst){fs.mkdirSync(path.dirname(dst),{recursive:true});fs.cpSync(src,dst,{recursive:true})}
function stage(id){
 clean('src-tauri/generated')
 const gen='src-tauri/generated'
 const res=path.join(gen,'resources')
 fs.mkdirSync(res,{recursive:true})
 if(id!=='skill-stats' && !nativeDesktop.includes(id)){
  assert(process.version.startsWith('v24.')&&process.platform==='win32'&&process.arch==='x64','Windows Node 24 x64 required')
  for(const f of ['node.exe','LICENSE'])cp(path.join(path.dirname(process.execPath),f),path.join(res,'runtime',f))
 }
 return res
}
function build(id,dir){
 assert([...desktop,...tokens,...guiOnly,...nativePlugins].includes(id),'unknown product')
 const m=JSON.parse(fs.readFileSync('v2/plugin.json'))
 assert(id===m.id,'incorrect tool')
 clean('v2/out')
 const pkg='v2/out/package'
 fs.mkdirSync(pkg)
 const copy=(src,name=src)=>cp(src,path.join(pkg,name))
 if(tokens.includes(id)||id==='skill-stats'){
  const args=id==='skill-stats'?['-tags','plugin','-ldflags','-s -w']:['-ldflags','-s -w -X main.version='+m.version]
  const binary=id==='skill-stats'?'stats-worker.exe':id+'.exe'
  execFileSync('go',['build','-trimpath',...args,'-o',path.join(pkg,binary),'.'],{stdio:'inherit',windowsHide:true,env:{...process.env,GOWORK:'off',GOOS:'windows',GOARCH:'amd64'}})
  if(tokens.includes(id)&&fs.existsSync('v2/ui')){
   copy('v2/ui','ui')
   copy(path.join(core,'v2/credential-ui.js'),'ui/credential-ui.js')
  }
  if(id==='skill-stats'){
   for(const f of ['backend.cjs','runtime/terminal.cjs','cli.cjs'])copy(f)
   copy('web','ui')
  }
 }else if(guiOnly.includes(id)){
   assert(m.entries.gui && Object.keys(m.entries).length === 1 && m.permissions.length === 0 && m.methods.length === 0,'GUI-only plugin must not request permissions, methods, or other entries')
   copy('v2/ui','ui')
 }else if(nativePlugins.includes(id)){
   const native=path.join('native','dist',id+'.exe')
   assert(fs.existsSync(native),'Rust native binary missing. Run v2/build.ps1 -Stage Plugins first.')
   copy(native,id+'.exe')
   copy('v2/ui','ui')
 }else if(nativeDesktop.includes(id)){
  const native=path.join('native','dist',id+'.exe')
  assert(fs.existsSync(native),'Rust native binary missing. Run v2/build.ps1 -Stage Plugins first.')
  copy(native,id+'.exe')
  copy(path.join('bundled',id,'dist'),'ui')
 }else{
  const src=path.join('bundled',id)
  for(const f of fs.readdirSync(src)){
   if(f!=='plugin.json')copy(path.join(src,f),f==='dist'?'ui':f)
  }
  copy('v2/service.cjs')
  copy(path.join(core,'v2/server.cjs'),'v2/server.cjs')
  for(const module of ['worker','service'])copy(path.join(core,'dist',module+'.cjs'),'runtime/'+module+'.cjs')
 }
 copy('v2/plugin.json','plugin.json')
 if(fs.existsSync('LICENSE'))copy('LICENSE')
 if(m.entries.gui){
   copy(path.join(core,'v2/bridge.js'),'ui/bridge-v2.js')
   const file=path.join(pkg,m.entries.gui)
   let html=fs.readFileSync(file,'utf8').replace(/<head>/i,'<head><meta name="hd-split" content="'+Number(m.contributes?.split||0)+'"><script src="./bridge-v2.js"></script>')
   if(tokens.includes(id))html=html.replace('<script src="./bridge-v2.js"></script>','<script src="./bridge-v2.js"></script><script src="./credential-ui.js"></script>')
   if(!guiOnly.includes(id))html=html.replace("default-src 'self';","default-src 'self'; connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost;")
   assert(html.includes('bridge-v2.js'),'missing document head')
   fs.writeFileSync(file,html)
 }
 validate(m,f=>fs.statSync(path.join(pkg,f)).isFile())
 const zip=new Zip()
 zip.addLocalFolder(pkg)
 const data=zip.toBuffer()
 const info={id,name:m.name,version:m.version,sha256:digest(data),permissions:m.permissions,protocol:2,platform:'win32-x64'}
 unpack(data,info)
 fs.mkdirSync(dir,{recursive:true})
 fs.writeFileSync(path.join(dir,id+'-plugin.zip'),data)
 fs.writeFileSync(path.join(dir,id+'.json'),JSON.stringify(info,null,2)+'\n')
 if(desktop.includes(id)){
  const res=stage(id)
  cp(pkg,path.join(res,'plugins',id))
  cp(path.join(pkg,'ui'),'src-tauri/generated/web')
 }
 console.log(JSON.stringify(info))
}
function bundle(dir){
 const res=stage('harness-desk')
 cp('runtime/linked.cjs',path.join(res,'linked.cjs'))
 cp('v2/linked-service.cjs',path.join(res,'linked-service.cjs'))
 const index=[]
 for(const id of [...desktop,...tokens]){
  const item=JSON.parse(fs.readFileSync(path.join(dir,id+'.json')))
  assert(item.id===id,'wrong plugin')
  const data=fs.readFileSync(path.join(dir,id+'-plugin.zip'))
  const m=unpack(data,item,null)
  assert(JSON.stringify(item.permissions)===JSON.stringify(m.permissions),'permissions differ')
  cp(path.join(dir,id+'-plugin.zip'),path.join(res,'packages',id+'-plugin.zip'))
  index.push({...item,builtin:false,notes:'随本次构建提供的离线候选版本'})
 }
 fs.writeFileSync(path.join(res,'catalog.json'),JSON.stringify(index,null,2))
}
if(require.main===module){
 const [id,dir]=process.argv.slice(2)
 assert(dir,'missing candidate directory')
 if(id==='harness-desk')bundle(dir);else build(id,dir)
}
module.exports={validate,unpack,validPath,digest}
