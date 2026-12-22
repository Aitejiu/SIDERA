import {askConfirm} from '../../shared/core'
import {useShareDraft,compose,parseShare,stage,visibleText} from '../../shared/shareText'
import {useTerminal} from './workspace-terminal/WorkspaceTerminal'
import {usePageVisible} from '../../shared/page-visibility'
import { useState, useEffect, useRef } from 'react';
import { ArrowUp, ArrowDown, AtSign, Terminal, Plus, Command, WandSparkles, SquarePen, Shrink, ImagePlus, FileUp, FolderOpen, ShieldCheck, Gauge, ChevronDown, ListChecks, Square, X, Brain, FilePlus, Check, Pencil, CornerUpLeft, FileCode, Orbit, GitBranch, Layers, Bug, GitCompare, ListTodo, TriangleAlert, RotateCcw, Play, Inbox, HelpCircle, Copy } from 'lucide-react';
import { SearchBox,api, apiUrl, id, run, notice, by, active, base, matches, Icon, Pop, Options, Pick, Avatar, Field, useApp, useGet, modes, permissions, copyText } from '../../shared/core';
import { Todo } from './Chat';
import { useTree } from './Drawer';
import { beginTransfer, cancelTransfer, convertImageToVisionPng, currentApiPrefix, failTransfer, finishTransfer, formatBytes, isRasterImageFile, isTransferCancelledError, scopedApi, uploadChatFile, type ChatUploadOutcome } from '../../shared/upload-client';
import { TargetMachinePicker, resolveDefaultTargetMachineId, getPanoramaMachines } from '../../shared/panorama-widgets';
type PendingUpload = any;
function useEmptyComposerUploads() {
  const state = useRef({
    pending: [] as any[],
    dropProps: {} as Record<string, unknown>,
    clear: () => undefined,
    clearSubmitted: () => undefined,
    update: () => undefined,
    openImagePicker: () => undefined,
    openDocumentPicker: () => undefined
  });
  return state.current;
}
const ACTIVE_STATUSES = ['preparing', 'running', 'accepted', 'dispatching', 'waiting', 'waiting_approval'];
const STALL_THRESHOLD_MS = 20_000;
const PRESENCE_HEARTBEAT_MS = 8_000;
const INBOX_REFRESH_MS = 4_000;
interface OrchestrationInbox {
  readonly parkedCount: number;
  readonly runningDispatchesCount: number;
}
function parseOrchestrationInbox(raw: unknown): OrchestrationInbox | null {
  if (!raw || typeof raw !== 'object') return null;
  const wrapped = 'data' in raw ? (raw as { data?: unknown }).data : undefined;
  const body = (wrapped && typeof wrapped === 'object' ? wrapped : raw) as Record<string, unknown>;
  if (typeof body.parkedCount !== 'number' || !Number.isFinite(body.parkedCount)) return null;
  return {
    parkedCount: Math.max(0, Math.floor(body.parkedCount)),
    runningDispatchesCount:
      typeof body.runningDispatchesCount === 'number' && Number.isFinite(body.runningDispatchesCount)
        ? Math.max(0, Math.floor(body.runningDispatchesCount))
        : 0
  };
}
function reportPresence(chatId: string, isActive: boolean, reason: 'typing' | 'message_sent' | 'idle') {
  void fetch(apiUrl('cli/orchestration/presence'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Sidera-Client': 'ui' },
    body: JSON.stringify({ chatId, active: isActive, reason })
  }).catch(() => undefined);
}
function applySettingsPatch(current: Record<string, any>, patch: Record<string, any>) {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
}
const AUTONOMY_OPTIONS = [
  { id: 'plan_then_merge_gate', label: '先报安排 · 合入前等我', hint: '先确认简要安排，中间自动闭环，合入前等你拍板' },
  { id: 'auto_until_merge_gate', label: '直接放手 · 合入前等我', hint: '贴出安排后直接开干，全部验收通过后合入前等你' },
  { id: 'full_local_auto', label: '全自动合入本地主干', hint: '验收全绿后自动合入本地主干并归档，绝不擅自推送远端' }
] as const;

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return sec + 's';
  return Math.floor(sec / 60) + 'm ' + String(sec % 60).padStart(2, '0') + 's';
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function recordOrder(record: any, index: number): number {
  return typeof record?.sequence === 'number' && Number.isFinite(record.sequence) ? record.sequence : index;
}

export function Composer({
  data,
  draft,
  write,
  editDir,attach,setAttach,
  dir,setDir,
  reload,
  bottom,
  jump
}: any) {
  const app = useApp();
  const {
    current: c,work,
    roles,
    rt,
    res,
    configs,
    seed,
    refresh,
    refreshChats,
    go,
    fresh,
    pulse,
    invalidate,
    federation
  } = app;
  const {quotes,setQuotes}=useTerminal()
  const [rid, R] = useState(c?.roleId || seed.roleId || roles.find(active)?.roleId),
    role = by(roles, 'roleId', rid),
    legacyCfg = Array.isArray(configs) ? by(configs, 'runtimeConfigId', role?.runtimeConfigId) : undefined,
    runtime = by(rt, 'runtimeId', role?.runtimeId ?? legacyCfg?.runtimeId);
  const resolvedModel = role?.model ?? legacyCfg?.model;
  const resolvedThinking = role?.thinking ?? legacyCfg?.thinking;
  const [settings, S] = useState(c?.settings || {}),
    model = settings.model || resolvedModel,
    variant = settings.thinking?.variant || resolvedThinking?.variant || model?.variant,
    perm = settings.permissionMode || role?.permissionMode || runtime?.capabilities.permissionModes?.constraints?.defaultMode;
  const {
      data: auth
    } = useGet(runtime && 'runtimes/' + runtime.runtimeId + '/auth-status'),
    models = auth?.models || [],
    selected = model?.modelId
      ? models.find(m => m.modelId === model.modelId && (!model.providerId || m.providerId === model.providerId)) ||
        by(models, 'modelId', model.modelId)
      : undefined,
    hasChatModelOverride = Boolean(settings?.model || settings?.thinking?.variant);
  const [panel, P] = useState(''),
    [expanded, E] = useState(false),
    [busy, wait] = useState(false),
    [recovering, setRecovering] = useState(false),
    [now, setNow] = useState(() => Date.now()),
    field = useRef<HTMLTextAreaElement>(null);
  const k = c?.chatId,
    p = 'chats/' + k,
    t = c?.todoSummary,
    usage = data.records.findLast(x => x.data?.contextWindow)?.data;
  const scopePrefixNow = currentApiPrefix();
  const useUploads = typeof app.useComposerUploadsHook === 'function' ? app.useComposerUploadsHook : useEmptyComposerUploads;
  const uploads = useUploads({ chatId: k, scopePrefix: scopePrefixNow });
  const federated = Boolean(federation?.isFederated);
  const fedMachines = federated ? getPanoramaMachines(federation) : [];
  const [targetMachineId, setTargetMachineId] = useState<string>(() =>
    resolveDefaultTargetMachineId(federation, seed?.machineId)
  );
  const attemptedTargetRef = useRef('');
  const targetMachine = fedMachines.find(m => m.machineId === targetMachineId);
  const targetIsSelf = Boolean(
    targetMachine?.isSelf ||
      (federation?.selfMachine?.machineId && targetMachineId === federation.selfMachine.machineId)
  );
  useEffect(() => {
    if (!federated || k) return;
    if (targetMachineId && fedMachines.some(m => m.machineId === targetMachineId)) return;
    const next = resolveDefaultTargetMachineId(federation, seed?.machineId);
    if (next && next !== targetMachineId) setTargetMachineId(next);
  }, [seed?.machineId, federated, k, targetMachineId, fedMachines, federation]);
  useEffect(() => {
    if (!federated || k || !targetMachineId) return;
    const activeId = federation?.activeScopeMachineId || federation?.selfMachine?.machineId || '';
    if (targetMachineId === activeId) return;
    if (attemptedTargetRef.current === targetMachineId) return;
    attemptedTargetRef.current = targetMachineId;
    federation?.selectMachine?.(targetIsSelf ? null : targetMachineId);
  }, [federated, k, targetMachineId, federation?.activeScopeMachineId, federation?.selfMachine?.machineId, targetIsSelf]);
  useEffect(() => {
    if (!federated || k) return;
    const list = roles || [];
    if (list.some(r => r.roleId === rid && !r.archived)) return;
    const first = list.find(active);
    if (first) {
      R(first.roleId);
    } else {
      R(undefined);
      S({});
    }
  }, [federated, roles, rid, k]);
  function changeTargetMachine(nextId: string) {
    if (!nextId || nextId === targetMachineId) return;
    // Persist the plain-text draft before the scope change remounts <App />, then replace
    // the whole seed so no old directory/role/text/tag/parentChatId can resurrect.
    try {
      sessionStorage.setItem('draftnew', String(draft ?? ''));
    } catch {}
    setTargetMachineId(nextId);
    attemptedTargetRef.current = nextId;
    const nextMachine = fedMachines.find(m => m.machineId === nextId);
    const selfId = federation?.selfMachine?.machineId || fedMachines.find(m => m.isSelf)?.machineId;
    const nextIsSelf = Boolean(nextMachine?.isSelf || nextId === selfId);
    const scopeId = nextIsSelf ? null : nextId;
    if (federation?.openScopedTarget) {
      federation.openScopedTarget(scopeId, 'chats/new', { seed: { machineId: nextId } });
    } else {
      federation?.selectMachine?.(scopeId);
    }
    setAttach([]);
    createdChatRef.current = null;
    uploads.clear();
    setDir?.('');
  }
  const settingsKey = JSON.stringify(c?.settings ?? null);
  const prevChatIdRef = useRef<string | undefined>(k);
  const chatRef = useRef<string | undefined>(k);
  chatRef.current = k;
  const uploadsRef = useRef(uploads);
  uploadsRef.current = uploads;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const createdChatRef = useRef<{
    chatId: string;
    scopePrefix: string;
    revision: number;
    appliedRoleId?: string;
    appliedSettingsSig: string | null;
  } | null>(null);
  const prevScopePrefixRef = useRef(scopePrefixNow);
  useEffect(() => {
    if (prevScopePrefixRef.current !== scopePrefixNow) {
      createdChatRef.current = null;
      prevScopePrefixRef.current = scopePrefixNow;
    }
  }, [scopePrefixNow]);
  useEffect(() => {
    if (k) createdChatRef.current = null;
  }, [k]);
  const routeToken = k ?? 'new';
  const routeTokenRef = useRef(routeToken);
  routeTokenRef.current = routeToken;
  useEffect(() => {
    const switchedFromSaved = Boolean(prevChatIdRef.current && !k);
    prevChatIdRef.current = k;
    if (!k) {
      if (switchedFromSaved) S({});
      return;
    }
    const next = c?.settings ? { ...c.settings } : {};
    S(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, [k, c?.revision, settingsKey]);
  const isManagerChat = Boolean(k && !c?.parentChatId && role?.studioAuthority);
  const hasDraft = draft.trim().length > 0;
  const pageVisible = usePageVisible();
  const presenceActiveChat = useRef<string | undefined>(undefined);
  const sentDraftRef = useRef(false);
  useEffect(() => {
    if (isManagerChat && k && hasDraft && pageVisible) {
      sentDraftRef.current = false;
      presenceActiveChat.current = k;
      reportPresence(k, true, 'typing');
      const timer = setInterval(() => reportPresence(k, true, 'typing'), PRESENCE_HEARTBEAT_MS);
      return () => clearInterval(timer);
    }
    const shouldRelease = Boolean(isManagerChat && k && presenceActiveChat.current === k && !sentDraftRef.current);
    presenceActiveChat.current = undefined;
    sentDraftRef.current = false;
    if (shouldRelease && k) reportPresence(k, false, 'idle');
  }, [isManagerChat, k, hasDraft, pageVisible]);
  const [inboxState, setInboxState] = useState<{ chatId: string; data: OrchestrationInbox } | null>(null);
  const [inboxFlushing, setInboxFlushing] = useState(false);
  const [btwState, setBtwState] = useState<{
    chatId: string;
    question: string;
    loading: boolean;
    answer: string | null;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    setBtwState(null);
  }, [k]);
  const inboxSeq = useRef(0);
  const inbox = isManagerChat && inboxState && inboxState.chatId === k ? inboxState.data : null;
  const shouldPollInbox = Boolean(
    isManagerChat && k && inbox && (inbox.parkedCount > 0 || inbox.runningDispatchesCount > 0)
  );
  async function loadInbox(chatId: string, isLive: () => boolean = () => true) {
    const seq = ++inboxSeq.current;
    const res = await fetch(apiUrl('cli/orchestration/inbox?chatId=' + encodeURIComponent(chatId)), {
      headers: { 'X-Sidera-Client': 'ui' }
    }).catch(() => undefined);
    if (!isLive() || seq !== inboxSeq.current || !res) return;
    if (!res.ok) {
      if (res.status === 404) setInboxState(null);
      return;
    }
    const json = await res.json().catch(() => null);
    if (!isLive() || seq !== inboxSeq.current) return;
    const parsed = parseOrchestrationInbox(json);
    setInboxState(parsed ? { chatId, data: parsed } : null);
  }
  useEffect(() => {
    setInboxFlushing(false);
  }, [k]);
  useEffect(() => {
    if (!isManagerChat || !k) {
      inboxSeq.current += 1;
      setInboxState(null);
      return;
    }
    if (!pageVisible) return;
    let live = true;
    void loadInbox(k, () => live);
    return () => {
      live = false;
    };
  }, [isManagerChat, k, pulse, pageVisible]);
  useEffect(() => {
    if (!shouldPollInbox || !k || !pageVisible) return;
    let live = true;
    const timer = setInterval(() => {
      void loadInbox(k, () => live);
    }, INBOX_REFRESH_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [shouldPollInbox, k, pageVisible]);
  const flushInbox = () => {
    if (!k || inboxFlushing) return;
    const targetChatId = k;
    run(async () => {
      setInboxFlushing(true);
      try {
        await api('cli/orchestration/inbox/flush', { chatId: targetChatId });
        await loadInbox(targetChatId, () => chatRef.current === targetChatId);
        await refresh();
        if (chatRef.current === targetChatId) reload();
      } finally {
        if (chatRef.current === targetChatId) setInboxFlushing(false);
      }
    });
  };
  const card=useShareDraft(k)
  useEffect(()=>{if(card)field.current?.focus()},[card])
  const queue = data.inputs.filter(x => ['queued', 'pending', 'submitted'].includes(x.status)),
    activeInput = data.inputs.findLast(x => ACTIVE_STATUSES.includes(x.status)),
    running = !!activeInput;
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, activeInput?.inputId]);
  const startedAtMs = running
    ? (parseTimestamp(activeInput?.updatedAt) ?? parseTimestamp(activeInput?.createdAt) ?? now)
    : now;
  const lastRecord = running
    ? data.records.findLast((rec) => {
        if (!rec) return false;
        if (activeInput?.executionId) return rec.executionId === activeInput.executionId;
        return rec.data?.inputId === activeInput?.inputId && rec.kind !== 'input.submitted';
      })
    : undefined;
  const lastRecordMs = parseTimestamp(lastRecord?.createdAt);
  const lastActivityMs =
    running && lastRecordMs !== undefined && lastRecordMs > startedAtMs ? lastRecordMs : startedAtMs;
  const elapsedMs = running ? Math.max(0, now - startedAtMs) : 0;
  const idleMs = running ? Math.max(0, now - lastActivityMs) : 0;
  const idleSec = Math.floor(idleMs / 1000);
  const stalled = running && idleMs >= STALL_THRESHOLD_MS;
  const phaseLabel =
    activeInput?.status === 'preparing'
      ? '正在启动运行环境…'
      : activeInput?.status === 'waiting' || activeInput?.status === 'waiting_approval'
        ? '等待响应…'
        : '正在执行…';

  const latestInput = data.inputs.length
    ? [...data.inputs].sort((a, b) => (a.queueOrder ?? 0) - (b.queueOrder ?? 0)).at(-1)
    : undefined;
  const isPaused = !!c?.queuePaused;
  const latestRejected = latestInput?.status === 'rejected';
  let lastPausedIdx = -1;
  let lastResumedIdx = -1;
  let lastRejectedIdx = -1;
  let lastRejectedRecord: any;
  let matchingRejectedRecord: any;
  data.records.forEach((rec, idx) => {
    const order = recordOrder(rec, idx);
    if (rec?.kind === 'queue.paused') lastPausedIdx = order;
    else if (rec?.kind === 'queue.resumed') lastResumedIdx = order;
    else if (rec?.kind === 'input.rejected') {
      lastRejectedIdx = order;
      lastRejectedRecord = rec;
      if (latestInput && rec.data?.inputId === latestInput.inputId) matchingRejectedRecord = rec;
    }
  });
  const recentRejection =
    lastRejectedRecord !== undefined &&
    lastRejectedIdx > lastPausedIdx &&
    lastRejectedIdx > lastResumedIdx
      ? lastRejectedRecord
      : undefined;
  const showRecovery = !!k && (isPaused || latestRejected);
  const rejectionSource = latestRejected ? (matchingRejectedRecord ?? lastRejectedRecord) : recentRejection;
  const rejectionReason = latestRejected
    ? (rejectionSource?.data?.reasonCode || latestInput?.reasonCode || 'start_rejected')
    : rejectionSource?.data?.reasonCode;
  const rejectionDetail = latestRejected
    ? (rejectionSource?.data?.errorMessage || latestInput?.errorMessage || '')
    : (rejectionSource?.data?.errorMessage || '');
  const wasStoppedBeforeDispatch = rejectionReason === 'interrupted_before_dispatch';
  const recoveryTitle = latestRejected || recentRejection
    ? wasStoppedBeforeDispatch
      ? '执行已停止'
      : '上一条消息未能启动'
    : '对话已停止，排队消息已暂停';
  const recoveryDetail =
    latestRejected || recentRejection
      ? rejectionDetail ||
        (wasStoppedBeforeDispatch
          ? (queue.length ? '队列已暂停，可随时恢复继续。' : '已在运行环境启动前停止。')
          : '')
      : queue.length > 0
        ? `当前有 ${queue.length} 条排队消息等待继续。`
        : '队列已暂停，恢复后将继续处理后续消息。';
  const canResume = isPaused;
  const canRetry =
    queue.length === 0 &&
    latestInput?.kind === 'message' &&
    (latestInput.status === 'rejected' || latestInput.status === 'failed') &&
    typeof latestInput.text === 'string' &&
    latestInput.text.trim() !== '';

  const stopRun = () =>
    run(async () => {
      if (!k || recovering) return;
      setRecovering(true);
      try {
        await api(p + '/stop', { operationId: id() });
        await refresh();
        reload();
      } finally {
        setRecovering(false);
      }
    });
  const resumeQueue = () =>
    run(async () => {
      if (!k || recovering) return;
      setRecovering(true);
      try {
        await api(p + '/resume', { operationId: id() });
        await refresh();
        reload();
      } finally {
        setRecovering(false);
      }
    });
  const retryLast = () =>
    run(async () => {
      if (!k || recovering || !canRetry || !latestInput) return;
      setRecovering(true);
      try {
        if (c?.queuePaused) {
          await api(p + '/resume', { operationId: id() });
        }
        await api(p + '/inputs', {
          inputId: id(),
          kind: 'message',
          text: latestInput.text
        });
        await refresh();
        reload();
        jump();
      } finally {
        setRecovering(false);
      }
    });
  const skills = res.filter(x => x.kind === 'skill' && by(role?.resources || [], 'resourceId', x.resourceId));
  const props = name => ({
    open: panel === name,
    on: (yes: boolean) => P(yes?name:'')
  });
  const tree = useTree(panel === '@' || panel === 'ref' ? dir : '', k, true);
  const files = tree.filter(x => x.kind === 'file'&&x.referenceable!==false);
  const commands = new Map<string, [any,string]>([
    ['/new',[SquarePen,'新建对话']], ['/compact',[Shrink,'压缩上下文']],
    ['/btw',[HelpCircle,'旁路快问（不写入对话历史）']],
    ['/model',[Brain,'切换模型']], ['/permission',[ShieldCheck,'权限模式']]
  ])
  if(!k||draft.trim()&&!draft.startsWith('/')){commands.delete('/compact');commands.delete('/btw')}
  const slash = [...commands.keys(), ...skills.map(x => '/' + x.name)];
  const shell = !card&&draft.startsWith('!');
  const [fileQuery,query]=useState('')
  const [index,indexSet]=useState(0)
  const currentBranch=Object.values<any>(work).find(x=>x.workspaceDirectory===dir)?.git?.branch
  const chatWork=k?work?.[k]:Object.values<any>(work||{}).find(x=>x?.workspaceDirectory===dir)
  const projectRoot=dir?(chatWork?.git?.repoRoot||dir):''
  const showAutonomy=Boolean(projectRoot&&role?.studioAuthority===true)
  const boardPath=showAutonomy?'task-space/board?project='+encodeURIComponent(projectRoot):undefined
  const {data:board}=useGet(boardPath,pulse??0)
  const [autonomyOverride,setAutonomyOverride]=useState<string|undefined>()
  const [autonomyBusy,setAutonomyBusy]=useState(false)
  const serverAutonomy=board?.space?.conventions?.autonomyMode
  useEffect(()=>{setAutonomyOverride(undefined)},[projectRoot])
  useEffect(()=>{if(serverAutonomy!==undefined)setAutonomyOverride(undefined)},[serverAutonomy])
  const autonomyMode=autonomyOverride??(AUTONOMY_OPTIONS.some(o=>o.id===serverAutonomy)?serverAutonomy:'plan_then_merge_gate')
  const autonomyLabel=AUTONOMY_OPTIONS.find(o=>o.id===autonomyMode)?.label??AUTONOMY_OPTIONS[0].label
  function setAutonomy(next:string){
    if(!projectRoot||autonomyBusy||next===autonomyMode)return
    run(async()=>{
      setAutonomyBusy(true)
      setAutonomyOverride(next)
      try{
        const expectedRevision=board?.space?.revision
        const updated=await api('task-space/board',{
          project:projectRoot,
          ...(typeof expectedRevision==='number'?{expectedRevision}:{}),
          conventions:{autonomyMode:next}
        },'PATCH')
        const persisted=updated?.conventions?.autonomyMode??updated?.space?.conventions?.autonomyMode??next
        setAutonomyOverride(persisted)
        invalidate?.()
        const picked=AUTONOMY_OPTIONS.find(o=>o.id===persisted)
        notice('放权模式已切换：'+(picked?.label??persisted))
      }catch(error){
        setAutonomyOverride(undefined)
        throw error
      }finally{
        setAutonomyBusy(false)
      }
    })
  }
  function type(s) {
    write(s);indexSet(0);
    P(/(?:^|\s)@\S*$/.test(s) ? '@' : /^\/\S*$/.test(s) ? '/' : '');
  }
  function insert(s) {
    field.current?.focus();
    type(s);
  }
  const suggestions = panel === '@' ? files.map(x => '@' + x.path).filter(x => matches(draft.split('@').at(-1), x)) : panel === '/' ? slash.filter(x => !draft.startsWith('/') || matches(draft.slice(1), x, commands.get(x)?.[1])) : [];
  function choose(s) {
    if(s==='/compact'&&draft.trim()&&!draft.startsWith('/')){P('');return}
    if (s === '/new') {
      write('');
      fresh(rid, dir);
      P('');
    } else if (['/model', '/permission'].includes(s)) {
      if(draft.startsWith('/'))write('');
      P(s.slice(1));
    } else if(panel==='@'){
      setAttach(old=>[...new Set([...old,s.slice(1)])])
      insert(draft.slice(0,draft.lastIndexOf('@')))
    } else insert(s+' '+(draft.startsWith('/')?'':draft));
  }
  function adjust(patch) {
    P('');
    run(async () => {
      if (k) {
        await api(p + '/settings', {
          expectedRevision: c.revision,
          ...patch
        }, 'PUT');
        await refresh();
      }
      S(prev => applySettingsPatch(prev, patch));
    });
  }
  async function send() {
    const batchItems = [...uploadsRef.current.pending];
    const draftText = draft.trim();
    const btwRequested =
      Boolean(k) &&
      !card &&
      batchItems.length === 0 &&
      (draftText === '/btw' || draftText.startsWith('/btw '));
    if (btwRequested && k) {
      const question = draftText.slice(4).trim();
      if (!question) {
        notice('请输入旁路快问内容，例如：/btw 当前改动了哪些文件？');
        return;
      }
      const chatId = k;
      const batchPrefix = currentApiPrefix();
      write('');
      setBtwState({ chatId, question, loading: true, answer: null, error: null });
      void scopedApi(batchPrefix, 'chats/' + chatId + '/side-question', { question }, 'POST')
        .then((result: any) => {
          setBtwState((prev) =>
            prev && prev.chatId === chatId
              ? {
                  ...prev,
                  loading: false,
                  answer: typeof result?.answer === 'string' ? result.answer : null,
                  error:
                    result?.ok === false
                      ? (result?.errorMessage || '旁路快问失败')
                      : null
                }
              : prev
          );
        })
        .catch((err: any) => {
          setBtwState((prev) =>
            prev && prev.chatId === chatId
              ? { ...prev, loading: false, error: err?.message || '旁路快问失败' }
              : prev
          );
        });
      return;
    }
    if (
      busy ||
      (!draft.trim() && !quotes.length && !card && batchItems.length === 0) ||
      (shell && (attach.length || quotes.length || batchItems.length))
    ) return;
    const text = draft.trim();
    if (!card && batchItems.length === 0 && ['/new', '/model', '/permission'].includes(text)) {
      choose(text);
      return;
    }
    const batchPrefix = currentApiPrefix();
    const startRouteToken = routeTokenRef.current;
    const submittedIds = batchItems.map((item) => item.id);
    if (!c && federated) {
      const activeId = federation?.activeScopeMachineId || federation?.selfMachine?.machineId || '';
      if (targetMachineId && targetMachineId !== activeId) {
        const selfId = federation?.selfMachine?.machineId || fedMachines.find(m => m.isSelf)?.machineId;
        federation?.selectMachine?.(targetMachineId === selfId ? null : targetMachineId);
        notice('已切换目标机器，请确认后重新发送');
        return;
      }
      const list = roles || [];
      if (!rid || !list.some(r => r.roleId === rid && !r.archived)) {
        notice('请先选择当前机器的智能体');
        return;
      }
    }
    wait(true);
    P('');
    let chat = c;
    try {
      let newChatBinding: {
        chatId: string;
        scopePrefix: string;
        revision: number;
        appliedRoleId?: string;
        appliedSettingsSig: string | null;
      } | null = null;
      if (!chat) {
        const binding = createdChatRef.current;
        if (
          binding &&
          binding.scopePrefix === batchPrefix &&
          currentApiPrefix() === batchPrefix
        ) {
          chat = { chatId: binding.chatId };
          newChatBinding = binding;
        } else {
          chat = await scopedApi(
            batchPrefix,
            'chats',
            {
              roleId: rid,
              directory: dir || undefined,
              topic: seed.tag?.main || undefined,
              subtopic: seed.tag?.sub || undefined,
              permissionMode: settings.permissionMode,
              parentChatId: seed.parentChatId
            },
            'POST'
          );
          newChatBinding = {
            chatId: chat.chatId,
            scopePrefix: batchPrefix,
            revision: typeof chat.revision === 'number' ? chat.revision : 0,
            appliedRoleId: rid,
            appliedSettingsSig: null
          };
          createdChatRef.current = newChatBinding;
        }
      }
      const chatId = chat.chatId;
      const url = 'chats/' + chatId;
      if (!k && newChatBinding) {
        const desiredRoleId = rid;
        if (desiredRoleId && desiredRoleId !== newChatBinding.appliedRoleId) {
          let expectedRevision = newChatBinding.revision;
          try {
            const latest = await scopedApi(batchPrefix, url);
            if (latest && typeof latest.revision === 'number') {
              expectedRevision = latest.revision;
            }
          } catch {
            /* Fall back to the last known revision; the switch endpoint reports conflicts. */
          }
          const switched = await scopedApi(
            batchPrefix,
            url + '/role',
            {
              operationId: id(),
              roleId: desiredRoleId,
              expectedRevision
            },
            'POST'
          );
          newChatBinding.revision =
            typeof switched?.revision === 'number'
              ? switched.revision
              : typeof switched?.chat?.revision === 'number'
                ? switched.chat.revision
                : expectedRevision + 1;
          newChatBinding.appliedRoleId = desiredRoleId;
          newChatBinding.appliedSettingsSig = null;
        }
        const desiredSettings: Record<string, any> = {};
        for (const key of ['model', 'thinking', 'permissionMode'] as const) {
          const value = settings?.[key];
          if (value !== undefined && value !== null) desiredSettings[key] = value;
        }
        const desiredSettingsSig = JSON.stringify(desiredSettings);
        const needsSettingsWrite =
          Object.keys(desiredSettings).length > 0 || newChatBinding.appliedSettingsSig !== null;
        if (needsSettingsWrite && newChatBinding.appliedSettingsSig !== desiredSettingsSig) {
          const settingsBody: Record<string, any> = { ...desiredSettings };
          if (newChatBinding.appliedSettingsSig !== null) {
            if (!('model' in settingsBody)) settingsBody.model = null;
            if (!('thinking' in settingsBody)) settingsBody.thinking = null;
          }
          const updated = await scopedApi(
            batchPrefix,
            url + '/settings',
            {
              ...settingsBody,
              expectedRevision: newChatBinding.revision
            },
            'PUT'
          );
          newChatBinding.appliedSettingsSig = desiredSettingsSig;
          newChatBinding.revision =
            typeof updated?.revision === 'number'
              ? updated.revision
              : newChatBinding.revision + 1;
        }
      }
      if (shell) {
        await scopedApi(
          batchPrefix,
          url + '/shell-commands',
          {
            commandId: id(),
            command: text.slice(1).trim()
          },
          'POST'
        );
      } else if (!card && batchItems.length === 0 && text === '/compact') {
        await scopedApi(batchPrefix, url + '/compact', { operationId: id() }, 'POST');
      } else {
        const uploaded: Array<{ item: PendingUpload; outcome: ChatUploadOutcome }> = [];
        for (const uploadId of submittedIds) {
          const liveItem = uploadsRef.current.pending.find((item) => item.id === uploadId);
          if (!liveItem) continue; // removed from UI while still queued
          const reusable =
            liveItem.outcome &&
            liveItem.uploadedChatId === chatId &&
            liveItem.uploadedScopePrefix === batchPrefix;
          if (reusable && liveItem.outcome) {
            uploaded.push({ item: liveItem, outcome: liveItem.outcome });
            continue;
          }
          const taskId = 'upload:' + chatId + ':' + liveItem.id;
          beginTransfer({
            id: taskId,
            kind: 'upload',
            name: liveItem.file.name,
            targetLabel: dir ? '当前对话工作区' : '当前对话',
            total: liveItem.file.size,
            channel: 'direct',
            scopePrefix: batchPrefix
          });
          uploadsRef.current.update(liveItem.id, {
            status: 'uploading',
            progress: 0,
            loaded: 0,
            total: liveItem.file.size,
            bytesPerSecond: 0,
            error: undefined,
            taskId,
            uploadedChatId: undefined,
            uploadedScopePrefix: undefined
          });
          let outcome: ChatUploadOutcome;
          try {
            outcome = await uploadChatFile({
              chatId,
              file: liveItem.file,
              taskId,
              basePrefix: batchPrefix,
              onProgress: (progress) => {
                uploadsRef.current.update(liveItem.id, {
                  progress: progress.percent,
                  loaded: progress.loaded,
                  total: progress.total,
                  bytesPerSecond: progress.bytesPerSecond
                });
              }
            });
          } catch (uploadErr: any) {
            if (isTransferCancelledError(uploadErr)) {
              uploadsRef.current.update(liveItem.id, {
                status: 'cancelled',
                error: '已取消',
                bytesPerSecond: 0
              });
            } else {
              uploadsRef.current.update(liveItem.id, {
                status: 'error',
                error: uploadErr?.message || '上传失败',
                bytesPerSecond: 0
              });
              failTransfer(taskId, uploadErr?.message || '上传失败');
            }
            throw uploadErr;
          }
          finishTransfer(taskId);
          uploadsRef.current.update(liveItem.id, {
            status: 'done',
            progress: 100,
            outcome,
            bytesPerSecond: 0,
            uploadedChatId: chatId,
            uploadedScopePrefix: batchPrefix
          });
          uploaded.push({
            item: { ...liveItem, outcome, uploadedChatId: chatId, uploadedScopePrefix: batchPrefix },
            outcome
          });
        }

        const livePending = uploadsRef.current.pending;
        const currentUploaded = uploaded.filter((entry) =>
          livePending.some((item) => item.id === entry.item.id)
        );
        const userRefs: Array<{ relativePath: string; lineStart?: number; lineEnd?: number }> = [];
        for (const match of text.matchAll(/(?:^|\s)@([\w./-]+)(?::(\d+)(?:-(\d+))?)?/g)) {
          const relativePath = match[1];
          if (match[2]) {
            const lineStart = Number(match[2]);
            const lineEnd = match[3] ? Number(match[3]) : lineStart;
            userRefs.push({ relativePath, lineStart, lineEnd });
          } else {
            userRefs.push({ relativePath });
          }
        }
        for (const path of attach) {
          const match = path.match(/^(.*):(\d+)$/);
          if (match) {
            const line = Number(match[2]);
            userRefs.push({ relativePath: match[1], lineStart: line, lineEnd: line });
          } else {
            userRefs.push({ relativePath: path });
          }
        }
        const attachmentEntries: Array<{
          attachmentId: string;
          filename: string;
          hasDiskFallback: boolean;
          legacyOnly: boolean;
        }> = [];
        const uploadProjectRefs: Array<{ relativePath: string }> = [];
        const uploadedRefs: string[] = [];
        const uploadedPathNotes: string[] = [];
        let uploadRefBytes = 0;
        for (const { item, outcome } of currentUploaded) {
          if (outcome.source === 'legacy') {
            if (outcome.attachmentId) {
              attachmentEntries.push({
                attachmentId: outcome.attachmentId,
                filename: outcome.filename,
                hasDiskFallback: outcome.hasDiskFallback === true,
                legacyOnly: outcome.legacyOnly !== false
              });
            }
            continue;
          }
          const upload = outcome.upload;
          const hasDiskFallback = Boolean(upload?.savedPath);
          if (upload?.inWorkspace && upload.relativePath) {
            uploadedRefs.push(upload.relativePath);
            const isSmallText =
              upload.kind === 'text' &&
              typeof upload.sizeBytes === 'number' &&
              upload.sizeBytes > 0 &&
              upload.sizeBytes <= 64 * 1024;
            if (isSmallText && uploadRefBytes + upload.sizeBytes <= 192 * 1024) {
              uploadProjectRefs.push({ relativePath: upload.relativePath });
              uploadRefBytes += upload.sizeBytes;
            }
          } else if (upload && upload.inWorkspace === false) {
            uploadedPathNotes.push(
              `[已上传文件: ${outcome.filename} (${formatBytes(outcome.sizeBytes)}, ${outcome.mimeType}) 路径: ${upload.savedPath}]`
            );
          }
          if (isRasterImageFile(item.file) && item.file.size <= 15 * 1024 * 1024) {
            try {
              const visionPng = await convertImageToVisionPng(item.file);
              if (visionPng) {
                const staged = await scopedApi(
                  batchPrefix,
                  url + '/attachments',
                  visionPng,
                  'POST'
                );
                if (staged?.attachmentId) {
                  attachmentEntries.push({
                    attachmentId: staged.attachmentId,
                    filename: outcome.filename,
                    hasDiskFallback,
                    legacyOnly: false
                  });
                }
              }
            } catch {
              /* Non-visual fallback: keep disk path delivery. */
            }
          }
        }
        const textParts = [
          text,
          ...attach.map((s) => '@' + s),
          ...quotes,
          ...uploadedRefs.map((relativePath) => '@' + relativePath),
          ...uploadedPathNotes
        ].filter(Boolean);
        const allRefs = [...userRefs, ...uploadProjectRefs];
        let payload: any = {
          inputId: id(),
          kind: 'message',
          text: compose(card?.envelope, textParts.join('\n')),
          attachmentIds: attachmentEntries.length
            ? attachmentEntries.map((entry) => entry.attachmentId)
            : undefined,
          projectRefs: allRefs.length ? allRefs : undefined
        };
        let strippedUploadRefs = false;
        let strippedAttachments = false;
        const visualAttachmentCodes = new Set([
          'attachment_image_unsupported',
          'attachment_unsupported',
          'attachment_image_too_large',
          'attachment_total_too_large',
          'attachment_too_many'
        ]);
        let sent = false;
        let lastInputError: any;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await scopedApi(batchPrefix, url + '/inputs', payload, 'POST');
            sent = true;
            break;
          } catch (inputErr: any) {
            lastInputError = inputErr;
            const code = inputErr?.code;
            if (
              !strippedUploadRefs &&
              uploadProjectRefs.length > 0 &&
              (code === 'prompt_too_large' ||
                (typeof code === 'string' && code.startsWith('project_ref_')))
            ) {
              strippedUploadRefs = true;
              payload = {
                ...payload,
                projectRefs: userRefs.length ? userRefs : undefined
              };
              continue;
            }
            if (
              !strippedAttachments &&
              attachmentEntries.length > 0 &&
              visualAttachmentCodes.has(code)
            ) {
              if (attachmentEntries.every((entry) => entry.hasDiskFallback)) {
                strippedAttachments = true;
                payload = { ...payload, attachmentIds: undefined };
                continue;
              }
              const message =
                '当前角色/模型不支持直接读取图片附件，且旧版服务未启用工作区文件落盘，请切换支持视觉的模型或升级服务端。';
              for (const entry of currentUploaded) {
                if (entry.outcome.legacyOnly && entry.outcome.attachmentId) {
                  uploadsRef.current.update(entry.item.id, {
                    status: 'error',
                    error: message,
                    bytesPerSecond: 0
                  });
                }
              }
              throw Object.assign(new Error(message), {
                status: inputErr?.status,
                code
              });
            }
            throw inputErr;
          }
        }
        if (!sent) throw lastInputError;
        if (card) stage(k);
        setQuotes([]);
      }
      const canCommit =
        mountedRef.current &&
        routeTokenRef.current === startRouteToken &&
        currentApiPrefix() === batchPrefix;
      if (!canCommit) return;
      if (presenceActiveChat.current === k && text) sentDraftRef.current = true;
      write('');
      uploadsRef.current.clearSubmitted(
        submittedIds,
        !k ? { scopePrefix: batchPrefix, chatId } : undefined
      );
      setAttach([]);
      if (!k) {
        await (refreshChats ?? refresh)();
        if (
          mountedRef.current &&
          routeTokenRef.current === startRouteToken &&
          currentApiPrefix() === batchPrefix
        ) {
          createdChatRef.current = null;
          go(url);
        }
      } else {
        createdChatRef.current = null;
        reload();
        jump();
        void (refreshChats ?? refresh)().catch(() => undefined);
      }
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    const hide = e => {
      if (!e.target.closest('.compose,.popup')) P('');
    };
    document.addEventListener('pointerdown', hide);
    return () => document.removeEventListener('pointerdown', hide);
  }, []);
  useEffect(()=>{document.querySelector<HTMLElement>('.suggest [aria-selected=true]')?.scrollIntoView({block:'nearest'})},[index])
  const directoryButton = <button className="welcomeDirBtn" onClick={editDir}><FolderOpen/>{base(dir)||'选择工作目录'}{currentBranch&&<><GitBranch/>{currentBranch}</>}<ChevronDown/></button>;
  return <div className={'foot ' + (k ? '' : 'new scroll')}>

 {!k&&<div className="welcome"><Orbit/><h1>从哪里开始？</h1>
 {federated?<div className="line wrap welcomePickers">
 <TargetMachinePicker value={targetMachineId} onChange={changeTargetMachine} disabled={busy}/>
 {directoryButton}
 </div>:directoryButton}
 {(seed.tag?.main||seed.tag?.sub||seed.tag?.branch)&&<small>{[seed.tag.main||base(dir),seed.tag.sub||seed.tag.branch].filter(Boolean).join(' / ')}</small>}</div>}
 {k&&<div className="jumpSpace">{bottom&&!panel&&<button onClick={jump}><ArrowDown/>最新消息</button>}</div>}
 <div className={'compose '+(shell?'shellMode':'')} {...uploads.dropProps}>
 {t&&<div className="dock"><button aria-expanded={expanded} onClick={()=>E(!expanded)}><ListChecks/><b>{t.completed}/{t.total}</b><progress value={t.completed} max={t.total}/><span className="cut grow">{t.activeText||'待办事项'}</span><ChevronDown/></button>{expanded&&<Todo todo={t}/>}</div>}
 {k&&running&&<div className={'runBanner line wrap'+(stalled?' stalled':'')} role="status" aria-live="polite"><span className={stalled?'paused':'pulse'} aria-hidden="true"/><span className="grow cut">{stalled?`已等待 ${idleSec}s 无新响应，可能连接缓慢或卡住`:phaseLabel}</span><small className="elapsed">{formatElapsed(elapsedMs)}</small>{stalled&&<button type="button" className="bannerBtn stopNow" disabled={recovering} onClick={stopRun}><Square aria-hidden="true"/>立即停止</button>}</div>}
 {k&&btwState&&btwState.chatId===k&&<div className="btwBar line wrap" role="status" aria-live="polite"><HelpCircle aria-hidden="true"/><div className="grow btwCopy"><div className="line wrap"><b>旁路快问</b><span className="cut">{btwState.question}</span></div>{btwState.loading?<small>正在思考（不打断当前执行）…</small>:btwState.error?<small role="alert">{btwState.error}</small>:<p>{btwState.answer||'（无回答）'}</p>}</div>{!btwState.loading&&btwState.answer&&<button type="button" className="bannerBtn btwCopyBtn" onClick={()=>run(async()=>{await copyText(btwState.answer||'');notice('已复制旁路快问回答')})}><Copy aria-hidden="true"/>复制</button>}<button type="button" className="bannerBtn btwCloseBtn" aria-label="关闭旁路快问" onClick={()=>setBtwState(null)}><X aria-hidden="true"/>关闭</button></div>}
 {showRecovery&&<div className="recoveryBar" role="alert"><div className="recoveryHead line"><TriangleAlert aria-hidden="true"/><div className="grow recoveryCopy"><div className="line wrap"><b>{recoveryTitle}</b>{rejectionReason&&!wasStoppedBeforeDispatch&&<code>{rejectionReason}</code>}</div>{recoveryDetail&&<p>{recoveryDetail}</p>}</div><div className="recoveryActions line">{canResume&&<button type="button" className="bannerBtn primaryAction" disabled={recovering} onClick={resumeQueue}><Play aria-hidden="true"/>恢复队列继续</button>}{canRetry&&<button type="button" className="bannerBtn" disabled={recovering} onClick={retryLast}><RotateCcw aria-hidden="true"/>重试上一条</button>}</div></div></div>}
 {inbox&&inbox.parkedCount>0&&<div className="inboxHoldBar line wrap" role="status" aria-live="polite"><Inbox className="inboxHoldIcon" aria-hidden="true"/><div className="inboxHoldCopy grow"><b>后台信箱有 {inbox.parkedCount} 条子任务回执待处理</b><small>对话保护中，暂未打断当前输入</small></div><button type="button" className="bannerBtn primaryAction inboxFlushBtn" disabled={inboxFlushing} onClick={flushInbox}>立即让总管处理</button></div>}
 {queue.length>0&&<div className="queue scroll">{queue.map(x=><Queue key={x.inputId} {...{x,p,reload}} current={data.inputs.find(v=>['running','accepted','dispatching'].includes(v.status))}/>)}</div>}

 {panel==='ref'&&<div className="suggest scroll fileSuggest">
 <div onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();P('');field.current?.focus()}}}>
 <FilePicker {...{files,dir,attach,setAttach,fileQuery,query,editDir}} finish={()=>{P('');field.current?.focus()}}/></div></div>}
 {['@','/'].includes(panel)&&<div className="suggest scroll" role="listbox">

 {panel==='@'&&<small>工作区文件</small>}
 {suggestions.length?suggestions.map((x,i)=>{
  const fileMode=panel==='@'
  const skill=!fileMode&&!commands.has(x)
  const [I,name]=fileMode?[FileCode,x.slice(1)]:commands.get(x)||[WandSparkles,x.slice(1)]
  const describe=skill?skills.find(s=>'/'+s.name===x)?.description:''
  return <div key={x} className="commandChoice">
    {!fileMode&&(i===0||skill&&commands.has(suggestions[i-1]))&&<small>{skill?'已挂载技能':'快捷命令'}</small>}
    <button role="option" aria-selected={index===i} onClick={()=>choose(x)}><I/>
      <span className="grow cut">{name}{describe&&<small className="cut">{describe}</small>}</span>
      {!fileMode&&<code>{x}</code>}
    </button>
  </div>
 }):!dir&&panel==='@'?<button onClick={()=>{P('');editDir()}}><FolderOpen/>选择工作区</button>:<small>没有匹配项</small>}</div>}
 {card&&(typeof app.renderShareCard==='function'?app.renderShareCard({card,remove:()=>stage(k)}):null)}
 <div className="refs line wrap">{quotes.map((text,i)=><button key={i} className="chip terminalRef" title={text} aria-label="移除终端引用" onClick={()=>setQuotes(old=>old.filter((_,j)=>j!==i))}><Terminal/><span className="cut">{text.split('\n').slice(1).join(' ').trim()}</span><X/></button>)}{attach.map((v,i)=><button className="chip" key={i} aria-label={'移除 '+v} title={v} onClick={()=>setAttach(attach.filter(x=>x!==v))}><FileCode/>{base(v)}<X/></button>)}{typeof app.renderComposerUploads==='function'?app.renderComposerUploads({ uploads, onCancelUpload: (item:any)=>{ if (item.taskId) cancelTransfer(item.taskId); } }):null}</div>
 {shell&&<small><Terminal/> {attach.length||quotes.length?'请先移除引用 · ':''}Shell · {base(dir)||'未绑定工作目录'}</small>}
  <textarea ref={field} onFocus={() => {
        if (!['@', '/'].includes(panel)) P('');
      }} value={draft} disabled={busy} placeholder={shell ? '输入命令' : '给 ' + (role?.name || '智能体') + ' 发消息…'} onChange={e => type(e.target.value)} onKeyDown={e => {
        if(e.key==='Escape'){P('');e.stopPropagation();return}
        if(e.nativeEvent.isComposing)return
        if(suggestions.length&&['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();indexSet((index+(e.key==='ArrowDown'?1:-1)+suggestions.length)%suggestions.length);return}
        if(e.key==='ArrowUp'&&!draft&&!card){
          const last=data.inputs.findLast(x=>x.kind==='message')
          if(last){
           e.preventDefault()
           const prev=parseShare(last.text)
           if(prev)stage(k,prev.envelope)
           write(prev?.note??visibleText(last.text))
          }
          return
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          if (suggestions.length) choose(suggestions[index]||suggestions[0]);else run(send);
        }
      }} />
 <div className="toolbar line">
 <div className="composeTools">
 <Pop {...props('+')} button={<button aria-label="添加附件或引用" title="添加内容"><Plus/></button>}>{close=><>
 <button type="button" className="peerPlusItem" onClick={()=>{close();uploads.openImagePicker()}}><ImagePlus/>拍照 / 选图片</button>
 <button type="button" className="peerPlusItem" onClick={()=>{close();uploads.openDocumentPicker()}}><FileUp/>上传文档或文件</button>
 <button onClick={()=>{query('');P('ref')}}><FilePlus/>添加工作区文件</button>
 <button onClick={()=>{close();editDir()}}><FolderOpen/>{dir?'切换工作区':'选择工作区'}</button>
 </>}</Pop>
 <Icon i={AtSign} label="提及文件" doIt={() => insert(draft + (draft ? ' ' : '') + '@')} /><Icon i={Command} label="技能与命令" aria-expanded={panel==='/'} className={panel==='/'?'on':''} doIt={()=>{
          field.current?.focus();indexSet(0);P(panel==='/'?'':'/')
        }} /><Icon i={Terminal} label="Shell 模式" className={shell ? 'on' : ''} doIt={() => insert(shell ? draft.slice(1) : '!' + draft)} />
 <div className="divide"/><Pop {...props('role')} button={<button aria-label="切换智能体" title={role?.name}><Avatar role={role} /><span className="cut roleName">{role?.name}</span><ChevronDown /></button>}>{close => <Options options={roles.filter(active).map(x => ({
            id: x.roleId,
            label: x.name,
            hint: x.description,
            icon: <Avatar role={x} />
          }))} value={rid} close={close} on={r => run(async () => {
            if (k) {
              await api(p + '/role', {
                operationId: id(),
                roleId: r,
                expectedRevision: c.revision
              });
              await refresh();
            }
            R(r);
            S({});
          })} />}</Pop>
 </div>
 <div className="composeSettings">
 <Pop {...props('model')} width={345} button={<button type="button" aria-label="选择模型" title={hasChatModelOverride ? `${model?.modelId || '默认模型'}${variant ? ' · ' + variant : ''}（仅当前对话覆盖，不影响智能体默认设置）` : model?.modelId}>{hasChatModelOverride && <span className="modelOverrideDot" aria-hidden="true" />}<span className="cut">{model?.modelId || '默认模型'}{variant ? ' · ' + variant : ''}</span><ChevronDown aria-hidden="true" /></button>}>{() => <ModelList {...{
            models,
            selected,
            variant,
            adjust,
            hasOverride: hasChatModelOverride
          }} />}</Pop>
 <Pop {...props('permission')} button={<button aria-label="权限模式"><ShieldCheck />{permissions[perm] || '默认'}</button>}>{() => modes(runtime).map(o => <button key={o.id} disabled={o.disabled} aria-pressed={o.id === perm} onClick={() => adjust({
            permissionMode: o.id
          })}><span className="grow">{o.label}</span>{o.id===perm&&<Check/>}{o.disabled && <small>不可用</small>}</button>)}</Pop>
 {showAutonomy&&<Pop {...props('autonomy')} width={320} button={<button type="button" className="autonomyPick" aria-label="放权模式" title={'放权模式：'+autonomyLabel} disabled={autonomyBusy}><Gauge aria-hidden="true"/><span className="cut">{autonomyLabel}</span><ChevronDown aria-hidden="true"/></button>}>{close=><Options options={AUTONOMY_OPTIONS} value={autonomyMode} on={setAutonomy} close={close}/>}</Pop>}
 <div className="grow" />{usage && <Pop {...props('usage')} button={<button title="上下文占用" aria-label="上下文占用"><span className="meter" style={{background:"conic-gradient(var(--accent) "+100*usage.contextTokens/usage.contextWindow+"%,var(--edge) 0)"}}/></button>}>{close => <div className="usagePop">
 <div className="line"><b className="grow">上下文占用</b>{Math.round(100*usage.contextTokens/usage.contextWindow)}%</div>
 <progress value={usage.contextTokens} max={usage.contextWindow}/>
 <small>{usage.contextTokens.toLocaleString('en-US')} / {usage.contextWindow.toLocaleString('en-US')} tokens</small>
 <button onClick={() => {close();insert('/compact ')}}><Shrink/>压缩上下文 <kbd>/compact</kbd></button></div>}</Pop>}
 {running && <Icon label="停止执行" i={Square} disabled={recovering} doIt={stopRun} />}
 <Icon i={ArrowUp} className="primary send" label={running ? '排队发送' : '发送'} disabled={busy || (!draft.trim()&&!quotes.length&&!card&&!uploads.pending.length) || !rid || (shell&&(attach.length>0||quotes.length>0||uploads.pending.length>0))} doIt={() => run(send)} /></div></div>
 </div>
 {!k&&<div className="ideas">{[[Layers,'梳理项目架构'],[GitCompare,'审查近期改动'],[Bug,'定位测试失败'],[ListTodo,'制定实施计划']].map(([I,s]:any)=><button key={s} onClick={()=>insert(s)}><I/>{s}</button>)}</div>}
 </div>;
}
function Queue({x,p,reload,current}:any){
 const card=parseShare(x.text)
 const [editing,E]=useState(false),[value,V]=useState(card?.note??visibleText(x.text))
 const act=(suffix,body,method='POST')=>run(async()=>{await api(p+'/inputs/'+x.inputId+suffix,body,method);E(false);reload()})
 return <div className="line"><small>排队中</small>{editing?<><input value={value} onChange={e=>V(e.target.value)}/><Icon label="保存" i={Check} doIt={()=>act('',{expectedRevision:x.revision,text:compose(card?.envelope,value)},'PATCH')}/><Icon label="取消" i={X} doIt={()=>E(false)}/></>:<><span className="cut grow">{visibleText(x.text)}</span>
 {current&&<button onClick={async()=>{if(await askConfirm({title:'打断当前执行并立即发送？',description:'当前正在运行的回合将被中止，并立刻提交你刚输入的新指令。',action:'打断并发送'}))act('/interrupt-and-send',{operationId:id(),expectedCurrentInputId:current.inputId})}}>打断并发送</button>}
 <Icon label="编辑" i={Pencil} doIt={()=>E(true)}/><Icon label="撤回" i={CornerUpLeft} doIt={()=>act('/withdraw',{expectedRevision:x.revision})}/></>}</div>
}
function ModelList({
  models,
  selected,
  variant,
  adjust,
  hasOverride
}: any) {
  const [q,Q]=useState('');
  return <><div className="modelScopeHead line"><small className="grow">仅当前对话生效 · 不影响该智能体的其它对话</small>{hasOverride&&<button type="button" className="modelResetBtn" onClick={()=>adjust({model:null,thinking:null})}>恢复智能体默认</button>}</div><div className="line wrap"><span className="modelEffortLabel"><Brain aria-hidden="true"/>思考强度</span>{['', ...(selected?.efforts || [])].map(v => <button type="button" key={v} aria-pressed={v === (variant || '')} onClick={() => adjust({
        thinking: v ? {
          variant: v
        } : null
      })}>{v || '默认'}</button>)}</div><input aria-label="搜索模型" placeholder="搜索模型" value={q} onChange={e => Q(e.target.value)} />{models.filter(m => matches(q, m.modelId, m.displayName)).map(m => <button type="button" key={(m.providerId || '') + ':' + m.modelId} aria-pressed={m === selected} onClick={() => adjust({
      model: {
        modelId: m.modelId,
        providerId: m.providerId
      },
      thinking: null
    })}>{m.displayName||m.modelId}{m===selected&&<Check aria-hidden="true"/>}</button>)}</>;
}

function FilePicker({files,dir,attach,setAttach,fileQuery,query,editDir,finish}:any){
 const [index,I]=useState(0)
 const results=files.filter(x=>matches(fileQuery,x.path)).slice(0,80)
 function toggle(path){
  setAttach(old=>old.includes(path)?old.filter(x=>x!==path):[...old,path])
 }
 if(!dir)return <button onClick={()=>{finish();editDir()}}><FolderOpen/>选择工作区</button>
 return <div onKeyDown={e=>{
 if(!results.length)return
 if(e.key==='Enter'&&e.target instanceof HTMLInputElement&&!e.nativeEvent.isComposing){e.preventDefault();toggle(results[index].path)}
 if(['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();const next=(index+(e.key==='ArrowUp'?-1:1)+results.length)%results.length;I(next);e.currentTarget.querySelectorAll('.results button')[next]?.scrollIntoView({block:'nearest'})}
 }}>
 <div className="line"><input autoFocus aria-label="搜索工作区文件" placeholder="按文件名或路径搜索" value={fileQuery} onChange={e=>{I(0);query(e.target.value)}}/><button onClick={finish}>完成</button></div>
 <div className="results scroll">{results.map((x,i)=><button key={x.path} className={index===i?'on':''} aria-pressed={attach.includes(x.path)} onClick={()=>toggle(x.path)}><FileCode/><span className="grow">{base(x.path)}<small>{x.path}</small></span>{attach.includes(x.path)&&<Check/>}</button>)}{!results.length&&<small>没有匹配文件</small>}</div></div>
}
