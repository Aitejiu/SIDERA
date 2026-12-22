import {useEffect,useLayoutEffect,useState} from 'react'
import {Activity,AlertCircle,Archive,ArrowRight,CheckCircle2,Circle,CircleDashed,Copy,GitBranch,GitCommitHorizontal,MessagesSquare,Pencil,Share2,Shield,ShieldAlert,ShieldCheck,Tag,Target,UserRound,XCircle} from 'lucide-react'
import {askConfirm,Avatar,api,base,by,clock,date,Empty,Field,Icon,id,Modal,ModalFoot,notice,Pick,run,Tabs,useApp,useGet} from '../../shared/core'
import {contextMenu,copyText} from '../../shared/ContextMenu'
import {Rich} from '../../shared/Rich'
import {Action,categories,categoryLabel,chatOptions,findWorkstreamForTask,isRoleAllowedInPool,options,poolRoleOptions,pulseLabel,reasons,rootOf,states,verificationStatuses} from './shared'
import {Packets} from './Sharing'
import {LevelTrail} from '../../shared/LevelTrail'

export const tasksPath='task-space/tasks'
export const endpoint=(t:any)=>tasksPath+'/'+t.taskId
const types={assign_manager:'交给 Manager',assign_role:'分配角色',role_relay:'角色接力',human_reply:'人工答复',human_takeover:'人工接管',review_verdict:'人工验收'}

export function ChatLink({t}:any){
 const app=useApp()
 return t.sessionDetached?<small>会话已归档或移除</small>:t.activeChatId?<Icon i={MessagesSquare} label="打开关联对话" doIt={()=>app.go('chats/'+t.activeChatId)}/>:null
}
async function handoff(t:any,kind:keyof typeof types,note:string,extra:Record<string,any>={}){
 await api(endpoint(t)+'/handoff',{expectedRevision:t.revision,operationId:id(),kind,note,...extra})
 notice('已提交 · '+types[kind])
}
const archiveTask=(t:any)=>askConfirm({title:'归档任务「'+t.title+'」？',description:'归档后任务将移出活跃列表，关联对话不会受影响。',action:'归档任务',tone:'danger'})

export function taskActions(app:any,t:any,open:(tab?:number)=>void){
 const patch=async(fields:Record<string,any>)=>{
  await api(endpoint(t),{expectedRevision:t.revision,...fields},'PATCH')
  app.invalidate()
 }
 return [
  t.activeChatId&&!t.sessionDetached&&[MessagesSquare,'打开关联对话',()=>app.go('chats/'+t.activeChatId)],
  [UserRound,'转交其他角色…',()=>open(1)],
  ...(['backlog','in_progress','done'] as const).filter(k=>k!==t.status).map((status,i)=>[
   {backlog:CircleDashed,in_progress:Circle,done:CheckCircle2}[status],'移至'+states[status],
   ()=>patch({status,needsMeReason:null}),i===0?'divider':''
  ]),
  [Archive,'归档任务',async()=>{if(await archiveTask(t))return patch({archived:true})},'danger']
 ]
}

export function FocusTask({t,open,demand,onOpenDemand}:any){
 const app=useApp()
 const [note,N]=useState(''),q=t.pulse?.pendingQuestion
 const rework=!t.sessionDetached&&(t.activeChatId||t.ownerRoleId)
 return <div className="focusTask stack" {...contextMenu(taskActions(app,t,open))}>
 <div className="line wrap">
  <small className="gateKindPill">{reasons[t.effectiveNeedsMeReason as keyof typeof reasons]||'待处理'}</small>
  {demand&&<button type="button" className="chip demandRefChip cut" onClick={()=>onOpenDemand?.(demand.demandId)} title={'查看需求：'+demand.title}>{demand.title}</button>}
  <button type="button" className="grow focusTitleBtn" onClick={()=>open()}><b className="cut">{t.title}</b></button>
  {t.branch&&<code className="wsBranch cut">{t.branch}</code>}
  <ChatLink t={t}/>
 </div>
 <p>{q?.prompt||t.progressSummary||t.goalSummary}</p>
 {q?.options?.length>0&&<div className="line wrap">{q.options.map((x:string)=><button type="button" key={x} aria-pressed={note===x} onClick={()=>N(x)}>{x}</button>)}</div>}
 <Field label="" placeholder={q?'回复提问…':'处理意见…'} value={note} on={N}/>
 <div className="line wrap">
 <Action className="border compactBtn" submit={()=>handoff(t,'human_takeover',note)}>我来接管</Action><span className="grow"/>
 {q?<Action className="primary" disabled={!note.trim()} submit={()=>handoff(t,'human_reply',note,{dispatchId:q.dispatchId,questionId:q.questionId})}>回复并继续</Action>:<>
 {rework&&<Action className="border compactBtn" submit={()=>handoff(t,'review_verdict',note,{verdict:'rework'})}>{t.pulse?.runState==='paused_error'?'唤醒重试':'退回修改'}</Action>}
 <Action className="primary" submit={()=>handoff(t,'review_verdict',note,{verdict:'approve'})}>验收通过</Action></>}</div></div>
}

export function TaskEditor({space,t,tasks=[],demandId,close,onArchived,onDirtyChange}:any){
 const app=useApp()
 const [title,T]=useState(t?.title||''),[goal,G]=useState(t?.goalSummary||''),[progress,P]=useState(t?.progressSummary||'')
 const [category,C]=useState(t?.category||'feature'),[status,S]=useState(t?.status||'backlog'),[reason,R]=useState(t?.needsMeReason||'manual')
 const [subtopic,setSubtopic]=useState(t?.subtopic||'')
 const [deps,setDeps]=useState<string[]>(t?.dependsOnTaskIds||[])
 const [verificationStatus,setVerificationStatus]=useState(t?.verificationStatus||'unverified')
 const [commitSha,setCommitSha]=useState(t?.commitSha||'')
 const [verificationSummary,setVerificationSummary]=useState(t?.verificationSummary||'')
 const [revision]=useState(t?.revision)
 const dirty=Boolean(t?(
  title!==(t.title||'')||goal!==(t.goalSummary||'')||progress!==(t.progressSummary||'')||
  category!==(t.category||'feature')||status!==(t.status||'backlog')||
  reason!==(t.needsMeReason||'manual')||subtopic!==(t.subtopic||'')||
  JSON.stringify(deps)!==JSON.stringify(t.dependsOnTaskIds||[])||
  verificationStatus!==(t.verificationStatus||'unverified')||commitSha!==(t.commitSha||'')||
  verificationSummary!==(t.verificationSummary||'')
 ):Boolean(title||goal||progress))
 useEffect(()=>{app.setFormDirty?.(dirty);onDirtyChange?.(dirty);return()=>{app.setFormDirty?.(false);onDirtyChange?.(false)}},[dirty])
 const resolvedDemandId:string|undefined=t?(t.demandId??undefined):(demandId??undefined)
 const candidateDeps=(tasks||[]).filter((item:any)=>item.taskId!==t?.taskId&&!item.archivedAt)
 const toggleDep=(depId:string)=>setDeps(prev=>prev.includes(depId)?prev.filter(x=>x!==depId):[...prev,depId])
 async function save(){
  const item:Record<string,any>={
   title:title.trim(),
   category,
   status,
   goalSummary:goal,
   progressSummary:progress,
   needsMeReason:status==='needs_me'?reason:null,
   subtopic:subtopic.trim()||null,
   dependsOnTaskIds:deps,
   commitSha:commitSha.trim()||null,
   verificationStatus,
   verificationSummary,
   ...(resolvedDemandId!==undefined?{demandId:resolvedDemandId}:{})
  }
  if(t)await api(endpoint(t),{...item,expectedRevision:revision},'PATCH')
  else await api(tasksPath,{...item,project:space.projectKey,operationId:id()})
  notice(t?'任务已保存':'任务已创建');close()
 }
 return <><Field label="任务标题" placeholder="要达成什么目标？" value={title} on={T} maxLength={160}/>
 <div className="deliver"><Pick label="任务分类" options={options(categories)} value={category} on={C}/>
 <Pick label="任务状态" options={options(states)} value={status} on={S}/></div>
 {status==='needs_me'&&<Pick label="待处理原因" options={options(reasons)} value={reason} on={R}/>}
 <Field label="子话题泳道名（可选）" placeholder="例如：移动端壳层 / 回归验收" value={subtopic} on={setSubtopic} maxLength={120}/>
 <Field label="目标" multi rows={3} value={goal} on={G}/>
 {t&&<Field label="当前进展" multi rows={3} value={progress} on={P}/>}
 {candidateDeps.length>0&&<div className="stack depSection">
  <small>前置依赖任务（完成后本任务变为就绪）</small>
  <div className="depChecklist scroll">{candidateDeps.map((item:any)=><label className="line depOption" key={item.taskId}>
   <input type="checkbox" checked={deps.includes(item.taskId)} onChange={()=>toggleDep(item.taskId)}/>
   <span className="grow cut">{item.title}</span>
   <small>{states[(item.effectiveStatus||item.status) as keyof typeof states]}</small>
  </label>)}</div>
 </div>}
 <div className="deliver">
  <label>核验状态<Pick label="核验状态" options={options(verificationStatuses)} value={verificationStatus} on={setVerificationStatus}/></label>
  <Field label="交付 Commit（可选）" placeholder="例如 3d51e03" value={commitSha} on={setCommitSha} maxLength={64}/>
 </div>
 <Field label="核验摘要（可选）" multi rows={2} placeholder="门禁执行结果、审查意见或真机核验摘要…" value={verificationSummary} on={setVerificationSummary}/>
 <ModalFoot close={close} left={t&&<Action className="subtleDanger" submit={async()=>{if(!await archiveTask(t))return false;await api(endpoint(t),{expectedRevision:revision,archived:true},'PATCH');notice('任务已归档');(onArchived||close)()}}><Archive/>归档</Action>}>
 <Action className="primary" disabled={!title.trim()} submit={save}>{t?'保存更改':'创建任务'}</Action></ModalFoot></>
}

function Relay({t,space,demand,pool,close}:any){
 const app=useApp()
 const effectivePool=pool||space?.agentPool||null
 const allowedRoles=poolRoleOptions(app,effectivePool,space,demand)
 const allowedSet=new Set(allowedRoles.map((o:any)=>o.id))
 const initialRole=(t.ownerRoleId&&allowedSet.has(t.ownerRoleId)?t.ownerRoleId:'')
  ||(demand?.leadRoleId&&allowedSet.has(demand.leadRoleId)?demand.leadRoleId:'')
 const [role,R]=useState(initialRole),[chat,C]=useState(''),[note,N]=useState('')
 const [work,W]=useState(''),[createWorktree,setCreateWorktree]=useState(false)
 const [branch,setBranch]=useState(''),[baseBranch,setBaseBranch]=useState(space.conventions?.baseBranch||'')
 const [subtopic,setSubtopic]=useState(t.subtopic||'')
 const [share,S]=useState(false),[source]=useState(t)
 const chats=chatOptions((app.chats||[]).filter((c:any)=>c.roleId===role&&rootOf(app,c)===space.projectKey))
 const branchPrefix=space.conventions?.branchPrefix||'feat/'
 const ws=findWorkstreamForTask(space,t)
 const isIsolated=space.conventions?.branchPolicy==='isolated_no_merge'||Boolean(demand?.isolatedExperiment||ws?.isolatedExperiment)
 const roleValid=Boolean(role)&&isRoleAllowedInPool(role,effectivePool,space,demand)
 async function send(){
  const extra:Record<string,any>={
   toRoleId:role,
   shareSourceChat:share,
   ...(subtopic.trim()?{subtopic:subtopic.trim()}:{})
  }
  if(chat){
   extra.toChatId=chat
  }else if(createWorktree){
   extra.createWorktree=true
   if(branch.trim())extra.branch=branch.trim()
   if(baseBranch.trim())extra.baseBranch=baseBranch.trim()
  }else if(work.trim()){
   extra.worktreePath=work.trim()
  }
  await handoff(source,'assign_role',note,extra)
  close()
 }
 return <div className="stack relayForm">
 <label>接收角色<Pick label="接收角色" options={allowedRoles} value={role} on={(v:string)=>{R(v);C('')}}/></label>
 {effectivePool?.mode==='selected'&&<small>已按本项目智能体池范围过滤，仅显示允许参与的角色{demand?.ephemeralRoleIds?.length?'（含本需求临时补位）':''}。</small>}
 <label>接收对话<Pick label="接收对话" options={[{id:'',label:'新建角色对话'},...chats]} value={chat} on={(v:string)=>{C(v);if(v)setCreateWorktree(false)}}/></label>
 {!chat&&<div className="relayBox stack">
  <label className="line"><input type="checkbox" checked={createWorktree} onChange={e=>setCreateWorktree(e.target.checked)}/>自动创建隔离 Git Worktree 子分支</label>
  {createWorktree?<>
   <div className="twocol">
    <Field label="目标分支名（可选）" placeholder={branchPrefix+'...'} value={branch} on={setBranch}/>
    <Field label="基准分支（可选）" placeholder={space.conventions?.baseBranch||'当前 HEAD'} value={baseBranch} on={setBaseBranch}/>
   </div>
   {isIsolated&&<small className="isolationHint">严格分支隔离模式：将在受管目录创建独立特性分支，绝不改动 main。</small>}
  </>:<Field label="Worktree 路径（可选）" placeholder={t.worktreePath||space.projectKey} value={work} on={W}/>}
  <Field label="子话题泳道名（可选）" placeholder={t.subtopic||t.title.slice(0,32)} value={subtopic} on={setSubtopic} maxLength={120}/>
 </div>}
 <Field label="交接说明" multi rows={4} value={note} on={N}/>
 {source.activeChatId&&!source.sessionDetached&&<label className="line"><input type="checkbox" checked={share} onChange={e=>S(e.target.checked)}/>随交接授权共享来源对话</label>}
 <div className="line"><small className="grow">转交后将唤醒接收角色{t.demandId?'，归属需求保持不变':''}</small><Action className="primary" disabled={!roleValid} submit={send}>确认转交<ArrowRight/></Action></div>
 </div>
}

function VerificationBadge({status}:{status:string}){
 if(status==='passed')return <span className="chip verifyPassed"><CheckCircle2/>已核验</span>
 if(status==='failed')return <span className="chip verifyFailed"><XCircle/>未通过</span>
 return <span className="chip mutedChip">未核验</span>
}

function TaskInspect({t,tasks,space,demand,openDep}:any){
 const app=useApp()
 const role=t.ownerRoleId?by(app.roles||[],'roleId',t.ownerRoleId):null
 const pulse=t.pulse
 const hideStalePulse=demand?.status==='archived'&&pulse?.runState==='paused_error'
 const todo=pulse?.todoSummary
 const depIds:readonly string[]=t.dependsOnTaskIds||[]
 const verifyIcon=t.verificationStatus==='passed'?<ShieldCheck/>:t.verificationStatus==='failed'?<ShieldAlert/>:<Shield/>
 const worktreeBase=t.worktreePath?base(t.worktreePath):''
 const ws=findWorkstreamForTask(space,t)
 const isIsolated=Boolean(demand?.isolatedExperiment||ws?.isolatedExperiment)

 return <div className="inspectSheet stack">
  {t.effectiveStatus==='needs_me'&&demand?.status!=='archived'&&<div className="inspectAlert stack">
   <div className="line wrap">
    <AlertCircle/><b>{reasons[t.effectiveNeedsMeReason as keyof typeof reasons]||'待处理'}</b>
    <span className="grow"/>
    {t.activeChatId&&!t.sessionDetached&&<button type="button" className="factAction" onClick={()=>app.go('chats/'+t.activeChatId)}><MessagesSquare/>前往对话</button>}
   </div>
   {pulse?.pendingQuestion?.prompt&&<p>{pulse.pendingQuestion.prompt}</p>}
  </div>}

  <dl className="factGrid">
   <div className="factCell">
    <dt className="factLabel">负责角色</dt>
    <dd className="factValue line wrap">
     {role?<Avatar role={role}/>:<span className="avatar unassignedAvatar"><UserRound/></span>}
     <span className="factStrong cut">{role?.name||'未分配'}</span>
     {pulse&&!t.sessionDetached&&!hideStalePulse&&<span className={'pulsePill '+pulse.runState}><i/>{pulseLabel[pulse.runState as keyof typeof pulseLabel]}</span>}
     {t.activeChatId&&!t.sessionDetached&&<button type="button" className="factAction" onClick={()=>app.go('chats/'+t.activeChatId)}><MessagesSquare/>打开对话</button>}
     {t.sessionDetached&&<small>会话已归档或移除</small>}
    </dd>
   </div>
   <div className="factCell">
    <dt className="factLabel">核验状态</dt>
    <dd className="factValue line wrap">
     <span className={'chip '+(t.verificationStatus==='passed'?'verifyPassed':t.verificationStatus==='failed'?'verifyFailed':'mutedChip')}>
      {verificationStatuses[t.verificationStatus as keyof typeof verificationStatuses]||t.verificationStatus}
     </span>
     {todo&&todo.total>0&&<small>待办 {todo.completed}/{todo.total}</small>}
    </dd>
   </div>
   <div className="factCell factFull">
    <dt className="factLabel">隔离分支 / Commit</dt>
    <dd className="factValue line wrap">
     {(t.branch||worktreeBase)&&<span className="branchPill cut" title={t.worktreePath||t.branch}><GitBranch/><span className="cut">{t.branch||worktreeBase}</span>{t.branch&&worktreeBase&&worktreeBase!==t.branch&&<small className="cut">({worktreeBase})</small>}</span>}
     {isIsolated&&<span className="chip isolationChip"><ShieldAlert/>仅实验不合入</span>}
     {t.commitSha&&<button type="button" className="commitCopyBtn" title={'复制完整 SHA：'+t.commitSha} onClick={()=>run(()=>copyText(t.commitSha))}><GitCommitHorizontal/><span>{t.commitSha.slice(0,8)}</span><Copy/></button>}
     {!t.branch&&!worktreeBase&&!t.commitSha&&<span className="factMuted">未绑定分支或提交</span>}
    </dd>
   </div>
   <div className="factCell factFull">
    <dt className="factLabel">前置依赖任务</dt>
    <dd className="factValue line wrap">
     {depIds.length>0?depIds.map(depId=>{
      const depTask=(tasks||[]).find((item:any)=>item.taskId===depId)
      const isDone=depTask?(depTask.effectiveStatus||depTask.status)==='done':false
      return <button type="button" key={depId} title={depId} className={'depPill '+(isDone?'depReady':'depBlocked')} disabled={!depTask} onClick={()=>depTask&&openDep(depTask)}>
       {isDone?<CheckCircle2/>:<CircleDashed/>}
       <span className="cut">{depTask?depTask.title:'前置任务不可用'}</span>
      </button>
     }):<span className="factMuted">无前置依赖</span>}
    </dd>
   </div>
  </dl>

  <section className="proseSection stack">
   <h4 className="proseHeading line"><Target/><span>任务目标</span></h4>
   {t.goalSummary?.trim()?<div className="proseBody"><Rich text={t.goalSummary}/></div>:<p className="proseEmpty">尚未填写任务目标。</p>}
  </section>

  <section className="proseSection stack">
   <h4 className="proseHeading line"><Activity/><span>当前进展</span></h4>
   {t.progressSummary?.trim()?<div className="proseBody"><Rich text={t.progressSummary}/></div>:<p className="proseEmpty">尚未记录推进进展。</p>}
  </section>

  <section className={'verifyLedger stack is-'+(t.verificationStatus||'unverified')}>
   <div className="line wrap verifyLedgerHead">
    {verifyIcon}<h4 className="proseHeading">审查与门禁核验账本</h4>
    <span className="grow"/>
    <VerificationBadge status={t.verificationStatus}/>
    {t.commitSha&&<button type="button" className="commitCopyBtn" title={'复制完整 SHA：'+t.commitSha} onClick={()=>run(()=>copyText(t.commitSha))}><GitCommitHorizontal/><span>{t.commitSha.slice(0,8)}</span><Copy/></button>}
   </div>
   {t.verificationSummary?.trim()?<div className="proseBody"><Rich text={t.verificationSummary}/></div>:<p className="proseEmpty">尚未填写核验结论或门禁摘要。</p>}
  </section>
 </div>
}

export function Details({task,tasks=[],editorTasks,demand,pool,close,onSelectTask,onBack,frameLabel}:any){
 const app=useApp()
 const nav=app.nav as any
 const navFrame=app.navFrame
 const navControlled=Boolean(nav&&navFrame&&navFrame.section==='chats'&&navFrame.layer==='task')
 const [currentTask,setCurrentTask]=useState(task)
 const activeTask=navControlled?task:currentTask
 const [tab,T]=useState<number>(()=>typeof task.tab==='number'?task.tab:0)
 const [editing,setEditing]=useState(false)
 const [editDirty,setEditDirty]=useState(false)
 useLayoutEffect(()=>{
  if(!navControlled)return
  const modal=document.querySelector<HTMLElement>('.modal.sheet[aria-label="任务详情"]')
  if(!modal||modal.contains(document.activeElement))return
  const target=modal.querySelector<HTMLElement>('.detailTrail .levelBack')||modal.querySelector<HTMLElement>('.detailTitle')
  if(!target)return
  if(target.classList.contains('detailTitle')&&!target.hasAttribute('tabindex'))target.setAttribute('tabindex','-1')
  target.focus({preventScroll:true})
 },[activeTask?.taskId])
 useEffect(()=>{
  if(navControlled){
   T(typeof task.tab==='number'?task.tab:0)
   setEditing(false);setEditDirty(false)
   return
  }
  setCurrentTask(task);setEditing(false);setEditDirty(false);T(typeof task.tab==='number'?task.tab:0)
 },[task.taskId])
 const exitEditing=()=>{
  if(editing&&editDirty){
   void askConfirm({title:'放弃未保存的修改？',description:'离开当前页面将丢弃尚未保存的改动。',tone:'danger',action:'放弃修改'}).then(ok=>{
    if(ok){setEditDirty(false);setEditing(false)}
   })
   return
  }
  setEditing(false)
 }
 const {data,error}=useGet(endpoint(activeTask),app.pulse)
 const t=data?.task
 const isArchivedDemand=demand?.status==='archived'
 const getFrame=(id:string|undefined)=>id&&nav?.getFrame?nav.getFrame(id):null
 const chainFrames:any[]=[];
 if(navControlled&&navFrame){
  let cur:any=navFrame;let guard=0;const seen=new Set<string>();
  while(cur&&guard++<24&&!seen.has(cur.entryId)){seen.add(cur.entryId);chainFrames.unshift(cur);cur=cur.parentEntryId?getFrame(cur.parentEntryId):null}
 }
 const parentFrame=chainFrames.length>1?chainFrames[chainFrames.length-2]:null
 const labelForFrame=(f:any)=>{
  if(typeof frameLabel==='function')return frameLabel(f)
  if(f.layer==='project')return base(f.projectPath||app.project||'')||'任务空间'
  if(f.layer==='demand')return demand?.demandId===f.demandId?demand.title:(f.demandId||'需求')
  if(f.layer==='task')return (tasks||[]).find((x:any)=>x.taskId===f.taskId)?.title||f.taskId||'任务'
  return f.path||'任务空间'
 }
 const targetForFrame=(f:any)=>({
  path:f.path,section:'chats',layer:f.layer,projectPath:f.projectPath||app.project,
  ...(f.demandId?{demandId:f.demandId}:{}),...(f.taskId?{taskId:f.taskId}:{}),
  ...(f.pane?{pane:f.pane}:{}),machineId:f.machineId??null
 })
 const backAction=()=>{
  if(navControlled&&typeof onBack==='function'){onBack();return}
  close()
 }
 const backLabel=(()=>{
  if(parentFrame?.layer==='task'){
   const title=(tasks||[]).find((x:any)=>x.taskId===parentFrame.taskId)?.title||parentFrame.taskId||'上一任务'
   return `返回「${title}」`
  }
  if(parentFrame?.layer==='demand'){
   return `返回需求「${demand?.title||parentFrame.demandId||'需求'}」`
  }
  return '返回任务空间'
 })()
 const trailAncestors:any[]=[]
 if(navControlled&&navFrame){
  const projectFrame=chainFrames.find((f:any)=>f.layer==='project')
  if(projectFrame){
   trailAncestors.push({key:'project:'+projectFrame.entryId,label:labelForFrame(projectFrame),onClick:()=>nav?.jump?.(targetForFrame(projectFrame))})
   trailAncestors.push({key:'all-demands',label:'全部需求',onClick:()=>nav?.jump?.(targetForFrame(projectFrame))})
  }
  for(const f of chainFrames.slice(0,-1)){
   if(f===projectFrame)continue
   if(f.layer==='demand'||f.layer==='task'){
    trailAncestors.push({key:f.entryId,label:labelForFrame(f),onClick:()=>nav?.jump?.(targetForFrame(f))})
   }
  }
 }
 const trailCurrent=t?.title||activeTask?.title||'任务详情'
 const detailTrail=<LevelTrail className="detailTrail" ariaLabel="任务详情路径" back={{label:backLabel,ariaLabel:backLabel,onClick:backAction}} ancestors={navControlled?trailAncestors:undefined} current={trailCurrent} currentClassName="detailCurrent"/>

 const applyTabSwitch=(next:number)=>{
  T(next)
  if(next!==0)setEditing(false)
  if(navControlled&&navFrame&&activeTask?.taskId){
   const snap=nav?.snapshot?.(navFrame.entryId)??{}
   nav?.patchSnapshot?.({taskTabs:{...(snap.taskTabs||{}),[activeTask.taskId]:next}},navFrame.entryId)
  }
 }
 const switchTab=async(next:number)=>{
  if(next!==0&&editing&&editDirty){
   const ok=await askConfirm({
    title:'放弃未保存的修改？',
    description:'切换标签将丢弃当前任务编辑中尚未保存的改动。',
    tone:'danger',
    action:'放弃修改'
   })
   if(!ok)return
   setEditDirty(false)
   setEditing(false)
  }
  applyTabSwitch(next)
 }
 const openDep=(dep:any)=>{
  if(onSelectTask)onSelectTask(dep)
  else{setCurrentTask({...dep,tab:0});setEditing(false);T(0)}
 }
 async function transition(status:keyof typeof states){
  await api(endpoint(t),{expectedRevision:t.revision,status,needsMeReason:null},'PATCH')
  notice('已更新为「'+states[status]+'」')
 }
 async function handleArchive(){
  if(!await archiveTask(t))return false
  await api(endpoint(t),{expectedRevision:t.revision,archived:true},'PATCH')
  notice('任务已归档');close()
 }

 return <Modal title="任务详情" drawer close={close} headerStart={detailTrail} onEscape={navControlled?()=>{if(editing){exitEditing();return}backAction()}:undefined}>
 {t?<>
  <div className="detailHero stack">
   <div className="line wrap detailHeroTop">
    {categoryLabel(t.category)&&<span className={'cat '+t.category}>{categoryLabel(t.category)}</span>}
    <span className={'statusPill st-'+t.effectiveStatus}>{states[t.effectiveStatus as keyof typeof states]}</span>
    <VerificationBadge status={t.verificationStatus}/>
    {demand&&<span className="chip subtopicChip cut">{demand.title}</span>}
    {t.subtopic&&t.subtopic!==demand?.title&&<span className="chip"><Tag/>{t.subtopic}</span>}
    <span className="grow"/>
    {tab===0&&!isArchivedDemand&&<button type="button" className="border editToggleBtn" aria-pressed={editing} onClick={()=>editing?exitEditing():setEditing(true)}>{editing?'取消编辑':<><Pencil/>编辑</>}</button>}
   </div>
   <h3 className="detailTitle">{t.title}</h3>
   <small className="detailStamp">更新于 {date(t.updatedAt)} {clock(t.updatedAt)} · #{t.taskId.slice(-6)}</small>
  </div>

  <Tabs bar value={tab} on={switchTab} items={['概览','角色交手','交手记录','共享对话']}/>

  {tab===0&&(editing&&!isArchivedDemand
   ?<TaskEditor key={t.taskId} space={data.space} t={t} tasks={editorTasks??tasks} close={exitEditing} onArchived={close} onDirtyChange={setEditDirty}/>
   :<>
    <TaskInspect t={t} tasks={tasks} space={data.space} demand={demand} openDep={openDep}/>
    {!isArchivedDemand&&<div className="modalFoot inspectFoot">
     <div className="footLeft"><Action className="subtleDanger" submit={handleArchive}><Archive/>归档</Action></div>
     <button type="button" className="border" onClick={()=>setEditing(true)}><Pencil/>编辑详情</button>
     {t.effectiveStatus==='backlog'&&<Action className="primary" submit={()=>transition('in_progress')}>开始推进</Action>}
     {t.effectiveStatus==='in_progress'&&<Action className="primary" submit={()=>transition('done')}>标记完成</Action>}
     {t.effectiveStatus==='needs_me'&&<Action className="primary" submit={()=>handoff(t,'review_verdict','',{verdict:'approve'})}>验收通过</Action>}
     {t.effectiveStatus==='done'&&<Action className="border" submit={()=>transition('in_progress')}>重新打开</Action>}
    </div>}
   </>)}

  {tab===1&&(isArchivedDemand?<Empty>所属需求已完结归档，请先在需求页重开后再转交角色。</Empty>:<Relay space={data.space} t={t} demand={demand} pool={pool} close={close}/>)}

  {tab===2&&(data.handoffs.length?<div className="timelineList stack">
   {data.handoffs.map((h:any)=>{
    const toRole=h.toRoleId?by(app.roles||[],'roleId',h.toRoleId):null
    const wtLabel=h.branch||(h.worktreePath?base(h.worktreePath):'')
    return <article className="timelineCard" key={h.handoffId}>
     <div className="timelineRail" aria-hidden="true">
      {toRole?<Avatar role={toRole}/>:<span className="timelineDot"/>}
     </div>
     <div className="timelineBody stack">
      <div className="line wrap timelineHead">
       <span className="handoffPill">{types[h.kind as keyof typeof types]||h.kind}</span>
       <span className="timelineActors">
        <b>{h.fromActor}</b>
        {toRole&&<><ArrowRight/><b>{toRole.name}</b></>}
       </span>
       <span className="grow"/>
       <small>{date(h.createdAt)} {clock(h.createdAt)}</small>
      </div>
      {h.note?.trim()&&<div className="timelineNote"><Rich text={h.note}/></div>}
      {(wtLabel||h.shareId)&&<div className="line wrap timelineFoot">
       {wtLabel&&<small className="chip" title={h.worktreePath||h.branch}><GitBranch/>{wtLabel}</small>}
       {h.shareId&&<button type="button" className="factAction" onClick={()=>switchTab(3)}><Share2/>查看共享对话</button>}
      </div>}
     </div>
    </article>
   })}
  </div>:<Empty>尚无交手记录</Empty>)}

  {tab===3&&(data.shares.some((s:any)=>!s.revokedAt)?<Packets items={data.shares}/>:<Empty>暂无共享对话</Empty>)}
 </>:<Empty>{error?.message||'读取中…'}</Empty>}
 </Modal>
}
