import { useState } from 'react'
import {ArrowUp, Check, ChevronRight, Folder, FolderOpen, GitBranch, HardDrive, History} from 'lucide-react'
import {api,base,Icon,matches,Modal,ModalFoot,Alert,SearchBox,Tabs,useApp,useGet,Empty} from '../../shared/core'

export function Directory({value, change}:any){
 const {chats,work,close,remote}=useApp()
 const [q,Q]=useState(''),[path,P]=useState(value),[busy,B]=useState(false),[error,E]=useState('')
 const recent=[...new Set<string>(chats.map(c=>c.directory).filter(Boolean))]
 const [picked,select]=useState(value)
 const [tab,T]=useState(recent.length?0:1)
 const {data:roots}=useGet('workspace-directories')
 const home=roots?.homeDirectory
 const dir=path||home
 const {data:listing,error:failure}=useGet(tab&&dir?'workspace-directories?path='+encodeURIComponent(dir):undefined)
 const rows=tab?(listing?.directories||[]):recent.map(p=>({name:base(p),path:p}))
 const list=rows.filter(x=>matches(q,x.name,x.path))
 function browse(p){T(1);P(p);Q('');E('')}
 async function choose(p?:string){
  if(busy)return
  B(true);E('')
  try{
   if(!p){
    const picked=await api('system/pick-path',{mode:'directory',prompt:'选择工作区',defaultPath:dir})
    if(picked.cancelled)return
    p=picked.path
   }
   if(p===value)close()
   else await change(p)
  }catch(e:any){E(e.message)}finally{B(false)}
 }
 const absolute=q.startsWith('/')||q.startsWith('~/')
 const direct=q.replace(/^~\//,(home||'')+'/')
 return <Modal title="选择工作区" close={close}>
 <div className="line wrap"><Tabs items={[<><History/>最近使用</>,<><HardDrive/>浏览目录</>]} value={tab} on={v=>{Q('');T(v);E('')}}/><div className="grow"/>{remote?.authMode!=='paired_device'&&<button className="border" disabled={busy} onClick={()=>choose()}><FolderOpen/>从访达选择</button>}</div>
 <div onKeyDown={e=>{
  if(e.key==='Enter'&&e.target instanceof HTMLInputElement&&!e.nativeEvent.isComposing){
   if(absolute)browse(direct)
   else if(list.length===1)tab?browse(list[0].path):choose(list[0].path)
  }
 }}><SearchBox q={q} set={Q} hint="搜索文件夹或粘贴完整路径"/></div>
 {tab===1&&<div className="breadcrumbs line"><Icon i={ArrowUp} label="上一级目录" disabled={!listing?.parentPath} doIt={()=>browse(listing.parentPath)}/>
 <div className="line wrap">{dir?.split('/').map((part,i,parts)=>part&&<button key={i} onClick={()=>browse(parts.slice(0,i+1).join('/'))}>{part}<ChevronRight/></button>)}</div></div>}
 <div className="folders scroll">{absolute?<button onClick={()=>browse(direct)}><FolderOpen/>前往 {direct}</button>:list.map(x=>{
 const git=Object.values<any>(work).find(w=>w.workspaceDirectory===x.path)?.git
 return <div className="line" key={x.path}>
 <button className="grow" aria-pressed={!tab&&picked===x.path} disabled={busy} onClick={()=>tab?browse(x.path):select(x.path)}><Folder/><span className="grow"><b>{x.name}</b>{!tab&&<small>{x.path}</small>}</span>{git?.branch&&<small><GitBranch/>{git.branch}</small>}{x.path===value&&<small className="currentPath">当前</small>}{!tab&&picked===x.path&&<Check/>}{!!tab&&<ChevronRight/>}</button>
 {!tab&&<Icon i={ChevronRight} label={'浏览 '+x.name} doIt={()=>browse(x.path)}/>}</div>
 })}{!absolute&&!list.length&&<Empty>{failure?.message||(!listing&&tab?'正在读取目录…':q?'未找到文件夹':'没有子目录')}</Empty>}</div>
 <Alert>{error||failure?.message}</Alert>
 <ModalFoot close={close}><button className="primary" disabled={busy||!(tab?listing?.currentPath:picked)} onClick={()=>choose(tab?dir:picked)}><span className="cut">选择 {base((tab?dir:picked)||'')}</span></button></ModalFoot>
 </Modal>
}
