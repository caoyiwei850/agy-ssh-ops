import React, {useState} from 'react'
import {createRoot} from 'react-dom/client'
import {flushSync} from 'react-dom'

const WORKBENCH_VERSION = typeof __SSH_OPS_VERSION__ !== 'undefined' ? __SSH_OPS_VERSION__ : '0.2.0'
const machines=[
  ['应用服务器','app-01','生产','在线','18%','3.2 / 8 GB','27 ms'],
  ['构建节点','build-02','研发','在线','46%','9.1 / 16 GB','12 ms'],
  ['备份服务器','backup-03','归档','离线','—','—','—']
]
const css=`
:host{display:block;color-scheme:light dark;font:14px/1.55 system-ui;color:light-dark(#20252e,#ecedef);background:light-dark(#fafbfc,#17181b);--line:light-dark(#dfe4eb,#393b41);--accent:light-dark(#155b92,#81c8ff);--paper:light-dark(white,#202227);--dim:light-dark(#626c7c,#acb5c3)}
*{box-sizing:border-box}main{max-width:1150px;margin:auto;padding:clamp(22px,5vw,64px)}
header,nav,section,article,footer{display:flex;align-items:center;gap:14px}
header,footer{justify-content:space-between}h1,h2,p{margin:0}h1{font-size:24px}h2{font-size:19px}
small,p,footer{color:var(--dim)}button{cursor:pointer;color:inherit;font:inherit;background:none;border:1px solid var(--line);padding:6px 14px;border-radius:9px}button:hover,button[aria-pressed=true]{background:color-mix(in srgb,var(--accent) 10%,transparent);color:var(--accent)}
section{align-items:stretch;margin:28px 0;gap:22px}aside{width:30%;min-width:180px}aside button{display:block;text-align:left;width:100%;padding:14px;margin-bottom:8px}small{display:block;font-size:12px}b{font-weight:600}
article{background:var(--paper);border:1px solid var(--line);border-radius:15px;padding:24px;flex:1;min-width:0;align-items:stretch;flex-direction:column}nav{border-bottom:1px solid var(--line);padding-bottom:12px}nav button{border:none}
dl{display:grid;grid-template-columns:1fr 1fr;gap:20px}dt{color:var(--dim)}dd{margin:2px 0;font-size:19px}pre{background:#111a24;color:#ade3d1;border-radius:9px;padding:18px;white-space:pre-wrap}footer{font-size:12px;border-top:1px solid var(--line);padding-top:16px}
@media(max-width:680px){section{flex-direction:column}aside{width:100%}nav{flex-wrap:wrap}}
`
function Page({close}){
  const [id,select]=useState(0),[tab,change]=useState(0)
  const [title,host,group,status,cpu,mem,delay]=machines[id]
  return <main><style>{css}</style><header><div><h1>SSH Ops</h1><p>原生工作台 · 模拟数据</p></div><button onClick={close}>返回　Esc</button></header>
  <section><aside>{machines.map(([label,name,g],i)=><button key={name} aria-pressed={id===i} onClick={()=>select(i)}><b>{label}</b><small>{g}　/　{name}</small></button>)}</aside>
  <article><header><h2>{title}</h2><span>{status}</span></header>
  <nav>{['概览','终端','文件'].map((x,i)=><button key={x} aria-pressed={tab===i} onClick={()=>change(i)}>{x}</button>)}</nav>
  {tab===0?<dl>{Object.entries({'分组':group,'主机':host,'CPU':cpu,'内存':mem,'延迟':delay}).map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>:status==='离线'?<p>模拟主机离线</p>:tab===1?<pre>{host} $ hostname{'\n'}{host}{'\n\n'}只读示例</pre>:<pre>/srv/{host}/{'\n'}├── config/{'\n'}└── logs/</pre>}
  </article></section><footer><span>本地演示 · 未连接服务器</span><span>v{WORKBENCH_VERSION}</span></footer></main>
}
function Inventory({rows,close,live,send,Deck,offline}){
  const [query,search]=useState(''),[group,filter]=useState('*'),[selected,select]=useState(0)
  const groups=Array.from(new Set(rows.map(x=>x.group)))
  const visible=rows.map((r,i)=>({...r,i})).filter(x=>(group==='*'||groups[Number(group)]===x.group)&&x.name.toLowerCase().includes(query.trim().toLowerCase()))
  const current=visible.find(x=>x.i===selected)??visible[0]
  return <main><style>{css+`
    input,select{font:inherit;color:inherit;background:var(--paper);border:1px solid var(--line);border-radius:8px;padding:9px;width:100%}
    nav{margin-top:24px}aside{max-height:55vh;overflow:auto;width:40%;padding-right:6px}
    article,aside button,dd{overflow-wrap:anywhere}dd{font-size:16px}dl{grid-template-columns:1fr}
  `}</style>
  <header><div><h1>SSH Ops</h1><p>服务器清单 · {live?'共享连接池':'只读快照'}</p></div><button onClick={close}>返回　Esc</button></header>

  {offline?<p role="alert">连接池暂不可用，编辑内容仍保留。请先复制未保存的修改。</p>:<>
  <nav><input type="search" aria-label="搜索服务器" placeholder="搜索服务器名称" value={query} onChange={e=>search(e.target.value)}/>
  <select aria-label="分组" value={group} onChange={e=>filter(e.target.value)}><option value="*">全部分组</option>{groups.map((g,i)=><option key={i} value={i}>{g??'未分组'}</option>)}</select></nav>
  <section><aside>{visible.map(x=><button key={x.i} aria-pressed={current.i===x.i} onClick={()=>select(x.i)}><b>{x.name}</b><small>{x.group??'未分组'}</small></button>)}</aside>
  <article>{current?<><h2>{current.name}</h2><dl><dt>所属分组</dt><dd>{current.group??'未分组'}</dd></dl><p>{current.reusable===undefined?'仅显示本地保存的资源，未探测连接状态。':current.reusable?'连接池中有可复用的 SSH 连接':'连接池中暂无可复用连接'}</p></>:<p>没有匹配的服务器</p>}</article></section>
  </>}
  <footer><span>{visible.length} / {rows.length} 台服务器</span><span>v{WORKBENCH_VERSION}</span></footer></main>
}
export function render(node,close,rows,live=false,send){
  const root=createRoot(node)
  function draw(data){
    const key=send?"manage":JSON.stringify(data?.map(r=>[r.name,r.group,r.key]))
    flushSync(()=>root.render(send&&typeof TerminalDeck!=="undefined"?<TerminalDeck send={send} rows={data??[]} offline={!data} close={close}/>:live&&!data&&!send?<main><style>{css}</style><header><h1>连接池暂不可用</h1><button onClick={close}>返回　Esc</button></header></main>:
      (data||send)?<Inventory offline={!data} Deck={typeof TerminalDeck==="undefined"?null:TerminalDeck} send={send} key={key} rows={data??[]} live={live} close={close}/>:<Page close={close}/>))
  }
  draw(rows)
  return Object.assign(()=>root.unmount(),{draw})
}
