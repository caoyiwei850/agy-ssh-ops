import {test} from 'node:test'
import assert from 'node:assert/strict'
import {JSDOM} from 'jsdom'
import {mount} from '../src/native/mount.mjs'
function setup(){
 const {window:w}=new JSDOM('<aside><a href="/customizations">Plugins</a><a href="/powertools">Powertools</a></aside>')
 const side=w.document.querySelector('aside')
 side.getBoundingClientRect=()=>({left:0,width:200,height:760,right:200})
 return [w,...side.children]
}
test('no compatible anchor or duplicate anchors: no change',()=>{
 const [w,a]=setup()
 a.after(a.cloneNode(true))
 assert.equal(mount(w,()=>{}),null)
 w.document.body.replaceChildren()
 assert.equal(mount(w,()=>{}),null)
})
test('one mount, switch, resume and cleanup',()=>{
 const [w,a,b]=setup()
 const api=mount(w,()=>()=>{})
 assert.equal(api,mount(w,()=>{}))
 api.button.click()
 const host=api.node.host
 b.addEventListener('click',e=>e.preventDefault())
 b.click();assert.equal(host.style.display,'none')
 api.button.click();assert.equal(api.node.host,host);assert.equal(host.style.display,'block')
 api.dispose();assert.ok(!host.isConnected)
})
test('render error leaves original click available',()=>{
 const [w,a]=setup()
 const api=mount(w,()=>{throw Error('mock')})
 api.button.click();assert.equal(api.button.isConnected,false)
 let passed=false
 a.onclick=e=>{passed=!e.defaultPrevented;e.preventDefault()}
 a.click();assert.ok(passed);assert.equal(w.document.body.children.length,1)
})
test('theme follows host, escape hides, original handler restored',async()=>{
 const [w,a]=setup()
 const api=mount(w,()=>()=>{})
 api.button.click()
 for(const theme of ['dark','light']){
   w.document.documentElement.dataset.theme=theme
   await Promise.resolve()
   assert.equal(api.node.host.style.colorScheme,theme)
 }
 w.document.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape'}))
 assert.equal(api.node.host.style.display,'none')
 api.dispose()
 let passed=false
 a.onclick=e=>{passed=!e.defaultPrevented;e.preventDefault()}
 a.click();assert.ok(passed)
})
test('sidebar rebuild and window disposal',async()=>{
 const [w,a]=setup()
 const api=mount(w,()=>()=>{})
 const side=a.parentElement
 api.button.click()
 side.replaceChildren()
 await Promise.resolve()
 assert.equal(api.node.host.style.display,'none')
 side.append(a)
 await new Promise(resolve=>setTimeout(resolve,0))
 assert.equal(side.querySelectorAll('[data-ssh-ops-workbench]').length,1)
 w.dispatchEvent(new w.Event('pagehide'))
 assert.ok(!api.button.isConnected)
 assert.ok(!api.node.host.isConnected)
})
import {project} from '../src/native/inventory.mjs'
test('summary omits sensitive and unrecognized fields',()=>{
 const record={groupId:'a',name:'demo',host:'example',username:'test',credentialId:'test',proxyJump:['a']}
 const d={name:'ssh_ops_profiles',version:1,tables:{profiles:{p:record},groups:{a:{name:'group'}}}}
 assert.deepEqual(project(d),[{name:'demo',group:'group'}])
 assert.throws(()=>project({...d,version:2}))
 assert.throws(()=>project({...d,tables:{}}))
})
