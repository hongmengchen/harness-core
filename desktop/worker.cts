import type {Socket} from 'node:net'
type Handler=(native:(action:string,value:unknown)=>Promise<unknown>,...args:unknown[])=>unknown
type Envelope={id:string;method?:string;args?:unknown[];protocol?:number;value?:unknown;error?:string}
// A per-user named pipe elects one owner even when both entry points start together.
import * as net from 'node:net'
const path = require('node:path')
import * as readline from 'node:readline'
const { randomUUID } = require('node:crypto')
const [pipe, root, dir, cache, legacy] = process.argv.slice(2)
delete process.env.ELECTRON_RUN_AS_NODE
const manifest = require(path.join(root, 'plugin.json'))
const protocol=manifest.protocol===2?2:1
const methods = new Map<string,Handler>()
const clients = new Set<Socket>()
const dialogs = new Map<string,{socket:Socket;resolve:(value:unknown)=>void;reject:(err:Error)=>void}>()
let busy:(()=>boolean)|undefined, ready:Promise<(()=>boolean)|undefined>, active = 0, serial:Promise<unknown> = Promise.resolve()
const send = (socket:Socket, data:unknown) => {
  if (!socket.destroyed) socket.write(JSON.stringify(data) + '\n')
}
function emit(event:string, value:unknown) {
  for (const socket of clients) send(socket, {event, value})
}
function native(socket:Socket, action:string, value:unknown) {
  if (socket.destroyed) return Promise.reject(new Error('窗口已关闭'))
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    dialogs.set(id, {socket, resolve, reject})
    send(socket, {id, action, value})
  })
}
async function receive(socket:Socket, message:Envelope) {
  const {id, method, args=[]} = message
  if (message.protocol !== undefined && message.protocol !== protocol) return socket.destroy()
  if (!method) {
    const item = dialogs.get(id)
    if (item?.socket !== socket) return
    dialogs.delete(id)
    if (message.error) item.reject(new Error(message.error))
    else item.resolve(message.value)
    return
  }
  active++
  try {
    await ready
    if (method === '$hello') {
      send(socket, {id, value:manifest.version})
      return
    }
    if (method === '$status') {
      send(socket, {id,value:{clients:clients.size, busy:active>1||!!busy?.(), protocol}})
      return
    }
    if (!methods.has(method) || !manifest.methods.includes(method)) throw new Error('未授权的方法')
    const run = () => methods.get(method)!(native.bind(null, socket), ...args)
    let result
    const serialMethods = manifest.contributes?.serial ?? (manifest.methods.includes('sync') || ['mode'])
    if (serialMethods===true || serialMethods.includes(method)) {
      result = serial.then(run)
      serial = result.catch(() => {})
    } else result = run()
    send(socket, {id, value:await result})
  } catch (err) { send(socket, {id, error:err instanceof Error ? err.message : String(err)}) }
  finally { active-- }
}
const server = net.createServer(socket => {
  clients.add(socket)
  socket.on('error', () => socket.destroy())
  socket.on('close', () => {
    clients.delete(socket)
    if (!clients.size) setTimeout(() => {
      if (!clients.size && !active && !busy?.()) process.exit()
    }, 350).unref()
    for (const [id,item] of dialogs) {
      if (item.socket !== socket) continue
      dialogs.delete(id)
      item.reject(new Error('窗口已关闭'))
    }
  })
  readline.createInterface({input:socket}).on('error',()=>socket.destroy()).on('line', line => {
    try { receive(socket, JSON.parse(line)) } catch { socket.destroy() }
  })
})
server.on('error', () => process.exit(1))
server.listen(pipe, () => {
  const backend = protocol===2 ? require(path.join(root,'v2/server.cjs')).load(root) : require(path.join(root, manifest.backend))
  ready = backend.start({dir, cache, legacy, emit, handle:(key:string, fn:Handler) => methods.set(key,fn)})
  ready.then(isBusy => { busy = isBusy }, () => {})
  setInterval(() => {
    if (!clients.size) setTimeout(() => {
      if (!clients.size && !active && !busy?.()) process.exit()
    }, 350).unref()
  }, 2500)
})
