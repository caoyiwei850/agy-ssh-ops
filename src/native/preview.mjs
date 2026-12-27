import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
const port=Number(readFileSync(homedir()+'/Library/Application Support/Antigravity/DevToolsActivePort','utf8').split('\n')[0])
const pages=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()
const candidates=pages.filter(t=>t.type==='page'&&/^http:\/\/127\.0\.0\.1:\d+\//.test(t.url)&&/(^| - )Antigravity$/.test(t.title))
if(candidates.length!==1)throw Error('Require exactly one Antigravity window')
const target=candidates[0]
const url=new URL(target.webSocketDebuggerUrl)
if(url.origin!=='ws://127.0.0.1:'+port)throw Error('Local window required')
const w=new WebSocket(url)
const timeout=setTimeout(()=>{w.close();process.exitCode=1},12000)
let seq=0
let contextId
async function command(method,params){
  const id=++seq
  w.send(JSON.stringify({id,method,params}))
  const msg=await new Promise((resolve,reject)=>{
    w.onmessage=e=>{const response=JSON.parse(e.data);if(response.id===id)resolve(response)}
    w.onclose=()=>reject(Error('Window closed'))
  })
  if(msg.error||msg.result.exceptionDetails)throw Error(msg.result?.exceptionDetails?.exception?.description||'Evaluation failed')
  return msg.result
}
async function run(expression){
  return (await command('Runtime.evaluate',{expression,contextId,awaitPromise:true,returnByValue:true})).result.value
}
await new Promise((r,j)=>{w.onopen=r;w.onerror=j})
try{
  const mode=process.argv[2]||'check'
  if(!['preview','check','stop','inventory','check-inventory','pool','check-pool','manage','check-manage'].includes(mode))throw Error('Use preview, check or stop')
  if(mode.endsWith('manage')||mode==='stop'){
    const {frameTree}=await command('Page.getFrameTree',{})
    const isolated=await command('Page.createIsolatedWorld',{frameId:frameTree.frame.id,worldName:'ssh-ops-native-workbench'})
    contextId=isolated.executionContextId
    if(!contextId)throw Error('Isolated renderer required')
  }
  const remove='window[Symbol.for("agy.ssh.ops.workbench")]?.dispose()'
  if(mode==='stop'){await run(remove);contextId=undefined;await run(remove)}
  else{
    const {operation}=await import('../mcp/native-control.js')
    const dir=process.env.AGY_SSH_OPS_POOL_DIR
    const manage=mode==='manage'
    const list=async()=> (await operation(dir,'list')).rows
    const rows=mode.endsWith('manage')?await list():mode.includes('pool')
      ? await (await import('../mcp/native-pool.js')).readPool(process.env.AGY_SSH_OPS_POOL_DIR)
      : mode.includes('inventory')?(await import('./inventory.mjs')).inventory():null
    const script=await (await import('./bundle.mjs')).bundle(mode.endsWith('manage'))
    console.log(await run('(async()=>{'+script+'\nreturn workbench.start("'+mode+'",'+JSON.stringify(rows)+')})()'))
    if(manage||mode==='pool'){
      clearTimeout(timeout)
      const {readPool}=await import('../mcp/native-pool.js')
      const api='window[Symbol.for("agy.ssh.ops.workbench")]'
      const liveTokens=new Set(),fileTokens=new Set()
      let filePending=false,fileReply,opsPending=false,opsReply,fastUntil=0
      let stop=false,pending=false,result,replies=[],nextList=0,data=rows,delay=200
      process.once('SIGINT',()=>{stop=true})
      process.once('SIGTERM',()=>{stop=true})
      try{while(w.readyState===WebSocket.OPEN){
        await new Promise(done=>setTimeout(done,manage?delay:1000))
        if(stop||Date.now()>=nextList||result){
          data=stop?null:await (manage?list():readPool(dir)).catch(()=>null)
          nextList=Date.now()+1000
          const active=await run('window[Symbol.for("agy.ssh.ops.workbench")]?.refresh?.('+JSON.stringify(data)+')')
          if(!active)break
        }
        if(manage&&data){
          const batch=await run(api+'?.exchange?.('+JSON.stringify(replies)+')')??[]
          for(const m of batch)if(m.action==='close')liveTokens.delete(m.token)
          for(const [token,r] of replies)if(r.ended)liveTokens.delete(token)
          if(!filePending){
            const job=await run(api+'?.fileStep?.('+JSON.stringify(fileReply??null)+')')
            fileReply=null
            if(job?.msg?.action==='file'){
              filePending=true
              fastUntil=Date.now()+1000
              operation(dir,job.msg).then(result=>{
                if(job.msg.request.op==='leave')fileTokens.delete(job.msg.token)
                fileReply={id:job.id,result}
              },
                ()=>{fileReply={id:job.id,result:{error:'failed'}}}).finally(()=>{filePending=false})
            }
          }
          if(!opsPending){
            const opsJob=await run(api+'?.opsStep?.('+JSON.stringify(opsReply??null)+')')
            opsReply=null
            if(opsJob?.msg?.action==='ops'){
              opsPending=true
              fastUntil=Date.now()+1000
              operation(dir,opsJob.msg).then(result=>{
                opsReply={id:opsJob.id,result}
              },()=>{opsReply={id:opsJob.id,result:{ok:false,error:'failed'}}}).finally(()=>{opsPending=false})
            }
          }
          delay=Date.now()<fastUntil?10:batch.length?40:200
          replies=[]
          for(let i=0;i<batch.length;i+=4){
            replies.push(...await Promise.all(batch.slice(i,i+4).map(async m=>[m.token,
              await operation(dir,m).catch(()=>({error:'failed'}))])))
          }
        }
        if(manage&&data&&!pending){
          if(result){await run(api+'?.complete?.('+JSON.stringify(result)+')');result=null}
          const msg=await run(api+'?.take?.()')
          if(msg&&typeof msg.key==='string'&&['connect','disconnect','release','reconnect','terminal','files'].includes(msg.action)){
            pending=true
            operation(dir,{key:msg.key,action:msg.action}).then(r=>{if(r.token)(msg.action==='files'?fileTokens:liveTokens).add(r.token);result=r.token?{token:r.token}:r.ok?'ok':r.error},()=>{result='failed'}).finally(()=>{pending=false})
          }
        }
        if(stop){await run(remove);break}
      }}finally{
        for(const token of fileTokens)await operation(dir,{action:'file',token,request:{op:'leave'}}).catch(()=>{})
        for(const token of liveTokens)await operation(dir,{action:'close',token}).catch(()=>{})
      }
    }
    if(mode.startsWith('check')) console.log('removed',await run('!window[Symbol.for("agy.ssh.ops.workbench")]'))
  }
}finally{clearTimeout(timeout);w.close()}
