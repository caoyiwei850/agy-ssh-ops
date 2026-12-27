const selector='a[href="/customizations"]'
export function mount(win,render,privateRoot=false){
  const doc=win.document
  const key=Symbol.for('agy.ssh.ops.workbench')
  if(win[key])return win[key]
  function locate(){
    const links=doc.querySelectorAll(selector)
    if(links.length!==1)return null
    let el=links[0]
    while(el&&el!==doc.body){
      const r=el.getBoundingClientRect()
      if(r.height>win.innerHeight*.7&&r.width>100&&r.width<win.innerWidth*.55&&r.left<30)return {r,anchor:links[0]}
      el=el.parentElement
    }
    return null
  }
  if(!locate())return null
  const button=doc.createElement('button')
  button.type='button'
  button.textContent='SSH Ops'
  button.dataset.sshOpsWorkbench='true'
  button.style.cssText='display:block;width:100%;height:32px;flex:none;text-align:left;padding:0 12px;border:none;border-radius:8px;color:inherit;font:inherit;cursor:pointer;background:transparent'
  let host,root,unmount,active=false
  function sync(){
    const pos=locate()
    if(!pos){button.remove();close();return}
    let row=pos.anchor
    while(row.parentElement&&row.parentElement!==doc.body&&row.parentElement.childElementCount===1&&row.parentElement.getBoundingClientRect().height<=48)row=row.parentElement
    if(row.parentElement?.childElementCount>1&&row.parentElement.getBoundingClientRect().height<=48)row=row.parentElement
    if(row.nextElementSibling!==button)row.after(button)
    update()
  }
  function close(){
    active=false
    button.setAttribute('aria-pressed','false')
    button.style.background='transparent'
    if(host)host.style.display='none'
  }
  function layout(){
    const r=locate()?.r
    if(!r){close();return}
    host.style.left=r.right+'px'
    const html=doc.documentElement
    const scheme=win.getComputedStyle(html).colorScheme
    const theme=html.dataset.theme
    host.style.colorScheme=['light','dark'].includes(theme)?theme:html.classList.contains('dark')?'dark':scheme==='dark'?'dark':scheme==='light'?'light':'light dark'
  }
  function open(){
    if(!locate())return false
    if(!host){
      host=doc.createElement('div')
      host.style.cssText='position:fixed;inset:44px 0 0;z-index:1000;overflow:auto'
      doc.body.append(host)
      try{root=host.attachShadow({mode:privateRoot?'closed':'open'});unmount=render(root,close)}
      catch(e){host.remove();host=null;throw e}
    }
    active=true
    button.setAttribute('aria-pressed','true')
    button.style.background='color-mix(in srgb,currentColor 10%,transparent)'
    host.style.display='block'
    layout()
    return active
  }
  function click(e){
    if(e.target===button&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey&&!e.altKey){
      try{if(!open())return}catch{dispose();return}
      e.preventDefault();e.stopImmediatePropagation()
    }else if(active&&!e.composedPath().includes(host))close()
  }
  function escape(e){if(active&&e.key==='Escape'&&!root?.activeElement?.closest('.xterm')){close();e.stopImmediatePropagation()}}
  function update(){if(active)layout()}
  const observer=new win.MutationObserver(update)
  observer.observe(doc.documentElement,{attributes:true,attributeFilter:['class','data-theme','style']})
  const sidebar=new win.MutationObserver(()=>{
    if(!button.isConnected||!doc.querySelector(selector))sync()
  })
  sync()
  sidebar.observe(doc.body,{childList:true,subtree:true})
  win.addEventListener('pagehide',dispose)
  function dispose(){
    sidebar.disconnect()
    button.remove()
    win.removeEventListener('pagehide',dispose)
    observer.disconnect()
    doc.removeEventListener('click',click,true)
    doc.removeEventListener('keydown',escape,true)
    win.removeEventListener('resize',sync)
    win.removeEventListener('popstate',close)
    host?.remove(); delete win[key];unmount?.()
  }
  const api={button,close,dispose,get node(){return root}}
  doc.addEventListener('click',click,true)
  doc.addEventListener('keydown',escape,true)
  win.addEventListener('resize',sync)
  win.addEventListener('popstate',close)
  return win[key]=api
}
