'use strict'
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const {unpack,digest}=require('./pack.cjs')
const root=path.resolve(__dirname,'../..')
const candidate=path.join(root,'candidate')
const desk='harness-desk'
const stage=id=>path.join(root,id,'src-tauri/generated/resources')
const read=file=>JSON.parse(fs.readFileSync(file))
const hashes=[]
function record(f){
 const bytes=fs.readFileSync(f)
 assert.ok(bytes.length>0)
 hashes.push(digest(bytes)+'  '+path.basename(f))
 return bytes
}
function compare(a,b){
 const files=d=>fs.readdirSync(d,{recursive:true}).filter(f=>fs.statSync(path.join(d,f)).isFile()).sort()
 const names=files(a)
 assert.deepEqual(files(b),names)
 for(const f of names)assert.equal(digest(fs.readFileSync(path.join(a,f))),digest(fs.readFileSync(path.join(b,f))),f)
}
assert.equal(record(path.join(candidate,'hmck.exe')).subarray(0,2).toString(),'MZ')
const catalog=read(path.join(stage(desk),'catalog.json'))
assert.equal(catalog.length,6)
const apps=new Set([desk])
for(const entry of catalog){
 const {id}=entry
 const meta=read(path.join(candidate,id+'.json'))
 const data=record(path.join(candidate,id+'-plugin.zip'))
 assert.equal(entry.sha256,meta.sha256)
 const m=unpack(data,entry)
 assert.deepEqual(m,read(path.join(root,id,'v2/plugin.json')))
 if(entry.builtin){
   apps.add(id)
   const installed=path.join(stage(desk),'plugins',id)
   compare(path.join(stage(id),'plugins',id),installed)
   compare(path.join(root,id,'v2/out/package'),installed)
   compare(path.join(root,id,'src-tauri/generated/web'),path.join(installed,'ui'))
 }else assert.equal(digest(fs.readFileSync(path.join(stage(desk),'packages',id+'-plugin.zip'))),entry.sha256)
}
assert.equal(apps.size,1)
const identifiers=new Set(),revisions=new Set()
for(const id of apps){
 const config=read(path.join(root,id,'src-tauri/tauri.conf.json'))
 const updater=config.plugins?.updater
 assert.ok(typeof updater?.pubkey==='string'&&updater.pubkey.length>40,'Tauri updater public key is required')
 assert.ok(Array.isArray(updater.endpoints)&&updater.endpoints.length===1,'Tauri updater requires one static endpoint')
 assert.match(updater.endpoints[0],/^https:\/\/github\.com\/hongmengchen\/[a-z0-9-]+\/releases\/latest\/download\/latest\.json$/,'Updater endpoint must use the official GitHub latest manifest')
 assert.equal(config.bundle.createUpdaterArtifacts,true,'Release builds must create signed updater artifacts')
 assert.equal(config.bundle.windows.nsis.installMode,'currentUser')
 assert.ok(config.identifier.includes('.v2.'))
 identifiers.add(config.identifier)
 assert.equal(config.version,id===desk?read(path.join(root,id,'v2-ui/package.json')).version:read(path.join(root,id,'v2/plugin.json')).version)
 const lock=fs.readFileSync(path.join(root,id,'src-tauri/Cargo.lock'),'utf8')
 const pin=/name = "harness-desktop"\s+version = "[^"]+"\s+source = "git\+https:\/\/github.com\/hongmengchen\/harness-core\.git\?rev=([a-f0-9]{40})#\1"/.exec(lock)
 assert(pin,'Core must be pinned to an immutable revision')
 revisions.add(pin[1])
 const f=path.resolve(process.argv[2],config.productName+'_'+config.version+'_x64-setup.exe')
 assert.equal(record(f).subarray(0,2).toString(),'MZ')
}
assert.equal(identifiers.size,4)
assert.ok(revisions.size>=1,'Expected four distinct application identities and immutable Core revisions')
fs.writeFileSync(path.join(candidate,'SHA256SUMS'),hashes.sort().join('\n')+'\n')
console.log('Validated staging trees, Core revisions:',[...revisions].join(','),'and hashed',hashes.length,'candidate files')
