import {useEffect,useState} from 'react'
import {ArrowUpCircle,CheckCircle2,RefreshCw,Copy} from 'lucide-react'
import {api,clock,run,notice,useApp} from './core'

export function useUpdates(rt){
 const [data,D]=useState<any>(),[busy,B]=useState(true),[force,F]=useState(0)
 const ids=rt.map(x=>x.runtimeId+':'+x.version).join()
 useEffect(()=>{
  let live=true
  B(true)
  api('runtimes/updates?refresh='+(force?1:0)).then(x=>live&&D(x)).catch(()=>live&&D({error:true})).finally(()=>live&&B(false))
  return()=>{live=false}
 },[ids,force])
 const item=id=>data?.items?.[id],count=rt.filter(x=>item(x.runtimeId)?.updateAvailable).length
 return {item,count,busy,failed:data?.error,button:<button disabled={busy} onClick={()=>F(n=>n+1)}><RefreshCw/>{busy?'检查中…':'检查更新'}</button>}
}
const strip=s=>s.replace(/\x1b\[[\d;?]*[ -/]*[@-~]/g,'').replace(/\x1b\][^\x07]*\x07/g,'')
export function Updates({info:x,failed}){
 const {refresh,go,seed}=useApp(),[receipt,R]=useState(seed.receipt),[error,E]=useState(''),[busy,B]=useState(false)
 async function update(){
  if(!confirm('确认更新本机运行时？'+(x.displayCommand?'\n'+x.displayCommand:'')))return
  E('');B(true)
  try{
   const result=await api('runtimes/'+x.runtimeId+'/update',{})
   R(result)
   await refresh()
   if(location.pathname==='/runtimes'||location.pathname==='/runtimes/'+x.runtimeId)go('runtimes/'+result.updatedRuntimeId,{receipt:result})
  }catch(e:any){E(e.status===409?'有活跃对话正在使用此运行时，请等待执行结束后重试。':'更新未完成，请稍后重试或在终端执行升级。')}
  finally{B(false)}
 }
 const higher=x?.reason?.includes('更高版本')
 const label=higher?'已安装更高版本':({up_to_date:'已是最新',update_available:'发现新版本',self_managed:'内置更新通道',managed_externally:'随宿主应用更新',unsupported:'暂不支持检测',check_failed:'检查失败，请稍后重试'})[x?.status]
 const can=x?.canOneClickUpdate&&(x.updateAvailable||x.status==='self_managed')&&!higher
 return <div className="versionBand">
 {x?<div className="line wrap">{x.updateAvailable?<ArrowUpCircle/>:x.status==='up_to_date'?<CheckCircle2/>:null}
 <div className="grow"><b>{label}</b> {x.updateAvailable&&<span>{x.installedVersion} → {x.latestVersion}</span>}
 <small>{x.strategyLabel} · {clock(x.checkedAt)} 检查</small></div>
 {can&&<button className="primary" disabled={busy} onClick={update}>{busy?'正在更新…':'一键更新'}</button>}</div>:<small>{failed?'版本检查失败，请重试':'正在检测本机版本…'}</small>}
 {error&&<p role="alert">{error}</p>}
 {x?.displayCommand&&(error||x.updateAvailable||x.status==='check_failed')&&<button className="copyUpgrade" title={x.displayCommand} onClick={()=>run(async()=>{await navigator.clipboard.writeText(x.displayCommand);notice('升级命令已复制')})}><Copy/>复制终端升级命令</button>}
 {receipt&&<details><summary>{receipt.updated?'更新完成':'版本未变化'} · {receipt.previousVersion} → {receipt.currentVersion}{receipt.preferenceMigrated?' · 首选版本已迁移':''} · 已迁移 {receipt.migratedRuntimeConfigIds.length} 个配置</summary><pre>{strip(receipt.outputSummary)}</pre></details>}
 </div>
}
