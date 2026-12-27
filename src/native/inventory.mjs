import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
export function project(data){
  const table=x=>x&&typeof x==='object'&&!Array.isArray(x)
  const {profiles,groups}=data?.tables??{}
  if(data?.version!==1||data.name!=='ssh_ops_profiles'||!table(profiles)||!table(groups))
    throw Error('Unsupported inventory schema')
  const label=s=>{
    if(typeof s!=='string'||!s.trim())throw Error('Invalid resource label')
    return s
  }
  return Object.values(profiles).map(p=>({
    name:label(p.name),
    group:typeof p.groupId==='string'&&Object.hasOwn(groups,p.groupId)?label(groups[p.groupId].name):null
  })).sort((a,b)=>a.name.localeCompare(b.name,'zh-Hans-CN'))
}
export function inventory(){
  return project(JSON.parse(readFileSync(homedir()+'/.gemini/antigravity/plugin_data/ssh-ops/storage/ssh_ops_profiles.json','utf8')))
}
