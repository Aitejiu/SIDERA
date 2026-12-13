import {useEffect,useState,useRef} from 'react'
import {ArrowLeft,PanelLeft,PanelRight,Columns3,List,Plus,Activity,Share2,GitBranch,Send,Pencil,NotebookPen,UserRound,CheckCircle2,Circle,CircleDashed,Inbox} from 'lucide-react'
import {api,base,id,Icon,Modal,Pick,Field,by,useApp,useGet,saved,notice,Empty,Tabs} from '../core'
import {Rich} from '../Stream'
import {Packets} from './Sharing'
import {Action,roleOptions,boardPath,categories,states} from './shared'
import {FocusTask,taskMenu,Details,TaskEditor,ChatLink,tasksPath,endpoint} from './Details'

export function ProjectNav({path}){
 const app=useApp(),s=by(app.summaries,'projectKey',path)||{}
 return <button className="projectNav" aria-pressed={path===app.project} title={path} onClick={()=>{app.openProject(path);app.mob(false)}}>
 <Columns3/><span className="grow">任务空间</span>
 {s?.needsMe>0&&<small className="attn">{s.needsMe} 待处理</small>}
 {s?.inProgress>0&&<small title="推进中"><Activity/>{s.inProgress}</small>}
 {s?.total>0?<small title="总任务">{s.total}</small>:s?.hasBlackboard?<NotebookPen/>:null}
 </button>
}

function ProjectTools({data}){
 const {space:s}=data,app=useApp(),[draft,D]=useState<any>(),[line,L]=useState('')
 const project=s.projectKey,manager=by(app.roles,'roleId',s.managerRoleId)
 async function save(){
   await api('task-space/board',{project,expectedRevision:draft.revision,blackboardMarkdown:draft.text,managerRoleId:draft.manager||null,...(draft.manager!==s.managerRoleId?{managerChatId:null}:{})},'PATCH')
   D(null);notice('项目设置已保存')
 }
 async function submit(dispatchToManager){
   await api(tasksPath,{project,operationId:id(),title:line.trim().slice(0,160),goalSummary:line.trim(),dispatchToManager})
   L('');notice(dispatchToManager?'已派给 Manager':'已加入待规划')
 }
 return <div className="toolsBody stack">
 <div className="line"><b className="grow">默认 Manager</b>{!draft&&<Icon label="编辑项目设置" i={Pencil} doIt={()=>D({text:s.blackboardMarkdown,manager:s.managerRoleId,revision:s.revision})}/>}</div>
 {draft?<Pick label="选择 Manager" options={[{id:null,label:'暂不指定'},...roleOptions(app)]} value={draft.manager} on={manager=>D({...draft,manager})}/>:<>
 <button className="manager" onClick={()=>D({text:s.blackboardMarkdown,manager:s.managerRoleId,revision:s.revision})}><UserRound/>{manager?.name||'指定项目 Manager'}</button>
 <Field label="" multi rows={4} placeholder="一句话描述任务…" value={line} on={L}/>
 <div className="line wrap"><Action disabled={!line.trim()} submit={()=>submit(false)}><Plus/>待规划</Action><span className="grow"/>
 <Action className="primary" disabled={!line.trim()||!manager||manager.archived} submit={()=>submit(true)}><Send/>派活</Action></div></>}
 <hr/><div className="line"><NotebookPen/><b>项目共享黑板</b></div>
 {draft?<><Field label="Markdown" multi rows={12} value={draft.text} on={text=>D({...draft,text})}/>
 <div className="line"><button onClick={()=>D(null)}>取消</button><span className="grow"/><Action className="primary" submit={save}>保存项目设置</Action></div></>:
 s.blackboardMarkdown?<Rich text={s.blackboardMarkdown}/>:<button className="writeBoard" onClick={()=>D({text:'',manager:s.managerRoleId,revision:s.revision})}><Pencil/>写下项目约定</button>}
 <Packets items={data.blackboardShares}/>
 </div>
}
const pulseLabel={idle:'空闲',paused_error:'暂停',running:'运行中',queued:'排队',waiting_answer:'待答复'}
function Card({t,open}){
 const app=useApp(),role=by(app.roles,'roleId',t.ownerRoleId),pulse=t.pulse,todo=pulse?.todoSummary
 const el=useRef(null),[visible,V]=useState(false)
 // Board summaries omit share counts. Only request details for visible rows.
 useEffect(()=>{
   const watcher=new IntersectionObserver(([entry])=>V(entry.isIntersecting))
   watcher.observe(el.current!);return()=>watcher.disconnect()
 },[])
 const {data}=useGet(visible?endpoint(t):undefined,app.pulse)
 const count=data?.shares.filter(s=>!s.revokedAt).length
 return <div ref={el} className="taskRow" {...taskMenu(app,t,open)}>
 <button onClick={()=>open()} className="taskBody"><small className={'cat '+t.category}>{categories[t.category]}</small><b>{t.title}</b>
 {todo?.total>0&&<small className="cut">{todo.completed}/{todo.total} · {todo.activeText||'待办'}</small>}
 {(t.branch||t.worktreePath)&&<small className="cut" title={t.worktreePath}><GitBranch/> {t.branch||base(t.worktreePath)}</small>}</button>
 <div className="line wrap"><small className="cut grow">{role?.name||'未分配'}</small>
 {count>0&&<button onClick={()=>open()} title="关联分享"><Share2/>{count}</button>}
 {pulse&&!t.sessionDetached&&<small className={pulse.runState}><Activity/> {pulseLabel[pulse.runState]}</small>}<ChatLink t={t}/></div>
 </div>
}

export function TaskSpace({project}){
 const app=useApp(),[view,V]=saved('boardView',0),[detail,D]=useState<any>()
 const [tools,H]=saved('projectTools',true),[drawer,O]=useState(false),[wide,W]=useState(innerWidth>=1200)
 useEffect(()=>{const m=matchMedia('(min-width:1200px)');m.onchange=()=>{W(m.matches);O(false)};return()=>{m.onchange=null}},[])
 const {data,error}=useGet(boardPath(project),app.pulse)
 const close=()=>D(null),lane=k=>data.tasks.filter(t=>t.effectiveStatus===k)
 const toggle=()=>wide?H(!tools):O(!drawer)
 return <main className="space">
 <header className="line spaceHead">
 {!app.sidebar&&<Icon i={PanelLeft} label="展开侧栏" doIt={()=>app.side(true)}/>}
 <Icon i={ArrowLeft} label="返回对话" doIt={()=>app.openProject('')}/>
 <b className="cut" title={project}>{data?.space.displayName||base(project)}</b>
 {data?.currentBranch&&<small className="cut"><GitBranch/> {data.currentBranch}</small>}
 <span className="grow"/><Icon i={PanelRight} aria-pressed={wide?tools:drawer} label="派活与共享黑板" doIt={toggle}/></header>
 {!data?<Empty>{error?.message||'正在读取任务空间…'}</Empty>:
 <div className="boardArea"><div className="scroll boardScroll">
 <div className="boardTitle line"><h1 className="grow">任务空间</h1>
 <Tabs value={view} on={V} items={[<><Columns3/>看板</>,<><List/>列表</>]}/>
 <button className="primary" onClick={()=>D('new')}><Plus/>新建任务</button></div>
 {data.stats.needsMe>0&&<section className="focusBand"><div className="line"><Inbox/><b>需要我处理</b>{data.stats.needsMe}</div>
 {lane('needs_me').map(t=><FocusTask key={t.taskId+':'+t.revision} t={t} open={(tab=0)=>D({...t,tab})}/>)}</section>}
 <div className={view?'taskList':'lanes'}>
 {['backlog','in_progress','done'].map((k,i)=>{
  const rows=lane(k),I=[CircleDashed,Circle,CheckCircle2][i]
  return <section key={k} className={'lane '+k}><div className="line"><I/><b>{states[k]}</b><small>{rows.length||''}</small></div>
  {rows.map(t=><Card key={t.taskId} t={t} open={(tab=0)=>D({...t,tab})}/>)}
  {!rows.length&&(i===0?<button className="addFirst" onClick={()=>D('new')}><Plus/>添加任务</button>:<small className="noTask">{i===1?'暂无进行中的任务':'暂无已完成任务'}</small>)}</section>
 })}</div></div>
 {wide&&tools&&<div className="toolsPanel scroll"><ProjectTools data={data}/></div>}
 {!wide&&drawer&&<Modal drawer title="派活与共享黑板" close={()=>O(false)}><ProjectTools data={data}/></Modal>}
 {detail==='new'?<Modal title="新建任务" close={close}><TaskEditor space={data.space} close={close}/></Modal>:detail&&<Details task={detail} close={close}/>}
 </div>}
 </main>
}
