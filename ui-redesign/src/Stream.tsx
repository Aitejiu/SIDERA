import {contextMenu,copyText} from './ContextMenu'
import {ShareCard,openShare} from './task-space/Sharing'
import {parseShare,visibleText,stage} from './task-space/shareText'
import {Share2,ListChecks,Quote,Copy} from 'lucide-react'
import {actions,duration} from './trajectory'
import {useState} from 'react'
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
function Output({text}:any){
 const [full,F]=useState(false),lines=text.split('\n')
 return <div className="output"><pre>{full?text:lines.slice(0,7).join('\n')}</pre>
 <div className="line">{lines.length>7&&<button onClick={()=>F(!full)}>{full?'收起':'展开全部 '+lines.length+' 行'}</button>}<div className="grow"/><Clip text={text}/></div></div>
}
function Command({d}:any){
 return <details className="command"><summary><Terminal/><code className="grow cut" title={d.command}>{d.command}</code><small>{d.durationMs} ms</small><span className={d.exitCode===0?'plus':'minus'}>exit {d.exitCode??'–'}</span><ChevronRight/></summary><Output text={[d.stdout,d.stderr].filter(Boolean).join('\n').trim()||'无输出'}/></details>
}
function Steps({records,change,diff,show}:any){
 const calls=actions(records)
 const elapsed=records.length?Date.parse(records.at(-1).createdAt)-Date.parse(records[0].createdAt):0
 const icons={运行:Terminal,读取:FileSearch,写入:FilePenLine,编辑:FilePenLine,搜索:Search,子任务:Network}
 return <div className="process">
 {!!calls.length&&<details className="history"><summary><Activity/><b>{calls.length} 次工具调用</b>{elapsed>0&&<small>{duration(elapsed)}</small>}<ChevronRight/></summary>
 <div className="timeline">{calls.map(v=>{
 const I=icons[v.label]||Workflow
 return <details key={v.id}><summary title={v.title}><I/><span>{v.label}</span><code className="cut grow">{v.title}</code><small className={v.failed?'minus':''}>{v.failed?'失败':v.ms!=null?duration(v.ms):'执行中'}</small><ChevronRight/></summary><Output text={[v.input,v.output].filter(Boolean).join('\n')}/></details>
 })}<button className="openTrace" onClick={show}><Activity/>查看本轮轨迹<ArrowUpRight/></button></div></details>}
 {change&&<div className="patches line wrap">{change.files?.map(f=><button key={f.file} title={f.file} onClick={()=>diff(f.file)}><FileCode2/>{base(f.file)}<span className="plus">+{f.additions}</span><span className="minus">−{f.deletions}</span></button>)}<button onClick={()=>diff()}><GitCompare/>审阅<ArrowUpRight/></button></div>}
 </div>
}
function Turn({x,records,trace,diff,preview,write,reload,turnIndex}:any){
 const app=useApp(),{roles,current:c,fresh,configs}=app,role=by(roles,'roleId',x.responsibleRole?.roleId||c.roleId),[full,F]=useState(false)
 const model=c.settings?.model||by(configs,'runtimeConfigId',role?.runtimeConfigId)?.model
 const term=records.findLast(r=>r.kind==='terminal')?.data,change=term?.turnChangesSummary
 const reply=visibleText(term?.text||records.filter(r=>r.kind==='reply.delta').map(r=>r.data.delta).join('')||x.reasonCode||x.status)
 const card=parseShare(x.text),question=card?.note??visibleText(x.text)
 const plain=card?.plain||question
 const focus=()=>document.querySelector<HTMLTextAreaElement>('.compose textarea')?.focus()
 const menu=text=>contextMenu([
  turnIndex&&[Share2,'分享此轮到其他对话…',()=>openShare(app,c,turnIndex)],
  [ListChecks,'多选几轮分享…',()=>openShare(app,c)],
  c.status!=='archived'&&[Quote,'引用到输入框',()=>{write(prev=>[prev,text.replace(/^/gm,'> ')+'\n'].filter(Boolean).join('\n'));focus()},'divider'],
  [Copy,'复制消息内容',()=>copyText(text)]
 ])
 const long=question.length>180||question.split('\n').length>4
 return <article>
 <div className="bubble" tabIndex={0} {...menu(plain)}>
 {card&&<ShareCard card={card}/>}
 {question&&<div className={'ask '+(full||!long?'unfold':'')}><Rich text={question.replace(/(^|\s)@([\w./-]+\.\w+(?::\d+(?:-\d+)?)?)/g,'$1\x60@$2\x60')} preview={preview}/></div>}
 {long&&<button className="readMore" onClick={()=>F(!full)}>{full?'收起提问':'展开全文'}<ChevronDown/></button>}
 <div className="line askTools"><small>{clock(x.createdAt)}</small><Clip text={plain}/><Icon label="复用提问" i={Pencil} doIt={()=>{stage(c.chatId,card?.envelope);write(question);focus()}}/></div>
 </div>
 <div tabIndex={0} {...menu(reply)}>
 <div className="line author"><Avatar role={role}/><b>{role?.name||'智能体'}</b><small className="cut">{model?.modelId}</small><small>{clock(x.updatedAt)}</small></div>
 <Steps show={()=>trace(x.executionId)} records={records} change={change} diff={file=>diff(x.executionId,file)}/>
 <Rich text={reply} preview={preview}/>
 <div className="line meta"><Clip text={reply} /><Icon label="重试本轮" i={RotateCcw} doIt={() => run(async () => {
        if (confirm('重新发送此消息？')) {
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
      })} /><button onClick={() => trace(x.executionId)}><Activity />轨迹</button></div></div></article>;
}
export function Stream(props: any) {
  const {
    records,
    inputs
  } = props;
  const turns=inputs.filter(x=>x.kind==='message'&&['succeeded','failed','interrupted'].includes(x.status))
   .sort((a,b)=>a.queueOrder-b.queueOrder||a.createdAt.localeCompare(b.createdAt))
  const indices=new Map(turns.map((x,i)=>[x.inputId,i+1]))
  const events = [...inputs, ...records.filter(x => x.kind === 'chat.shell_command')].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return <div className="reader">{events.map(x => x.inputId ? <Turn turnIndex={indices.get(x.inputId)} key={x.inputId} {...props} x={x} records={x.executionId ? records.filter(r => r.executionId === x.executionId) : []} /> : <Command key={x.sequence} d={x.data} />)}{!events.length && <Empty>暂无消息</Empty>}</div>;
}
