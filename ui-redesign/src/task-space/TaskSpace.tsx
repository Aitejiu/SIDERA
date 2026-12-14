import {useEffect,useState,useRef} from 'react'
import {ArrowLeft,PanelLeft,PanelRight,Columns3,List,Plus,Activity,Share2,GitBranch,Send,Pencil,NotebookPen,UserRound,CheckCircle2,Circle,CircleDashed,Inbox,ShieldAlert,MessagesSquare,Tag,GitCommitHorizontal,UsersRound,FileText,Link2} from 'lucide-react'
import {api,base,id,Icon,Modal,Pick,Field,by,useApp,useGet,saved,notice,Empty,Tabs} from '../core'
import {Rich} from '../Stream'
import {Packets} from './Sharing'
import {Action,roleOptions,chatOptions,options,rootOf,boardPath,categories,states,branchPolicies,reviewPolicies,rosterSlots,pulseLabel} from './shared'
import {FocusTask,taskActions,Details,TaskEditor,ChatLink,tasksPath,endpoint} from './Details'
import {contextMenu,RowMenu} from '../ContextMenu'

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
 const options=taskActions(app,t,open)
 return <div ref={el} className="taskRow" {...contextMenu(options)}>
 <button onClick={()=>open()} className="taskBody">
 <div className="line wrap cardChips">
  <small className={'cat '+t.category}>{categories[t.category]}</small>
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
 const app=useApp(),[view,V]=saved('boardView',0),[detail,D]=useState<any>()
 const [tools,H]=saved('projectTools',true),[drawer,O]=useState(false),[wide,W]=useState(innerWidth>=1200)
 useEffect(()=>{const m=matchMedia('(min-width:1200px)');m.onchange=()=>{W(m.matches);O(false)};return()=>{m.onchange=null}},[])
 const {data,error}=useGet(boardPath(project),app.pulse)
 const close=()=>D(null),lane=k=>data.tasks.filter(t=>t.effectiveStatus===k)
 const toggle=()=>wide?H(!tools):O(!drawer)
 const managerTarget=resolveManagerChat(app,data)
 const isolated=data?.space?.conventions?.branchPolicy==='isolated_no_merge'
 const baseBranch=data?.space?.conventions?.baseBranch?.trim()||'main'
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
 {!wide&&drawer&&<Modal drawer title="派活、班底与约定" close={()=>O(false)}><ProjectTools data={data}/></Modal>}
 {detail==='new'?<Modal title="新建任务" close={close}><TaskEditor space={data.space} tasks={data.tasks} close={close}/></Modal>:detail&&<Details task={detail} tasks={data.tasks} close={close}/>}
 </div>}
 </main>
}
