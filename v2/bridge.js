// Injected by the v2 packager, before any application module.
(() => {
  const embedded = window.parent !== window
  const native = window.__TAURI__
  const callbacks = new Map()
  const listeners = new Map()
  function emit(event,value) {
    if(event==='theme')document.documentElement.dataset.theme=value||'system'
    if(event==='focus' && value) {
      emit('project',{...value,agent:value.agent||value.provider,fromPet:!!value.provider})
    }
    if(event==='project'&&typeof value==='string') {
      if(!value)return
      value={project:value}
    }
    for (const cb of listeners.get(event)||[]) cb(value) }
  function request(type,params) {
    if (!embedded) return native.core.invoke(type==='call'?'tool_call':'tool_route',params)
    return new Promise((resolve,reject)=>{
      const requestId = crypto.randomUUID()
      const timer = setTimeout(()=>{callbacks.delete(requestId);reject(Error('操作超时，请复核任务状态'))},180000)
      callbacks.set(requestId,{resolve,reject,timer})
      window.parent.postMessage({type:'hd:'+type,requestId,...params}, location.protocol+'//tauri.localhost')
    })
  }
  if(embedded)window.addEventListener('message',e=>{
    if (e.source!==window.parent || !['https://tauri.localhost','http://tauri.localhost','tauri://localhost'].includes(e.origin))return
    const m=e.data||{}
    if(m.type==='hd:event')return emit(m.event,m.value)
    if(m.type!=='hd:reply')return
    const cb=callbacks.get(m.requestId)
    if (!cb)return
    callbacks.delete(m.requestId)
    clearTimeout(cb.timer)
    if(m.error)cb.reject(Error(m.error))
    else cb.resolve(m.value)
  })
  else native.event.listen('hd-plugin',e=>emit(e.payload.event,e.payload.value))
  window.desk=Object.freeze({
    ...(!embedded?{
      previewImport:()=>native.core.invoke('hd_import_preview'),
      importLegacy:ids=>native.core.invoke('hd_import',{ids}),
    }:{}),
    invoke:(method,...args)=>request('call',{method,args}),
    ...(embedded?{linked:(action,data)=>request('route',{kind:'linked.'+action,data}),route:(kind,data)=>request('route',{kind,data})}:{}),
    on(event,handler){
      if(!listeners.has(event))listeners.set(event,new Set())
      const list=listeners.get(event)
      list.add(handler)
      return ()=>list.delete(handler)
    }
  })
  window.addEventListener('DOMContentLoaded',()=>{
    const width=Number(document.querySelector('meta[name=hd-split]')?.content)
    if(!width)return
    const key='hd2.split.'+location.pathname
    const grip=document.createElement('div')
    grip.tabIndex=0
    grip.setAttribute('role','separator')
    grip.setAttribute('aria-label','调整侧栏宽度')
    grip.setAttribute('aria-orientation','vertical')
    grip.style.cssText='position:fixed;top:0;bottom:0;width:6px;cursor:col-resize;z-index:10;touch-action:none'
    const resize=value=>{
      const w=Math.max(215,Math.min(innerWidth*.45,Math.round(value)))
      document.documentElement.style.setProperty('--split',w+'px')
      grip.setAttribute('aria-valuenow',w)
      grip.style.left=(w-3)+'px'
      localStorage.setItem(key,String(w))
    }
    document.body.append(grip)
    resize(Number(localStorage.getItem(key))||width)
    grip.onpointerdown=e=>grip.setPointerCapture(e.pointerId)
    grip.onpointermove=e=>{if(grip.hasPointerCapture(e.pointerId))resize(e.clientX)}
    grip.onkeydown=e=>{if(['ArrowLeft','ArrowRight'].includes(e.key))resize(Number(localStorage.getItem(key))+(e.key==='ArrowLeft'?-12:12))}
  })
})()
