import {fileSessions} from './native-files.js'
import {terminalSessions} from './native-terminal.js'
import {createOpsHandler} from './native-ops.js'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer, createConnection } from 'node:net'
import { chmodSync, lstatSync } from 'node:fs'
import { once } from 'node:events'
import { endpoint, poolRows } from './native-pool.js'

const labels={files:'允许浏览、读取和下载远程文件 · ',save:'保存编辑并创建备份 · ',upload:'上传新文件 · ',terminal:'打开交互终端，允许键盘输入并运行已配置的登录命令 · ',connect:'连接',disconnect:'断开',reconnect:'重新连接'}
async function confirmMac(action,profile,path){
  if(process.platform!=='darwin')return false
  const target=JSON.stringify([profile.name,profile.username,profile.host,profile.port,...(path?[path]:[])])
  const script=`on run argv
    set reply to display dialog (item 1 of argv) with title "SSH Ops · 连接管理" buttons {"取消","允许"} default button "取消" cancel button "取消" giving up after 30
    if gave up of reply then return "timeout"
    return button returned of reply
  end run`
  const {stdout}=await promisify(execFile)('/usr/bin/osascript',['-e',script,'--',labels[action]+' SSH 服务器？\n'+target],{timeout:35000})
  return stdout.trim()==='允许'
}

export function controller(service,approve=confirmMac){
  const files=fileSessions(service,approve)
  const terminals=terminalSessions(service)
  const ops=createOpsHandler(service)
  const handles=new Map(),leases=new Map()
  let busy=false,closed=false
  function snapshot(){
    const table=service.requireProfileTable()
    for(const id of handles.keys())if(!table.get(id)){handles.delete(id);leases.delete(id)}
    return poolRows(service,(id,profile,conn)=>{
      const revision=JSON.stringify([profile,...(profile.proxyJump??[]).map(h=>h.profileId&&table.get(h.profileId))])
      if(handles.get(id)?.revision!==revision){
        handles.set(id,{revision,key:randomUUID()})
        leases.delete(id)
      }
      const lease=leases.get(id)
      const recovering=lease&&!conn&&!lease.conn.closing&&service.connections.get(lease.conn.id)===lease.conn&&(lease.conn.dead||lease.conn.connecting)
      if(lease&&lease.conn!==conn&&!recovering)leases.delete(id)
      const owned=conn&&lease?.conn===conn&&lease.epoch===service.nativeEpoch&&!conn.sessions.size&&!conn.tunnels.size&&!conn.sftp
      return {key:handles.get(id).key,state:recovering?'recovering':owned?'owned':leases.has(id)?'shared':'idle'}
    })
  }
  async function request(msg){
    if(closed)return {error:'closed'}
    if(msg?.action==='file')return files.request(msg)
    if(msg?.action==='ops')return ops.handle(msg.request)
    if(msg?.action==='io'||msg?.action==='close')return terminals.exchange(msg)
    if(msg==='list')return {rows:snapshot()}
    if(!msg||typeof msg!=='object'||Object.keys(msg).length!==2||typeof msg.key!=='string'||
       !['files','terminal','connect','disconnect','reconnect','release'].includes(msg.action))return {error:'invalid'}
    if(busy)return {error:'busy'}
    busy=true
    try{
      const {key,action}=msg
      const row=snapshot().find(r=>r.key===key)
      if(!row)return {error:'stale'}
      const id=[...handles].find(([,h])=>h.key===key)[0]
      if(action==='terminal'||action==='files'){
        const conn=leases.get(id)?.conn
        if(!conn||!row.reusable)return {error:'stale'}
        if(!await approve(action,service.requireProfileTable().get(id)).catch(()=>false))return {error:'cancelled'}
        if(closed||!snapshot().some(r=>r.key===key)||leases.get(id)?.conn!==conn)return {error:'stale'}
        if(action==='files')return files.open(conn,service.requireProfileTable().get(id),()=>
          !closed&&snapshot().some(r=>r.key===key)&&leases.get(id)?.conn===conn)
        return await terminals.open(conn)
      }
      if(action==='release'&&row.state==='shared'){leases.delete(id);return {ok:true}}
      if(action==='connect'?row.state!=='idle':row.state!=='owned'||action==='release')return {error:'protected'}
      const profile=service.requireProfileTable().get(id)
      if(!await approve(action,profile).catch(()=>false))return {error:'cancelled'}
      if(closed||snapshot().find(r=>r.key===key)?.state!==row.state)return {error:'stale'}
      if(action!=='connect'){
        const result=await service.disconnect({connectionId:leases.get(id).conn.id})
        if(!result.ok)return {error:'failed'}
        leases.delete(id)
        if(action==='disconnect')return {ok:true}
      }
      if(closed||!snapshot().some(r=>r.key===key))return {error:'stale'}
      const epoch=service.nativePending?null:service.nativeEpoch
      const prior=new Set(service.connections.keys())
      const result=await service.profileConnect({profileId:id,reuseExisting:true,readyTimeout:8000,retries:0},undefined,false)
      if(!result.ok)return {error:result.error.code==='credential-missing'?'credential':'failed'}
      const conn=service.connections.get(result.value.connectionId)
      if(!conn||closed||!snapshot().some(r=>r.key===key))return {error:'stale'}
      leases.set(id,{conn,epoch:prior.has(conn.id)?null:epoch})
      return {ok:true}
    }finally{busy=false}
  }
  return {request,stop(){closed=true;leases.clear();return Promise.all([terminals.stop(),files.stop()])}}
}

async function receive(socket,max){
  let data=''
  socket.setEncoding('utf8')
  for await(const chunk of socket){
    data+=chunk
    if(data.length>max)throw Error('Oversized message')
  }
  return JSON.parse(data)
}

export async function serveControl(service,dir,approve){
  const path=endpoint(dir,'ops.sock')
  const control=controller(service,approve)
  const sockets=new Set()
  const server=createServer({allowHalfOpen:true},async socket=>{
    sockets.add(socket)
    socket.once('close',()=>sockets.delete(socket))
    socket.on('error',()=>socket.destroy())
    socket.setTimeout(2000,()=>socket.destroy())
    try{
      const msg=await receive(socket,3*1024*1024)
      socket.setTimeout(50000)
      const reply=await control.request(msg)
      socket.end(JSON.stringify(reply))
    }catch{socket.destroy()}
  })
  server.maxConnections=6
  server.listen(path)
  await once(server,'listening')
  const close=()=>new Promise(done=>{
    const stopped=control.stop()
    server.close(()=>done(stopped))
    for(const s of sockets)s.destroy()
  })
  try{chmodSync(path,0o600)}catch(e){await close();throw e}
  return close
}

export async function operation(dir,msg){
  const path=endpoint(dir,'ops.sock')
  const stat=lstatSync(path)
  if(!stat.isSocket()||stat.uid!==process.getuid()||(stat.mode&0o077))throw Error('Unsafe socket')
  const socket=createConnection(path)
  const timer=setTimeout(()=>socket.destroy(Error('Timeout')),msg==='list'?2000:50000)
  try{
    socket.end(JSON.stringify(msg))
    return await receive(socket,8*2**20)
  }finally{clearTimeout(timer);socket.destroy()}
}
