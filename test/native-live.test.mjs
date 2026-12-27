import test from 'node:test'
import assert from 'node:assert/strict'
import {JSDOM} from 'jsdom'
import {build} from 'esbuild'

test('live preview drops stale rows and recovers without remounting host', async t=>{
  const {window:w}=new JSDOM('<aside><a href="/customizations">Plugins</a></aside>',{runScripts:'outside-only',pretendToBeVisual:true})
  t.after(()=>w.close())
  w.document.querySelector('aside').getBoundingClientRect=()=>({left:0,width:200,height:760,right:200})
  const bundle=await build({entryPoints:[new URL('../src/native/entry.jsx',import.meta.url).pathname],bundle:true,write:false,format:'iife',globalName:'workbench',define:{'process.env.NODE_ENV':'"production"','__SSH_OPS_VERSION__':'"0.2.0"'}})
  const start=w.eval(bundle.outputFiles[0].text+'\nworkbench.start')
  const rows=[{name:'example',group:null,reusable:false}]
  await start('pool',rows)
  const api=w[Symbol.for('agy.ssh.ops.workbench')]
  api.button.click()
  const text=()=>api.node.querySelector('main').textContent
  assert.match(text(),/暂无可复用/)
  api.refresh([{...rows[0],reusable:true}])
  assert.match(text(),/有可复用/)
  api.refresh(null)
  assert.match(text(),/暂不可用/)
  assert.doesNotMatch(text(),/example/)
  api.refresh(rows)
  assert.match(text(),/暂无可复用/)
  api.dispose()
})
