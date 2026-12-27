import {Files} from './files.jsx'
import {OpsPanels,ApprovalStrip} from './ops-panels.jsx'
import React,{useEffect,useRef,useState} from 'react'
import {Terminal} from '@xterm/xterm'
import {FitAddon} from '@xterm/addon-fit'

function Pane({tab,visible,bridge,end}){
  const host=useRef(null)
  useEffect(()=>{
    const element=host.current
    const container=element.getRootNode().host
    const colors=()=>{
      const dark=getComputedStyle(container).colorScheme==='dark'||(getComputedStyle(container).colorScheme==='light dark'&&matchMedia('(prefers-color-scheme: dark)').matches)
      return dark?{background:'#151719',foreground:'#e7e9ed',cursor:'#8ab4ff',selectionBackground:'#344660'}:
        {background:'#ffffff',foreground:'#20242b',cursor:'#1659bd',selectionBackground:'#d2e5ff',green:'#167246',yellow:'#966208',cyan:'#007380',white:'#555b65'}
    }
    const term=new Terminal({cursorBlink:true,fontFamily:'Menlo, monospace',fontSize:14,scrollback:5000,
      theme:colors()})
    const fit=new FitAddon()
    term.loadAddon(fit)
    term.open(element)
    const repaint=()=>{term.options.theme=colors()}
    const theme=new MutationObserver(repaint)
    theme.observe(container,{attributes:true,attributeFilter:['style']})
    const media=matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener('change',repaint)
    const resize=()=>{
      if(host.current?.clientWidth&&host.current.clientHeight){fit.fit();if(!element.getRootNode().activeElement?.matches('input,select,[role=tab]'))term.focus()}
    }
    const observer=new ResizeObserver(resize)
    observer.observe(host.current)
    let input='',after=0,done=false
    term.onData(data=>{
      if(!done&&input.length+data.length<=262144)input+=data
      else if(!done)term.write('\r\n[输入过长，已拒绝]\r\n')
    })
    const channel={
      next(){
        if(done)return null
        const n=/[\uD800-\uDBFF]/.test(input.charAt(8191))?8191:8192
        const chunk=input.slice(0,n)
        input=input.slice(n)
        return {action:'io',token:tab.token,input:chunk,after,cols:term.cols,rows:term.rows}
      },
      receive(reply){
        if(done)return
        if(reply.data)term.write(Uint8Array.from(atob(reply.data),c=>c.charCodeAt(0)))
        after=reply.offset??after
        if(reply.ended||reply.error){
          done=true
          input=''
          term.options.disableStdin=true
          const status=reply.lost?'连接中断，等待 SSH 自动恢复':reply.error?'通信中断，请检查连接':'Shell 已结束'
          term.write('\r\n['+status+']\r\n')
          end(tab.token,status)
        }
      }
    }
    bridge.channels.set(tab.token,channel)
    return ()=>{
      bridge.channels.delete(tab.token)
      bridge.closing.push({action:'close',token:tab.token})
      observer.disconnect()
      theme.disconnect()
      media.removeEventListener('change',repaint)
      term.dispose()
    }
  },[])
  return <div hidden={!visible} ref={host} className="console"/>
}

import {style} from './workbench-style.js'

function Icon({name}){
  const paths={
    shell:'M3 5h18v14H3z M6 9l3 3-3 3 M12 15h5',
    folder:'M2 6V4h7l3 3h10v13H2z M2 10h20',
    server:'M3 4h18v6H3z M3 14h18v6H3z M6 7h1 M6 17h1',
    close:'M6 6l12 12M6 18L18 6',search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
    side:'M3 4h18v16H3z M10 4v16'
  }
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true"><path d={paths[name]}/></svg>
}

const stateLabel=row=>row?.state==='recovering'?'恢复中':row?.state==='shared'?'共享连接':row?.state==='owned'?'已连接':row?.reusable?'可复用':'未连接'
const WORKBENCH_VERSION = typeof __SSH_OPS_VERSION__ !== 'undefined' ? __SSH_OPS_VERSION__ : '0.2.0'

export function Deck({send,rows,offline,close}){
  const bridge=send.terminal
  const [surface,setSurface]=useState('workspace')
  const [tabs,update]=useState([]),[active,select]=useState(null)
  const [selected,pick]=useState(null),[query,search]=useState(''),[group,filter]=useState('*')
  const [message,notify]=useState(''),[busy,setBusy]=useState(false),[collapsed,fold]=useState(false)
  const index=useRef(0),last=useRef(new Map()),root=useRef(),input=useRef()
  const groups=[...new Set(rows.map(r=>r.group))]
  const choices=rows.filter(r=>(group==='*'||r.group===groups[Number(group)])&&
    (r.name+' '+(r.group??'')).toLowerCase().includes(query.trim().toLowerCase()))
  const current=tabs.find(t=>t.token===active)
  const key=current?.key??selected??rows[0]?.key
  const row=rows.find(r=>r.key===key)
  function activate(t){
    select(t.token);pick(t.key);last.current.set(t.key,t.token);notify('')
  }
  function choose(r){
    const remembered=tabs.find(t=>t.token===last.current.get(r.key))??tabs.find(t=>t.key===r.key)
    if(remembered)activate(remembered)
    else{pick(r.key);select(null);notify('')}
    if(root.current.clientWidth<650)fold(true)
  }
  bridge.focusFiles=id=>{
    const t=tabs.find(t=>t.files&&t.key===id)
    if(t)activate(t)
    return !!t
  }
  bridge.add=data=>{
    const tab={...data,index:++index.current,guard:{current:null}}
    update(old=>[...old,tab]);activate(tab)
  }
  useEffect(()=>{
    root.current.querySelector('[aria-selected=true]')?.scrollIntoView({block:'nearest',inline:'nearest'})
  },[active])
  useEffect(()=>{
    const host=root.current.getRootNode().host
    function shortcut(e){
      if(host.style.display==='none'||!(e.metaKey||e.ctrlKey)||e.key.toLowerCase()!=='k')return
      e.stopPropagation();e.preventDefault();fold(false)
      requestAnimationFrame(()=>{input.current?.focus();input.current?.select()})
    }
    document.addEventListener('keydown',shortcut,true)
    return ()=>document.removeEventListener('keydown',shortcut,true)
  },[])
  function end(token,status){update(old=>old.map(t=>t.token===token?{...t,status}:t))}
  function remove(t){
    if(t.guard.current?.busy)return notify('请等待文件操作完成，或先取消传输。')
    if(t.guard.current?.dirty&&!window.confirm('放弃未保存的修改？'))return
    const left=tabs.filter(x=>x!==t)
    update(left)
    if(t.token===active){
      const next=left.findLast(x=>x.key===t.key)??left[Math.max(0,tabs.indexOf(t)-1)]
      if(next)activate(next)
      else select(null)
    }
  }
  async function act(action){
    if(busy||!row)return
    setBusy(true);notify('等待系统确认或操作结果…')
    try{
      const code=action==='terminal'?await bridge.open(row):action==='files'?await bridge.files(row):await send({key,action})
      notify(({ok:'',busy:'已有操作正在进行',cancelled:'已取消',credential:'请先配置凭据',stale:'连接状态已变化',protected:'共享连接受保护'})[code]??'操作失败，请检查连接状态')
    }finally{setBusy(false)}
  }
  const connected=row?.reusable&&row.state!=='idle'
  const actions=connected?[...(row.state==='owned'?[['disconnect','断开'],['reconnect','重连']]:[['release','退出共享连接']]),['terminal','新建终端','shell'],['files','文件管理','folder']]:
    row&&row.state!=='recovering'?[['connect',row.reusable?'复用连接':'连接服务器']]:[]
  return <main ref={root} className={collapsed?'fold':''}>
    <style>{XTERM_CSS+style}</style>
    <header><button aria-label="显示或隐藏服务器" aria-expanded={!collapsed} onClick={()=>fold(!collapsed)}><Icon name="side"/></button>
    <strong>SSH Ops</strong><span className="muted">/</span><span className="name">{row?.group??'工作台'}</span>
    <span style={{marginLeft:'auto',display:'flex',gap:4,alignItems:'center'}}>
      {[['workspace','终端'],['database','数据库'],['tunnels','隧道'],['logs','日志'],['overview','总览']].map(([id,label])=>
        <button key={id} type="button" aria-pressed={surface===id} onClick={()=>setSurface(id)} style={{padding:'4px 9px',fontSize:12}}>{label}</button>
      )}
    </span>
    <button className="return" onClick={close}>返回</button></header>
    <div className="space">
    <aside>
      <label><Icon name="search"/><input ref={input} type="search" aria-label="搜索服务器" placeholder="搜索服务器" value={query} onChange={e=>search(e.target.value)}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing&&choices[0])choose(choices[0])}}/><kbd>⌘ K</kbd></label>
      <select aria-label="分组" value={group} onChange={e=>filter(e.target.value)}><option value="*">全部分组 · {rows.length}</option>{groups.map((g,i)=><option key={i} value={i}>{g??'未分组'}</option>)}</select>
      <div className="servers">{choices.map(r=><button key={r.key} aria-pressed={key===r.key} onClick={()=>choose(r)} title={r.name}>
        <Icon name="server"/><span className="name">{r.name}<small>{r.group??'未分组'} · {stateLabel(r)}</small></span>
        {r.reusable&&<i/>}</button>)}
      {!choices.length&&<p>没有匹配的服务器</p>}</div>
    </aside>
    <article>
      <div className="tools"><b className="name">{row?.name??current?.name??'服务器'}</b>
        <nav>{actions.map(([id,label,icon])=><button data-action={id} key={id} disabled={busy} onClick={()=>act(id)}>{icon&&<Icon name={icon}/>}{label}</button>)}</nav>
      </div>
      {tabs.length>0&&<div className="strip" role="tablist" aria-label="工作标签">{tabs.map(t=>
        <div className="tab" key={t.token} data-current={active===t.token}>
        <button role="tab" aria-selected={active===t.token} onClick={()=>activate(t)} onKeyDown={e=>{
          if(!['ArrowLeft','ArrowRight'].includes(e.key))return
          e.preventDefault()
          const i=(tabs.indexOf(t)+(e.key==='ArrowLeft'?-1:1)+tabs.length)%tabs.length
          activate(tabs[i]);root.current.querySelectorAll('[role=tab]')[i].focus()
        }}><Icon name={t.files?'folder':'shell'}/><span className="name">{t.name} · {t.files?'文件':t.index}</span>{t.status&&'○'}</button>
        <button aria-label={'关闭 '+t.name+' '+t.index} onClick={()=>remove(t)}><Icon name="close"/></button></div>)}</div>}
      {offline&&<p role="alert">连接池暂不可用，未保存的修改仍保留在当前窗口。</p>}
      {current?.status&&<p>{connected?'原 Shell 已结束':current.status} {connected&&<button onClick={()=>act('terminal')}>新开 Shell</button>}</p>}
      <section>
      {surface!=='workspace'&&<OpsPanels mode={surface} ops={send.ops} version={WORKBENCH_VERSION}/>}
      {surface==='workspace'&&!current&&<div className="empty"><Icon name="server"/><h2>{row?.name??'选择服务器'}</h2>
        <p>{connected?'选择终端或文件管理开始操作':row?'连接后即可打开终端和文件':'在左侧搜索服务器或分组'}</p></div>}
      {tabs.map(t=>t.files?<div key={t.token} hidden={surface!=='workspace'||t!==current}><Files session={t} guard={t.guard} bridge={bridge} close={()=>remove(t)}/></div>:
        <Pane key={t.token} tab={t} visible={surface==='workspace'&&t===current} bridge={bridge} end={end}/>)}
      </section>
      <ApprovalStrip ops={send.ops}/>
      <footer><span role="status">{message||(offline?'后端离线':row?stateLabel(row):'未选择')}</span><span>{tabs.length} 个标签 · v{WORKBENCH_VERSION}</span></footer>
    </article></div>
  </main>
}
