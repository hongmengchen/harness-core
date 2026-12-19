// Test the fresh disposable runner profile only. No user text is collected.
import assert from 'node:assert/strict'
import {setTimeout as sleep} from 'node:timers/promises'
const [id, port] = process.argv.slice(2)
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.env.GITHUB_REPOSITORY, 'hongmengchen/harness-core')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.ok(/^\d{4,5}$/.test(port))
const checks = {
  'harness-desk': "document.querySelectorAll('nav .tools button').length >= 4 && !!document.querySelector('nav button[title=\"Skill Stats\"]')",
  'harness-sessions': "!!document.querySelector('section.harness-history .harness-heading')",
  'git-branch-manager': "!!document.querySelector('.repo-search') && !!document.querySelector('.repo-nav')",
  'skill-stats': "!!document.querySelector('#period') && /^\\d+$/.test(document.querySelector('#skills')?.textContent)"
}
assert(Object.hasOwn(checks,id))
const base = '127.0.0.1:' + port
const abort = setTimeout(() => { console.error(id, 'UI timeout'); process.exit(1) }, 25000)
let state = 'waiting for page'
for (let attempt=0;attempt<32;attempt++) {
  await sleep(500)
  const res = await fetch('http://'+base+'/json/list',{redirect:'error'}).catch(()=>null)
  if (!res?.ok) continue
  state = 'waiting for Tauri origin'
  const target = (await res.json()).find(t=>t.type==='page' && /^https?:\/\/tauri\.localhost\//.test(t.url))
  if (!target) continue
  const ws = new URL(target.webSocketDebuggerUrl)
  assert.equal(ws.host,base)
  assert.equal(ws.protocol,'ws:')
  assert(ws.pathname.startsWith('/devtools/page/'))
  const socket = new WebSocket(ws)
  const ok = await new Promise((resolve,reject)=>{
    socket.onopen=()=>socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',
      params:{expression:'Boolean(window.__TAURI__?.core && ('+checks[id]+'))',returnByValue:true}}))
    socket.onmessage=e=>{
      const r=JSON.parse(e.data)
      if(r.id===1) resolve(r.result?.result?.value === true)
    }
    socket.onerror=()=>reject(Error('WebView test connection failed'))
  })
  socket.close()
  state='waiting for rendered controls and native binding'
  if (ok) { state='ready'; break }
}
clearTimeout(abort)
assert.equal(state,'ready',id+' '+state)
console.log(id,'rendered with native bindings')
