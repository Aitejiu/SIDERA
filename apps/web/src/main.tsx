import {ContextHost} from './ContextMenu'
import {visibleTitle} from './task-space/shareText'
import { useState, useEffect,useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { MessagesSquare, Sun, PanelLeft, Menu as Bars, Plus, X, Search, CornerDownLeft, Smartphone, Server } from 'lucide-react';
import { api, apiUrl, ctx, saved, Modal, Icon, ConfirmHost, Empty, matches, by } from './core';
import { Chat } from './Chat';
import { Studio } from './Studio';
import './style.css';
import './workspace.css';
import './studio.css';
import './task-space/space.css';
import './dialogs.css';
import './remote-access/remote.css';
import './federation/federation.css';
import {nav,Switcher} from './Navigation'
import {RemotePairingGate,registerServiceWorker,useNeedsMeNotifications,useRemoteAccess,useResumeRefresh} from './remote-access/RemoteAccess'
import {useFederation,type OpenScopedTargetExtra} from './federation/FederationContext'
import {OfflineSnapshotBanner} from './federation/MachineModal'
import {PeerMachineModal} from './peer-share/PeerMachineModal'
import {TransferDock} from './peer-share/TransferDock'
import {useWorkspaceSummaries} from './workspace-loader'
function normalizeChats(chats: any[]) {
  chats.forEach(c => { c.title = visibleTitle(c.title); });
  chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return chats;
}
export function App() {
  const [path, route] = useState(location.pathname.startsWith('/runtime-configs')?'runtimes':location.pathname.slice(1) || 'chats'),
    [section, key] = path.split('/'),
    [db, update] = useState<any>(),
    [error, err] = useState(''),
    [toast, tell] = useState(''),
    [popup, pop] = useState<any>(),
    [theme, setTheme] = saved('theme', 0),
    [width, setWidth] = saved('width', 0),
    [view, setView] = saved('chatGrouping', 0),
    [sidebar, side] = saved('side', true),
    [mobile, mob] = useState(false),
    [seed, seedSet] = useState<any>({}),
    [tabs, setTabs] = saved<string[]>('tabs', []),
    [system, sys] = useState(matchMedia('(prefers-color-scheme:dark)').matches);
  const visit=useRef<Record<string,string>>({})
  visit.current[section]=path
  const [project,openProject]=useState('')
  const [pulse,bump]=useState(0),[chatPulse,signal]=useState(0),[resumePulse,bumpResume]=useState(0),[taskSignal,bumpTask]=useState<{n:number,project?:string}>({n:0})
  const [unread,setUnread]=useState<string[]>([])
  const invalidate=()=>bump(n=>n+1)
  const dbRef = useRef<any>(undefined);
  dbRef.current = db;
  const loadId=useRef(0)
  const chatsLoadId=useRef(0)
  const chatsAppliedId=useRef(0)
  const scopeEpochRef=useRef(0)
  const chatsInFlightRef=useRef<{scopeEpoch:number;promise:Promise<void>}|null>(null)
  const chatsDirtyRef=useRef(false)
  const invalidateScopes = () => {
    scopeEpochRef.current += 1;
    loadId.current += 1;
    chatsLoadId.current += 1;
    chatsAppliedId.current = chatsLoadId.current;
    chatsInFlightRef.current = null;
    chatsDirtyRef.current = false;
    update(undefined);
    err('');
  };
  const dark = theme === 1 || theme === 2 && system;
  function go(s: string, data: any = {}) {
    openProject('');pop(null);
    mob(false);
    seedSet(data);
    if (location.pathname !== '/' + s) history.pushState({}, '', '/' + s);
    route(s);
  }
  async function refresh() {
    const startEpoch=scopeEpochRef.current
    const request=++loadId.current
    const chatsRequest=++chatsLoadId.current
    const [chats, roles, configs, r, res, keys, mem, apps] = await Promise.all(['chats?includeArchived=1', 'roles?includeArchived=true', 'runtime-configs?includeArchived=true', 'runtimes', 'resources?includeArchived=true', 'credentials?includeRevoked=true', 'memory-connections?includeArchived=true', 'local-apps'].map(s => api(s, undefined, 'GET', s === 'runtimes')));
    if(startEpoch!==scopeEpochRef.current||request!==loadId.current)return
    normalizeChats(chats);
    update((prev: any) => {
      if (startEpoch !== scopeEpochRef.current || request !== loadId.current) return prev;
      const keepNewerChats = Boolean(prev) && chatsRequest < chatsAppliedId.current;
      if (!keepNewerChats) chatsAppliedId.current = chatsRequest;
      return {
        chats: keepNewerChats ? prev.chats : chats,
        roles,
        configs,
        rt: r.data,
        prefs: r.preferences,
        res,
        keys,
        mem,
        apps: apps.apps
      };
    });
    err('');
  }
  function refreshChats(): Promise<void> {
    if (!dbRef.current) return refresh();
    const activeEpoch = scopeEpochRef.current;
    if (chatsInFlightRef.current && chatsInFlightRef.current.scopeEpoch === activeEpoch) {
      chatsDirtyRef.current = true;
      return chatsInFlightRef.current.promise;
    }
    chatsDirtyRef.current = false;
    let promise!: Promise<void>;
    promise = (async () => {
      try {
        for (;;) {
          if (!dbRef.current) {
            await refresh();
            return;
          }
          const startEpoch = scopeEpochRef.current;
          if (startEpoch !== activeEpoch) return;
          const request = ++chatsLoadId.current;
          chatsDirtyRef.current = false;
          const chats = await api('chats?includeArchived=1');
          if (startEpoch !== scopeEpochRef.current) return;
          if (request >= chatsAppliedId.current) {
            normalizeChats(chats);
            update((prev: any) => {
              if (startEpoch !== scopeEpochRef.current) return prev;
              if (!prev) return prev;
              if (request < chatsAppliedId.current) return prev;
              chatsAppliedId.current = request;
              return { ...prev, chats };
            });
            err('');
          }
          if (!chatsDirtyRef.current) return;
        }
      } finally {
        if (chatsInFlightRef.current?.promise === promise) {
          chatsInFlightRef.current = null;
        }
      }
    })();
    chatsInFlightRef.current = { scopeEpoch: activeEpoch, promise };
    return promise;
  }
  const openProjectFromNotice = (target: string) => {
    pop(null); mob(false);
    if (location.pathname !== '/chats') history.pushState({}, '', '/chats');
    route('chats');
    openProject(target);
  };
  const remote = useRemoteAccess({
    pop,
    onUnauthenticated: () => { pop(null); invalidateScopes(); },
    onOpenProject: openProjectFromNotice
  });
  const navigateScopedTarget = (nextPath: string, extra?: OpenScopedTargetExtra) => {
    pop(null);
    mob(false);
    const clean = String(nextPath || 'chats').replace(/^\/+/, '');
    openProject(extra?.projectKey || '');
    seedSet(extra?.seed || {});
    if (location.pathname !== '/' + clean) history.pushState({}, '', '/' + clean);
    route(clean);
  };
  const federation = useFederation({
    authenticated: remote.authenticated,
    pop,
    fallbackDb: db,
    onNavigate: navigateScopedTarget,
    onScopeChange: () => {
      // 解耦范围筛选与实例作用域：切换当前查看/编辑实例归属机时保留当前 section 与列表筛选，
      // 绝不强制重置路由回 /chats，仅清理当前机器作用域下的旧数据与已打开浮层。
      invalidateScopes();
      openProject('');
      pop(null);
      mob(false);
    },
    renderModal: (initialTab) => <PeerMachineModal initialTab={initialTab} />
  });
  useNeedsMeNotifications({
    enabled: remote.notifyEnabled && remote.authenticated,
    taskPulse: taskSignal.n,
    lastProjectKey: taskSignal.project,
    onOpenProject: openProjectFromNotice
  });
  useResumeRefresh(remote.authenticated, () => { refresh().catch(() => undefined); invalidate(); bumpResume(n => n + 1); });
  useEffect(() => {
    registerServiceWorker();
    const media = matchMedia('(prefers-color-scheme:dark)');
    media.onchange = e => sys(e.matches);
    window.onpopstate = () => {
      openProject('');route(location.pathname.slice(1) || 'chats');
      pop(null);
      seedSet({});
      mob(false);
    };
    let timeout: number;
    window.addEventListener('notice', (e: any) => {
      tell(e.detail);
      clearTimeout(timeout);
      timeout = window.setTimeout(() => tell(''), 3600);
    });
  }, []);
  const current = section === 'chats' && key !== 'new' ? by(db?.chats || [], 'chatId', key) || !key && db?.chats.find(c => c.status !== 'archived') : null;
  const activeId=project?null:current?.chatId
  const active=useRef(activeId)
  active.current=activeId
  useEffect(()=>{if(activeId)setUnread(xs=>xs.filter(x=>x!==activeId))},[activeId])
  useEffect(() => {
    if (remote.authenticated) {
      err('');
      refresh().catch(e => { if (e?.code !== 'remote_auth_required') err(e.message); });
    }
  }, [remote.authenticated, federation.activeScopeKey]);
  useEffect(()=>{
    if(!remote.authenticated||federation.isOfflineSnapshot)return
    const stream=new EventSource(apiUrl('ui-events'))
    let chatsTimer:number, fullTimer:number, taskTimer:number
    function scheduleChats(){
      clearTimeout(chatsTimer)
      chatsTimer=window.setTimeout(()=>refreshChats().catch(e=>tell(e.message)),140)
    }
    function scheduleFull(){
      clearTimeout(chatsTimer)
      clearTimeout(fullTimer)
      fullTimer=window.setTimeout(()=>refresh().catch(e=>tell(e.message)),140)
    }
    function onEvent(message:MessageEvent){
      const e=JSON.parse(message.data)
      if(e.type==='task_space.updated'){
        federation.schedulePanoramaRefresh()
        clearTimeout(taskTimer);taskTimer=window.setTimeout(()=>{invalidate();bumpTask(s=>({n:s.n+1,project:typeof e.projectKey==='string'?e.projectKey:undefined}))},90)
        return
      }
      if(e.type==='catalog.changed'||e.type==='chats.changed')federation.schedulePanoramaRefresh()
      if(e.type==='ui.open_chat'&&e.focus===true)go('chats/'+e.chatId)
      if(e.type==='chat.unread'&&e.chatId!==active.current)
        setUnread(xs=>xs.includes(e.chatId)?xs:[...xs,e.chatId])
      if(e.type==='chats.changed'&&e.reason!=='metadata_updated'&&e.reason!=='auto_title_summary'){
        if(e.chatId&&e.chatId===active.current)signal(n=>n+1)
        clearTimeout(taskTimer);taskTimer=window.setTimeout(invalidate,180)
      }
      if(e.type==='catalog.changed')scheduleFull()
      else if(e.type==='chats.changed'||e.type==='chat.metadata_updated'||e.type==='chat.unread'||e.type==='ui.open_chat')scheduleChats()
    }
    for(const type of ['chats.changed','chat.metadata_updated','catalog.changed','chat.unread','ui.open_chat','task_space.updated'])
      stream.addEventListener(type,onEvent)
    let connected=false
    stream.onopen=()=>{if(connected){scheduleFull();invalidate()}connected=true}
    stream.onerror=()=>remote.onStreamError()
    return()=>{stream.close();clearTimeout(chatsTimer);clearTimeout(fullTimer);clearTimeout(taskTimer)}
  },[remote.authenticated,remote.onStreamError,federation.activeScopeKey,federation.isOfflineSnapshot])
  useEffect(() => {
    const k = current?.chatId;
    if (k && !tabs.includes(k)) setTabs([...tabs, k]);
  }, [current?.chatId]);
  const work = useWorkspaceSummaries({ chats: db?.chats, current, chatPulse, resumePulse });
  useEffect(() => {
    window.onkeydown = e => {
      if ((e.target as Element)?.closest?.('.ptySurface')&&!e.metaKey)return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();

        pop(popup === 'cmd' ? null : 'cmd');
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        side(!sidebar);
      }
      if (e.key === 'Escape') mob(false);
    };
  });
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#16171b' : '#fdfcfb');
  }, [dark]);
  if (remote.claiming || (remote.ready && remote.status && !remote.status.authenticated)) {
    return <><RemotePairingGate status={remote.status} claiming={remote.claiming} initialError={remote.claimError} onClaim={remote.claimWithCode}/>{toast && <div role="status" className="toast">{toast}</div>}</>;
  }
  if (!db) {
    if (!error) {
      return <div className="empty"><p>{federation.isRemoteMachine ? `正在连接「${federation.activeMachine?.label || '远程机器'}」…` : '正在连接本地工作台…'}</p></div>;
    }
    return (
      <ctx.Provider value={{ federation, pop, close: () => pop(null), refresh, mob, remote: remote.status, remoteAccess: remote }}>
        <div className="empty recoveryScreen">
          <div className="recoveryCard">
            <Server aria-hidden="true" />
            <b>{federation.isRemoteMachine ? `无法连接「${federation.activeMachine?.label || '远程机器'}」` : '工作台连接失败'}</b>
            <p>{error}</p>
            <div className="line wrap recoveryCardActions">
              <button type="button" className="primary" onClick={() => { err(''); refresh().catch(e => { if (e?.code !== 'remote_auth_required') err(e.message); }); }}>重试连接</button>
              {federation.isRemoteMachine && <button type="button" className="border" onClick={() => federation.selectMachine(null)}>切回本机</button>}
              {federation.supported && <button type="button" className="border" onClick={() => federation.openModal(0)}>机器管理</button>}
            </div>
          </div>
        </div>
        <ContextHost/><ConfirmHost/>{popup === 'cmd' ? null : popup}
        {toast && <div role="status" className="toast">{toast}</div>}
      </ctx.Provider>
    );
  }
  const groups=[
    ['快捷操作', [['新建对话',Plus,()=>go('chats/new')],['切换外观',Sun,()=>setTheme(+!dark)],['切换会话侧栏',PanelLeft,()=>side(!sidebar)],['手机远程与设备配对',Smartphone,remote.openModal],...(federation.supported?[['多机互联与跨机传输',Server,federation.openModal]]:[])]],
    ['工作台导航',nav.map(([s,n,I])=>[n,I,()=>go(s)])],
    ['最近对话',db.chats.filter(c=>c.status!=='archived').map(c=>[c.title,MessagesSquare,()=>go('chats/'+c.chatId)])]
  ]
  const close = () => pop(null);
  const fresh = (roleId?, directory?, extra = {}) => go('chats/new', {
    roleId,
    directory,
    ...extra
  });
  return <ctx.Provider value={{
    ...db,visit:visit.current,project,openProject,pulse,invalidate,chatPulse,unread,setUnread,theme,setTheme,width,setWidth,command:()=>{pop('cmd')},
    refresh,
    refreshChats,
    seed,
    path,
    section,
    key,
    go,
    fresh,
    work,
    current,
    view,
    setView,
    tabs,
    setTabs,
    sidebar,
    side,
    dark,
    pop,
    close,
    mob,
    mobile,
    remote: remote.status,
    remoteAccess: remote,
    federation
  }}>
 <div className={'app workspace '+(mobile?'mobile ':'')+(section==='chats'?'':'management')} style={{
      '--read': ['760px', '924px', '100%'][width]
    } as any}>
 {mobile && <div className="scrim" onClick={() => mob(false)} />}

 <Switcher/>
 <Icon i={mobile ? X : Bars} label="导航" className="hamb" doIt={() => {
        mob(!mobile);
        side(true);
      }} />
 <div className="fedStage">
 <OfflineSnapshotBanner />
 <div className="fedWorkspaceRow">
 {section === 'chats' ? <Chat /> : <Studio key={path} />}
 </div>
 </div>
 <ContextHost/><ConfirmHost/>
 {popup==='cmd'?<Commands groups={groups} close={close}/>:popup}
 <TransferDock/>
 {toast && <div role="status" className="toast">{toast}</div>}
 </div></ctx.Provider>;
}
function Commands({groups,close}){
 const [q,query]=useState(''),[index,select]=useState(0)
 const results=groups.flatMap(([name,rows])=>rows.filter(([label])=>matches(q,label)).map(row=>[name,...row]))
 const active=Math.min(index,results.length-1)
 const list=useRef<HTMLDivElement>(null)
 function choose(i){
   if(!results[i])return
   close()
   results[i][3]()
 }
 return <Modal title="命令面板" commands close={close}>
 <div className="commandSearch line"><Search/><input role="combobox" aria-expanded aria-controls="commandResults"
   aria-activedescendant={active>=0?'cmd-'+active:undefined} aria-label="搜索命令、对话" value={q} placeholder="搜索命令、对话…"
   onChange={e=>{query(e.target.value);select(0);if(list.current)list.current.scrollTop=0}}
   onKeyDown={e=>{
     if(e.nativeEvent.isComposing||!results.length)return
     if(e.key==='Enter'){e.preventDefault();choose(active)}
     if(['ArrowDown','ArrowUp'].includes(e.key)){
       e.preventDefault()
       const next=(active+(e.key==='ArrowDown'?1:-1)+results.length)%results.length
       select(next)
       document.getElementById('cmd-'+next)?.scrollIntoView({block:'nearest'})
     }
   }}/><button onClick={close} aria-label="关闭命令面板"><kbd>ESC</kbd></button></div>
 <div ref={list} id="commandResults" className="commands scroll" role="listbox">
 {results.map(([name,label,I],i)=><div key={i}>
  {name!==results[i-1]?.[0]&&<small>{name}</small>}
  <button id={'cmd-'+i} role="option" aria-selected={active===i} tabIndex={-1} onMouseMove={()=>select(i)} onClick={()=>choose(i)}>
   <I/><span className="grow cut">{label}</span>{active===i&&<CornerDownLeft/>}</button></div>)}
 {!results.length&&<Empty>没有匹配的命令或对话</Empty>}</div>
 </Modal>
}
const rootEl = typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootEl) createRoot(rootEl).render(<App />);
