import {askConfirm,Alert} from './core'
import {contextMenu,copyText} from './ContextMenu'
import {ShareCard,openShare} from './task-space/Sharing'
import {parseShare,visibleText,stage} from './task-space/shareText'
import {DispatchWakeupCard,parseDispatchWakeup} from './DispatchWakeupCard'
import {Share2,ListChecks,Quote,Copy,Check,Circle,LoaderCircle,Brain,AlertCircle} from 'lucide-react'
import {actions,duration} from './trajectory'
import {memo,useState} from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import {GitFork,FileCode2,ChevronRight,Terminal,GitCompare,RotateCcw,Pencil,Workflow,FileSearch,Search,FilePenLine,Network,ChevronDown,ArrowUpRight,Activity} from 'lucide-react'
import {useApp,by,base,clock,Icon,Avatar,Clip,api,id,run,Empty} from './core'

export function Rich({text,preview}:any){
 return <div className="rich"><Markdown remarkPlugins={[gfm]} skipHtml components={{
 img:({alt})=><span>{alt}</span>,
 a:({href,children})=>preview&&href&&!/^https?:/.test(href)?<button className="inline" onClick={()=>{const [path,n]=href.split('#L');preview(path,Number(n))}}>{children}</button>:<a href={href} target="_blank" rel="noreferrer">{children}</a>,
 pre:({children}:any)=><section className="snippet"><div className="line"><code className="grow">{children?.props?.className?.replace('language-','')||'text'}</code><Clip text={String(children?.props?.children||'')}/></div><pre>{children}</pre></section>,
 code:({children,className})=>{
 const f=String(children).match(/^@?([\w./-]+\.[a-z0-9]{1,10})(?::(\d+)(?:-(\d+))?)?$/i)
 const isFile=f&&(f[1].includes('/')||/\.(?:[cm]?[jt]sx?|json|md|txt|css|html|sh|xml|tsx?|py|rb|rs|go|java|cpp|toml|ya?ml|swift|vue|lock|sql|env|png|jpeg|webp)$/i.test(f[1]))
 return preview&&f&&isFile&&!className?<button className="inline" onClick={()=>preview(f[1],Number(f[2])||undefined,Number(f[3])||undefined)}><FileCode2/>{children}</button>:<code>{children}</code>}
 }}>{text||''}</Markdown></div>
}
function Output({text,label}:any){
 const [full,F]=useState(false),lines=text.split('\n')
 return <div className="output"><pre>{full?text:lines.slice(0,7).join('\n')}</pre>
 <div className="line">{label&&<small>{label}</small>}{lines.length>7&&<button onClick={()=>F(!full)}>{full?'收起':'展开全部 '+lines.length+' 行'}</button>}<div className="grow"/><Clip text={text}/></div></div>
}
function Command({d}:any){
 return <details className="command"><summary><Terminal/><code className="grow cut" title={d.command}>{d.command}</code><small>{d.durationMs} ms</small><span className={d.exitCode===0?'plus':'minus'}>exit {d.exitCode??'–'}</span><ChevronRight/></summary><Output text={[d.stdout,d.stderr].filter(Boolean).join('\n').trim()||'无输出'}/></details>
}
function failure(reason=''){
 if(/oar_session_open_failed/i.test(reason))return '运行环境会话启动超时或失败，请检查该运行环境状态或点击下方恢复重试。'
 if(/auth|credential|login|api_key/i.test(reason))return '认证未通过，请检查账号与凭据。'
 if(/timeout|timed_out/i.test(reason))return '响应超时，请稍后重试。'
 if(/quota|rate_limit/i.test(reason))return '请求受限，请检查可用额度或稍后重试。'
 if(/network|connection/i.test(reason))return '连接中断，请检查网络后重试。'
 if(/context|too_long/i.test(reason))return '上下文过长，请压缩对话后重试。'
 if(/permission|denied/i.test(reason))return '权限不足，请检查执行权限。'
 return '本轮未能完成，请重试或查看轨迹。'
}
function Steps({records,change,diff,show,preview,live}:any){
 const [manual,setManual]=useState<boolean>()
 const [all,showAll]=useState(false)
 const calls=actions(records)
 const active=calls.findLast(v=>v.pending)
 const thinking=visibleText(records.filter(r=>r.kind==='reasoning.delta').map(r=>r.data.delta).join('')).trim()
 const open=manual??live
 const recent=live&&!all&&manual===undefined
 const elapsed=records.length?Date.parse(records.at(-1).createdAt)-Date.parse(records[0].createdAt):0
 const icons={运行:Terminal,读取:FileSearch,写入:FilePenLine,编辑:FilePenLine,搜索:Search,子任务:Network,更新待办清单:ListChecks}
 const phase=active?active.label==='运行'?'正在运行命令':'正在'+active.label+(active.path?' '+base(active.path):''):
   thinking?'正在思考':'正在响应'
 return <div className="process">
 {(!!calls.length||!!thinking)&&<details className="history" open={open}>
 <summary onClick={e=>{e.preventDefault();setManual(!open)}}><Activity/><b>{calls.length?(live?'执行中 · ':'已执行 ')+calls.length+' 步':'思考过程'}</b>
 {elapsed>0&&<small>· {duration(elapsed)}</small>}<ChevronRight/></summary>
 <div className="timeline">
 {thinking&&<details className="thought"><summary><Brain/><span className="cut">{thinking.slice(-100)}</span><ChevronRight/></summary><p>{thinking}</p></details>}
 {recent&&calls.length>5&&<button onClick={()=>showAll(true)}>查看之前的 {calls.length-5} 步</button>}
 {(recent?calls.slice(-5):calls).map(v=>{
 const I=v.pending&&live?LoaderCircle:icons[v.label]||Workflow
 return <details key={v.id} className="toolStep"><summary>
 <I className={v.pending&&live?'stepSpin':''}/><span>{v.label}</span>
 {v.path?<button type="button" className="stepFile" title={v.path} onClick={e=>{e.preventDefault();preview(v.path,v.line)}}><FileCode2/><span className="cut">{base(v.path)}</span></button>:
 <code className="cut" title={v.title}>{v.title}</code>}
 {v.additions!=null&&<small className="plus">+{v.additions}</small>}
 {v.deletions!=null&&<small className="minus">−{v.deletions}</small>}
 <i className="grow"/>
 {v.failed&&<small className="minus">{v.exitCode?'exit '+v.exitCode:'失败'}</small>}
 <small>{v.ms!=null?duration(v.ms):live?'进行中':'已结束'}</small><ChevronRight/></summary>
 {v.todos?.map((task,i)=>{
 const Status=task.status==='completed'?Check:task.status==='in_progress'?LoaderCircle:Circle
 return <div key={i} className="stepTodo line"><Status className={task.status==='in_progress'&&live?'stepSpin':''}/>{task.text}</div>
 })}
 {v.input&&<Output label={v.label==='运行'?'命令':'参数'} text={v.input}/>}
 {v.output&&<Output label="输出" text={v.output}/>}
 </details>
 })}<button className="openTrace" onClick={show}><Activity/>查看本轮轨迹<ArrowUpRight/></button></div></details>}
 {live&&<div className="phase line" role="status"><i/>{phase}…</div>}
 {change&&<div className="patches line wrap">{change.files?.map(f=><button key={f.file} title={f.file} onClick={()=>diff(f.file)}><FileCode2/>{base(f.file)}<span className="plus">+{f.additions}</span><span className="minus">−{f.deletions}</span></button>)}<button onClick={()=>diff()}><GitCompare/>审阅<ArrowUpRight/></button></div>}
 </div>
}
function Turn({x,records,trace,diff,preview,write,reload,turnIndex}:any){
 const app=useApp(),{roles,current:c,fresh,configs}=app,role=by(roles,'roleId',x.responsibleRole?.roleId||c.roleId),[full,F]=useState(false)
 const model=c.settings?.model||by(configs,'runtimeConfigId',role?.runtimeConfigId)?.model
 const term=records.findLast(r=>r.kind==='terminal')?.data,change=term?.turnChangesSummary
 const reply=visibleText(term?.text||records.filter(r=>r.kind==='reply.delta').map(r=>r.data.delta).join('')).trim()
 const failed=x.status==='failed'||x.status==='rejected'||term?.outcome==='failed'
 const settled=!!term||failed||['succeeded','interrupted','withdrawn','cancelled'].includes(x.status)
 const wakeup=parseDispatchWakeup(x.text)
 const card=wakeup?null:parseShare(x.text),question=wakeup?wakeup.note:card?.note??visibleText(x.text)
 const plain=wakeup?wakeup.plain:card?.plain||question
 const focus=()=>document.querySelector<HTMLTextAreaElement>('.compose textarea')?.focus()
 const menu=text=>contextMenu([
  turnIndex&&[Share2,'分享此轮到其他对话…',()=>openShare(app,c,turnIndex)],
  [ListChecks,'多选几轮分享…',()=>openShare(app,c)],
  c.status!=='archived'&&[Quote,'引用到输入框',()=>{write(prev=>[prev,text.replace(/^/gm,'> ')+'\n'].filter(Boolean).join('\n'));focus()},'divider'],
  [Copy,'复制消息内容',()=>copyText(text)]
 ])
 const long=question.length>180||question.split('\n').length>4
 return <article>
 <div className="bubble" tabIndex={0} {...menu(plain)} style={wakeup?{background:'none',padding:0,width:'min(480px, 92%)'}:undefined}>
 {wakeup&&<DispatchWakeupCard wakeup={wakeup}/>}
 {card&&<ShareCard card={card}/>}
 {question&&<div className={'ask '+(full||!long?'unfold':'')}><Rich text={question.replace(/(^|\s)@([\w./-]+\.\w+(?::\d+(?:-\d+)?)?)/g,'$1\x60@$2\x60')} preview={preview}/></div>}
 {long&&<button className="readMore" onClick={()=>F(!full)}>{full?'收起提问':'展开全文'}<ChevronDown/></button>}
 <div className="line askTools"><small>{clock(x.createdAt)}</small><Clip text={plain}/><Icon label="复用提问" i={Pencil} doIt={()=>{stage(c.chatId,card?.envelope);write(question);focus()}}/></div>
 </div>
 <div tabIndex={0} {...menu(reply)}>
 <div className="line author"><Avatar role={role}/><b>{role?.name||'智能体'}</b><small className="cut">{model?.modelId}</small><small>{clock(x.updatedAt)}</small></div>
 <Steps live={!settled&&!reply} preview={preview} show={()=>trace(x.executionId)} records={records} change={change} diff={file=>diff(x.executionId,file)}/>
 {reply?<Rich text={reply} preview={preview}/>:failed&&<div role="alert" className="turnFailure line"><AlertCircle/>{failure(term?.reasonCode||x.reasonCode)}</div>}
 {settled&&<div className="line meta">{reply&&<Clip text={reply} />}<Icon label="重试本轮" i={RotateCcw} doIt={() => run(async () => {
        if (await askConfirm({title:'重新发送此消息？',description:'将从该轮次重新提交发送，适合重试或沿着此节点继续。',action:'重新发送'})) {
          await api('chats/' + c.chatId + '/inputs', {
            inputId: id(),
            kind: 'message',
            text: x.text
          });
          reload();
        }
      })} /><Icon label="从此轮分叉" i={GitFork} doIt={() => fresh(c.roleId, c.directory, {
        parentChatId: c.chatId,
        text: plain
      })} /><button onClick={() => trace(x.executionId)}><Activity />轨迹</button></div>}</div></article>;
}
// Records are append-only. Skip Markdown rendering for every unchanged historical turn.
const RecordedTurn=memo(Turn,(a:any,b:any)=>a.x===b.x&&a.preview===b.preview&&a.turnIndex===b.turnIndex&&a.records.length===b.records.length)
export function Stream(props: any) {
  const {
    records,
    inputs
  } = props;
  const turns=inputs.filter(x=>x.kind==='message'&&['succeeded','failed','rejected','interrupted'].includes(x.status))
   .sort((a,b)=>a.queueOrder-b.queueOrder||a.createdAt.localeCompare(b.createdAt))
  const indices=new Map(turns.map((x,i)=>[x.inputId,i+1]))
  const grouped=new Map<string,any[]>()
  for(const record of records){
    if(!record.executionId)continue
    if(!grouped.has(record.executionId))grouped.set(record.executionId,[])
    grouped.get(record.executionId)!.push(record)
  }
  const started=inputs.filter(x=>x.executionId||x.status==='rejected'||!['queued','pending','submitted'].includes(x.status))
  const events = [...started, ...records.filter(x => x.kind === 'chat.shell_command')].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return <div className="reader">{events.map(x => x.inputId ? <RecordedTurn turnIndex={indices.get(x.inputId)} key={x.inputId} {...props} x={x} records={grouped.get(x.executionId)||[]} /> : <Command key={x.sequence} d={x.data} />)}{!events.length && <Empty>暂无消息</Empty>}</div>;
}
