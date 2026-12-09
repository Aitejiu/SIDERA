import { useEffect, useMemo, useRef, useState } from 'react';

import { chatApi } from '../../shared/api/client.js';
import type { ResourceSummary, RoleSummary } from './types.js';
import {
  extractSkillFrontmatterMetadata,
  type MountedSkillOption
} from './slashCommands.js';

export interface UseVerifiedMountedSkillsOptions {
  readonly role: RoleSummary | undefined;
  readonly resources: readonly ResourceSummary[];
  readonly runtimeSupportsMountedSkills: boolean;
  /** True once the role's runtime config and installation are both known. */
  readonly runtimeResolved: boolean;
}

export interface VerifiedMountedSkills {
  readonly skills: readonly MountedSkillOption[];
  readonly ready: boolean;
}

/**
 * Resolves the role's pinned skill revisions into verified slash-menu options.
 * Only a SKILL.md read from the pinned revision can contribute a name; unknown
 * or archived resources stay invisible, and a duplicate registered name falls
 * back to an empty menu instead of guessing which skill wins.
 */
export function useVerifiedMountedSkills(
  options: UseVerifiedMountedSkillsOptions
): VerifiedMountedSkills {
  const { role, resources, runtimeSupportsMountedSkills, runtimeResolved } = options;
  const skillArchivedSnapshotKey = useMemo(() => {
    if (!role) return '';
    const pinIds = new Set(role.resources.map((item) => item.resourceId));
    return resources
      .filter((item) => pinIds.has(item.resourceId))
      .map((item) => `${item.resourceId}:${item.archived ? '1' : '0'}`)
      .sort()
      .join(',');
  }, [role, resources]);

  const skillContextKey = useMemo(() => {
    if (!runtimeSupportsMountedSkills || !role) return null;
    const pinsKey = role.resources
      .map((item) => `${item.resourceId}@${item.revision}`)
      .join('|');
    return `${role.roleId}#${role.revision}::${pinsKey}::${skillArchivedSnapshotKey}`;
  }, [role, runtimeSupportsMountedSkills, skillArchivedSnapshotKey]);

  const latestRoleRef = useRef(role);
  latestRoleRef.current = role;
  const latestResourcesRef = useRef(resources);
  latestResourcesRef.current = resources;

  const [mountedSkillsRecord, setMountedSkillsRecord] = useState<{
    readonly contextKey: string;
    readonly skills: readonly MountedSkillOption[];
  } | null>(null);
  const verifiedSkillCacheRef = useRef<Map<string, MountedSkillOption | 'non_skill'>>(
    new Map()
  );

  useEffect(() => {
    const roleSnapshot = latestRoleRef.current;
    if (skillContextKey === null || !roleSnapshot) {
      setMountedSkillsRecord((prev) => (prev === null ? prev : null));
      return;
    }
    if (roleSnapshot.resources.length === 0) {
      setMountedSkillsRecord((prev) =>
        prev !== null && prev.contextKey === skillContextKey && prev.skills.length === 0
          ? prev
          : { contextKey: skillContextKey, skills: [] }
      );
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const roleId = roleSnapshot.roleId;
    const pins = roleSnapshot.resources;
    const resourcesSnapshot = latestResourcesRef.current;
    const contextKeySnapshot = skillContextKey;

    void (async () => {
      const resolved: MountedSkillOption[] = [];
      const seenResourceIds = new Set<string>();
      for (const pin of pins) {
        if (cancelled || controller.signal.aborted) return;
        if (seenResourceIds.has(pin.resourceId)) continue;
        seenResourceIds.add(pin.resourceId);

        const cacheKey = `${roleId}\0${pin.resourceId}\0${pin.revision}`;
        const catalogLatest = resourcesSnapshot.find(
          (item) => item.resourceId === pin.resourceId
        );
        if (catalogLatest?.archived === true) {
          verifiedSkillCacheRef.current.delete(cacheKey);
          continue;
        }

        const cached = verifiedSkillCacheRef.current.get(cacheKey);
        if (cached === 'non_skill') continue;
        if (cached !== undefined) {
          resolved.push(cached);
          continue;
        }

        try {
          const pinnedResource = await chatApi.getResource(
            pin.resourceId,
            pin.revision,
            controller.signal
          );
          if (cancelled || controller.signal.aborted) return;

          if (pinnedResource.kind !== 'skill') {
            verifiedSkillCacheRef.current.set(cacheKey, 'non_skill');
            continue;
          }
          const ownership = pinnedResource.ownership;
          const ownershipAllowed =
            ownership === undefined ||
            ownership.kind === 'shared' ||
            (ownership.kind === 'role' && ownership.roleId === roleId);
          if (
            pinnedResource.archived ||
            !pinnedResource.runnable ||
            pinnedResource.name.trim() === '' ||
            !ownershipAllowed
          ) {
            verifiedSkillCacheRef.current.delete(cacheKey);
            continue;
          }
          const pkg = await chatApi.getSkillPackage(
            pin.resourceId,
            pin.revision,
            roleId,
            controller.signal
          );
          if (cancelled || controller.signal.aborted) return;

          const skillMdFile = pkg?.files.find(
            (file) => file.path === 'SKILL.md' && file.encoding === 'utf8'
          );
          if (!skillMdFile) {
            continue;
          }
          const meta = extractSkillFrontmatterMetadata(
            skillMdFile.content,
            pinnedResource.name
          );
          const option: MountedSkillOption = {
            resourceId: pinnedResource.resourceId,
            name: meta.name,
            description: meta.description,
            displayName: pinnedResource.name
          };
          verifiedSkillCacheRef.current.set(cacheKey, option);
          resolved.push(option);
        } catch {
          // Ignore unverified / unmocked package errors silently; never show unverified names.
        }
      }

      if (cancelled || controller.signal.aborted) return;
      const seenRegisteredNames = new Set<string>();
      for (const skill of resolved) {
        if (seenRegisteredNames.has(skill.name)) {
          setMountedSkillsRecord((prev) =>
            prev !== null &&
            prev.contextKey === contextKeySnapshot &&
            prev.skills.length === 0
              ? prev
              : { contextKey: contextKeySnapshot, skills: [] }
          );
          return;
        }
        seenRegisteredNames.add(skill.name);
      }
      setMountedSkillsRecord({ contextKey: contextKeySnapshot, skills: resolved });
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [skillContextKey]);

  const skills =
    skillContextKey !== null &&
    mountedSkillsRecord !== null &&
    mountedSkillsRecord.contextKey === skillContextKey
      ? mountedSkillsRecord.skills
      : [];
  const nullConfirmed =
    role !== undefined &&
    (role.resources.length === 0 ||
      role.archived ||
      !role.runnable ||
      runtimeResolved);
  const ready =
    role !== undefined &&
    (skillContextKey === null
      ? nullConfirmed
      : mountedSkillsRecord !== null && mountedSkillsRecord.contextKey === skillContextKey);

  return { skills, ready };
}
