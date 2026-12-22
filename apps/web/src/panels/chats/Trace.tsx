import {useEffect,useMemo,useRef,useState} from 'react'
import {ArrowLeft,ChevronDown,ChevronRight,ChevronsDownUp,ChevronsUpDown,Clock3,Filter,WrapText,X} from 'lucide-react'
import {Clip,Empty,Icon,Pick,SearchBox,Tabs,matches,saved,useApp} from '../../shared/core'
import {Rich} from '../../shared/Rich'
import {duration,layout,rounds,type Entry} from './trajectory'
import './trace.css'

const time=at=>new Date(at).toTimeString().slice(0,8)
const tone=(row:Entry)=>row.failed?'failed':['input','model','tool'][row.lane]
type Range=[number,number]

function Overview({spans,active,choose,range,setRange,hover}){
 const drag=useRef<number|undefined>(undefined)
 const pct=e=>{
   const rect=e.currentTarget.getBoundingClientRect()
   return Math.max(0,Math.min(100,100*(e.clientX-rect.left)/rect.width))
 }
 return <div className="tracePlot">
 <div><span>输入</span><span>模型</span><span>工具</span></div>
 <div className="traceTrack" aria-label="轨迹时间线" onPointerDown={e=>{
   drag.current=pct(e);e.currentTarget.setPointerCapture(e.pointerId)
 }} onPointerMove={e=>{
   if(drag.current===undefined)return
   const a=drag.current,b=pct(e)
   if(Math.abs(a-b)>.45)setRange([Math.min(a,b),Math.max(a,b)])
 }} onPointerCancel={()=>{drag.current=undefined}} onPointerUp={e=>{
   if(drag.current===undefined)return
   const delta=Math.abs(drag.current-pct(e))
   drag.current=undefined
   if(delta<.45){
     const item=document.elementFromPoint(e.clientX,e.clientY)?.closest('[data-span]')
     setRange(null)
     if(item)choose(Number(item.getAttribute('data-span')))
   }
 }}>
 {spans.map(({row,left,width})=><i key={row.id} className={tone(row)} data-span={row.id}
   data-active={active===row.id} title={[time(row.at),row.label,row.title.slice(0,86),row.ms?duration(row.ms):''].join(' ')}
   onPointerEnter={()=>hover(row.id)} onPointerLeave={()=>hover(null)}
   style={{top:row.lane*16+8,left:'min('+left+'%, 100% - 3px)',width:width+'%'}}/>)}
 {range&&<div className="selection" style={{left:range[0]+'%',width:(range[1]-range[0])+'%'}}/>}
 </div></div>
}

function Inspector({row,close}:{row:Entry,close:()=>void}){
 const [wrap,W]=saved('trace-wrap',true)
 const rich=row.label==='用户'||row.label==='助手'
 const [width,resize]=saved('trace-width',394)
 return <section className="inspectEvent" style={{width}} aria-label="事件详情">
 <div className="traceGrip" onDoubleClick={()=>resize(394)} onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
 onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))resize(Math.max(290,Math.min(740,e.currentTarget.parentElement!.getBoundingClientRect().right-e.clientX)))}}/>
 <div className="line"><b className="grow">{row.label}</b>
 {!rich&&<Icon label="自动换行" aria-pressed={wrap} i={WrapText} doIt={()=>W(!wrap)}/>}
 <Icon label="关闭事件详情" i={X} doIt={close}/></div>
 <div className={'scroll grow '+(wrap?'wrapOutput':'')}>
 <small className="line"><Clock3/>{new Date(row.at).toLocaleDateString()} {time(row.at)} {row.ms!=null&&duration(row.ms)} {row.failed?'失败':row.pending?'执行中':''}</small>
 {rich?<Rich text={row.title}/>:<>
 <div className="line"><b className="grow">{row.input?'输入':'摘要'}</b><Clip text={row.input||row.title}/></div>
 <pre>{row.input||row.title}</pre>
 {row.output&&<><div className="line"><b className="grow">结果</b><Clip text={row.output}/></div><pre>{row.output}</pre></>}
 </>}
 </div></section>
}

export function Trace({records,initial,close}){
 const {current}=useApp()
 const all=useMemo(()=>rounds(records),[records])
 const [scope,scopeTo]=useState(initial),[mode,M]=saved('trace-mode',0)
 const [filter,F]=useState('全部'),[q,Q]=useState(''),[folded,fold]=useState<string[]>([])
 const [range,setRange]=useState<Range|null>(null)
 const [selected,S]=useState<number|null>(null),[over,H]=useState<number|null>(null)
 const table=useRef<HTMLDivElement>(null)
 const groups=useMemo(()=>scope?all.filter(g=>g.key===scope):all,[all,scope])
 const spans=useMemo(()=>layout(groups,mode),[groups,mode])
 const rows=spans.map(s=>s.row)
 const labels=['全部',...new Set(rows.map(v=>v.label)),...(rows.some(v=>v.failed)?['失败']:[])]
 const visible=new Set(spans.filter(({row:v,left,width})=>
    (!range||left+width>=range[0]&&left<=range[1])&&
    (filter==='全部'||filter===v.label||filter==='失败'&&v.failed)&&
    (!q||matches(q,v.title,v.input,v.output))).map(x=>x.row.id))
 const detail=rows.find(x=>x.id===selected&&visible.has(x.id))
 const turns=groups.filter(g=>g.num)
 const collapsed=turns.length>0&&turns.every(g=>folded.includes(g.key))
 function choose(id){
   fold([]);Q('');F('全部');S(id)
   requestAnimationFrame(()=>table.current?.querySelector('[data-event="'+id+'"]')?.scrollIntoView({block:'center'}))
 }
 useEffect(()=>{
   function key(e:KeyboardEvent){
    if(e.key!=='Escape'||document.querySelector('.popup,.modal')||e.defaultPrevented)return
    e.preventDefault()
    if(detail)S(null);else if(range)setRange(null);else close()
   }
   window.addEventListener('keydown',key)
   return()=>window.removeEventListener('keydown',key)
 },[detail,range,close])
 return <section className="traceView" aria-label="执行轨迹">
 <div className="traceBar line">
 <Icon i={ArrowLeft} label="返回对话" doIt={close}/>
 <b>轨迹</b>
 <Pick value={scope} label="查看轮次" width={275} options={[{id:'',label:'全部轮次'},...all.filter(g=>g.num).map(g=>({id:g.key,label:'第 '+g.num+' 轮',hint:g.rows[0].title.slice(0,40)}))]}
 on={key=>{scopeTo(key);S(null);setRange(null);F('全部');Q('');fold([]);table.current?.scrollTo(0,0)}}/>
 <small className="traceTotal">{duration(groups.reduce((s,g)=>s+g.ms,0))}</small>
 <span className="grow"/>
 <Tabs items={['时长','实际时间','等宽']} value={mode} on={m=>{M(m);setRange(null)}}/>
 </div>
 <Overview spans={spans} active={over??selected} choose={choose} range={range} setRange={setRange} hover={H}/>
 <div className="line eventTools">
 <Icon label={collapsed?'展开所有轮次':'收起所有轮次'} i={collapsed?ChevronsUpDown:ChevronsDownUp} disabled={!turns.length} doIt={()=>{S(null);fold(collapsed?[]:turns.map(g=>g.key))}}/>
 <small>{visible.size} 项事件</small>
 {range&&<button onClick={()=>setRange(null)}>选区<X/></button>}
 <span className="grow"/>
 <Pick label="筛选事件" width={190} value={filter} options={labels} on={v=>{F(v);fold([])}} button={<button aria-label="筛选事件" aria-pressed={filter!=='全部'}><Filter/>{filter}</button>}/>
 <SearchBox q={q} set={v=>{Q(v);fold([])}} hint="搜索轨迹"/>
 </div>
 <div className="traceSplit">
 <div className="eventLedger scroll" ref={table}>
 <div className="eventLine fields"><span>时间</span><span>事件</span><span>内容</span><span>时长</span></div>
 {groups.map(g=>{
   const items=g.rows.filter(v=>visible.has(v.id))
   if(!items.length)return null
   const hidden=folded.includes(g.key)
   return <section key={g.key}>
   {!!g.num&&<button className="eventRound" aria-expanded={!hidden} onClick={()=>{if(!hidden&&items.some(v=>v.id===selected))S(null);fold(hidden?folded.filter(x=>x!==g.key):[...folded,g.key])}}>
    {hidden?<ChevronRight/>:<ChevronDown/>}<b>第 {g.num} 轮</b>
    <span className="grow cut">{hidden&&g.rows[0].label==='用户'?g.rows[0].title:new Date(g.start).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</span>
    <small>{g.rows.filter(x=>x.lane===2&&x.label!=='变更').length} 次调用</small><small>{duration(g.ms)}</small>
   </button>}
   {!hidden&&items.map(v=>{
     const dir=current?.directory
     const summary=dir&&v.title.startsWith(dir+'/')?v.title.slice(dir.length+1):v.title
     return <button key={v.id} data-event={v.id} data-hover={over===v.id} className={'eventLine '+tone(v)} aria-pressed={v.id===selected}
      onClick={()=>S(selected===v.id?null:v.id)} onPointerEnter={()=>H(v.id)} onPointerLeave={()=>H(null)}>
       <time>{time(v.at)}</time><span className="eventKind">{v.label}</span>
       <span className="cut" title={v.title.slice(0,240)}>{summary}</span>
       <span>{v.failed?'失败':v.pending?'执行中':v.ms?duration(v.ms):''}</span>
     </button>
   })}</section>
 })}
 {!visible.size&&<Empty>{rows.length?'没有匹配的事件':'还没有执行轨迹'}</Empty>}
 </div>
 {detail&&<Inspector key={detail.id} row={detail} close={()=>S(null)}/>}
 </div>
 </section>
}
