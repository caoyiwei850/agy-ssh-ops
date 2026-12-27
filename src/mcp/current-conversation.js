import {readFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'

// Read only the local window list. Never open a debugger session or guess
// from hook timestamps, which can belong to a background conversation.
export function conversationFromPages(pages){
  const windows=pages.filter(p=>p.type==='page'&&/(^| - )Antigravity$/.test(p.title)&&/^http:\/\/127\.0\.0\.1:\d+\//.test(p.url))
  if(windows.length!==1)return null
  return /^\/c\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/?$/i.exec(new URL(windows[0].url).pathname)?.[1]??null
}

export async function currentConversation(){
  try{
    const file=join(homedir(),'Library/Application Support/Antigravity/DevToolsActivePort')
    const port=Number((await readFile(file,'utf8')).split('\n')[0])
    if(!Number.isInteger(port)||port<1||port>65535)return null
    const response=await fetch('http://127.0.0.1:'+port+'/json/list',{redirect:'error',signal:AbortSignal.timeout(800)})
    return response.ok?conversationFromPages(await response.json()):null
  }catch{return null}
}

export async function currentPin(service,args,resolve=currentConversation){
  const conversationId=await resolve()
  const pinnedConnectionId=conversationId?service.pinnedTarget(conversationId)??null:null
  if(args.method==='currentConversation')return {ok:true,value:{conversationId,pinnedConnectionId}}
  if(!conversationId||conversationId!==args.args?.conversationId||pinnedConnectionId!==args.args?.expected)
    return {ok:false,error:{code:'changed',message:'当前对话或绑定已变化，请重新点击图钉。'}}
  const connectionId=pinnedConnectionId===null?args.args.connectionId:null
  if(pinnedConnectionId===null&&(!connectionId||typeof connectionId!=='string'))
    return {ok:false,error:{code:'missing',message:'请先选择已连接的服务器。'}}
  return service.selectConnection({conversationId,connectionId})
}
