import assert from 'node:assert/strict'

export type Entry = { runtime: 'native' | 'node'; file: string; args?: string[] }
export interface ManifestV2 {
 protocol: 2
 id: string
 name: string
 version: string
 minDeskVersion?: string
 platforms: string[]
 engines: { harnessDesk: string }
 entries: { gui?: string; service?: Entry; cli?: Entry; tui?: Entry }
 methods: string[]
 permissions: string[]
 contributes?: Record<string, unknown>
}
export type RequestV2 = { protocol: 2; id: string; method: string; args: unknown[] }
export type ReplyV2 = { id: string; value: unknown } | { id: string; error: string }
export type EventV2 = { event: string; value: unknown }

export function validPath(p: unknown): p is string{
 return typeof p==='string'&&p.length>0&&!/[\\:\0]/.test(p)&&p.split('/').every(x=>x&&x!=='.'&&x!=='..'&&!/[ .]$/.test(x)&&!/^(con|prn|nul|aux|com\d|lpt\d)(\.|$)/i.test(x))
}
export function validate(m: ManifestV2, has: (file: string) => boolean): ManifestV2{
 assert(m.protocol===2 && /^[a-z][a-z0-9-]{0,62}$/.test(m.id)&&m.name,'identity or protocol')
 assert(/^\d+\.\d+\.\d+(-[0-9a-z.-]+)?$/.test(m.version)&&m.engines?.harnessDesk==='^2.0.0'&&m.platforms?.includes('win32-x64'),'version or platform')
 if(m.minDeskVersion!==undefined) assert(typeof m.minDeskVersion==='string'&&/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(m.minDeskVersion),'invalid minimum Desk version')
 assert(Array.isArray(m.permissions)&&m.permissions.every(x=>typeof x==='string'&&x.length>0)&&Array.isArray(m.methods)&&new Set(m.methods).size===m.methods.length&&!m.methods.some(x=>typeof x!=='string'||!x||x.startsWith('$')),'invalid permissions or methods')
 assert(Object.keys(m.entries).length,'empty entries')
 for(const [k,e] of Object.entries(m.entries)){
   assert(['gui','service','cli','tui'].includes(k),'entry kind')
   const file = typeof e === 'string' ? e : e.file
   assert(validPath(file)&&has(file),'missing or unsafe entry '+file)
   if(k==='gui')assert(typeof e==='string' && file==='ui/index.html','gui entry')
   else assert(typeof e!=='string' && (e.runtime==='native'&&file.endsWith('.exe')||e.runtime==='node'&&file.endsWith('.cjs'))&&(!e.args||Array.isArray(e.args)&&e.args.every(x=>typeof x==='string')),'invalid runtime')
 }
 return m
}
