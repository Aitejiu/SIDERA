import {type CSSProperties,useEffect,useState} from 'react'
import {CircleDollarSign,Layers,MessagesSquare,Database,RefreshCw} from 'lucide-react'
import {api,clock,Empty,Icon,Row,runtimeEvents,Tabs,useApp} from './core'

const short=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:2})
const compact=(n:number)=>short.format(n)
const exact=(n:number)=>n.toLocaleString('en-US')
const usd=(n:number)=>n>0&&n<0.01?'<$0.01':'$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
const pct=n=>n==null?'—':+(100*n).toFixed(1)+'%'
const scopes=['all','sidera','local']
const colors=['#597ade','#e29b4c','#41a486','#a580cf','#df7481','#4aa4c8','#bab04c','#989da7']

function Metrics({t}){
 return <div className="usageMetrics">
  <div><small><CircleDollarSign/>等价费用</small><strong title={'$'+t.costUsd}>{usd(t.costUsd)}</strong>
   <small>缓存节省 {usd(t.cacheSavingsUsd)}</small>
   {!!t.unpricedRequests&&<small className="unpriced">{exact(t.unpricedRequests)} 次未计价</small>}</div>
  <div><small><MessagesSquare/>对话与请求</small>
   <strong title={exact(t.sessions)+' 会话 · '+exact(t.requests)+' 次'}>{compact(t.sessions)} <span>会话 · </span>{compact(t.requests)} <span>次</span></strong>
   <small>成功 {compact(t.succeeded)} · 失败 {compact(t.failed)}</small></div>
  <div><small><Layers/>总 Token</small><strong title={exact(t.totalTokens)}>{compact(t.totalTokens)}</strong>
   <small>输入 {compact(t.inputTokens)} · 输出 {compact(t.outputTokens)}</small></div>
  <div><small><Database/>缓存命中率</small><strong>{pct(t.cacheHitRate)}</strong>
   <small>{t.cacheHitRate==null?'未报告':'读取 '+compact(t.cacheReadTokens)+' Token'}</small></div>
 </div>
}

function Trend({usage,metric,setMetric}){
 const [selected,highlight]=useState(''),[hover,focus]=useState<number|null>(null)
 const field=metric?'costUsd':'totalTokens'
 const format=metric?(n:number)=>n>=1000?'$'+compact(n):usd(n):compact
 const models:Row[]=[...usage.byModel].sort((a,b)=>b[field]-a[field])
 const entries=models.slice(0,7).map(m=>({
  key:m.modelKey,label:models.some(n=>n!==m&&n.modelId===m.modelId)?m.providerId+' / '+m.modelId:m.modelId
 }))
 if(models.length>7)entries.push({key:'others',label:'其他模型'})
 const points=usage.series.map(d=>{
  const values=entries.map(()=>0)
  for(const m of d.byModel){
   const index=entries.findIndex(x=>x.key===m.modelKey)
   values[index<0?7:index]+=m[field]
  }
  return {date:d.date,values,total:d[field]}
 })
 const max=Math.max(0,...points.map(d=>d.total))
 const step=10**Math.floor(Math.log10(max||1))
 const ceiling=max?Math.ceil(max/step)*step:1
 const x=i=>100*(i+.5)/points.length
 const day=hover==null?null:points[hover]
 const chosen=entries.some(x=>x.key===selected)
 return <section>
  <div className="line plotHeading"><h2 className="grow">用量趋势</h2>
   <Tabs value={metric} on={v=>{setMetric(v);highlight('')}} items={['Token','费用 ($)']}/></div>
  <div className="usageGraph">
   {(max?[0,1,2,3,4]:[0]).map(i=><div key={i} className="gridLine" style={{bottom:25*i+'%'}}><span>{format(ceiling*i/4)}</span></div>)}
   {!max&&<span className="noTrend">{metric?'暂无计价费用':'暂无 Token 用量'}</span>}
   {points.map((d,i)=>{
    const label=d.date+' · '+(metric?usd(d.total):exact(d.total)+' Token')
    return <button key={d.date} type="button" aria-label={label} className="dayBar"
      onMouseEnter={()=>focus(i)} onMouseLeave={()=>focus(null)} onFocus={()=>focus(i)} onBlur={()=>focus(null)}
      onClick={()=>focus(i)} onKeyDown={e=>{if(e.key==='Escape')focus(null)}}>
      <span style={{height:100*d.total/ceiling+'%'}}>
       {d.values.map((v,k)=>v>0&&<i key={k} style={{flex:v,background:colors[k],opacity:chosen&&entries[k].key!==selected ? .2 : 1}}/>)}
      </span>
    </button>
   })}
   {Array.from({length:Math.min(points.length,7)},(_,k)=>{
    const i=Math.round(k*(points.length-1)/6)
    return <span key={k} className="axisLabel" style={{left:'clamp(16px,'+x(i)+'%,100% - 16px)'}}>{points[i].date.slice(5).replace('-','/')}</span>
   })}
   {day&&hover!==null&&<div className="dayInfo" role="tooltip" style={{'--day-x':x(hover)+'%'} as CSSProperties}>
    <div className="line"><b className="grow">{day.date}</b>{metric?usd(day.total):exact(day.total)+' Token'}</div>
    {entries.map((e,k)=>day.values[k]>0&&<div key={e.key} className="line">
     <i style={{background:colors[k]}}/><span className="grow cut">{e.label}</span>{metric?usd(day.values[k]):exact(day.values[k])}
    </div>)}
   </div>}
  </div>
  <div className="modelLegend line wrap">{entries.map((e,k)=><button key={e.key} title={e.label}
   aria-pressed={e.key===selected} className={chosen&&e.key!==selected?'mutedModel':''}
   onClick={()=>highlight(e.key===selected?'':e.key)}><i style={{background:colors[k]}}/><span className="cut">{e.label}</span></button>)}</div>
 </section>
}

function Breakdown({usage,metric}){
 const {rt}=useApp()
 const [tab,setTab]=useState(0)
 const field=metric?'costUsd':'totalTokens'
 const rows=[...[usage.byModel,usage.byProvider,usage.byRuntimeKind,usage.byRole][tab]].sort((a,b)=>b[field]-a[field])
 return <section className="breakdown">
  <Tabs bar items={['按模型','按供应商','按运行时','按智能体']} value={tab} on={setTab}/>
  <div className="breakRow"><span>{['模型','供应商','运行时','智能体'][tab]}</span><span>会话</span><span>请求</span><span>Token</span><span>等价费用</span></div>
  {rows.map(m=>{
   const label=[m.modelId,m.providerId,rt.find(r=>r.kind===m.kind)?.brand.name||m.kind,m.name][tab]
   const key=[m.modelKey,m.providerId,m.kind,m.roleId][tab]
   return <div className="breakRow" key={key}>
    <div className="cut" title={label}>{label}{!tab&&<small className="cut">{m.providerId}</small>}</div>
    <span title={exact(m.sessions)}>{compact(m.sessions)}</span><span title={exact(m.requests)}>{compact(m.requests)}</span>
    <span title={exact(m.totalTokens)}>{compact(m.totalTokens)}</span>
    <span title={'$'+m.costUsd}>{m.priced===false?'未计价':usd(m.costUsd)}</span>
    <i style={{width:100*m[field]/(usage.totals[field]||1)+'%'}}/>
   </div>
  })}
  {!rows.length&&<Empty>暂无用量记录</Empty>}
 </section>
}

export function UsageTrend({kind}){
 const [range,setRange]=useState(0),[scope,setScope]=useState(0),[provider,setProvider]=useState('')
 const [metric,setMetric]=useState(0),[result,setResult]=useState<Row>({}),[error,setError]=useState('')
 const [refresh,setRefresh]=useState(0)
 const query=new URLSearchParams({kind,days:['7','30','90'][range],scope:scopes[scope]})
 if(provider)query.set('provider',provider)
 const path='runtimes/usage?'+query
 const usage=result.path===path?result.data:null
 useEffect(()=>{
  let request=0
  async function load(force=false){
   const current=++request
   try{
    const data=await api(path+'&refresh='+(force?1:0))
    if(current===request){setResult({path,data});setError('')}
   }catch(e:any){if(current===request)setError(e.message)}
  }
  const events=runtimeEvents()
  const reload=()=>load()
  events.addEventListener('runtimes.usage_updated',reload)
  load(refresh>0)
  return ()=>{request++;events.removeEventListener('runtimes.usage_updated',reload)}
 },[path,refresh])
 return <>
  <div className="usageControls line wrap">
   <Tabs value={range} on={v=>{setRange(v);setRefresh(0);setProvider('')}} items={['7 天','30 天','90 天']}/>
   <Tabs value={scope} on={v=>{setScope(v);setRefresh(0);setProvider('')}} items={['全部','仅 SIDERA','仅本机外部']}/>
   <div className="grow"/>
   <div className="line"><small>{usage&&(usage.refreshing?'刷新中…':clock(usage.computedAt)+' 更新')}</small>
   <Icon i={RefreshCw} label="刷新用量" doIt={()=>setRefresh(x=>x+1)}/></div>
  </div>
  <div className="providerPills line wrap">
   <button aria-pressed={!provider} onClick={()=>{setProvider('');setRefresh(0)}}>全部供应商</button>
   {result.data?.availableProviders.map(p=><button key={p.providerId} aria-pressed={p.providerId===provider}
    onClick={()=>{setProvider(p.providerId);setRefresh(0)}}>{p.providerId}</button>)}
  </div>
  {error&&<p role="alert">{error}</p>}
  {usage?<><Metrics t={usage.totals}/>
   <Trend usage={usage} metric={metric} setMetric={setMetric}/>
   <Breakdown usage={usage} metric={metric}/>
  </>:!error&&<Empty>正在读取用量…</Empty>}
 </>
}
