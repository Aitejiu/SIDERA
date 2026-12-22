import { useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Copy,
  File,
  MessageSquare,
  Plus,
  Scan,
  ShieldCheck,
  SquarePen,
  Trash2,
  UsersRound
} from 'lucide-react';
import {
  active,
  api,
  askConfirm,
  Avatar,
  by,
  Empty,
  Icon,
  matches,
  Modal,
  notice,
  run,
  SearchBox,
  Tabs,
  useApp
} from '../../shared/core';
import { contextMenu, RowMenu } from '../../shared/ContextMenu';
import { Head, RoleSummary, Shelf } from '../../shared/studio-primitives';
import { Assign } from '../../shared/AssignResourceModal';
import { fetchEphemeralRoles, type EphemeralRoleRecord } from '../../shared/ephemeral-roles';
import {
  AssetDistributionBadge,
  AssetInstanceBar,
  MachineRangeFilter,
  assetMatchesRange,
  buildSyntheticAssetForLocalItem,
  findAssetForObject,
  isMachineInRange
} from '../../shared/panorama-widgets';
import { Editor } from './RoleEditor';
import { LevelTrail } from '../../shared/LevelTrail';

let ephemeralCache: {
  fetchRef: typeof globalThis.fetch;
  stamp: string;
  items: readonly EphemeralRoleRecord[];
  showEphemeral: boolean;
} | null = null;

export function RolesPanel() {
  const app = useApp();
  const { roles: rawRoles, res, key, section, go, pop, refresh, fresh, rt, seed, pulse, federation, configs } = app;
  const nav = app.nav as any;
  const viewSnap = app.navFrame?.entryId && nav?.snapshot ? nav.snapshot(app.navFrame.entryId) ?? {} : {};
  const roles: any[] = Array.isArray(rawRoles) ? rawRoles : [];
  const fed = federation;
  const federated = Boolean(fed?.isFederated);
  const assetKind = 'role';
  const assetSection = 'roles';
  const panoAssets: any[] = fed?.panorama?.roleAssets ?? [];
  const activeScopeId = fed?.activeScopeMachineId || fed?.selfMachine?.machineId || '';
  const [formDirty, setFormDirty] = useState(false);
  useEffect(() => { setFormDirty(false); }, [key]);
  const title = '智能体';
  const pk = 'roleId';
  const items = roles;
  const currentFetch = globalThis.fetch;
  const stamp = `${activeScopeId}:${pulse ?? ''}:${roles.map((r: any) => `${r.roleId}:${r.revision ?? ''}`).join(',')}`;
  const sameFetch = Boolean(ephemeralCache && ephemeralCache.fetchRef === currentFetch);
  const cacheHit = Boolean(sameFetch && ephemeralCache && ephemeralCache.stamp === stamp);
  const [ephemeralItems, setEphemeralItems] = useState<readonly EphemeralRoleRecord[]>(() => (cacheHit && ephemeralCache ? ephemeralCache.items : []));
  const [showEphemeral, setShowEphemeral] = useState(() => Boolean(sameFetch && ephemeralCache?.showEphemeral));
  const [toggleOverride, setToggleOverride] = useState<boolean | null>(null);
  const scopeRef = useRef(activeScopeId);
  scopeRef.current = activeScopeId;
  useEffect(() => {
    setToggleOverride(null);
  }, [key]);
  useEffect(() => {
    if (!sameFetch) {
      setShowEphemeral(false);
      setToggleOverride(null);
    }
    if (cacheHit && ephemeralCache) {
      setEphemeralItems(ephemeralCache.items);
      return;
    }
    let live = true;
    const fetchScope = activeScopeId;
    fetchEphemeralRoles().then((list) => {
      if (!live || globalThis.fetch !== currentFetch || scopeRef.current !== fetchScope) return;
      const prevShow = ephemeralCache?.fetchRef === currentFetch ? ephemeralCache.showEphemeral : false;
      ephemeralCache = { fetchRef: currentFetch, stamp, items: list, showEphemeral: prevShow };
      setEphemeralItems(list);
    });
    return () => { live = false; };
  }, [stamp, currentFetch, sameFetch, cacheHit, activeScopeId]);
  const ephemeralMap = new Map(ephemeralItems.map((e) => [e.roleId, e]));
  const isEphemeral = (x: any) => ephemeralMap.has(x.roleId);
  const ephemeralCount = federated
    ? panoAssets.filter((a: any) => a.ephemeral).length
    : roles.filter((r) => ephemeralMap.has(r.roleId)).length;
  const selectedIsEphemeral = Boolean(key && ephemeralMap.has(key));
  const effectiveShowEphemeral = toggleOverride !== null ? toggleOverride : showEphemeral || selectedIsEphemeral;
  const toggleShowEphemeral = () => {
    const next = !effectiveShowEphemeral;
    setShowEphemeral(next);
    setToggleOverride(next);
    if (ephemeralCache && ephemeralCache.fetchRef === currentFetch) {
      ephemeralCache = { ...ephemeralCache, showEphemeral: next };
    } else {
      ephemeralCache = { fetchRef: currentFetch, stamp: '', items: ephemeralItems, showEphemeral: next };
    }
  };
  const visiblePool = effectiveShowEphemeral ? items : items.filter((x) => !isEphemeral(x));
  const keyMissing = Boolean(federated && key && !by(items, pk, key));
  const item = keyMissing ? null : (by(items, pk, key) || visiblePool.find(active));
  const [tab, T] = useState(() => (typeof viewSnap.tab?.roles === 'number' ? viewSnap.tab.roles : +!!item?.archived)),
    [q, Q] = useState(() => (typeof viewSnap.search?.roles === 'string' ? viewSnap.search.roles : '')),
    [selected, S] = useState<any[]>([]);
  const shelfRef = useRef<HTMLDivElement>(null);
  useEffect(() => { nav?.patchSnapshot?.({ search: { roles: q }, tab: { roles: tab } }); }, [q, tab]);
  useEffect(() => {
    const el = shelfRef.current;
    const top = nav?.snapshot?.(app.navFrame?.entryId)?.scroll?.shelf;
    if (el && typeof top === 'number') el.scrollTop = top;
  }, []);
  const backToSection = () => {
    if (nav) nav.up({ path: section, section, layer: 'list', machineId: app.navFrame?.machineId ?? null });
    else go(section);
  };
  const visible = visiblePool.filter((x) => +x.archived === tab && matches(q, x.name, x.description, x.configuration?.sources));
  const resolveCurrentAsset = () => {
    if (!federated) return null;
    const found = findAssetForObject(fed, assetKind, activeScopeId, key);
    if (found) return found;
    if (!item) return null;
    return panoAssets.find((a: any) => a.name === item.name) ?? null;
  };
  const currentAsset: any = resolveCurrentAsset();
  const syntheticAsset: any =
    federated && !currentAsset && item
      ? buildSyntheticAssetForLocalItem(fed, assetKind, activeScopeId, item)
      : null;
  const effectiveAsset = currentAsset || syntheticAsset;
  const quickAssetFilter = Boolean(fed?.rangeFilters?.[assetSection]?.quickActive);
  const matchesAssetTab = (asset: any, archivedTab: boolean) =>
    Array.isArray(asset.instances) && asset.instances.some((inst: any) => Boolean(inst.archived) === archivedTab);
  const assetMatchesShelfTab = (asset: any, archivedTab: boolean) => {
    if (!matchesAssetTab(asset, archivedTab)) return false;
    if (!effectiveShowEphemeral && asset.ephemeral) return false;
    return true;
  };
  const panoVisible = federated
    ? panoAssets.filter((asset: any) => {
        if (!assetMatchesShelfTab(asset, Boolean(tab))) return false;
        if (!matches(q, asset.name, asset.description, asset.skillSlug, asset.instances?.map((i: any) => i.name).join(' '))) return false;
        return assetMatchesRange(fed, assetSection, asset, quickAssetFilter);
      })
    : [];
  const panoActiveTabCount = federated ? panoAssets.filter((asset: any) => assetMatchesShelfTab(asset, false)).length : 0;
  const panoArchivedTabCount = federated ? panoAssets.filter((asset: any) => assetMatchesShelfTab(asset, true)).length : 0;
  const outOfRangeAsset = Boolean(federated && activeScopeId && !isMachineInRange(fed, assetSection, activeScopeId));
  const openLogicalAsset = (asset: any) => {
    const allInstances: any[] = Array.isArray(asset.instances) ? asset.instances : [];
    if (!allInstances.length) return;
    const tabInstances = allInstances.filter((inst) => Boolean(inst.archived) === Boolean(tab));
    const instances = tabInstances.length ? tabInstances : allInstances;
    const machineList = ((fed?.panorama?.machines?.length ? fed.panorama.machines : fed?.machines ?? []) as any[]);
    const machineMap = new Map<string, any>(
      machineList.map((m: any) => [String(m.machineId), m] as [string, any])
    );
    const isOnlineInst = (inst: any) => {
      const machine = machineMap.get(inst.machineId);
      return machine ? Boolean(machine.online) : !inst.isSnapshot;
    };
    const activeInstance = instances.find((inst) => inst.machineId === activeScopeId && isOnlineInst(inst));
    const onlineInstance = instances.find(isOnlineInst);
    const fallbackInstance = instances.find((inst) => !inst.isSnapshot) || instances[0];
    const target = activeInstance || onlineInstance || fallbackInstance;
    const targetId = target.roleId;
    if (!targetId) return;
    if (target.machineId === activeScopeId) {
      go(assetSection + '/' + targetId);
      return;
    }
    if (fed?.openScopedTarget) {
      fed.openScopedTarget(target.machineId, assetSection + '/' + targetId);
    } else {
      fed?.selectMachine?.(target.machineId);
      go(assetSection + '/' + targetId);
    }
  };
  const promoteEphemeral = async (role: any) => {
    const info = ephemeralMap.get(role.roleId);
    await api('task-space/agent-pool/promote-role', { roleId: role.roleId, ...(info?.projectKey ? { project: info.projectKey } : {}) });
    const baseItems = ephemeralCache?.fetchRef === currentFetch ? ephemeralCache.items : ephemeralItems;
    const next = baseItems.filter((e) => e.roleId !== role.roleId);
    if (globalThis.fetch === currentFetch) {
      ephemeralCache = { fetchRef: currentFetch, stamp, items: next, showEphemeral: ephemeralCache?.fetchRef === currentFetch ? ephemeralCache.showEphemeral : effectiveShowEphemeral };
    }
    setEphemeralItems(next);
    await refresh();
    notice(`已将「${role.name}」转为常驻智能体`);
  };
  const edit = (copy?: any) => pop(<Editor copy={copy} />);
  const archive = async (x: any) => {
    if (!x || !await askConfirm({ title: '归档' + title + '「' + x.name + '」？', description: '归档后可在筛选器的「已归档」中随时查看。', action: '归档' })) return;
    await api('roles/' + x[pk] + '/archive', { expectedRevision: x.revision });
    await refresh();
    void fed?.reloadPanorama?.();
    go(section);
  };
  const unarchive = async (x: any) => {
    if (!x) return;
    await api('roles/' + x[pk] + '/unarchive', { expectedRevision: x.revision });
    await refresh();
    void fed?.reloadPanorama?.();
  };
  const removeForever = async (x: any) => {
    if (!x || !await askConfirm({ title: '永久删除' + title + '「' + x.name + '」？', description: '永久删除后无法恢复，相关配置与文件将被移除。', tone: 'danger', action: '永久删除' })) return;
    await api('roles/' + x[pk], undefined, 'DELETE');
    await refresh();
    void fed?.reloadPanorama?.();
    if (key === x[pk]) go(section);
  };
  return (
    <>
      <Shelf
        title="智能体"
        action={
          <>
            <Icon i={Plus} label={'新建' + title} doIt={() => edit()} />
          </>
        }
      >
        <MachineRangeFilter section={assetSection} />
        <SearchBox q={q} set={Q} hint={'搜索' + title} />
        <Tabs
          items={[
            '使用中 ' + (federated ? panoActiveTabCount : visiblePool.filter(active).length),
            '已归档 ' + (federated ? panoArchivedTabCount : visiblePool.filter((x) => x.archived).length)
          ]}
          value={tab}
          on={(v: number) => { T(v); S([]); }}
        />
        {ephemeralCount > 0 && (
          <button type="button" className="ephemeralToggleBtn" aria-pressed={effectiveShowEphemeral} onClick={toggleShowEphemeral}>
            显示临时补位角色 ({ephemeralCount})
          </button>
        )}
        <div className="scroll grow shelfList" ref={shelfRef} onScroll={(e) => nav?.patchSnapshot?.({ scroll: { shelf: e.currentTarget.scrollTop } })}>
          {federated ? (
            panoVisible.map((asset: any) => {
              const selectedAsset = Boolean(effectiveAsset && effectiveAsset.assetKey === asset.assetKey);
              const subtitle = asset.description || `${asset.installedCount || 0}/${asset.applicableCount || 0} 台已安装`;
              return (
                <div className="line shelfItem fedAssetRow" key={asset.assetKey} data-asset-kind={assetKind} data-asset-key={asset.assetKey}>
                  <button type="button" className="grow fedAssetRowBtn" aria-pressed={selectedAsset} aria-label={`${asset.name}，${asset.installedCount || 0}/${asset.applicableCount || 0} 台已安装`} onClick={() => openLogicalAsset(asset)}>
                    <Avatar role={{ name: asset.name, avatar: asset.avatar }} />
                    <span className="grow cut"><b className="cut">{asset.name}</b><small className="cut">{subtitle}</small></span>
                    <AssetDistributionBadge asset={asset} kind={assetKind} />
                  </button>
                </div>
              );
            })
          ) : (
            visible.map((x) => {
              const legacyCfg = Array.isArray(configs)
                ? by(configs, 'runtimeConfigId', x.runtimeConfigId)
                : undefined;
              const r = by(rt || [], 'runtimeId', x.runtimeId ?? legacyCfg?.runtimeId);
              const route = section + '/' + x[pk];
              const options = tab
                ? [
                    [File, '查看详情', () => go(route)],
                    [ArchiveRestore, '恢复', () => unarchive(x)],
                    [Trash2, '永久删除', () => removeForever(x), 'danger']
                  ]
                : [
                    [MessageSquare, '用此智能体新建对话', () => fresh(x.roleId)],
                    [SquarePen, '编辑智能体', () => go(route, { editing: true })],
                    [Copy, '复制智能体', () => edit(x)],
                    [Archive, '归档' + title, () => archive(x), 'danger']
                  ];
              const menu = contextMenu(options);
              return (
                <div className="line shelfItem" key={x[pk]} {...menu}>
                  <button className="grow" data-nav-key={'role:' + x.roleId} aria-pressed={x === item} onClick={() => go(route)}>
                    <Avatar role={x} />
                    <span className="grow cut">
                      <b>{x.name}</b>
                      <small className="cut">
                        {isEphemeral(x)
                          ? '临时补位 · ' + (ephemeralMap.get(x.roleId)?.demandTitle || ephemeralMap.get(x.roleId)?.demandId)
                          : (r?.brand.name || '未关联') + ' · ' + (x.model?.modelId || '默认模型')}
                      </small>
                    </span>
                    {!isEphemeral(x) && <i className={'health ' + (x.runnable ? 'ready' : '')} title={x.runnable ? '就绪' : '待配置'} />}
                  </button>
                  {isEphemeral(x) && (
                    <button type="button" className="border compactBtn promoteRoleBtn" onClick={() => run(() => promoteEphemeral(x))}>转为常驻</button>
                  )}
                  <RowMenu options={options} label={'更多操作：' + x.name} />
                </div>
              );
            })
          )}
          {federated
            ? panoVisible.length === 0 && <Empty>暂无匹配的{title}</Empty>
            : !visible.length && <Empty>暂无匹配的{title}</Empty>}
        </div>
        {!!selected.length && (
          <button className="primary" onClick={() => pop(<Assign xs={selected} />)}>
            <UsersRound />批量分配 · {selected.length}
          </button>
        )}
      </Shelf>
      <main className="studio scroll">
        {federated && outOfRangeAsset && (
          <div className="fedOutOfRange line" role="status">
            <span className="grow">当前实例不在筛选内</span>
            <button type="button" className="border" onClick={() => fed?.locateMachineInFilter(assetSection, activeScopeId)}>定位</button>
          </div>
        )}
        {key && (
          <LevelTrail className="assetTrail" ariaLabel="智能体路径" back={{ label: '返回智能体列表', ariaLabel: '返回智能体列表', onClick: backToSection }} current={item?.name || key} />
        )}
        {federated && effectiveAsset && !keyMissing && (
          <AssetInstanceBar kind={assetKind} asset={effectiveAsset} currentObjectId={item?.[pk]} dirty={formDirty} />
        )}
        {federated && keyMissing ? (
          <Empty>该机器暂无此实例</Empty>
        ) : item ? (
          <>
            <Head
              title={
                <span className="line wrap">
                  <Avatar role={item} /> {item.name}
                  {item.studioAuthority && (
                    <small className="chip subtopicChip">
                      <ShieldCheck style={{ width: 13, height: 13 }} />总管权限
                    </small>
                  )}
                  {isEphemeral(item) && <small className="chip ephemeralChip">临时补位</small>}
                </span>
              }
              sub={
                isEphemeral(item)
                  ? `临时补位 · 所属需求：${ephemeralMap.get(item.roleId)?.demandTitle || ephemeralMap.get(item.roleId)?.demandId}${item.archived ? '（已归档）' : ''}`
                  : item.archived
                    ? '已归档'
                    : item.runnable
                      ? '就绪'
                      : '待配置'
              }
            >
              {isEphemeral(item) && (
                <button type="button" className="border promoteRoleBtn" onClick={() => run(() => promoteEphemeral(item))}>转为常驻智能体</button>
              )}
              {!item.archived ? (
                <button type="button" className="border" onClick={() => run(() => archive(item))}><Archive />归档</button>
              ) : (
                <>
                  <button type="button" className="border" onClick={() => run(() => unarchive(item))}><ArchiveRestore />恢复</button>
                  <button type="button" className="border" onClick={() => run(() => removeForever(item))}><Trash2 />永久删除</button>
                </>
              )}
              {!item.archived && (
                <button type="button" className="primary" onClick={() => fresh(item.roleId)}><MessageSquare />开始对话</button>
              )}
            </Head>
            <Editor key={item.roleId + item.revision} item={item} onDirtyChange={setFormDirty} />
          </>
        ) : (
          <Empty>
            <button onClick={() => edit()}><Plus />新建{title}</button>
          </Empty>
        )}
      </main>
    </>
  );
}
