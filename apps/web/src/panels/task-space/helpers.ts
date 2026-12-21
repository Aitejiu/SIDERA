import type {
  AutonomyMode,
  DemandDecisionItem,
  DemandStatus,
  TaskSpaceDemand,
  TaskSpaceSnapshot,
  TaskSpaceSubtopic
} from '../../shared/types';

export const AUTONOMY_OPTIONS: readonly {
  readonly value: AutonomyMode;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    value: 'plan_then_merge_gate',
    label: '先报安排 · 合入前等我',
    description: '立项先进入待批准方案门禁，批准后自动推进开发与验证，合入前等你拍板'
  },
  {
    value: 'auto_until_merge_gate',
    label: '直接放手 · 合入前等我',
    description: '跳过方案门禁直接推进子话题闭环，仅在合入前停在待审批'
  },
  {
    value: 'full_local_auto',
    label: '全自动合入本地主干',
    description: '验证通过后自动合入本地基础分支并回收 Worktree（绝不执行 git push）'
  }
];

export const DEMAND_STATUS_LABELS: Readonly<Record<DemandStatus, string>> = {
  memo: '待整理备忘',
  awaiting_plan: '待你批准方案',
  in_progress: '推进中',
  awaiting_merge: '待你审批合入',
  done: '已完结',
  archived: '已归档'
};

export const SUBTOPIC_STATUS_LABELS: Readonly<Record<string, string>> = {
  active: '开发中',
  awaiting_merge: '待合入',
  merged: '已合入',
  archived: '已归档',
  done: '已完结'
};

export function statusChipClass(status: string): string {
  switch (status) {
    case 'done':
    case 'merged':
      return 'tsv2-chip ok';
    case 'awaiting_plan':
    case 'awaiting_merge':
    case 'memo':
      return 'tsv2-chip warn';
    case 'archived':
      return 'tsv2-chip muted';
    case 'failed':
      return 'tsv2-chip bad';
    case 'running':
    case 'in_progress':
    case 'active':
      return 'tsv2-chip accent';
    default:
      return 'tsv2-chip';
  }
}

export function deriveSubtopicsForDemand(
  demand: TaskSpaceDemand,
  allSubtopics: readonly TaskSpaceSubtopic[] | undefined
): readonly TaskSpaceSubtopic[] {
  if (Array.isArray(demand.subtopics) && demand.subtopics.length > 0) {
    return demand.subtopics;
  }
  if (Array.isArray(allSubtopics)) {
    return allSubtopics.filter((subtopic) => subtopic.demandId === demand.demandId);
  }
  return [];
}

export function deriveDecisions(snapshot: TaskSpaceSnapshot): DemandDecisionItem[] {
  if (Array.isArray(snapshot.decisions) && snapshot.decisions.length > 0) {
    return [...snapshot.decisions];
  }
  if (
    Array.isArray(snapshot.pendingDecisions) &&
    snapshot.pendingDecisions.length > 0
  ) {
    return [...snapshot.pendingDecisions];
  }
  const demands = snapshot.demands ?? [];
  const collected: DemandDecisionItem[] = [];
  const seen = new Set<string>();
  const pushDecision = (decision: DemandDecisionItem): void => {
    const key = `${decision.kind}:${decision.demandId}:${decision.subtopicId ?? ''}:${decision.askId ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(decision);
  };
  for (const demand of demands) {
    if (Array.isArray(demand.decisions) && demand.decisions.length > 0) {
      for (const decision of demand.decisions) pushDecision(decision);
      continue;
    }
    if (demand.pendingDecision) {
      pushDecision(demand.pendingDecision);
      continue;
    }
    const pendingProposals = (demand.proposedRoles ?? []).filter(
      (proposal) => proposal.status === 'pending'
    );
    if (demand.status === 'awaiting_plan') {
      pushDecision({
        kind: 'awaiting_plan',
        demandId: demand.demandId,
        title: demand.title,
        summary: demand.planSummary ?? demand.goal,
        planMarkdown: demand.planMarkdown ?? demand.planSummary ?? demand.briefMarkdown,
        proposedRoles: pendingProposals
      });
    }
    if (demand.status === 'awaiting_merge') {
      const subtopics = deriveSubtopicsForDemand(demand, snapshot.subtopics);
      const mergeTargets = subtopics.filter(
        (subtopic) => subtopic.status !== 'merged' && subtopic.status !== 'archived'
      );
      if (mergeTargets.length > 0) {
        for (const subtopic of mergeTargets) {
          pushDecision({
            kind: 'awaiting_merge',
            demandId: demand.demandId,
            title: demand.title,
            summary: `${subtopic.title} · ${subtopic.branch} → ${subtopic.baseBranch}`,
            subtopicId: subtopic.subtopicId,
            branch: subtopic.branch,
            baseBranch: subtopic.baseBranch,
            worktreePath: subtopic.worktreePath,
            proposedRoles: pendingProposals
          });
        }
      } else {
        pushDecision({
          kind: 'awaiting_merge',
          demandId: demand.demandId,
          title: demand.title,
          summary: demand.planSummary ?? demand.goal,
          subtopicId: null,
          branch: null,
          baseBranch: snapshot.conventions?.baseBranch ?? null,
          worktreePath: null,
          proposedRoles: pendingProposals
        });
      }
    }
    const pendingAsk = demand.pendingAsk as Record<string, unknown> | null | undefined;
    if (pendingAsk && typeof pendingAsk.question === 'string') {
      pushDecision({
        kind: 'worker_ask',
        demandId: demand.demandId,
        title: demand.title,
        summary: pendingAsk.question,
        subtopicId:
          typeof pendingAsk.subtopicId === 'string' ? pendingAsk.subtopicId : null,
        askId: typeof pendingAsk.askId === 'string' ? pendingAsk.askId : undefined,
        chatId: typeof pendingAsk.chatId === 'string' ? pendingAsk.chatId : undefined,
        profileId:
          typeof pendingAsk.profileId === 'string' ? pendingAsk.profileId : undefined,
        question: pendingAsk.question,
        options: Array.isArray(pendingAsk.options)
          ? pendingAsk.options.filter((entry): entry is string => typeof entry === 'string')
          : []
      });
    }
  }
  return collected;
}

export function mergeDemandIntoSnapshot(
  snapshot: TaskSpaceSnapshot | null,
  response: unknown
): TaskSpaceSnapshot | null {
  if (!snapshot || typeof response !== 'object' || response === null) return snapshot;
  const record = response as Record<string, unknown>;
  const rawDemand = record.demand;
  if (typeof rawDemand !== 'object' || rawDemand === null || Array.isArray(rawDemand)) {
    return snapshot;
  }
  const demand = rawDemand as TaskSpaceDemand;
  if (typeof demand.demandId !== 'string') return snapshot;
  const existingDemands = snapshot.demands ?? [];
  const hadDemand = existingDemands.some((entry) => entry.demandId === demand.demandId);
  const demands = hadDemand
    ? existingDemands.map((entry) =>
        entry.demandId === demand.demandId
          ? {
              ...entry,
              ...demand,
              subtopics:
                demand.subtopics && demand.subtopics.length > 0
                  ? demand.subtopics
                  : deriveSubtopicsForDemand(demand, snapshot.subtopics)
            }
          : entry
      )
    : [...existingDemands, demand];
  let subtopics = snapshot.subtopics;
  if (Array.isArray(subtopics)) {
    const demandSubtopics =
      demand.subtopics && demand.subtopics.length > 0
        ? demand.subtopics
        : deriveSubtopicsForDemand(demand, subtopics);
    const byId = new Map(demandSubtopics.map((subtopic) => [subtopic.subtopicId, subtopic]));
    const recalledSubtopicId =
      typeof record.subtopicId === 'string' ? record.subtopicId : null;
    subtopics = subtopics.map((subtopic) => {
      const updated = byId.get(subtopic.subtopicId);
      if (updated) return updated;
      if (recalledSubtopicId === subtopic.subtopicId && record.recalled === true) {
        return {
          ...subtopic,
          status: 'active',
          worktreeRemoved: false,
          mergedAt: null,
          archivedAt: null
        };
      }
      return subtopic;
    });
  }
  const decisions = Array.isArray(snapshot.decisions)
    ? snapshot.decisions.filter((decision) => decision.demandId !== demand.demandId)
    : undefined;
  return {
    ...snapshot,
    demands,
    ...(subtopics !== undefined ? { subtopics } : {}),
    ...(decisions !== undefined
      ? {
          decisions: [
            ...decisions,
            ...(Array.isArray(demand.decisions) ? demand.decisions : [])
          ]
        }
      : {})
  };
}
