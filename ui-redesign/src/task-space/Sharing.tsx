import {useState,useEffect} from 'react'
import {Share2,ChevronDown,Plus,Send} from 'lucide-react'
import {api,base,useApp,Modal,Pick,Tabs,Field,SearchBox,matches,notice,id,useGet,Empty} from '../core'
import {Rich} from '../Stream'
import {Action,categories,options,chatOptions,roleOptions,rootOf,boardPath} from './shared'

export function ShareTrigger({chat}){
 const [open,set]=useState(false)
 return <><button title="分享对话" aria-label="分享对话" className="shareBtn" onClick={()=>set(true)}><Share2/><span>分享</span></button>
 {open&&<Sharing chat={chat} close={()=>set(false)}/>}</>
}
const shares='task-space/shares'
function Sharing({chat,close}){
 const app=useApp(),[mode,M]=useState(0),[selected,S]=useState<number[]>([]),[q,Q]=useState('')
 const [preview,P]=useState<any>(),[error,E]=useState(''),[draft,D]=useState<string>(),[note,N]=useState(''),[index,I]=useState(false)
 const [dest,T]=useState('chat'),[target,C]=useState(''),[role,R]=useState(''),[project,B]=useState(rootOf(app,chat)),[task,A]=useState('')
 const [title,U]=useState(chat.title.slice(0,160)),[category,K]=useState('feature')
 const projects=[...new Set<string>(app.chats.map(c=>rootOf(app,c)).filter(Boolean))].map(id=>({id,label:base(id),hint:id}))
 const {data,error:loadError}=useGet(dest==='task'&&project?boardPath(project):undefined,app.pulse)
 const turns=preview?.turns||[],visible=turns.filter(t=>matches(q,t.userText,t.assistantText))
 const valid=(mode?turns.length&&draft?.trim():selected.length)&&({chat:target,new:role,task:project&&task,blackboard:project,plan:project&&title.trim()})[dest]
 useEffect(()=>{
   let live=true
   if(mode?draft!==undefined:!!preview)return
   E('')
   api(shares+'/preview',{chatId:chat.chatId,generateSummary:!!mode}).then(p=>{
     if(!live)return
     P(p);if(mode)D(p.summaryDraft||'')
   }).catch(e=>{if(live){E(e.message);if(mode)D('')}})
   return ()=>{live=false}
 },[mode])
 async function send(){
   // A chat delivery inherits its destination scope, never the source project.
   const to=dest==='chat'?{targetKind:'chat',targetChatId:target}:
     dest==='new'?{targetKind:'chat',createTargetChat:{roleId:role,directory:project||undefined}}:
     dest==='blackboard'?{targetKind:'blackboard',project}:
     {targetKind:'task',project,...(dest==='task'?{taskId:task}:{createTask:{title:title.trim(),category,goalSummary:draft?.slice(0,3600)}})}
   const result=await api(shares,{...to,sourceChatId:chat.chatId,operationId:id(),...(mode?
     {mode:'summary_and_index',summaryMarkdown:draft,searchable:index}:
     {mode:'selected_turns',selectedTurnIndices:selected.slice().sort((a,b)=>a-b),summaryMarkdown:note,searchable:false})})
   close();notice(result.task?'已加入任务空间':'已分享')
   if(result.deliveredChatId)await app.refresh()
   if(dest==='plan'){app.setView(0);app.openProject(project)}
 }
 return <Modal title="分享对话" close={close} wide>
 <Tabs items={['精选片段','总结与历史']} value={mode} on={i=>{M(i);if(!i&&dest==='plan')T('chat')}}/>
 {error&&<small role="alert">{error}</small>}
 {!mode?<><div className="line"><div className="grow"><SearchBox q={q} set={Q} hint="筛选问答"/></div>
 <button onClick={()=>S(visible.slice(-3).map(t=>t.turnIndex))}>最近三轮</button>
 <button onClick={()=>S(visible.length&&visible.every(t=>selected.includes(t.turnIndex))?[]:visible.map(t=>t.turnIndex))}>{visible.length&&visible.every(t=>selected.includes(t.turnIndex))?'清空':'全选'}</button></div>
 <div className="turns scroll">{visible.map(t=><div className="turn" key={t.turnIndex}>
 <label className="line"><input type="checkbox" checked={selected.includes(t.turnIndex)} onChange={e=>S(e.target.checked?[...selected,t.turnIndex]:selected.filter(x=>x!==t.turnIndex))}/>
 <b className="cut grow">{t.userText||'附件'}</b></label><details><summary><ChevronDown/><small className="cut">{t.assistantText||'暂无回答'}</small></summary><Turn t={t}/></details></div>)}
 {!visible.length&&<Empty>{preview?'暂无匹配问答':error||'正在读取脱敏问答…'}</Empty>}</div>
 <Field value={note} on={N} placeholder="添加附言（可选）" label={'已选 '+selected.length+' / '+turns.length+' 轮'}/></>:
 <><Field multi rows={7} disabled={draft===undefined} value={draft} on={D} label="精简总结" placeholder={draft===undefined?'正在生成总结…':'输入总结'}/>
</>}
 <div className="deliver">
 <Pick label="分享至" options={options({chat:'已有对话',new:'新建角色对话',task:'项目任务',blackboard:'共享黑板',...(mode?{plan:'新建待规划任务'}:{})})} value={dest} on={v=>{I(false);T(v)}}/>
 {dest==='chat'?<Pick label="选择接收对话" options={chatOptions(app.chats.filter(c=>c.chatId!==chat.chatId))} value={target} on={v=>{I(false);C(v)}}/>:
 <Pick label="选择项目" value={project} options={[...(dest==='new'?[{label:'日常对话',id:''}]:[]),...projects]} on={v=>{I(false);B(v);A('')}}/>}
 </div>
 {dest==='new'&&<Pick label="选择接收角色" options={roleOptions(app)} value={role} on={v=>{I(false);R(v)}}/>}
 {dest==='task'&&<Pick label={loadError?.message||'选择任务'} value={task} options={(data?.tasks||[]).map(t=>({id:t.taskId,label:t.title}))} on={v=>{I(false);A(v)}}/>}
 {dest==='plan'&&<><Field label="任务标题" value={title} on={U} maxLength={160}/><Pick label="任务分类" value={category} options={options(categories)} on={K}/></>}
 {!!mode&&<label className="line"><input type="checkbox" checked={index} onChange={e=>I(e.target.checked)}/>授权接收方检索本次脱敏历史快照（{turns.length} 轮）</label>}
 <div className="line"><small className="grow">{dest==='chat'||dest==='new'?'发送后将唤醒接收方':dest==='plan'?'保存到待规划，不派活':'项目成员可见'}</small>
 <Action className="primary" submit={send} disabled={!valid}>{dest==='plan'?<><Plus/>转为任务</>:<><Send/>确认分享</>}</Action></div>
 </Modal>
}
function Turn({t}){
 return <div className="turnText"><b>{t.userText}</b><p>{t.assistantText}</p></div>
}
function Hit({s,h}){
 const [open,O]=useState(false)
 const {data,error}=useGet(open?shares+'/'+s.shareId+'/turns?turn='+h.turnIndex+'&window=2':undefined)
 return <div className="turn"><button aria-expanded={open} onClick={()=>O(!open)}><ChevronDown/>{h.snippet||h.userText}</button>
 {open&&(data?data.turns.map(t=><Turn t={t} key={t.turnIndex}/>):<small>{error?.message||'读取上下文…'}</small>)}</div>
}
function Packet({s}){
 const [q,Q]=useState(''),[term,T]=useState('')
 useEffect(()=>{const timer=setTimeout(()=>T(q.trim()),280);return()=>clearTimeout(timer)},[q])
 const {data,error}=useGet(term?shares+'/'+s.shareId+'/search?q='+encodeURIComponent(term):undefined)
 return <details className="packet"><summary><ChevronDown/><b className="grow cut">{s.title||s.sourceTitle}</b><small>{s.searchable?'可检索 · '+s.snapshotTurnCount+' 轮':'仅分享内容'}</small></summary>
 <div className="stack">{s.summaryMarkdown&&<Rich text={s.summaryMarkdown}/>}
 {s.selectedTurns.map(t=><Turn key={t.turnIndex} t={t}/>)}
 {s.searchable&&<><SearchBox q={q} set={Q} hint="检索共享对话历史"/>
 {term&&(data?<><small>{data.totalHits} 条命中</small>{data.hits.map(h=><Hit key={h.turnIndex} s={s} h={h}/>)}</>:<small>{error?.message||'检索中…'}</small>)}</>}
 <Action className="unshare" submit={async()=>{if(confirm('撤销后将无法再检索此快照，已发送的消息会保留。确认撤销？'))await api(shares+'/'+s.shareId+'/revoke',{})}}>撤销分享</Action></div></details>
}
export function Packets({items}){
 return <>{items.filter(s=>!s.revokedAt).map(s=><Packet key={s.shareId} s={s}/>)}</>
}
