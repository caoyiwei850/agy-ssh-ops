import {bundle} from './bundle.mjs'
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {resolve} from 'node:path'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
const tmp=mkdtempSync('/tmp/ssh-ops-design-')
const code=await bundle(true)
const rows=['edge-gateway','api-primary','api-worker','postgres-01','cache-01','staging-web','staging-db','backup-nas'].map((name,i)=>({name,group:i<5?'生产环境':i<7?'预发布':'存储',key:String(i),state:i<2?'shared':'idle',reusable:i<2}))
try{
for(const theme of ['light','dark']){
const html=`<!doctype html><html data-theme="${theme}"><meta charset="utf-8"><body style="margin:0"><aside style="position:fixed;left:-210px;width:210px;height:100vh"><a href="/customizations">Plugins</a></aside><script>
${code.replaceAll('</script','<\\/script')}
;(async()=>{
const rows=${JSON.stringify(rows)}
await preview.start('manage',rows)
const api=window[Symbol.for('agy.ssh.ops.workbench')]
api.button.click()
const root=api.node
root.host.style.cssText='position:fixed;inset:0;color-scheme:${theme};z-index:10'
const wait=()=>new Promise(r=>setTimeout(r,60))
setInterval(()=>api.refresh(rows),1000)
await wait()
for(const [i,action] of ['terminal','terminal','files'].entries()){
root.querySelectorAll('.servers button')[i===1?1:0].click()
await wait()
root.querySelector('[data-action='+action+']').click()
api.take()
api.complete({token:'demo'+i})
await wait()
}
const job=api.fileStep()
api.fileStep({id:job.id,result:{ok:true,value:{entries:['etc','home','opt','srv','usr','var','deploy.yml','README.md'].map((name,i)=>({name,isDirectory:i<6,size:i*382}))}}})
if('${theme}'==='dark')root.querySelector('[role=tab]').click()
await wait()
api.exchange([['demo0',{data:btoa('\\x1b[32mops@edge-gateway\\x1b[0m:~$ ls -lh /srv\\r\\ntotal 12K\\r\\ndrwxr-xr-x  4 ops ops 4.0K Dec 24 09:12 api\\r\\ndrwxr-xr-x  3 ops ops 4.0K Dec 24 09:12 web\\r\\n\\r\\n\\x1b[32mops@edge-gateway\\x1b[0m:~$ '),offset:1}]])
await new Promise(resolve=>setTimeout(resolve,450))
if(root.querySelector('section').scrollWidth>root.querySelector('section').clientWidth+1)throw Error('horizontal overflow')
if(root.querySelectorAll('[role=tab]').length!==3)throw Error('missing tabs')
if('${theme}'==='dark'&&!root.querySelector('.xterm').textContent.includes('edge-gateway'))throw Error('missing terminal')
if('${theme}'==='light'&&!root.querySelector('.sftp').textContent.includes('deploy.yml'))throw Error('missing listing')
document.title='workbench-passed'
})().catch(e=>document.title='error '+e.message)
</script>`
writeFileSync(tmp+'/demo.html',html)
const chrome=spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',['--headless','--disable-background-networking','--no-first-run','--remote-debugging-port=0','--user-data-dir='+tmp+'/'+theme,'--window-size=1140,830','file://'+tmp+'/demo.html'],{stdio:'ignore'})
try{
  let target,seen
  for(let n=0;n<50&&!target;n++){
    await sleep(100)
    try{
      const port=readFileSync(tmp+'/'+theme+'/DevToolsActivePort','utf8').split('\n')[0]
      seen=(await (await fetch('http://127.0.0.1:'+port+'/json/list')).json());target=seen.find(x=>x.title==='workbench-passed')
    }catch{}
  }
  if(!target)throw Error(theme+' layout failed '+JSON.stringify(seen?.map(x=>x.title)))
  const w=new WebSocket(target.webSocketDebuggerUrl)
  await once(w,'open')
  w.send(JSON.stringify({id:1,method:'Page.captureScreenshot'}))
  const [reply]=await once(w,'message')
  writeFileSync(resolve(process.argv[2],'ssh-ops-'+theme+'.png'),Buffer.from(JSON.parse(reply.data).result.data,'base64'))
  w.close()
  console.log(theme,'layout passed')
}finally{if(chrome.exitCode===null){chrome.kill();await once(chrome,'exit')}}
}
}finally{rmSync(tmp,{recursive:true,force:true,maxRetries:3})}
