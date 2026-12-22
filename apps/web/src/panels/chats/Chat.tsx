import {askConfirm,ModalFoot,PathTag} from '../../shared/core'
import {contextMenu,copyText,ExternalApps,RowMenu} from '../../shared/ContextMenu'
import {visibleText} from '../../shared/shareText'
import {Share2,Copy,Mail,Square,ExternalLink,Columns3,Settings2,ArrowLeft} from 'lucide-react'
import {TerminalProvider,TerminalTrigger,TerminalDrawer} from './workspace-terminal/WorkspaceTerminal'
import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { Folder, GitBranch, Plus, PanelLeft, PanelRight, Pin, Archive, ArchiveRestore, Trash2, Pencil, ChevronDown, ChevronRight, ChevronsDownUp, ShieldCheck, ListChecks, SquarePen, MessagesSquare, Download, FileClock, X, GitCompare, Files, GitPullRequest, CheckCircle2, Circle, FolderOpen,Search,RotateCcw,Sparkles,Check,ChevronDown as Down,PanelRightOpen,ListFilter,Clock3,Folders,Waypoints,Server,Menu as Bars } from 'lucide-react';
import { Directory } from './Directory';
import { ctx,id,api,apiUrl,useGet,notice, useApp, by, base, date, run, saved, Modal, SearchBox, Icon, Pop, Menu, Avatar, matches, Field, Empty, canonWorkspacePath } from '../../shared/core';
import { Composer } from './Composer';
import { Drawer } from './Drawer';
import {Trace} from './Trace'
import {Activity} from 'lucide-react'
import { Stream } from './Stream';
import { MachineRangeFilter, MachineChatGroups, useFederatedChatView, isMachineInRange, type PanoramaProject } from '../../shared/panorama-widgets';
import { usePageVisible } from '../../shared/page-visibility';
function FallbackProjectNav({path}:{path:string}){
 const app=useApp(),s=(app.summaries||[]).find((x:any)=>canonWorkspacePath(x.projectKey)===canonWorkspacePath(path))||{}
 return <button type="button" className="projectNav" aria-pressed={path===app.project} title={path} onClick={()=>{app.openProject(path);app.mob(false)}}>
 <Columns3/><span className="grow">任务空间</span>
 {s?.needsMe>0&&<small className="attn">{s.needsMe} 待处理</small>}
 {s?.inProgress>0&&<small title="推进中"><Activity/>{s.inProgress}</small>}
 {s?.total>0&&<small title="总任务">{s.total}</small>}
 </button>
}
const TERMINAL_INPUT_STATUSES = new Set([
  'succeeded',
  'failed',
  'interrupted',
  'rejected',
  'withdrawn',
  'cancelled'
]);
const EXECUTION_TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'interrupted']);
const INPUTS_RETRY_DELAYS_MS = [1_200, 2_400, 4_800];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function terminalStatusFromRecord(record: any): { status: string; reasonCode?: string } {
  const outcome = record?.data?.outcome;
  const status = typeof outcome === 'string' && EXECUTION_TERMINAL_STATUSES.has(outcome) ? outcome : 'succeeded';
  return isNonEmptyString(record?.data?.reasonCode)
    ? { status, reasonCode: record.data.reasonCode }
    : { status };
}

export function reconcileInputsWithRecords(inputs: any[], records: any[]): any[] {
  if (!Array.isArray(records) || records.length === 0) return inputs;
  const byInputId = new Map<
    string,
    {
      inputId: string;
      submitted?: any;
      accepted?: any;
      finished?: any;
      rejected?: any;
      executionId?: string;
      latestAt?: string;
    }
  >();
  const byExecId = new Map<
    string,
    { terminal?: any; firstAt?: string; latestAt?: string; hasRenderableRecord: boolean }
  >();

  for (const rec of records) {
    if (!rec) continue;
    const recAt = isNonEmptyString(rec.createdAt) ? rec.createdAt : undefined;
    const execId = isNonEmptyString(rec.executionId) ? rec.executionId : undefined;
    if (execId) {
      let execEntry = byExecId.get(execId);
      if (!execEntry) {
        execEntry = { hasRenderableRecord: false };
        byExecId.set(execId, execEntry);
      }
      if (recAt) {
        if (!execEntry.firstAt) execEntry.firstAt = recAt;
        execEntry.latestAt = recAt;
      }
      if (rec.kind === 'terminal') execEntry.terminal = rec;
      if (rec.kind === 'reply.delta' || rec.kind === 'terminal' || rec.kind === 'status') {
        execEntry.hasRenderableRecord = true;
      }
    }
    const inputId = isNonEmptyString(rec.data?.inputId) ? rec.data.inputId : undefined;
    if (!inputId) continue;
    let meta = byInputId.get(inputId);
    if (!meta) {
      meta = { inputId };
      byInputId.set(inputId, meta);
    }
    if (recAt) meta.latestAt = recAt;
    if (rec.kind === 'input.submitted') {
      meta.submitted = rec;
    } else if (rec.kind === 'input.accepted') {
      meta.accepted = rec;
      if (isNonEmptyString(rec.data?.executionId)) meta.executionId = rec.data.executionId;
    } else if (rec.kind === 'input.finished') {
      meta.finished = rec;
    } else if (rec.kind === 'input.rejected') {
      meta.rejected = rec;
    }
    if (execId && !meta.executionId) {
      meta.executionId = execId;
    }
  }

  const claimedExecIds = new Set<string>();
  const seenInputIds = new Set<string>();
  for (const item of inputs) {
    if (!item || typeof item !== 'object') continue;
    if (isNonEmptyString(item.inputId) && !item.inputId.startsWith('synthetic-exec:')) {
      seenInputIds.add(item.inputId);
      if (isNonEmptyString(item.executionId)) claimedExecIds.add(item.executionId);
    }
  }
  for (const meta of byInputId.values()) {
    if (meta.executionId) claimedExecIds.add(meta.executionId);
  }

  let changed = false;
  let maxQueueOrder = 0;
  for (const item of inputs) {
    if (typeof item?.queueOrder === 'number' && Number.isFinite(item.queueOrder) && item.queueOrder > maxQueueOrder) {
      maxQueueOrder = item.queueOrder;
    }
  }

  const nextInputs: any[] = [];
  for (const item of inputs) {
    if (!item || typeof item !== 'object') continue;
    if (
      isNonEmptyString(item.inputId) &&
      item.inputId.startsWith('synthetic-exec:') &&
      isNonEmptyString(item.executionId) &&
      claimedExecIds.has(item.executionId)
    ) {
      changed = true;
      continue;
    }
    if (isNonEmptyString(item.inputId)) seenInputIds.add(item.inputId);
    const meta = isNonEmptyString(item.inputId) ? byInputId.get(item.inputId) : undefined;
    const knownExecId = isNonEmptyString(item.executionId) ? item.executionId : meta?.executionId;
    const execEntry = knownExecId ? byExecId.get(knownExecId) : undefined;

    let patch: Record<string, any> | undefined;
    if (!isNonEmptyString(item.executionId) && knownExecId) {
      patch = { ...(patch ?? {}), executionId: knownExecId };
    }
    if (!TERMINAL_INPUT_STATUSES.has(item.status)) {
      if (meta?.finished && isNonEmptyString(meta.finished.data?.state)) {
        patch = {
          ...(patch ?? {}),
          status: meta.finished.data.state,
          ...(isNonEmptyString(meta.finished.data?.reasonCode) ? { reasonCode: meta.finished.data.reasonCode } : {}),
          ...(isNonEmptyString(meta.finished.createdAt) ? { updatedAt: meta.finished.createdAt } : {})
        };
      } else if (meta?.rejected) {
        patch = {
          ...(patch ?? {}),
          status: 'rejected',
          ...(isNonEmptyString(meta.rejected.data?.reasonCode) ? { reasonCode: meta.rejected.data.reasonCode } : {}),
          ...(isNonEmptyString(meta.rejected.data?.errorMessage) ? { errorMessage: meta.rejected.data.errorMessage } : {}),
          ...(isNonEmptyString(meta.rejected.createdAt) ? { updatedAt: meta.rejected.createdAt } : {})
        };
      } else if (execEntry?.terminal) {
        const termInfo = terminalStatusFromRecord(execEntry.terminal);
        patch = {
          ...(patch ?? {}),
          ...termInfo,
          ...(isNonEmptyString(execEntry.terminal.createdAt) ? { updatedAt: execEntry.terminal.createdAt } : {})
        };
      } else if (knownExecId && ['queued', 'pending', 'submitted'].includes(item.status)) {
        patch = {
          ...(patch ?? {}),
          status: 'running',
          ...(isNonEmptyString(meta?.accepted?.createdAt) ? { updatedAt: meta.accepted.createdAt } : {})
        };
      }
    }
    if (patch) {
      changed = true;
      nextInputs.push({ ...item, ...patch });
    } else {
      nextInputs.push(item);
    }
  }

  for (const meta of byInputId.values()) {
    if (seenInputIds.has(meta.inputId)) continue;
    seenInputIds.add(meta.inputId);
    const submittedData = meta.submitted?.data;
    const rejectedData = meta.rejected?.data;
    const finishedData = meta.finished?.data;
    const execEntry = meta.executionId ? byExecId.get(meta.executionId) : undefined;
    const termInfo = execEntry?.terminal ? terminalStatusFromRecord(execEntry.terminal) : undefined;
    const status = isNonEmptyString(finishedData?.state)
      ? finishedData.state
      : meta.rejected
        ? 'rejected'
        : termInfo
          ? termInfo.status
          : meta.executionId
            ? 'running'
            : 'submitted';
    const reasonCode = finishedData?.reasonCode ?? rejectedData?.reasonCode ?? termInfo?.reasonCode;
    const errorMessage = rejectedData?.errorMessage;
    const createdAt =
      (isNonEmptyString(meta.submitted?.createdAt) ? meta.submitted.createdAt : undefined) ??
      (isNonEmptyString(meta.accepted?.createdAt) ? meta.accepted.createdAt : undefined) ??
      (isNonEmptyString(meta.rejected?.createdAt) ? meta.rejected.createdAt : undefined) ??
      (isNonEmptyString(meta.finished?.createdAt) ? meta.finished.createdAt : undefined) ??
      execEntry?.firstAt ??
      meta.latestAt ??
      new Date().toISOString();
    const updatedAt =
      (isNonEmptyString(meta.finished?.createdAt) ? meta.finished.createdAt : undefined) ??
      (isNonEmptyString(meta.rejected?.createdAt) ? meta.rejected.createdAt : undefined) ??
      (isNonEmptyString(execEntry?.terminal?.createdAt) ? execEntry.terminal.createdAt : undefined) ??
      execEntry?.latestAt ??
      (isNonEmptyString(meta.accepted?.createdAt) ? meta.accepted.createdAt : undefined) ??
      meta.latestAt ??
      createdAt;
    const queueOrder =
      typeof submittedData?.queueOrder === 'number' && Number.isFinite(submittedData.queueOrder)
        ? submittedData.queueOrder
        : ++maxQueueOrder;
    maxQueueOrder = Math.max(maxQueueOrder, queueOrder);
    changed = true;
    nextInputs.push({
      inputId: meta.inputId,
      kind: isNonEmptyString(submittedData?.kind) ? submittedData.kind : 'message',
      text: typeof submittedData?.text === 'string' ? submittedData.text : '',
      queueOrder,
      ...(meta.executionId ? { executionId: meta.executionId } : {}),
      status,
      ...(isNonEmptyString(reasonCode) ? { reasonCode } : {}),
      ...(isNonEmptyString(errorMessage) ? { errorMessage } : {}),
      createdAt,
      updatedAt
    });
  }

  for (const [execId, execEntry] of byExecId.entries()) {
    if (claimedExecIds.has(execId) || !execEntry.hasRenderableRecord) continue;
    const syntheticId = 'synthetic-exec:' + execId;
    if (seenInputIds.has(syntheticId)) continue;
    seenInputIds.add(syntheticId);
    const termInfo = execEntry.terminal ? terminalStatusFromRecord(execEntry.terminal) : undefined;
    const createdAt = execEntry.firstAt ?? execEntry.latestAt ?? new Date().toISOString();
    const updatedAt =
      (isNonEmptyString(execEntry.terminal?.createdAt) ? execEntry.terminal.createdAt : undefined) ??
      execEntry.latestAt ??
      createdAt;
    changed = true;
    nextInputs.push({
      inputId: syntheticId,
      kind: 'message',
      text: '',
      queueOrder: ++maxQueueOrder,
      executionId: execId,
      status: termInfo ? termInfo.status : 'running',
      ...(isNonEmptyString(termInfo?.reasonCode) ? { reasonCode: termInfo.reasonCode } : {}),
      createdAt,
      updatedAt
    });
  }

  return changed ? nextInputs : inputs;
}
function mergeRecords(existing: any[], incoming: any[]): any[] {
  if (!incoming.length) return existing;
  const seen = new Set<number>();
  let maxSeq = -1;
  for (const r of existing) {
    if (typeof r?.sequence === 'number') {
      seen.add(r.sequence);
      if (r.sequence > maxSeq) maxSeq = r.sequence;
    }
  }
  const fresh = incoming.filter((r: any) => {
    if (typeof r?.sequence !== 'number') return true;
    if (seen.has(r.sequence)) return false;
    seen.add(r.sequence);
    return true;
  });
  if (!fresh.length) return existing;
  const merged = existing.concat(fresh);
  const needsSort = fresh.some((r: any) => typeof r?.sequence === 'number' && r.sequence < maxSeq);
  return needsSort ? merged.sort((a: any, b: any) => (a.sequence ?? 0) - (b.sequence ?? 0)) : merged;
}
export function Todo({
  todo: t
}: any) {
  return <div className="todos">{t.items.map((x, i) => <div className={'line ' + (x.status === 'completed' ? 'done' : '')} key={i}>{x.status === 'completed' ? <CheckCircle2 /> : <Circle />}{x.content}</div>)}</div>;
}

const DIR_GIT_PREFIX='astra:dir-git:'
const FOLDED_GROUPS_KEY='astra:folded-groups'
const ACTIVE_RUN_STATUSES=['preparing','running','accepted','dispatching','waiting','waiting_approval']
function readFoldedGroups():Record<string,boolean>{
 try{
  const raw=localStorage.getItem(FOLDED_GROUPS_KEY)
  if(!raw)return {}
  const parsed=JSON.parse(raw)
  return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:{}
 }catch{return {}}
}
function writeFoldedGroups(next:Record<string,boolean>){
 try{localStorage.setItem(FOLDED_GROUPS_KEY,JSON.stringify(next))}catch{}
}
function isChatRunning(app:any,c:any):boolean{
 return Boolean(
  app?.running===c?.chatId||
  ACTIVE_RUN_STATUSES.includes(c?.runState)||
  ACTIVE_RUN_STATUSES.includes(c?.currentExecutionState)||
  c?.currentInputId||
  c?.currentExecutionId||
  c?.queuePaused
 )
}
function isSettledReviewChat(app:any,c:any):boolean{
 const role=by(app?.roles||[],'roleId',c?.roleId)
 const perm=c?.settings?.permissionMode??role?.permissionMode
 return perm==='plan'&&!isChatRunning(app,c)
}
function roleTypeLabel(peer:any,role?:any):string{
 const perm=peer?.permissionMode??role?.permissionMode
 const avatar=peer?.roleAvatar??role?.avatar??''
 const name=peer?.roleName??role?.name??''
 if(role?.studioAuthority||avatar==='pixel:manager'||/总管|manager/i.test(name))return '项目总管'
 if(avatar==='pixel:designer'||/设计|\bui\b|\bux\b/i.test(name))return 'UI 设计'
 if(avatar==='pixel:qa'||/测试|验证|\bqa\b/i.test(name))return '测试验证'
 if(avatar==='pixel:reviewer'||/审查|review/i.test(name))return '代码审查'
 if(perm==='plan')return '代码审查'
 return '全栈开发'
}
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
 const git=app?.work?.[c.chatId]?.git??readDirGit(c?.directory)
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
 const liveGit=liveWork?.git
 const serverBinding=c?.chatId?app?.peerBindings?.[c.chatId]:undefined
 const bindingGit=serverBinding?.repoRoot&&serverBinding?.branch
  ?{branch:serverBinding.branch,repoRoot:serverBinding.repoRoot,isWorktree:serverBinding.isWorktree!==false}
  :undefined
 const hasSaved=Boolean(savedGit?.repoRoot&&savedGit?.branch)
 const hasLive=Boolean(liveGit?.repoRoot&&liveGit?.branch)
 const git=hasSaved?savedGit:hasLive?liveGit:bindingGit??savedGit??liveGit??(liveWork===undefined?readDirGit(c?.directory):undefined)
 const path=git?.repoRoot||c?.directory||''
 const bindingSub=serverBinding&&serverBinding.branch===git?.branch?serverBinding.subtopic:''
 return {main:c?.topic||base(path)||'日常对话',sub:c?.subtopic||bindingSub||git?.branch||'',branch:git?.branch,path,linked:git?.isWorktree}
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
 return arch?[[ArchiveRestore,'恢复对话',()=>move('/unarchive')],[Trash2,'永久删除',()=>move(''),'danger']]:[[Share2,'分享到其他对话…',()=>openChatShare(app,c)],[Pencil,'重命名对话',()=>start(c.title),'divider'],[Sparkles,'智能总结标题',summarize],[Folder,'设置主话题 / 子话题',()=>app.pop(<AssignTopic c={c}/>)],[Pin,c.pinnedAt?'取消置顶':'置顶',async()=>{await api(path+'/pin',{pinned:!c.pinnedAt});await app.refresh()}],
 [Mail,'标为未读',()=>app.setUnread(xs=>[...new Set([...xs,c.chatId])])],
 c.directory&&[ExternalLink,'在外部应用打开',()=>app.pop(<ExternalApps chat={c}/>)],
 [Copy,'复制会话 ID',()=>copyText(c.chatId)],
 ...extra,
 (app.running===c.chatId||ACTIVE_RUN_STATUSES.includes(c.runState))&&[Square,'停止运行',async()=>{await api(path+'/stop',{operationId:id()});await app.refresh()}],
 [Archive,'归档',()=>move('/archive'),'divider']]
}
function openChatShare(app:any,c:any,turnIndex?:number){
 if(typeof app.openShareModal==='function')app.openShareModal(app,c,turnIndex)
 else if(typeof app.openShare==='function')app.openShare(app,c,turnIndex)
 else app.pop?.({shareChat:c,shareTurnIndex:turnIndex})
}
async function archiveBranchAction(app:any,project:string,branch:string,rows:any[],subtopic?:string){
 const res=await api('cli/worktrees/archive-branch',{
  project,
  branch,
  ...(subtopic?{subtopic}:{}),
  chatIds:rows.map(x=>x.chatId),
  releaseWorktree:true
 })
 const archivedIds:string[]=Array.isArray(res?.archivedChatIds)?res.archivedChatIds:[]
 const archivedSet=new Set(archivedIds)
 for(const row of rows){
  if(archivedSet.has(row.chatId))rememberBranch(app,row,true)
 }
 await app.refresh()
 const count=archivedIds.length
 if(res?.releaseSkipReason==='worktree_dirty'){
  notice('已归档 '+count+' 条对话；检测到未提交改动，已保留 Worktree 目录未删除。')
 }else if(res?.releaseSkipReason==='worktree_busy'){
  notice('已归档 '+count+' 条对话；仍有运行中会话，已保留 Worktree 目录。')
 }else if(res?.worktreeReleased){
  notice('已归档 '+count+' 条对话，并释放干净的临时 Worktree 目录（分支与记忆已保留）。')
 }else{
  notice('已归档 '+count+' 条对话（分支与记忆已保留）。')
 }
 if(archivedSet.has(app.current?.chatId))app.go('chats')
}
function mapFallbackPeers(app:any,rows:any[],branch:string){
 return rows.map(x=>{
  const role=by(app.roles||[],'roleId',x.roleId)
  return {
   chatId:x.chatId,
   roleId:x.roleId,
   roleName:role?.name||'Agent',
   roleAvatar:role?.avatar??null,
   permissionMode:x.settings?.permissionMode??role?.permissionMode??null,
   title:x.title,
   subtopic:x.subtopic??null,
   branch,
   directory:x.directory??null,
   status:x.status==='archived'?'archived':'active',
   turnCount:0,
   updatedAt:x.updatedAt
  }
 })
}
function defaultPeerSelection(peers:any[]):string[]{
 const archived=peers.filter(p=>p.status==='archived').map(p=>p.chatId)
 return archived.length?archived:peers.map(p=>p.chatId)
}
export function RestoreBranch({rows=[],branch,project,subtopic}:any){
 const app=useApp()
 const [peers,setPeers]=useState<any[]>(()=>mapFallbackPeers(app,rows,branch))
 const [worktreeExists,setWorktreeExists]=useState<boolean|undefined>(undefined)
 const [chosen,choose]=useState<string[]>(()=>defaultPeerSelection(mapFallbackPeers(app,rows,branch)))
 const [loading,setLoading]=useState(Boolean(project&&branch))
 const [busy,setBusy]=useState(false)
 const touched=useRef(false)
 useEffect(()=>{
  if(!project||!branch)return
  let live=true
  setLoading(true)
  const qs='?project='+encodeURIComponent(project)+'&branch='+encodeURIComponent(branch)+(subtopic?'&subtopic='+encodeURIComponent(subtopic):'')
  api('cli/worktrees/peers'+qs).then(res=>{
   if(!live)return
   if(typeof res?.worktreeExists==='boolean')setWorktreeExists(res.worktreeExists)
   if(Array.isArray(res?.peers)&&res.peers.length){
    setPeers(res.peers)
    if(!touched.current)choose(defaultPeerSelection(res.peers))
   }
  }).catch(()=>{}).finally(()=>{if(live)setLoading(false)})
  return ()=>{live=false}
 },[project,branch,subtopic])
 const all=peers.length>0&&chosen.length===peers.length
 async function recall(targetIds:string[]){
  if(!targetIds.length)return
  setBusy(true)
  try{
   const res=await api('cli/worktrees/recall-branch',{
    project,
    branch,
    ...(subtopic?{subtopic}:{}),
    chatIds:targetIds
   })
   const recalledIds:string[]=Array.isArray(res?.recalledChatIds)?res.recalledChatIds:targetIds
   for(const cid of recalledIds)localStorage.removeItem(branchKey({chatId:cid}))
   if(res?.worktreePath){
    syncDirGit(res.worktreePath,{git:{branch,repoRoot:project,isWorktree:true}})
   }
   await app.refresh()
   notice(res?.rehydrated?'已重挂分支 Worktree 并捞回 '+recalledIds.length+' 个智能体会话':'已捞回 '+recalledIds.length+' 个智能体会话')
   const primary=res?.primaryChatId||recalledIds[0]
   app.close()
   if(primary)app.go('chats/'+primary)
  }finally{setBusy(false)}
 }
 return <Modal title="捞回分支与智能体" close={app.close} sub={branch}>
  {worktreeExists===false&&<p className="peerRecallHint">临时 Worktree 目录已回收，捞回时将自动按原本地 Git 分支重挂并保留全部对话记忆。</p>}
  {loading&&!peers.length?<Empty>正在加载分支对等会话…</Empty>:peers.length===0?<Empty>该分支暂无可捞回的智能体会话</Empty>:<>
  <label className="line"><input type="checkbox" checked={all} onChange={()=>{touched.current=true;choose(all?[]:peers.map(x=>x.chatId))}}/>整个分支全部会话 · {peers.length} 个会话</label>
  <div className="choiceList peerRecallList">{peers.map(peer=>{
   const role=by(app.roles||[],'roleId',peer.roleId)
   const avatarRole=role??{name:peer.roleName,avatar:peer.roleAvatar}
   const badge=roleTypeLabel(peer,role)
   return <div key={peer.chatId} className="choiceRow peerRecallRow">
    <label className="peerPick grow line">
     <input type="checkbox" checked={chosen.includes(peer.chatId)} onChange={e=>{touched.current=true;choose(e.target.checked?[...chosen,peer.chatId]:chosen.filter(id=>id!==peer.chatId))}}/>
     <Avatar role={avatarRole}/>
     <span className="grow peerMeta">
      <span className="line wrap peerHead"><strong className="cut">{peer.roleName||role?.name||'Agent'}</strong><span className="peerBadge">{badge}</span>{peer.status==='active'&&<span className="peerState">活跃</span>}</span>
      <span className="cut peerTitle" title={peer.title}>{peer.title}</span>
     </span>
    </label>
    <small className="peerDate">{date(peer.updatedAt)}</small>
    <button type="button" className="peerOneBtn" disabled={busy} onClick={()=>run(()=>recall([peer.chatId]))}>单独捞回</button>
   </div>
  })}</div></>}
  <ModalFoot close={app.close}><button type="button" className="primary" disabled={busy||!chosen.length} onClick={()=>run(()=>recall(chosen))}>{busy?'捞回中…':all?'捞回整个分支':'捞回所选 ('+chosen.length+')'}</button></ModalFoot>
 </Modal>
}
function ReviewCollapse({rows:items,render}:any){
 const app=useApp()
 const [open,setOpen]=useState(()=>items.some((c:any)=>c.chatId===app.current?.chatId))
 return <div className="reviewCollapse">
  <button type="button" className="reviewToggle grow" aria-expanded={open} onClick={()=>setOpen((v:boolean)=>!v)}>
   {open?<ChevronDown/>:<ChevronRight/>}<ShieldCheck/><span className="cut grow">已归档/已完成审查记录 ({items.length})</span>
  </button>
  {open&&<div className="reviewList">{render(items)}</div>}
 </div>
}
function Group({rows,name,add,level,icon,children,branchRows,foldKey,fold,onToggleFold,onFoldInactive,emptyProject}:any){
 const app=useApp(),[edit,E]=useState(false)
 const branches=level==='sub'?[...new Set<string>(rows.map(x=>topics(app,x).branch).filter(Boolean))]:[]
 const branch=branches.join(' · ')
 const singleBranch=branches.length===1?branches[0]:''
 const scope=level==='main'?'topic':'subtopic'
 const custom=level!=='fixed'&&rows.some(x=>x[scope])
 const canRename=level!=='fixed'&&!emptyProject&&rows.some(x=>Boolean(x?.chatId))
 async function update(v){
   const from=rows[0][scope]??null
   await api('chats/topics/rename',{scope,includeArchived:rows[0].status==='archived',projectDirectory:topics(app,rows[0]).path||null,chatIds:rows.map(x=>x.chatId),fromValue:rows.every(c=>(c[scope]??null)===from)?from:undefined,toValue:v||null})
   await app.refresh()
   E(false)
 }
 const project=topics(app,rows[0]).path
 const archived=rows[0].status==='archived'
 const canMove=Boolean(branchRows?.length&&singleBranch&&singleBranch!=='main'&&project)
 const customSub=level==='sub'&&name&&name!==singleBranch?name:undefined
 const hasArchivedOnBranch=canMove&&!archived&&(app.chats||[]).some(x=>x.status==='archived'&&topics(app,x).branch===singleBranch&&topics(app,x).path===project)
 const restore=()=>app.pop(<RestoreBranch branch={singleBranch} project={project} subtopic={customSub} rows={branchRows}/>)
 const menu=contextMenu([
  canRename&&[Pencil,level==='main'?'重命名主话题':'重命名子话题',()=>E(true)],
  canRename&&custom&&[RotateCcw,'恢复默认名称',()=>update('')],
  add&&!archived&&[Plus,'在此新建对话',add],
  level==='main'&&!archived&&onFoldInactive&&[ChevronsDownUp,'折叠全部非活跃分支',onFoldInactive],
  level!=='fixed'&&project&&[Columns3,'打开项目任务空间',()=>{app.openProject(project);app.mob(false)}],
  canMove&&(archived?[ArchiveRestore,'捞回分支与智能体…',restore,'divider']:[Archive,'归档分支…',async()=>{
   if(await askConfirm({title:'归档分支「'+singleBranch+'」？',description:'将此分支的 '+branchRows.length+' 条对话移入「已归档」；若临时托管 Worktree 目录干净且无运行中会话，将自动释放其磁盘目录（Git 分支提交与全部智能体记忆将 100% 保留，随时可捞回重挂）。若存在未提交改动，将保留目录不删。',action:'归档分支'}))
     await archiveBranchAction(app,project,singleBranch,branchRows,customSub)
  },'divider']),
  hasArchivedOnBranch&&[ArchiveRestore,'捞回分支与智能体…',restore]
 ])
 return <section className={'branchGroup '+level}><div className="groupHead line" {...(!edit&&menu)}>
 {edit?<Edit value={name} cancel={()=>E(false)} save={update}/>:<>
 <button type="button" className="grow" aria-expanded={!fold} onClick={()=>onToggleFold(foldKey)}>{fold?<ChevronRight/>:<ChevronDown/>}{icon}<span className="branchLabel grow"><span className="cut" title={name}>{name}</span>{branch&&branch!==name&&<code title={branch} className="cut actual">{branch}</code>}</span>{!emptyProject&&level!=='sub'&&<small>{rows.length}</small>}</button>
 {archived&&canMove?<Icon i={ArchiveRestore} label="捞回分支与智能体" doIt={restore}/>:!archived&&add&&<Icon i={Plus} label={'在 '+name+' 新建'} doIt={add}/>}</>}
 </div>
 {!fold&&children}</section>
}
function ChatRow({c}:any){
 const app=useApp(),[edit,E]=useState(''),[peek,P]=useState(false),t=c.todoSummary
 const launch=()=>{
  if(app.navFrame){
   if(app.navFrame.path==='chats/'+c.chatId){app.mob(false);return}
   app.go('chats/'+c.chatId);return
  }
  if(app.project||app.current!==c)app.go('chats/'+c.chatId);else app.mob(false)
 }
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
 const fed=app.federation,federated=Boolean(fed?.isFederated)
 const [effectiveView,setEffectiveView]=useFederatedChatView(federated,view,setView)
 const activeScopeMachineId=fed?.activeScopeMachineId||fed?.selfMachine?.machineId||''
 const outOfRange=Boolean(federated&&activeScopeMachineId&&!isMachineInRange(fed,'chats',activeScopeMachineId))
 const [arch,A]=useState(false),[size,W]=saved('tree-width',292)
 const [folded,setFolded]=useState<Record<string,boolean>>(readFoldedGroups)
 const toggleFold=useCallback((fk:string)=>{
  setFolded(prev=>{
   const next={...prev}
   if(next[fk])delete next[fk];else next[fk]=true
   writeFoldedGroups(next)
   return next
  })
 },[])
 const foldMany=useCallback((keys:string[])=>{
  if(!keys.length)return
  setFolded(prev=>{
   const next={...prev}
   for(const fk of keys)next[fk]=true
   writeFoldedGroups(next)
   return next
  })
 },[])
 const rows=cs=>cs.map(c=><ChatRow key={c.chatId} c={c}/>)
 const renderSubRows=(xs:any[])=>{
  const settledReviews=xs.filter(c=>isSettledReviewChat(app,c))
  if(settledReviews.length<2)return rows(xs)
  const reviewIds=new Set(settledReviews.map(c=>c.chatId))
  return <>{rows(xs.filter(c=>!reviewIds.has(c.chatId)))}<ReviewCollapse rows={settledReviews} render={rows}/></>
 }
 const quickChatFilter=Boolean(fed?.rangeFilters?.chats?.quickActive)
 const unreadList=Array.isArray(app.unread)?app.unread:[]
 const chatNeedsAction=(c:any)=>c?.status!=='archived'&&Boolean(c?.queuePaused||c?.needsAttention||c?.unread||unreadList.includes(c?.chatId)||c?.currentExecutionState==='waiting'||c?.currentExecutionState==='failed')
 const baseAll=chats.filter(c=>(c.status==='archived')===arch)
 const all=outOfRange
  ?[]
  :federated&&quickChatFilter
   ?baseAll.filter(chatNeedsAction)
   :baseAll
 const pins=arch?[]:all.filter(c=>c.pinnedAt),rest=all.filter(c=>!c.pinnedAt)
 const group=(cs,fn,render)=>[...new Set<string>(cs.map(fn))].map(k=>render(k,cs.filter(c=>fn(c)===k)))
 function create(cs){const first=cs[0],tag={main:first.topic,sub:first.subtopic,branch:topics(app,first).branch};fresh(first.roleId,first.directory,{tag})}
 const renderWorkspaceGroups=(extraProjects:readonly PanoramaProject[]=[])=>{
  const entries=group(all,c=>JSON.stringify([topics(app,c).path,topics(app,c).main]),(key,cs)=>{
   const {main:name,path}=topics(app,cs[0])
   const visible=cs.filter(c=>arch||!c.pinnedAt).sort((a,b)=>Number(topics(app,b).branch==='main')-Number(topics(app,a).branch==='main'))
   if(!visible.length&&(!path||arch))return null
   const scopePrefix=arch?'arch:':''
   const mainFoldKey=scopePrefix+'main:'+key
   const subEntries=group(visible,c=>JSON.stringify([topics(app,c).branch,topics(app,c).sub]),(subKey,xs)=>{
    const {sub,branch}=topics(app,xs[0])
    const subFoldKey=scopePrefix+'sub:'+JSON.stringify([path,branch||'',sub])
    return {subKey,xs,sub,branch,subFoldKey}
   })
   const inactiveSubKeys=arch?[]:subEntries.filter(e=>e.sub&&e.branch&&e.branch!=='main'&&!e.xs.some(c=>isChatRunning(app,c))).map(e=>e.subFoldKey)
   return (
   <Group key={key} rows={cs} level="main" name={name} foldKey={mainFoldKey} fold={Boolean(folded[mainFoldKey])} onToggleFold={toggleFold} onFoldInactive={inactiveSubKeys.length?()=>foldMany(inactiveSubKeys):undefined} icon={cs[0].directory?<Folder/>:<MessagesSquare/>} add={()=>fresh(undefined,cs[0].directory,{tag:{main:cs[0].topic}})}>
   {path&&!arch&&(typeof app.renderProjectNav==='function'?app.renderProjectNav(path):<FallbackProjectNav path={path}/>)}
   {subEntries.map(({subKey,xs,sub,branch,subFoldKey})=>{
    if(!sub)return rows(xs)
    return <Group level="sub" key={subKey} rows={xs} name={sub}
     foldKey={subFoldKey} fold={Boolean(folded[subFoldKey])} onToggleFold={toggleFold}
     branchRows={cs.filter(x=>topics(app,x).branch===branch)}
     icon={xs.some(x=>topics(app,x).linked)?<Waypoints/>:<GitBranch/>} add={()=>create(xs)}>{renderSubRows(xs)}</Group>
   })}
   </Group>)})
  const coveredPaths=new Set<string>()
  for(const c of all){
   const p=canonWorkspacePath(topics(app,c).path)
   if(p)coveredPaths.add(p)
   if(c?.directory)coveredPaths.add(canonWorkspacePath(c.directory))
  }
  const extraEntries=!arch?extraProjects
   .filter(p=>{
    const dir=p.directory?canonWorkspacePath(p.directory):''
    return !coveredPaths.has(canonWorkspacePath(p.projectKey))&&(!dir||!coveredPaths.has(dir))&&(!quickChatFilter||Number(p.needsMeCount||0)>0)
   })
   .map(p=>{
    const projectPath=p.directory||p.projectKey
    const mainFoldKey='main:'+JSON.stringify([projectPath,p.displayName])
    return <Group key={'extra:'+p.projectKey} rows={[{directory:projectPath,topic:p.displayName,status:'active'}]} level="main" name={p.displayName} foldKey={mainFoldKey} fold={Boolean(folded[mainFoldKey])} onToggleFold={toggleFold} icon={<Folder/>} add={()=>fresh(undefined,projectPath,{tag:{main:p.displayName}})} emptyProject>{typeof app.renderProjectNav==='function'?app.renderProjectNav(p.projectKey):<FallbackProjectNav path={p.projectKey}/>}</Group>
   }):[]
  const rendered=[...entries,...extraEntries].filter(Boolean)
  return rendered.length>0?<>{rendered}</>:null
 }
 const viewOptions=federated
  ?[{key:2,text:'按机器',I:Server},{key:0,text:'按工作区',I:Folders},{key:1,text:'最近活跃的 Agent',I:Clock3}]
  :[{key:1,text:'最近活跃的 Agent',I:Clock3},{key:0,text:'按工作区',I:Folders}]
 return <aside className="side" style={{width:size}}>
 <header className="line"><strong className="grow">SIDERA</strong>
 <Pop width={218} button={<button className="icon mode" aria-label="显示方式" title="显示方式"><ListFilter/></button>}>{close=><div className="viewMenu">
 <small>显示方式</small>
 {viewOptions.map(({key,text,I})=>
  <button key={key} aria-pressed={effectiveView===key} onClick={()=>{setEffectiveView(key);close()}}><I/><span className="grow">{text}</span>{effectiveView===key&&<Check/>}</button>)}
 </div>}</Pop>
 <Icon i={PanelLeft} label="收起侧栏" doIt={()=>{side(false);mob(false)}}/></header>
 <MachineRangeFilter section="chats"/>
 <div className="line launch"><button className="grow" onClick={command}><Search/><span className="grow">搜索对话</span><kbd>⌘ K</kbd></button><Icon i={SquarePen} label="新建对话" doIt={()=>fresh()}/></div>

 <div className="scroll grow outline">
 {outOfRange&&<div className="fedOutOfRange line" role="status"><span className="grow">当前实例不在筛选内</span><button type="button" className="border" onClick={()=>fed?.locateMachineInFilter('chats',activeScopeMachineId)}>定位</button></div>}
 {federated&&effectiveView===2?<MachineChatGroups archived={arch} renderActiveMachineBody={m=>renderWorkspaceGroups(m.projects)}/>:<>
 {pins.length>0&&<Group rows={pins} level="fixed" name="置顶" icon={<Pin/>} foldKey="fixed:pins" fold={Boolean(folded['fixed:pins'])} onToggleFold={toggleFold}>{rows(pins)}</Group>}
 {effectiveView===1&&!arch?<><small className="recentLabel">最近活跃</small>{rows(rest)}</>:renderWorkspaceGroups()}
 </>}
 {!(federated&&effectiveView===2)&&!all.length&&<Empty>暂无{arch?'归档':''}对话</Empty>}
 </div>
 <footer className="line"><button className="grow" onClick={()=>A(!arch)}><Archive/>{arch?'返回对话':'已归档'}</button>

 </footer>
 <div className="resize left" onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)} onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))W(Math.min(425,Math.max(244,e.clientX-e.currentTarget.parentElement!.getBoundingClientRect().left)))}}/></aside>
}
export function Chat(){
 const app=useApp(),{current:c,sidebar,mobile,seed}=app,[running,R]=useState('')
 const {data:summaries=[]}=useGet('task-space/summaries',app.pulse)
 const chatsSig=(app.chats||[]).map((x:any)=>x.chatId+':'+x.status).join(',')
 const [peerBindings,setPeerBindings]=useState<Record<string,any>>({})
 useEffect(()=>{
  let live=true
  api('cli/worktrees/peer-bindings').then(res=>{
   if(!live)return
   const next=res?.bindings&&typeof res.bindings==='object'?res.bindings:undefined
   setPeerBindings(prev=>next??(Object.keys(prev).length?{}:prev))
  }).catch(()=>{})
  return ()=>{live=false}
 },[app.pulse,chatsSig])
 useEffect(()=>{
  for(const chat of app.chats||[])syncDirGit(chat.directory,app.work?.[chat.chatId])
 },[app.chats,app.work])
 async function tag([chat],patch){
   await api('chats/'+chat.chatId,{expectedRevision:chat.revision,topic:patch.main||null,subtopic:patch.sub||null},'PATCH')
   await app.refresh()
 }
  return <ctx.Provider value={{...app,summaries,peerBindings,tag,running,R}}>{(sidebar||mobile)&&<Side/>}<div className="chatHost" hidden={!!app.project}><Conversation key={c?.chatId||JSON.stringify(seed)}/></div>{app.project&&(typeof app.renderTaskSpace==='function'?app.renderTaskSpace(app.project):null)}</ctx.Provider>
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
    isChatDetail = Boolean(app.key) && !app.project,
    w = work[k],
    [edit,E]=useState('');
  const nav=app.nav as any;
  const navFrame=app.navFrame;
  const [drawer, setDrawerState] = useState<any>(),
    [data, set] = useState<any>({
      records: [],
      inputs: []
    }),
    [tick, reload] = useState(0),
    [bottom, B] = useState(false),
    [draft, write] = useState(seed.text || sessionStorage.getItem('draft' + (k || 'new')) || ''),
    [dir, dirSet] = useState(c?.directory || seed.directory || '');
  const navSnapshot=()=>nav?.snapshot?.(navFrame?.entryId)??{};
  const frameTarget=(f:any)=>({path:f.path,section:'chats',layer:f.layer,projectPath:f.projectPath,machineId:f.machineId,...(f.demandId?{demandId:f.demandId}:{}),...(f.taskId?{taskId:f.taskId}:{}),...(f.pane?{pane:f.pane}:{})});
  function closeWorkspace(){
    if(!nav){setDrawerState(undefined);return}
    const currentFrame=navFrame;
    if(!currentFrame){setDrawerState(undefined);return}
    let cur:any=currentFrame,target:any=null;
    for(let guard=0;cur&&guard<24;guard++){
      if(cur.layer!=='workspaceList'&&cur.layer!=='preview'){target=cur;break}
      cur=cur.parentEntryId?nav.getFrame?.(cur.parentEntryId):null;
    }
    if(target){nav.dismiss(frameTarget(target))}
    else if(currentFrame.path.startsWith('chats/')&&currentFrame.path!=='chats/new'){
      nav.dismiss({path:currentFrame.path,section:'chats',layer:'object',projectPath:currentFrame.projectPath,machineId:currentFrame.machineId});
    }else{
      nav.dismiss({path:'chats',section:'chats',layer:'list',projectPath:currentFrame.projectPath,machineId:currentFrame.machineId});
    }
    setDrawerState(undefined);
  }
  function open(patch:any){
    if(!nav){setDrawerState(patch===null?undefined:patch);return}
    if(patch===null){closeWorkspace();return}
    const currentFrame=navFrame;
    if(!currentFrame||currentFrame.section!=='chats'){setDrawerState(patch);return}
    if(currentFrame.layer==='workspaceList'){
      setDrawerState(patch);
      nav.patchSnapshot?.({drawer:patch},currentFrame.entryId);
      return;
    }
    if(currentFrame.layer==='preview'){
      if(typeof patch.tab==='number'&&patch.file===undefined){
        const isSubTab=patch.tab===2&&drawer?.tab===2;
        if(!isSubTab){
          const clean:any={tab:patch.tab,...(patch.exec!==undefined?{exec:patch.exec}:{})};
          let listFrame:any=null;
          let cur:any=currentFrame;
          for(let guard=0;cur&&guard<24;guard++){
            if(cur.layer==='workspaceList'){listFrame=cur;break}
            cur=cur.parentEntryId?nav.getFrame?.(cur.parentEntryId):null;
          }
          if(listFrame){
            nav.patchSnapshot?.({drawer:clean},listFrame.entryId);
            setDrawerState(clean);
            nav.jump(frameTarget(listFrame));
          }else{
            setDrawerState(clean);
            nav.enter({path:currentFrame.path,section:'chats',layer:'workspaceList',projectPath:currentFrame.projectPath,pane:'workspace',parent:true,mode:'replace',machineId:currentFrame.machineId,snapshot:{drawer:clean}});
          }
          return;
        }
        const next={...(drawer??{}),tab:2,...(patch.exec!==undefined?{exec:patch.exec}:{})};
        setDrawerState(next);
        nav.patchSnapshot?.({drawer:next},currentFrame.entryId);
        return;
      }
      const next={...(drawer??{}),...patch};
      setDrawerState(next);
      nav.patchSnapshot?.({drawer:next},currentFrame.entryId);
      return;
    }
    const next={tab:0,...patch};
    setDrawerState(next);
    nav.enter({path:currentFrame.path,section:'chats',layer:'workspaceList',projectPath:currentFrame.projectPath,pane:'workspace',parent:true,mode:'push',machineId:currentFrame.machineId,snapshot:{drawer:next}});
  }
  useEffect(()=>{
    if(!nav)return;
    if(navFrame&&(navFrame.layer==='workspaceList'||navFrame.layer==='preview')){
      const snap=nav.snapshot?.(navFrame.entryId);
      if(snap&&snap.drawer)setDrawerState(snap.drawer);
    }else if(navFrame){
      setDrawerState(undefined);
    }
  },[navFrame?.entryId]);
  const openDiffFile=(file:string,source:'tree'|'git'|'chat'|'diff'='tree',exec?:string,replace=false)=>{
    if(!nav){
      open(source==='git'?{tab:2,file}:{tab:2,file});
      return;
    }
    const currentFrame=navFrame;
    if(!currentFrame||currentFrame.section!=='chats')return;
    const next:any={tab:2,file,from:source,...(exec!==undefined?{exec}:{})};
    if(currentFrame.layer==='workspaceList'){
      const parentTab=source==='git'?1:0;
      if(source==='git')nav.patchSnapshot?.({drawer:{...(drawer??{}),tab:1}},currentFrame.entryId);
      else nav.patchSnapshot?.({drawer:{...(drawer??{}),tab:0}},currentFrame.entryId);
      setDrawerState(next);
      nav.enter({path:currentFrame.path,section:'chats',layer:'preview',projectPath:currentFrame.projectPath,pane:'diff',parent:true,mode:'push',machineId:currentFrame.machineId,snapshot:{drawer:next}});
      return;
    }
    if(currentFrame.layer==='preview'){
      const same=drawer&&drawer.tab===2&&drawer.file===file&&drawer.exec===exec&&drawer.from===source;
      setDrawerState(next);
      if(replace){
        nav.patchSnapshot?.({drawer:next},currentFrame.entryId);
        nav.replace({path:currentFrame.path,section:'chats',layer:'preview',projectPath:currentFrame.projectPath,pane:'diff',parent:true,machineId:currentFrame.machineId,snapshot:{drawer:next}});
      }else if(same){
        nav.patchSnapshot?.({drawer:next},currentFrame.entryId);
      }else{
        nav.enter({path:currentFrame.path,section:'chats',layer:'preview',projectPath:currentFrame.projectPath,pane:'diff',parent:true,mode:'push',machineId:currentFrame.machineId,snapshot:{drawer:next}});
      }
      return;
    }
    setDrawerState(next);
    nav.enter({path:currentFrame.path,section:'chats',layer:'preview',projectPath:currentFrame.projectPath,pane:'diff',parent:true,mode:'push',machineId:currentFrame.machineId,snapshot:{drawer:next}});
  };
  const backToTreeDir=(prefix?:string)=>{
    const currentFrame=navFrame;
    if(!nav||!currentFrame){
      open({tab:0});
      return;
    }
    let cur:any=currentFrame,ws:any=null;
    for(let guard=0;cur&&guard<24;guard++){
      if(cur.layer==='workspaceList'){ws=cur;break}
      cur=cur.parentEntryId?nav.getFrame?.(cur.parentEntryId):null;
    }
    if(ws){
      
      nav.jump({path:ws.path,section:'chats',layer:'workspaceList',projectPath:ws.projectPath,pane:ws.pane,machineId:ws.machineId});
      return;
    }
    // direct preview from chat: open workspace list tab 0
    nav.enter({path:currentFrame.path,section:'chats',layer:'workspaceList',projectPath:currentFrame.projectPath,pane:'workspace',parent:true,mode:'replace',machineId:currentFrame.machineId,snapshot:{drawer:{tab:0,...(prefix?{expandDir:prefix}:{})}}});
    setDrawerState({tab:0,...(prefix?{expandDir:prefix}:{})});
  };
  const [attach,setAttach]=useState<string[]>(()=>JSON.parse(sessionStorage.getItem('refs:'+k+':'+dir)||'[]'))
  useEffect(()=>{sessionStorage.setItem('refs:'+k+':'+dir,JSON.stringify(attach))},[attach,dir,k])
  const scroll = useRef<HTMLDivElement>(null),
    initial = useRef(true);
  useEffect(() => {
    sessionStorage.setItem('draft' + (k || 'new'), draft);
  }, [draft]);
  const catchUpRef=useRef<(includeRecords?:boolean,silent?:boolean,resetRetry?:boolean)=>Promise<void>>(async()=>undefined)
  const cursorRef=useRef(0)
  const skippedInputsRef=useRef(false)
  const lastSseAtRef=useRef(Date.now())
  const hiddenAtRef=useRef(typeof document!=='undefined'&&document.visibilityState==='hidden'?Date.now():0)
  const sourceRef=useRef<EventSource|null>(null)
  const activeChatRef=useRef<string|undefined>(k)
  activeChatRef.current=k
  const [streamReady,setStreamReady]=useState(false)
  const [streamEpoch,setStreamEpoch]=useState(0)
  const pageVisible=usePageVisible()
  const isOfflineSnapshot=Boolean(app.federation?.isOfflineSnapshot)
  const activeScopeKey=app.federation?.activeScopeKey??'self'
  const offlineRef=useRef(isOfflineSnapshot)
  offlineRef.current=isOfflineSnapshot
  useEffect(()=>{
    if(!k)return
    setStreamReady(false)
    cursorRef.current=0
    lastSseAtRef.current=Date.now()
    skippedInputsRef.current=false
    let live=true,frame=0,cursor=0
    let catchingUp=false,dirty=false,dirtyRecords=false,ready=false
    let inputsRetryCount=0,inputsRetryTimer:number|undefined
    let pending:any[]=[],nextInputs:any[]|undefined
    function clearInputsRetry(){
      if(inputsRetryTimer!==undefined){
        clearTimeout(inputsRetryTimer)
        inputsRetryTimer=undefined
      }
    }
    function scheduleInputsRetry(){
      if(!live||offlineRef.current)return
      if(inputsRetryCount>=INPUTS_RETRY_DELAYS_MS.length)return
      clearInputsRetry()
      if(typeof document!=='undefined'&&(document.visibilityState==='hidden'||document.hidden))return
      const delay=INPUTS_RETRY_DELAYS_MS[inputsRetryCount]!
      inputsRetryCount+=1
      const retryRecords=dirtyRecords
      inputsRetryTimer=window.setTimeout(()=>{
        inputsRetryTimer=undefined
        if(!live||offlineRef.current)return
        if(typeof document!=='undefined'&&(document.visibilityState==='hidden'||document.hidden))return
        void triggerCatchUp(retryRecords,true,false)
      },delay)
    }
    async function inputs(){
      if(offlineRef.current){skippedInputsRef.current=true;return []}
      const rows:any[]=[]
      let page:any[]
      try{
        do{
          page=await api(p+'/inputs?limit=200&afterOrder='+(rows.at(-1)?.queueOrder||0))
          rows.push(...page)
        }while(live&&page.length===200)
        skippedInputsRef.current=false
      }catch(err:any){
        if(err?.status===503&&err?.code==='machine_offline_readonly'){skippedInputsRef.current=true;return []}
        throw err
      }
      return rows
    }
    async function recordsPage(afterSeq:number){
      if(offlineRef.current){skippedInputsRef.current=true;return undefined}
      try{
        return await api(p+'/records?after='+afterSeq+'&limit=200')
      }catch(err:any){
        if(err?.status===503&&err?.code==='machine_offline_readonly'){skippedInputsRef.current=true;return undefined}
        throw err
      }
    }
    // Keep the buffer local to this subscription. A late frame cannot cross chats.
    function schedule(){
      if(!live||frame)return
      frame=requestAnimationFrame(()=>{
        frame=0
        const batch=pending,rows=nextInputs
        pending=[];nextInputs=undefined
        set(prev=>{
          const nextRecords=mergeRecords(prev.records,batch)
          const nextReconciled=reconcileInputsWithRecords(rows??prev.inputs,nextRecords)
          if(nextRecords===prev.records&&nextReconciled===prev.inputs)return prev
          return {records:nextRecords,inputs:nextReconciled}
        })
      })
    }
    async function runCatchUp(includeRecords=true){
      if(!live||offlineRef.current)return
      dirty=true
      dirtyRecords=dirtyRecords||includeRecords
      if(catchingUp||!ready)return
      catchingUp=true
      try{
        while(live&&dirty){
          const wantRecords=dirtyRecords
          dirty=false
          dirtyRecords=false
          if(offlineRef.current)return
          if(wantRecords){
            let page:any
            do{
              const afterSeq=cursorRef.current
              page=await recordsPage(afterSeq)
              if(!live||!page)return
              const freshRecords=Array.isArray(page.records)?page.records.filter((r:any)=>typeof r?.sequence==='number'&&r.sequence>cursorRef.current):[]
              if(freshRecords.length){
                const maxFresh=freshRecords.reduce((max:number,r:any)=>Math.max(max,r.sequence),cursorRef.current)
                cursorRef.current=Math.max(cursorRef.current,maxFresh)
                pending.push(...freshRecords)
                lastSseAtRef.current=Date.now()
                schedule()
              }
              if(typeof page.nextSequence==='number'&&page.nextSequence>cursorRef.current){
                cursorRef.current=page.nextSequence
              }
              if(!page.hasMore||typeof page.nextSequence!=='number'||page.nextSequence<=afterSeq)break
            }while(live)
          }
          try{
            nextInputs=await inputs()
          }catch(err){
            if(live&&!offlineRef.current)scheduleInputsRetry()
            throw err
          }
          if(!live)return
          inputsRetryCount=0
          clearInputsRetry()
          schedule()
        }
      }finally{
        catchingUp=false
        if(live&&pending.length)schedule()
      }
    }
    const triggerCatchUp=(includeRecords=true,silent=true,resetRetry=false)=>{
      if(resetRetry){
        inputsRetryCount=0
        clearInputsRetry()
      }
      const task=runCatchUp(includeRecords)
      return silent?task.catch(()=>undefined):run(()=>task)
    }
    catchUpRef.current=triggerCatchUp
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
      cursorRef.current=cursor
      lastSseAtRef.current=Date.now()
      ready=true
      schedule()
      if(dirty)void triggerCatchUp(dirtyRecords,true,false)
      setStreamReady(true)
    })
    return ()=>{
      live=false
      clearInputsRetry()
      cancelAnimationFrame(frame)
      catchUpRef.current=async()=>undefined
    }
  },[k])
  useEffect(()=>{
    if(!k||!streamReady||isOfflineSnapshot){
      sourceRef.current=null
      return
    }
    let live=true,frame=0,pending:any[]=[]
    let openedOnce=false,needsCatchUpOnOpen=false
    function flush(){
      if(!live||frame)return
      frame=requestAnimationFrame(()=>{
        frame=0
        const batch=pending
        pending=[]
        if(batch.length)set(prev=>{
          const nextRecords=mergeRecords(prev.records,batch)
          const nextInputs=reconcileInputsWithRecords(prev.inputs,nextRecords)
          if(nextRecords===prev.records&&nextInputs===prev.inputs)return prev
          return {...prev,records:nextRecords,inputs:nextInputs}
        })
      })
    }
    // The server replays the gap and honors Last-Event-ID on reconnect.
    const source=new EventSource(apiUrl(p+'/events?after='+cursorRef.current))
    sourceRef.current=source
    lastSseAtRef.current=Date.now()
    if(skippedInputsRef.current){skippedInputsRef.current=false;void catchUpRef.current(false,true)}
    source.onopen=()=>{
      if(!live)return
      lastSseAtRef.current=Date.now()
      if(openedOnce||needsCatchUpOnOpen)void catchUpRef.current(true,true)
      openedOnce=true
      needsCatchUpOnOpen=false
    }
    source.onerror=()=>{
      if(!live)return
      needsCatchUpOnOpen=true
    }
    source.onmessage=e=>{
      if(!live)return
      lastSseAtRef.current=Date.now()
      const record=JSON.parse(e.data)
      if(record.sequence<=cursorRef.current)return
      cursorRef.current=record.sequence
      pending.push(record)
      flush()
      if(record.kind.startsWith('input.')||record.kind==='terminal'||record.kind==='queue.paused'||record.kind==='queue.resumed')void catchUpRef.current(false,true)
      if(record.kind==='terminal'||record.kind==='input.rejected'||record.kind==='input.unknown'||record.kind==='queue.paused'||record.kind==='queue.resumed')run(app.refreshChats??refresh)
    }
    return ()=>{
      live=false
      if(sourceRef.current===source)sourceRef.current=null
      source.close()
      cancelAnimationFrame(frame)
      if(pending.length&&activeChatRef.current===k){
        const leftover=pending
        pending=[]
        set(prev=>{
          const nextRecords=mergeRecords(prev.records,leftover)
          const nextInputs=reconcileInputsWithRecords(prev.inputs,nextRecords)
          if(nextRecords===prev.records&&nextInputs===prev.inputs)return prev
          return {...prev,records:nextRecords,inputs:nextInputs}
        })
      }
    }
  },[k,streamReady,isOfflineSnapshot,activeScopeKey,streamEpoch])
  useEffect(()=>{
    if(!k)return
    hiddenAtRef.current=typeof document!=='undefined'&&document.visibilityState==='hidden'?Date.now():0
    const handleResume=(isOnlineEvent:boolean)=>{
      if(offlineRef.current)return
      const wasHiddenMs=hiddenAtRef.current?Date.now()-hiddenAtRef.current:0
      if(!isOnlineEvent)hiddenAtRef.current=0
      void catchUpRef.current(true,true,true)
      const closedState=typeof EventSource!=='undefined'&&typeof EventSource.CLOSED==='number'?EventSource.CLOSED:2
      const isClosed=sourceRef.current?.readyState===closedState
      if(isOnlineEvent||wasHiddenMs>=4_000||isClosed)setStreamEpoch(n=>n+1)
    }
    const onVisibilityChange=()=>{
      if(document.visibilityState==='hidden'){
        hiddenAtRef.current=Date.now()
        return
      }
      handleResume(false)
    }
    const onOnline=()=>{
      if(typeof document!=='undefined'&&document.visibilityState==='hidden')return
      handleResume(true)
    }
    document.addEventListener('visibilitychange',onVisibilityChange)
    window.addEventListener('online',onOnline)
    return()=>{
      document.removeEventListener('visibilitychange',onVisibilityChange)
      window.removeEventListener('online',onOnline)
    }
  },[k])
  const hasActiveInput=Boolean(k&&data.inputs.some((x:any)=>ACTIVE_RUN_STATUSES.includes(x.status)))
  useEffect(()=>{
    if(!k||!streamReady||!hasActiveInput||!pageVisible||isOfflineSnapshot)return
    const timer=window.setInterval(()=>{
      if(offlineRef.current)return
      if(typeof document!=='undefined'&&(document.visibilityState==='hidden'||document.hidden))return
      if(Date.now()-lastSseAtRef.current>=2_200)void catchUpRef.current(true,true)
    },2_500)
    return()=>clearInterval(timer)
  },[k,streamReady,hasActiveInput,pageVisible,isOfflineSnapshot])
  const prevTickRef=useRef(tick)
  const prevChatPulseRef=useRef(app.chatPulse)
  useEffect(()=>{
    const tickChanged=prevTickRef.current!==tick
    const pulseChanged=prevChatPulseRef.current!==app.chatPulse
    prevTickRef.current=tick
    prevChatPulseRef.current=app.chatPulse
    if(tickChanged)void catchUpRef.current(true,true)
    else if(pulseChanged)void catchUpRef.current(Date.now()-lastSseAtRef.current>=1_000,true)
  },[tick,app.chatPulse])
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
  const preview = useCallback((file, line?,end?) => {
    const relative=dir&&file.startsWith(dir+'/')?file.slice(dir.length+1):file;
    if(!nav){open({tab:0,file:relative,end,line});return}
    const currentFrame=navFrame;
    if(!currentFrame||currentFrame.section!=='chats')return;
    if(currentFrame.layer==='preview'){
      if(drawer&&drawer.tab===0&&drawer.file===relative){
        const next={...drawer,line,end};
        setDrawerState(next);
        nav.patchSnapshot?.({drawer:next},currentFrame.entryId);
        return;
      }
      const next:any={tab:0,file:relative,line,end,from:'markdown'};
      setDrawerState(next);
      nav.enter({path:currentFrame.path,section:'chats',layer:'preview',projectPath:currentFrame.projectPath,pane:'markdown',parent:true,mode:'push',machineId:currentFrame.machineId,snapshot:{drawer:next}});
      return;
    }
    const next:any={tab:0,file:relative,line,end,from:'tree'};
    setDrawerState(next);
    if(currentFrame.layer==='workspaceList'){
      nav.patchSnapshot?.({drawer:{...(nav.snapshot?.(currentFrame.entryId)?.drawer??{}),tab:0}},currentFrame.entryId);
    }
    nav.enter({path:currentFrame.path,section:'chats',layer:'preview',projectPath:currentFrame.projectPath,pane:'file',parent:true,mode:'push',machineId:currentFrame.machineId,snapshot:{drawer:next}});
  },[dir,nav,navFrame,drawer]);
  const last = data.records.findLast(x => x.data?.turnChangesSummary)?.executionId;
  const diff = useCallback((exec = last, file?) => {
    if(!nav){open({tab:2,exec,file});return}
    const currentFrame=navFrame;
    if(!currentFrame||currentFrame.section!=='chats')return;
    if(currentFrame.layer==='workspaceList'){
      const next:any={tab:2,file,exec,from:'diff'};
      nav.patchSnapshot?.({drawer:{...(drawer??{}),tab:2,exec}},currentFrame.entryId);
      setDrawerState(next);
      nav.enter({path:currentFrame.path,section:'chats',layer:'preview',projectPath:currentFrame.projectPath,pane:'diff',parent:true,mode:'push',machineId:currentFrame.machineId,snapshot:{drawer:next}});
      return;
    }
    if(currentFrame.layer==='preview'){
      const next:any={tab:2,exec,file,from:'diff'};
      setDrawerState(next);
      nav.patchSnapshot?.({drawer:next},currentFrame.entryId);
      return;
    }
    const next:any={tab:2,exec,file,from:'chat'};
    setDrawerState(next);
    nav.enter({path:currentFrame.path,section:'chats',layer:'preview',projectPath:currentFrame.projectPath,pane:'diff',parent:true,mode:'push',machineId:currentFrame.machineId,snapshot:{drawer:next}});
  },[last,nav,navFrame,drawer]);
  const editDir = () => pop(<Directory value={dir} change={async d => {
    if (k) {
      await api(p + '/directory', {
        operationId: id(),
        directory: d
      });
      await refresh();
      open(null);
    }
    setAttach([]);dirSet(d);
    close();
  }} />);
  const chatBack=()=>{
   const nav=app.nav as any;
   if(nav){
    nav.up({path:'chats',section:'chats',layer:'list'});
   }else{
    app.go('chats');
   }
   app.side?.(true);
  };
  const topic=topics(app,c),summary=data.records.findLast(x=>x.data?.turnChangesSummary)?.data.turnChangesSummary
 const subtasks=data.records.filter(r=>r.executionId===last&&r.kind==='tool.start'&&/agent|task|dispatch/i.test(r.data.name)).length
  return <TerminalProvider hidden={scope!==null} reveal={()=>setScope(null)}><main className="conversation">
 <header className="crumb line">{isChatDetail&&<button type="button" className="levelBack chatBack" aria-label="返回对话列表" onClick={chatBack}><ArrowLeft aria-hidden="true"/><span className="cut">返回对话列表</span></button>}{!sidebar&&<Icon label="展开侧栏" i={PanelLeft} doIt={()=>side(true)}/>}
 {c?<><button className="project" title={dir||'选择目录'} onClick={editDir}><FolderOpen/><span className="cut">{topic.main}</span></button><ChevronRight/>
 {edit?<div className="grow"><Edit value={edit} cancel={()=>E('')} save={async v=>{await rename(app,c,v);E('')}}/></div>:<button className="title grow" onClick={()=>E(c.title)} title={c.title}><b className="cut">{c.title}</b></button>}
 {topic.branch&&<button className="gitTag" title={topic.branch} onClick={()=>{setScope(null);open({tab:1})}}><GitBranch/><span className="cut">{topic.branch}</span></button>}
 {!!subtasks&&<button onClick={()=>trace(last)}>子任务 {subtasks}</button>}
 {dir&&<button className="review" aria-label="文件与变更" aria-pressed={scope===null&&!!drawer} onClick={()=>{setScope(null);open(scope===null&&drawer?null:{tab:0})}}><PanelRightOpen/><span>文件与变更</span>{!!summary?.fileCount&&<small>{summary.fileCount}</small>}</button>}
 <TerminalTrigger/>
 <button aria-label="对话轨迹" title="轨迹" className="traceToggle" aria-pressed={scope!==null} onClick={()=>setScope(scope===null?'':null)}><Activity/><span>轨迹</span></button>
 {typeof app.renderShareTrigger==='function'?app.renderShareTrigger(c):null}
 <Menu button={<button aria-label="对话菜单"><Settings2/></button>} items={actions(app,c,E,[[FolderOpen,'切换工作目录',editDir],...extras])}/></>:<b>新对话</b>}
 {isChatDetail&&<button type="button" className="chatNav" aria-label="导航" title="导航" onClick={()=>{app.side?.(true);app.mob?.(true)}}><Bars aria-hidden="true"/></button>}</header>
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
          reload: () => { void catchUpRef.current(true, false); }
        }} /></div>}
 {c?.status !== 'archived' && <Composer {...{
        data,
        draft,
        write,
        dir,
        setDir: dirSet,
        editDir,attach,setAttach,
        reload: () => reload(t => t + 1),
        bottom,
        jump
      }} />}
 <TerminalDrawer branch={topic.branch}/>
 </div></main>

 {scope===null&&k&&dir&&drawer&&(()=>{
  const isPreview=navFrame?navFrame.layer==='preview':Boolean(drawer.file);
  let trailBack:any;
  if(nav&&navFrame&&isPreview){
   const parentFrame=navFrame.parentEntryId?nav.getFrame?.(navFrame.parentEntryId):null;
   const file=drawer.file||'';
   const baseName=file.split('/').pop()||file;
   if(parentFrame&&parentFrame.layer==='preview'){
    const parentDrawer=nav.snapshot?.(parentFrame.entryId)?.drawer;
    const parentName=String(parentDrawer?.file||'').split('/').pop()||'上一预览';
    trailBack={label:parentName,ariaLabel:`返回「${parentName}」`,onClick:()=>nav.up(frameTarget(parentFrame))};
   }else if(drawer.from==='git'||drawer.from==='tree'||drawer.from==='diff'){
    const inList=Boolean(parentFrame&&parentFrame.layer==='workspaceList');
    const source=drawer.from==='git'?'git':drawer.from==='tree'?'tree':(inList?(parentFrame&&nav.snapshot?.(parentFrame.entryId)?.drawer?.tab===1?'git':'list'):'chat');
    if(source==='git'){
     trailBack={label:'Git 变更',ariaLabel:'返回 Git 变更',onClick:()=>parentFrame?nav.up(frameTarget(parentFrame)):closeWorkspace()};
    }else if(source==='tree'){
     trailBack={label:'文件树',ariaLabel:'返回文件树',onClick:()=>parentFrame?nav.up(frameTarget(parentFrame)):closeWorkspace()};
    }else if(source==='list'){
     trailBack={label:'变更对比',ariaLabel:'返回变更对比',onClick:()=>parentFrame?nav.up(frameTarget(parentFrame)):closeWorkspace()};
    }else{
     // 来自对话链接直达预览，无实际列表帧：不捏造“文件树/Git”来源
     trailBack={label:'对话',ariaLabel:'返回对话',onClick:closeWorkspace};
    }
   }else if(parentFrame&&parentFrame.layer==='workspaceList'){
    const parentTab=nav.snapshot?.(parentFrame.entryId)?.drawer?.tab;
    const isGit=parentTab===1||parentFrame.pane==='git';
    trailBack={label:isGit?'Git 变更':'变更对比',ariaLabel:isGit?'返回 Git 变更':'返回变更对比',onClick:()=>nav.up(frameTarget(parentFrame))};
   }else{
    trailBack={label:'对话',ariaLabel:'返回对话',onClick:closeWorkspace};
   }
   // adjust the restored parent tab when needed
   if(parentFrame&&parentFrame.layer==='workspaceList'&&drawer.from==='git'){
    nav.patchSnapshot?.({drawer:{...(nav.snapshot?.(parentFrame.entryId)?.drawer??{}),tab:1}},parentFrame.entryId);
   }
  }else if(nav&&navFrame){
   trailBack={label:'对话',ariaLabel:'返回对话',onClick:closeWorkspace};
  }
  return <Drawer {...{drawer,open,dir,preview,last,setAttach}} trailMode={isPreview?'preview':'root'} trailBack={trailBack} onBackToTreeDir={backToTreeDir} openDiffFile={openDiffFile}/>;
 })()}</TerminalProvider>}
