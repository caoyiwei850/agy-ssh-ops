import {randomUUID} from 'node:crypto'

// Only a capability returned by a confirmed open can address its own PTY.
// Never accept a service session ID or an arbitrary method from the renderer.
export function terminalSessions(service){
  const tabs=new Map()
  let stopped=false
  async function drop(token){
    const tab=tabs.get(token)
    if(!tab)return
    tabs.delete(token)
    clearTimeout(tab.timer)
    await service.closeSession({sessionId:tab.id})
  }
  function touch(token,tab){
    clearTimeout(tab.timer)
    tab.timer=setTimeout(()=>void drop(token),120000)
    tab.timer.unref()
  }
  async function open(conn){
    const result=await service.openSession({connectionId:conn.id,cols:90,rows:24},false)
    if(!result.ok)return {error:'shell'}
    const token=randomUUID()
    const tab={id:result.value.sessionId,conn}
    tabs.set(token,tab)
    if(stopped){await drop(token);return {error:'closed'}}
    touch(token,tab)
    return {ok:true,token}
  }
  async function exchange({token,action,input='',cols,rows,after}){
    const tab=tabs.get(token)
    if(!tab)return {error:'expired'}
    if(action==='close'){await drop(token);return {ok:true}}
    if(action!=='io'||typeof input!=='string'||input.length>8192||
       !Number.isSafeInteger(after)||after<0||
       !Number.isInteger(cols)||cols<2||cols>1000||!Number.isInteger(rows)||rows<1||rows>500)
      return {error:'invalid'}
    if(tab.busy)return {error:'busy'}
    touch(token,tab)
    tab.busy=true
    try{
      const sessionId=tab.id
      const session=service.sessions.get(sessionId)
      if(session&&!session.exited&&!tab.conn.dead){
        if(session.cols!==cols||session.rows!==rows)
          await service.resize({sessionId,cols,rows})
        if(input){
          const result=await service.write({sessionId,data:Buffer.from(input).toString('base64')})
          if(!result.ok)return {error:'write'}
        }
      }
      const res=await service.read({sessionId,after,timeoutMs:0})
      const {data='',offset=after,exit}=res.value??{}
      const ended=!res.ok||exit!=null||tab.conn.dead
      if(ended)await drop(token)
      return {ok:true,data,offset,ended,lost:tab.conn.dead||exit?.reason==='transport-lost'}
    }finally{tab.busy=false}
  }
  return {open,exchange,stop(){stopped=true;return Promise.all([...tabs.keys()].map(drop))}}
}
