import {ContextHost} from './ContextMenu'
import {visibleTitle} from './task-space/shareText'
import { useState, useEffect,useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { MessagesSquare, Sun, PanelLeft, Menu as Bars, Plus, X } from 'lucide-react';
import { api, ctx, saved, Modal, Icon, SearchBox, matches, by } from './core';
import { Chat } from './Chat';
import { Studio } from './Studio';
import './style.css';
import './workspace.css';
import './studio.css';
import './task-space/space.css';
import {nav,Switcher} from './Navigation'
function App() {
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
    [q, query] = useState(''),
    [seed, seedSet] = useState<any>({}),
    [tabs, setTabs] = saved<string[]>('tabs', []),
    [work, workSet] = useState<any>({}),
    [system, sys] = useState(matchMedia('(prefers-color-scheme:dark)').matches);
  const visit=useRef<Record<string,string>>({})
  visit.current[section]=path
  const [project,openProject]=useState('')
  const [pulse,bump]=useState(0),[chatPulse,signal]=useState(0)
  const [unread,setUnread]=useState<string[]>([])
  const invalidate=()=>bump(n=>n+1)
  const loadId=useRef(0)
  const dark = theme === 1 || theme === 2 && system;
  function go(s: string, data: any = {}) {
    openProject('');pop(null);
    mob(false);
    seedSet(data);
    if (location.pathname !== '/' + s) history.pushState({}, '', '/' + s);
    route(s);
  }
  async function refresh() {
    const request=++loadId.current
    const [chats, roles, configs, r, res, keys, mem, apps] = await Promise.all(['chats?includeArchived=1', 'roles?includeArchived=true', 'runtime-configs?includeArchived=true', 'runtimes', 'resources?includeArchived=true', 'credentials?includeRevoked=true', 'memory-connections?includeArchived=true', 'local-apps'].map(s => api(s, undefined, 'GET', s === 'runtimes')));
    if(request!==loadId.current)return
    chats.forEach(c=>{c.title=visibleTitle(c.title)})
    chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    update({
      chats,
      roles,
      configs,
      rt: r.data,
      prefs: r.preferences,
      res,
      keys,
      mem,
      apps: apps.apps
    });
    err('');
  }
  useEffect(() => {
    refresh().catch(e => err(e.message));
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
  useEffect(()=>{
    const stream=new EventSource('/api/ui-events')
    let timer:number, taskTimer:number
    function schedule(){
      clearTimeout(timer)
      timer=window.setTimeout(()=>refresh().catch(e=>tell(e.message)),140)
    }
    function onEvent(message:MessageEvent){
      const e=JSON.parse(message.data)
      if(e.type==='task_space.updated'){
        clearTimeout(taskTimer);taskTimer=window.setTimeout(invalidate,90)
        return
      }
      if(e.type==='ui.open_chat'&&e.focus===true)go('chats/'+e.chatId)
      if(e.type==='chat.unread'&&e.chatId!==active.current)
        setUnread(xs=>xs.includes(e.chatId)?xs:[...xs,e.chatId])
      if(e.type==='chats.changed'&&e.reason!=='metadata_updated'&&e.reason!=='auto_title_summary'){
        if(e.chatId&&e.chatId===active.current)signal(n=>n+1)
        clearTimeout(taskTimer);taskTimer=window.setTimeout(invalidate,180)
      }
      schedule()
    }
    for(const type of ['chats.changed','chat.metadata_updated','catalog.changed','chat.unread','ui.open_chat','task_space.updated'])
      stream.addEventListener(type,onEvent)
    let connected=false
    stream.onopen=()=>{if(connected){schedule();invalidate()}connected=true}
    return()=>{stream.close();clearTimeout(timer);clearTimeout(taskTimer)}
  },[])
  useEffect(() => {
    const k = current?.chatId;
    if (k && !tabs.includes(k)) setTabs([...tabs, k]);
  }, [current?.chatId]);
  useEffect(() => {
    let live = true;
    db?.chats.filter(c => c.directory).forEach(async c => {
      const w = await api('chats/' + c.chatId + '/workspace').catch(() => null);
      if (live && w) workSet(o => ({
        ...o,
        [c.chatId]: w
      }));
    });
    return () => {
      live = false;
    };
  }, [db]);
  useEffect(() => {
    window.onkeydown = e => {
      if ((e.target as Element)?.closest?.('.ptySurface')&&!e.metaKey)return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        query('');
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
  }, [dark]);
  if (!db) return <div className="empty">{error || '正在连接本地工作台…'}</div>;
  const commands = [...nav.map(([s, n, I]) => [n, I, () => go(s)]), ['新建对话', Plus, () => go('chats/new')], ['切换外观', Sun, () => setTheme(+!dark)], ['切换会话侧栏', PanelLeft, () => side(!sidebar)], ...db.chats.map(c => [c.title, MessagesSquare, () => go('chats/' + c.chatId)])].filter(([s]) => matches(q, s));
  const close = () => pop(null);
  const fresh = (roleId?, directory?, extra = {}) => go('chats/new', {
    roleId,
    directory,
    ...extra
  });
  return <ctx.Provider value={{
    ...db,visit:visit.current,project,openProject,pulse,invalidate,chatPulse,unread,setUnread,theme,setTheme,width,setWidth,command:()=>{query('');pop('cmd')},
    refresh,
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
    mobile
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
 {section === 'chats' ? <Chat /> : <Studio key={path} />}
 <ContextHost/>
 {popup === 'cmd' ? <Modal title="命令面板" close={close}><div onKeyDown={e => {
          const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.commands button')];
          const i = buttons.indexOf(e.target as HTMLButtonElement);
          if (e.key === 'Enter' && i < 0) buttons[0]?.click();
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
          }
        }}><SearchBox q={q} set={query} hint="搜索命令、对话…" /><div className="commands">{commands.map(([s, I, f], i) => <button key={i} onClick={() => {
              close();
              f();
            }}><I />{s}</button>)}</div></div></Modal> : popup}
 {toast && <div role="status" className="toast">{toast}</div>}
 </div></ctx.Provider>;
}
createRoot(document.getElementById('root')!).render(<App />);
