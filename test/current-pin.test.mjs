import test from 'node:test'
import assert from 'node:assert/strict'
import {conversationFromPages,currentPin} from '../src/mcp/current-conversation.js'

const a='11111111-2222-4333-8444-555555555555'
const b='22222222-2222-4333-8444-555555555555'
const page=id=>({type:'page',title:'Project - Antigravity',url:'http://127.0.0.1:12345/c/'+id+'?tab=2'})
test('only unique visible chat route supplies a pin target',()=>{
  assert.equal(conversationFromPages([page(a)]),a)
  assert.equal(conversationFromPages([page(a),page(b)]),null)
  assert.equal(conversationFromPages([{...page(a),url:'http://127.0.0.1:12345/'}]),null)
  assert.equal(conversationFromPages([{...page(b),type:'iframe'}]),null)
})
test('pin toggles only current conversation and rejects stale window or pin',async()=>{
  let active=a
  const pins=new Map([[b,'other']])
  const service={pinnedTarget:id=>pins.get(id),selectConnection:({conversationId,connectionId})=>{
    assert.ok(conversationId)
    pins.set(conversationId,connectionId)
    return {ok:true}
  }}
  const click=expected=>currentPin(service,{method:'toggleCurrentPin',args:{conversationId:a,connectionId:'server',expected}},async()=>active)
  assert.ok((await click(null)).ok)
  assert.equal(pins.get(a),'server')
  assert.equal((await click(null)).ok,false)
  active=b
  assert.equal((await click('server')).ok,false)
  active=null
  assert.equal((await click('server')).ok,false)
  active=a
  assert.ok((await click('server')).ok)
  assert.equal(pins.get(a),null)
  assert.equal(pins.get(b),'other')
})
