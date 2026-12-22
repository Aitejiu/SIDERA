import {askConfirm} from '../../shared/core'
import {useEffect,useRef,useState,useSyncExternalStore} from 'react'
import {ArrowUp,ArrowUpCircle,CheckCircle2,RefreshCw,Copy,Clock3,LoaderCircle,CircleAlert,X} from 'lucide-react'
import {api,apiUrl,getActiveScopeGeneration,isActiveScopeOffline,clock,copyText,run,notice,useApp,runtimeEvents,Row} from '../../shared/core'

type Job=Row & {jobId:string,runtimeId:string,status:'queued'|'running'|'succeeded'|'failed'}
type State={
 items:Record<string,Row>,jobs:Job[],pending:string[],errors:Record<string,string>,
 checking:boolean,failed:boolean
}
let state:State={items:{},jobs:[],pending:[],errors:{},checking:false,failed:false}
const listeners=new Set<()=>void>()
const subscribe=(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn)}}
const snapshot=()=>state
const completed=new Set<string>()
const brands=new Map<string,string>()
function publish(change:Partial<State>){
 // The first snapshot can contain old successes. Only announce new completions.
 if(change.jobs){
  for(const job of change.jobs){
   if(job.status!=='succeeded'||completed.has(job.jobId))continue
   completed.add(job.jobId)
   if(Object.keys(state.items).length){
    notice((brands.get(job.kind)||job.kind)+' 已更新至 '+(job.currentVersion||job.targetVersion||'最新版本'))
   }
  }
 }
 state={...state,...change}
 listeners.forEach(fn=>fn())
}
const active=(j:Job)=>j.status==='queued'||j.status==='running'
const forId=(j:Job,id:string)=>j.runtimeId===id||j.updatedRuntimeId===id
const busy=(id:string)=>state.pending.includes(id)||state.jobs.some(j=>active(j)&&forId(j,id))
const unique=(jobs:Job[])=>Array.from(new Map(jobs.map(j=>[j.jobId,j])).values())

// Serialize snapshot reads. A change during a slow version check needs one trailing read.
let timer:number,again=false,started=false
let refreshCatalog:()=>Promise<void>
let currentOffline=false
let updatesEpoch=0
let currentScopeKey='self'
let observedScope=''
let observedOffline=false
let observedPrefix=''
let observedGeneration=-1
const liveScopePrefix=()=>apiUrl('')
const isCurrentScope=(gen:number,prefix:string)=>gen===getActiveScopeGeneration()&&prefix===apiUrl('')&&!isActiveScopeOffline()
let boundEvents:any
let boundChanged:any
let boundOpen:any
function detachUpdateEvents(){
 if(!boundEvents)return
 try{
  boundEvents.removeEventListener('runtimes.updates_changed',boundChanged)
  boundEvents.removeEventListener('open',boundOpen)
 }catch{}
 boundEvents=undefined
 boundChanged=undefined
 boundOpen=undefined
}
async function readUpdates(force=false){
 clearTimeout(timer)
 if(currentOffline)return
 const reqPrefix=liveScopePrefix()
 const reqGen=getActiveScopeGeneration()
 if(observedGeneration!==reqGen||observedPrefix!==reqPrefix||!isCurrentScope(reqGen,reqPrefix))return
 if(state.checking){again=true;return}
 const epoch=updatesEpoch
 const releaseStaleChecking=()=>{
  if(epoch===updatesEpoch&&!isCurrentScope(reqGen,reqPrefix)&&state.checking)publish({checking:false})
 }
 publish({checking:true})
 try{
  const {items,jobs}=await api('runtimes/updates?refresh='+(force?1:0))
  if(epoch!==updatesEpoch||!isCurrentScope(reqGen,reqPrefix)){releaseStaleChecking();return}
  const next=unique(Object.values<Job>(jobs))
  const changed=next.some(j=>j.status==='succeeded'&&!state.jobs.some(old=>old.jobId===j.jobId&&old.status==='succeeded'))
  const initialized=Object.keys(state.items).length>0
  publish({items,jobs:next,failed:false})
  if(changed&&initialized)void run(refreshCatalog)
 }catch{
  if(epoch===updatesEpoch&&isCurrentScope(reqGen,reqPrefix))publish({failed:true})
  else releaseStaleChecking()
 }finally{
  if(epoch!==updatesEpoch||!isCurrentScope(reqGen,reqPrefix)){releaseStaleChecking();return}
  publish({checking:false})
  if(again){again=false;void readUpdates()}
  else if(state.pending.length||state.jobs.some(active))timer=window.setTimeout(()=>{
   if(!isCurrentScope(reqGen,reqPrefix)||getActiveScopeGeneration()!==reqGen||liveScopePrefix()!==reqPrefix)return
   void readUpdates()
  },1800)
 }
}
function observe(refresh,scopeKey='self',offline=false){
 refreshCatalog=refresh
 const prefix=liveScopePrefix()
 const generation=getActiveScopeGeneration()
 if(observedScope!==scopeKey||observedOffline!==offline||observedPrefix!==prefix||observedGeneration!==generation){
  observedScope=scopeKey
  currentScopeKey=scopeKey
  observedOffline=offline
  observedPrefix=prefix
  observedGeneration=generation
  currentOffline=offline
  updatesEpoch+=1
  clearTimeout(timer)
  again=false
  started=false
  detachUpdateEvents()
  completed.clear()
  publish({items:{},jobs:[],pending:[],errors:{},checking:false,failed:false})
  if(offline)return
 }else{
  currentScopeKey=scopeKey
  currentOffline=offline
 }
 if(offline)return
 const events=runtimeEvents()
 if(!started||boundEvents!==events){
  detachUpdateEvents()
  started=true
  boundEvents=events
  boundChanged=()=>{void readUpdates()}
  let connected=false
  boundOpen=()=>{if(connected)void readUpdates();connected=true}
  events.addEventListener('runtimes.updates_changed',boundChanged)
  events.addEventListener('open',boundOpen)
 }
 void readUpdates()
}

const occupied='有活跃对话正在使用此运行时，请等待执行结束后重试。'
async function submit(ids:string[],single:boolean,refresh,go){
 if(currentOffline||!ids.length||ids.some(busy))return
 const submitEpoch=updatesEpoch
 const submitScopeKey=currentScopeKey
 const submitGen=getActiveScopeGeneration()
 const submitPrefix=liveScopePrefix()
 const isCurrentSubmit=()=>submitEpoch===updatesEpoch&&submitScopeKey===currentScopeKey&&isCurrentScope(submitGen,submitPrefix)&&!currentOffline
 const errors={...state.errors}
 ids.forEach(id=>delete errors[id])
 publish({pending:[...state.pending,...ids],errors})
 clearTimeout(timer)
 timer=window.setTimeout(()=>{
  if(!isCurrentScope(submitGen,submitPrefix))return
  const livePrefix=liveScopePrefix()
  if(livePrefix!==submitPrefix||(!listeners.size&&livePrefix!==observedPrefix))return
  void readUpdates()
 },1800)
 const id=ids[0]
 try{
  if(single){
   const result=await api('runtimes/'+id+'/update',{})
   if(!isCurrentSubmit())return
   if(result.updatedRuntimeId&&result.updatedRuntimeId!==id&&location.pathname==='/runtimes/'+id){
    await refresh()
    if(!isCurrentSubmit())return
    if(location.pathname==='/runtimes/'+id)go('runtimes/'+result.updatedRuntimeId)
   }
  }else{
   const {jobs}=await api('runtimes/updates/batch',{runtimeIds:ids})
   if(!isCurrentSubmit())return
   publish({jobs:unique([...state.jobs.filter(j=>!ids.includes(j.runtimeId)),...jobs])})
   if(!jobs.length)notice('没有可更新的运行时')
  }
 }catch(e:any){
  if(!isCurrentSubmit())return
  const message=e.status===409?occupied:'更新未完成，请稍后重试或在终端执行升级。'
  publish({errors:{...state.errors,[single?id:'batch']:message}})
  notice(message)
 }finally{
  if(submitEpoch!==updatesEpoch)return
  if(!isCurrentSubmit()){
   // Transitional stale owner before observe resets on re-entry: only release this request's pending placeholder.
   if(!isCurrentScope(submitGen,submitPrefix))publish({pending:state.pending.filter(i=>!ids.includes(i))})
   return
  }
  publish({pending:state.pending.filter(i=>!ids.includes(i))})
  void readUpdates()
 }
}

export function useUpdates(rt:Row[]){
 const {refresh,go,federation}=useApp()
 const {items,checking,failed,jobs,errors}=useSyncExternalStore(subscribe,snapshot)
 const ids=rt.map(x=>x.runtimeId+':'+x.version).join()
 const scopeKey=federation?.activeScopeKey??'self'
 const offline=Boolean(federation?.isOfflineSnapshot)
 currentScopeKey=scopeKey
 currentOffline=offline
 useEffect(()=>{
  for(const r of rt)brands.set(r.kind,r.brand.name)
  observe(refresh,scopeKey,offline)
 },[ids,scopeKey,offline])
 const item=id=>items[id]
 const targets=rt.filter(({runtimeId:id})=>item(id)?.updateAvailable&&item(id).canOneClickUpdate&&!busy(id))
 const count=targets.length
 const batch=async()=>{
  if(offline||currentOffline)return
  if(!await askConfirm({title:'批量更新 '+count+' 个本机运行时？',description:'同一包管理器的更新将依次执行。',action:'开始更新',
   detail:<div className="versionList">{targets.map(x=><div key={x.runtimeId} className="line"><b className="grow">{x.brand.name}</b><code>{x.version} → {item(x.runtimeId).latestVersion}</code></div>)}</div>}))return
  publish({errors:{...state.errors,batch:''}})
  void submit(targets.map(x=>x.runtimeId),false,refresh,go)
 }
 const update=async x=>{
  if(offline||currentOffline)return
  const brand=rt.find(r=>r.runtimeId===x.runtimeId)?.brand.name||x.kind
  if(await askConfirm({title:'更新 '+brand+' 运行时？',action:'立即更新',
   description:x.latestVersion?x.installedVersion+' → '+x.latestVersion:'当前版本 '+x.installedVersion+'，将通过内置更新通道升级。',
   detail:x.displayCommand&&<pre>{x.displayCommand}</pre>}))void submit([x.runtimeId],true,refresh,go)
 }
 return {item,count,failed,update,errors,busy,jobs,offline,
  button:<button type="button" className="border" disabled={checking||offline} onClick={()=>{if(!offline)void readUpdates(true)}}><RefreshCw className={checking?'spin':''}/>{checking?'检查中…':offline?'离线快照只读':'检查更新'}</button>,
  batch:<button className="primary" disabled={!count||failed||offline} onClick={batch}><ArrowUp/>全部更新 ({count})</button>}
}
const strip=s=>s.replace(/\x1b\[[\d;?]*[ -/]*[@-~]/g,'').replace(/\x1b\][^\x07]*\x07/g,'')
function CopyUpgrade({command}){
 return <button className="copyUpgrade" title={command} onClick={()=>run(async()=>{
  await copyText(command)
  notice('升级命令已复制')
 })}><Copy/>复制终端升级命令</button>
}
const labels={queued:'排队中…',running:'正在更新…',failed:'更新失败',succeeded:'更新完成'}
const dismissKey='astra:dismissed-update-jobs'
function dismissed():string[]{
 return JSON.parse(localStorage.getItem(dismissKey)||'[]')
}
function markRead(id:string){
 const ids=dismissed()
 if(!ids.includes(id))localStorage.setItem(dismissKey,JSON.stringify([...ids,id]))
}
export function Receipts({jobs,id}:{jobs:Job[],id?:string}){
 const {rt}=useApp()
 const shown=jobs.filter(j=>!id||forId(j,id)).sort((a,b)=>Number(active(b))-Number(active(a))||b.queuedAt.localeCompare(a.queuedAt))
 return <div className="updateQueue" aria-live="polite">{shown.map(j=>
  <Receipt key={j.jobId} job={j} name={rt.find(r=>r.kind===j.kind)?.brand.name||j.kind}/>
 )}</div>
}

function Receipt({job:j,name}:{job:Job,name:string}){
 const details=useRef<HTMLDetailsElement>(null)
 const [hidden,hide]=useState(()=>dismissed().includes(j.jobId))
 const [expanded,expand]=useState(false)
 const success=j.status==='succeeded'
 const id=j.jobId
 // Mark only successes actually rendered on this page, not background completions.
 useEffect(()=>{
  if(dismissed().includes(id)){hide(true);return}
  if(success)return ()=>markRead(id)
 },[id,success])
 useEffect(()=>{
  if(!success||hidden||expanded)return
  const timer=window.setTimeout(()=>{
   if(!details.current?.open){markRead(id);hide(true)}
  },12000)
  return ()=>clearTimeout(timer)
 },[id,success,hidden,expanded])
 if(hidden&&!active(j))return null
 const Icon={queued:Clock3,running:LoaderCircle,failed:CircleAlert,succeeded:CheckCircle2}[j.status]
 const end=j.currentVersion||j.targetVersion
 const migrated=j.migratedRuntimeConfigIds.length
 return <div className="updateReceipt">
  <details className={j.status} ref={details} onToggle={e=>expand(e.currentTarget.open)}>
   <summary><Icon className={j.status==='running'?'spin':''}/><b>{name}</b>{' '}
    <span className="receiptVersion">{j.previousVersion}{end&&end!==j.previousVersion?' → '+end:''}</span>
    <span>{j.strategyLabel} · {labels[j.status]}</span>
    {j.preferenceMigrated&&<span>首选版本已迁移</span>}
    {migrated>0&&<span>已迁移 {migrated} 个配置</span>}
   </summary>
   {j.errorMessage&&<p role="alert">{j.errorMessage}</p>}
   {j.status==='failed'&&j.displayCommand&&<CopyUpgrade command={j.displayCommand}/>}
   {j.outputSummary?<pre>{strip(j.outputSummary)}</pre>:<small>{j.displayCommand||j.strategyLabel}</small>}
  </details>
  {!active(j)&&<button className="icon" aria-label="关闭更新提示" title="关闭更新提示" onClick={e=>{
   e.preventDefault()
   e.stopPropagation()
   markRead(id)
   hide(true)
  }}><X/></button>}
 </div>
}
export function Updates({updates,id}){
 const x=updates.item(id),error=updates.errors[id],busy=updates.busy(id)
 const higher=x?.reason?.includes('更高版本')
 const label=higher?'已安装更高版本':({up_to_date:'已是最新',update_available:'发现新版本',self_managed:'内置更新通道',managed_externally:'随宿主应用更新',unsupported:'暂不支持检测',check_failed:'检查失败，请稍后重试'})[x?.status]
 const can=x?.canOneClickUpdate&&(x.updateAvailable||x.status==='self_managed')&&!higher
 return <div className="versionBand">
 {x?<div className="line wrap">{x.updateAvailable?<ArrowUpCircle/>:x.status==='up_to_date'?<CheckCircle2/>:null}
 <div className="grow"><b>{label}</b> {x.updateAvailable&&<span>{x.installedVersion} → {x.latestVersion}</span>}
 <small>{x.strategyLabel} · {clock(x.checkedAt)} 检查</small></div>
 {can&&<button className="primary" disabled={busy} onClick={()=>updates.update(x)}>{busy?(updates.jobs.some(j=>forId(j,id)&&j.status==='queued')?'排队中…':'正在更新…'):'一键更新'}</button>}</div>:<small>{updates.failed?'版本检查失败，请重试':'正在检测本机版本…'}</small>}
 {error&&<p role="alert">{error}</p>}
 {x?.displayCommand&&(error||x.updateAvailable||x.status==='check_failed')&&<CopyUpgrade command={x.displayCommand}/>}
 <Receipts jobs={updates.jobs} id={id}/>
 </div>
}
