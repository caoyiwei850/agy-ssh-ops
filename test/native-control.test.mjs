import test from 'node:test'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {once} from 'node:events'
import ssh2 from 'ssh2'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'
import {createAgySshOpsMcpServer} from '../src/mcp/server.js'
import {serveControl,operation} from '../src/mcp/native-control.js'

test('native lifecycle, approval and MCP ownership', {timeout:15000}, async t=>{
  const dir=mkdtempSync('/tmp/ops-')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  let count=0,peerNow
  const sshd=new ssh2.Server({hostKeys:[readFileSync(new URL('../test/test-sshd-hostkey.pem',import.meta.url))]},peer=>{
    count++
    peerNow=peer
    peer.on('session',accept=>{
      const session=accept()
      session.on('pty',ok=>ok())
      session.on('window-change',ok=>ok?.())
      session.on('shell',ok=>{
        const channel=ok()
        channel.on('error',()=>{})
        channel.on('data',data=>channel.write('reply:'+data))
        channel.write('ready')
      })
    })
    peer.on('authentication',ctx=>ctx.method==='password'&&ctx.password==='fixture'?ctx.accept():ctx.reject())
    peer.on('error',()=>{})
  })
  sshd.listen(0,'127.0.0.1')
  await once(sshd,'listening')
  t.after(()=>sshd.close())
  const {service,server,dispose}=await createAgySshOpsMcpServer({dataDir:dir})
  t.after(dispose)
  const client=new Client({name:'control-test',version:'1'})
  const [a,b]=InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  t.after(()=>client.close())
  const call=async(name,args)=>(await client.callTool({name,arguments:args})).structuredContent
  const saved=(await call('ssh_ops_ui_rpc',{method:'profileSave',args:{name:'fixture',host:'127.0.0.1',port:sshd.address().port,username:'tester',authKind:'password',groupId:null}})).value
  await call('ssh_ops_ui_credential',{action:'set',ref:saved.credentialRefs.password,value:'fixture'})
  let allow=false
  const close=await serveControl(service,dir,async()=>allow)
  t.after(close)
  const row=async()=> (await operation(dir,'list')).rows[0]
  const {key}=await row()
  const act=action=>operation(dir,{key,action})
  assert.equal((await act('exec')).error,'invalid')
  assert.equal((await operation(dir,{key,action:'connect',host:'other'})).error,'invalid')
  assert.equal((await act('connect')).error,'cancelled')
  assert.equal(count,0)
  allow=true
  const previous=service.activeConnectionId
  const pair=await Promise.all([act('connect'),act('connect')])
  assert.equal(pair.filter(r=>r.ok).length,1)
  assert.equal((await row()).state,'owned')
  assert.equal(count,1)
  assert.ok((await act('reconnect')).ok)
  assert.equal(count,2)
  assert.equal(service.activeConnectionId,previous)
  assert.equal(service.connections.size,1)
  assert.ok((await act('disconnect')).ok)
  assert.equal(service.connections.size,0)
  assert.ok((await act('connect')).ok)
  assert.equal((await call('ssh_list',{})).connections.length,1)
  assert.equal((await row()).state,'shared')
  assert.equal((await act('disconnect')).error,'protected')
  assert.equal((await act('reconnect')).error,'protected')
  assert.ok((await act('release')).ok)
  assert.ok((await act('connect')).ok)
  assert.equal((await row()).state,'shared')
  allow=false
  assert.equal((await act('terminal')).error,'cancelled')
  allow=true
  const first=await act('terminal'),second=await act('terminal')
  assert.ok(first.token&&second.token&&first.token!==second.token)
  assert.equal(service.sessions.size,2)
  assert.equal(service.activeConnectionId,previous)
  const io=(token,input='',after=0)=>operation(dir,{action:'io',token,cols:105,rows:30,input,after})
  assert.equal((await io('unknown')).error,'expired')
  const output=async(token,word)=>{
    let res=await io(token,word)
    for(let i=0;i<30;i++){
      if(Buffer.from(res.data,'base64').toString().includes('reply:'+word))return res
      await new Promise(done=>setTimeout(done,20))
      res=await io(token)
    }
    assert.fail('missing echo')
  }
  const echo=await output(first.token,'中文')
  assert.equal((await io(first.token,'',echo.offset)).data,'')
  assert.equal([...service.sessions.values()][0].cols,105)
  assert.ok(!Buffer.from((await io(second.token)).data,'base64').toString().includes('中文'))
  await output(second.token,'two')
  assert.ok((await operation(dir,{action:'close',token:second.token})).ok)
  assert.equal(service.sessions.size,1)
  if(process.env.AGY_CHECK_WINDOW==='1'){
    const {stdout}=await promisify(execFile)(process.execPath,['src/native/preview.mjs','check-manage'],{
      cwd:new URL('..',import.meta.url).pathname,env:{...process.env,AGY_SSH_OPS_POOL_DIR:dir},timeout:13000
    })
    assert.match(stdout,/removed true/)
    t.diagnostic(stdout)
  }
  assert.equal(count,3)
  peerNow.end()
  const wait=async fn=>{
    for(let i=0;i<100;i++){
      if(await fn())return
      await new Promise(done=>setTimeout(done,40))
    }
    assert.fail('connection state timeout')
  }
  await wait(async()=> (await row()).state==='recovering')
  assert.ok((await io(first.token)).ended)
  await wait(async()=> (await row()).reusable)
  assert.equal((await io(first.token,'never')).error,'expired')
  const fresh=await act('terminal')
  assert.ok(fresh.token&&fresh.token!==first.token)
  await output(fresh.token,'restored')
  assert.equal(count,4)
  const other=new ssh2.Server({hostKeys:[readFileSync(new URL('../test/test-sshd-hostkey.pem',import.meta.url))]},peer=>{
    peer.on('authentication',ctx=>ctx.method==='password'&&ctx.password==='fixture'?ctx.accept():ctx.reject())
    peer.on('error',()=>{})
    peer.on('session',accept=>{
      const session=accept()
      session.on('pty',ok=>ok())
      session.on('window-change',ok=>ok?.())
      session.on('shell',ok=>{
        const channel=ok()
        channel.on('error',()=>{})
        channel.on('data',data=>channel.write('second-server reply:'+data))
      })
    })
  })
  other.listen(0,'127.0.0.1')
  await once(other,'listening')
  t.after(()=>other.close())
  const bProfile=(await call('ssh_ops_ui_rpc',{method:'profileSave',args:{name:'second',host:'127.0.0.1',port:other.address().port,username:'tester',authKind:'password',groupId:null}})).value
  await call('ssh_ops_ui_credential',{action:'set',ref:bProfile.credentialRefs.password,value:'fixture'})
  const bKey=(await operation(dir,'list')).rows.find(r=>r.name==='second').key
  assert.ok((await operation(dir,{key:bKey,action:'connect'})).ok)
  const bTab=await operation(dir,{key:bKey,action:'terminal'})
  const [left,right]=await Promise.all([output(fresh.token,'alpha'),output(bTab.token,'beta')])
  assert.doesNotMatch(Buffer.from(left.data,'base64').toString(),/second-server|beta/)
  assert.match(Buffer.from(right.data,'base64').toString(),/second-server reply:beta/)
  assert.equal((await call('ssh_list',{})).connections.length,2)
  await operation(dir,{action:'close',token:bTab.token})
  assert.equal(service.sessions.size,1)
  await operation(dir,{action:'close',token:fresh.token})
  await service.disconnect({connectionId:[...service.connections.values()].find(c=>c.port===other.address().port).id})
  assert.equal(service.connections.size,1)
})
