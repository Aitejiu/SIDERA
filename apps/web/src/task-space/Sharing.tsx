import {askConfirm,ModalFoot} from '../core'
import {useState,useEffect} from 'react'
import {Share2,ChevronDown,Plus,Send,MessagesSquare,ArrowRight,ArrowUpRight,X} from 'lucide-react'
import {api,base,useApp,Modal,Pick,Tabs,Field,SearchBox,matches,notice,id,useGet,Empty} from '../core'
import {stage,visibleText,visibleTitle} from './shareText'
import {Rich} from '../Stream'
import {Action,categories,options,chatOptions,roleOptions,rootOf,boardPath} from './shared'

export function ShareTrigger({chat}){
 const [open,set]=useState(false)
 return <><button title="分享对话" aria-label="分享对话" className="shareBtn" onClick={()=>set(true)}><Share2/><span>分享</span></button>
 {open&&<Sharing chat={chat} close={()=>set(false)}/>}</>
}
const shares='task-space/shares'
export function openShare(app,chat,turnIndex?:number){
 app.pop(<Sharing chat={chat} close={app.close} turnIndex={turnIndex}/>)
}
function Sharing({chat,close,turnIndex}:any){
 const app=useApp(),[mode,M]=useState(0),[selected,S]=useState<number[]>(turnIndex?[turnIndex]:[]),[q,Q]=useState('')
 const [preview,P]=useState<any>(),[error,E]=useState(''),[draft,D]=useState<string>(),[note,N]=useState(''),[index,I]=useState(false)
 const [dest,T]=useState('chat'),[target,C]=useState(''),[role,R]=useState(''),[project,B]=useState(rootOf(app,chat)),[task,A]=useState('')
 const [title,U]=useState(chat.title.slice(0,160)),[category,K]=useState('feature')
 const [direct,setDirect]=useState(false)
 const toChat=dest==='chat'||dest==='new'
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
     P({...p,turns:p.turns.map(t=>({...t,userText:visibleText(t.userText),assistantText:visibleText(t.assistantText)}))})
     if(mode)D(visibleText(p.summaryDraft))
   }).catch(e=>{if(live){E(e.message);if(mode)D('')}})
   return ()=>{live=false}
 },[mode])
 async function send(){
   // A chat delivery inherits its destination scope, never the source project.
   const to=dest==='chat'?{targetKind:'chat',targetChatId:target}:
     dest==='new'?{targetKind:'chat',createTargetChat:{roleId:role,directory:project||undefined}}:
     dest==='blackboard'?{targetKind:'blackboard',project}:
     {targetKind:'task',project,...(dest==='task'?{taskId:task}:{createTask:{title:title.trim(),category,goalSummary:draft?.slice(0,3600)}})}
   const result=await api(shares,{...to,...(toChat?{deliveryMode:direct?'send_now':'stage_draft',note:direct?note:undefined}:{}),sourceChatId:chat.chatId,operationId:id(),...(mode?
     {mode:'summary_and_index',summaryMarkdown:draft,searchable:index}:
     {mode:'selected_turns',selectedTurnIndices:selected.slice().sort((a,b)=>a-b),summaryMarkdown:toChat?undefined:note,searchable:false})})
   if(result.stagedEnvelopeMarkdown){
     const target=result.targetChatId
     stage(target,result.stagedEnvelopeMarkdown)
     await app.refresh()
     close();app.go('chats/'+target)
     return
   }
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
 <small>已选 {selected.length} / {turns.length} 轮</small></>:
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
 {toChat&&<label className="line"><input type="checkbox" checked={direct} onChange={e=>setDirect(e.target.checked)}/>直接后台发送</label>}
 {(toChat?direct:!mode)&&<Field value={note} on={N} placeholder="添加附言（可选）" label="附言"/>}
 <ModalFoot close={close} left={<small>{toChat?(direct?'发送后将唤醒接收方':'待发送，可继续补充指令'):dest==='plan'?'保存到待规划，不派活':'项目成员可见'}</small>}>
 <Action className="primary" submit={send} disabled={!valid}>{dest==='plan'?<><Plus/>转为任务</>:<><Send/>{toChat&&!direct?'放入输入框':'确认分享'}</>}</Action></ModalFoot>
 </Modal>
}
function Turn({t}){
 return <div className="turnText"><small>第 {t.turnIndex} 轮</small><b>{visibleText(t.userText)}</b><p>{visibleText(t.assistantText)}</p></div>
}
function Hit({s,h}){
 const [open,O]=useState(false)
 const {data,error}=useGet(open?shares+'/'+s.shareId+'/turns?turn='+h.turnIndex+'&window=1':undefined)
 return <div className="turn"><button aria-expanded={open} onClick={()=>O(!open)}><ChevronDown/>{visibleText(h.snippet||h.userText)}</button>
 {open&&(data?data.turns.map(t=><Turn t={t} key={t.turnIndex}/>):<small>{error?.message||'读取上下文…'}</small>)}</div>
}
function Packet({s,reading=false}){
 const [q,Q]=useState(''),[term,T]=useState('')
 useEffect(()=>{const timer=setTimeout(()=>T(q.trim()),280);return()=>clearTimeout(timer)},[q])
 const {data,error}=useGet(term?shares+'/'+s.shareId+'/search?q='+encodeURIComponent(term):undefined)
 const content=<div className="stack">{s.summaryMarkdown&&<Rich text={visibleText(s.summaryMarkdown)}/>}
 {s.selectedTurns.map(t=><Turn key={t.turnIndex} t={t}/>)}
 {s.searchable&&<><SearchBox q={q} set={Q} hint="检索共享对话历史"/>
 {term&&(data?<><small>{data.totalHits} 条命中</small>{data.hits.map(h=><Hit key={h.turnIndex} s={s} h={h}/>)}</>:<small>{error?.status===410?'此分享已撤销':error?'暂时无法检索':'检索中…'}</small>)}</>}
 </div>
 if(reading)return content
 return <details className="packet"><summary><ChevronDown/><b className="grow cut">{s.title||s.sourceTitle}</b><small>{s.searchable?'可检索 · '+s.snapshotTurnCount+' 轮':'仅分享内容'}</small></summary>
 {content}
 <Action className="unshare" submit={async()=>{if(await askConfirm({title:'撤销此次对话分享？',description:'撤销后接收方智能体将无法再检索此快照内容，已发送的对话消息仍会保留。',tone:'danger',action:'撤销分享'}))await api(shares+'/'+s.shareId+'/revoke',{})}}>撤销分享</Action></details>
}
export function Packets({items}){
 return <>{items.filter(s=>!s.revokedAt).map(s=><Packet key={s.shareId} s={s}/>)}</>
}

function ShareReader({id}){
 const {go,close,pulse}=useApp()
 const {data:s,error}=useGet(shares+'/'+encodeURIComponent(id),pulse)
 return <Modal drawer title="对话分享" close={close}>
 {error||s?.revokedAt?<Empty>{error?.status===410||s?.revokedAt?'此分享已撤销':'分享不存在或暂无访问权限'}</Empty>:!s?<Empty>正在读取分享…</Empty>:<>
 <div className="line wrap"><h2 className="grow">{visibleTitle(s.sourceTitle||s.title)}</h2>
 <button onClick={()=>go('chats/'+s.sourceChatId)}><ArrowUpRight/>跳转到原对话</button></div>
 <Packet s={s} reading/>
 </>}
 </Modal>
}
export function ShareCard({card,remove}:any){
 const app=useApp()
 const read=()=>app.pop(<ShareReader id={card.id}/>)
 return remove?<div className="stagedShare line">
 <button className="grow" onClick={read}><MessagesSquare/><span className="grow cut"><b className="cut">分享自《{card.title}》</b><small>{card.label}</small></span>预览</button>
 <button aria-label="移除分享" title="移除分享" onClick={remove}><X/></button></div>:
 <button className="conversationShare" onClick={read}>
 <span className="line"><MessagesSquare/>{card.agent?'由智能体分享':'对话分享'}<small>{card.label}</small></span>
 <b className="cut">{card.title}</b>
 <span className="shareExcerpt">{card.preview}</span>
 <span className="line">{card.searchable?'查看分享详情 / 检索原文':'查看分享详情'}<ArrowRight/></span>
 </button>
}
