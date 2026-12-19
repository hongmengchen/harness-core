'use strict'
// Exercise actual packaged views and the candidate Go worker. Only the Tauri
// message transport is simulated. All requests are fulfilled from the ZIP.
const {join,resolve,extname,sep}=require('node:path')
const {existsSync}=require('node:fs')
const assert=require('node:assert/strict')
const types={'.css':'text/css','.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.svg':'image/svg+xml','.png':'image/png'}
exports.check=async function check(box,peer){
 const {chromium}=require(require.resolve('playwright-core',{paths:[resolve(__dirname,'../../harness-desk/v2-ui')]}))
 const executablePath=[process.env.HD_TEST_CHROMIUM,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(f=>f&&existsSync(f))
 assert.ok(executablePath,'missing browser')
 const browser=await chromium.launch({executablePath,headless:true,args:['--disable-background-networking','--disable-sync','--disable-component-update']})
 try{
 for(const embedded of [false,true]){
 const page=await browser.newPage({serviceWorkers:'block'})
 const errors=[]
 const ui=join(box.root,'ui')
 page.on('pageerror',e=>errors.push(e.message))
 await page.route('**/*',r=>{
   const url=new URL(r.request().url())
   if(!['https://tauri.localhost','https://asset.localhost'].includes(url.origin))return r.abort()
   if(url.pathname==='/host')return r.fulfill({contentType:'text/html',body:'<iframe sandbox="allow-scripts allow-same-origin" width="1100" height="740" src="https://asset.localhost/ui/index.html"></iframe>'})
   const file=resolve(ui,decodeURIComponent(url.pathname.slice('/ui/'.length)))
   if(!file.startsWith(ui+sep)||!existsSync(file))return r.abort()
   return r.fulfill({path:file,contentType:types[extname(file)]})
 })
 let queue=Promise.resolve()
 await page.exposeFunction('callHost',(method,args)=>{
   assert.ok(['LoadSettings','GetStats','Scan','GetHistory','Inventory','OwnedBinding','ResolveSession'].includes(method),method)
   queue=queue.then(()=>peer.call(method,...args))
   return queue
 })
 await page.addInitScript(()=>{
   if (location.origin!=='https://tauri.localhost')return
   window.__TAURI_INTERNALS__={}
   window.__TAURI__={core:{invoke:(_,{method,args})=>window.callHost(method,args)},event:{listen:()=>{}}}
   window.addEventListener('message',async e=>{
     if(e.origin!=='https://asset.localhost'||e.data.type!=='hd:call')return
     const {requestId,method,args}=e.data
     const value=await window.callHost(method,args)
     e.source.postMessage({type:'hd:reply',requestId,value},e.origin)
   })
 })
 await page.goto('https://tauri.localhost/'+(embedded?'host':'ui/index.html'))
 const scope=embedded?page.frameLocator('iframe'):page
 await scope.locator('#period').selectOption('0',{timeout:6000})
 const row=scope.locator('#ranking button[title="review"]')
 await row.click({timeout:8000})
 assert.equal(await scope.locator('#skills').textContent(),'1')
 assert.deepEqual(errors,[])
 await queue
 await page.close()
 }
 }finally{await browser.close()}
}
