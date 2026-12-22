import {contextMenu,copyText,ExternalApps} from '../../shared/ContextMenu'
import {Copy,GitCompare as Compare} from 'lucide-react'
import {useTerminal} from './workspace-terminal/WorkspaceTerminal'
import {Rich} from '../../shared/Rich'
import {LevelTrail} from '../../shared/LevelTrail'
import { useEffect, useState } from 'react';
import { GitBranch, Folder, FileCode, ArrowLeft, X, Maximize2, Minimize2, ChevronDown, AtSign, RefreshCw, ExternalLink, Download, Send } from 'lucide-react';
import { useApp, useGet, api, apiUrl, run, base, by, matches, saved, SearchBox, Tabs, Icon, Pick, Clip, Empty } from '../../shared/core';
export function useTree(dir, k, deep, opened: string[] = [], tick = 0) {
  const [tree, T] = useState<any[]>([]);
  useEffect(() => {
    let live = true,
      count = 0;
    async function walk(path = ''): Promise<any[]> {
      if (!live || count++ > 80) return [];
      const query = k ? 'chats/' + k + '/workspace/tree?' : 'workspace-tree?directory=' + encodeURIComponent(dir) + '&';
      const {
        entries
      } = await api(query + 'path=' + encodeURIComponent(path));
      return (await Promise.all(entries.map(async x => [x, ...(x.expandable && !x.ignoredOrHeavy && (deep || opened.includes(x.path)) ? await walk(x.path) : [])]))).flat();
    }
    if (dir) run(async () => {
      const rows = await walk();
      if (live) T(rows);
    });
    return () => {
      live = false;
    };
  }, [dir, k, deep, opened.join('|'), tick]);
  return tree;
}
export function Drawer({
  drawer,
  open,
  dir,
  preview,
  last,
  setAttach,
  trailMode,
  trailBack,
  onBackToTreeDir,
  openDiffFile
}: any) {
  const app = useApp();
  const {
      current,
      apps,pop,
      work,
      refresh,
      federation
    } = app,
    shareTools = app.workspaceShareTools || {},
    WorkspaceDirectoryUpload = shareTools.WorkspaceDirectoryUpload || (() => null),
    WorkspacePreviewActions = shareTools.WorkspacePreviewActions || (() => null),
    WorkspaceShareModal = shareTools.WorkspaceShareModal || (() => null),
    downloadWorkspaceEntry = shareTools.downloadWorkspaceEntry || (() => undefined),
    hasOnlineShareTargets = shareTools.hasOnlineShareTargets || (() => false),
    k = current.chatId,
    p = 'chats/' + k,
    w = work[k],
    git = w?.git,
    {
      tab,
      file,
      line,
      exec
    } = drawer;
  const {rememberNative}=useTerminal()
  const [full,setFull]=useState(false)
  const [source,showSource]=useState(false)
  const [shareTarget,setShareTarget]=useState<{path:string;isFolder:boolean}|null>(null)
  const hasOtherOnline=hasOnlineShareTargets(federation)
  useEffect(()=>showSource(Boolean(line)),[file,line])
  useEffect(()=>{
    if(!full)return
    function exit(e:KeyboardEvent){
      if(e.key==='Escape'&&!e.defaultPrevented&&!e.isComposing&&!document.querySelector('.popup,.modal,.traceView')){
       e.preventDefault();e.stopPropagation();setFull(false)
      }
    }
    document.addEventListener('keydown',exit)
    return ()=>document.removeEventListener('keydown',exit)
  },[full])
  const markdown=/\.(md|markdown|mdx)$/i.test(file||'')
  const [ide, I] = saved('ide', 'cursor'),
    [q, Q] = useState(''),
    [folders, D] = useState<string[]>([]),
    [split, S] = useState(0),
    [width, W] = saved('reviewWidth', 530),
    [tick, T] = useState(0);
  const {
    data: snap,
    error: err
  } = useGet(tab === 2 && exec ? p + '/executions/' + exec + '/turn-snapshot' : undefined, tick);
  const files = (exec ? snap?.files : git?.changedFiles) || [],
    path = f => f.file || f.path,
    missingFile = Boolean(file && !files.some(f => path(f) === file)),
    choice = file ? files.find(f => path(f) === file) : files[0];
  const currentFile = tab === 0 ? file : tab === 2 && choice ? path(choice) : undefined;
  const image = /\.(png|jpg|jpeg|webp|gif)$/i.test(file),
    url = p + '/workspace/file-preview?path=' + encodeURIComponent(file);
  const {
    data,
    error
  } = useGet(tab === 0 && file && !image ? url : undefined, tick);
  const tree = useTree(tab === 0 ? dir : '', k, !!q || !!error, folders, tick);
  const launch = (appId = ide) => run(async()=>{
    const terminal=by(apps,'id',appId)?.kind==='terminal'
    await api(p+'/workspace/open-local',terminal?{appId}:{appId,relativePath:currentFile,line:line||undefined})
    if(terminal)rememberNative(appId)
    else I(appId)
  });
  function fileMenu(file,isFolder=false,changed=false){
   return contextMenu([
    [AtSign,'引用到对话 (@file)',()=>{setAttach(xs=>[...new Set([...xs,file])]);open(null);document.querySelector<HTMLTextAreaElement>('.compose textarea')?.focus()}],
    !isFolder&&[FileCode,'查看文件',()=>preview(file)],
    (changed||git?.changedFiles?.some(f=>path(f)===file))&&[Compare,'查看 Diff',()=>openDiffFile?openDiffFile(file,'tree'):open({tab:2,file})],
    [Download,'下载到当前设备',()=>downloadWorkspaceEntry({chatId:k,filePath:file,isFolder})],
    hasOtherOnline&&[Send,'发送到其他机器…',()=>setShareTarget({path:file,isFolder})],
    [Copy,'复制相对路径',()=>copyText(file),'divider'],
    [ExternalLink,'在外部编辑器 / 终端打开',()=>pop(<ExternalApps chat={current} path={file}/>)]
   ])
  }
  const code = data?.content || '';
  const filePath = (drawer?.file || '');
  const pathParts = filePath.split('/').filter(Boolean);
  const baseFile = pathParts[pathParts.length - 1] || filePath;
  const isPreview = trailMode === 'preview' || (trailMode === undefined && Boolean(filePath));
  const backToTree = (prefix?: string) => {
    if (prefix) {
      const chain = prefix.split('/').filter(Boolean);
      const dirs = chain.map((_, i) => chain.slice(0, i + 1).join('/'));
      D((prev: string[]) => [...new Set([...prev, ...dirs])]);
    }
    if (onBackToTreeDir) {
      onBackToTreeDir(prefix);
      return;
    }
    open({ tab: 0 });
  };
  const computedTrailBack = trailBack || (isPreview
    ? (drawer?.tab === 2 && drawer?.from === 'git'
      ? { label: 'Git 变更', ariaLabel: '返回 Git 变更', onClick: () => open({ tab: 1 }) }
      : { label: '文件树', ariaLabel: '返回文件树', onClick: () => backToTree() })
    : { label: '对话', ariaLabel: '返回对话', onClick: () => open(null) });
  const trailAncestors = isPreview && pathParts.length > 1
    ? pathParts.slice(0, -1).map((part, index) => ({
        key: 'dir-' + index,
        label: part,
        onClick: () => backToTree(pathParts.slice(0, index + 1).join('/'))
      }))
    : [];
  const trailCurrent = isPreview
    ? (drawer?.tab === 2 ? `${baseFile || filePath || '预览'} · Diff` : (baseFile || filePath || '预览'))
    : (drawer?.tab === 0 ? '文件树' : drawer?.tab === 1 ? 'Git 变更' : '变更对比');
  return <aside className={full?"drawer immersive":"drawer"} style={{
    width
  }}>
 <div className="resize" onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)} onPointerMove={e => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) W(Math.max(340, innerWidth - e.clientX));
    }} />
 <header className="line"><Tabs bar items={['文件树','Git 变更 '+(git?.dirtySummary?.total??0),'变更对比']} value={tab} on={i=>open({tab:i,exec:i===2?last:null})}/><div className="grow"/>
 <div className="dual line"><button onClick={() => launch()} title="在本地打开"><ExternalLink /><span>{by(apps, 'id', ide)?.name || '打开'}</span></button><Pick button={<button aria-label="选择打开方式"><ChevronDown /></button>} options={apps.filter(x=>x.kind!=='terminal'||x.available).map(x => ({
          id: x.id,
          label: x.name,
          disabled: !x.available
        }))} value={ide} on={v => {
          launch(v);
        }} /></div>
 <Icon i={RefreshCw} label="刷新工作区" doIt={() => {
        T(tick + 1);
        run(refresh);
      }} /><Icon label={full?'退出全屏':'全屏'} i={full?Minimize2:Maximize2} doIt={()=>setFull(!full)}/><Icon label="收起工作区" i={X} doIt={() => open(null)} /></header>
 <LevelTrail className="strip drawerTrail" ariaLabel="工作区路径" back={computedTrailBack} ancestors={trailAncestors} current={trailCurrent} currentTitle={filePath||undefined}/>

 {tab === 0 && !file && <><div className="peerTreeTools"><SearchBox q={q} set={Q} hint="搜索工作区文件" /><WorkspaceDirectoryUpload chatId={k} targetSubdir={folders.length ? folders[folders.length - 1] : ''} onUploaded={() => { T(tick + 1); run(refresh); }} /></div><div className="scroll tree">{tree.filter(x => matches(q, x.path) && (q.trim().includes('.git') || (x.path !== '.git' && !x.path.startsWith('.git/')))).map(x => <button key={x.path} data-nav-key={'tree:' + x.path} className={x.ignoredOrHeavy ? 'heavyEntry' : ''} {...fileMenu(x.path,x.kind==='directory')} style={{
          paddingLeft: q ? 12 : 14 * x.path.split('/').length
        }} onClick={() => x.kind === 'directory' ? D(folders.includes(x.path) ? folders.filter(v => v !== x.path && !v.startsWith(x.path + '/')) : [...folders, x.path]) : preview(x.path)}>{x.kind === 'directory' ? <Folder /> : <FileCode />}<span className="grow cut">{q ? x.path : x.name}</span><small>{x.sizeBytes != null ? x.sizeBytes + ' B' : ''}</small></button>)}</div></>}
 {tab === 0 && file && <><div className="line strip drawerTools">{markdown&&<Tabs value={Number(source)} on={v=>showSource(Boolean(v))} items={['预览','源码']}/>} <Icon i={AtSign} label="引用文件" doIt={() => {
          setAttach(old=>[...new Set([...old,file+(line&&(!markdown||source)?':'+line:'')])]);
          open(null);
        }} /><WorkspacePreviewActions chatId={k} filePath={file} onShare={() => setShareTarget({path:file,isFolder:false})} /><Clip text={code || file} /></div>
 {error ? <div className="form">路径不可用 · 同名文件{tree.filter(x => x.name === base(file)).map(x => <button key={x.path} onClick={() => preview(x.path)}>{x.path}</button>)}</div> : image ? <img src={apiUrl(url)} /> : markdown&&!source?<div className="scroll document"><Rich text={code} preview={(path,n)=>{
 const relative=file.split('/').slice(0,-1)
 for(const part of path.split('/')){if(part==='..')relative.pop();else if(part&&part!=='.')relative.push(part)}
 preview(relative.join('/'),n)
 }}/></div>: <div className="scroll mono">{code.split('\n').map((s, i) => <div key={i} ref={el => {
          if (el && i + 1 === line) el.scrollIntoView({
            block: 'center'
          });
        }} className={i+1>=line && i+1<=(drawer.end||line) ? 'on' : ''} onClick={() => preview(file, i + 1)}><i>{i + 1}</i><span>{s.split(/(\b(?:function|const|let|return|import|async|await|class|export|throw|new)\b|"[^"]*"|'[^']*'|\/\/.*$)/g).map((x,j)=>j%2?<em key={j}>{x}</em>:x)}</span></div>)}</div>}</>}
 {tab === 1 && <div className="form"><b><GitBranch /> {git?.branch} · {git?.headShortSha}</b>{git?.changedFiles?.map(f => <button key={path(f)} data-nav-key={'gitfile:' + path(f)} {...fileMenu(path(f),false,true)} onClick={() => openDiffFile ? openDiffFile(path(f),'git') : open({
        tab: 2,
        file: path(f)
      })}>{f.status} {path(f)}</button>)}{!git?.changedFiles?.length && <Empty>{git?.statusAvailable ? '工作区干净，暂无未提交变更' : 'Git 状态不可用'}</Empty>}</div>}
 {tab === 2 && <><div className="line strip wrap"><Tabs items={['本轮变更', '工作区未提交']} value={exec ? 0 : 1} on={v => open({
          tab: 2,
          exec: v ? null : last
        })} /><div className="grow" /><Tabs items={['Unified', 'Split']} value={split} on={v => {
          S(v);
          W(v ? Math.round(innerWidth * .55) : 530);
        }} /></div>
 {missingFile ? <Empty>此变更已不存在</Empty> : choice ? <><div className="strip line"><Pick label="对比文件" value={path(choice)} on={v => openDiffFile ? openDiffFile(v, drawer.from==='git'?'git':(drawer.from==='tree'?'tree':(drawer.from==='diff'?'diff':'chat')), exec, true) : open({
            ...drawer,
            file: v
          })} options={files.map(f => ({
            label: path(f) + '  +' + (f.additions ?? 0) + ' −' + (f.deletions ?? 0),
            id: path(f)
          }))} /><Clip text={choice.patch || path(choice)} /></div>
 {choice.patch ? <Patch text={choice.patch} split={split} /> : <button onClick={() => preview(path(choice))}>未提供差异 · 查看当前文件</button>}</> : <Empty>{err?.message || '暂无变更'}</Empty>}</>}
 {shareTarget && <WorkspaceShareModal sourcePath={shareTarget.path} isFolder={shareTarget.isFolder} sourceChatId={k} directory={dir || current?.directory || ''} close={() => setShareTarget(null)} />}
 </aside>;
}
function Patch({
  text,
  split
}: any) {
  let a = 0,
    b = 0,
    minus: any[] = [],
    plus: any[] = [],
    rows: any[] = [];
  function flush() {
    for (let i = 0; i < Math.max(minus.length, plus.length); i++) rows.push([minus[i], plus[i]]);
    minus = [];
    plus = [];
  }
  for (const s of text.split('\n')) {
    let h = s.match(/^@@ -(\d+).*?\+(\d+)/);
    if (h) {
      flush();
      a = +h[1];
      b = +h[2];
      rows.push([s]);
      continue;
    }
    if (!a && !b) continue;
    if (s.startsWith('-')) {
      let v = [a++, null, s];
      split ? minus.push(v) : rows.push([v]);
    } else if (s.startsWith('+')) {
      let v = [null, b++, s];
      split ? plus.push(v) : rows.push([v]);
    } else {
      flush();
      rows.push(split ? [[a++, null, s], [null, b++, s]] : [[a++, b++, s]]);
    }
  }
  flush();
  return <div className="mono scroll">{rows.map((row, i) => typeof row[0] === 'string' ? <div key={i} className="hunk">{row[0]}</div> : <div key={i} className="pair">{row.map((v, j) => <div key={j} className={v?.[2][0] === '+' ? 'added' : v?.[2][0] === '-' ? 'removed' : ''}><i>{v?.[0] ?? (split ? v?.[1] : '')}</i>{!split && <i>{v?.[1]}</i>}<span>{v?.[2]}</span></div>)}</div>)}</div>;
}
