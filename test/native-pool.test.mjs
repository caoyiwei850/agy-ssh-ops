import test from 'node:test'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,existsSync,rmSync,chmodSync} from 'node:fs'
import {once} from 'node:events'
import ssh2 from 'ssh2'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {readPool,servePool,poolRows} from '../src/mcp/native-pool.js'

test('route, lifecycle and redaction',()=>{
  const profile={name:'A',groupId:'g',host:'localhost',username:'user',port:22}
  const conn={...profile,profileId:'a',id:'private'}
  const service={requireProfileTable:()=>new Map([['a',profile]]),
    requireGroupTable:()=>new Map([['g',{name:'Group'}]]),connections:new Map([['private',conn]])}
  assert.deepEqual(poolRows(service),[{name:'A',group:'Group',reusable:true}])
  for(const flag of ['closing','connecting','dead']){
    conn[flag]=true
    assert.equal(poolRows(service)[0].reusable,false)
    delete conn[flag]
  }
  profile.username='other'
  assert.equal(poolRows(service)[0].reusable,false)
})

test('MCP stdio and native IPC share a single loopback SSH transport', {timeout:20000}, async t=>{
  const dir=mkdtempSync('/tmp/agy-pool-')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  chmodSync(dir,0o755)
  await assert.rejects(servePool({},dir),/private/)
  chmodSync(dir,0o700)
  let handshakes=0
  const sshd=new ssh2.Server({hostKeys:[readFileSync(new URL('../test/test-sshd-hostkey.pem',import.meta.url))]},peer=>{
    handshakes++
    peer.on('authentication',ctx=>ctx.method==='password'&&ctx.password==='fixture'?ctx.accept():ctx.reject())
    peer.on('error',()=>{})
  })
  sshd.listen(0,'127.0.0.1')
  await once(sshd,'listening')
  t.after(()=>sshd.close())
  const client=new Client({name:'pool-test',version:'1'})
  const transport=new StdioClientTransport({command:process.execPath,
    args:[new URL('../src/mcp/cli.js',import.meta.url).pathname,'--data-dir='+dir],
    env:{AGY_SSH_OPS_POOL_DIR:dir,HOME:dir,PATH:process.env.PATH}})
  t.after(()=>client.close())
  await client.connect(transport)
  assert.deepEqual(await readPool(dir),[])
  await assert.rejects(servePool({},dir),{code:'EADDRINUSE'})
  const call=async(name,args)=>(await client.callTool({name,arguments:args})).structuredContent
  const rpc=async(method,args)=>{
    const result=await call('ssh_ops_ui_rpc',{method,args})
    assert.equal(result?.ok,true,result?.error?.message||method)
    return result.value
  }
  const saved=await rpc('profileSave',{name:'fixture-a',host:'127.0.0.1',port:sshd.address().port,
    username:'tester',authKind:'password',groupId:null})
  const snapshot=async reusable=>assert.deepEqual(await readPool(dir),[{name:'fixture-a',group:null,reusable}])
  await snapshot(false)
  assert.equal(handshakes,0)
  await call('ssh_ops_ui_credential',{action:'set',ref:saved.credentialRefs.password,value:'fixture'})
  const connect=()=>rpc('profileConnect',{profileId:saved.profile.profileId,reuseExisting:true})
  const {connectionId}=await connect()
  await Promise.all(Array.from({length:4},()=>snapshot(true)))
  if(process.env.AGY_CHECK_WINDOW==='1'){
    const output=execFileSync(process.execPath,['src/native/preview.mjs','check-pool'],{
      cwd:new URL('..',import.meta.url).pathname,env:{...process.env,AGY_SSH_OPS_POOL_DIR:dir},timeout:15000,encoding:'utf8'
    })
    assert.match(output,/removed true/)
    t.diagnostic(output)
  }
  assert.equal((await connect()).connectionId,connectionId)
  assert.equal((await call('ssh_list',{})).connections.length,1)
  assert.equal(handshakes,1)
  await rpc('disconnect',{connectionId})
  await snapshot(false)
  assert.equal((await call('ssh_list',{})).connections.length,0)
  await client.close()
  assert.equal(existsSync(dir+'/pool.sock'),false)
  await assert.rejects(readPool(dir))
})
