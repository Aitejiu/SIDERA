import {askConfirm,ModalFoot,PathTag} from './core'
import {contextMenu,copyText,ExternalApps,RowMenu} from './ContextMenu'
import {visibleText} from './task-space/shareText'
import {Share2,Copy,Mail,Square,ExternalLink,Columns3,Settings2} from 'lucide-react'
import {TerminalProvider,TerminalTrigger,TerminalDrawer} from './workspace-terminal/WorkspaceTerminal'
import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { Folder, GitBranch, Plus, PanelLeft, PanelRight, Pin, Archive, ArchiveRestore, Trash2, Pencil, ChevronDown, ChevronRight, ListChecks, SquarePen, MessagesSquare, Download, FileClock, X, GitCompare, Files, GitPullRequest, CheckCircle2, Circle, FolderOpen,Search,RotateCcw,Sparkles,Check,ChevronDown as Down,PanelRightOpen,ListFilter,Clock3,Folders,Waypoints } from 'lucide-react';
import {ProjectNav,TaskSpace} from './task-space/TaskSpace'
import {ShareTrigger,openShare} from './task-space/Sharing'
import { Directory } from './Directory';
import { ctx,api,useGet,notice, useApp, by, base, date, run, saved, Modal, SearchBox, Icon, Pop, Menu, Avatar, matches, Field, Empty } from './core';
import { Composer } from './Composer';
import { Drawer } from './Drawer';
import {Trace} from './Trace'
import {Activity} from 'lucide-react'
import { Stream } from './Stream';
export function Todo({
  todo: t
}: any) {
  return <div className="todos">{t.items.map((x, i) => <div className={'line ' + (x.status === 'completed' ? 'done' : '')} key={i}>{x.status === 'completed' ? <CheckCircle2 /> : <Circle />}{x.content}</div>)}</div>;
}

const DIR_GIT_PREFIX='astra:dir-git:'
const ACTIVE_RUN_STATUSES=['preparing','running','accepted','dispatching','waiting','waiting_approval']
function readDirGit(directory?:string){
 if(!directory)return undefined
 try{
  const raw=sessionStorage.getItem(DIR_GIT_PREFIX+directory)
  if(!raw)return undefined
  const parsed=JSON.parse(raw)
  if(!parsed||typeof parsed!=='object')return undefined
  if(!parsed.branch&&!parsed.repoRoot)return undefined
  return {branch:parsed.branch,repoRoot:parsed.repoRoot,isWorktree:Boolean(parsed.isWorktree)}
 }catch{return undefined}
}
export function syncDirGit(directory?:string,workEntry?:any){
 if(!directory||workEntry===undefined)return
 const key=DIR_GIT_PREFIX+directory
 try{
  const git=workEntry?.git
  if(git&&(git.repoRoot||git.branch)){
   const payload=JSON.stringify({branch:git.branch,repoRoot:git.repoRoot,isWorktree:Boolean(git.isWorktree)})
   if(sessionStorage.getItem(key)!==payload)sessionStorage.setItem(key,payload)
  }else if(workEntry&&!git){
   if(sessionStorage.getItem(key)!==null)sessionStorage.removeItem(key)
  }
 }catch{}
}
// The checkout may change or disappear before the user opens the archive.
function branchKey(c){return 'astra:archived-branch:'+c.chatId}
function rememberBranch(app,c,archived){
 const git=app.work[c.chatId]?.git
 if(!archived)localStorage.removeItem(branchKey(c))
 else if(git?.branch)localStorage.setItem(branchKey(c),JSON.stringify({
   branch:git.branch,repoRoot:git.repoRoot,isWorktree:git.isWorktree
 }))
}
// A label never changes the physical directory used for execution.
export function topics(app,c){
 let savedGit:any
 if(c?.status==='archived'){
  try{
   const saved=localStorage.getItem(branchKey(c))
   if(saved)savedGit=JSON.parse(saved)
  }catch{}
 }
 const liveWork=c?.chatId?app?.work?.[c.chatId]:undefined
 const git=savedGit??liveWork?.git??(liveWork===undefined?readDirGit(c?.directory):undefined)
 const path=git?.repoRoot||c?.directory||''
 return {main:c?.topic||base(path)||'日常对话',sub:c?.subtopic||git?.branch||'',branch:git?.branch,path,linked:git?.isWorktree}
}
function Edit({value,save,cancel}:any){
 const [text,T]=useState(value)
 return <input className="inlineEdit" aria-label="名称" autoFocus onFocus={e=>e.target.select()} value={text} onChange={e=>T(e.target.value)} onBlur={cancel} onKeyDown={e=>{if(e.nativeEvent.isComposing)return;if(e.key==='Escape'){e.stopPropagation();cancel()}if(e.key==='Enter'&&text.trim())run(()=>save(text.trim()))}}/>
}
function AssignTopic({c}:any){
 const app=useApp(),{main,sub}=topics(app,c),[m,M]=useState(main),[s,S]=useState(sub)
 return <Modal title="设置主话题与子话题" close={app.close}>
 <Field label="主话题" value={m} on={M} list="projects"/><Field label="子话题" value={s} on={S} list="topics"/>
 {['projects','topics'].map((k,i)=><datalist key={k} id={k}>{[...new Set<string>(app.chats.map(x=>topics(app,x)[i?'sub':'main']))].map(x=><option value={x} key={x}/>)}</datalist>)}
 <PathTag path={c.directory}/>
 <ModalFoot close={app.close} left={<button onClick={()=>{run(async()=>{await app.tag([c],{});app.close()})}}>恢复默认</button>}><button className="primary" onClick={()=>{run(async()=>{await app.tag([c],{main:m.trim(),sub:s.trim()});app.close()})}}>保存</button></ModalFoot></Modal>
}
async function rename(app,c,title){
 if(title!==c.title){await api('chats/'+c.chatId,{expectedRevision:c.revision,title},'PATCH');await app.refresh()}
}
export function actions(app,c,start,extra:any[]=[]){
 const path='chats/'+c.chatId,arch=c.status==='archived'
 const move=async suffix=>{if(!await askConfirm(!suffix?{
   title:'永久删除「'+c.title+'」？',description:'此操作将彻底清除该对话记录且无法恢复（不会删除磁盘上的本地项目文件）。',action:'永久删除',tone:'danger'
 }:arch?{title:'恢复「'+c.title+'」？',description:'对话将回到原来的话题中。',action:'恢复对话',icon:ArchiveRestore}:{
   title:'归档「'+c.title+'」？',description:'归档后对话将移入左栏底部「已归档」，历史消息与工作区分支均完整保留，随时可恢复。',action:'归档对话'
 }))return
 await api(path+suffix,{expectedRevision:c.revision},suffix?'POST':'DELETE');rememberBranch(app,c,suffix==='/archive');await app.refresh();if(app.current===c)app.go('chats')}
 async function summarize(){
 notice('正在总结标题…')
 const result=await api(path+'/summarize-title',{})
 await app.refresh()
 notice(result.changed?'标题已更新':'保留当前标题')
 }
 return arch?[[ArchiveRestore,'恢复对话',()=>move('/unarchive')],[Trash2,'永久删除',()=>move(''),'danger']]:[[Share2,'分享到其他对话…',()=>openShare(app,c)],[Pencil,'重命名对话',()=>start(c.title),'divider'],[Sparkles,'智能总结标题',summarize],[Folder,'设置主话题 / 子话题',()=>app.pop(<AssignTopic c={c}/>)],[Pin,c.pinnedAt?'取消置顶':'置顶',async()=>{await api(path+'/pin',{pinned:!c.pinnedAt});await app.refresh()}],
 [Mail,'标为未读',()=>app.setUnread(xs=>[...new Set([...xs,c.chatId])])],
 c.directory&&[ExternalLink,'在外部应用打开',()=>app.pop(<ExternalApps chat={c}/>)],
 [Copy,'复制会话 ID',()=>copyText(c.chatId)],
 ...extra,
 (app.running===c.chatId||ACTIVE_RUN_STATUSES.includes(c.runState))&&[Square,'停止运行',async()=>{await api(path+'/stop',{operationId:crypto.randomUUID()});await app.refresh()}],
 [Archive,'归档',()=>move('/archive'),'divider']]
}
async function moveBranch(app,rows,restore){
 const failed=new Map<string,string>()
 for(const row of rows){
  try{
   await api('chats/'+row.chatId+(restore?'/unarchive':'/archive'),{expectedRevision:row.revision})
   rememberBranch(app,row,!restore)
  }catch{failed.set(row.chatId,row.title)}
 }
 await app.refresh()
 const count=rows.length-failed.size
 const message=(restore?'已恢复 ':'已归档 ')+count+' 条对话'
 notice(failed.size?message+'，'+failed.size+' 条未完成：'+[...failed.values()].join('、'):message)
 if(!restore&&rows.some(x=>x.chatId===app.current?.chatId&&!failed.has(x.chatId)))app.go('chats')
}
function RestoreBranch({rows,branch}){
 const app=useApp()
 const [chosen,choose]=useState<string[]>(rows.map(x=>x.chatId)),[busy,setBusy]=useState(false)
 const all=chosen.length===rows.length
 return <Modal title="恢复分支对话" close={app.close} sub={branch}>
  <label className="line"><input type="checkbox" checked={all} onChange={()=>choose(all?[]:rows.map(x=>x.chatId))}/>整个分支 · {rows.length} 条对话</label>
  <div className="choiceList">{rows.map(x=><label key={x.chatId} className="choiceRow">
   <input type="checkbox" checked={chosen.includes(x.chatId)} onChange={e=>choose(e.target.checked?[...chosen,x.chatId]:chosen.filter(id=>id!==x.chatId))}/>
   <span className="grow">{x.title}</span><small>{date(x.updatedAt)}</small></label>)}</div>
  <ModalFoot close={app.close}><button className="primary" disabled={busy||!chosen.length} onClick={()=>run(async()=>{
   setBusy(true)
   try{await moveBranch(app,rows.filter(x=>chosen.includes(x.chatId)),true);app.close()}finally{setBusy(false)}
  })}>{busy?'恢复中…':all?'恢复整个分支':'恢复所选 ('+chosen.length+')'}</button></ModalFoot>
 </Modal>
}
function Group({rows,name,add,level,icon,children,branchRows}:any){
 const app=useApp(),[fold,F]=useState(false),[edit,E]=useState(false)
 const branch=level==='sub'?[...new Set(rows.map(x=>topics(app,x).branch).filter(Boolean))].join(' · '):''
 const scope=level==='main'?'topic':'subtopic'
 const custom=level!=='fixed'&&rows.some(x=>x[scope])
 async function update(v){
   const from=rows[0][scope]??null
   await api('chats/topics/rename',{scope,includeArchived:rows[0].status==='archived',projectDirectory:topics(app,rows[0]).path||null,chatIds:rows.map(x=>x.chatId),fromValue:rows.every(c=>(c[scope]??null)===from)?from:undefined,toValue:v||null})
   await app.refresh()
   E(false)
 }
 const project=topics(app,rows[0]).path
 const archived=rows[0].status==='archived'
 const canMove=branchRows?.length&&branch&&branch!=='main'
 const restore=()=>app.pop(<RestoreBranch branch={branch} rows={branchRows}/>)
 const menu=contextMenu([
  level!=='fixed'&&[Pencil,level==='main'?'重命名主话题':'重命名子话题',()=>E(true)],
  custom&&[RotateCcw,'恢复默认名称',()=>update('')],
  add&&!archived&&[Plus,'在此新建对话',add],
  level!=='fixed'&&project&&[Columns3,'打开项目任务空间',()=>{app.openProject(project);app.mob(false)}],
  canMove&&(archived?[ArchiveRestore,'恢复分支对话…',restore,'divider']:[Archive,'归档分支…',async()=>{
   if(await askConfirm({title:'归档分支「'+branch+'」？',description:'将此分支的 '+branchRows.length+' 条对话移入「已归档」，可整组或单独恢复。不会更改 Git 分支或工作目录。',action:'归档分支'}))
     await moveBranch(app,branchRows,false)
  },'divider'])
 ])
 return <section className={'branchGroup '+level}><div className="groupHead line" {...(!edit&&menu)}>
 {edit?<Edit value={name} cancel={()=>E(false)} save={update}/>:<>
 <button className="grow" aria-expanded={!fold} onClick={()=>F(!fold)}>{fold?<ChevronRight/>:<ChevronDown/>}{icon}<span className="branchLabel grow"><span className="cut" title={name}>{name}</span>{branch&&branch!==name&&<code title={branch} className="cut actual">{branch}</code>}</span>{level!=='sub'&&<small>{rows.length}</small>}</button>
 {archived&&canMove?<Icon i={ArchiveRestore} label="恢复分支对话" doIt={restore}/>:!archived&&add&&<Icon i={Plus} label={'在 '+name+' 新建'} doIt={add}/>}</>}
 </div>
 {!fold&&children}</section>
}
function ChatRow({c}:any){
 const app=useApp(),[edit,E]=useState(''),[peek,P]=useState(false),t=c.todoSummary
 const launch=()=>{if(app.project||app.current!==c)app.go('chats/'+c.chatId);else app.mob(false)}
 const active=!app.project&&app.current===c
 const recent=app.view===1,role=by(app.roles,'roleId',c.roleId)
 const workspace=topics(app,c)
 const options=edit?[]:actions(app,c,E)
 return <div className={'thread line'+(recent?' recent':'')} data-active={active} {...contextMenu(options)}>
 {edit?<Edit value={edit} save={async v=>{await rename(app,c,v);E('')}} cancel={()=>E('')}/>:<>
 {app.unread.includes(c.chatId)&&<i className="unread" title="未读"/>}
 {(app.running===c.chatId||c.queuePaused)&&<span className={c.queuePaused?'paused':'pulse'}/>}
 <button className="grow" title={c.title} onClick={launch} onDoubleClick={()=>E(c.title)}>{recent&&<Avatar role={role}/>}<span className="grow cut"><span className="cut">{c.title}</span>{recent&&<small className="cut">{role?.name||'Agent'} · {workspace.main}</small>}</span></button>
 {t?<Pop width={343} open={peek} on={P} button={<button className="progress" onMouseEnter={()=>{if(matchMedia('(hover:hover)').matches)P(true)}} aria-label={'查看待办 '+c.title}><ListChecks/>{t.completed}/{t.total}</button>}>{()=> <Todo todo={t}/>}</Pop>:<small>{date(c.updatedAt)}</small>}
 <RowMenu options={options} label={'更多对话操作：'+c.title}/>
 </>}
 </div>
}
function Side(){
 const app=useApp(),{chats,roles,view,setView,fresh,side,go,command,mob}=app
 const [arch,A]=useState(false),[size,W]=saved('tree-width',292)
 const rows=cs=>cs.map(c=><ChatRow key={c.chatId} c={c}/>)
 const all=chats.filter(c=>(c.status==='archived')===arch)
 const pins=arch?[]:all.filter(c=>c.pinnedAt),rest=all.filter(c=>!c.pinnedAt)
 const group=(cs,fn,render)=>[...new Set<string>(cs.map(fn))].map(k=>render(k,cs.filter(c=>fn(c)===k)))
 function create(cs){const first=cs[0],tag={main:first.topic,sub:first.subtopic,branch:topics(app,first).branch};fresh(first.roleId,first.directory,{tag})}
 return <aside className="side" style={{width:size}}>
 <header className="line"><strong className="grow">SIDERA</strong>
 <Pop width={218} button={<button className="icon mode" aria-label="显示方式" title="显示方式"><ListFilter/></button>}>{close=><div className="viewMenu">
 <small>显示方式</small>
 {[{key:1,text:'最近活跃的 Agent',I:Clock3},{key:0,text:'按工作区',I:Folders}].map(({key,text,I})=>
  <button key={key} aria-pressed={view===key} onClick={()=>{setView(key);close()}}><I/><span className="grow">{text}</span>{view===key&&<Check/>}</button>)}
 </div>}</Pop>
 <Icon i={PanelLeft} label="收起侧栏" doIt={()=>{side(false);mob(false)}}/></header>
 <div className="line launch"><button className="grow" onClick={command}><Search/><span className="grow">搜索对话</span><kbd>⌘ K</kbd></button><Icon i={SquarePen} label="新建对话" doIt={()=>fresh()}/></div>

 <div className="scroll grow outline">
 {pins.length>0&&<Group rows={pins} level="fixed" name="置顶" icon={<Pin/>}>{rows(pins)}</Group>}
 {view===1&&!arch?<><small className="recentLabel">最近活跃</small>{rows(rest)}</>:group(all,c=>JSON.stringify([topics(app,c).path,topics(app,c).main]),(key,cs)=>{
 const {main:name,path}=topics(app,cs[0])
 const visible=cs.filter(c=>arch||!c.pinnedAt).sort((a,b)=>Number(topics(app,b).branch==='main')-Number(topics(app,a).branch==='main'))
 if(!visible.length&&(!path||arch))return null
 return (
 <Group key={key} rows={cs} level="main" name={name} icon={cs[0].directory?<Folder/>:<MessagesSquare/>} add={()=>fresh(undefined,cs[0].directory,{tag:{main:cs[0].topic}})}>
 {path&&!arch&&<ProjectNav path={path}/>}
 {group(visible,c=>JSON.stringify([topics(app,c).branch,topics(app,c).sub]),(key,xs)=>{
  const {sub,branch}=topics(app,xs[0])
  if(!sub)return rows(xs)
  return <Group level="sub" key={key} rows={xs} name={sub}
    branchRows={cs.filter(x=>topics(app,x).branch===branch)}
    icon={xs.some(x=>topics(app,x).linked)?<Waypoints/>:<GitBranch/>} add={()=>create(xs)}>{rows(xs)}</Group>
 })}
 </Group>)})}
 {!all.length&&<Empty>暂无{arch?'归档':''}对话</Empty>}
 </div>
 <footer className="line"><button className="grow" onClick={()=>A(!arch)}><Archive/>{arch?'返回对话':'已归档'}</button>

 </footer>
 <div className="resize left" onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)} onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))W(Math.min(425,Math.max(244,e.clientX-e.currentTarget.parentElement!.getBoundingClientRect().left)))}}/></aside>
}
export function Chat(){
 const app=useApp(),{current:c,sidebar,mobile,seed}=app,[running,R]=useState('')
 const {data:summaries=[]}=useGet('task-space/summaries',app.pulse)
 useEffect(()=>{
  for(const chat of app.chats||[])syncDirGit(chat.directory,app.work?.[chat.chatId])
 },[app.chats,app.work])
 async function tag([chat],patch){
   await api('chats/'+chat.chatId,{expectedRevision:chat.revision,topic:patch.main||null,subtopic:patch.sub||null},'PATCH')
   await app.refresh()
 }
  return <ctx.Provider value={{...app,summaries,tag,running,R}}>{(sidebar||mobile)&&<Side/>}<div className="chatHost" hidden={!!app.project}><Conversation key={c?.chatId||JSON.stringify(seed)}/></div>{app.project&&<TaskSpace key={app.project} project={app.project}/>}</ctx.Provider>
}
function Conversation() {
  const app = useApp(),
    {

      current: c,

      fresh,
      side,
      sidebar,
      work,
      pop,
      close,
      seed,
      refresh
    } = app;
  const k = c?.chatId,
    p = 'chats/' + k,
    w = work[k],
    [edit,E]=useState('');
  const [drawer, open] = useState<any>(),
    [data, set] = useState<any>({
      records: [],
      inputs: []
    }),
    [tick, reload] = useState(0),
    [bottom, B] = useState(false),
    [draft, write] = useState(seed.text || sessionStorage.getItem('draft' + (k || 'new')) || ''),
    [dir, dirSet] = useState(c?.directory || seed.directory || '');
  const [attach,setAttach]=useState<string[]>(()=>JSON.parse(sessionStorage.getItem('refs:'+k+':'+dir)||'[]'))
  useEffect(()=>{sessionStorage.setItem('refs:'+k+':'+dir,JSON.stringify(attach))},[attach,dir,k])
  const scroll = useRef<HTMLDivElement>(null),
    initial = useRef(true);
  useEffect(() => {
    sessionStorage.setItem('draft' + (k || 'new'), draft);
  }, [draft]);
  const syncInputs=useRef<()=>void>(()=>{})
  useEffect(()=>{
    if(!k)return
    let live=true,source:EventSource|undefined,frame=0,cursor=0
    let fetching=false,dirty=false,ready=false
    let pending:any[]=[],nextInputs:any[]|undefined
    async function inputs(){
      const rows:any[]=[]
      let page:any[]
      do{
        page=await api(p+'/inputs?limit=200&afterOrder='+(rows.at(-1)?.queueOrder||0))
        rows.push(...page)
      }while(live&&page.length===200)
      return rows
    }
    // Keep the buffer local to this subscription. A late frame cannot cross chats.
    function schedule(){
      if(!live||frame)return
      frame=requestAnimationFrame(()=>{
        frame=0
        const batch=pending,rows=nextInputs
        pending=[];nextInputs=undefined
        set(prev=>({records:batch.length?prev.records.concat(batch):prev.records,inputs:rows||prev.inputs}))
      })
    }
    async function sync(){
      dirty=true
      if(fetching||!ready)return
      fetching=true
      try{
        while(live&&dirty){
          dirty=false
          nextInputs=await inputs()
          schedule()
        }
      }finally{fetching=false}
    }
    syncInputs.current=()=>run(sync)
    run(async()=>{
      let page:any
      do{
        page=await api(p+'/records?after='+cursor+'&limit=200')
        if(!live)return
        pending.push(...page.records)
        cursor=page.nextSequence
      }while(page.hasMore)
      nextInputs=await inputs()
      if(!live)return
      ready=true
      schedule()
      if(dirty)run(sync)
      // The server replays the gap and honors Last-Event-ID on reconnect.
      source=new EventSource('/api/'+p+'/events?after='+cursor)
      source.onmessage=e=>{
        if(!live)return
        const record=JSON.parse(e.data)
        if(record.sequence<=cursor)return
        cursor=record.sequence
        pending.push(record)
        schedule()
        if(record.kind.startsWith('input.')||record.kind==='terminal'||record.kind==='queue.paused'||record.kind==='queue.resumed')run(sync)
        if(record.kind==='terminal'||record.kind==='input.rejected'||record.kind==='input.unknown'||record.kind==='queue.paused'||record.kind==='queue.resumed')run(refresh)
      }
    })
    return ()=>{
      live=false
      source?.close()
      cancelAnimationFrame(frame)
      syncInputs.current=()=>{}
    }
  },[k])
  const syncKey=tick+':'+app.chatPulse
  const previousKey=useRef(syncKey)
  useEffect(()=>{
    if(previousKey.current!==syncKey)syncInputs.current()
    previousKey.current=syncKey
  },[syncKey])
  const jump=()=>{
    const el=scroll.current
    if(el)el.scrollTop=el.scrollHeight
  }
  useLayoutEffect(()=>{
    const el=scroll.current
    if(!el||!data.records.length)return
    if(initial.current){
      const turn=el.querySelector('article:last-of-type')
      if(turn)el.scrollTop+=turn.getBoundingClientRect().top-el.getBoundingClientRect().top-14
      else jump()
      initial.current=false
    }else if(!bottom)jump()
  },[data])
  useEffect(()=>{app.R(data.inputs.some(x=>ACTIVE_RUN_STATUSES.includes(x.status))?k:'')},[data.inputs])
  const [scope,setScope]=useState<string|null>(null)
  const trace=useCallback((id='')=>setScope(id),[])
  const download = () => {
    let a = document.createElement('a');
    a.download = c.title + '.md';
    a.href = URL.createObjectURL(new Blob([data.records.filter(x => ['input.submitted', 'terminal', 'chat.shell_command'].includes(x.kind)).map(x => x.kind === 'input.submitted' ? '## ' + visibleText(x.data.text) : visibleText(x.data.text) || x.data.command + '\n' + x.data.stdout).join('\n\n')]));
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const extras = [[Download, '导出 Markdown', download], [FileClock, '全部执行记录', () => trace()], [Plus, '在此目录新建', () => fresh(c.roleId, dir)]];
  const preview = useCallback((file, line?,end?) => open({
    tab: 0,
    file:dir&&file.startsWith(dir+'/')?file.slice(dir.length+1):file,
    end,line
  }),[dir]);
  const last = data.records.findLast(x => x.data?.turnChangesSummary)?.executionId;
  const diff = useCallback((exec = last, file?) => open({
    tab: 2,
    exec,
    file
  }),[last]);
  const editDir = () => pop(<Directory value={dir} change={async d => {
    if (k) {
      await api(p + '/directory', {
        operationId: crypto.randomUUID(),
        directory: d
      });
      await refresh();
      open(null);
    }
    setAttach([]);dirSet(d);
    close();
  }} />);
  const topic=topics(app,c),summary=data.records.findLast(x=>x.data?.turnChangesSummary)?.data.turnChangesSummary
 const subtasks=data.records.filter(r=>r.executionId===last&&r.kind==='tool.start'&&/agent|task|dispatch/i.test(r.data.name)).length
 useEffect(()=>{const hide=e=>{if(e.key==='Escape'&&!e.target.closest?.('.ptySurface')&&!document.querySelector('.popup,.modal')&&!e.defaultPrevented)open(null)};window.addEventListener('keydown',hide);return()=>window.removeEventListener('keydown',hide)},[])
 return <TerminalProvider hidden={scope!==null} reveal={()=>setScope(null)}><main className="conversation">
 <header className="crumb line">{!sidebar&&<Icon label="展开侧栏" i={PanelLeft} doIt={()=>side(true)}/>}
 {c?<><button className="project" title={dir||'选择目录'} onClick={editDir}><FolderOpen/><span className="cut">{topic.main}</span></button><ChevronRight/>
 {edit?<div className="grow"><Edit value={edit} cancel={()=>E('')} save={async v=>{await rename(app,c,v);E('')}}/></div>:<button className="title grow" onClick={()=>E(c.title)} title={c.title}><b className="cut">{c.title}</b></button>}
 {topic.branch&&<button className="gitTag" title={topic.branch} onClick={()=>{setScope(null);open({tab:1})}}><GitBranch/><span className="cut">{topic.branch}</span></button>}
 {!!subtasks&&<button onClick={()=>trace(last)}>子任务 {subtasks}</button>}
 {dir&&<button className="review" aria-label="文件与变更" aria-pressed={scope===null&&!!drawer} onClick={()=>{setScope(null);open(scope===null&&drawer?null:{tab:0})}}><PanelRightOpen/><span>文件与变更</span>{!!summary?.fileCount&&<small>{summary.fileCount}</small>}</button>}
 <TerminalTrigger/>
 <button aria-label="对话轨迹" title="轨迹" className="traceToggle" aria-pressed={scope!==null} onClick={()=>setScope(scope===null?'':null)}><Activity/><span>轨迹</span></button>
 <ShareTrigger chat={c}/>
 <Menu button={<button aria-label="对话菜单"><Settings2/></button>} items={actions(app,c,E,[[FolderOpen,'切换工作目录',editDir],...extras])}/></>:<b>新对话</b>}</header>
 {scope!==null&&!app.project&&<Trace key={scope} records={data.records} initial={scope} close={()=>setScope(null)}/>}
 <div className="chatHost" hidden={scope!==null}>
 {k && <div ref={scroll} className="grow scroll" onScroll={e => {
        let el = e.currentTarget;
        B(el.scrollHeight - el.scrollTop - el.clientHeight > 100);
      }}><Stream {...{
          ...data,
          preview,
          diff,
          write,
          trace,
          reload: syncInputs.current
        }} /></div>}
 {c?.status !== 'archived' && <Composer {...{
        data,
        draft,
        write,
        dir,
        editDir,attach,setAttach,
        reload: () => reload(t => t + 1),
        bottom,
        jump
      }} />}
 <TerminalDrawer branch={topic.branch}/>
 </div></main>

 {scope===null&&k&&dir&&drawer&&<Drawer {...{drawer,open,dir,preview,last,setAttach}}/>}</TerminalProvider>}
