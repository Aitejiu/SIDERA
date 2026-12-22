import {useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {Activity,Archive,ArrowLeft,ArrowRightLeft,BookOpen,ChevronDown,ChevronUp,Columns3,Compass,Eye,FileText,Flag,FlaskConical,GitBranch,GitCommitHorizontal,Inbox,Link2,List,Lock,MessagesSquare,PanelLeft,Pencil,Plus,RotateCcw,Send,Share2,ShieldAlert,SlidersHorizontal,Tag,Trash2,UserPlus,UserRound,UsersRound} from 'lucide-react'
import {api,askConfirm,Avatar,base,by,canonWorkspacePath,date,Empty,Field,Icon,id,matches,Modal,ModalFoot,notice,permissions,Pick,Pop,run,saved,SearchBox,Tabs,useApp,useGet} from '../../shared/core'
import {Rich} from '../../shared/Rich'
import {Packets} from './Sharing'
import {Action,type AgentRecruitingPolicy,agentRecruitingPolicies,autonomyModeOptions,autonomyModes,boardPath,branchPolicies,categories,categoryLabel,chatOptions,DEFAULT_AUTONOMY_MODE,type DemandNextStepOwner,demandNextStepOwners,type DemandParticipantSessionView,type DemandParticipantView,demandStatuses,EMPTY_OVERVIEW,fetchBranchPeers,formatRelativeTime,milestoneStatuses,needsMeLaneBadge,normalizeBoardDemands,type NormalizedDemand,options,participantStateLabels,poolRoleOptions,pulseLabel,recallPeerSessions,resolveAgentPool,type ResolvedAgentPool,reviewPolicies,rootOf} from './shared'
import {ChatLink,Details,endpoint,FocusTask,taskActions,TaskEditor,tasksPath} from './Details'
import {contextMenu,copyText,RowMenu} from '../../shared/ContextMenu'
import {LevelTrail} from '../../shared/LevelTrail'

export function ProjectNav({path}:{path:string}){
 const app=useApp(),s=(app.summaries||[]).find((x:any)=>canonWorkspacePath(x.projectKey)===canonWorkspacePath(path))||{}
 return <button type="button" className="projectNav" aria-pressed={path===app.project} title={path} onClick={()=>{app.openProject(path);app.mob(false)}}>
 <Columns3/><span className="grow">任务空间</span>
 {s?.needsMe>0&&<small className="attn">{s.needsMe} 待处理</small>}
 {s?.inProgress>0&&<small title="推进中"><Activity/>{s.inProgress}</small>}
 {s?.total>0&&<small title="总任务">{s.total}</small>}
 </button>
}

const toLines=(xs:readonly string[]|undefined)=>(xs||[]).join('\n')
const fromLines=(raw:string)=>raw.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)
const cleanMilestonePayload=(m:any)=>({
 ...(m.id?{id:m.id}:{}),
 title:m.title.trim(),
 status:m.status,
 ...(m.branch?.trim()?{branch:m.branch.trim()}:{}),
 ...(m.commitSha?.trim()?{commitSha:m.commitSha.trim()}:{}),
 ...(m.summary?.trim()?{summary:m.summary.trim()}:{}),
 ...(m.updatedAt?{updatedAt:m.updatedAt}:{})
})
const cleanNotePayload=(n:any)=>({
 ...(n.id?{id:n.id}:{}),
 text:n.text.trim(),
 resolved:Boolean(n.resolved),
 ...(n.createdAt?{createdAt:n.createdAt}:{})
})
const permLabel=(mode?:string|null)=>mode?(permissions[mode as keyof typeof permissions]||mode):'跟随运行时'

function resolveManagerChat(app:any,data:any){
 const space=data?.space
 if(!space)return null
 if(space.managerChatId&&data.managerChatPulse&&!data.managerChatPulse.sessionDetached){
  return {chatId:space.managerChatId,pulse:data.managerChatPulse}
 }
 if(space.managerRoleId){
  const matched=(app.chats||[]).find((c:any)=>c.status!=='archived'&&c.roleId===space.managerRoleId&&rootOf(app,c)===space.projectKey)
  if(matched)return {chatId:matched.chatId,pulse:null}
 }
 return null
}

function derivedNextStep(d:NormalizedDemand):string{
 if(d.nextStepText.trim())return d.nextStepText.trim()
 if(d.status==='archived')return '已完结归档（只读）'
 if(d.status==='inbox')return '待整理，尚未立项'
 if(d.effectiveStatus==='awaiting_plan')return '等待你确认安排'
 if(d.effectiveStatus==='awaiting_merge')return '等待你确认合入'
 if(d.effectiveStatus==='blocked')return '存在待答复子任务'
 return '等待推进'
}

const DONE_PREVIEW_LIMIT=5
const DECISION_PREVIEW_LIMIT=3

function DoneCompactRow({t,open}:any){
 return <button type="button" className="doneCompactRow" onClick={()=>open()} title={t.title}>
  <span className="doneCheck" aria-hidden="true">✓</span>
  <span className="cut grow">{t.title}</span>
  {t.verificationStatus==='passed'&&<small className="doneVerified">已核验</small>}
 </button>
}

function DoneCompactGroup({tasks,openTask}:any){
 const [showAll,setShowAll]=useState(false)
 if(!tasks.length)return null
 const visible=showAll?tasks:tasks.slice(0,DONE_PREVIEW_LIMIT)
 const hidden=tasks.length-visible.length
 return <div className="doneCompactList">
  {visible.map((t:any)=><DoneCompactRow key={t.taskId} t={t} open={()=>openTask(t)}/>)}
  {hidden>0&&<button type="button" className="linkBtn doneExpandBtn" onClick={()=>setShowAll(true)}>展开其余 {hidden} 项已完成</button>}
  {showAll&&tasks.length>DONE_PREVIEW_LIMIT&&<button type="button" className="linkBtn doneExpandBtn" onClick={()=>setShowAll(false)}>收起已完成</button>}
 </div>
}

function Card({t,open,archived=false}:any){
 const app=useApp(),role=by(app.roles||[],'roleId',t.ownerRoleId),pulse=t.pulse,todo=pulse?.todoSummary
 const el=useRef<HTMLDivElement>(null),[visible,V]=useState(false)
 // Board summaries omit share counts. Only request details for visible rows.
 useEffect(()=>{
  const watcher=new IntersectionObserver(([entry])=>V(entry.isIntersecting))
  if(el.current)watcher.observe(el.current)
  return()=>watcher.disconnect()
 },[])
 const {data}=useGet(visible?endpoint(t):undefined,app.pulse)
 const count=data?.shares?.filter((s:any)=>!s.revokedAt).length||0
 const dep=t.dependencyState
 const pendingDeps=dep&&dep.total>0?dep.total-dep.completed:0
 const attnBadge=needsMeLaneBadge(t)
 const menuOpts=taskActions(app,t,open)
 return <div ref={el} className={'taskRow'+(attnBadge?' isNeedsMe':'')} {...contextMenu(menuOpts)}>
 <button type="button" onClick={()=>open()} data-nav-key={'task:' + t.taskId} className="taskBody">
 <div className="line wrap cardChips">
  {categoryLabel(t.category)&&<small className={'cat '+t.category}>{categoryLabel(t.category)}</small>}
  {attnBadge&&<small className="chip attnBadge">{attnBadge}</small>}
  {t.subtopic&&<small className="chip subtopicChip cut"><Tag/>{t.subtopic}</small>}
  {t.verificationStatus==='passed'&&<small className="chip verifyPassed">✓ 已核验</small>}
  {t.verificationStatus==='failed'&&<small className="chip verifyFailed">✕ 未通过</small>}
  {dep&&dep.total>0&&(dep.ready?<small className="chip depReady"><Link2/>前置已就绪</small>:<small className="chip depBlocked" title={'等待：'+(dep.blockingTitles||[]).join('、')}><Link2/>等待前置 {pendingDeps}</small>)}
 </div>
 <b>{t.title}</b>
 {todo?.total>0&&<small className="cut">{todo.completed}/{todo.total} · {todo.activeText||'待办'}</small>}
 {(t.branch||t.worktreePath||t.commitSha)&&<div className="line wrap cardMeta">
  {(t.branch||t.worktreePath)&&<small className="cut" title={t.worktreePath}><GitBranch/> {t.branch||base(t.worktreePath)}</small>}
  {t.commitSha&&<code className="commitChip" title={t.commitSha}><GitCommitHorizontal/>{t.commitSha.slice(0,8)}</code>}
 </div>}
 </button>
 <div className="line wrap"><small className="cut grow">{role?.name||'未分配'}</small>
 {count>0&&<button type="button" onClick={()=>open()} title="关联分享"><Share2/>{count}</button>}
 {pulse&&!t.sessionDetached&&!(archived&&pulse.runState==='paused_error')&&<small className={pulse.runState}><Activity/> {pulseLabel[pulse.runState as keyof typeof pulseLabel]}</small>}<ChatLink t={t}/>
 <RowMenu options={menuOpts} label={'更多任务操作：'+t.title}/></div>
 </div>
}

function ParticipantAvatars({participants,leadRoleName}:{participants:readonly DemandParticipantView[],leadRoleName:string|null}){
 const primary=leadRoleName||participants[0]?.roleName||''
 if(!primary&&participants.length===0)return <span className="demandUnassigned">待认领</span>
 const shown=participants.slice(0,3)
 const extra=Math.max(0,participants.length-shown.length)
 return <span className="avatarGroup line">
  {shown.length>0&&<span className="avatarStack">{shown.map(p=><span key={p.roleId} className="avatarWrap" title={p.roleName+(p.duties.length?' · '+p.duties.join('、'):'')}><Avatar role={{name:p.roleName,avatar:p.roleAvatar}}/></span>)}</span>}
  {primary&&<span className="cut leadName">{primary}</span>}
  {extra>0&&<small className="avatarExtra">+{extra}</small>}
 </span>
}

function DemandGateCard({demand,managerTarget,inWorkspace=false,onOpenDemand,onRework}:{
 demand:NormalizedDemand
 managerTarget:{chatId:string,pulse:any}|null
 inWorkspace?:boolean
 onOpenDemand?:(demandId:string)=>void
 onRework:(demand:NormalizedDemand,note:string)=>void
}){
 const app=useApp()
 const isPlan=demand.status==='awaiting_plan'
 const summary=isPlan?demand.planSummary:demand.mergeSummary
 const sha=demand.mergeCommitSha||demand.latestCommitSha
 const [note,setNote]=useState('')
 const [approvedDraftIds,setApprovedDraftIds]=useState<string[]>(()=>(demand.proposedRoles||[]).map(r=>r.draftId))

 const toggleDraft=(draftId:string)=>{
  setApprovedDraftIds(prev=>prev.includes(draftId)?prev.filter(x=>x!==draftId):[...prev,draftId])
 }

 async function approve(){
  if(isPlan){
   await api(`task-space/demands/${encodeURIComponent(demand.demandId)}/gate`,{
    action:'approve_plan',
    expectedRevision:demand.revision,
    ...(demand.proposedRoles.length>0?{approvedRoleDraftIds:approvedDraftIds}:{})
   })
   if(approvedDraftIds.length>0)await app.refresh?.()
   notice(approvedDraftIds.length>0?`已批准开干并新增 ${approvedDraftIds.length} 个常驻智能体`:'已批准开干')
  }else{
   await api(`task-space/demands/${encodeURIComponent(demand.demandId)}/gate`,{
    action:'approve_merge',
    expectedRevision:demand.revision
   })
   if(demand.ephemeralRoleIds.length>0)await app.refresh?.()
   notice('已批准合入并归档需求')
  }
 }

 return <article className="focusTask focusGate stack">
  <div className="line wrap">
   <small className="gateKindPill">{isPlan?'待确认安排':'已验收 · 待确认合入'}</small>
   {inWorkspace
    ?<b className="grow cut">{demand.title}</b>
    :<button type="button" className="grow focusTitleBtn" onClick={()=>onOpenDemand?.(demand.demandId)}><b className="cut">{demand.title}</b></button>}
   {demand.branches.length>0
    ?demand.branches.slice(0,2).map(b=><code key={b} className="wsBranch cut">{b}</code>)
    :<small className="chip">无分支</small>}
   {demand.branches.length>2&&<small className="chip">+{demand.branches.length-2} 分支</small>}
   {sha&&<code className="commitChip" title={sha}><GitCommitHorizontal/>{sha.slice(0,8)}</code>}
   {demand.isolatedExperiment&&<small className="chip isolationChip"><FlaskConical/>仅实验不合入</small>}
  </div>
  {demand.allowPaths.length>0&&<small className="gateScope cut" title={demand.allowPaths.join(', ')}>作用范围：{demand.allowPaths.join('、')}</small>}
  {summary?.trim()
   ?<div className="gateSummary"><Rich text={summary}/></div>
   :<p>{isPlan?'Manager 已提交本需求的简要步骤与参与安排，等待你确认后开始推进。':'本需求已完成验证与审查，等待你确认合入并归档。'}</p>}
  <small className="gateConsequence">
   {isPlan
    ?'批准后果：需求将转为进行中，仅在本需求隔离上下文内开始推进。'
    :'批准后果：需求将标记为已完结归档，本需求创建的临时补位角色将自动归档。'}
  </small>
  {isPlan&&demand.proposedRoles.length>0&&<div className="proposedRolesBox stack">
   <small className="proposedRolesTitle"><UserPlus/>新常驻智能体提案（勾选后随批准一并创建）</small>
   {demand.proposedRoles.map(pr=><label key={pr.draftId} className="line proposedRoleRow">
    <input type="checkbox" checked={approvedDraftIds.includes(pr.draftId)} onChange={()=>toggleDraft(pr.draftId)}/>
    <span className="grow">
     <b>批准同时新增常驻智能体「{pr.name}」</b>
     <small className="inlineMeta">（{permLabel(pr.permissionMode)}）</small>
     {pr.description&&<small className="proposedRoleDesc">{pr.description}</small>}
    </span>
   </label>)}
  </div>}
  {!isPlan&&<Field label="" placeholder="返工说明（退回时可选）…" value={note} on={setNote}/>}
  <div className="line wrap gateActions">
   {isPlan&&managerTarget&&<button type="button" className="border compactBtn" onClick={()=>app.go('chats/'+managerTarget.chatId)}><MessagesSquare/>跳 Manager 对话讨论</button>}
   {!isPlan&&!inWorkspace&&<button type="button" className="border compactBtn" onClick={()=>onOpenDemand?.(demand.demandId)}><Eye/>查看需求与证据</button>}
   <button type="button" className="border compactBtn" onClick={()=>onRework(demand,note)}><RotateCcw/>{isPlan?'退回调整':'退回返工'}</button>
   <span className="grow"/>
   <Action className="primary" submit={approve}>{isPlan?'批准开干':'批准合入并归档'}</Action>
  </div>
 </article>
}

type DecisionItem=
 |{readonly key:string,readonly kind:'merge'|'plan',readonly updatedAt:string,readonly demand:NormalizedDemand}
 |{readonly key:string,readonly kind:'task',readonly updatedAt:string,readonly task:any,readonly demand:NormalizedDemand|null}

function DecisionBand({items,managerTarget,onOpenDemand,onRework,onOpenTask}:{
 items:readonly DecisionItem[]
 managerTarget:{chatId:string,pulse:any}|null
 onOpenDemand:(demandId:string)=>void
 onRework:(demand:NormalizedDemand,note:string)=>void
 onOpenTask:(task:any,demand:NormalizedDemand|null)=>void
}){
 const [expanded,setExpanded]=useState(false)
 if(!items.length)return null
 const visible=expanded?items:items.slice(0,DECISION_PREVIEW_LIMIT)
 const hidden=items.length-visible.length
 return <section className="focusBand stack" aria-label="需要我决定">
  <div className="line wrap">
   <Inbox/><b>需要我决定</b>
   <small className="tabCount attnCount">{items.length}</small>
   <span className="grow"/>
   {items.length>DECISION_PREVIEW_LIMIT&&<button type="button" className="linkBtn" onClick={()=>setExpanded(v=>!v)}>
    {expanded?<><ChevronUp/>收起</>:<><ChevronDown/>展开其余 {hidden} 项待决定</>}
   </button>}
  </div>
  {visible.map(item=>item.kind==='task'
   ?<FocusTask key={item.key+':'+item.task.revision} t={item.task} demand={item.demand} onOpenDemand={onOpenDemand} open={(tab=0)=>onOpenTask({...item.task,tab},item.demand)}/>
   :<DemandGateCard key={item.key+':'+item.demand.revision} demand={item.demand} managerTarget={managerTarget} onOpenDemand={onOpenDemand} onRework={onRework}/>)}
 </section>
}

function DemandList({demands,activeTab,activeDemands,space,overview,hasManager,onOpenDemand,onNewDemand,onConvertTarget}:{
 demands:readonly NormalizedDemand[]
 activeTab:number
 activeDemands:readonly NormalizedDemand[]
 space:any
 overview:any
 hasManager:boolean
 onOpenDemand:(demandId:string)=>void
 onNewDemand:(dest?:'active'|'inbox')=>void
 onConvertTarget:(demand:NormalizedDemand)=>void
}){
 const isInbox=activeTab===1
 const isArchived=activeTab===2

 async function promoteInbox(d:NormalizedDemand){
  if(d.synthetic&&d.syntheticNoteId){
   const clean=(d.briefMarkdown||d.title).trim()
   await api('task-space/demands',{
    project:space.projectKey,
    operationId:id(),
    title:clean.slice(0,160),
    briefMarkdown:clean,
    status:'active',
    dispatchToManager:hasManager
   })
   const notes=(overview.notes||[]).map((n:any)=>n.id===d.syntheticNoteId?{...n,resolved:true}:n).map(cleanNotePayload)
   try{
    await api('task-space/board',{project:space.projectKey,expectedRevision:space.revision,projectOverview:{notes}},'PATCH')
   }catch{
    notice('已创建新需求，但旧备忘标记失败，请刷新后核对')
    return
   }
  }else{
   await api(`task-space/demands/${encodeURIComponent(d.demandId)}`,{
    expectedRevision:d.revision,
    status:'active',
    nextStepOwner:hasManager?'manager':'none'
   },'PATCH')
  }
  notice(hasManager?'已立项并交由 Manager 推进':'已立项为进行中需求')
 }

 if(!demands.length){
  return <div className="ledgerEmpty stack">
   <Empty>
    {isInbox?'待整理备忘为空，随时把零散想法收进这里。'
     :isArchived?'暂无已完结的历史需求。'
     :'当前无进行中需求'}
   </Empty>
   {!isArchived&&<button type="button" className="border selfCenter" onClick={()=>onNewDemand(isInbox?'inbox':'active')}>
    <Plus/>{isInbox?'记一条待整理备忘':'新需求'}
   </button>}
  </div>
 }

 return <div className="demandTable" role="list">
  <div className="demandHead" aria-hidden="true">
   <span>需求</span>
   <span>{isArchived?'交付摘要与归档':'当前状态与下一步'}</span>
   <span>{isArchived?'参与与完结时间':'负责人与参与智能体'}</span>
   <span className="demandColRight">步骤进度</span>
  </div>
  {demands.map(d=>{
   const stamp=isArchived?formatRelativeTime(d.archivedAt||d.updatedAt):formatRelativeTime(d.nextStepUpdatedAt||d.updatedAt)
   const sha=d.mergeCommitSha||d.latestCommitSha
   const isAttn=d.effectiveStatus==='awaiting_plan'||d.effectiveStatus==='awaiting_merge'||d.effectiveStatus==='blocked'
   return <article key={d.demandId} role="listitem" className={'demandRow'+(isAttn?' isAttn':'')+(isArchived?' isArchivedRow':'')+(isInbox?' isInboxRow':'')}>
    <div className="demandCellTitle">
     <button type="button" className="demandOpenBtn" data-nav-key={'demand:' + d.demandId} onClick={()=>onOpenDemand(d.demandId)}>
      <b className="cut demandTitleText">{d.title}</b>
      <span className="line wrap demandSubPills">
       {d.branches.length>0
        ?<small className="chip" title={d.branches.join(', ')}><GitBranch/>{d.branches.length} 分支</small>
        :<small className="chip mutedChip">无分支</small>}
       {d.isolatedExperiment&&<small className="chip isolationChip"><FlaskConical/>仅实验</small>}
       {isArchived&&sha&&<code className="commitChip" title={sha}><GitCommitHorizontal/>{sha.slice(0,8)}</code>}
       {isArchived&&<small className="chip mutedChip">只读</small>}
      </span>
     </button>
    </div>
    <div className="demandCellState">
     <span className="line wrap demandStateTop">
      <span className={'demandStatus ds-'+d.effectiveStatus}>{demandStatuses[d.effectiveStatus]}</span>
      {stamp&&<small className="demandStamp">{stamp}</small>}
     </span>
     <small className="cut demandNextText" title={derivedNextStep(d)}>{derivedNextStep(d)}</small>
    </div>
    <div className="demandCellPeople">
     <ParticipantAvatars participants={d.participants} leadRoleName={d.leadRoleName}/>
     {isArchived&&d.archivedAt&&<small className="demandStamp">{date(d.archivedAt)} 归档</small>}
    </div>
    <div className="demandCellProgress demandColRight">
     <span className="demandStepCount">{d.taskStats.total>0?`${d.taskStats.completed}/${d.taskStats.total}`:'直推'}</span>
    </div>
    {isInbox&&<div className="demandInboxActions line wrap">
     <Action className="border compactBtn" submit={()=>promoteInbox(d)}><Send/>交给 Manager 立项</Action>
     <button type="button" className="border compactBtn" disabled={!activeDemands.length} title={activeDemands.length?'将本条备忘转为某在途需求的子任务':'当前没有进行中的需求'} onClick={()=>onConvertTarget(d)}><ArrowRightLeft/>转为在途需求子任务…</button>
    </div>}
   </article>
  })}
 </div>
}

function DemandKanban({demands,onOpenDemand}:{demands:readonly NormalizedDemand[],onOpenDemand:(demandId:string)=>void}){
 const columns=[
  {key:'inbox',label:'待整理',match:(d:NormalizedDemand)=>d.effectiveStatus==='inbox'},
  {key:'active',label:'进行中',match:(d:NormalizedDemand)=>d.effectiveStatus==='active'},
  {key:'attn',label:'待我决定 / 受阻',match:(d:NormalizedDemand)=>d.effectiveStatus==='awaiting_plan'||d.effectiveStatus==='awaiting_merge'||d.effectiveStatus==='blocked'},
  {key:'archived',label:'已完结',match:(d:NormalizedDemand)=>d.effectiveStatus==='archived'}
 ] as const
 return <div className="demandLanes">
  {columns.map(col=>{
   const rows=demands.filter(col.match)
   return <section key={col.key} className={'demandLane dl-'+col.key}>
    <div className="line demandLaneHead">
     <b>{col.label}</b>
     <small className="tabCount">{rows.length}</small>
    </div>
    <div className="demandLaneBody stack">
     {rows.map(d=><button key={d.demandId} type="button" className={'demandCard stack'+(col.key==='attn'?' isAttn':'')} onClick={()=>onOpenDemand(d.demandId)}>
      <div className="line wrap">
       <span className={'demandStatus ds-'+d.effectiveStatus}>{demandStatuses[d.effectiveStatus]}</span>
       {d.isolatedExperiment&&<small className="chip isolationChip"><FlaskConical/>仅实验</small>}
       <span className="grow"/>
       <small className="demandStepCount">{d.taskStats.total>0?`${d.taskStats.completed}/${d.taskStats.total}`:'直推'}</small>
      </div>
      <b className="demandCardTitle">{d.title}</b>
      <small className="cut demandNextText">{derivedNextStep(d)}</small>
      <div className="line wrap demandCardFoot">
       <ParticipantAvatars participants={d.participants} leadRoleName={d.leadRoleName}/>
       <span className="grow"/>
       {d.branches.length>0?<small className="chip"><GitBranch/>{d.branches.length} 分支</small>:<small className="chip mutedChip">无分支</small>}
      </div>
     </button>)}
     {!rows.length&&<small className="noTask">暂无需求</small>}
    </div>
   </section>
  })}
 </div>
}

function DemandParticipants({demand,space,isArchived,expandAll,onOpenRecall}:{
 demand:NormalizedDemand
 space:any
 isArchived:boolean
 expandAll:boolean
 onOpenRecall:()=>void
}){
 const app=useApp()
 const [openRoles,setOpenRoles]=useState<Record<string,boolean>>({})
 const toggleRole=(roleId:string)=>setOpenRoles(prev=>({...prev,[roleId]:!prev[roleId]}))

 async function promoteRole(p:DemandParticipantView){
  await api('task-space/agent-pool/promote-role',{roleId:p.roleId,project:space.projectKey})
  await app.refresh?.()
  notice(`已将「${p.roleName}」转为常驻智能体`)
 }

 async function openSession(p:DemandParticipantView,s:DemandParticipantSessionView){
  if(isArchived||!s.archived){
   app.go('chats/'+s.chatId)
   return false
  }
  const res=await recallPeerSessions(app,{
   project:space.projectKey,
   branch:s.branch||demand.branches[0]||null,
   chatIds:[s.chatId]
  })
  notice(res.rehydrated?`已重挂分支工作树并捞回 ${p.roleName}`:`已捞回 ${p.roleName} 原会话`)
  if(res.primaryChatId)app.go('chats/'+res.primaryChatId)
 }

 return <section className="dwSection stack" id="demand-participants">
  <div className="line wrap sectionHead">
   <UsersRound/><b>本需求参与智能体</b>
   <small className="tabCount">{demand.participants.length}</small>
   <span className="grow"/>
   {!isArchived&&(demand.branches.length>0||demand.participants.some(p=>p.sessions.length>0))&&<button type="button" className="border compactBtn" onClick={onOpenRecall}><RotateCcw/>捞回角色返工</button>}
  </div>
  {demand.participants.length>0?<div className="participantGrid">
   {demand.participants.map(p=>{
    const isExpanded=expandAll||(openRoles[p.roleId]??p.sessions.length<=1)
    const dutyText=p.duties.length>0?p.duties.join(' · '):p.assignedTaskCount>0?`${p.completedTaskCount}/${p.assignedTaskCount} 子任务`:'参与协作'
    return <article key={p.roleId} className="participantCard stack">
     <div className="line wrap participantHead">
      <Avatar role={{name:p.roleName,avatar:p.roleAvatar}}/>
      <div className="grow cut">
       <div className="line wrap participantNameRow">
        <b className="cut">{p.roleName}</b>
        {p.isLead&&<small className="chip subtopicChip">负责人</small>}
        {p.permissionMode==='plan'&&<small className="chip">只读</small>}
        {p.isEphemeral&&<small className="chip ephemeralChip">临时补位</small>}
       </div>
       <small className="cut" title={dutyText}>{dutyText}</small>
      </div>
      <span className={'pulsePill '+p.activeState}><i/>{participantStateLabels[p.activeState]}</span>
      {p.isEphemeral&&<Action className="border compactBtn promoteRoleBtn" submit={()=>promoteRole(p)}>转为常驻</Action>}
     </div>
     {p.sessions.length>0&&<div className="participantSessions stack">
      {p.sessions.length>1&&<button type="button" className="linkBtn selfStart sessionToggleBtn" aria-expanded={isExpanded} onClick={()=>toggleRole(p.roleId)}>
       {isExpanded?<><ChevronUp/>收起 {p.sessions.length} 段会话</>:<><ChevronDown/>展开 {p.sessions.length} 段会话</>}
      </button>}
      {isExpanded&&<div className="line wrap sessionPills">
       {p.sessions.map(s=><Action key={s.chatId} className={'peerPill'+(s.archived?' isArchived':'')} title={isArchived?`只读查看历史会话（不唤醒）：${s.title}`:s.archived?`点击捞回 ${p.roleName}：${s.title}`:`打开 ${p.roleName}：${s.title}`} submit={()=>openSession(p,s)}>
        <MessagesSquare/>
        <span className="cut">{s.title}</span>
        {s.branch&&<small className="peerBranchTag cut">{s.branch}</small>}
        {!isArchived&&(s.runState==='running'||s.runState==='queued')&&<i className="peerDot running" aria-hidden="true"/>}
        {s.archived&&<small className="peerArchTag">{isArchived?'只读':'已归档'}</small>}
       </Action>)}
      </div>}
     </div>}
    </article>
   })}
  </div>:<p className="proseEmpty">暂未登记参与智能体。</p>}
 </section>
}

function DemandWorkspace({demand:boardDemand,boardTasks,space,managerTarget,onBack,onAddSubtask,onOpenTask,onOpenRecall}:{
 demand:NormalizedDemand
 boardTasks:readonly any[]
 space:any
 managerTarget:{chatId:string,pulse:any}|null
 onBack:()=>void
 onAddSubtask:(demand:NormalizedDemand)=>void
 onOpenTask:(task:any,demand:NormalizedDemand)=>void
 onOpenRecall:(demand:NormalizedDemand,mode:'recall'|'rework'|'reopen',initialNote?:string)=>void
}){
 const app=useApp()
 const {data:detail}=useGet(!boardDemand.synthetic?`task-space/demands/${encodeURIComponent(boardDemand.demandId)}`:undefined,app.pulse)
 const hasFreshDetail=detail?.demand?.demandId===boardDemand.demandId&&(Number(detail.demand.revision)||0)>=(boardDemand.revision||0)
 const demand:NormalizedDemand=useMemo(()=>{
  if(hasFreshDetail){
   const merged=normalizeBoardDemands(app,{space,demands:[detail.demand],tasks:Array.isArray(detail.tasks)?detail.tasks:boardTasks})
   return merged.demands[0]||boardDemand
  }
  return boardDemand
 },[hasFreshDetail,detail,boardDemand,app,space,boardTasks])
 const tasks:readonly any[]=hasFreshDetail&&Array.isArray(detail.tasks)?detail.tasks:boardTasks
 const shares:readonly any[]=hasFreshDetail&&Array.isArray(detail.shares)?detail.shares:[]

 const isArchived=demand.status==='archived'
 const isPendingGate=demand.status==='awaiting_plan'||demand.status==='awaiting_merge'
 const [nextDraft,setNextDraft]=useState<{text:string,owner:DemandNextStepOwner,revision:number}|null>(null)
 const [briefDraft,setBriefDraft]=useState<{brief:string,branchesText:string,allowPathsText:string,revision:number}|null>(null)
 useEffect(()=>{app.setFormDirty?.(Boolean(nextDraft||briefDraft));return()=>{app.setFormDirty?.(false)}},[nextDraft,briefDraft])
 const [expandAllSessions,setExpandAllSessions]=useState(false)
 const totalSessions=demand.participants.reduce((sum,p)=>sum+p.sessions.length,0)
 const sha=demand.mergeCommitSha||demand.latestCommitSha

 const openTasks=tasks.filter(t=>(t.effectiveStatus||t.status)!=='done')
 const doneTasks=tasks.filter(t=>(t.effectiveStatus||t.status)==='done')

 async function toggleIsolated(){
  const next=!demand.isolatedExperiment
  await api(`task-space/demands/${encodeURIComponent(demand.demandId)}/gate`,{
   action:'set_isolated',
   isolatedExperiment:next,
   expectedRevision:demand.revision
  })
  notice(next?'已标记为仅实验不合入':'已解除该需求的实验隔离')
 }

 async function saveNextStep(){
  if(!nextDraft)return
  await api(`task-space/demands/${encodeURIComponent(demand.demandId)}`,{
   expectedRevision:nextDraft.revision,
   nextStepText:nextDraft.text.trim(),
   nextStepOwner:nextDraft.owner
  },'PATCH')
  setNextDraft(null)
  notice('下一步已更新')
 }

 async function saveBrief(){
  if(!briefDraft)return
  await api(`task-space/demands/${encodeURIComponent(demand.demandId)}`,{
   expectedRevision:briefDraft.revision,
   briefMarkdown:briefDraft.brief,
   branches:fromLines(briefDraft.branchesText),
   allowPaths:fromLines(briefDraft.allowPathsText)
  },'PATCH')
  setBriefDraft(null)
  notice('需求说明已保存')
 }

 async function archiveDemand(){
  if(!await askConfirm({
   title:`归档完结需求「${demand.title}」？`,
   description:'归档后该需求将移入「已完结历史」以只读模式保留，本需求创建的临时补位角色将自动归档。随时可显式重开返工。',
   action:'归档完结'
  }))return false
  await api(`task-space/demands/${encodeURIComponent(demand.demandId)}/gate`,{
   action:'archive',
   expectedRevision:demand.revision
  })
  if(demand.ephemeralRoleIds.length>0)await app.refresh?.()
  notice('需求已归档完结')
 }

 return <div className="demandWorkspace stack">
  <div className="dwHeader stack">
   <div className="line wrap dwTitleRow">
    <h1 className="dwTitle">{demand.title}</h1>
    <span className={'demandStatus ds-'+demand.effectiveStatus}>{demandStatuses[demand.effectiveStatus]}</span>
    {!isArchived&&<Action className={'wsIsoBtn'+(demand.isolatedExperiment?' isIsolated':'')} aria-pressed={demand.isolatedExperiment} title="仅实验不合入：禁止自动合入基准分支" submit={toggleIsolated}>
     <FlaskConical/>{demand.isolatedExperiment?'仅实验不合入':'仅实验'}
    </Action>}
    <span className="grow"/>
    {!isArchived&&<div className="line wrap dwActions">
     <button type="button" className="border compactBtn" onClick={()=>setBriefDraft({brief:demand.briefMarkdown,branchesText:toLines(demand.branches),allowPathsText:toLines(demand.allowPaths),revision:demand.revision})}><Pencil/>编辑需求说明</button>
     <button type="button" className="primary compactBtn" onClick={()=>onAddSubtask(demand)}><Plus/>添加子任务</button>
     <Action className="border compactBtn" submit={archiveDemand}><Archive/>归档完结</Action>
    </div>}
   </div>
   <div className="line wrap dwMetaRow">
    {demand.branches.length>0
     ?demand.branches.map(b=><code key={b} className="wsBranch cut"><GitBranch/> {b}</code>)
     :<small className="chip mutedChip">无分支</small>}
    {sha&&<button type="button" className="commitChip commitBtn" title={'复制完整 SHA：'+sha} onClick={()=>run(()=>copyText(sha))}><GitCommitHorizontal/>{sha.slice(0,8)}</button>}
    {demand.allowPaths.length>0&&<small className="chip" title={demand.allowPaths.join(', ')}>允许路径：{demand.allowPaths.join('、')}</small>}
    <small>{demand.taskStats.total>0?`子任务 ${demand.taskStats.completed}/${demand.taskStats.total}`:'直推需求'}</small>
   </div>
  </div>

  {isArchived&&<section className="archiveReadOnlyBanner line wrap" role="status">
   <Eye className="bannerIcon"/>
   <span className="grow">
    <b>已完结历史归档 · 当前为只读查阅，不会唤醒后台进程</b>
    {demand.archivedAt&&<small>归档于 {date(demand.archivedAt)}{sha?` · 提交 ${sha.slice(0,8)}`:''}</small>}
   </span>
   <button type="button" className="border compactBtn" disabled={totalSessions===0} onClick={()=>{setExpandAllSessions(true);document.getElementById('demand-participants')?.scrollIntoView?.({behavior:'smooth',block:'nearest'})}}>
    <MessagesSquare/>只读查看历史会话{totalSessions>0?` (${totalSessions})`:''}
   </button>
   <button type="button" className="primary compactBtn" onClick={()=>onOpenRecall(demand,'reopen')}>
    <RotateCcw/>重开需求并捞回角色返工
   </button>
  </section>}

  {isPendingGate&&<section className="focusBand stack">
   <DemandGateCard key={demand.demandId+':'+demand.status+':'+demand.revision} demand={demand} managerTarget={managerTarget} inWorkspace onRework={(d,n)=>onOpenRecall(d,'rework',n)}/>
  </section>}

  <section className="nextStepStrip stack">
   {nextDraft?<div className="stack">
    <Field label="下一步" placeholder="明确接下来要完成的一件事…" value={nextDraft.text} maxLength={280} on={(text:string)=>setNextDraft({...nextDraft,text})}/>
    <div className="line wrap">
     <label className="inlinePickLabel">当前负责方<Pick label="当前负责方" options={options(demandNextStepOwners)} value={nextDraft.owner} on={(owner:DemandNextStepOwner)=>setNextDraft({...nextDraft,owner})}/></label>
     <span className="grow"/>
     <button type="button" onClick={()=>setNextDraft(null)}>取消</button>
     <Action className="primary" submit={saveNextStep}>保存下一步</Action>
    </div>
   </div>:<div className="line wrap">
    <span className="nextStepLabel">下一步：</span>
    <b className="grow nextStepValue">{demand.nextStepText.trim()||(isArchived?'本需求已完结归档':'尚未填写下一步')}</b>
    <span className="chip">{demandNextStepOwners[demand.nextStepOwner]}</span>
    {demand.nextStepUpdatedAt&&<small>{formatRelativeTime(demand.nextStepUpdatedAt)}</small>}
    {!isArchived&&<button type="button" className="border compactBtn" onClick={()=>setNextDraft({text:demand.nextStepText,owner:demand.nextStepOwner,revision:demand.revision})}><Pencil/>更新下一步</button>}
   </div>}
  </section>

  <DemandParticipants demand={demand} space={space} isArchived={isArchived} expandAll={expandAllSessions} onOpenRecall={()=>onOpenRecall(demand,'recall')}/>

  <section className="dwSection demandBriefCard stack">
   <div className="line wrap sectionHead">
    <FileText/><b className="grow">本需求目标与方案黑板</b>
    <small className="chip mutedChip">仅限本需求隔离</small>
    {!isArchived&&!briefDraft&&<button type="button" className="border compactBtn" onClick={()=>setBriefDraft({brief:demand.briefMarkdown,branchesText:toLines(demand.branches),allowPathsText:toLines(demand.allowPaths),revision:demand.revision})}><Pencil/>编辑</button>}
   </div>
   {briefDraft?<div className="stack">
    <Field label="目标、非目标与方案说明（Markdown）" multi rows={8} placeholder="仅沉淀本需求的目标、非目标、边界限制与交付结论…" value={briefDraft.brief} on={(brief:string)=>setBriefDraft({...briefDraft,brief})}/>
    <div className="twocol">
     <Field label="关联分支（每行一条）" multi rows={3} placeholder="feat/..." value={briefDraft.branchesText} on={(branchesText:string)=>setBriefDraft({...briefDraft,branchesText})}/>
     <Field label="本需求允许改动路径（每行一条）" multi rows={3} placeholder="ui-redesign/src/..." value={briefDraft.allowPathsText} on={(allowPathsText:string)=>setBriefDraft({...briefDraft,allowPathsText})}/>
    </div>
    <div className="line"><button type="button" onClick={()=>setBriefDraft(null)}>取消</button><span className="grow"/><Action className="primary" submit={saveBrief}>保存需求说明</Action></div>
   </div>:demand.briefMarkdown.trim()?<div className="proseBody"><Rich text={demand.briefMarkdown}/></div>:<p className="proseEmpty">尚未填写本需求的目标与方案说明（严格隔离于项目其他需求）。</p>}
  </section>

  <section className="dwSection demandTasksSection stack">
   <div className="line wrap sectionHead">
    <List/><b>子任务与执行步骤</b>
    <small className="tabCount">{tasks.length}</small>
    <span className="grow"/>
    {!isArchived&&<button type="button" className="border compactBtn" onClick={()=>onAddSubtask(demand)}><Plus/>添加子任务</button>}
   </div>
   {openTasks.length>0&&<div className="wsOpenTasks">
    {openTasks.map((t:any)=><Card key={t.taskId} t={t} archived={isArchived} open={(tab=0)=>onOpenTask({...t,tab},demand)}/>)}
   </div>}
   <DoneCompactGroup tasks={doneTasks} openTask={(t:any)=>onOpenTask({...t,tab:0},demand)}/>
   {tasks.length===0&&<p className="proseEmpty">当前无子任务（轻量需求可直接推进，无需强行拆解）。</p>}
  </section>

  {shares.some((s:any)=>!s.revokedAt)&&<section className="dwSection stack">
   <div className="line wrap sectionHead"><Share2/><b>本需求关联共享对话</b></div>
   <Packets items={shares}/>
  </section>}
 </div>
}

function NewDemandModal({space,pool,activeDemands,hasManager,initialDest,close}:{
 space:any
 pool:ResolvedAgentPool
 activeDemands:readonly NormalizedDemand[]
 hasManager:boolean
 initialDest?:'active'|'inbox'
 close:()=>void
}){
 const app=useApp()
 const [dest,setDest]=useState<'active'|'inbox'|'subtask'>(initialDest||(hasManager?'active':'inbox'))
 const [targetDemandId,setTargetDemandId]=useState<string>(activeDemands[0]?.demandId||'')
 const [title,setTitle]=useState('')
 const [brief,setBrief]=useState('')
 const [leadRoleId,setLeadRoleId]=useState('')
 const [isolatedExperiment,setIsolatedExperiment]=useState(false)

 const leadOptions=[
  {id:'',label:hasManager?'交给 Manager 安排':'暂不指定（待认领）'},
  ...poolRoleOptions(app,pool.config,space,null,pool.ephemeralRoleIds)
 ]
 const targetDemand=activeDemands.find(d=>d.demandId===targetDemandId)
 const canSubmit=Boolean(title.trim())&&(dest!=='subtask'||Boolean(targetDemandId))

 const previewHint=dest==='active'
  ?(hasManager?'将作为新需求立项并唤醒 Manager':'尚未指定 Manager，将先立项为进行中')
  :dest==='inbox'
   ?'仅存入待整理备忘，不唤醒智能体'
   :targetDemand?`将作为子任务加入「${targetDemand.title}」`:'请选择目标在途需求'

 async function submit(){
  const cleanTitle=title.trim().slice(0,160)
  const cleanBrief=brief.trim()
  if(dest==='subtask'){
   await api(tasksPath,{
    project:space.projectKey,
    operationId:id(),
    demandId:targetDemandId,
    title:cleanTitle,
    category:'feature',
    status:'backlog',
    goalSummary:cleanBrief
   })
   notice('已作为子任务加入需求')
  }else if(dest==='inbox'){
   await api('task-space/demands',{
    project:space.projectKey,
    operationId:id(),
    title:cleanTitle,
    ...(cleanBrief?{briefMarkdown:cleanBrief}:{}),
    status:'inbox',
    ...(leadRoleId?{leadRoleId}:{}),
    dispatchToManager:false
   })
   notice('已记录到待整理备忘')
  }else{
   await api('task-space/demands',{
    project:space.projectKey,
    operationId:id(),
    title:cleanTitle,
    ...(cleanBrief?{briefMarkdown:cleanBrief}:{}),
    status:'active',
    ...(leadRoleId?{leadRoleId}:{}),
    ...(isolatedExperiment?{isolatedExperiment:true}:{}),
    dispatchToManager:hasManager
   })
   notice(hasManager?'已立项并交给 Manager 推进':'已创建进行中需求')
  }
  close()
 }

 return <Modal title="新建录入" sub="提交前确认落点与接收方" wide close={close}>
  <div className="destGrid" role="group" aria-label="选择录入落点">
   <button type="button" className="destOption stack" aria-pressed={dest==='active'} onClick={()=>setDest('active')}>
    <b className="line"><Send/>新需求 · 交给 Manager 推进</b>
    <small>{hasManager?'立项为进行中并通知 Manager':'立项为进行中（待指定 Manager）'}</small>
   </button>
   <button type="button" className="destOption stack" aria-pressed={dest==='inbox'} onClick={()=>setDest('inbox')}>
    <b className="line"><Inbox/>新需求 · 仅记录到待整理备忘</b>
    <small>先收下想法，不唤醒任何智能体</small>
   </button>
   <button type="button" className="destOption stack" aria-pressed={dest==='subtask'} disabled={!activeDemands.length} onClick={()=>setDest('subtask')}>
    <b className="line"><Plus/>加为现有在途需求的子任务</b>
    <small>{activeDemands.length?'挂接到已有进行中需求下':'当前无进行中需求可选'}</small>
   </button>
  </div>

  {dest==='subtask'&&<label>目标在途需求
   <Pick label="目标在途需求" options={activeDemands.map(d=>({id:d.demandId,label:d.title,hint:demandStatuses[d.effectiveStatus]}))} value={targetDemandId} on={setTargetDemandId}/>
  </label>}

  <Field label={dest==='subtask'?'子任务标题':'需求标题'} placeholder={dest==='inbox'?'一句话记下问题、想法或待办…':'可以独立决定与验收的一件事…'} value={title} on={setTitle} maxLength={160}/>
  <Field label="目标与背景说明（可选）" multi rows={4} placeholder="目标、非目标、验收要点或补充背景（仅归属本条需求）…" value={brief} on={setBrief}/>

  {dest!=='subtask'&&<label>负责人（可选）
   <Pick label="负责人" options={leadOptions} value={leadRoleId} on={setLeadRoleId}/>
  </label>}
  {dest==='active'&&<label className="line"><input type="checkbox" checked={isolatedExperiment} onChange={e=>setIsolatedExperiment(e.target.checked)}/>标记为仅实验不合入</label>}

  <ModalFoot close={close} left={<small>{previewHint}</small>}>
   <Action className="primary" disabled={!canSubmit} submit={submit}>
    {dest==='subtask'?'添加子任务':dest==='inbox'?'存入待整理':'立项并推进'}
   </Action>
  </ModalFoot>
 </Modal>
}

function ConvertInboxModal({demand,activeDemands,space,overview,close}:{
 demand:NormalizedDemand
 activeDemands:readonly NormalizedDemand[]
 space:any
 overview:any
 close:()=>void
}){
 const [targetId,setTargetId]=useState<string>(activeDemands[0]?.demandId||'')
 const target=activeDemands.find(d=>d.demandId===targetId)

 async function submitConvert(){
  if(!targetId||!target)return false
  await api(tasksPath,{
   project:space.projectKey,
   operationId:id(),
   demandId:targetId,
   title:demand.title.slice(0,160),
   category:'feature',
   status:'backlog',
   goalSummary:demand.briefMarkdown||demand.title
  })
  try{
   if(demand.synthetic&&demand.syntheticNoteId){
    const notes=(overview.notes||[]).map((n:any)=>n.id===demand.syntheticNoteId?{...n,resolved:true}:n).map(cleanNotePayload)
    await api('task-space/board',{project:space.projectKey,expectedRevision:space.revision,projectOverview:{notes}},'PATCH')
   }else{
    await api(`task-space/demands/${encodeURIComponent(demand.demandId)}/gate`,{
     action:'archive',
     summary:`已转为子任务并入：${target.title}`,
     expectedRevision:demand.revision
    })
   }
   notice(`已转为「${target.title}」的子任务`)
  }catch{
   notice('子任务已创建，但原备忘归档失败，请刷新后手动归档')
  }
  close()
 }

 return <Modal title="转为在途需求子任务" sub={demand.title} close={close}>
  <label>选择目标在途需求
   <Pick label="选择目标在途需求" options={activeDemands.map(d=>({id:d.demandId,label:d.title,hint:demandStatuses[d.effectiveStatus]}))} value={targetId} on={setTargetId}/>
  </label>
  <small>确认后将在目标需求下新建一条子任务，并将当前备忘归档。</small>
  <ModalFoot close={close}>
   <Action className="primary" disabled={!targetId} submit={submitConvert}>确认转入</Action>
  </ModalFoot>
 </Modal>
}

function MilestoneLedger({data}:{data:any}){
 const s=data.space
 const overview=data.projectOverview||s.projectOverview||EMPTY_OVERVIEW
 const milestones:readonly any[]=overview.milestones||[]
 const [draft,setDraft]=useState<any>(null)

 const lockedCount=milestones.filter(m=>m.status==='locked_pass').length
 const verifiedCount=milestones.filter(m=>m.status==='locked_pass'||m.status==='verified').length
 const openNew=()=>setDraft({id:undefined,title:'',status:'planned',branch:'',commitSha:'',summary:'',revision:s.revision})
 const openEdit=(m:any)=>setDraft({id:m.id,title:m.title,status:m.status,branch:m.branch||'',commitSha:m.commitSha||'',summary:m.summary||'',revision:s.revision})

 async function saveMilestones(nextList:any[],revision:number,msg:string){
  await api('task-space/board',{
   project:s.projectKey,
   expectedRevision:revision,
   projectOverview:{milestones:nextList.map(cleanMilestonePayload)}
  },'PATCH')
  notice(msg)
 }

 async function submitDraft(){
  if(!draft)return
  const entry={id:draft.id,title:draft.title,status:draft.status,branch:draft.branch,commitSha:draft.commitSha,summary:draft.summary}
  const next=draft.id?milestones.map(m=>m.id===draft.id?entry:m):[entry,...milestones]
  await saveMilestones(next,draft.revision,draft.id?'里程碑已更新':'里程碑已添加')
  setDraft(null)
 }

 async function removeMilestone(m:any){
  if(!await askConfirm({title:'删除里程碑「'+m.title+'」？',description:'删除后将从项目大版本里程碑账本中移除该记录，不影响关联需求或 Git 提交。',action:'删除里程碑',tone:'danger'}))return false
  await saveMilestones(milestones.filter(x=>x.id!==m.id),s.revision,'里程碑已删除')
 }

 return <section className="ledgerSection stack">
  <div className="line wrap sectionHead">
   <Flag/><b>大版本里程碑账本</b>
   <small className="grow">已锁定 {lockedCount} · 已核验 {verifiedCount} · 共 {milestones.length}</small>
   {!draft&&<button type="button" className="border compactBtn" onClick={openNew}><Plus/>新增里程碑</button>}
  </div>
  {draft&&<div className="inlineEditorCard stack">
   <Field label="里程碑名称" placeholder="例如：M3 移动端适配封板" value={draft.title} on={(title:string)=>setDraft({...draft,title})} maxLength={160}/>
   <div className="twocol">
    <label>状态<Pick label="里程碑状态" options={options(milestoneStatuses)} value={draft.status} on={(status:string)=>setDraft({...draft,status})}/></label>
    <Field label="关联分支（可选）" placeholder="如 main" value={draft.branch} on={(branch:string)=>setDraft({...draft,branch})} maxLength={120}/>
   </div>
   <Field label="交付 Commit（可选）" placeholder="如 7032e7f" value={draft.commitSha} on={(commitSha:string)=>setDraft({...draft,commitSha})} maxLength={64}/>
   <Field label="验收摘要（可选）" multi rows={2} placeholder="核心交付、门禁结果或封板说明…" value={draft.summary} on={(summary:string)=>setDraft({...draft,summary})}/>
   <div className="line"><button type="button" onClick={()=>setDraft(null)}>取消</button><span className="grow"/><Action className="primary" disabled={!draft.title.trim()} submit={submitDraft}>{draft.id?'保存里程碑':'添加里程碑'}</Action></div>
  </div>}
  {milestones.length>0?<div className="milestoneList stack">
   {milestones.map(m=><article key={m.id} className={'milestoneRow ms-'+m.status}>
    <div className="line wrap milestoneTop">
     <span className={'chip msPill ms-'+m.status}>{m.status==='locked_pass'&&<Lock/>}{milestoneStatuses[m.status as keyof typeof milestoneStatuses]||m.status}</span>
     <b className="grow milestoneTitle">{m.title}</b>
     {m.branch&&<small className="chip"><GitBranch/>{m.branch}</small>}
     {m.commitSha&&<button type="button" className="commitChip commitBtn" title={'复制 SHA：'+m.commitSha} onClick={()=>run(()=>copyText(m.commitSha))}><GitCommitHorizontal/>{m.commitSha.slice(0,8)}</button>}
     <small>{date(m.updatedAt)}</small>
     <Icon i={Pencil} label={'编辑里程碑：'+m.title} doIt={()=>openEdit(m)}/>
     <Action className="icon subtleDanger" aria-label={'删除里程碑：'+m.title} title="删除里程碑" submit={()=>removeMilestone(m)}><Trash2/></Action>
    </div>
    {m.summary&&<div className="milestoneSummary"><Rich text={m.summary}/></div>}
   </article>)}
  </div>:!draft&&<p className="proseEmpty">尚无大版本里程碑记录，可按需沉淀重要封板与验收 Commit。</p>}
 </section>
}

function ProjectCharterModal({data,onLiftGlobalIsolation,close}:{data:any,onLiftGlobalIsolation:()=>Promise<any>,close:()=>void}){
 const s=data.space
 const overview=data.projectOverview||s.projectOverview||EMPTY_OVERVIEW
 const conv=s.conventions||{branchPolicy:'verify_then_merge',baseBranch:'',branchPrefix:'feat/',docPaths:[],protectedPaths:[],verificationCommands:[],reviewPolicy:'none'}
 const detectedDocs:readonly string[]=data.detectedDocPaths||[]
 const [summaryDraft,setSummaryDraft]=useState<{text:string,revision:number}|null>(null)
 const [convDraft,setConvDraft]=useState<any>(null)

 // Strictly durable positioning — zero fallback to retired space.blackboardMarkdown.
 const ownSummary=(overview.summary||'').trim()
 const activeDocsList=convDraft?fromLines(convDraft.docsText):conv.docPaths||[]
 const displayDocs=conv.docPaths?.length>0?conv.docPaths:detectedDocs

 const openConvEdit=()=>setConvDraft({
  branchPolicy:conv.branchPolicy||'verify_then_merge',
  baseBranch:conv.baseBranch||'',
  branchPrefix:conv.branchPrefix??'feat/',
  docsText:toLines(conv.docPaths),
  protectedText:toLines(conv.protectedPaths),
  verifyText:toLines(conv.verificationCommands),
  reviewPolicy:conv.reviewPolicy||'none',
  revision:s.revision
 })

 const toggleDetectedDoc=(doc:string)=>{
  if(!convDraft)return
  const current=fromLines(convDraft.docsText)
  const next=current.includes(doc)?current.filter(x=>x!==doc):[...current,doc]
  setConvDraft({...convDraft,docsText:toLines(next)})
 }

 async function saveSummary(){
  if(!summaryDraft)return
  await api('task-space/board',{
   project:s.projectKey,
   expectedRevision:summaryDraft.revision,
   projectOverview:{summary:summaryDraft.text}
  },'PATCH')
  setSummaryDraft(null);notice('项目定位已保存')
 }

 async function saveConventions(){
  if(!convDraft)return
  await api('task-space/board',{
   project:s.projectKey,
   expectedRevision:convDraft.revision,
   conventions:{
    branchPolicy:convDraft.branchPolicy,
    baseBranch:convDraft.baseBranch.trim(),
    branchPrefix:convDraft.branchPrefix.trim(),
    docPaths:fromLines(convDraft.docsText),
    protectedPaths:fromLines(convDraft.protectedText),
    verificationCommands:fromLines(convDraft.verifyText),
    reviewPolicy:convDraft.reviewPolicy
   }
  },'PATCH')
  setConvDraft(null);notice('项目约定已保存')
 }

 return <Modal title="项目资料与红线" sub={s.projectKey} wide close={close}>
  <section className="charterSection stack">
   <div className="line wrap sectionHead">
    <Compass/><b className="grow">项目长期定位</b>
    {!summaryDraft&&<button type="button" className="border compactBtn" onClick={()=>setSummaryDraft({text:ownSummary,revision:s.revision})}><Pencil/>编辑项目定位</button>}
   </div>
   {summaryDraft?<div className="stack">
    <Field label="长期定位与架构边界（Markdown）" multi rows={5} placeholder="仅沉淀项目长期定位与边界，勿写入单次需求的临时禁令…" value={summaryDraft.text} on={(text:string)=>setSummaryDraft({...summaryDraft,text})}/>
    <div className="line"><button type="button" onClick={()=>setSummaryDraft(null)}>取消</button><span className="grow"/><Action className="primary" submit={saveSummary}>保存定位</Action></div>
   </div>:ownSummary?<div className="proseBody"><Rich text={ownSummary}/></div>:<p className="proseEmpty">尚未填写项目长期定位（单次需求说明请维护在各自需求工作页内）。</p>}
  </section>

  <hr className="modalDivider"/>

  <section className="charterSection stack">
   <div className="line wrap sectionHead">
    <ShieldAlert/><b className="grow">仓库规范与全局红线</b>
    {!convDraft&&<button type="button" className="border compactBtn" aria-label="编辑项目约定" onClick={openConvEdit}><Pencil/>编辑约定</button>}
   </div>
   {convDraft?<div className="stack">
    <label>分支隔离策略<Pick label="分支隔离策略" options={options(branchPolicies)} value={convDraft.branchPolicy} on={(branchPolicy:string)=>setConvDraft({...convDraft,branchPolicy})}/></label>
    <div className="twocol">
     <Field label="基准分支" placeholder="如 main" value={convDraft.baseBranch} on={(baseBranch:string)=>setConvDraft({...convDraft,baseBranch})}/>
     <Field label="分支前缀" placeholder="如 feat/" value={convDraft.branchPrefix} on={(branchPrefix:string)=>setConvDraft({...convDraft,branchPrefix})}/>
    </div>
    {detectedDocs.length>0&&<div className="docCapsules">
     <small>仓库规范文档锚点（点击勾选）</small>
     <div className="line wrap">{detectedDocs.map(doc=><button type="button" key={doc} className="docPill" aria-pressed={activeDocsList.includes(doc)} onClick={()=>toggleDetectedDoc(doc)}><FileText/>{doc}</button>)}</div>
    </div>}
    <Field label="规范文档路径（每行一条）" multi rows={3} placeholder="ARCHITECTURE.md&#10;AGENTS.md" value={convDraft.docsText} on={(docsText:string)=>setConvDraft({...convDraft,docsText})}/>
    <Field label="受保护零改动路径（每行一条）" multi rows={3} placeholder="packages/**&#10;package*.json" value={convDraft.protectedText} on={(protectedText:string)=>setConvDraft({...convDraft,protectedText})}/>
    <Field label="必跑验收门禁命令（每行一条）" multi rows={3} placeholder="npm run build&#10;npm run typecheck" value={convDraft.verifyText} on={(verifyText:string)=>setConvDraft({...convDraft,verifyText})}/>
    <label>独立审查策略<Pick label="独立审查策略" options={options(reviewPolicies)} value={convDraft.reviewPolicy} on={(reviewPolicy:string)=>setConvDraft({...convDraft,reviewPolicy})}/></label>
    <div className="line"><button type="button" onClick={()=>setConvDraft(null)}>取消</button><span className="grow"/><Action className="primary" submit={saveConventions}>保存约定</Action></div>
   </div>:<div className="conventionsCard stack">
    <div className="line wrap">
     <small className={conv.branchPolicy==='isolated_no_merge'?'chip isolationChip':'chip'}>{branchPolicies[conv.branchPolicy as keyof typeof branchPolicies]||conv.branchPolicy}</small>
     {conv.baseBranch&&<small className="chip">基准 {conv.baseBranch}</small>}
     {conv.branchPrefix&&<small className="chip">前缀 {conv.branchPrefix}</small>}
     <small className="chip">审查：{reviewPolicies[conv.reviewPolicy as keyof typeof reviewPolicies]||conv.reviewPolicy}</small>
    </div>
    {displayDocs.length>0&&<div className="line wrap">
     {displayDocs.map((doc:string)=><button type="button" key={doc} className={'docPill'+(conv.docPaths?.includes(doc)?'':' mutedChip')} aria-pressed={Boolean(conv.docPaths?.includes(doc))} title={'复制路径：'+doc} onClick={()=>run(async()=>{await copyText(doc);notice('已复制 '+doc)})}><FileText/>{doc}</button>)}
    </div>}
    {conv.protectedPaths?.length>0&&<div className="stack compactList">
     <small>受保护零改动路径（{conv.protectedPaths.length}）</small>
     <div className="line wrap">{conv.protectedPaths.map((p:string)=><code key={p} className="commitChip">{p}</code>)}</div>
    </div>}
    {conv.verificationCommands?.length>0&&<div className="stack compactList">
     <small>必跑验收门禁命令（{conv.verificationCommands.length}）</small>
     <div className="line wrap">{conv.verificationCommands.map((cmd:string)=><code key={cmd} className="commitChip">{cmd}</code>)}</div>
    </div>}
    {conv.branchPolicy==='isolated_no_merge'&&<Action className="border compactBtn selfStart" submit={onLiftGlobalIsolation}>解除全局隔离（下沉至单需求）</Action>}
   </div>}
  </section>

  <hr className="modalDivider"/>

  <MilestoneLedger data={data}/>
 </Modal>
}

function AgentPoolModal({data,pool,managerTarget,close}:{
 data:any
 pool:ResolvedAgentPool
 managerTarget:{chatId:string,pulse:any}|null
 close:()=>void
}){
 const app=useApp()
 const s=data.space
 const [draft,setDraft]=useState(()=>({
  managerRoleId:s.managerRoleId||null as string|null,
  managerChatId:s.managerChatId||null as string|null,
  mode:pool.config.mode as 'all_active'|'selected',
  allowedRoleIds:[...pool.config.allowedRoleIds],
  recruitingPolicy:pool.config.recruitingPolicy as AgentRecruitingPolicy,
  defaultReviewerRoleId:pool.config.defaultReviewerRoleId||null as string|null,
  defaultVerifierRoleId:pool.config.defaultVerifierRoleId||null as string|null,
  revision:s.revision
 }))

 const permanentMembers=pool.members.filter(m=>!m.isEphemeral&&!m.archived)
 const permanentOptions=permanentMembers.map(m=>({
  id:m.roleId,
  label:m.name,
  hint:m.permissionMode==='plan'?'只读规划':m.activeDemandCount>0?`忙于 ${m.activeDemandCount} 项需求`:undefined
 }))
 const projectChats=chatOptions((app.chats||[]).filter((c:any)=>c.status!=='archived'&&rootOf(app,c)===s.projectKey))

 const toggleMember=(roleId:string)=>setDraft(prev=>({
  ...prev,
  allowedRoleIds:prev.allowedRoleIds.includes(roleId)?prev.allowedRoleIds.filter(x=>x!==roleId):[...prev.allowedRoleIds,roleId]
 }))

 async function savePool(){
  await api('task-space/board',{
   project:s.projectKey,
   expectedRevision:draft.revision,
   managerRoleId:draft.managerRoleId||null,
   managerChatId:draft.managerChatId||null,
   agentPool:{
    mode:draft.mode,
    allowedRoleIds:draft.allowedRoleIds,
    recruitingPolicy:draft.recruitingPolicy,
    defaultReviewerRoleId:draft.defaultReviewerRoleId||null,
    defaultVerifierRoleId:draft.defaultVerifierRoleId||null
   }
  },'PATCH')
  notice('智能体池与总管配置已保存')
  close()
 }

 async function promoteEphemeral(roleId:string,name:string){
  await api('task-space/agent-pool/promote-role',{roleId,project:s.projectKey})
  await app.refresh?.()
  notice(`已将「${name}」保留为常驻智能体`)
 }

 return <Modal title="智能体池与总管" sub="按需求动态指派，优先复用常驻配置" wide close={close}>
  <section className="charterSection stack">
   <div className="line wrap sectionHead">
    <UserRound/><b className="grow">项目总管 (Manager)</b>
    {managerTarget&&<button type="button" className="border compactBtn" onClick={()=>{close();app.go('chats/'+managerTarget.chatId)}}><MessagesSquare/>打开 Manager 主控对话</button>}
   </div>
   <div className="twocol">
    <label>项目总管 (Manager)<Pick label="项目总管 (Manager)" options={[{id:null,label:'暂不指定'},...permanentOptions]} value={draft.managerRoleId} on={(managerRoleId:string|null)=>setDraft({...draft,managerRoleId})}/></label>
    <label>关联 Manager 主对话<Pick label="关联 Manager 主对话" options={[{id:null,label:'自动匹配 / 暂不绑定'},...projectChats]} value={draft.managerChatId} on={(managerChatId:string|null)=>setDraft({...draft,managerChatId})}/></label>
   </div>
  </section>

  <hr className="modalDivider"/>

  <section className="charterSection stack">
   <div className="line wrap sectionHead"><ShieldAlert/><b>招募与补位策略（方案 A）</b></div>
   <div className="choiceList" role="radiogroup" aria-label="招募与补位策略">
    {(['confirm_permanent_allow_ephemeral','pool_only','allow_permanent'] as const).map(key=>{
     const meta=agentRecruitingPolicies[key]
     const active=draft.recruitingPolicy===key
     return <button type="button" key={key} role="radio" aria-checked={active} className={'choiceRow policyChoice'+(active?' isSelected':'')} onClick={()=>setDraft({...draft,recruitingPolicy:key})}>
      <span className="policyRadioDot" aria-hidden="true"/>
      <span className="grow stack policyText">
       <span className="line wrap"><b>{meta.label}</b>{meta.recommended&&<small className="chip subtopicChip">推荐</small>}</span>
       <small>{meta.hint}</small>
      </span>
     </button>
    })}
   </div>
  </section>

  <hr className="modalDivider"/>

  <section className="charterSection stack">
   <div className="line wrap sectionHead">
    <UsersRound/><b className="grow">项目智能体池范围</b>
   </div>
   <Tabs value={draft.mode==='selected'?1:0} on={(i:number)=>setDraft({...draft,mode:i===1?'selected':'all_active'})} items={['允许全部活跃常驻智能体','仅限勾选的本项目智能体池']}/>
   <div className="choiceList poolMemberList">
    {permanentMembers.map(m=>{
     const checked=draft.mode==='all_active'||draft.allowedRoleIds.includes(m.roleId)
     const content=<>
      <Avatar role={{name:m.name,avatar:m.avatar}}/>
      <span className="grow cut"><b>{m.name}</b></span>
      {m.permissionMode==='plan'&&<small className="chip">只读</small>}
      {m.studioAuthority&&<small className="chip subtopicChip">总管权限</small>}
      <small className={'chip'+(m.activeDemandCount>0?'':' mutedChip')}>{m.activeDemandCount>0?`忙于 ${m.activeDemandCount} 项需求`:'空闲'}</small>
     </>
     return draft.mode==='selected'
      ?<label key={m.roleId} className="choiceRow poolMemberRow">
       <input type="checkbox" checked={checked} onChange={()=>toggleMember(m.roleId)}/>
       {content}
      </label>
      :<div key={m.roleId} className="choiceRow poolMemberRow isReadOnly">{content}</div>
    })}
    {!permanentMembers.length&&<small className="proseEmpty">暂无活跃常驻智能体，请先在「智能体」页创建。</small>}
   </div>
   <div className="twocol">
    <label>默认代码审查角色（可选）<Pick label="默认代码审查角色" options={[{id:null,label:'自动匹配（优先只读）'},...permanentOptions]} value={draft.defaultReviewerRoleId} on={(defaultReviewerRoleId:string|null)=>setDraft({...draft,defaultReviewerRoleId})}/></label>
    <label>默认测试验证角色（可选）<Pick label="默认测试验证角色" options={[{id:null,label:'暂不指定'},...permanentOptions]} value={draft.defaultVerifierRoleId} on={(defaultVerifierRoleId:string|null)=>setDraft({...draft,defaultVerifierRoleId})}/></label>
   </div>
  </section>

  {pool.ephemeralRoles.length>0&&<>
   <hr className="modalDivider"/>
   <section className="charterSection stack">
    <div className="line wrap sectionHead"><UserPlus/><b>当前需求临时补位角色</b><small className="tabCount">{pool.ephemeralRoles.length}</small></div>
    <div className="choiceList">
     {pool.ephemeralRoles.map(er=><div key={er.roleId} className="choiceRow poolMemberRow">
      <Avatar role={{name:er.name,avatar:er.avatar}}/>
      <span className="grow cut">
       <b>{er.name}</b>
       {er.demandTitle&&<small className="cut">所属需求：{er.demandTitle}</small>}
      </span>
      <small className="chip ephemeralChip">临时补位</small>
      {er.archived&&<small className="chip mutedChip">已归档</small>}
      <Action className="border compactBtn promoteRoleBtn" submit={()=>promoteEphemeral(er.roleId,er.name)}>保留为常驻智能体</Action>
     </div>)}
    </div>
   </section>
  </>}

  <ModalFoot close={close}>
   <Action className="primary" submit={savePool}>保存智能体池配置</Action>
  </ModalFoot>
 </Modal>
}

interface RecallPeerItem{
 readonly chatId:string
 readonly roleId:string|null
 readonly role:any
 readonly roleName:string
 readonly title:string
 readonly branch:string|null
 readonly archived:boolean
 readonly updatedAt:string
}

function PeerRecallModal({target,space,close}:{
 target:{demand:NormalizedDemand,mode:'recall'|'rework'|'reopen',initialNote?:string}
 space:any
 close:()=>void
}){
 const app=useApp()
 const {demand,mode,initialNote=''}=target
 const primaryBranch=demand.branches[0]||null

 const initialPeers=useMemo(()=>{
  const map=new Map<string,RecallPeerItem>()
  for(const p of demand.participants){
   for(const s of p.sessions){
    if(map.has(s.chatId))continue
    map.set(s.chatId,{
     chatId:s.chatId,
     roleId:p.roleId,
     role:{name:p.roleName,avatar:p.roleAvatar},
     roleName:p.roleName,
     title:s.title||p.roleName,
     branch:s.branch||primaryBranch,
     archived:s.archived,
     updatedAt:s.updatedAt||''
    })
   }
  }
  return [...map.values()].sort((a,b)=>(b.updatedAt||'').localeCompare(a.updatedAt||''))
 },[demand.participants,primaryBranch])

 const [peers,setPeers]=useState<RecallPeerItem[]>(initialPeers)
 const [chosen,setChosen]=useState<string[]>(initialPeers.length?[initialPeers[0].chatId]:[])
 const touchedRef=useRef(false)
 const [note,setNote]=useState(initialNote)
 const [loading,setLoading]=useState(Boolean(primaryBranch))

 const branchKey=demand.branches.join('\0')
 useEffect(()=>{
  let live=true
  if(!demand.branches.length){setLoading(false);return}
  Promise.all(demand.branches.map(br=>fetchBranchPeers(space.projectKey,br).then(list=>list?list.map((r:any)=>({...r,_branch:br})):null).catch((e:any)=>{if(live&&e?.message)notice(e.message);return null})))
   .then(groups=>{
    if(!live)return
    const remote=groups.flatMap(g=>g||[])
    if(!remote.length)return
    const merged=new Map<string,RecallPeerItem>()
    for(const p of initialPeers)merged.set(p.chatId,p)
    for(const r of remote){
     const prev=merged.get(r.chatId)
     const role=r.roleId?by(app.roles||[],'roleId',r.roleId):prev?.role||null
     merged.set(r.chatId,{
      chatId:r.chatId,
      roleId:r.roleId||prev?.roleId||null,
      role:role||(r.roleAvatar?{name:r.roleName,avatar:r.roleAvatar}:{name:r.roleName||'智能体'}),
      roleName:r.roleName||role?.name||prev?.roleName||'智能体',
      title:r.title||prev?.title||r.roleName||'对话',
      branch:r.branch||r._branch||prev?.branch||primaryBranch,
      archived:r.status==='archived',
      updatedAt:r.updatedAt||prev?.updatedAt||''
     })
    }
    const list=[...merged.values()].sort((a,b)=>(b.updatedAt||'').localeCompare(a.updatedAt||''))
    setPeers(list)
    if(!touchedRef.current&&list.length>0)setChosen(prev=>prev.length?prev:[list[0].chatId])
   })
   .finally(()=>{if(live)setLoading(false)})
  return()=>{live=false}
 },[space.projectKey,branchKey])

 const allSelected=peers.length>0&&chosen.length===peers.length
 const toggleOne=(cid:string)=>{
  touchedRef.current=true
  setChosen(prev=>prev.includes(cid)?prev.filter(x=>x!==cid):[...prev,cid])
 }
 const toggleAll=()=>{
  touchedRef.current=true
  setChosen(allSelected?[]:peers.map(p=>p.chatId))
 }

 async function submitRecall(){
  const cleanNote=note.trim()
  if(mode==='rework'||mode==='reopen'){
   await api(`task-space/demands/${encodeURIComponent(demand.demandId)}/gate`,{
    action:mode,
    ...(cleanNote?{summary:cleanNote}:{}),
    expectedRevision:demand.revision
   })
  }

  let primaryChatId:string|null=null
  let rehydrated=false
  if(chosen.length>0){
   const peerById=new Map(peers.map(p=>[p.chatId,p]))
   const byBranch=new Map<string,string[]>()
   for(const cid of chosen){
    const br=peerById.get(cid)?.branch||primaryBranch||''
    const bucket=byBranch.get(br)||[]
    bucket.push(cid)
    byBranch.set(br,bucket)
   }
   try{
    for(const [br,chatIds] of byBranch.entries()){
     const res=await recallPeerSessions(app,{
      project:space.projectKey,
      branch:br||null,
      chatIds,
      ...(chosen.length===1&&cleanNote?{prompt:cleanNote}:{})
     })
     if(!primaryChatId&&res.primaryChatId)primaryChatId=res.primaryChatId
     if(res.rehydrated)rehydrated=true
    }
   }catch(e){
    app.invalidate?.()
    throw e
   }
  }else{
   app.invalidate?.()
  }

  notice(rehydrated?'已重挂分支工作树并捞回原会话':mode==='reopen'?'已重开需求并恢复所选角色':mode==='rework'?'已退回返工并恢复需求':'已捞回所选角色会话')
  close()
  if(primaryChatId)app.go('chats/'+primaryChatId)
 }

 const modalTitle=mode==='reopen'?'重开需求并捞回角色返工':mode==='rework'?'退回返工并唤醒角色':'捞回对等角色会话'
 const previewCopy=mode==='reopen'
  ?'确认后将把本需求从已完结历史重开为进行中；勾选的历史会话将被捞回（如有对应分支将尝试重挂工作树）。'
  :mode==='rework'
   ?'确认后将把本需求退回为进行中返工；勾选的会话将被唤醒。'
   :'勾选需要捞回的对等角色会话。'

 return <Modal title={modalTitle} sub={demand.title+(primaryBranch?` · ${primaryBranch}`:'')} close={close}>
  <small>{previewCopy}</small>
  {loading&&peers.length===0?<small>正在读取该需求的对等角色会话…</small>:peers.length>0?<>
   {peers.length>1&&<label className="line"><input type="checkbox" checked={allSelected} onChange={toggleAll}/>全选全部对等角色会话（{peers.length}）</label>}
   <div className="choiceList">{peers.map(p=><label key={p.chatId} className="choiceRow recallPeerRow">
    <input type="checkbox" checked={chosen.includes(p.chatId)} onChange={()=>toggleOne(p.chatId)}/>
    <Avatar role={p.role||{name:p.roleName}}/>
    <span className="grow cut"><b>{p.roleName}</b> <small className="inlineSub cut">{p.title}</small></span>
    {p.branch&&<small className="chip">{p.branch}</small>}
    <small className="chip">{p.archived?'已归档':'活跃'}</small>
    {p.updatedAt&&<small>{date(p.updatedAt)}</small>}
   </label>)}</div>
  </>:<small>该需求暂无已登记的对等角色会话，确认后将仅变更需求状态。</small>}
  <Field label={mode==='recall'?'补充说明（可选）':'返工说明（可选）'} multi rows={2} placeholder="说明需要修改或继续推进的要点…" value={note} on={setNote}/>
  <ModalFoot close={close}>
   <Action className="primary" disabled={mode==='recall'&&chosen.length===0} submit={submitRecall}>
    {mode==='reopen'?(chosen.length?`确认重开并捞回 (${chosen.length})`:'确认重开需求')
     :mode==='rework'?(chosen.length?`退回并唤醒 (${chosen.length})`:'确认退回返工')
     :(chosen.length?`捞回所选 (${chosen.length})`:'请选择角色')}
   </Action>
  </ModalFoot>
 </Modal>
}

export function TaskSpace({project}:{project:string}){
 const app=useApp()
 const nav=app.nav as any
 const navFrame=app.navFrame
 const navMode=Boolean(nav&&navFrame&&navFrame.section==='chats'&&navFrame.projectPath===project&&['project','demand','task'].includes(navFrame.layer))
 const frame=navMode?navFrame:null
 const boardSnap=navMode&&frame?.layer==='project'?(nav.snapshot?.(frame.entryId)?.filters?.taskBoard??{}):{}
 const [viewMode,setViewMode]=saved('demandBoardView',0)
 const [homeTab,setHomeTab]=useState<number>(()=>Number(boardSnap.homeTab)||0)
 const [searchQuery,setSearchQuery]=useState<string>(()=>typeof boardSnap.searchQuery==='string'?boardSnap.searchQuery:'')
 const [branchFilter,setBranchFilter]=useState<string>(()=>typeof boardSnap.branchFilter==='string'?boardSnap.branchFilter:'')
 const [localSelectedDemandId,setSelectedDemandId]=useState<string|null>(null)
 const [modal,setModal]=useState<null|{kind:'new',dest?:'active'|'inbox'}|{kind:'charter'}|{kind:'pool'}>(null)
 const [convertTarget,setConvertTarget]=useState<NormalizedDemand|null>(null)
 const [localDetail,setDetail]=useState<any>(null)
 const [recallTarget,setRecallTarget]=useState<{demand:NormalizedDemand,mode:'recall'|'rework'|'reopen',initialNote?:string}|null>(null)
 const [savingAutonomy,setSavingAutonomy]=useState(false)
 const scrollRef=useRef<HTMLDivElement>(null)
 const initialBoardScroll=Number(navMode&&frame?.layer==='project'?nav?.snapshot?.(frame.entryId)?.scroll?.board:0)||0
 const savedScrollRef=useRef(initialBoardScroll)
 const degradedRef=useRef('')

 const {data,error}=useGet(boardPath(project),app.pulse)
 const activeView=viewMode===1?1:0
 const manager=data?.space?.managerRoleId?by(app.roles||[],'roleId',data.space.managerRoleId):null
 const hasManager=Boolean(manager&&!manager.archived)
 const managerTarget=resolveManagerChat(app,data)
 const isolated=data?.space?.conventions?.branchPolicy==='isolated_no_merge'
 const baseBranch=data?.space?.conventions?.baseBranch?.trim()||'main'
 const autonomyMode=(data?.space?.conventions?.autonomyMode||DEFAULT_AUTONOMY_MODE) as keyof typeof autonomyModes
 const overview=data?.projectOverview||data?.space?.projectOverview||EMPTY_OVERVIEW

 const {demands,counts}=useMemo(()=>data?normalizeBoardDemands(app,data):{demands:[],counts:{active:0,inbox:0,archived:0,needsHuman:0}},[app,data])
 const pool=useMemo(()=>data?resolveAgentPool(app,data,demands):null,[app,data,demands])

 const activeDemands=useMemo(()=>demands.filter(d=>d.status!=='inbox'&&d.status!=='archived'),[demands])
 const allBranches=useMemo(()=>{
  const set=new Set<string>()
  for(const d of demands){for(const b of d.branches)set.add(b)}
  return [...set].sort()
 },[demands])

 const demandById=useMemo(()=>new Map(demands.map(d=>[d.demandId,d])),[demands])
 const demandByTaskId=useMemo(()=>{
  const map=new Map<string,NormalizedDemand>()
  for(const d of demands){for(const tid of d.taskIds)map.set(tid,d)}
  return map
 },[demands])

 const decisionItems=useMemo(()=>{
  if(!data)return [] as DecisionItem[]
  const map=new Map<string,DecisionItem>()
  for(const d of demands){
   if(d.status==='awaiting_merge'){
    map.set('merge:'+d.demandId,{key:'merge:'+d.demandId,kind:'merge',updatedAt:d.updatedAt,demand:d})
   }else if(d.status==='awaiting_plan'){
    map.set('plan:'+d.demandId,{key:'plan:'+d.demandId,kind:'plan',updatedAt:d.updatedAt,demand:d})
   }
  }
  for(const t of data.tasks||[]){
   if(t.archivedAt||t.effectiveStatus!=='needs_me')continue
   const parent=(t.demandId?demandById.get(t.demandId):undefined)||demandByTaskId.get(t.taskId)||null
   if(parent?.status==='archived')continue
   const qid=t.pulse?.pendingQuestion?.questionId||t.effectiveNeedsMeReason||'manual'
   const key=`task:${t.taskId}:${qid}`
   if(!map.has(key))map.set(key,{key,kind:'task',updatedAt:t.updatedAt||'',task:t,demand:parent})
  }
  const rank=(k:DecisionItem['kind'])=>k==='merge'?0:k==='plan'?1:2
  return [...map.values()].sort((a,b)=>rank(a.kind)-rank(b.kind)||(b.updatedAt||'').localeCompare(a.updatedAt||''))
 },[data,demands,demandById,demandByTaskId])

 const filteredAll=useMemo(()=>demands.filter(d=>{
  if(branchFilter&&!d.branches.includes(branchFilter))return false
  if(searchQuery.trim()&&!matches(searchQuery,d.title,d.nextStepText,d.leadRoleName||'',d.branches.join(' ')))return false
  return true
 }),[demands,branchFilter,searchQuery])

 const visibleTabDemands=useMemo(()=>filteredAll.filter(d=>homeTab===1?d.status==='inbox':homeTab===2?d.status==='archived':d.status!=='inbox'&&d.status!=='archived'),[filteredAll,homeTab])

 const originDemandId=useMemo(()=>{
  if(!navMode||!frame||!nav)return null
  let cur:any=frame
  for(let guard=0;cur&&guard<20;guard++){
   if(cur.layer==='demand')return cur.demandId??null
   if(cur.layer==='task'){
    const parent=cur.parentEntryId?nav.getFrame?.(cur.parentEntryId):null
    if(parent){cur=parent;continue}
    return cur.pane==='demand'?(cur.demandId??null):null
   }
   return null
  }
  return null
 },[navMode,frame,demands])
 const selectedDemandId=navMode?originDemandId:localSelectedDemandId
 const selectedDemand=selectedDemandId?demandById.get(selectedDemandId)||null:null
 const selectedDemandTasks=useMemo(()=>{
  if(!selectedDemand||!data)return []
  const idSet=new Set(selectedDemand.taskIds)
  return (data.tasks||[]).filter((t:any)=>!t.archivedAt&&(idSet.has(t.taskId)||t.demandId===selectedDemand.demandId))
 },[selectedDemand,data])
 const navTaskDetail=useMemo(()=>{
  if(!navMode||!frame||frame.layer!=='task'||!frame.taskId||!data)return null
  const task=(data.tasks||[]).find((t:any)=>t.taskId===frame.taskId)
  if(!task)return null
  const demand=(frame.demandId?demandById.get(frame.demandId):undefined)||demandByTaskId.get(task.taskId)||null
  const snap=nav?.snapshot?.(frame.entryId)??{}
  const remembered=snap.taskTabs&&typeof snap.taskTabs[task.taskId]==='number'?snap.taskTabs[task.taskId]:undefined
  return {kind:'task',task:remembered!==undefined?{...task,tab:remembered}:task,demand}
 },[navMode,frame,data,demandById,demandByTaskId,nav])
 const detail=navMode?(localDetail?.kind==='new'?localDetail:navTaskDetail):localDetail

 const saveBoardScroll=()=>{if(scrollRef.current)savedScrollRef.current=scrollRef.current.scrollTop}
 const openDemand=(demandId:string)=>{
  saveBoardScroll()
  if(navMode&&nav&&frame){
   nav.patchSnapshot?.({scroll:{board:savedScrollRef.current}})
   nav.enter({path:frame.path,section:'chats',layer:'demand',projectPath:project,demandId,parent:true,mode:'push',machineId:frame.machineId})
   return
  }
  setSelectedDemandId(demandId)
 }
 const closeDemand=()=>{
  if(navMode&&nav&&frame){
   nav.up({path:frame.path,section:'chats',layer:'project',projectPath:project,machineId:frame.machineId})
   return
  }
  setSelectedDemandId(null)
 }
 const openTask=(task:any,demand:any,origin:'demand'|'project')=>{
  if(navMode&&nav&&frame){
   nav.enter({path:frame.path,section:'chats',layer:'task',projectPath:project,demandId:task?.demandId??demand?.demandId,taskId:task?.taskId,pane:origin,parent:true,mode:'push',machineId:frame.machineId})
   return
  }
  setDetail({kind:'task',task,demand})
 }
 const openDependency=(next:any)=>{
  if(navMode&&nav&&frame){
   const nextTaskId=next?.taskId
   if(nextTaskId){
    let cur:any=frame
    const seen=new Set<string>()
    for(let guard=0;cur&&guard<24&&!seen.has(cur.entryId);guard++){
     seen.add(cur.entryId)
     if(cur.layer==='task'&&cur.taskId===nextTaskId){
      if(cur.entryId===frame.entryId)return
      nav.jump({path:cur.path,section:'chats',layer:'task',projectPath:project,demandId:cur.demandId,taskId:cur.taskId,pane:cur.pane,machineId:cur.machineId})
      return
     }
     cur=cur.parentEntryId?nav.getFrame?.(cur.parentEntryId):null
    }
   }
   nav.enter({path:frame.path,section:'chats',layer:'task',projectPath:project,demandId:next?.demandId??frame.demandId,taskId:next?.taskId,pane:frame.pane??'demand',parent:true,mode:'push',machineId:frame.machineId})
   return
  }
  setDetail((prev:any)=>({kind:'task',task:{...next,tab:0},demand:prev?.demand}))
 }
 const dismissTask=()=>{
  if(!navMode||!nav||!frame){setDetail(null);return}
  let parent:any=frame.parentEntryId?nav.getFrame?.(frame.parentEntryId):null
  let firstNonTask:any=null
  for(let guard=0;parent&&guard<20;guard++){
   if(parent.layer!=='task'){firstNonTask=parent;break}
   parent=parent.parentEntryId?nav.getFrame?.(parent.parentEntryId):null
  }
  if(firstNonTask){
   if(firstNonTask.layer==='demand'){
    nav.dismiss({path:firstNonTask.path,section:'chats',layer:'demand',projectPath:project,demandId:firstNonTask.demandId,machineId:firstNonTask.machineId})
   }else{
    nav.dismiss({path:firstNonTask.path,section:'chats',layer:'project',projectPath:project,machineId:firstNonTask.machineId})
   }
   return
  }
  if(frame.pane==='demand'&&frame.demandId){
   nav.dismiss({path:frame.path,section:'chats',layer:'demand',projectPath:project,demandId:frame.demandId,machineId:frame.machineId})
  }else{
   nav.dismiss({path:frame.path,section:'chats',layer:'project',projectPath:project,machineId:frame.machineId})
  }
 }
 const upTask=()=>{
  if(!navMode||!nav||!frame){dismissTask();return}
  const parent=frame.parentEntryId?nav.getFrame?.(frame.parentEntryId):null
  if(parent&&parent.layer==='task'){
   nav.up({path:parent.path,section:'chats',layer:'task',projectPath:project,demandId:parent.demandId,taskId:parent.taskId,pane:parent.pane,machineId:parent.machineId})
   return
  }
  dismissTask()
 }

 useLayoutEffect(()=>{
  if(!selectedDemandId&&scrollRef.current){
   scrollRef.current.scrollTop=savedScrollRef.current
  }else if(selectedDemandId&&scrollRef.current){
   scrollRef.current.scrollTop=0
  }
 },[selectedDemandId])
 useEffect(()=>{
  if(!navMode||!nav||!frame)return
  if(frame.layer==='project'){
   nav.patchSnapshot?.({filters:{taskBoard:{homeTab,searchQuery,branchFilter}}})
  }
 },[homeTab,searchQuery,branchFilter,navMode,frame?.entryId,frame?.layer])
 useEffect(()=>{
  if(!navMode||!nav||!data||!frame)return
  if(degradedRef.current===frame.entryId)return
  if(frame.layer==='demand'&&frame.demandId&&!demandById.has(frame.demandId)){
   degradedRef.current=frame.entryId
   nav.up({path:frame.path,section:'chats',layer:'project',projectPath:project,machineId:frame.machineId})
   return
  }
  if(frame.layer==='task'&&frame.taskId){
   const exists=(data.tasks||[]).some((t:any)=>t.taskId===frame.taskId)
   if(!exists){
    degradedRef.current=frame.entryId
    if(frame.pane==='demand'&&frame.demandId)nav.dismiss({path:frame.path,section:'chats',layer:'demand',projectPath:project,demandId:frame.demandId,machineId:frame.machineId})
    else nav.dismiss({path:frame.path,section:'chats',layer:'project',projectPath:project,machineId:frame.machineId})
   }
  }
 },[navMode,frame,data,demandById,nav,project])

 async function changeAutonomyMode(next:string){
  if(!data||next===autonomyMode||savingAutonomy)return
  setSavingAutonomy(true)
  try{
   await api('task-space/board',{
    project:data.space.projectKey,
    expectedRevision:data.space.revision,
    conventions:{autonomyMode:next}
   },'PATCH')
   notice('已切换放权模式：'+(autonomyModes[next as keyof typeof autonomyModes]||next))
   app.invalidate()
  }catch(e:any){
   if(e.status===409)app.invalidate()
   notice(e.status===409?'内容已变更，请重试':e.message)
  }finally{setSavingAutonomy(false)}
 }

 async function liftGlobalIsolation(){
  if(!data)return false
  if(!await askConfirm({
   title:'解除全局严格分支隔离？',
   description:'解除后全局策略将切换为「核验通过后合并」（仍受放权模式合入前确认保护）。你随时可以在具体需求上单独开启「仅实验不合入」。',
   action:'下沉至单需求'
  }))return false
  await api('task-space/board',{
   project:data.space.projectKey,
   expectedRevision:data.space.revision,
   conventions:{branchPolicy:'verify_then_merge'}
  },'PATCH')
  notice('已解除全局隔离，可按需在单需求开启「仅实验不合入」')
  app.invalidate()
 }

 return <main className="space">
  <header className="line spaceHead">
   {selectedDemand?<>
    <LevelTrail as="div" className="spaceTrail dwCrumb levelTrail" ariaLabel="需求路径"
     back={{className:'crumbBack',label:<><span className="levelBackWide">{data?.space.displayName||base(project)}</span><span className="levelBackNarrow">全部需求</span></>,ariaLabel:'返回全部需求',onClick:closeDemand}}
     ancestors={[{label:'全部需求',className:'levelAncestorMid',mid:true,onClick:closeDemand}]}
     current={selectedDemand.title} currentClassName="crumbCurrent" foldable={false}/>
    {!app.sidebar&&<Icon i={PanelLeft} label="展开侧栏" doIt={()=>app.side(true)}/>}
   </>:<>
    <button type="button" className="levelBack spaceBack" aria-label="返回对话" title="返回对话" onClick={()=>app.openProject('')}><ArrowLeft aria-hidden="true"/><span className="levelBackLabel">对话</span></button>
    <b className="cut spaceTitle" title={project}>{data?.space.displayName||base(project)} · 全部需求</b>
    {!app.sidebar&&<Icon i={PanelLeft} label="展开侧栏" doIt={()=>app.side(true)}/>}
   </>}
   {data?.currentBranch&&<small className="cut branchTag"><GitBranch/> {data.currentBranch}</small>}
   {isolated&&<span className="isolationBadge" title={`严格分支隔离：禁止触碰或合入 ${baseBranch}`}>
    <ShieldAlert/><span className="cut">严格分支隔离 · 禁合入 {baseBranch}</span>
    <button type="button" className="isolationLiftBtn" onClick={()=>run(liftGlobalIsolation)}>解除全局隔离</button>
   </span>}
   {data&&<Pick label="放权模式" width={320} options={autonomyModeOptions()} value={autonomyMode} on={changeAutonomyMode} button={<button type="button" className="pick autonomyPickBtn" aria-label="放权模式" disabled={savingAutonomy}><SlidersHorizontal/><span className="cut">{autonomyModes[autonomyMode]||autonomyMode}</span><ChevronDown/></button>}/>}
   <span className="grow headSpacer"/>
   {data&&<button type="button" className="border headActionBtn" onClick={()=>setModal({kind:'charter'})}><BookOpen/><span>项目资料与红线</span></button>}
   {data&&<button type="button" className="border headActionBtn" onClick={()=>setModal({kind:'pool'})}><UsersRound/><span>智能体池与总管</span></button>}
   {managerTarget&&<button type="button" className="managerJump" aria-label="打开 Manager 对话" onClick={()=>app.go('chats/'+managerTarget.chatId)}><MessagesSquare/><span>打开 Manager 对话</span>{managerTarget.pulse&&<small className={managerTarget.pulse.runState}>{pulseLabel[managerTarget.pulse.runState as keyof typeof pulseLabel]}</small>}</button>}
   {data&&(selectedDemand?<Pop width={230} button={<button type="button" className="border headActionBtn" aria-label="更多项目操作"><span>更多项目操作</span></button>}>{close=><div className="levelMoreList"><button type="button" onClick={()=>{close();setModal({kind:'new'})}}><Plus/><span>新需求</span></button></div>}</Pop>:<button type="button" className="primary headPrimaryBtn" onClick={()=>setModal({kind:'new'})}><Plus/><span>新需求</span></button>)}
  </header>

  {!data?<Empty>{error?.message||'正在读取任务空间…'}</Empty>:
  <div className="boardArea">
   <div ref={scrollRef} className="scroll boardScroll">
    {selectedDemand&&pool
     ?<DemandWorkspace
       demand={selectedDemand}
       boardTasks={selectedDemandTasks}
       space={data.space}
       managerTarget={managerTarget}
       onBack={closeDemand}
       onAddSubtask={d=>setDetail({kind:'new',demandId:d.demandId,demandTitle:d.title})}
       onOpenTask={(t,d)=>openTask(t,d,'demand')}
       onOpenRecall={(demand,mode,initialNote)=>setRecallTarget({demand,mode,initialNote})}
      />
     :<div className="demandHome stack">
       <DecisionBand
        items={decisionItems}
        managerTarget={managerTarget}
        onOpenDemand={openDemand}
        onRework={(demand,initialNote)=>setRecallTarget({demand,mode:'rework',initialNote})}
        onOpenTask={(task,demand)=>openTask(task,demand,'project')}
       />

       <div className="homeTabsBar line wrap">
        <Tabs bar value={activeView===0?homeTab:-1} on={(i:number)=>{setHomeTab(i);setViewMode(0)}} items={[
         <>进行中<small className="tabCount">{counts.active}</small></>,
         <>待整理备忘<small className="tabCount">{counts.inbox}</small></>,
         <>已完结历史<small className="tabCount">{counts.archived}</small></>
        ]}/>
        <div className="line demandFilterTools">
         <SearchBox q={searchQuery} set={setSearchQuery} hint="筛选需求或分支"/>
         {allBranches.length>0&&<Pick label="按分支筛选" width={240} options={[{id:'',label:'全部分支'},...allBranches.map(b=>({id:b,label:b}))]} value={branchFilter} on={setBranchFilter} button={<button type="button" className="pick branchFilterBtn" aria-label="按分支筛选"><GitBranch/><span className="cut">{branchFilter||'全部分支'}</span><ChevronDown/></button>}/>}
         <Tabs value={activeView} on={setViewMode} items={[<><List/>列表</>,<><Columns3/>看板</>]}/>
        </div>
       </div>

       {activeView===0
        ?<DemandList
          demands={visibleTabDemands}
          activeTab={homeTab}
          activeDemands={activeDemands}
          space={data.space}
          overview={overview}
          hasManager={hasManager}
          onOpenDemand={openDemand}
          onNewDemand={dest=>setModal({kind:'new',dest})}
          onConvertTarget={setConvertTarget}
         />
        :<DemandKanban demands={filteredAll} onOpenDemand={openDemand}/>}
      </div>}
   </div>

   {modal?.kind==='new'&&pool&&<NewDemandModal space={data.space} pool={pool} activeDemands={activeDemands} hasManager={hasManager} initialDest={modal.dest} close={()=>setModal(null)}/>}
   {modal?.kind==='charter'&&<ProjectCharterModal data={data} onLiftGlobalIsolation={liftGlobalIsolation} close={()=>setModal(null)}/>}
   {modal?.kind==='pool'&&pool&&<AgentPoolModal data={data} pool={pool} managerTarget={managerTarget} close={()=>setModal(null)}/>}
   {convertTarget&&<ConvertInboxModal demand={convertTarget} activeDemands={activeDemands} space={data.space} overview={overview} close={()=>setConvertTarget(null)}/>}
   {detail?.kind==='new'&&<Modal title="添加子任务" sub={detail.demandTitle} close={()=>setDetail(null)}>
    <TaskEditor space={data.space} demandId={detail.demandId} tasks={selectedDemandTasks} close={()=>setDetail(null)}/>
   </Modal>}
   {detail?.kind==='task'&&<Details key={navMode?undefined:detail.task.taskId} task={detail.task} tasks={navMode?(data.tasks||[]):(detail.demand?selectedDemandTasks:(data.tasks||[]))} editorTasks={navMode?(detail.demand?selectedDemandTasks:(data.tasks||[])):undefined} demand={detail.demand} pool={pool?.config} close={navMode?dismissTask:()=>setDetail(null)} onBack={navMode?upTask:undefined} frameLabel={(f:any)=>{if(f.layer==='project')return data?.space?.displayName||base(project);if(f.layer==='demand')return demandById.get(f.demandId)?.title||f.demandId||'需求';if(f.layer==='task')return (data?.tasks||[]).find((x:any)=>x.taskId===f.taskId)?.title||f.taskId||'任务';return f.path}} onSelectTask={navMode?openDependency:(next:any)=>setDetail({kind:'task',task:{...next,tab:0},demand:detail.demand})}/>}
   {recallTarget&&<PeerRecallModal target={recallTarget} space={data.space} close={()=>setRecallTarget(null)}/>}
  </div>}
 </main>
}
