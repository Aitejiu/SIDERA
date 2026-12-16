import {MessagesSquare,Bot,Cpu,Cable,Blocks,Orbit,Sun,Moon,Monitor,Command} from 'lucide-react'
import {Icon,Pop,Tabs,useApp} from './core'
import {RemoteRailButton} from './remote-access/RemoteAccess'
import {MachineScopePill} from './federation/MachineModal'
import {PeerRailButton} from './peer-share/PeerMachineModal'

export const nav:any[]=[['chats','对话',MessagesSquare],['roles','智能体',Bot],['runtimes','运行时',Cpu],['connections','连接与凭据',Cable],['skills','技能库',Blocks]]

export function Switcher(){
 const app=useApp(),{section,go,mob,visit}=app
 return <div className="switcher" role="navigation" aria-label="工作台">
 <Orbit className="railLogo" aria-label="SIDERA"/>
 {nav.map(([key,name,I])=><button key={key} title={name} aria-label={name} aria-current={key===section?'page':undefined} onClick={()=>key===section?mob(false):go(visit[key]||key)}>
 <I/>{key==='connections'?'连接':name}</button>)}
 <div className="grow"/>
 <PeerRailButton/>
 <RemoteRailButton/>
 <Pop width={266} button={<button aria-label="外观与布局" title="外观与布局">{app.dark?<Moon/>:<Sun/>}</button>}>
 {()=> <div className="form preferences"><b>外观</b><Tabs value={app.theme} on={app.setTheme} items={[<><Sun/>浅色</>,<><Moon/>深色</>,<><Monitor/>系统</>]}/>
 <b>阅读宽度</b><Tabs items={['标准','宽幅','全宽']} value={app.width} on={app.setWidth}/></div>}</Pop>
 </div>
}

export function Shelf({children,title,action}:any){
 const app=useApp()
 return <aside className="side shelf">
 <header className="line"><strong className="grow">SIDERA</strong><MachineScopePill/>
 <Icon label="命令面板" i={Command} doIt={app.command}/></header>
 <div className="line shelfTitle"><b className="grow">{title}</b>{action}</div>
 {children}

 </aside>
}
