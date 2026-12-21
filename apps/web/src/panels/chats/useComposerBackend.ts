import * as React from 'react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import { matchPinyin } from '../../shared/pinyin-match';
import type { ChatDetailResponse } from '../../shared/types';
import type {
  SkillListResponse,
  TaskSpaceInboxResponse,
  WorkspaceFileIndexResponse
} from '../../shared/types';
import { notice, type PickOption } from '../../shared/ui';

export interface SlashMenuItem {
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

export function deriveContextPercent(detail: ChatDetailResponse | null): number {
  if (!detail) return 0;
  for (let index = detail.ledger.length - 1; index >= 0; index -= 1) {
    const entry = detail.ledger[index];
    if (!entry || entry.kind !== 'turn_completed') continue;
    const usage = entry.usage as
      | {
          readonly contextUsage?: { readonly tokens?: number; readonly contextWindow?: number };
          readonly total?: { readonly contextWindow?: number; readonly inputTokens?: number };
          readonly contextWindow?: number;
          readonly inputTokens?: number;
        }
      | undefined;
    if (!usage) continue;
    const context = usage.contextUsage;
    if (
      context &&
      typeof context.tokens === 'number' &&
      typeof context.contextWindow === 'number' &&
      context.contextWindow > 0
    ) {
      return Math.min(100, Math.round((context.tokens / context.contextWindow) * 100));
    }
    const windowSize = usage.contextWindow ?? usage.total?.contextWindow;
    const used = usage.inputTokens ?? usage.total?.inputTokens;
    if (typeof windowSize === 'number' && windowSize > 0 && typeof used === 'number') {
      return Math.min(100, Math.round((used / windowSize) * 100));
    }
  }
  return 0;
}

export const PERMISSION_OPTIONS: readonly PickOption<
  'full-access' | 'read-only' | 'inherit'
>[] = [
  { value: 'full-access', label: '完全访问', description: '允许写入工作区并执行工具' },
  { value: 'read-only', label: '只读规划', description: '只读分析，不修改文件' },
  { value: 'inherit', label: '继承角色默认', description: '沿用角色配置的权限模式' }
];

export const AUTONOMY_PICK_OPTIONS: readonly PickOption<
  'plan_then_merge_gate' | 'auto_until_merge_gate' | 'full_local_auto'
>[] = [
  {
    value: 'plan_then_merge_gate',
    label: '先报安排 · 合入前等我',
    description: '立项先进入待批准方案门禁，批准后自动推进开发与验证'
  },
  {
    value: 'auto_until_merge_gate',
    label: '直接放手 · 合入前等我',
    description: '跳过方案门禁直接推进子话题闭环，合入前等你拍板'
  },
  {
    value: 'full_local_auto',
    label: '全自动合入本地主干',
    description: '验证通过后自动合入本地基础分支并回收 Worktree'
  }
];

export function useComposerBackend(input: {
  readonly chatId: string | null;
  readonly isManager: boolean;
  readonly hasText: boolean;
  readonly running: boolean;
  readonly streaming: boolean;
  readonly text: string;
  readonly cwd: string;
}): {
  readonly inboxCount: number;
  readonly flushInbox: () => Promise<void>;
  readonly stalled: boolean;
  readonly slashOpen: boolean;
  readonly slashItems: readonly SlashMenuItem[];
  readonly mentionOpen: boolean;
  readonly mentionFiles: readonly string[];
  readonly fileIndexLoaded: boolean;
  readonly setMentionOpen: (open: boolean) => void;
} {
  const [inboxCount, setInboxCount] = React.useState(0);
  const [stalled, setStalled] = React.useState(false);
  const [slashOpen, setSlashOpen] = React.useState(false);
  const [skills, setSkills] = React.useState<readonly { slug: string; description: string }[]>(
    []
  );
  const [skillsLoaded, setSkillsLoaded] = React.useState(false);
  const [mentionOpen, setMentionOpen] = React.useState(false);
  const [mentionQuery, setMentionQuery] = React.useState('');
  const [fileIndex, setFileIndex] = React.useState<readonly string[]>([]);
  const [fileIndexLoaded, setFileIndexLoaded] = React.useState(false);

  React.useEffect(() => {
    if (!input.chatId || !input.isManager || !input.hasText) {
      setInboxCount(0);
      return;
    }
    const chatId = input.chatId;
    let cancelled = false;
    const sendPresence = async (active: boolean): Promise<void> => {
      try {
        await apiRequest('POST', '/api/task-spaces/presence', {
          chatId,
          active,
          reason: active ? 'typing' : null
        });
      } catch {
        // Presence is best-effort.
      }
    };
    const refreshInbox = async (): Promise<void> => {
      try {
        const response = await apiFetch<TaskSpaceInboxResponse>(
          `/api/task-spaces/inbox?chatId=${encodeURIComponent(chatId)}`
        );
        if (cancelled) return;
        const fallbackCount = Array.isArray(response.inbox)
          ? response.inbox.length
          : Array.isArray(response.items)
            ? response.items.length
            : 0;
        const rawCount =
          response.parkedCount ?? response.count ?? response.pendingCount ?? fallbackCount;
        const count = typeof rawCount === 'number' && Number.isFinite(rawCount) ? rawCount : 0;
        setInboxCount(count);
      } catch {
        // Inbox visibility is best-effort.
      }
    };
    void sendPresence(true);
    void refreshInbox();
    const timer = setInterval(() => {
      void sendPresence(true);
      void refreshInbox();
    }, 8000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      void sendPresence(false);
    };
  }, [input.chatId, input.isManager, input.hasText]);

  const flushInbox = React.useCallback(async (): Promise<void> => {
    if (!input.chatId) return;
    try {
      await apiRequest('POST', '/api/task-spaces/inbox/flush', { chatId: input.chatId });
      setInboxCount(0);
      notice('已让总管立即处理后台信箱回执', 'ok');
    } catch (err) {
      notice(errorMessage(err), 'bad');
    }
  }, [input.chatId]);

  React.useEffect(() => {
    if (!input.running || input.streaming) {
      setStalled(false);
      return;
    }
    const timer = setTimeout(() => setStalled(true), 20_000);
    return () => clearTimeout(timer);
  }, [input.running, input.streaming]);

  const slashQuery = React.useMemo(() => {
    if (!input.text.startsWith('/') || input.text.includes(' ')) return null;
    return input.text.slice(1).toLowerCase();
  }, [input.text]);

  React.useEffect(() => {
    if (slashQuery === null) {
      setSlashOpen(false);
      return;
    }
    setSlashOpen(true);
    if (skillsLoaded) return;
    setSkillsLoaded(true);
    void (async () => {
      try {
        const response = await apiFetch<SkillListResponse>('/api/skills');
        if (Array.isArray(response.skills)) {
          setSkills(
            response.skills
              .filter((skill) => typeof skill.slug === 'string')
              .map((skill) => ({
                slug: skill.slug,
                description: skill.description ?? skill.name ?? ''
              }))
          );
        }
      } catch {
        setSkills([]);
      }
    })();
  }, [slashQuery, skillsLoaded]);

  const mentionMatch = React.useMemo(() => {
    const match = /(?:^|\s)@([^\s@]*)$/.exec(input.text);
    return match ? match[1] ?? '' : null;
  }, [input.text]);

  React.useEffect(() => {
    if (mentionMatch === null) {
      setMentionOpen(false);
      return;
    }
    setMentionOpen(true);
    setMentionQuery(mentionMatch);
    if (fileIndexLoaded) return;
    setFileIndexLoaded(true);
    if (!input.cwd) return;
    void (async () => {
      try {
        const response = await apiFetch<WorkspaceFileIndexResponse>(
          `/api/workspace/file-index?root=${encodeURIComponent(input.cwd)}`
        );
        const files = Array.isArray(response.files)
          ? response.files
          : Array.isArray(response.paths)
            ? response.paths
            : Array.isArray(response.entries)
              ? response.entries
              : [];
        setFileIndex(files.filter((entry): entry is string => typeof entry === 'string'));
      } catch {
        setFileIndex([]);
      }
    })();
  }, [mentionMatch, fileIndexLoaded, input.cwd]);

  const slashItems = React.useMemo<readonly SlashMenuItem[]>(() => {
    const query = slashQuery ?? '';
    const items: SlashMenuItem[] = [
      { id: 'compact', label: '/compact', description: '压缩上下文（生成摘要检查点）' },
      {
        id: 'btw',
        label: '/btw',
        description: '/btw <问题> 旁路快问（不污染上下文）'
      },
      ...skills.map((skill) => ({
        id: `skill-${skill.slug}`,
        label: `/${skill.slug}`,
        description: skill.description || '技能'
      }))
    ];
    return items.filter((item) => {
      if (!query) return true;
      const normalized = query.startsWith('/') ? query : `/${query}`;
      return (
        item.label.toLowerCase().includes(normalized) ||
        matchPinyin(item.description, query) ||
        matchPinyin(item.label, query)
      );
    });
  }, [slashQuery, skills]);

  const mentionFiles = React.useMemo(() => {
    if (!mentionOpen) return [];
    const rawQuery = mentionQuery.toLowerCase();
    const lineSuffix = /^(.*):(\d+(?:-\d+)?)$/.exec(rawQuery);
    const keyword = lineSuffix ? lineSuffix[1] ?? rawQuery : rawQuery;
    return fileIndex
      .filter((file) => {
        if (!keyword) return true;
        const base = file.split('/').pop() ?? file;
        return (
          file.toLowerCase().includes(keyword) ||
          base.toLowerCase().includes(keyword) ||
          matchPinyin(file, keyword)
        );
      })
      .slice(0, 16);
  }, [mentionOpen, mentionQuery, fileIndex]);

  return {
    inboxCount,
    flushInbox,
    stalled,
    slashOpen,
    slashItems,
    mentionOpen,
    mentionFiles,
    fileIndexLoaded,
    setMentionOpen
  };
}
