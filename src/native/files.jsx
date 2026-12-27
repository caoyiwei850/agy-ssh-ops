import React,{useEffect,useRef,useState} from 'react'
import {transferFile} from '../client/files/transfer.js'
import {encodeBase64Bytes,decodeBase64Bytes} from '../client/api.js'
import {dirnameOf,joinPath,formatSize} from '../client/files/helpers.js'

const errors={expired:'文件授权已失效，请重新打开文件管理。',cancelled:'已取消',invalid:'请求无效，未执行操作。',
  'target-exists':'同名文件已存在，未覆盖。','editor-save-failed':'保存失败，远程文件可能已变化。请保留修改并重新核对。'}

export function Files({session,bridge,close,guard}){
  const [dir,setDir]=useState('/'),[entries,setEntries]=useState([]),[filter,search]=useState('')
  const [busy,setBusy]=useState(false),[message,notify]=useState(''),[progress,report]=useState(null)
  const [editor,edit]=useState(null),[menu,show]=useState(null)
  const picker=useRef(),task=useRef()
  const request=async body=>{
    const reply=await bridge.file(session.token,body)
    if(!reply?.ok)throw Object.assign(Error(errors[reply?.error]||'文件操作失败，请检查连接和权限。'),{code:reply?.error||'failed'})
    return reply.value
  }
  async function run(fn){
    if(task.current)return
    const ctrl=new AbortController()
    task.current=ctrl
    setBusy(true);show(null);notify('')
    try{await fn(ctrl.signal)}
    catch(e){notify(ctrl.signal.aborted?'传输已取消':e.message)}
    finally{report(null);setBusy(false);task.current=null}
  }
  async function list(path){
    const {entries}=await request({op:'list',path})
    setEntries(entries.filter(x=>x.name!=='.'&&x.name!=='..'&&!x.name.includes('/'))
      .sort((a,b)=>Number(b.isDirectory)-Number(a.isDirectory)||a.name.localeCompare(b.name)))
    setDir(path);search('')
  }
  useEffect(()=>{
    run(()=>list('/'))
    return ()=>{task.current?.abort();void bridge.file(session.token,{op:'leave'})}
  },[])
  const open=item=>run(async()=>{
    const path=joinPath(dir,item.name)
    if(item.isDirectory)return list(path)
    const {data,truncated}=await request({op:'read',path})
    if(truncated)throw Error('仅支持编辑 1 MiB 以内的文本，请下载后查看。')
    const bytes=decodeBase64Bytes(data)
    if(bytes.includes(0))throw Error('二进制文件请下载后查看。')
    let text
    try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)}
    catch{throw Error('仅支持 UTF-8 文本。')}
    if(/\r(?!\n)/.test(text)||(/\r\n/.test(text)&&/(^|[^\r])\n/.test(text)))throw Error('换行格式不统一，请下载后编辑。')
    const original=text.replaceAll('\r\n','\n')
    edit({path,expected:data,text:original,original,crlf:text.includes('\r\n')})
  })
  const save=()=>run(async()=>{
    const text=editor.crlf?editor.text.replaceAll('\n','\r\n'):editor.text
    const bytes=new TextEncoder().encode(text)
    if(bytes.length>1048576)throw Error('编辑内容超过 1 MiB。')
    const {backup}=await request({op:'save',path:editor.path,expected:editor.expected,data:encodeBase64Bytes(bytes)})
    edit(null);notify('已保存，备份位置 '+backup)
    await list(dir)
  })
  const transfer=(item,file)=>run(async signal=>{
    const path=joinPath(dir,item.name)
    if(file&&entries.some(e=>e.name===item.name))throw Error(errors['target-exists'])
    let destination
    if(!file&&window.showSaveFilePicker)destination=await window.showSaveFilePicker({suggestedName:item.name})
    else if(!file&&item.size>64*1024*1024)throw Error('大文件需要系统保存对话框。')
    report({name:item.name,sent:0,total:item.size})
    const result=await transferFile({call:(_,args)=>request({op:'transfer',args})},{
      connectionId:session.token,path,file,overwrite:false,destination,signal,
      onProgress:(sent,total)=>report({name:item.name,sent,total})})
    if(file)await list(dir)
    else if(!destination){
      const link=document.createElement('a')
      link.href=URL.createObjectURL(result);link.download=item.name;link.click()
      setTimeout(()=>URL.revokeObjectURL(link.href),60000)
    }
    notify((file?'上传完成 · ':destination?'下载完成 · ':'已交给浏览器保存 · ')+item.name)
  })
  const dirty=editor&&editor.text!==editor.original
  useEffect(()=>{
    guard.current={busy,dirty}
  },[busy,dirty])
  return <div className="sftp"  onClick={()=>show(null)} onKeyDown={e=>{if(e.key==='Escape')show(null)}}>
    <style>{'.sftp{position:relative;background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:16px;margin:0;overflow-wrap:anywhere}.sftp .line{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.sftp .grow{flex:1;min-width:0}.sftp button:disabled{opacity:.45;cursor:default}.sftp .item{border:0;text-align:left}.sftp textarea{box-sizing:border-box;width:100%;height:clamp(180px,52vh,920px);background:var(--paper);color:var(--ink);font:14px/1.6 monospace;padding:12px}.sftp .list{max-height:none}.sftp progress{width:100%}'}</style>
    {editor&&<div className="line"><b className="grow">文本编辑{dirty?' · 未保存':''}</b>
    <button disabled={busy} onClick={()=>{if(!dirty||window.confirm('放弃未保存的修改？'))edit(null)}}>返回目录</button></div>}
    {editor?<><p>{editor.path}</p><textarea aria-label="文件内容" disabled={busy} spellCheck={false} value={editor.text} onChange={e=>edit({...editor,text:e.target.value})}/>
    <button disabled={busy||!dirty} onClick={save}>保存并备份</button></>:<>
    <div className="line"><button disabled={busy||dir==='/'} onClick={()=>run(()=>list(dirnameOf(dir)))}>上级</button><code className="grow">{dir}</code>
    <button disabled={busy} onClick={()=>run(()=>list(dir))}>刷新</button>
    <input hidden type="file" ref={picker} onChange={e=>{const f=e.target.files[0];e.target.value='';if(f)transfer(f,f)}}/>
    <button disabled={busy} onClick={()=>picker.current.click()}>上传文件</button></div>
    <input type="search" aria-label="筛选当前目录" placeholder="筛选当前目录" value={filter} onChange={e=>search(e.target.value)}/>
    <div className="list">{entries.filter(x=>x.name.toLowerCase().includes(filter.toLowerCase())).map(x=>
      <div className="line" key={x.name} onContextMenu={e=>{e.preventDefault();show(x)}}>
        <button disabled={busy} className="grow item" onClick={()=>open(x)}><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke={x.isDirectory?'var(--accent)':'var(--dim)'} strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true"><path d={x.isDirectory?'M2 6V4h7l3 3h10v13H2z M2 10h20':'M5 3h9l5 5v13H5z M14 3v6h5 M8 13h8 M8 16h6'}/></svg>{x.name}</button>
        <small>{x.isDirectory?'目录':formatSize(x.size)}</small>
        {!x.isDirectory&&<button disabled={busy} onClick={()=>transfer(x)}>下载</button>}
        {menu===x&&<div className="line" style={{width:'100%',padding:6,background:'var(--line)'}}>
          <button disabled={busy} onClick={()=>open(x)}>{x.isDirectory?'打开目录':'编辑文本'}</button>
          <button onClick={()=>navigator.clipboard.writeText(joinPath(dir,x.name)).catch(()=>notify('无法复制路径'))}>复制路径</button>
          {!x.isDirectory&&<button disabled={busy} onClick={()=>transfer(x)}>下载文件</button>}</div>}
      </div>)}</div></>}
    {progress&&<><progress value={progress.sent} max={progress.total||1}/><small>{progress.name} · {formatSize(progress.sent)} / {formatSize(progress.total)}</small><button onClick={()=>task.current?.abort()}>取消传输</button></>}
    <p hidden={!busy&&!message} role="status">{busy&&!progress?'处理中…':message}</p>
  </div>
}
