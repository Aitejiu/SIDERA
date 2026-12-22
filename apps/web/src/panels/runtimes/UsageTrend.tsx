import {type CSSProperties,useEffect,useMemo,useRef,useState} from 'react'
import {CircleDollarSign,Layers,MessagesSquare,Database,RefreshCw,Pin,X} from 'lucide-react'
import {api,clock,Empty,Icon,Row,runtimeEvents,Tabs,useApp,notice} from '../../shared/core'

const short=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:2})
const compact=(n:number)=>short.format(Number.isFinite(n)?n:0)
const exact=(n:number)=>(Number.isFinite(n)?n:0).toLocaleString('en-US')
const safeNum=(n:any)=>typeof n==='number'&&Number.isFinite(n)&&n>=0?n:0
const usd=(n:number)=>{
 if(typeof n!=='number'||!Number.isFinite(n))return '$0.00'
 const abs=Math.abs(n)
 if(abs>0&&abs<0.01){
  if(abs>=0.000001)return '$'+n.toLocaleString('en-US',{minimumFractionDigits:3,maximumFractionDigits:6})
  return '$'+n.toExponential(2)
 }
 return '$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
}
function axisUsd(n:number,ceiling:number){
 if(!Number.isFinite(n))return '$0.00'
 if(n===0)return '$0.00'
 const quarter=ceiling>0?ceiling/4:Math.abs(n)
 if(quarter>=0.01)return '$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
 if(quarter>=0.000001){
  for(let d=3;d<=8;d++){
   if(n.toFixed(d)!==(n+quarter).toFixed(d))return '$'+n.toFixed(d)
  }
  return '$'+n.toFixed(8)
 }
 return '$'+n.toExponential(2)
}
const pct=n=>n==null?'—':+(100*n).toFixed(1)+'%'
const scopes=['all','sidera','local']
const lightColors=['#597ADE','#E29B4C','#41A486','#A580CF','#DF7481','#4AA4C8','#BAB04C','#989DA7']
const darkColors=['#8FA9FF','#F3B970','#66C6A4','#C2A1ED','#F397A2','#76C3DD','#D5C96B','#A8AFBB']
const EMPTY_USAGE:any={totals:{},series:[],byModel:[],byProvider:[],byRuntimeKind:[],byRole:[]}

type UsageFocus=
 | {readonly kind:'model';readonly key:string;readonly label:string}
 | {readonly kind:'others';readonly key:'others';readonly label:'其他模型'}
 | {readonly kind:'provider';readonly key:string;readonly label:string}
 | {readonly kind:'runtime';readonly key:string;readonly label:string}

type PreviewState={readonly focus:UsageFocus;readonly source:string}

const sameFocus=(a:UsageFocus|null,b:UsageFocus|null)=>Boolean(a&&b&&a.kind===b.kind&&a.key===b.key)

function computeCeiling(max:number){
 if(!(max>0)||!Number.isFinite(max))return 0
 const step=10**Math.floor(Math.log10(max))
 const ratio=max/step
 let rounded=Math.ceil(ratio)
 if(Math.abs(ratio-Math.round(ratio))<=Math.max(1e-9,Math.abs(ratio)*1e-9))rounded=Math.round(ratio)
 const value=rounded*step
 return Number.isFinite(value)?Number(value.toPrecision(12)):0
}

function Metrics({t}:{t:Row}){
 return <div className="usageMetrics">
  <div><small><CircleDollarSign/>等价费用</small><strong title={'$'+t.costUsd}>{usd(t.costUsd)}</strong>
   <small>缓存节省 {usd(t.cacheSavingsUsd)}</small>
   {!!t.unpricedRequests&&<small className="unpriced">{exact(t.unpricedRequests)} 次未计价</small>}</div>
  <div><small><MessagesSquare/>对话与请求</small>
   <strong title={exact(t.sessions)+' 会话 · '+exact(t.requests)+' 次'}>{compact(t.sessions)} <span>会话 · </span>{compact(t.requests)} <span>次</span></strong>
   <small>成功 {compact(t.succeeded??0)} · 失败 {compact(t.failed??0)}</small></div>
  <div><small><Layers/>总 Token</small><strong title={exact(t.totalTokens)}>{compact(t.totalTokens)}</strong>
   <small>输入 {compact(t.inputTokens)} · 输出 {compact(t.outputTokens)}</small></div>
  <div><small><Database/>缓存命中率</small><strong>{pct(t.cacheHitRate)}</strong>
   <small>{t.cacheHitRate==null?'未报告':'读取 '+compact(t.cacheReadTokens)+' Token'}</small></div>
 </div>
}

function useModelIndex(usage:any,metric:number,colors:readonly string[]){
 return useMemo(()=>{
  const field=metric?'costUsd':'totalTokens'
  const series:any[]=Array.isArray(usage?.series)?usage.series:[]
  const rows:Row[]=Array.isArray(usage?.byModel)?usage.byModel:[]
  const models=[...rows].sort((a,b)=>safeNum(b[field])-safeNum(a[field])||String(a.modelKey??a.modelId??'').localeCompare(String(b.modelKey??b.modelId??'')))
  const modelIdCounts=new Map<string,number>()
  for(const m of models){const id=String(m.modelId??m.model??'');modelIdCounts.set(id,(modelIdCounts.get(id)||0)+1)}
  const labelOf=(m:Row)=>{
   const id=String(m.modelId??m.model??m.modelKey??'模型')
   const provider=String(m.providerId??m.provider??'unknown')
   return (modelIdCounts.get(id)||0)>1?provider+' / '+id:id
  }
  const labelByKey=new Map<string,string>()
  for(const m of models){labelByKey.set(String(m.modelKey??`${m.providerId}/${m.modelId}`),labelOf(m))}
  const top=models.slice(0,7)
  const tail=models.slice(7)
  const entries:any[]=top.map((m,i)=>({
   key:String(m.modelKey??`${m.providerId}/${m.modelId}`),
   kind:'model' as const,
   label:labelOf(m),
   fullLabel:String(m.modelId??m.model)+' ('+String(m.providerId??'unknown')+')',
   providerId:String(m.providerId??'unknown'),
   modelId:String(m.modelId??m.model??''),
   idx:i,
   color:colors[i]||colors[7],
   totalTokens:safeNum(m.totalTokens),
   costUsd:safeNum(m.costUsd),
   model:m,
  }))
  if(tail.length>0){
   entries.push({
    key:'others',
    kind:'others' as const,
    label:'其他模型',
    fullLabel:'其他模型',
    idx:7,
    totalTokens:tail.reduce((s,m)=>s+safeNum(m.totalTokens),0),
    costUsd:tail.reduce((s,m)=>s+safeNum(m.costUsd),0),
   })
  }
  const tailKeys=new Set(tail.map(m=>String(m.modelKey??`${m.providerId}/${m.modelId}`)))
  const days=series.map((d:any)=>({
   date:String(d.date),
   raw:d,
   byModel:new Map<string,{tokens:number;cost:number;providerId?:string;modelId?:string}>(),
   byProvider:new Map<string,{tokens:number;cost:number}>(),
   byRuntimeKind:new Map<string,{tokens:number;cost:number}>(),
  }))
  const daysByDate=new Map<string,typeof days[number]>()
  for(const day of days){
   daysByDate.set(day.date,day)
   const rawModels:any[]=Array.isArray(day.raw.byModel)?day.raw.byModel:[]
   for(const slice of rawModels){
    const key=String(slice.modelKey??`${slice.providerId}/${slice.modelId}`)
    const prev=day.byModel.get(key)||{tokens:0,cost:0,providerId:slice.providerId,modelId:slice.modelId}
    prev.tokens+=safeNum(slice.totalTokens)
    prev.cost+=safeNum(slice.costUsd)
    if(prev.providerId===undefined&&slice.providerId!==undefined)prev.providerId=slice.providerId
    if(prev.modelId===undefined&&slice.modelId!==undefined)prev.modelId=slice.modelId
    day.byModel.set(key,prev)
   }
   const rawProviders:any[]=Array.isArray(day.raw.byProvider)?day.raw.byProvider:[]
   if(rawProviders.length){
    for(const slice of rawProviders){
     const key=String(slice.providerId)
     const prev=day.byProvider.get(key)||{tokens:0,cost:0}
     prev.tokens+=safeNum(slice.totalTokens)
     prev.cost+=safeNum(slice.costUsd)
     day.byProvider.set(key,prev)
    }
   }else{
    for(const slice of rawModels){
     if(slice.providerId===undefined)continue
     const key=String(slice.providerId)
     const prev=day.byProvider.get(key)||{tokens:0,cost:0}
     prev.tokens+=safeNum(slice.totalTokens)
     prev.cost+=safeNum(slice.costUsd)
     day.byProvider.set(key,prev)
    }
   }
   const rawKinds:any[]=Array.isArray(day.raw.byRuntimeKind)?day.raw.byRuntimeKind:[]
   for(const slice of rawKinds){
    const key=String(slice.kind)
    const prev=day.byRuntimeKind.get(key)||{tokens:0,cost:0}
    prev.tokens+=safeNum(slice.totalTokens)
    prev.cost+=safeNum(slice.costUsd)
    day.byRuntimeKind.set(key,prev)
   }
  }
  const modelColor=(key:string)=>{
   const inTop=entries.findIndex(e=>e.kind==='model'&&e.key===key)
   return inTop>=0?colors[inTop]:colors[7]
  }
  const focusLabel=(focus:UsageFocus|null)=>{
   if(!focus)return '全部模型'
   if(focus.kind==='model')return labelByKey.get(focus.key)||focus.label
   return focus.label
  }
  function valuesFor(focus:UsageFocus|null,day:typeof days[number]){
   const out:Array<{key:string;label:string;color:string;tokens:number;cost:number;value:number}>= []
   if(!focus){
    const rawTotal=day.raw[field]
    const valid=typeof rawTotal==='number'&&Number.isFinite(rawTotal)&&rawTotal>=0
    let total=valid?rawTotal:0
    if(entries.length>0){
     for(const entry of entries){
      let tokens=0,cost=0
      if(entry.kind==='others'){
       for(const [k,v] of day.byModel){if(tailKeys.has(k)){tokens+=v.tokens;cost+=v.cost}}
      }else{
       const v=day.byModel.get(entry.key)
       if(v){tokens=v.tokens;cost=v.cost}
      }
      const value=metric?cost:tokens
      out.push({key:entry.key,label:entry.label,color:entry.color||colors[7],tokens,cost,value:value>0?value:0})
     }
    }else if(day.byModel.size>0){
     for(const [k,v] of day.byModel){
      const row=models.find(m=>String(m.modelKey??`${m.providerId}/${m.modelId}`)===k)
      const value=metric?v.cost:v.tokens
      out.push({key:k,label:row?labelOf(row):k,color:modelColor(k),tokens:v.tokens,cost:v.cost,value:value>0?value:0})
     }
    }
    return {segments:out,tokens:safeNum(day.raw.totalTokens),cost:safeNum(day.raw.costUsd),value:total,incomplete:typeof rawTotal==='number'&&(!Number.isFinite(rawTotal)||rawTotal<0)}
   }
   let tokens=0,cost=0
   if(focus.kind==='model'){
    const v=day.byModel.get(focus.key)
    if(v){tokens=v.tokens;cost=v.cost}
    const value=metric?cost:tokens
    if(value>0)out.push({key:focus.key,label:focusLabel(focus),color:modelColor(focus.key),tokens,cost,value})
   }else if(focus.kind==='others'){
    for(const [k,v] of day.byModel){if(tailKeys.has(k)){tokens+=v.tokens;cost+=v.cost}}
    const value=metric?cost:tokens
    if(value>0)out.push({key:'others',label:'其他模型',color:colors[7],tokens,cost,value})
   }else if(focus.kind==='provider'){
    const v=day.byProvider.get(focus.key)
    if(v){tokens=v.tokens;cost=v.cost}
    const value=metric?cost:tokens
    if(value>0)out.push({key:focus.key,label:focus.label,color:colors[0],tokens,cost,value})
   }else{
    const v=day.byRuntimeKind.get(focus.key)
    if(v){tokens=v.tokens;cost=v.cost}
    const value=metric?cost:tokens
    if(value>0)out.push({key:focus.key,label:focus.label,color:colors[0],tokens,cost,value})
   }
   return {segments:out,tokens,cost,value:metric?cost:tokens,incomplete:false}
  }
  const totalsForFocus=(focus:UsageFocus|null)=>{
   if(!focus)return {tokens:safeNum(usage?.totals?.totalTokens),costUsd:safeNum(usage?.totals?.costUsd)}
   let tokens=0,cost=0
   for(const day of days){
    const v=valuesFor(focus,day)
    tokens+=v.tokens;cost+=v.cost
   }
   return {tokens,costUsd:cost}
  }
  return {field,series,models,entries,tailKeys,labelByKey,days,daysByDate,valuesFor,totalsForFocus,focusLabel,modelColor,hasOthers:tail.length>0,palette:colors}
 },[usage,metric])
}

function DayGraph({usage,metric,index,effectiveFocus,day,setDay,dayOwnerRef,previewFocus,pin,legendHandlers,headingRef}:any){
 const {field,series,entries,days,daysByDate,valuesFor,focusLabel}=index
 const barRefs=useRef<Record<string,HTMLButtonElement|null>>({})
 const points=days.map((dayData:any)=>{
  const result=valuesFor(effectiveFocus,dayData)
  const value=Number.isFinite(result.value)&&result.value>0?result.value:0
  return {date:dayData.date,...result,value,dayData}
 })
 const max=Math.max(0,...points.map((p:any)=>p.value))
 const ceiling=computeCeiling(max)
 const x=(i:number)=>points.length?100*(i+0.5)/points.length:0
 const activeDate=day||points[0]?.date||null
 const activeIndex=day?points.findIndex((p:any)=>p.date===day):-1
 const dayPoint=activeIndex>=0?points[activeIndex]:null
 const tooltipId='usage-day-info'
 const axisLevels=max>0?[1,2,3,4]:[]
 const focusInfo=effectiveFocus?effectiveFocus:null
 const unpricedModel=focusInfo?.kind==='model'?index.models.find((m:Row)=>String(m.modelKey??`${m.providerId}/${m.modelId}`)===focusInfo.key):null
 const emptyMessage=metric
  ? (unpricedModel&&unpricedModel.priced===false?'该模型暂无计价数据':(safeNum(usage?.totals?.requests)===0?'所选时段暂无用量':'暂无计价费用'))
  : '所选时段暂无 Token 用量'
 const moveDay=(nextIndex:number,event?:any)=>{
  const point=points[nextIndex]
  if(!point)return
  dayOwnerRef.current='key:'+point.date
  setDay(point.date)
  barRefs.current[point.date]?.focus?.()
  event?.preventDefault?.()
 }
 return <section className="usageTrend" data-has-focus={pin?'true':undefined} onKeyDown={e=>{
  if(e.key==='Escape'&&(pin||day||previewFocus)){
   e.preventDefault();e.stopPropagation();
   legendHandlers.clearAll()
  }
 }}>
  <div className="line plotHeading"><h2 className="grow" ref={headingRef} tabIndex={-1}>用量趋势</h2>
   <Tabs value={metric} on={v=>{if(v!==metric)legendHandlers.setMetric(v)}} items={['Token','费用 ($)']}/></div>
  <TrendFocus usage={usage} metric={metric} focus={effectiveFocus} pin={pin} totals={index.totalsForFocus(effectiveFocus)} focusLabel={index.focusLabel} unpriced={unpricedModel?.priced===false} onReset={legendHandlers.resetFromButton}/>
  <div className="usageGraph">
   <div className="gridBase" style={{bottom:'0%'}}><span>{metric?axisUsd(0,ceiling):'0'}</span></div>
   {axisLevels.map(level=>{
    const value=ceiling*level/4
    return <div key={level} className="gridLine" style={{bottom:25*level+'%'}}><span>{metric?axisUsd(value,ceiling):compact(value)}</span></div>
   })}
   {!max&&<span className="noTrend" title={unpricedModel?.priced===false?'该模型暂无计价数据':undefined}>{emptyMessage}</span>}
   {points.map((point:any,i:number)=>{
    const label=point.date+' · '+(metric?usd(point.value):exact(point.value)+' Token')
    const pctHeight=ceiling>0?Math.min(100,Math.max(0,(point.value/ceiling)*100))+'%':'0%'
    return <button key={point.date} ref={el=>{barRefs.current[point.date]=el}} type="button" aria-label={label}
     aria-describedby={day===point.date?tooltipId:undefined}
     tabIndex={activeDate===point.date?0:-1} className="dayBar"
     onMouseEnter={()=>{dayOwnerRef.current='hover:'+point.date;setDay(point.date)}}
     onMouseLeave={()=>{if(dayOwnerRef.current==='hover:'+point.date){dayOwnerRef.current=null;setDay(null)}}}
     onFocus={()=>{dayOwnerRef.current='focus:'+point.date;setDay(point.date)}}
     onBlur={()=>{if(dayOwnerRef.current==='focus:'+point.date){dayOwnerRef.current=null;setDay(null)}}}
     onClick={()=>{
      if(day===point.date&&dayOwnerRef.current==='click:'+point.date){dayOwnerRef.current=null;setDay(null);return}
      dayOwnerRef.current='click:'+point.date;setDay(point.date)
     }}
     onKeyDown={e=>{
      if(e.key==='ArrowRight'){e.preventDefault();moveDay(Math.min(points.length-1,i+1),e)}
      else if(e.key==='ArrowLeft'){e.preventDefault();moveDay(Math.max(0,i-1),e)}
      else if(e.key==='Home'){e.preventDefault();moveDay(0,e)}
      else if(e.key==='End'){e.preventDefault();moveDay(points.length-1,e)}
     }}>
     <span style={{height:pctHeight}}>
      {point.segments.map((seg:any,k:number)=>seg.value>0&&<i key={seg.key||k} style={{flex:seg.value,background:seg.color}}/>)}
     </span>
    </button>
   })}
   {points.length>0&&(()=>{
    const isNarrow=typeof window!=='undefined'&&(window.matchMedia?.('(max-width: 600px)').matches||window.innerWidth<=600)
    const labelCount=Math.min(points.length,isNarrow?4:7)
    const indexes=labelCount===1?[0]:Array.from({length:labelCount},(_,k)=>Math.round(k*(points.length-1)/(labelCount-1)))
    return [...new Set(indexes)].map((i,k)=>{
     const point=points[i]
     if(!point)return null
     return <span key={point.date+':'+k} className="axisLabel" style={{left:'clamp(16px,'+x(i)+'%,100% - 16px)'}}>{point.date.slice(5).replace('-','/')}</span>
    })
   })()}
   {dayPoint&&day&&<div id={tooltipId} className="dayInfo" role="tooltip" style={{'--day-x':x(activeIndex)+'%'} as CSSProperties}>
    <div className="line"><b className="grow">{dayPoint.date}</b>{dayPoint.incomplete?'数据不完整':metric?(unpricedModel?.priced===false?'未计价':usd(dayPoint.value)):exact(dayPoint.value)+' Token'}</div>
    <div className="line dayInfoTotals"><span className="grow cut">{focusInfo?focusLabel(focusInfo):'全部模型'}</span><span>{unpricedModel?.priced===false?'未计价':usd(dayPoint.cost)} · {exact(dayPoint.tokens)} Token</span></div>
    {dayPoint.segments.filter((seg:any)=>seg.value>0||effectiveFocus).map((seg:any,k:number)=>
     <div key={seg.key||k} className="line">
      <i style={{background:seg.color}}/><span className="grow cut">{seg.label}</span>
      {metric?(seg.cost>0&&seg.cost<0.01?usd(seg.cost):usd(seg.cost)):exact(seg.tokens)}
      {seg.value===0&&metric&&!(seg.cost>0)&&unpricedModel?.priced===false?'未计价':''}
     </div>
    )}
   </div>}
  </div>
  <div className="modelLegend line wrap">{entries.map((entry:any,k:number)=>{
   const target:UsageFocus=entry.kind==='others'
    ?{kind:'others',key:'others',label:'其他模型'}
    :{kind:'model',key:entry.key,label:entry.label}
   const source='legend:'+entry.key
   const pinned=sameFocus(pin,target)
   const previewed=sameFocus(previewFocus,target)
   return <button key={entry.key} type="button" title={entry.fullLabel}
    aria-label={`${entry.fullLabel}，${usage?.days??series.length} 天，费用 ${usd(entry.costUsd)}，${exact(entry.totalTokens)} Token`}
    aria-pressed={pinned} data-focus-key={entry.key} data-pinned={pinned?'true':'false'} data-preview={previewed?'true':'false'}
    className={(pinned?'pinned ':'')+(previewed?'previewing ':'')}
    onMouseEnter={()=>legendHandlers.enter(target,source)}
    onMouseLeave={e=>legendHandlers.leave(source,e)}
    onFocus={()=>legendHandlers.enter(target,source)}
    onBlur={e=>legendHandlers.leave(source,e)}
    onClick={e=>legendHandlers.togglePin(target,source,e)}>
    <i style={{background:entry.color||index.palette[7]}}/><span className="cut">{entry.label}</span>
    <span className="legendPinSlot">{pinned&&<Pin aria-hidden="true"/>}</span>
   </button>
  })}</div>
 </section>
}

function TrendFocus({usage,metric,focus,pin,totals,focusLabel,unpriced,onReset}:any){
 const days=Array.isArray(usage?.series)&&usage.series.length?usage.series.length:(Number(usage?.days)||0)
 const locked=Boolean(pin&&(!focus||sameFocus(pin,focus)))
 const prefix=pin&&locked?'已锁定：':focus?'当前聚焦：':''
 const label=prefix+(focus?focusLabel(focus):'全部模型')
 const text=`${label} · ${days} 天共 ${unpriced?'未计价':usd(totals.costUsd)} / ${compact(totals.tokens)} Token`
 return <div className="trendFocus" aria-live="polite">
  <span className="trendFocusText cut" title={text}>{text}</span>
  {pin
   ?<button type="button" className="trendReset" aria-label="恢复全部" onClick={onReset}><X aria-hidden="true"/><span>恢复全部</span></button>
   :<span className="trendResetSlot" aria-hidden="true"/>}
 </div>
}

function Breakdown({usage,metric,tab,setTab,index,effectiveFocus,previewFocus,pin,handlers}:any){
 const app=useApp()||{}
 const rt=Array.isArray(app.rt)?app.rt:[]
 const field=metric?'costUsd':'totalTokens'
 const sourceRows=[usage?.byModel,usage?.byProvider,usage?.byRuntimeKind,usage?.byRole][tab]
 const rows=[...(Array.isArray(sourceRows)?sourceRows:[])].sort((a:Row,b:Row)=>safeNum(b[field])-safeNum(a[field]))
 const header=['模型','供应商','运行时','智能体'][tab]
 const runtimeLabel=(m:Row)=>rt.find((r:Row)=>r.kind===m.kind)?.brand?.name||m.kind
 const targetFor=(m:Row,tabIndex:number):UsageFocus|null=>{
  if(tabIndex===0){
   const key=String(m.modelKey??`${m.providerId}/${m.modelId}`)
   return {kind:'model',key,label:index.labelByKey.get(key)||String(m.modelId??m.model??key)}
  }
  if(tabIndex===1)return {kind:'provider',key:String(m.providerId),label:String(m.providerId)}
  if(tabIndex===2)return {kind:'runtime',key:String(m.kind),label:runtimeLabel(m)}
  return null
 }
 return <section className="breakdown">
  <Tabs bar items={['按模型','按供应商','按运行时','按智能体']} value={tab} on={setTab}/>
  <div className="breakRow"><span>{header}</span><span>会话</span><span>请求</span><span>Token</span><span>等价费用</span></div>
  {rows.map((m:Row,i:number)=>{
   const label=[m.modelId,m.providerId,runtimeLabel(m),m.name??m.roleName][tab]
   const key=[m.modelKey,m.providerId,m.kind,m.roleId][tab]
   const target=tab<3?targetFor(m,tab):null
   const source=target?`break:${tab}:${target.kind}:${target.key}`:''
   const pinned=Boolean(target&&sameFocus(pin,target))
   const previewed=Boolean(target&&sameFocus(previewFocus,target))
   const inner=<>
    <span className="cut" title={String(label??'')}>{label}<span className="rowPinSlot">{pinned&&<Pin aria-hidden="true" className="rowPin"/>}</span>{!tab&&<small className="cut">{m.providerId}</small>}</span>
    <span title={exact(m.sessions)}>{compact(m.sessions)}</span><span title={exact(m.requests)}>{compact(m.requests)}</span>
    <span title={exact(m.totalTokens)}>{compact(m.totalTokens)}</span>
    <span title={'$'+safeNum(m.costUsd)}>{m.priced===false?'未计价':usd(m.costUsd)}</span>
    <i style={{width:Math.min(100,Math.max(0,100*safeNum(m[field])/(safeNum(usage?.totals?.[field])||1)))+'%'}}/>
   </>
   if(!target)return <div className="breakRow" key={key??i}>{inner}</div>
   return <button type="button" key={key??i} className="breakRow interactive"
    data-focus-key={target.key} data-pinned={pinned?'true':'false'} data-preview={previewed?'true':'false'}
    aria-pressed={pinned}
    aria-label={`${label}，${usage?.days??index.series.length} 天，费用 ${m.priced===false?'未计价':usd(m.costUsd)}，${exact(m.totalTokens)} Token`}
    onMouseEnter={()=>handlers.enter(target,source)}
    onMouseLeave={e=>handlers.leave(source,e)}
    onFocus={()=>handlers.enter(target,source)}
    onBlur={e=>handlers.leave(source,e)}
    onClick={e=>handlers.togglePin(target,source,e)}>
    {inner}
   </button>
  })}
  {!rows.length&&<Empty>暂无用量记录</Empty>}
 </section>
}

function UsageAnalysis({usage,metric,setMetric,analysisKey,colors}:{usage:any;metric:number;setMetric:(v:number)=>void;analysisKey:string;colors:readonly string[]}){
 const [preview,setPreview]=useState<PreviewState|null>(null)
 const [pin,setPin]=useState<UsageFocus|null>(null)
 const [day,setDay]=useState<string|null>(null)
 const [tab,setTabState]=useState(0)
 const previewOwnerRef=useRef<string|null>(null)
 const dayOwnerRef=useRef<string|null>(null)
 const suppressRef=useRef<string|null>(null)
 const pinSourceRef=useRef<string|null>(null)
 const pinElementRef=useRef<HTMLElement|null>(null)
 const headingRef=useRef<HTMLHeadingElement|null>(null)
 const pinRef=useRef<UsageFocus|null>(null)
 pinRef.current=pin
 const effectiveFocus=preview?.focus??pin??null
 const previewFocus=preview?.focus??null
 const index=useModelIndex(usage,metric,colors)

 const clearTransient=()=>{previewOwnerRef.current=null;dayOwnerRef.current=null;setPreview(null);setDay(null)}
 const clearAll=()=>{
  const source=pinSourceRef.current
  if(source)suppressRef.current=source
  previewOwnerRef.current=null;dayOwnerRef.current=null
  setPreview(null);setDay(null);setPin(null)
 }
 useEffect(()=>{
  previewOwnerRef.current=null;dayOwnerRef.current=null;suppressRef.current=null;pinSourceRef.current=null;pinElementRef.current=null
  setPreview(null);setPin(null);setDay(null);setTabState(0)
 },[analysisKey,metric])

 useEffect(()=>{
  dayOwnerRef.current=null
  setDay(null)
 },[usage])
 useEffect(()=>{
  if(!pin)return
  let stillThere=true
  if(pin.kind==='model')stillThere=index.models.some((m:Row)=>String(m.modelKey??`${m.providerId}/${m.modelId}`)===pin.key)
  else if(pin.kind==='others')stillThere=index.hasOthers
  else if(pin.kind==='provider')stillThere=(Array.isArray(usage?.byProvider)?usage.byProvider:[]).some((r:Row)=>String(r.providerId)===pin.key)
  else stillThere=(Array.isArray(usage?.byRuntimeKind)?usage.byRuntimeKind:[]).some((r:Row)=>String(r.kind)===pin.key)
  if(!stillThere){setPin(null);setPreview(null);previewOwnerRef.current=null;pinSourceRef.current=null;notice('该项已不在当前范围')}
  if(day&&!index.daysByDate.has(day)){setDay(null);dayOwnerRef.current=null}
 },[usage,metric])

 const enter=(target:UsageFocus,source:string)=>{
  if(suppressRef.current===source)return
  previewOwnerRef.current=source
  setPreview({focus:target,source})
  dayOwnerRef.current=null
  setDay(null)
 }
 const leave=(source:string,event?:any)=>{
  if(suppressRef.current===source)suppressRef.current=null
  if(previewOwnerRef.current!==source)return
  const related=event?.relatedTarget as Element|null|undefined
  if(related&&typeof (related as any).closest==='function'){
   const focusKey=related.closest('[data-focus-key]') as HTMLElement|null
   if(focusKey&&focusKey.dataset.focusKey&&!related.closest?.('.trendReset'))return
  }
  previewOwnerRef.current=null
  setPreview(null)
 }
 const togglePin=(target:UsageFocus,source:string,event?:any)=>{
  previewOwnerRef.current=null
  setPreview(null)
  dayOwnerRef.current=null
  setDay(null)
  if(sameFocus(pinRef.current,target)){
   suppressRef.current=source
   pinSourceRef.current=null
   pinElementRef.current=null
   setPin(null)
   return
  }
  suppressRef.current=null
  pinSourceRef.current=source
  pinElementRef.current=(event?.currentTarget as HTMLElement)||null
  setPin(target)
 }
 const resetFromButton=()=>{
  const el=pinElementRef.current
  clearAll()
  queueMicrotask(()=>{
   if(el&&el.isConnected){try{el.focus({preventScroll:true})}catch{el.focus()}}
   else{try{headingRef.current?.focus({preventScroll:true})}catch{headingRef.current?.focus()}}
  })
 }
 const handlers={enter,leave,togglePin,resetFromButton,clearAll,setMetric:(v:number)=>{clearAll();setTabState(0);setMetric(v)}}
 const hasTransient=Boolean(preview||pin||day)
 const stateRef=useRef({hasTransient,clearAll})
 stateRef.current={hasTransient,clearAll}
 useEffect(()=>{
  const onKey=(e:KeyboardEvent)=>{
   if(e.key!=='Escape'||e.defaultPrevented||e.isComposing)return
   if(!stateRef.current.hasTransient)return
   const target=e.target as Element|null
   if(target&&typeof (target as any).closest==='function'&&target.closest('input,textarea,select,[contenteditable="true"],.ptySurface,.modal,.pop,.popup'))return
   e.preventDefault();e.stopPropagation()
   stateRef.current.clearAll()
  }
  document.addEventListener('keydown',onKey)
  return ()=>document.removeEventListener('keydown',onKey)
 },[])
 useEffect(()=>{
  if(!day)return
  const onDown=(e:any)=>{
   const target=e.target as Element|null
   if(target&&typeof (target as any).closest==='function'&&target.closest('.usageGraph'))return
   if(target&&typeof (target as any).closest==='function'&&target.closest('.trendReset'))return
   dayOwnerRef.current=null;setDay(null)
  }
  document.addEventListener('mousedown',onDown)
  return ()=>document.removeEventListener('mousedown',onDown)
 },[day])
 const setTab=(v:number)=>{
  previewOwnerRef.current=null;dayOwnerRef.current=null
  setPreview(null);setDay(null)
  setTabState(v)
 }
 return <>
  <DayGraph usage={usage} metric={metric} index={index} effectiveFocus={effectiveFocus}
   day={day} setDay={setDay} dayOwnerRef={dayOwnerRef} previewFocus={previewFocus} pin={pin} legendHandlers={handlers} headingRef={headingRef}/>
  <Breakdown usage={usage} metric={metric} tab={tab} setTab={setTab} index={index}
   effectiveFocus={effectiveFocus} previewFocus={previewFocus} pin={pin} handlers={handlers}/>
 </>
}

export function UsageTrend({kind}:{kind:string}){
 const app=useApp()||{}
 const [range,setRange]=useState(0),[scope,setScope]=useState(0),[provider,setProvider]=useState('')
 const [metric,setMetric]=useState(0),[result,setResult]=useState<Row>({}),[error,setError]=useState('')
 const [refresh,setRefresh]=useState(0)
 const scopeKey=String(app.federation?.activeScopeMachineId??app.federation?.activeScopeKey??app.federation?.activeMachineId??'')
 const query=new URLSearchParams({kind,days:['7','30','90'][range]??'7',scope:scopes[scope]??'all'})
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
 },[path,refresh,scopeKey])
 const analysisKey=`${path}|${scopeKey}`
 const colors=app.dark?darkColors:lightColors
 return <>
  <div className="usageControls line wrap">
   <Tabs value={range} on={v=>{setRange(v);setRefresh(0);setProvider('')}} items={['7 天','30 天','90 天']}/>
   <Tabs value={scope} on={v=>{setScope(v);setRefresh(0);setProvider('')}} items={['全部','仅 SIDERA','仅本机外部']}/>
   <div className="grow"/>
   <div className="line"><small>{usage&&(usage.refreshing?'刷新中…':clock(usage.computedAt)+' 更新')}</small>
   <Icon i={RefreshCw} label="刷新用量" doIt={()=>setRefresh(x=>x+1)}/></div>
  </div>
  <div className="providerPills line wrap">
   <button type="button" aria-pressed={!provider} onClick={()=>{setProvider('');setRefresh(0)}}>全部供应商</button>
   {result.data?.availableProviders?.map((p:any)=><button type="button" key={p.providerId} aria-pressed={p.providerId===provider}
    onClick={()=>{setProvider(p.providerId);setRefresh(0)}}>{p.providerId}</button>)}
  </div>
  {error&&<p role="alert">{error}</p>}
  {usage?<><Metrics t={usage.totals||{}}/>
   <UsageAnalysis usage={usage} metric={metric} setMetric={setMetric} analysisKey={analysisKey} colors={colors}/>
  </>:!error&&<Empty>正在读取用量…</Empty>}
 </>
}
