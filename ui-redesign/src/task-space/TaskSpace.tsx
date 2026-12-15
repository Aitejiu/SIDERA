import {useEffect,useState,useRef} from 'react'
import {ArrowLeft,PanelLeft,PanelRight,Columns3,List,Plus,Activity,Share2,GitBranch,Send,Pencil,NotebookPen,UserRound,CheckCircle2,Circle,CircleDashed,Inbox,ShieldAlert,MessagesSquare,Tag,GitCommitHorizontal,UsersRound,FileText,Link2,Compass,Flag,StickyNote,Trash2,Lock,ChevronDown,ChevronUp} from 'lucide-react'
import {api,base,id,Icon,Modal,Pick,Field,by,useApp,useGet,saved,notice,Empty,Tabs,date,run,askConfirm} from '../core'
import {Rich} from '../Stream'
import {Packets} from './Sharing'
import {Action,roleOptions,chatOptions,options,rootOf,boardPath,categories,states,branchPolicies,reviewPolicies,rosterSlots,pulseLabel,milestoneStatuses,EMPTY_OVERVIEW,lifecycleLaneOf,needsMeLaneBadge,extractBlackboardSummary,resolveProjectProgress,mergeBranchPanorama} from './shared'
import {FocusTask,taskActions,Details,TaskEditor,ChatLink,tasksPath,endpoint} from './Details'
import {contextMenu,RowMenu,copyText} from '../ContextMenu'

export function ProjectNav({path}){
 const app=useApp(),s=by(app.summaries,'projectKey',path)||{}
 return <button className="projectNav" aria-pressed={path===app.project} title={path} onClick={()=>{app.openProject(path);app.mob(false)}}>
 <Columns3/><span className="grow">任务空间</span>
 {s?.needsMe>0&&<small className="attn">{s.needsMe} 待处理</small>}
 {s?.inProgress>0&&<small title="推进中"><Activity/>{s.inProgress}</small>}
 {s?.total>0?<small title="总任务">{s.total}</small>:s?.hasBlackboard?<NotebookPen/>:null}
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

function ProjectTools({data}){
 const {space:s}=data,app=useApp()
 const [toolTab,setToolTab]=useState(0)
 const [squadDraft,setSquadDraft]=useState<any>()
 const [convDraft,setConvDraft]=useState<any>()
 const [boardDraft,setBoardDraft]=useState<any>()
 const [line,L]=useState('')
 const project=s.projectKey
 const manager=by(app.roles,'roleId',s.managerRoleId)
 const managerTarget=resolveManagerChat(app,data)
 const conv=s.conventions||{branchPolicy:'verify_then_merge',baseBranch:'',branchPrefix:'feat/',docPaths:[],protectedPaths:[],verificationCommands:[],reviewPolicy:'none'}
 const roster=s.roster||{executorRoleId:null,designerRoleId:null,reviewerRoleId:null,verifierRoleId:null}
 const resolvedRoster=data.resolvedRoster||{}
 const detectedDocs:readonly string[]=data.detectedDocPaths||[]
 const projectChats=chatOptions((app.chats||[]).filter((c:any)=>c.status!=='archived'&&rootOf(app,c)===project))

 const openSquadEdit=()=>setSquadDraft({
  managerRoleId:s.managerRoleId||null,
  managerChatId:s.managerChatId||null,
  executorRoleId:roster.executorRoleId||null,
  designerRoleId:roster.designerRoleId||null,
  reviewerRoleId:roster.reviewerRoleId||null,
  verifierRoleId:roster.verifierRoleId||null,
  revision:s.revision
 })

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

 async function saveSquad(){
  await api('task-space/board',{
   project,
   expectedRevision:squadDraft.revision,
   managerRoleId:squadDraft.managerRoleId||null,
   managerChatId:squadDraft.managerChatId||null,
   roster:{
    executorRoleId:squadDraft.executorRoleId||null,
    designerRoleId:squadDraft.designerRoleId||null,
    reviewerRoleId:squadDraft.reviewerRoleId||null,
    verifierRoleId:squadDraft.verifierRoleId||null
   }
  },'PATCH')
  setSquadDraft(null);notice('项目班底已保存')
 }

 async function saveConventions(){
  await api('task-space/board',{
   project,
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

 async function saveBlackboard(){
  await api('task-space/board',{
   project,
   expectedRevision:boardDraft.revision,
   blackboardMarkdown:boardDraft.text
  },'PATCH')
  setBoardDraft(null);notice('共享黑板已保存')
 }

 async function submit(dispatchToManager){
  await api(tasksPath,{project,operationId:id(),title:line.trim().slice(0,160),goalSummary:line.trim(),dispatchToManager})
  L('');notice(dispatchToManager?'已派给 Manager':'已加入待规划')
 }

 const activeDocsList=convDraft?fromLines(convDraft.docsText):conv.docPaths||[]

 return <div className="toolsBody stack">
 <Tabs value={toolTab} on={setToolTab} items={['派活与班底','约定与黑板']}/>
 {toolTab===0?<>
  <div className="line"><b className="grow">默认 Manager</b>{!squadDraft&&<Icon label="配置班底与 Manager" i={Pencil} doIt={openSquadEdit}/>}</div>
  {squadDraft?<>
   <label>项目总管 (Manager)<Pick label="项目总管 (Manager)" options={[{id:null,label:'暂不指定'},...roleOptions(app)]} value={squadDraft.managerRoleId} on={managerRoleId=>setSquadDraft({...squadDraft,managerRoleId})}/></label>
   <label>关联 Manager 主对话<Pick label="关联 Manager 主对话" options={[{id:null,label:'自动匹配 / 暂不绑定'},...projectChats]} value={squadDraft.managerChatId} on={managerChatId=>setSquadDraft({...squadDraft,managerChatId})}/></label>
   <hr/>
   <div className="line"><UsersRound/><b>项目协作班底</b></div>
   {rosterSlots.map(([roleKey,,slotLabel])=><label key={roleKey}>{slotLabel}<Pick label={slotLabel} options={[{id:null,label:'暂不指定'},...roleOptions(app)]} value={squadDraft[roleKey]} on={v=>setSquadDraft({...squadDraft,[roleKey]:v})}/></label>)}
   <div className="line"><button onClick={()=>setSquadDraft(null)}>取消</button><span className="grow"/><Action className="primary" submit={saveSquad}>保存班底</Action></div>
  </>:<>
   <button className="manager" onClick={openSquadEdit}><UserRound/>{manager?.name||'指定项目 Manager'}</button>
   {managerTarget&&<button className="managerJumpInline" onClick={()=>app.go('chats/'+managerTarget.chatId)}><MessagesSquare/><span className="grow">打开 Manager 主控对话</span>{managerTarget.pulse&&<small className={managerTarget.pulse.runState}>{pulseLabel[managerTarget.pulse.runState]}</small>}</button>}
   <Field label="" multi rows={3} placeholder="一句话描述任务…" value={line} on={L}/>
   <div className="line wrap"><Action disabled={!line.trim()} submit={()=>submit(false)}><Plus/>待规划</Action><span className="grow"/>
   <Action className="primary" disabled={!line.trim()||!manager||manager.archived} submit={()=>submit(true)}><Send/>派活</Action></div>
   <hr/>
   <div className="line"><UsersRound/><b className="grow">项目协作班底</b><button className="linkBtn" onClick={openSquadEdit}>调整</button></div>
   <div className="rosterList">
    {rosterSlots.map(([roleKey,slotKey,slotLabel])=>{
     const resolved=resolvedRoster[slotKey]
     const fallbackRole=roster[roleKey]?by(app.roles,'roleId',roster[roleKey]):null
     const display=resolved||fallbackRole
     return <div className="rosterRow line" key={roleKey}>
      <small className="rosterLabel">{slotLabel}</small>
      <span className="grow cut">{display?display.name:<small>未指定</small>}</span>
      {display?.permissionMode==='plan'&&<small className="chip">只读</small>}
      {display?.archived&&<small className="chip verifyFailed">已归档</small>}
     </div>
    })}
   </div>
  </>}
 </>:<>
  <div className="line"><ShieldAlert/><b className="grow">项目协作约定</b>{!convDraft&&<Icon label="编辑项目约定" i={Pencil} doIt={openConvEdit}/>}</div>
  {convDraft?<div className="stack">
   <label>分支隔离策略<Pick label="分支隔离策略" options={options(branchPolicies)} value={convDraft.branchPolicy} on={branchPolicy=>setConvDraft({...convDraft,branchPolicy})}/></label>
   <div className="twocol">
    <Field label="基准分支" placeholder="如 main" value={convDraft.baseBranch} on={baseBranch=>setConvDraft({...convDraft,baseBranch})}/>
    <Field label="分支前缀" placeholder="如 feat/" value={convDraft.branchPrefix} on={branchPrefix=>setConvDraft({...convDraft,branchPrefix})}/>
   </div>
   {detectedDocs.length>0&&<div className="docCapsules">
    <small>仓库规范文档锚点（点击勾选）</small>
    <div className="line wrap">{detectedDocs.map(doc=><button type="button" key={doc} className="docPill" aria-pressed={activeDocsList.includes(doc)} onClick={()=>toggleDetectedDoc(doc)}><FileText/>{doc}</button>)}</div>
   </div>}
   <Field label="规范文档路径（每行一条）" multi rows={3} placeholder="ARCHITECTURE.md&#10;AGENTS.md" value={convDraft.docsText} on={docsText=>setConvDraft({...convDraft,docsText})}/>
   <Field label="受保护零改动路径（每行一条）" multi rows={3} placeholder="packages/**&#10;package*.json" value={convDraft.protectedText} on={protectedText=>setConvDraft({...convDraft,protectedText})}/>
   <Field label="必跑验收门禁命令（每行一条）" multi rows={3} placeholder="npm run build&#10;npm run typecheck" value={convDraft.verifyText} on={verifyText=>setConvDraft({...convDraft,verifyText})}/>
   <label>独立审查策略<Pick label="独立审查策略" options={options(reviewPolicies)} value={convDraft.reviewPolicy} on={reviewPolicy=>setConvDraft({...convDraft,reviewPolicy})}/></label>
   <div className="line"><button onClick={()=>setConvDraft(null)}>取消</button><span className="grow"/><Action className="primary" submit={saveConventions}>保存约定</Action></div>
  </div>:<div className="conventionsCard stack">
   <div className="line wrap">
    <small className={conv.branchPolicy==='isolated_no_merge'?'chip isolationChip':'chip'}>{branchPolicies[conv.branchPolicy]||conv.branchPolicy}</small>
    {conv.baseBranch&&<small className="chip">基准 {conv.baseBranch}</small>}
    {conv.branchPrefix&&<small className="chip">前缀 {conv.branchPrefix}</small>}
   </div>
   <small>审查策略：{reviewPolicies[conv.reviewPolicy]||conv.reviewPolicy}</small>
   {(conv.docPaths?.length>0||detectedDocs.length>0)&&<div className="line wrap">
    {(conv.docPaths?.length>0?conv.docPaths:detectedDocs).map(doc=><small key={doc} className={conv.docPaths?.includes(doc)?'chip':'chip mutedChip'}><FileText/>{doc}</small>)}
   </div>}
   {conv.protectedPaths?.length>0&&<small className="cut" title={conv.protectedPaths.join(', ')}>零改动保护：{conv.protectedPaths.length} 条路径</small>}
   {conv.verificationCommands?.length>0&&<small className="cut" title={conv.verificationCommands.join(' && ')}>验收门禁：{conv.verificationCommands.length} 条命令</small>}
   <button className="writeBoard" onClick={openConvEdit}><Pencil/>配置分支隔离、文档与门禁</button>
  </div>}
  <hr/>
  <div className="line"><NotebookPen/><b className="grow">项目共享黑板</b>{!boardDraft&&<Icon label="编辑共享黑板" i={Pencil} doIt={()=>setBoardDraft({text:s.blackboardMarkdown,revision:s.revision})}/>}</div>
  {boardDraft?<><Field label="Markdown" multi rows={10} value={boardDraft.text} on={text=>setBoardDraft({...boardDraft,text})}/>
  <div className="line"><button onClick={()=>setBoardDraft(null)}>取消</button><span className="grow"/><Action className="primary" submit={saveBlackboard}>保存黑板</Action></div></>:
  s.blackboardMarkdown?<Rich text={s.blackboardMarkdown}/>:<button className="writeBoard" onClick={()=>setBoardDraft({text:'',revision:s.revision})}><Pencil/>写下项目共享黑板</button>}
  <Packets items={data.blackboardShares}/>
 </>}
 </div>
}

function OverviewDeck({data,openTask}:any){
 const app=useApp(),s=data.space
 const overview=data.projectOverview||s.projectOverview||EMPTY_OVERVIEW
 const progress=resolveProjectProgress(data)
 const branches=mergeBranchPanorama(app,data)
 const [draft,setDraft]=useState<{text:string,revision:number}|null>(null)
 const [expanded,setExpanded]=useState(false)

 const ownSummary=(overview.summary||'').trim()
 const fallbackSummary=!ownSummary?extractBlackboardSummary(s.blackboardMarkdown||''):''
 const displaySummary=ownSummary||fallbackSummary
 const isFallback=!ownSummary&&Boolean(fallbackSummary)
 const isLong=ownSummary.length>650||ownSummary.split('\n').length>10

 const verifiedOnly=(data.tasks||[]).filter((t:any)=>t.effectiveStatus!=='done'&&t.verificationStatus==='passed').length
 const useMilestones=progress.totalTasks===0&&progress.milestonesTotal>0
 const donePct=useMilestones
  ?Math.round(progress.milestonesCompleted/progress.milestonesTotal*100)
  :progress.completionRate
 const verifiedPct=progress.totalTasks>0
  ?Math.min(100-donePct,Math.round(verifiedOnly/progress.totalTasks*100))
  :0

 async function saveSummary(){
  if(!draft)return
  await api('task-space/board',{
   project:s.projectKey,
   expectedRevision:draft.revision,
   projectOverview:{summary:draft.text}
  },'PATCH')
  setDraft(null);notice('项目总览已保存')
 }

 return <div className="homeDeck stack">
  <section className="overviewCard stack">
   <div className="line wrap overviewHead">
    <span className="overviewKicker line"><Compass/><b>项目全局总览</b></span>
    {isFallback&&<small className="chip mutedChip">摘自共享黑板</small>}
    <span className="grow"/>
    {!draft&&<button type="button" className="border compactBtn" onClick={()=>setDraft({text:ownSummary||fallbackSummary,revision:s.revision})}><Pencil/>编辑项目总览</button>}
   </div>
   {draft?<div className="stack">
    <Field label="项目目标与架构定位（Markdown）" multi rows={5} placeholder="沉淀项目定位、核心架构边界与当前阶段目标…" value={draft.text} on={text=>setDraft({...draft,text})}/>
    <div className="line"><button type="button" onClick={()=>setDraft(null)}>取消</button><span className="grow"/><Action className="primary" submit={saveSummary}>保存总览</Action></div>
   </div>:displaySummary?<div className="stack overviewBody">
    <div className={'overviewProse'+(isLong&&!expanded?' clamped':'')}><Rich text={displaySummary}/></div>
    {isLong&&<button type="button" className="linkBtn selfStart" onClick={()=>setExpanded(v=>!v)}>{expanded?<><ChevronUp/>收起总览</>:<><ChevronDown/>展开完整总览</>}</button>}
   </div>:<p className="overviewEmpty">尚未填写项目定位与全局目标，点击「编辑项目总览」沉淀核心上下文。</p>}

   <div className="progressStrip stack">
    <div className="line wrap progressMeta">
     <b className="progressHeadline">
      {progress.totalTasks>0?`已完成 ${progress.completedTasks}/${progress.totalTasks}`:useMilestones?`里程碑已完成 ${progress.milestonesCompleted}/${progress.milestonesTotal}`:'暂无任务'}
     </b>
     <small className="progressSub">
      {progress.totalTasks>0&&`已核验 ${progress.verifiedTasks} 项`}
      {progress.awaitingSignoffTasks>0&&` · 待你确认 ${progress.awaitingSignoffTasks} 项`}
      {progress.totalTasks>0&&progress.milestonesTotal>0&&` · 里程碑 ${progress.milestonesCompleted}/${progress.milestonesTotal}`}
     </small>
     <span className="grow"/>
     <span className="progressPct" title={progress.totalTasks>0?`核验率 ${progress.verificationRate}%`:undefined}>{donePct}%</span>
    </div>
    <div className="progressTrack" role="progressbar" aria-label="项目完成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={donePct}>
     {donePct>0&&<span className="progressDone" style={{width:donePct+'%'}}/>}
     {verifiedPct>0&&<span className="progressVerified" style={{width:verifiedPct+'%'}} title={`已核验待确认 ${verifiedOnly} 项`}/>}
    </div>
    <div className="homeKpis">
     <div className="kpiItem"><small>总任务</small><b>{data.stats.total}</b></div>
     <div className="kpiItem"><small>推进中</small><b>{data.stats.inProgress}</b></div>
     <div className="kpiItem"><small>待处理</small><b className={data.stats.needsMe>0?'kpiWarn':''}>{data.stats.needsMe}</b></div>
     <div className="kpiItem"><small>已核验</small><b className={progress.verifiedTasks>0?'kpiOk':''}>{progress.verifiedTasks}</b></div>
    </div>
   </div>
  </section>

  <section className="branchStrip stack">
   <div className="line wrap branchStripHead">
    <GitBranch/><b>活跃分支与子话题</b><small className="tabCount">{branches.length}</small>
    <span className="grow"/><small>聚合任务与项目对话</small>
   </div>
   {branches.length>0?<div className="branchGrid">
    {branches.map(b=><article key={b.key} className={'branchCard'+(b.isBase?' isBase':'')}>
     <div className="line branchCardTop">
      {b.branch?<GitBranch/>:<Tag/>}
      <b className="cut grow" title={b.worktreePaths.join('\n')||b.label}>{b.label}</b>
      {b.isBase&&<small className="chip">基准</small>}
      {b.isCurrent&&!b.isBase&&<small className="chip subtopicChip">当前</small>}
      {b.runningCount>0&&<small className="chip running"><Activity/>{b.runningCount}</small>}
     </div>
     {(b.branch&&b.subtopic&&b.subtopic!==b.branch||b.latestCommitSha||b.verifiedCount>0||b.failedCount>0||b.needsMeCount>0||(b.taskCount>0&&b.doneCount===b.taskCount))&&<div className="line wrap branchCardTags">
      {b.branch&&b.subtopic&&b.subtopic!==b.branch&&<small className="chip subtopicChip cut"><Tag/>{b.subtopic}</small>}
      {b.latestCommitSha&&<code className="commitChip" title={b.latestCommitSha}><GitCommitHorizontal/>{b.latestCommitSha.slice(0,8)}</code>}
      {b.verifiedCount>0&&<small className="chip verifyPassed">✓ 已核验 {b.verifiedCount}/{b.taskCount}</small>}
      {b.verifiedCount===0&&b.taskCount>0&&b.doneCount===b.taskCount&&<small className="chip verifyPassed">✓ 已完成</small>}
      {b.failedCount>0&&<small className="chip verifyFailed">✕ 未通过 {b.failedCount}</small>}
      {b.needsMeCount>0&&<small className="chip attnBadge">待处理 {b.needsMeCount}</small>}
     </div>}
     <div className="line branchCardFoot">
      <small className="grow cut">{b.taskCount} 任务 · {b.chatCount} 对话</small>
      {b.primaryChatId&&<button type="button" className="branchJump" onClick={()=>app.go('chats/'+b.primaryChatId)}><MessagesSquare/>对话</button>}
      {b.primaryTask&&<button type="button" className="branchJump" onClick={()=>openTask(b.primaryTask)}>任务</button>}
     </div>
    </article>)}
   </div>:<p className="branchEmpty">暂无关联分支或子话题，新建任务或创建带目录对话后将自动汇总。</p>}
  </section>
 </div>
}

function MilestoneLedger({data}:any){
 const s=data.space
 const overview=data.projectOverview||s.projectOverview||EMPTY_OVERVIEW
 const milestones:readonly any[]=overview.milestones||[]
 const progress=resolveProjectProgress(data)
 const [draft,setDraft]=useState<any>(null)

 const existingTitles=new Set(milestones.map(m=>(m.title||'').trim()))
 const promotable=(data.tasks||[]).filter((t:any)=>(t.effectiveStatus==='done'||t.verificationStatus==='passed')&&!existingTitles.has(t.title.trim()))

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
  if(!await askConfirm({title:'删除里程碑「'+m.title+'」？',description:'删除后将从项目验收账本中移除该记录，不影响关联任务或 Git 提交。',action:'删除里程碑',tone:'danger'}))return false
  await saveMilestones(milestones.filter(x=>x.id!==m.id),s.revision,'里程碑已删除')
 }

 async function promoteTask(t:any){
  const entry={
   title:t.title,
   status:t.effectiveStatus==='done'&&t.verificationStatus==='passed'?'locked_pass':'verified',
   branch:t.branch||'',
   commitSha:t.commitSha||'',
   summary:t.verificationSummary||t.progressSummary||''
  }
  await saveMilestones([entry,...milestones],s.revision,'已收入里程碑账本')
 }

 return <section className="ledgerSection stack">
  <div className="line wrap sectionHead">
   <Flag/><b>里程碑与验收账本</b>
   <small className="grow">已锁定 {progress.milestonesLocked} · 已核验 {progress.milestonesCompleted} · 共 {milestones.length}</small>
   {!draft&&<button type="button" className="border compactBtn" onClick={openNew}><Plus/>新增里程碑</button>}
  </div>
  {draft&&<div className="inlineEditorCard stack">
   <Field label="里程碑名称" placeholder="例如：M3 移动端适配封板" value={draft.title} on={title=>setDraft({...draft,title})} maxLength={160}/>
   <div className="twocol">
    <label>状态<Pick label="里程碑状态" options={options(milestoneStatuses)} value={draft.status} on={status=>setDraft({...draft,status})}/></label>
    <Field label="关联分支（可选）" placeholder="如 feat/mobile" value={draft.branch} on={branch=>setDraft({...draft,branch})} maxLength={120}/>
   </div>
   <Field label="交付 Commit（可选）" placeholder="如 7032e7f" value={draft.commitSha} on={commitSha=>setDraft({...draft,commitSha})} maxLength={64}/>
   <Field label="验收摘要（可选）" multi rows={2} placeholder="核心交付、门禁结果或封板说明…" value={draft.summary} on={summary=>setDraft({...draft,summary})}/>
   <div className="line"><button type="button" onClick={()=>setDraft(null)}>取消</button><span className="grow"/><Action className="primary" disabled={!draft.title.trim()} submit={submitDraft}>{draft.id?'保存里程碑':'添加里程碑'}</Action></div>
  </div>}
  {milestones.length>0?<div className="milestoneList stack">
   {milestones.map(m=><article key={m.id} className={'milestoneRow ms-'+m.status}>
    <div className="line wrap milestoneTop">
     <span className={'chip msPill ms-'+m.status}>{m.status==='locked_pass'&&<Lock/>}{milestoneStatuses[m.status]||m.status}</span>
     <b className="grow milestoneTitle">{m.title}</b>
     {m.branch&&<small className="chip"><GitBranch/>{m.branch}</small>}
     {m.commitSha&&<button type="button" className="commitChip commitBtn" title={'复制 SHA：'+m.commitSha} onClick={()=>run(()=>copyText(m.commitSha))}><GitCommitHorizontal/>{m.commitSha.slice(0,8)}</button>}
     <small>{date(m.updatedAt)}</small>
     <Icon i={Pencil} label={'编辑里程碑：'+m.title} doIt={()=>openEdit(m)}/>
     <Action className="icon subtleDanger" aria-label={'删除里程碑：'+m.title} title="删除里程碑" submit={()=>removeMilestone(m)}><Trash2/></Action>
    </div>
    {m.summary&&<div className="milestoneSummary"><Rich text={m.summary}/></div>}
   </article>)}
  </div>:!draft&&<div className="ledgerEmpty stack">
   <Empty>尚无里程碑记录，沉淀重要封板、分支与验收 Commit 以便全局回溯。</Empty>
   <button type="button" className="border selfCenter" onClick={openNew}><Plus/>记录首个里程碑</button>
  </div>}
  {promotable.length>0&&<div className="promoteBox stack">
   <small>近期已核验任务（可一键收入账本）</small>
   {promotable.slice(0,5).map((t:any)=><div key={t.taskId} className="line wrap promoteRow">
    <CheckCircle2 className="okIcon"/>
    <span className="grow cut">{t.title}</span>
    {t.commitSha&&<code className="commitChip">{t.commitSha.slice(0,8)}</code>}
    <Action className="border compactBtn" submit={()=>promoteTask(t)}>收入账本</Action>
   </div>)}
  </div>}
 </section>
}

function MemoPool({data}:any){
 const s=data.space,app=useApp()
 const overview=data.projectOverview||s.projectOverview||EMPTY_OVERVIEW
 const notes:readonly any[]=overview.notes||[]
 const [text,setText]=useState('')
 const [filter,setFilter]=useState(0)
 const [busy,setBusy]=useState(false)

 async function saveNotes(nextList:any[],msg?:string){
  await api('task-space/board',{
   project:s.projectKey,
   expectedRevision:s.revision,
   projectOverview:{notes:nextList.map(cleanNotePayload)}
  },'PATCH')
  if(msg)notice(msg)
 }

 async function addNote(){
  const clean=text.trim()
  if(!clean||busy)return
  setBusy(true)
  try{
   await saveNotes([{text:clean,resolved:false},...notes],'备忘已添加')
   setText('');app.invalidate()
  }catch(e:any){
   if(e.status===409)app.invalidate()
   notice(e.status===409?'内容已变更，请重试':e.message)
  }finally{setBusy(false)}
 }

 async function toggleNote(note:any){
  await saveNotes(notes.map(n=>n.id===note.id?{...n,resolved:!n.resolved}:n))
 }

 async function removeNote(note:any){
  if(!await askConfirm({title:'删除这条备忘？',description:note.text,action:'删除备忘',tone:'danger'}))return false
  await saveNotes(notes.filter(n=>n.id!==note.id),'备忘已删除')
 }

 const openCount=notes.filter(n=>!n.resolved).length
 const resolvedCount=notes.length-openCount
 const visible=[...notes]
  .filter(n=>filter===1?!n.resolved:filter===2?n.resolved:true)
  .sort((a,b)=>Number(a.resolved)-Number(b.resolved)||(b.createdAt||'').localeCompare(a.createdAt||''))

 return <section className="memoSection stack">
  <div className="line wrap sectionHead">
   <StickyNote/><b>问题与备忘池</b>
   <small className="grow">未解决 {openCount} · 已解决 {resolvedCount}</small>
   {notes.length>0&&<Tabs value={filter} on={setFilter} items={['全部',`未解决 ${openCount}`,`已解决 ${resolvedCount}`]}/>}
  </div>
  <div className="memoComposer line">
   <input aria-label="新增问题或备忘" placeholder="记录待排查问题、技术债或架构备忘，回车快速添加…" value={text} maxLength={2000} onChange={e=>setText(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();addNote()}}}/>
   <button type="button" className="primary" disabled={!text.trim()||busy} onClick={addNote}><Plus/>{busy?'添加中…':'添加'}</button>
  </div>
  {visible.length>0?<div className="memoList stack">
   {visible.map(n=><div key={n.id} className={'memoRow line'+(n.resolved?' isResolved':'')}>
    <Action className="icon memoCheck" aria-label={n.resolved?'标记为未解决':'标记为已解决'} aria-pressed={n.resolved} submit={()=>toggleNote(n)}>{n.resolved?<CheckCircle2/>:<Circle/>}</Action>
    <span className="grow memoText">{n.text}</span>
    <small>{date(n.createdAt)}</small>
    <Action className="icon subtleDanger" aria-label={'删除备忘：'+n.text.slice(0,20)} title="删除备忘" submit={()=>removeNote(n)}><Trash2/></Action>
   </div>)}
  </div>:<Empty>{notes.length?'当前筛选下无备忘记录':'备忘池为空，随时记录未决问题与后续待办。'}</Empty>}
 </section>
}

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
 const dep=t.dependencyState
 const pendingDeps=dep&&dep.total>0?dep.total-dep.completed:0
 const attnBadge=needsMeLaneBadge(t)
 const options=taskActions(app,t,open)
 return <div ref={el} className={'taskRow'+(attnBadge?' isNeedsMe':'')} {...contextMenu(options)}>
 <button onClick={()=>open()} className="taskBody">
 <div className="line wrap cardChips">
  <small className={'cat '+t.category}>{categories[t.category]}</small>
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
 {count>0&&<button onClick={()=>open()} title="关联分享"><Share2/>{count}</button>}
 {pulse&&!t.sessionDetached&&<small className={pulse.runState}><Activity/> {pulseLabel[pulse.runState]}</small>}<ChatLink t={t}/>
 <RowMenu options={options} label={'更多任务操作：'+t.title}/></div>
 </div>
}

export function TaskSpace({project}){
 const app=useApp(),[view,V]=saved('boardView',0),[homeTab,setHomeTab]=useState(0),[detail,D]=useState<any>()
 const [tools,H]=saved('projectTools',true),[drawer,O]=useState(false),[wide,W]=useState(innerWidth>=1200)
 useEffect(()=>{const m=matchMedia('(min-width:1200px)');m.onchange=()=>{W(m.matches);O(false)};return()=>{m.onchange=null}},[])
 const {data,error}=useGet(boardPath(project),app.pulse)
 const close=()=>D(null)
 const lane=(k:'backlog'|'in_progress'|'done')=>data.tasks.filter(t=>lifecycleLaneOf(t)===k)
 const attentionTasks=data?data.tasks.filter(t=>t.effectiveStatus==='needs_me'):[]
 const toggle=()=>wide?H(!tools):O(!drawer)
 const managerTarget=resolveManagerChat(app,data)
 const isolated=data?.space?.conventions?.branchPolicy==='isolated_no_merge'
 const baseBranch=data?.space?.conventions?.baseBranch?.trim()||'main'
 const progress=data?resolveProjectProgress(data):null
 return <main className="space">
 <header className="line spaceHead">
 {!app.sidebar&&<Icon i={PanelLeft} label="展开侧栏" doIt={()=>app.side(true)}/>}
 <Icon i={ArrowLeft} label="返回对话" doIt={()=>app.openProject('')}/>
 <b className="cut" title={project}>{data?.space.displayName||base(project)}</b>
 {data?.currentBranch&&<small className="cut branchTag"><GitBranch/> {data.currentBranch}</small>}
 {isolated&&<span className="isolationBadge" title={`严格分支隔离：禁止触碰或合入 ${baseBranch}`}><ShieldAlert/><span className="cut">严格分支隔离 · 禁合入 {baseBranch}</span></span>}
 <span className="grow"/>
 {managerTarget&&<button className="managerJump" onClick={()=>app.go('chats/'+managerTarget.chatId)}><MessagesSquare/><span>打开 Manager 对话</span>{managerTarget.pulse&&<small className={managerTarget.pulse.runState}>{pulseLabel[managerTarget.pulse.runState]}</small>}</button>}
 <Icon i={PanelRight} aria-pressed={wide?tools:drawer} label="派活、班底与约定" doIt={toggle}/></header>
 {!data?<Empty>{error?.message||'正在读取任务空间…'}</Empty>:
 <div className="boardArea"><div className="scroll boardScroll">
 <div className="boardTitle line"><div className="grow boardTitleText"><h1>项目主页</h1><small className="cut" title={data.space.projectKey}>{data.space.projectKey}</small></div>
 <button className="primary" onClick={()=>D('new')}><Plus/>新建任务</button></div>

 <OverviewDeck data={data} openTask={(t:any)=>D({...t,tab:0})}/>

 <div className="homeTabsBar line wrap">
  <Tabs bar value={homeTab} on={setHomeTab} items={[
   <>全局看板<small className="tabCount">{data.stats.total}</small></>,
   <>里程碑与验收账本<small className="tabCount">{progress.milestonesTotal}</small></>,
   <>问题与备忘池<small className="tabCount">{progress.openNotes}</small></>
  ]}/>
  <span className="grow"/>
  {homeTab===0&&<Tabs value={view} on={V} items={[<><Columns3/>看板</>,<><List/>列表</>]}/>}
 </div>

 {homeTab===0&&<>
  {attentionTasks.length>0&&<section className="focusBand"><div className="line"><Inbox/><b>需要我处理</b>{attentionTasks.length}</div>
  {attentionTasks.map(t=><FocusTask key={t.taskId+':'+t.revision} t={t} open={(tab=0)=>D({...t,tab})}/>)}</section>}
  <div className={view?'taskList':'lanes'}>
  {(['backlog','in_progress','done'] as const).map((k,i)=>{
   const rows=lane(k),I=[CircleDashed,Circle,CheckCircle2][i]
   const attnInLane=rows.filter(t=>t.effectiveStatus==='needs_me').length
   return <section key={k} className={'lane '+k}><div className="line"><I/><b>{states[k]}</b><small>{rows.length||''}</small>{attnInLane>0&&<small className="laneAttn">含 {attnInLane} 待处理</small>}</div>
   {rows.map(t=><Card key={t.taskId} t={t} open={(tab=0)=>D({...t,tab})}/>)}
   {!rows.length&&(i===0?<button className="addFirst" onClick={()=>D('new')}><Plus/>添加任务</button>:<small className="noTask">{i===1?'暂无进行中的任务':'暂无已完成任务'}</small>)}</section>
  })}</div>
 </>}
 {homeTab===1&&<MilestoneLedger data={data}/>}
 {homeTab===2&&<MemoPool data={data}/>}
 </div>
 {wide&&tools&&<div className="toolsPanel scroll"><ProjectTools data={data}/></div>}
 {!wide&&drawer&&<Modal drawer title="派活、班底与约定" close={()=>O(false)}><ProjectTools data={data}/></Modal>}
 {detail==='new'?<Modal title="新建任务" close={close}><TaskEditor space={data.space} tasks={data.tasks} close={close}/></Modal>:detail&&<Details key={detail.taskId} task={detail} tasks={data.tasks} close={close} onSelectTask={(next:any)=>D({...next,tab:0})}/>}
 </div>}
 </main>
}
