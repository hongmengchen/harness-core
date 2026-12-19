'use strict'
// Desktop and CLI clients use the same elected per-user worker. Only the
// official, packaged Git and Sessions services are allowed through this bridge.
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { createInterface } = require('node:readline')
let registered
exports.load = root => {
  require(path.join(root,'v2/service.cjs'))
  if (!registered || registered.root !== root) throw Error('服务入口无效')
  return registered
}
exports.run = opts => {
  registered = opts
  if (require.main?.filename === path.join(opts.root,'v2/service.cjs')) {
    serve(opts.root).catch(() => { process.exitCode = 1; process.stdin.destroy() })
  }
}
async function serve(root) {
  const manifest = require(path.join(root,'plugin.json'))
  if (manifest.protocol !== 2) throw Error('protocol mismatch')
  const send = obj => process.stdout.write(JSON.stringify(obj)+'\n')
  const pending = new Map()
  let ended = false
  const peer = await require('../runtime/service.cjs').connect({
    manifest,root,worker:path.join(root,'runtime/worker.cjs'),
    event:(event,value)=>send({event,value}),
    failed:()=>process.exit(1),
    native:(action,value)=>new Promise((resolve,reject)=>{
      const id=randomUUID()
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('确认超时'))},120000)
      pending.set(id,{resolve,reject,timer})
      send({id,action,value})
    })
  })
  const lines = createInterface({input:process.stdin,crlfDelay:Infinity})
  lines.on('close',()=>{
    ended=true
    for(const item of pending.values()){clearTimeout(item.timer);item.reject(Error('已断开'))}
    pending.clear()
    peer.close()
  })
  lines.on('line',async line=>{
    let id
    try{
      const msg=JSON.parse(line)
      id=msg.id
      if(typeof id!=='string'||msg.protocol!==2)throw Error('请求版本无效')
      if(!msg.method){
        const job=pending.get(id)
        if(!job)return
        pending.delete(id);clearTimeout(job.timer)
        return msg.error ? job.reject(Error(msg.error)) : job.resolve(msg.value)
      }
      if(msg.method==='$hello')return send({id,value:{protocol:2,id:manifest.id}})
      if(!manifest.methods.includes(msg.method)&&msg.method!=='$status')throw Error('未授权的方法')
      const value=await peer.call(msg.method,...msg.args)
      if(!ended)send({id,value:value??null})
    }catch(e){if(!ended)send({id,error:e.message})}
  })
}
