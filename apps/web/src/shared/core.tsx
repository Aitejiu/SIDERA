import React, { useState, useEffect, useRef, useContext, createContext, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search, X, Copy, Bot, CircleAlert, Archive, TriangleAlert, Folder, ArrowUpCircle, Send } from 'lucide-react';
export type Row = Record<string, any>;
/** Generate an RFC 4122 v4 UUID even in non-secure HTTP browser contexts. */
export function id(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') {
    return c.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof c?.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}
export const base = (s = '') => s.split('/').pop() || s,
  clock = (d: string) => new Date(d).toTimeString().slice(0, 5),
  date = (s: string) => new Date(s).toLocaleDateString('zh-CN', {
    month: 'numeric',
    day: 'numeric'
  });
export const canonWorkspacePath = (raw = '') =>
  raw.replace(/\/+$/, '').replace(/^\/private\/(var|tmp)(\/|$)/, '/$1$2');
export const matches = (q: string, ...s: any[]) => s.join(' ').toLowerCase().includes(q.trim().toLowerCase());
export const active = (x: Row) => !x.archived;
export const by = (xs: Row[], k: string, v: any) => xs.find(x => x[k] === v);
export const ctx = createContext<any>(null),
  useApp = () => useContext(ctx);
export function notice(s: string) {
  window.dispatchEvent(new CustomEvent('notice', {
    detail: s
  }));
}
export async function run(f: () => any) {
  try {
    await f();
  } catch (e: any) {
    notice(e.message);
  }
}
let activeMachineScope: string | null = null;
let activeScopeGeneration = 0;
let activeScopeOffline = false;
let offlineHeaderHandler: ((offline: boolean, snapshotAt: string | null) => void) | undefined;

export function setActiveMachineScope(
  machineId: string | null,
  onOfflineHeader?: (offline: boolean, snapshotAt: string | null) => void,
  offline?: boolean
): void {
  const next = machineId?.trim() || null;
  const scopeChanged = next !== activeMachineScope;
  const nextOffline =
    offline !== undefined
      ? next !== null && Boolean(offline)
      : scopeChanged
        ? false
        : activeScopeOffline;
  if (scopeChanged || nextOffline !== activeScopeOffline) {
    activeMachineScope = next;
    activeScopeOffline = nextOffline;
    activeScopeGeneration += 1;
    if (runtimeStream) {
      runtimeStream.close();
      runtimeStream = undefined;
    }
  }
  if (onOfflineHeader !== undefined) {
    offlineHeaderHandler = onOfflineHeader;
  } else if (next === null) {
    offlineHeaderHandler = undefined;
  }
}

export function getActiveScopeGeneration(): number {
  return activeScopeGeneration;
}

export function isActiveScopeOffline(): boolean {
  return activeScopeOffline;
}

function cleanApiPath(path: string): string {
  return path.replace(/^\/+/, '').replace(/^api\/+/, '');
}

function isUnscopedApiPath(cleanPath: string): boolean {
  return (
    cleanPath === 'remote' ||
    cleanPath.startsWith('remote/') ||
    cleanPath.startsWith('remote?') ||
    cleanPath === 'federation' ||
    cleanPath.startsWith('federation/') ||
    cleanPath.startsWith('federation?')
  );
}

export function machineApiUrl(machineId: string | null | undefined, path: string): string {
  const cleanPath = cleanApiPath(path);
  const scope = machineId?.trim() || null;
  if (isUnscopedApiPath(cleanPath) || !scope) {
    return '/api/' + cleanPath;
  }
  return '/api/m/' + encodeURIComponent(scope) + '/' + cleanPath;
}

export function apiUrl(path: string): string {
  return machineApiUrl(activeMachineScope, path);
}

export async function api(path: string, body?: any, method = body === undefined ? 'GET' : 'POST', raw = false) {
  const file = body instanceof File;
  const cleanPath = cleanApiPath(path);
  const requestScope = activeMachineScope;
  const requestGeneration = activeScopeGeneration;
  const r = await fetch(apiUrl(path), {
    method,
    credentials: 'same-origin',
    headers: {
      'X-Sidera-Client': 'ui',
      ...(file ? {
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(body.name),
        'X-Client-Upload-Id': id()
      } : body !== undefined ? {
        'Content-Type': 'application/json'
      } : {})
    },
    body: file ? body : JSON.stringify(body)
  });
  const offlineHeader = r.headers?.get?.('X-Sidera-Machine-Offline');
  const snapshotAt = r.headers?.get?.('X-Sidera-Snapshot-At') ?? null;
  if (
    offlineHeaderHandler &&
    requestScope !== null &&
    requestScope === activeMachineScope &&
    requestGeneration === activeScopeGeneration &&
    !isUnscopedApiPath(cleanPath)
  ) {
    if (offlineHeader === 'snapshot') {
      offlineHeaderHandler(true, snapshotAt);
    } else if (r.ok && r.headers) {
      offlineHeaderHandler(false, null);
    }
  }
  const v = await r.json();
  if (!r.ok) {
    const code = typeof v?.error === 'string' ? v.error : v?.error?.code;
    if (r.status === 401 && code === 'remote_auth_required') {
      window.dispatchEvent(new CustomEvent('sidera:remote-auth-required'));
    }
    throw Object.assign(Error(v.message || v.error?.message || v.error || r.statusText), {
      status: r.status,
      code,
      ...(v && typeof v === 'object' ? { detail: v } : {})
    });
  }
  return raw ? v : v.data;
}
export function useGet(path?: string, version = 0) {
  const [result, set] = useState<any>({});
  useEffect(() => {
    let live = true;
    if (path) api(path).then(data => live && set({
      path,
      data
    })).catch(error => live && set({
      path,
      error
    }));
    return () => {
      live = false;
    };
  }, [path, version]);
  return result.path === path ? result : {};
}
export function saved<T>(k: string, v: T): [T, React.Dispatch<React.SetStateAction<T>>] {
  const pair = useState<T>(() => JSON.parse(localStorage.getItem('astra:' + k) ?? 'null') ?? v);
  useEffect(() => localStorage.setItem('astra:' + k, JSON.stringify(pair[0])), [pair[0]]);
  return pair;
}
export function Icon({
  i: I,
  label,
  doIt,
  className = '',
  ...rest
}: any) {
  return <button type="button" title={label} aria-label={label} className={'icon ' + className} onClick={doIt} {...rest}><I /></button>;
}
/** Copy text via Clipboard API with off-screen textarea fallback for plain HTTP contexts. */
export async function copyText(text: string): Promise<void> {
  let clipboardError: unknown;
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (error) {
      clipboardError = error;
    }
  }
  if (typeof document === 'undefined' || !document.body) {
    throw clipboardError instanceof Error && clipboardError.message
      ? clipboardError
      : new Error('当前浏览器环境不支持自动复制，请长按手动复制');
  }
  const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const copied = typeof document.execCommand === 'function' && document.execCommand('copy');
    if (!copied) {
      throw clipboardError instanceof Error && clipboardError.message
        ? clipboardError
        : new Error('当前浏览器环境不支持自动复制，请长按手动复制');
    }
  } finally {
    textarea.remove();
    if (prevActive && prevActive !== document.body && prevActive.isConnected) {
      prevActive.focus({ preventScroll: true });
    }
  }
}

export function Clip({
  text
}: any) {
  return <Icon i={Copy} label="复制" doIt={() => run(async () => {
    await copyText(text);
    notice('已复制');
  })} />;
}
export const pixelAvatars = [
  ['manager','项目总管','统筹与任务分发'],['marshal','调度指挥','多线协调推进'],
  ['coder','全栈开发','功能编码实现'],['architect','系统架构','技术方案设计'],
  ['reviewer','代码审查','质量与边界把关'],['detective','Bug 排查','故障定位修复'],
  ['qa','测试验证','用例与验收测试'],['designer','UI 设计','界面与交互体验'],
  ['devops','终端运维','构建部署与环境'],['security','安全审计','权限与风险检查'],
  ['researcher','技术调研','资料检索与分析'],['assistant','日常助手','通用问答与杂务']
] as const

export function Avatar({
  role
}: any) {
  const s = role?.avatar?.split(':');
  if(s?.length===2&&s[0]==='pixel'&&pixelAvatars.some(([key])=>key===s[1])){
    return <span className="avatar pixelAvatar"><img src={'/avatars/'+s[1]+'.png'} alt=""/></span>
  }
  return <span className={'avatar a' + (role?.name?.charCodeAt(0) || 0) % 4}>{s?.[0] === 'emoji' ? s[1] : role?.name?.slice(0, 1) || <Bot />}</span>;
}
export function Tabs({
  items,
  value,
  on,
  bar = false
}: any) {
  return <div className={bar ? 'tabs' : 'seg'}>{items.map((x, i) => <button type="button" key={i} aria-pressed={value === i} onClick={() => on(i)}>{x}</button>)}</div>;
}
export function SearchBox({
  q,
  set,
  hint = '搜索'
}: any) {
  return <div className="search line"><Search /><input aria-label={hint} placeholder={hint} value={q} onChange={e => set(e.target.value)} />{q && <Icon label="清空" i={X} doIt={() => set('')} />}</div>;
}
type Confirmation={
  title:string
  description:string
  action:string
  tone?:'default'|'danger'
  icon?:typeof Archive
  detail?:React.ReactNode
}
type Request=Confirmation & {resolve:(value:boolean)=>void,trigger:HTMLElement}
let requestDialog:((request:Request)=>void)|undefined

export function askConfirm(options:Confirmation):Promise<boolean>{
  const trigger=document.activeElement as HTMLElement
  return new Promise(resolve=>{
    if(!requestDialog)return resolve(false)
    requestDialog({...options,resolve,trigger})
  })
}

// Keep secondary confirmations independent of the form or sheet that opened them.
export function ConfirmHost(){
  const [queue,setQueue]=useState<Request[]>([])
  const current=queue[0]
  const target=useRef<HTMLButtonElement>(null)
  useLayoutEffect(()=>{
    requestDialog=request=>setQueue(prev=>[...prev,request])
    return ()=>{requestDialog=undefined}
  },[])
  const finish=(answer:boolean)=>{
    current.resolve(answer)
    setQueue(q=>q.slice(1))
  }
  useLayoutEffect(()=>{
    if(!current)return
    const under=[...document.querySelectorAll<HTMLElement>('#root,.shade:not(.confirmLayer),.popup')].filter(el=>!el.inert)
    under.forEach(el=>el.inert=true)
    target.current?.focus()
    return ()=>{
      under.forEach(el=>el.inert=false)
      current.trigger?.focus({preventScroll:true})
    }
  },[current])
  if(!current)return null
  const danger=current.tone==='danger'
  const Badge=current.icon||(danger?TriangleAlert:current.action.includes('更新')?ArrowUpCircle:current.action.includes('发送')?Send:Archive)
  return createPortal(<div className="shade confirmLayer" onMouseDown={e=>{
    if(e.target===e.currentTarget){e.preventDefault();finish(false)}
  }}>
    <div role="alertdialog" aria-modal aria-labelledby="questionTitle" aria-describedby="questionText" className={'confirmBox'+(danger?' destructive':'')}
      onKeyDown={e=>{
        e.stopPropagation()
        if(e.key==='Escape'){e.preventDefault();finish(false)}
        if(e.key==='Tab'){
          e.preventDefault()
          const buttons=e.currentTarget.querySelectorAll('button')
          buttons[document.activeElement===target.current?0:1].focus()
        }
      }}>
      <div className="confirmBody">
        <span className="confirmBadge"><Badge/></span>
        <h2 id="questionTitle">{current.title}</h2>
        <p id="questionText">{current.description}</p>
        {current.detail}
      </div>
      <div className="modalFoot">
        <button onClick={()=>finish(false)}>取消</button>
        <button className="primary" ref={target} onClick={()=>finish(true)}>{current.action}</button>
      </div>
    </div>
  </div>,document.body)
}

export function Alert({children}:React.PropsWithChildren){
  return children?<div role="alert" className="line"><CircleAlert/>{children}</div>:null
}
export function PathTag({path}:{path:string}){
  return <div className="line pathTag" title={path}><Folder/><code className="cut">{path||'未绑定工作目录'}</code></div>
}
export function ModalFoot({close,left,children}:any){
  return <div className="modalFoot">{left&&<div className="footLeft">{left}</div>}
    <button onClick={close}>取消</button>{children}</div>
}

export function Modal({
  title,
  close,
  children,
  sub, commands=false, drawer = false, wide = false, headerStart = null, onEscape
}: any) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement;
    ;
    (ref.current?.querySelector<HTMLElement>('input:not([type=checkbox]),textarea') || ref.current)?.focus({
      preventScroll: true
    });
    return () => prev?.focus({
      preventScroll: true
    });
  }, []);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      if (document.querySelector('.confirmLayer, .popup')) return;
      const modals = document.querySelectorAll<HTMLElement>('.modal');
      if (modals.length > 0 && modals[modals.length - 1] !== ref.current) return;
      e.preventDefault();
      e.stopPropagation();
      (onEscapeRef.current || closeRef.current)();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  return createPortal(<div className={commands?'shade spotlight':'shade'} onMouseDown={e => {
    if (e.target === e.currentTarget) close();
  }}><div ref={ref} tabIndex={-1} role="dialog" aria-modal aria-label={title} className={'modal '+(drawer?'sheet ': '')+(wide?'wide':'')+(headerStart?' hasHeaderStart':'')} onKeyDown={e => {
      if(e.key==='Tab'&&document.querySelector('.popup'))return
      if (e.key === 'Tab') {
        const all = [...e.currentTarget.querySelectorAll<HTMLElement>('input,button,textarea,[tabindex="0"]')].filter(n => !n.matches(':disabled') && n.offsetHeight);
        let last = all.at(-1);
        if (e.shiftKey && (document.activeElement === all[0] || document.activeElement === ref.current)) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          all[0]?.focus();
        }
      }
    }}>{!commands&&<header className={'line'+(headerStart?' detailHead':'')}>{headerStart&&<div className="detailHeadSlot">{headerStart}</div>}<div className="grow"><h2 className={headerStart?'detailSrTitle':undefined}>{title}</h2>{sub&&<small>{sub}</small>}</div><Icon label="关闭弹窗" i={X} doIt={close} /></header>}<div className="form">{children}</div></div></div>, document.body);
}
export function Pop({
  button,
  children,
  open,
  on,
  width = 256
}: any) {
  const [local, set] = useState(false),
    is = open ?? local,
    change = on || set,
    anchor = useRef<HTMLSpanElement>(null),
    box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!is) return;
    const el = box.current!,
      a = anchor.current!
    const position=()=>{
      const r=a.getBoundingClientRect(),up=r.top>innerHeight/2
      Object.assign(el.style,{
        maxHeight:Math.max(120,(up?r.top:innerHeight-r.bottom)-16)+'px',
        left:Math.max(8,Math.min(innerWidth-el.offsetWidth-8,r.left))+'px',
        bottom:up?innerHeight-r.top+6+'px':'auto',
        top:up?'auto':r.bottom+6+'px'
      })
    }
    position()
    window.addEventListener('resize',position)
    const hide = (e: any) => {
      if (!a.contains(e.target) && !el.contains(e.target)) change(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape'||e.key==='Tab') {
        e.preventDefault();
        e.stopImmediatePropagation();
        change(false);
        a.querySelector('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('keydown', key, true);
    el.querySelector<HTMLElement>('input,button:not(:disabled)')?.focus({
      preventScroll: true
    });
    return () => {
      window.removeEventListener('resize',position)
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [is]);
  return <><span className="anchor" ref={anchor}>{React.cloneElement(button, {
        'aria-expanded': !!is,
        onClick: () => change(!is)
      })}</span>{is && createPortal(<div ref={box} className="popup" style={{
      width
    }} onKeyDown={e => {
      if (['ArrowUp', 'ArrowDown', 'Enter'].includes(e.key)) {
        const els = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')],
          i = els.indexOf(e.target as HTMLButtonElement);
        e.preventDefault();
        if (e.key === 'Enter') els[Math.max(0, i)]?.click();else els[(i + (e.key === 'ArrowDown' ? 1 : -1) + els.length) % els.length]?.focus();
      }
    }}>{children(() => {
      change(false);
      anchor.current?.querySelector('button')?.focus({preventScroll:true});
    })}</div>, document.body)}</>;
}
export function Options({
  options,
  value,
  on,
  close
}: any) {
  const [q, set] = useState('');
  return <>{options.length > 3 && <SearchBox q={q} set={set} />}<div role="listbox">{options.filter(x => matches(q, x.label, x.hint)).map((x, i) => <button key={i} role="option" aria-selected={x.id === value} disabled={x.disabled} onClick={() => {
        close();
        on(x.id, x);
      }}>{x.icon}<span className="grow">{x.label}{x.hint && <small>{x.hint}</small>}</span>{x.id === value && <Check />}</button>)}</div>{!options.length && <small>暂无可选项</small>}</>;
}
export function Pick({
  options,
  value,
  on,
  label,
  button,
  ...props
}: any) {
  const opts = options.map(x => typeof x === 'string' ? {
    label: x,
    id: x
  } : x);
  return <Pop width={310} {...props} button={button || <button className="pick" aria-label={label}><span className="cut grow">{opts.find(x => x.id === value)?.label || value || label}</span><ChevronDown /></button>}>{close => <Options {...{
      options: opts,
      value,
      on,
      close
    }} />}</Pop>;
}
export function Field({
  label,
  value,
  on,
  multi = false,
  ...props
}: any) {
  let El = multi ? 'textarea' : 'input';
  return <label>{label}{React.createElement(El, {
      value: value ?? '',
      onChange: e => on(e.target.value),
      ...props
    })}</label>;
}
export function Empty({
  children = '暂无记录'
}: any) {
  return <div className="empty">{children}</div>;
}
export function Menu({
  items,
  button
}: any) {
  return <Pop button={button}>{close => items.filter(Boolean).map(([I, s, f], i) => <button key={i} onClick={() => {
      close();
      run(f);
    }}><I />{s}</button>)}</Pop>;
}
export const permissions = {
  'full-access': '全自动',
  auto: '询问确认',
  'accept-edits': '自动接受编辑',
  plan: '只读规划',
  inherit: '继承本机配置'
};
export const modes = (rt: any) => Object.entries(permissions).map(([id, label]) => ({
  id,
  label,
  disabled: !rt?.capabilities?.permissionModes?.constraints?.supportedModes?.includes(id)
}));

let runtimeStream:EventSource|undefined
let offlineRuntimeEvents:(EventTarget & { close: () => void }) | undefined
export function runtimeEvents(){
  if (activeScopeOffline) {
    if (!offlineRuntimeEvents) {
      offlineRuntimeEvents = Object.assign(new EventTarget(), {
        close: () => undefined,
        readyState: 2
      });
    }
    return offlineRuntimeEvents as unknown as EventSource;
  }
  return runtimeStream??=new EventSource(apiUrl('ui-events'))
}
