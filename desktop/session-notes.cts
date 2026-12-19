// Only the public, data-only method registry crosses a process boundary.
export interface Method<Args extends unknown[], Result> { args: Args; result: Result }
export type Invoke<M extends { [K in keyof M]: Method<unknown[],unknown> }> =
  <K extends keyof M & string>(method:K,...args:M[K]['args'])=>Promise<M[K]['result']>

export interface SessionCalls {
  'session.reminder':Method<[provider:string,id:string],{count:number;revision?:string}|null>
  'session.announced':Method<[provider:string,id:string,revision:string],unknown>
}
export interface TerminalOutput { id:string; data:string; seq:number }

interface SessionPlugin {
  manifest:{methods?:string[]}
  service?:{call:Invoke<SessionCalls>}
}

// Resolve for each notification, including after the plugin has been upgraded.
// Validate the reply of independently versioned plugins. Pass no note body to the host.
export function sessionNotes(resolve:()=>SessionPlugin | undefined) {
  return {
    async reminder(provider:string,id:string) {
      const plugin=resolve()
      if(!plugin?.manifest.methods?.includes('session.reminder')) return null
      const note=await plugin.service?.call('session.reminder',provider,id)
      if(!note || !Number.isSafeInteger(note.count) || note.count<0) return null
      if(note.count>0)return {count:note.count}
      return typeof note.revision==='string' && note.revision ? {count:0,revision:note.revision} : null
    },
    async announced(provider:string,id:string,revision:string) {
      const plugin=resolve()
      if(plugin?.manifest.methods?.includes('session.announced'))
        await plugin.service?.call('session.announced',provider,id,revision)
    }
  }
}
