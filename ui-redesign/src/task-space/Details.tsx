import {askConfirm,ModalFoot} from '../core'
import {contextMenu} from '../ContextMenu'
import {CircleDashed,Circle,CheckCircle2,UserRound,Tag,GitCommitHorizontal} from 'lucide-react'
import {useState} from 'react'
import {Archive,ArrowRight,MessagesSquare,Share2} from 'lucide-react'
import {Field,Modal,Tabs,Pick,useApp,useGet,api,notice,id,by,date,clock,Empty,Icon} from '../core'
import {Action,roleOptions,chatOptions,options,categories,states,verificationStatuses,rootOf} from './shared'
import {Packets} from './Sharing'

export const tasksPath='task-space/tasks'
export const endpoint=t=>tasksPath+'/'+t.taskId
const types={assign_manager:'交给 Manager',assign_role:'分配角色',role_relay:'角色接力',human_reply:'人工答复',human_takeover:'人工接管',review_verdict:'人工验收'}
const reasons={question:'待答复',review:'待验收',blocked:'遇到阻塞',manual:'待处理'}
export function ChatLink({t}){
 const app=useApp()
 return t.sessionDetached?<small>会话已归档或移除</small>:t.activeChatId?<Icon i={MessagesSquare} label="打开关联对话" doIt={()=>app.go('chats/'+t.activeChatId)}/>:null
}
async function handoff(t,kind,note,extra={}){
 await api(endpoint(t)+'/handoff',{expectedRevision:t.revision,operationId:id(),kind,note,...extra})
 notice('已提交 · '+types[kind])
}
const archiveTask=t=>askConfirm({title:'归档任务「'+t.title+'」？',description:'归档后任务将移出活跃看板，关联对话不会受影响。',action:'归档任务'})
export function taskActions(app,t,open){
 const patch=async fields=>{
  await api(endpoint(t),{expectedRevision:t.revision,...fields},'PATCH')
  app.invalidate()
 }
 return [
  t.activeChatId&&!t.sessionDetached&&[MessagesSquare,'打开关联对话',()=>app.go('chats/'+t.activeChatId)],
  [UserRound,'转交其他角色…',()=>open(1)],
  ...['backlog','in_progress','done'].filter(k=>k!==t.status).map((status,i)=>[
   {backlog:CircleDashed,in_progress:Circle,done:CheckCircle2}[status],'移至'+states[status],
   ()=>patch({status,needsMeReason:null}),i===0?'divider':''
  ]),
  [Archive,'归档任务',async()=>{if(await archiveTask(t))return patch({archived:true})},'danger']
 ]
}
export function FocusTask({t,open}){
 const app=useApp()
 const [note,N]=useState(''),q=t.pulse?.pendingQuestion
 const rework=!t.sessionDetached&&(t.activeChatId||t.ownerRoleId)
 return <div className="focusTask stack" {...contextMenu(taskActions(app,t,open))}>
 <div className="line"><small>{reasons[t.effectiveNeedsMeReason]}</small><button className="grow" onClick={()=>open()}><b>{t.title}</b></button><ChatLink t={t}/></div>
 <p>{q?.prompt||t.progressSummary||t.goalSummary}</p>
 {q?.options?.length>0&&<div className="line wrap">{q.options.map(x=><button key={x} aria-pressed={note===x} onClick={()=>N(x)}>{x}</button>)}</div>}
 <Field label="" placeholder={q?'回复提问…':'处理意见…'} value={note} on={N}/>
 <div className="line wrap">
 <Action submit={()=>handoff(t,'human_takeover',note)}>我来接管</Action><span className="grow"/>
 {q?<Action className="primary" disabled={!note.trim()} submit={()=>handoff(t,'human_reply',note,{dispatchId:q.dispatchId,questionId:q.questionId})}>回复并继续</Action>:<>
 {rework&&<Action submit={()=>handoff(t,'review_verdict',note,{verdict:'rework'})}>{t.pulse?.runState==='paused_error'?'唤醒重试':'退回修改'}</Action>}
 <Action className="primary" submit={()=>handoff(t,'review_verdict',note,{verdict:'approve'})}>验收通过</Action></>}</div></div>
}
export function TaskEditor({space,t,tasks=[],close}:any){
 const [title,T]=useState(t?.title||''),[goal,G]=useState(t?.goalSummary||''),[progress,P]=useState(t?.progressSummary||'')
 const [category,C]=useState(t?.category||'feature'),[status,S]=useState(t?.status||'backlog'),[reason,R]=useState(t?.needsMeReason||'manual')
 const [subtopic,setSubtopic]=useState(t?.subtopic||'')
 const [deps,setDeps]=useState<string[]>(t?.dependsOnTaskIds||[])
 const [verificationStatus,setVerificationStatus]=useState(t?.verificationStatus||'unverified')
 const [commitSha,setCommitSha]=useState(t?.commitSha||'')
 const [verificationSummary,setVerificationSummary]=useState(t?.verificationSummary||'')
 const [revision]=useState(t?.revision)
 const candidateDeps=(tasks||[]).filter((item:any)=>item.taskId!==t?.taskId&&!item.archivedAt)
 const toggleDep=(depId:string)=>setDeps(prev=>prev.includes(depId)?prev.filter(x=>x!==depId):[...prev,depId])
 async function save(){
   const item={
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
    verificationSummary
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
   <small>{states[item.effectiveStatus||item.status]}</small>
  </label>)}</div>
 </div>}
 <div className="deliver">
  <label>核验状态<Pick label="核验状态" options={options(verificationStatuses)} value={verificationStatus} on={setVerificationStatus}/></label>
  <Field label="交付 Commit（可选）" placeholder="例如 3d51e03" value={commitSha} on={setCommitSha} maxLength={64}/>
 </div>
 <Field label="核验摘要（可选）" multi rows={2} placeholder="门禁执行结果、审查意见或真机核验摘要…" value={verificationSummary} on={setVerificationSummary}/>
 <ModalFoot close={close} left={t&&<Action submit={async()=>{if(await archiveTask(t)){await api(endpoint(t),{expectedRevision:revision,archived:true},'PATCH');close()}}}><Archive/>归档</Action>}>
 <Action className="primary" disabled={!title.trim()} submit={save}>{t?'保存更改':'创建任务'}</Action></ModalFoot></>
}
function Relay({t,space,close}){
 const app=useApp(),[role,R]=useState(space.roster?.executorRoleId||space.managerRoleId||''),[chat,C]=useState(''),[note,N]=useState('')
 const [work,W]=useState(''),[createWorktree,setCreateWorktree]=useState(false)
 const [branch,setBranch]=useState(''),[baseBranch,setBaseBranch]=useState(space.conventions?.baseBranch||'')
 const [subtopic,setSubtopic]=useState(t.subtopic||'')
 const [share,S]=useState(false),[source]=useState(t)
 const chats=chatOptions(app.chats.filter(c=>c.roleId===role&&rootOf(app,c)===space.projectKey))
 const branchPrefix=space.conventions?.branchPrefix||'feat/'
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
 return <><small>接收角色</small><Pick label="接收角色" options={roleOptions(app)} value={role} on={v=>{R(v);C('')}}/>
 <Pick label="接收对话" options={[{id:'',label:'新建角色对话'},...chats]} value={chat} on={v=>{C(v);if(v)setCreateWorktree(false)}}/>
 {!chat&&<>
  <label className="line"><input type="checkbox" checked={createWorktree} onChange={e=>setCreateWorktree(e.target.checked)}/>自动创建隔离 Git Worktree 子分支</label>
  {createWorktree?<>
   <div className="twocol">
    <Field label="目标分支名（可选）" placeholder={branchPrefix+'...'} value={branch} on={setBranch}/>
    <Field label="基准分支（可选）" placeholder={space.conventions?.baseBranch||'当前 HEAD'} value={baseBranch} on={setBaseBranch}/>
   </div>
   {space.conventions?.branchPolicy==='isolated_no_merge'&&<small className="isolationHint">严格分支隔离模式：将在受管目录创建独立特性分支，绝不改动 main。</small>}
  </>:<Field label="Worktree 路径（可选）" placeholder={t.worktreePath||space.projectKey} value={work} on={W}/>}
  <Field label="子话题泳道名（可选）" placeholder={t.subtopic||t.title.slice(0,32)} value={subtopic} on={setSubtopic} maxLength={120}/>
 </>}
 <Field label="交接说明" multi rows={4} value={note} on={N}/>
 {source.activeChatId&&!source.sessionDetached&&<label className="line"><input type="checkbox" checked={share} onChange={e=>S(e.target.checked)}/>随交接授权共享来源对话</label>}
 <div className="line"><small className="grow">转交后将唤醒接收角色</small><Action className="primary" disabled={!role} submit={send}>确认转交<ArrowRight/></Action></div></>
}
export function Details({task,tasks=[],close}:any){
 const app=useApp(),[tab,T]=useState(task.tab||0),{data,error}=useGet(endpoint(task),app.pulse)
 const t=data?.task
 return <Modal title="任务详情" drawer close={close}>
 {t?<><div className="line wrap"><b className="grow">{t.title}</b>
 {t.subtopic&&<small className="chip subtopicChip"><Tag/>{t.subtopic}</small>}
 {t.commitSha&&<code className="commitChip"><GitCommitHorizontal/>{t.commitSha.slice(0,8)}</code>}
 {t.verificationStatus==='passed'&&<small className="chip verifyPassed">✓ 已核验</small>}
 {t.verificationStatus==='failed'&&<small className="chip verifyFailed">✕ 未通过</small>}
 <small>{states[t.effectiveStatus]}</small><ChatLink t={t}/></div>
 <Tabs bar value={tab} on={T} items={['概览','角色交手','交手记录','共享对话']}/>
 {tab===0&&<TaskEditor space={data.space} t={t} tasks={tasks} close={close}/>}
 {tab===1&&<Relay space={data.space} t={t} close={close}/>}
 {tab===2&&(data.handoffs.length?data.handoffs.map(h=><div className="relayEvent" key={h.handoffId}>
 <small>{date(h.createdAt)} {clock(h.createdAt)} · {h.fromActor}</small>
 <b>{types[h.kind]} {by(app.roles,'roleId',h.toRoleId)?.name}</b>
 <p>{h.note}</p><small>{h.worktreePath} {h.branch}</small>{h.shareId&&<button onClick={()=>T(3)}><Share2/>共享对话</button>}</div>):<Empty>尚无交手记录</Empty>)}
 {tab===3&&(data.shares.some(s=>!s.revokedAt)?<Packets items={data.shares}/>:<Empty>暂无共享对话</Empty>)}</>:<Empty>{error?.message||'读取中…'}</Empty>}
 </Modal>
}
