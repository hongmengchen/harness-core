const test=require('node:test')
const assert=require('node:assert/strict')
const {sessionNotes}=require('../dist/session-notes.cjs')
test('re-resolves plugins, rejects invalid counts, strips private fields',async()=>{
  let tool
  const api=sessionNotes(()=>tool)
  assert.equal(await api.reminder('codex','id'),null)
  tool={manifest:{methods:['session.reminder']},service:{call:()=>({count:2,body:'private'})}}
  assert.deepEqual(await api.reminder('codex','id'),{count:2})
  tool.service.call=()=>({count:-5})
  assert.equal(await api.reminder('codex','id'),null)
  tool.service.call=()=>({count:0,revision:'r1',body:'private'})
  assert.deepEqual(await api.reminder('codex','id'),{count:0,revision:'r1'})
})
