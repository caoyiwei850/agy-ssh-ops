import {mount} from './mount.mjs'
import {render} from './view.jsx'
export async function start(mode,rows){
  const selector='[data-ssh-ops-workbench]'
  if(window[Symbol.for("agy.ssh.ops.workbench")])throw Error("SSH Ops workbench is already mounted")
  const power=()=>document.querySelectorAll('a[href="/powertools"]').length
  const before=power(),url=location.href
  let view,timer
  const manage=mode==='manage'||mode==='check-manage'
  const live=mode==='pool'||manage
  let queued,resolve
  function send(msg){
    if(resolve)return Promise.resolve('busy')
    queued=msg
    return new Promise(done=>{resolve=done})
  }
  const terminal={channels:new Map(),closing:[],async open(row){
    const reply=await send({key:row.key,action:'terminal'})
    if(reply?.token){
      terminal.add?.({key:row.key,name:row.name,token:reply.token})
      return 'ok'
    }
    return reply
  }}
  const jobs=new Map()
  const opsJobs=new Map()
  let sequence=0
  let opsSequence=0
  terminal.file=(token,request)=>new Promise(done=>{
    if(!rows)return done({error:'expired'})
    jobs.set(++sequence,{done,msg:{action:'file',token,request}})
  })
  send.ops=request=>new Promise(done=>{
    if(!rows)return done({ok:false,error:'offline'})
    opsJobs.set(++opsSequence,{done,msg:{action:'ops',request}})
  })
  terminal.files=async row=>{
    if(terminal.focusFiles(row.key))return 'ok'
    const reply=await send({key:row.key,action:'files'})
    if(!reply?.token)return reply
    terminal.add({token:reply.token,key:row.key,name:row.name,files:true})
    return 'ok'
  }
  send.terminal=terminal
  const api=mount(window,(node,close)=>{
    view=render(node,close,rows,live,manage?send:null)
    return ()=>{clearTimeout(timer);view()}
  },manage)
  if(!api)throw Error('Unsupported host layout')
  if(live){
    if(manage){
      api.exchange=(results=[])=>{
        for(const [token,value] of results)terminal.channels.get(token)?.receive(value)
        return [...terminal.closing.splice(0),...[...terminal.channels.values()].map(c=>c.next()).filter(Boolean)]
      }
      api.fileStep=reply=>{
        if(reply){
          jobs.get(reply.id)?.done(reply.result)
          jobs.delete(reply.id)
        }
        for(const [id,job] of jobs)if(!job.sent){
          job.sent=true
          return {id,msg:job.msg}
        }
        return null
      }
      api.opsStep=reply=>{
        if(reply){
          opsJobs.get(reply.id)?.done(reply.result)
          opsJobs.delete(reply.id)
        }
        for(const [id,job] of opsJobs)if(!job.sent){
          job.sent=true
          return {id,msg:job.msg}
        }
        return null
      }
      api.take=()=>{const msg=queued;queued=null;return msg}
      api.complete=code=>{resolve?.(code);resolve=null}
    }
    let last=JSON.stringify(rows)
    const dispose=api.dispose
    api.dispose=()=>{clearTimeout(timer);dispose()}
    api.refresh=data=>{
      clearTimeout(timer)
      if(!data){for(const job of jobs.values())job.done({error:'expired'});jobs.clear();for(const job of opsJobs.values())job.done({ok:false,error:'offline'});opsJobs.clear();queued=null;api.complete?.("failed")}
      const next=JSON.stringify(data)
      if(next!==last){rows=data;last=next;view?.draw(data)}
      if(data)timer=setTimeout(()=>api.refresh(null),4500)
      return true
    }
    api.refresh(rows)
  }
  const link=api.button
  if((live&&mode!=='check-manage')||mode==='preview'||mode==='inventory')return 'SSH Ops workbench mounted'
  try{
    const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
    const times=[]
    let firstTerm
    for(let i=0;i<6;i++){
      const start=performance.now()
      link.click()
      await frame()
      times.push(Math.round(performance.now()-start))
      const root=api.node
      if(!root?.querySelector('article')?.getBoundingClientRect().width)throw Error('No visible content')
      if(mode==='check-manage'&&i===0){
        const button=root.querySelector('article nav button')
        if(!button||button.textContent!=='退出共享连接')throw Error('Shared protection missing')
        button.click()
        if(api.take()?.action!=='release')throw Error('Unexpected native action')
        api.complete('cancelled')
        await frame()
        for(const token of ['demo-one','demo-two']){
          root.querySelectorAll('article nav button')[1].click()
          if(api.take()?.action!=='terminal')throw Error('Terminal button missing')
          api.complete({token})
          await frame()
          await frame()
        }
        firstTerm=root.querySelector('.xterm')
        const requests=api.exchange()
        if(requests.length!==2||!firstTerm||requests.some(r=>r.cols<2))throw Error('Terminal initialization failed')
        const input=root.querySelectorAll('.xterm textarea')[1]
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}))
        const typed=api.exchange([['demo-two',{data:btoa('hello'),offset:5}]])
        if(typed[0].input||typed[1].input!=='\r')throw Error('Terminal input routing failed')
        await frame()
        for(let attempt=0;attempt<12&&!root.querySelectorAll('.xterm')[1]?.textContent.includes('hello');attempt++)await frame()
        if(!root.querySelectorAll('.xterm')[1]?.textContent.includes('hello'))throw Error('Terminal output missing')
        root.querySelector('[role=tab]').click()
        await frame()
        if(!firstTerm.getBoundingClientRect().width)throw Error('Terminal tab switch failed')
        root.querySelectorAll('article nav button')[2].click()
        if(api.take()?.action!=='files')throw Error('Missing SFTP control')
        api.complete({token:'demo-files'})
        await frame()
        const listing=api.fileStep()
        if(listing?.msg.request.op!=='list')throw Error('Missing directory request')
        api.fileStep({id:listing.id,result:{ok:true,value:{entries:[{name:'example.txt',size:5,isDirectory:false}]}}})
        await frame()
        const file=root.querySelector('.sftp .item')
        file.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))
        await frame()
        if(!root.querySelector('.sftp').textContent.includes('复制路径'))throw Error('Missing file actions')
        file.click()
        await frame()
        const reading=api.fileStep()
        if(reading?.msg.request.path!=='/example.txt')throw Error('Incorrect file path')
        api.fileStep({id:reading.id,result:{ok:true,value:{data:btoa('hello')}}})
        await frame()
        const originalRows=rows
        const editor=root.querySelector('.sftp textarea')
        if(editor?.value!=='hello')throw Error('Editor failed')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(editor,'unsaved')
        editor.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
        await frame()
        api.refresh(null)
        await frame()
        if(root.querySelector('.sftp textarea')?.value!=='unsaved')throw Error('Offline edit lost')
        api.refresh([...originalRows,{key:'demo-b',name:'备用服务器',group:'集成测试',state:'idle',reusable:false}])
        await frame()
        root.querySelectorAll('.servers button')[originalRows.length].click()
        await frame()
        if(root.querySelector('.tools b').textContent!=='备用服务器'||root.querySelector('.sftp').getBoundingClientRect().width)throw Error('Wrong server workspace')
        root.querySelector('.servers button').click()
        await frame()
        if(!editor.getBoundingClientRect().width)throw Error('Last active tab lost')
        const tab=root.querySelector('[role=tab]')
        tab.click()
        await frame()
        const originalScheme=root.host.style.colorScheme
        const backgrounds=[]
        for(const scheme of ['light','dark']){
          root.host.style.colorScheme=scheme
          await frame()
          backgrounds.push([getComputedStyle(root.host).backgroundColor,getComputedStyle(firstTerm.querySelector('.xterm-viewport')).backgroundColor])
        }
        if(backgrounds[0].some((color,j)=>color===backgrounds[1][j]))throw Error('Theme sync failed '+JSON.stringify(backgrounds))
        root.host.style.colorScheme=originalScheme
        tab.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))
        await frame()
        if(root.querySelectorAll('[role=tab]')[1].getAttribute('aria-selected')!=='true')throw Error('Keyboard tab change failed')
        root.querySelectorAll('[role=tab]')[2].click()
        root.host.style.width='390px'
        await frame()
        if(getComputedStyle(root.querySelector('aside')).position!=='absolute'||root.querySelector('main').scrollWidth>391)throw Error('Narrow layout overflow')
        root.host.style.width=''
        api.refresh(originalRows)
        await frame()
      }
      if(firstTerm&&root.querySelector('.sftp textarea')?.value!=='unsaved')throw Error('Editor lost')
      if(firstTerm&&root.querySelector('.xterm')!==firstTerm)throw Error('Terminal remounted')
      if(rows){
        const buttons=root.querySelectorAll('aside button')
        if(buttons.length!==rows.length)throw Error('Inventory count mismatch')
        if(mode==='check-pool'&&i===0&&rows.length){
          const expected=rows[0].reusable?'有可复用':'暂无可复用'
          if(!root.querySelector('article').textContent.includes(expected))throw Error('Pool mismatch')
        }
        if(i===0&&buttons.length>1){
          const input=root.querySelector('input'),select=root.querySelector('select')
          const search=value=>{
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value)
            input.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
          }
          search(rows[0].name)
          await frame()
          const count=()=>root.querySelectorAll('aside button').length
          if(count()!==rows.filter(r=>r.name.toLowerCase().includes(rows[0].name.trim().toLowerCase())).length)throw Error('Search mismatch')
          search('');await frame()
          select.value='0';select.dispatchEvent(new Event('change',{bubbles:true}));await frame()
          if(count()!==rows.filter(r=>r.group===rows[0].group).length)throw Error('Group mismatch')
          select.value='*';select.dispatchEvent(new Event('change',{bubbles:true}));await frame()
          root.querySelectorAll('aside button')[1].click();await frame()
        }
        if(buttons.length>1&&root.querySelectorAll('aside button')[1].getAttribute('aria-pressed')!=='true')throw Error('Selection lost')
        api.close();await frame();continue
      }
      if(i===0){
        root.querySelectorAll('aside button')[1].click()
        root.querySelectorAll('nav button')[1].click()
        await frame()
      }
      if(!root.querySelector('pre')?.textContent.includes('build-02'))throw Error('Selection lost')
      api.close()
      await frame()
    }
    return {times,terminals:terminal.channels.size,count:rows?.length,buttonWidth:link.getBoundingClientRect().width,selection:true,unchangedRoute:location.href===url,powerBefore:before,powerAfter:power(),entries:document.querySelectorAll(selector).length}
  }finally{api.dispose()}
}
