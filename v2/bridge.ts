type Pending = { resolve: (value: unknown) => void; reject: (error: unknown) => void; timer: number }
type Native = {
  core: { invoke: (cmd: string, args?: object) => Promise<unknown> }
  event: {
    listen: (name: string, fn: (event: { payload: { event: string; value: unknown } }) => void) => Promise<unknown>
  }
}
type Handler = (value: unknown) => void
// Injected by the v2 packager, before any application module.
;(() => {
  const embedded = window.parent !== window
  const native = (window as Window & { __TAURI__?: Native }).__TAURI__!
  const callbacks = new Map<string, Pending>()
  const listeners = new Map<string, Set<Handler>>()
  let visibility: boolean | undefined
  function emit(event: string, value: unknown) {
    if (event === 'visibility' && typeof value === 'boolean') visibility = value
    if (event === 'theme')
      document.documentElement.dataset.theme = value === 'dark' || value === 'light' ? value : 'system'
    if (event === 'focus' && value && typeof value === 'object') {
      const data = value as Record<string, unknown>
      emit('project', { ...data, agent: data.agent || data.provider, fromPet: !!data.provider })
    }
    if (event === 'project' && typeof value === 'string') {
      if (!value) return
      value = { project: value }
    }
    for (const cb of listeners.get(event) || []) cb(value)
  }
  function request(type: 'call' | 'route', params: Record<string, unknown>) {
    if (!embedded) return native.core.invoke(type === 'call' ? 'tool_call' : 'tool_route', params)
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID()
      const timer = window.setTimeout(() => {
        callbacks.delete(requestId)
        reject(Error('操作超时，请复核任务状态'))
      }, 180000)
      callbacks.set(requestId, { resolve, reject, timer })
      window.parent.postMessage(
        { type: 'hd:' + type, requestId, ...params },
        location.protocol + '//tauri.localhost',
      )
    })
  }
  if (embedded)
    window.addEventListener('message', (e) => {
      if (
        e.source !== window.parent ||
        !['https://tauri.localhost', 'http://tauri.localhost', 'tauri://localhost'].includes(e.origin)
      )
        return
      const m = e.data || {}
      if (m.type === 'hd:event') return emit(m.event, m.value)
      if (m.type !== 'hd:reply') return
      const cb = callbacks.get(m.requestId)
      if (!cb) return
      callbacks.delete(m.requestId)
      clearTimeout(cb.timer)
      if (m.error) cb.reject(Error(m.error))
      else cb.resolve(m.value)
    })
  else native.event.listen('hd-plugin', (e) => emit(e.payload.event, e.payload.value))
  Object.assign(window, {
    desk: Object.freeze({
      ...(!embedded
        ? {
            previewImport: () => native.core.invoke('hd_import_preview'),
            importLegacy: (ids: string[]) => native.core.invoke('hd_import', { ids }),
          }
        : {}),
      invoke: (method: string, ...args: unknown[]) => request('call', { method, args }),
      ...(embedded
        ? {
            linked: (action: string, data: unknown) => request('route', { kind: 'linked.' + action, data }),
            route: (kind: string, data: unknown) => request('route', { kind, data }),
          }
        : {}),
      on(event: string, handler: Handler) {
        if (!listeners.has(event)) listeners.set(event, new Set())
        const list = listeners.get(event)!
        list.add(handler)
        // iframe load can finish before a lazy module subscribes.
        if (event === 'visibility' && visibility !== undefined) handler(visibility)
        return () => list.delete(handler)
      },
    }),
  })
  window.addEventListener('DOMContentLoaded', () => {
    const width = Number(document.querySelector<HTMLMetaElement>('meta[name=hd-split]')?.content)
    if (!width) return
    const key = 'hd2.split.' + location.pathname
    const grip = document.createElement('div')
    grip.tabIndex = 0
    grip.setAttribute('role', 'separator')
    grip.setAttribute('aria-label', '调整侧栏宽度')
    grip.setAttribute('aria-orientation', 'vertical')
    grip.style.cssText = 'position:fixed;top:0;bottom:0;width:6px;cursor:col-resize;z-index:10;touch-action:none'
    const resize = (value: number) => {
      const w = Math.max(215, Math.min(innerWidth * 0.45, Math.round(value)))
      document.documentElement.style.setProperty('--split', w + 'px')
      grip.setAttribute('aria-valuenow', String(w))
      grip.style.left = w - 3 + 'px'
      localStorage.setItem(key, String(w))
    }
    document.body.append(grip)
    resize(Number(localStorage.getItem(key)) || width)
    grip.onpointerdown = (e) => grip.setPointerCapture(e.pointerId)
    grip.onpointermove = (e) => {
      if (grip.hasPointerCapture(e.pointerId)) resize(e.clientX)
    }
    grip.onkeydown = (e) => {
      if (['ArrowLeft', 'ArrowRight'].includes(e.key))
        resize(Number(localStorage.getItem(key)) + (e.key === 'ArrowLeft' ? -12 : 12))
    }
  })
})()
