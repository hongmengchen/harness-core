import type {Socket} from 'node:net'
type Pending={resolve:(v:unknown)=>void;reject:(err:Error)=>void}
interface Options {
  root:string; manifest:{version:string;protocol?:number;id?:string}; dir:string; cache:string; legacy:string; worker:string
  native:(name:string,value:unknown)=>unknown
  event:(name:string,value:unknown)=>void
  failed:(message:string)=>void
}
const fs = require('node:fs')
const path = require('node:path')
import * as net from 'node:net'
import * as readline from 'node:readline'
const {spawn} = require('node:child_process')
const {randomUUID} = require('node:crypto')
const {setTimeout: delay} = require('node:timers/promises')

function openPipe(pipe:string):Promise<Socket> {
  return new Promise((resolve,reject) => {
    const client = net.connect(pipe)
    client.once('connect',() => resolve(client))
    client.once('error',reject)
  })
}

export async function connect(options:Options, retries=2):Promise<{call:(method:string,...args:unknown[])=>Promise<unknown>;close:()=>void;pending:Map<string,Pending>}> {
  const {root, manifest, worker, native, event, failed}=options
  let {dir,cache,legacy}=options
  const protocol=manifest.protocol===2?2:1
  if(protocol===2){
    const base=process.env.HMCK_V2_ROOT||path.join(require('node:os').homedir(),'.config','hmck','v2')
    if(!manifest.id||!['git-branch-manager','harness-sessions'].includes(manifest.id))throw Error('无效的服务标识')
    dir=path.join(base,manifest.id)
    cache=path.join(dir,'runtime')
    legacy=path.join(dir,'no-legacy','settings.json')
  }
  fs.mkdirSync(cache,{recursive:true})
  const key = path.join(cache,'endpoint')
  try { fs.writeFileSync(key, randomUUID(), {flag:'wx', mode:0o600}) }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  const token = fs.readFileSync(key,'utf8')
  if (!/^[a-f0-9-]{36}$/.test(token)) throw new Error('后台服务标识无效')
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\hmck-' + token : path.join(cache,'worker.sock')
  let socket: Socket | undefined
  for (let i=0; i<60; i++) {
    try { socket = await openPipe(pipe); break }
    catch {
      if (i===0) {
        const child = spawn(process.execPath,[worker,pipe,root,dir,cache,legacy],{
          env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,detached:true,stdio:'ignore'
        })
        child.on('error',() => {})
        child.unref()
      }
      await delay(100)
    }
  }
  if (!socket) throw new Error('无法连接后台服务，请重试')
  const client:Socket=socket
  const pending = new Map<string,Pending>()
  let closed = false, connected=false
  function send(data:unknown) { if (!client.destroyed) client.write(JSON.stringify(data)+'\n') }
  client.on('error',() => client.destroy())
  client.on('close',() => {
    for(const item of pending.values()) item.reject(new Error('后台服务已退出'))
    pending.clear()
    if (connected && !closed) failed('后台服务已退出')
  })
  readline.createInterface({input:client}).on('error',()=>client.destroy()).on('line', async line => {
    try {
      const msg = JSON.parse(line)
      if (msg.action) {
        try { send({id:msg.id,value:await native(msg.action,msg.value)}) }
        catch (err) { send({id:msg.id,error:err instanceof Error ? err.message : String(err)}) }
      } else if (msg.event) event(msg.event,msg.value)
      else {
        const item = pending.get(msg.id)
        if (!item) return
        pending.delete(msg.id)
        if (msg.error) item.reject(new Error(msg.error))
        else item.resolve(msg.value)
      }
    } catch { client.destroy() }
  })
  function call(method:string,...args:unknown[]) {
    if (closed || client.destroyed) return Promise.reject(new Error('服务已停止'))
    return new Promise((resolve,reject) => {
      const id=randomUUID()
      pending.set(id,{resolve,reject})
      send({id,method,args,protocol})
    })
  }
  function close() { closed=true; client.destroy() }
  // A worker can exit between a successful pipe connection and its handshake.
  // Retry only the handshake. Never replay caller operations.
  let version
  try {
    const timer=setTimeout(()=>client.destroy(),15000)
    try{ version=await call('$hello') }finally{ clearTimeout(timer) }
  }
  catch(err) {
    close()
    if (!retries) throw err
    await delay(100)
    return connect(options,retries-1)
  }
  if (version!==manifest.version) {
    close()
    throw new Error('另一窗口正在使用不同版本，请退出该工具后重试')
  }
  connected=true
  return {call, close, pending}
}
