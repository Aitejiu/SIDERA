import {useState} from 'react'
import {Activity,Database,ChartNoAxesCombined,CheckCircle2} from 'lucide-react'
import {Tabs,Empty} from './core'

export const compact=(n:number)=>new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:2}).format(n)
const pct=n=>n==null?'–':+(100*n).toFixed(1)+'%'
const stamp=(s:string)=>s.slice(5).replace('-','/')

export function UsageTrend({usage}){
 const [weekly,W]=useState(0),[metric,M]=useState(0)
 const {daily,totals:t,nativeUsage:n}=usage
 const points:{start:string,end:string,tokens:number,count:number}[]=[]
 daily.forEach((d,i)=>{
   if(!weekly||i%7===0)points.push({start:d.date,end:d.date,tokens:0,count:0})
   const pt=points.at(-1)!
   pt.tokens+=d.totalTokens;pt.count+=d.executions;pt.end=d.date
 })
 const metrics=[
   [Database,'本机全量 Token',n?.supported?compact(n.totalTokens):'–'],
   [Activity,'工作台执行',t.executions],
   [CheckCircle2,'成功率',t.executions?pct(t.successRate):'–'],
   [ChartNoAxesCombined,'缓存命中',t.inputTokens?pct(t.cacheHitRate):'–']
 ] as const
 return <>
 <div className="usageMetrics">{metrics.map(([I,label,value])=><div key={label}>
 <small className="line"><I/>{label}</small><strong>{value}</strong></div>)}</div>
 <div className="plotHeading line wrap"><b>工作台趋势</b><Tabs items={['Token','执行次数']} value={metric} on={M}/>
 <span className="grow"/><Tabs items={['按日','按周']} value={weekly} on={W}/></div>
 <Plot key={weekly+':'+daily.length} points={points} metric={metric}/>
 </>
}

function Plot({points,metric}){
 const [focus,F]=useState<number|null>(null)
 const ys=points.map(p=>metric?p.count:p.tokens)
 const peak=Math.max(0,...ys)
 if(!peak)return <Empty>这段时间暂无工作台用量</Empty>
 const scale=Math.pow(10,Math.floor(Math.log10(peak)))
 const max=metric&&peak<10?Math.ceil(peak/2)*2:Math.ceil(peak/scale)*scale
 const last=points.length-1
 const x=i=>last?100*i/last:50,y=i=>100-ys[i]/max*100
 const line=points.map((p,i)=>x(i)+','+y(i)).join(' ')
 const idx=focus??last,pt=points[idx]
 const info=stamp(pt.start)+(pt.start===pt.end?'':' – '+stamp(pt.end))+' · '+ys[idx].toLocaleString()+(metric?' 次':' Token')
 function move(e){
   const box=e.currentTarget.getBoundingClientRect()
   F(Math.min(last,Math.max(0,Math.round((e.clientX-box.left)*last/box.width))))
 }
 return <div className="usageGraph">
 <div className="plotAxis">{[max,max/2,0].map(v=><span key={v}>{compact(v)}</span>)}</div>
 <div className="plotArea" tabIndex={0} role="slider" aria-label="工作台趋势" aria-valuemin={0} aria-valuemax={last} aria-valuenow={idx} aria-valuetext={info}
 onPointerMove={move} onPointerDown={move} onPointerLeave={()=>F(null)} onBlur={()=>F(null)} onFocus={()=>F(idx)}
 onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();F(Math.max(0,Math.min(last,idx+(e.key==='ArrowLeft'?-1:1))))}}}>
 <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
 {last>0&&<polygon points={'0,100 '+line+' 100,100'} fill="currentColor" fillOpacity=".08"/>}
 <polyline points={line} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" strokeWidth="2" strokeLinejoin="round"/>
 </svg>
 {points.map((p,i)=><div key={p.start} className="plotSample" style={{left:x(i)+'%'}}>
 {(last<15||idx===i)&&<i style={{top:y(i)+'%'}}/>}
 {(i===0||i===last||last-i>=Math.ceil(last/7)&&i%Math.ceil(last/6)===0)&&<span className={i!==0&&i!==last&&i/Math.ceil(last/6)%2===1?"minor":""}>{stamp(p.start)}</span>}
 </div>)}
 {focus!==null&&<div className="plotGuide" style={{left:x(idx)+'%'}}><small style={{transform:'translateX(-'+x(idx)+'%)'}}>{info}</small></div>}
 </div></div>
}
