import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {browserTransferSchema} from '../service/browser-transfers.js'

const path=z.string().max(4096).startsWith('/').refine(p=>!p.includes('\0')&&!p.split('/').includes('..'))
const bytes=z.string().base64().max(1398104)
const schema=z.discriminatedUnion('op',[
  z.object({op:z.literal('list'),path}),
  z.object({op:z.literal('read'),path}),
  z.object({op:z.literal('save'),path,expected:bytes,data:bytes}),
  z.object({op:z.literal('transfer'),args:z.record(z.string(),z.unknown())}),
  z.object({op:z.literal('leave')})
])

export function fileSessions(service,approve){
  const grants=new Map()
  async function drop(token){
    const g=grants.get(token)
    if(!g)return
    clearTimeout(g.timer)
    grants.delete(token)
    await Promise.allSettled([...g.ids].map(id=>service.browserTransfers.request({action:'cancel',id})))
  }
  function touch(token,g){
    clearTimeout(g.timer)
    g.timer=setTimeout(()=>void drop(token),30*60*1000)
    g.timer.unref()
  }
  function open(conn,profile,valid){
    const token=randomUUID()
    const g={conn,profile,valid,ids:new Set()}
    grants.set(token,g)
    touch(token,g)
    return {ok:true,token}
  }
  async function request({token,request}){
    const g=grants.get(token)
    if(!g)return {error:'expired'}
    const parsed=schema.safeParse(request)
    if(!parsed.success)return {error:'invalid'}
    const {op,path:remote,expected,data,args}=parsed.data
    if(op==='leave'){await drop(token);return {ok:true}}
    if(g.busy)return {error:'busy'}
    const valid=()=>grants.has(token)&&g.valid()&&!g.conn.dead&&!g.conn.closing
    if(!valid()){await drop(token);return {error:'expired'}}
    touch(token,g)
    const connectionId=g.conn.id
    g.busy=true
    try{
      let result
      if(op==='list')result=await service.sftpList({connectionId,path:remote})
      if(op==='read')result=await service.sftpReadFile({connectionId,path:remote,maxBytes:1024*1024})
      if(op==='save'){
        if(!await approve('save',g.profile,remote).catch(()=>false))return {error:'cancelled'}
        if(!valid())return {error:'expired'}
        result=await service.sftpEditorSave({connectionId,path:remote,expected,data})
      }
      if(op==='transfer'){
        const input=browserTransferSchema.safeParse({...args,connectionId})
        if(!input.success)return {error:'invalid'}
        const a=input.data
        if(a.action==='upload'||a.action==='download'){
          if(!path.safeParse(a.path).success||a.overwrite)return {error:'invalid'}
          if(a.action==='upload'&&!await approve('upload',g.profile,a.path).catch(()=>false))return {error:'cancelled'}
          if(!valid())return {error:'expired'}
        }else if(!g.ids.has(a.id))return {error:'expired'}
        result=await service.browserTransfers.request(a)
        if(result.ok&&result.value.id){
          if(!valid()){
            await service.browserTransfers.request({action:'cancel',id:result.value.id})
            return {error:'expired'}
          }
          g.ids.add(result.value.id)
        }
        if(a.action==='finish'||a.action==='cancel')g.ids.delete(a.id)
      }
      return result.ok?{ok:true,value:result.value}:{error:result.error.code}
    }finally{g.busy=false}
  }
  return {open,request,stop:()=>Promise.all([...grants.keys()].map(drop))}
}
