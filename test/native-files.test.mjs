import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync,rmSync,mkdirSync,readdirSync} from 'node:fs'
import {once} from 'node:events'
import ssh2 from 'ssh2'
import {attachSftp} from '../test/test-sftp-server.mjs'
import {createAgySshOpsMcpServer} from '../src/mcp/server.js'
import {serveControl,operation} from '../src/mcp/native-control.js'
import {transferFile} from '../src/client/files/transfer.js'

test('native SFTP uses approved lease, guarded edits and chunked transfers', {timeout:30000},async t=>{
  const dir=mkdtempSync('/tmp/ops-files-')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=dir+'/remote'
  mkdirSync(root+'/docs',{recursive:true})
  writeFileSync(root+'/docs/a.txt','你好')
  const sshd=new ssh2.Server({hostKeys:[readFileSync(new URL('../test/test-sshd-hostkey.pem',import.meta.url))]},peer=>{
    peer.on('authentication',ctx=>ctx.method==='password'&&ctx.password==='fixture'?ctx.accept():ctx.reject())
    peer.on('error',()=>{})
    peer.on('session',accept=>accept().on('sftp',open=>{
      const sftp=open()
      sftp.on('error',()=>{})
      attachSftp(sftp,{root})
    }))
  })
  sshd.listen(0,'127.0.0.1')
  await once(sshd,'listening')
  t.after(()=>sshd.close())
  const {service,dispose}=await createAgySshOpsMcpServer({dataDir:dir})
  t.after(dispose)
  const saved=await service.profileSave({name:'fixture',host:'127.0.0.1',port:sshd.address().port,username:'tester',authKind:'password',groupId:null})
  const {handleAppOnlyTool}=await import('../src/mcp/app-tools.js')
  await handleAppOnlyTool({service,name:'ssh_ops_ui_credential',args:{action:'set',ref:saved.value.credentialRefs.password,value:'fixture'}})
  let allow=true
  t.after(await serveControl(service,dir,async()=>allow))
  const {key}=(await operation(dir,'list')).rows[0]
  const act=action=>operation(dir,{action,key})
  assert.ok((await act('connect')).ok)
  allow=false
  assert.equal((await act('files')).error,'cancelled')
  allow=true
  const {token}=await act('files')
  const rpc=request=>operation(dir,{action:'file',token,request})
  assert.equal((await rpc({op:'list',path:'/../'})).error,'invalid')
  assert.equal((await rpc({op:'list',path:'/'})).value.entries[0].name,'docs')
  const path='/docs/a.txt'
  const {data:expected}=(await rpc({op:'read',path})).value
  const save={op:'save',path,expected,data:Buffer.from('更新').toString('base64')}
  allow=false
  assert.equal((await rpc(save)).error,'cancelled')
  allow=true
  const result=await rpc(save)
  assert.ok(result.ok,JSON.stringify(result))
  assert.equal(readFileSync(root+result.value.backup,'utf8'),'你好')
  assert.equal((await rpc(save)).error,'editor-save-failed')
  assert.equal(readFileSync(root+path,'utf8'),'更新')
  const api={call:async(_,args)=>{
    const res=await rpc({op:'transfer',args})
    if(res.error)throw Object.assign(Error(res.error),{code:res.error})
    return res.value
  }}
  const file=new Blob([Buffer.alloc(600000,137)])
  const args={connectionId:token,path:'/data.bin',overwrite:false}
  let progress=0
  await transferFile(api,{...args,file,onProgress:n=>progress=n})
  assert.equal(progress,file.size)
  const blob=await transferFile(api,args)
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()),Buffer.from(await file.arrayBuffer()))
  await assert.rejects(transferFile(api,{...args,file}),{code:'target-exists'})
  const ctrl=new AbortController()
  await assert.rejects(transferFile(api,{...args,file,path:'/abort.bin',signal:ctrl.signal,onProgress:n=>{if(n)ctrl.abort()}}),{name:'AbortError'})
  assert.deepEqual(readdirSync(root).sort(),['data.bin','docs'])
  assert.equal(service.browserTransfers.entries.size,0)
  await rpc({op:'leave'})
  assert.equal((await rpc({op:'list',path:'/'})).error,'expired')
  assert.equal(service.connections.size,1)
})
