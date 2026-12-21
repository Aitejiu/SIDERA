import type {
  AgentProfileRegistry
} from '@sidera/agent';
import type {
  DemandStatus,
  PeerSessionRecord,
  RoleProposal,
  StoredTaskSpace,
  SubtopicRecord,
  WorkerAskRecord
} from './types.js';

export function slugifySubtopic(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  const base = normalized.length > 0 ? normalized : 'subtopic';
  const trimmed = base.slice(0, 48).replace(/-+$/g, '');
  return trimmed.length > 0 ? trimmed : 'subtopic';
}

export function makeUniqueSlug(baseSlug: string, existingBranches: ReadonlySet<string>, prefix: string): string {
  let candidate = baseSlug;
  let suffix = 2;
  while (existingBranches.has(`${prefix}${candidate}`)) {
    candidate = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export function enrichSubtopic(subtopic: SubtopicRecord): Record<string, unknown> {
  const peers = Object.values(subtopic.sessions).map((peer) => ({ ...peer }));
  return {
    ...subtopic,
    baseCommit: subtopic.baseCommit,
    peers,
    roles: peers,
    participants: Object.keys(subtopic.sessions),
    participantsDetail: peers,
    sessionCount: peers.length
  };
}

export interface DemandDecision {
  readonly kind: 'awaiting_plan' | 'awaiting_merge' | 'worker_ask';
  readonly demandId: string;
  readonly title: string;
  readonly summary: string;
  readonly planMarkdown?: string | null;
  readonly proposedRoles?: readonly RoleProposal[];
  readonly subtopicId?: string | null;
  readonly branch?: string | null;
  readonly baseBranch?: string | null;
  readonly worktreePath?: string | null;
  readonly askId?: string;
  readonly chatId?: string;
  readonly profileId?: string;
  readonly question?: string;
  readonly options?: readonly string[];
}

export function computeNextStepSummary(
  space: StoredTaskSpace,
  demand: {
    readonly demandId: string;
    readonly status: DemandStatus;
    readonly title: string;
  },
  subtopics: readonly SubtopicRecord[],
  pendingAsks: readonly WorkerAskRecord[]
): string {
  if (demand.status === 'memo') {
    return '下一步：你 · 整理备忘或立项交给 Manager';
  }
  if (demand.status === 'awaiting_plan') {
    return '下一步：你 · 审批实施方案与角色提案';
  }
  if (demand.status === 'awaiting_merge') {
    const pendingSubtopic = subtopics.find(
      (entry) => entry.status !== 'merged' && entry.status !== 'archived'
    );
    return `下一步：你 · 审批合入 ${pendingSubtopic?.branch ?? '本地分支'} 到 ${space.conventions.baseBranch}`;
  }
  if (demand.status === 'archived') {
    return '下一步：无 · 历史归档只读保护';
  }
  if (demand.status === 'done') {
    return '下一步：无 · 需求已完结，可按需捞回返工';
  }
  const pendingAsk = pendingAsks[0];
  if (pendingAsk) {
    return `下一步：你 · 回复 ${pendingAsk.profileId} 的提问`;
  }
  const runningPeer = findRunningPeer(subtopics);
  if (runningPeer) {
    return `下一步：${runningPeer.peer.profileId} · 正在执行 ${runningPeer.subtopic.branch}`;
  }
  if (subtopics.length > 0) {
    const latest = subtopics[subtopics.length - 1]!;
    const latestPeer = Object.values(latest.sessions).at(-1);
    const who = latestPeer?.profileId ?? space.agentPool.managerProfileId;
    return `下一步：${who} · 推进子话题 ${latest.branch}`;
  }
  const managerProfile = space.agentPool.managerProfileId || 'manager';
  return `下一步：${managerProfile} · 拆解需求并派发子话题`;
}

function findRunningPeer(
  subtopics: readonly SubtopicRecord[]
): { readonly peer: PeerSessionRecord; readonly subtopic: SubtopicRecord } | null {
  for (const subtopic of subtopics) {
    for (const peer of Object.values(subtopic.sessions)) {
      if (peer.status === 'running') return { peer, subtopic };
    }
  }
  return null;
}

export function collectDemandSubtopics(
  space: StoredTaskSpace,
  demandId: string
): SubtopicRecord[] {
  return Object.values(space.subtopics)
    .filter((subtopic) => subtopic.demandId === demandId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function collectDemandProposals(
  space: StoredTaskSpace,
  demandId: string
): RoleProposal[] {
  return Object.values(space.proposals)
    .filter((proposal) => proposal.demandId === demandId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function collectDemandAsks(
  space: StoredTaskSpace,
  demandId: string
): WorkerAskRecord[] {
  const subtopicIds = new Set(
    collectDemandSubtopics(space, demandId).map((subtopic) => subtopic.subtopicId)
  );
  return Object.values(space.workerAsks)
    .filter((ask) => subtopicIds.has(ask.subtopicId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function computeDemandDecisions(
  space: StoredTaskSpace,
  demandId: string,
  subtopics: readonly SubtopicRecord[],
  proposals: readonly RoleProposal[],
  asks: readonly WorkerAskRecord[]
): DemandDecision[] {
  const demand = space.demands[demandId];
  if (!demand) return [];
  const decisions: DemandDecision[] = [];
  const pendingProposals = proposals.filter(
    (proposal) => proposal.demandId === demandId && proposal.status === 'pending'
  );
  if (demand.status === 'awaiting_plan') {
    decisions.push({
      kind: 'awaiting_plan',
      demandId,
      title: demand.title,
      summary: demand.planSummary ?? demand.planMarkdown ?? demand.goal,
      planMarkdown: demand.planMarkdown ?? demand.planSummary ?? demand.briefMarkdown,
      proposedRoles: pendingProposals
    });
  }
  if (demand.status === 'awaiting_merge') {
    const mergeCandidates = subtopics.filter(
      (subtopic) => subtopic.status !== 'merged' && subtopic.status !== 'archived'
    );
    if (mergeCandidates.length > 0) {
      for (const subtopic of mergeCandidates) {
        decisions.push({
          kind: 'awaiting_merge',
          demandId,
          title: demand.title,
          summary: `${subtopic.title} · ${subtopic.branch} → ${space.conventions.baseBranch}`,
          subtopicId: subtopic.subtopicId,
          branch: subtopic.branch,
          baseBranch: space.conventions.baseBranch,
          worktreePath: subtopic.worktreePath,
          proposedRoles: pendingProposals
        });
      }
    } else {
      decisions.push({
        kind: 'awaiting_merge',
        demandId,
        title: demand.title,
        summary: demand.planSummary ?? demand.goal,
        subtopicId: null,
        branch: null,
        baseBranch: space.conventions.baseBranch,
        worktreePath: null,
        proposedRoles: pendingProposals
      });
    }
  }
  for (const ask of asks) {
    if (ask.status !== 'pending') continue;
    decisions.push({
      kind: 'worker_ask',
      demandId,
      title: demand.title,
      summary: ask.question,
      subtopicId: ask.subtopicId,
      askId: ask.askId,
      chatId: ask.chatId,
      profileId: ask.profileId,
      question: ask.question,
      options: ask.options
    });
  }
  return decisions;
}

export function enrichDemand(
  space: StoredTaskSpace,
  demandId: string,
  profiles?: AgentProfileRegistry
): Record<string, unknown> | null {
  const demand = space.demands[demandId];
  if (!demand) return null;
  const subtopics = collectDemandSubtopics(space, demandId);
  const proposals = collectDemandProposals(space, demandId);
  const asks = collectDemandAsks(space, demandId);
  const pendingAsks = asks.filter((ask) => ask.status === 'pending');
  const decisions = computeDemandDecisions(space, demandId, subtopics, proposals, asks);
  const participants: string[] = [];
  const participantDetails: Array<Record<string, unknown>> = [];
  const seenChats = new Set<string>();
  for (const subtopic of subtopics) {
    for (const peer of Object.values(subtopic.sessions)) {
      if (!participants.includes(peer.profileId)) {
        participants.push(peer.profileId);
      }
      if (!seenChats.has(peer.chatId)) {
        seenChats.add(peer.chatId);
        const profile = profiles?.getProfile(peer.profileId) ?? null;
        participantDetails.push({
          profileId: peer.profileId,
          chatId: peer.chatId,
          roleKind: peer.roleKind,
          readOnly: peer.readOnly,
          status: peer.status,
          subtopicId: subtopic.subtopicId,
          ...(profile?.avatar ? { avatar: profile.avatar } : {})
        });
      }
    }
  }
  const enrichedSubtopics = subtopics.map((subtopic) => enrichSubtopic(subtopic));
  const pendingDecision = decisions[0] ?? null;
  const childDemands = Object.values(space.demands)
    .filter((entry) => entry.parentDemandId === demand.demandId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((entry) => ({
      demandId: entry.demandId,
      title: entry.title,
      goal: entry.goal,
      status: entry.status,
      parentDemandId: entry.parentDemandId,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt
    }));
  return {
    ...demand,
    proposedRoles: proposals,
    pendingProposals: proposals.filter((proposal) => proposal.status === 'pending'),
    ephemeralProfileIds: [...demand.ephemeralProfileIds],
    subtopics: enrichedSubtopics,
    participants,
    participantDetails,
    subtaskDemandIds: childDemands.map((entry) => entry.demandId),
    childDemandIds: childDemands.map((entry) => entry.demandId),
    subtasks: childDemands,
    nextStepSummary: computeNextStepSummary(space, demand, subtopics, pendingAsks),
    decisions,
    decision: pendingDecision,
    pendingDecision,
    pendingAsk: pendingAsks[0] ?? null
  };
}

export function listEnrichedDemands(
  space: StoredTaskSpace,
  profiles?: AgentProfileRegistry
): Record<string, unknown>[] {
  const longestFirst = Object.keys(space.demands).sort((a, b) => {
    const left = space.demands[a]!;
    const right = space.demands[b]!;
    return right.createdAt.localeCompare(left.createdAt);
  });
  return longestFirst
    .map((demandId) => enrichDemand(space, demandId, profiles))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
}
