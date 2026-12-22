import { useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Blocks,
  ChevronRight,
  File,
  MessageSquare,
  Plus,
  Scan,
  SquarePen,
  Trash2,
  UsersRound
} from 'lucide-react';
import {
  active,
  api,
  askConfirm,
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
import {
  AssetDistributionBadge,
  AssetInstanceBar,
  MachineRangeFilter,
  assetMatchesRange,
  buildSyntheticAssetForLocalItem,
  findAssetForObject,
  isMachineInRange
} from '../../shared/panorama-widgets';
import { SkillUpdateReceipts, SkillUpdatesBand, useSkillUpdates } from './SkillUpdates';
import { NewSkill } from './NewSkillModal';
import { ScanSkills } from './ScanSkillsModal';
import { SkillDetail } from './SkillDetail';
import { LevelTrail } from '../../shared/LevelTrail';

const slugOf = (x: any) =>
  x?.slug || x?.configuration?.slug || String(x?.resourceId || '').replace(/^skill:/, '') || '';

export function SkillsPanel() {
  const app = useApp();
  const { res, skills, key, section, go, pop, refresh, fresh, rt, seed, pulse, federation } = app;
  const nav = app.nav as any;
  const viewSnap = app.navFrame?.entryId && nav?.snapshot ? nav.snapshot(app.navFrame.entryId) ?? {} : {};
  const fed = federation;
  const federated = Boolean(fed?.isFederated);
  const assetKind = 'skill';
  const assetSection = 'skills';
  const panoAssets: any[] = fed?.panorama?.skillAssets ?? [];
  const activeScopeId = fed?.activeScopeMachineId || fed?.selfMachine?.machineId || '';
  const [formDirty, setFormDirty] = useState(false);
  useEffect(() => { setFormDirty(false); }, [key]);
  const title = '技能';
  const pk = 'resourceId';
  const items: any[] = Array.isArray(skills)
    ? skills
    : (res || []).filter((x: any) => x.kind === 'skill');
  const slugKey = key ? (String(key).startsWith('skill:') ? String(key).slice(6) : String(key)) : '';
  const matchesKey = (x: any) =>
    !key ||
    x[pk] === key ||
    x.resourceId === 'skill:' + slugKey ||
    x[pk] === 'skill:' + slugKey ||
    x.slug === slugKey ||
    x.configuration?.slug === slugKey;
  const keyMissing = Boolean(federated && key && !by(items, pk, key) && !items.some(matchesKey));
  const visiblePool = items;
  const item = keyMissing ? null : (by(items, pk, key) || items.find(matchesKey) || visiblePool.find(active));
  const [tab, T] = useState(() => (typeof viewSnap.tab?.skills === 'number' ? viewSnap.tab.skills : +!!item?.archived)),
    [q, Q] = useState(() => (typeof viewSnap.search?.skills === 'string' ? viewSnap.search.skills : '')),
    [selected, S] = useState<any[]>([]);
  const shelfRef = useRef<HTMLDivElement>(null);
  useEffect(() => { nav?.patchSnapshot?.({ search: { skills: q }, tab: { skills: tab } }); }, [q, tab]);
  useEffect(() => {
    const el = shelfRef.current;
    const top = nav?.snapshot?.(app.navFrame?.entryId)?.scroll?.shelf;
    if (el && typeof top === 'number') el.scrollTop = top;
  }, []);
  const backToSection = () => {
    if (nav) nav.up({ path: section, section, layer: 'list', machineId: app.navFrame?.machineId ?? null });
    else go(section);
  };
  const visible = visiblePool.filter(
    (x: any) => +x.archived === tab && matches(q, x.name, x.description, x.configuration?.sources)
  );
  const resolveCurrentAsset = () => {
    if (!federated) return null;
    const found = findAssetForObject(fed, assetKind, activeScopeId, key);
    if (found) return found;
    if (!item) return null;
    return (
      panoAssets.find(
        (a: any) =>
          a.skillSlug === slugKey ||
          a.skillSlug === slugOf(item) ||
          a.name === item.name
      ) ?? null
    );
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
  const panoVisible = federated
    ? panoAssets.filter((asset: any) => {
        if (!matchesAssetTab(asset, Boolean(tab))) return false;
        if (!matches(q, asset.name, asset.description, asset.skillSlug, asset.instances?.map((i: any) => i.name).join(' '))) return false;
        return assetMatchesRange(fed, assetSection, asset, quickAssetFilter);
      })
    : [];
  const panoActiveTabCount = federated
    ? panoAssets.filter((asset: any) => matchesAssetTab(asset, false)).length
    : 0;
  const panoArchivedTabCount = federated
    ? panoAssets.filter((asset: any) => matchesAssetTab(asset, true)).length
    : 0;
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
    const targetSlug = target.skillSlug || String(target.resourceId || '').replace(/^skill:/, '');
    if (!targetSlug) return;
    if (target.machineId === activeScopeId) {
      go(assetSection + '/' + targetSlug);
      return;
    }
    if (fed?.openScopedTarget) {
      fed.openScopedTarget(target.machineId, assetSection + '/' + targetSlug);
    } else {
      fed?.selectMachine?.(target.machineId);
      go(assetSection + '/' + targetSlug);
    }
  };
  const edit = () => pop(<NewSkill />);
  const assign = (xs: any[]) => pop(<Assign xs={xs} />);
  const archive = async (x: any) => {
    if (!x || !await askConfirm({ title: '归档' + title + '「' + x.name + '」？', description: '归档后可在筛选器的「已归档」中随时查看。', action: '归档' })) return;
    await api('skills/' + encodeURIComponent(slugOf(x)) + '/archive', { expectedRevision: x.revision });
    await refresh();
    void fed?.reloadPanorama?.();
    go(section);
  };
  const unarchive = async (x: any) => {
    if (!x) return;
    await api('skills/' + encodeURIComponent(slugOf(x)) + '/unarchive', { expectedRevision: x.revision });
    await refresh();
    void fed?.reloadPanorama?.();
  };
  const removeForever = async (x: any) => {
    if (!x || !await askConfirm({ title: '永久删除' + title + '「' + x.name + '」？', description: '永久删除后无法恢复，相关配置与文件将被移除。', tone: 'danger', action: '永久删除' })) return;
    await api('skills/' + encodeURIComponent(slugOf(x)), undefined, 'DELETE');
    await refresh();
    void fed?.reloadPanorama?.();
    if (key === x[pk] || key === slugOf(x)) go(section);
  };
  const next = (app.roles || []).filter(
    (r: any) => active(r) && by(r.resources, 'resourceId', item?.resourceId)
  );
  const skillUpdates = useSkillUpdates(items, true);
  const openScanSkills = () => pop(<ScanSkills onImported={() => { void skillUpdates.refreshNow(false); }} />);
  const otherSkillJobs = skillUpdates.jobs.filter((j) => !item || j.resourceId !== item.resourceId);
  return (
    <>
      <Shelf
        title="技能库"
        action={
          <>
            <Icon i={Scan} label="从本机导入技能" doIt={openScanSkills} />
            <Icon i={Plus} label={'新建' + title} doIt={() => edit()} />
          </>
        }
      >
        {skillUpdates.batch && <div className="shelfBatch">{skillUpdates.batch}</div>}
        <MachineRangeFilter section={assetSection} />
        <SearchBox q={q} set={Q} hint={'搜索' + title} />
        <Tabs
          items={[
            '当前 ' + (federated ? panoActiveTabCount : visiblePool.filter(active).length),
            '已归档 ' + (federated ? panoArchivedTabCount : visiblePool.filter((x: any) => x.archived).length)
          ]}
          value={tab}
          on={(v: number) => { T(v); S([]); }}
        />
        <div className="scroll grow shelfList" ref={shelfRef} onScroll={(e) => nav?.patchSnapshot?.({ scroll: { shelf: e.currentTarget.scrollTop } })}>
          {federated ? (
            panoVisible.map((asset: any) => {
              const selectedAsset = Boolean(effectiveAsset && effectiveAsset.assetKey === asset.assetKey);
              const subtitle = asset.description || `${asset.instances?.length || 0} 个实例`;
              return (
                <div className="line shelfItem fedAssetRow" key={asset.assetKey} data-asset-kind={assetKind} data-asset-key={asset.assetKey}>
                  <button type="button" className="grow fedAssetRowBtn" aria-pressed={selectedAsset} aria-label={`${asset.name}，${asset.installedCount || 0}/${asset.applicableCount || 0} 台已安装`} onClick={() => openLogicalAsset(asset)}>
                    <Blocks />
                    <span className="grow cut"><b className="cut">{asset.name}</b><small className="cut">{subtitle}</small></span>
                    <AssetDistributionBadge asset={asset} kind={assetKind} />
                  </button>
                </div>
              );
            })
          ) : (
            visible.map((x: any) => {
              const route = section + '/' + slugOf(x);
              const useSkill = () => {
                const available = (app.roles || []).filter(
                  (r: any) => active(r) && by(r.resources, 'resourceId', x.resourceId)
                );
                if (!available.length) {
                  notice('请先将技能分配给智能体');
                  assign([x]);
                  return;
                }
                const start = (r: any) => fresh(r.roleId, undefined, { text: '/' + x.name + ' ' });
                if (available.length === 1) start(available[0]);
                else
                  pop(
                    <Modal title="选择使用技能的智能体" close={() => pop(null)}>
                      <div className="choiceList">
                        {available.map((r: any) => (
                          <button className="choiceRow" key={r.roleId} onClick={() => start(r)}>
                            <RoleSummary role={r} />
                            <ChevronRight />
                          </button>
                        ))}
                      </div>
                    </Modal>
                  );
              };
              const options = tab
                ? [
                    [File, '查看详情', () => go(route)],
                    [ArchiveRestore, '恢复', () => unarchive(x)],
                    [Trash2, '永久删除', () => removeForever(x), 'danger']
                  ]
                : [
                    [MessageSquare, '新建对话使用', useSkill],
                    [SquarePen, '编辑技能', () => go(route, { editing: true })],
                    [UsersRound, '启用 / 停用 · 分配给智能体', () => assign([x])],
                    [Archive, '归档' + title, () => archive(x), 'danger']
                  ];
              const menu = contextMenu(options);
              const skillStatus = !x.archived
                ? skillUpdates.busy(x.resourceId)
                  ? skillUpdates.jobs.some((j) => j.resourceId === x.resourceId && j.status === 'running')
                    ? '正在更新…'
                    : '排队中…'
                  : skillUpdates.item(x.resourceId)?.updateAvailable
                    ? '可更新'
                    : ''
                : '';
              return (
                <div className="line shelfItem" key={x[pk]} {...menu}>
                  {!tab && (
                    <input
                      type="checkbox"
                      aria-label={'选择 ' + x.name}
                      checked={selected.includes(x)}
                      onChange={() => S((prev) => (prev.includes(x) ? prev.filter((i) => i !== x) : [...prev, x]))}
                    />
                  )}
                  <button className="grow" data-nav-key={'skill:' + slugOf(x)} aria-pressed={x === item} onClick={() => go(route)}>
                    <Blocks />
                    <span className="grow cut">
                      <b>{x.name}</b>
                      <small className="cut">
                        {(x.configuration?.sources?.join(' · ') || '本地创建') +
                          ' · ' +
                          (x.package?.files.length || 0) +
                          ' 个文件'}
                      </small>
                    </span>
                    {skillStatus && <span className="brandUpdate">{skillStatus}</span>}
                  </button>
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
          <button className="primary" onClick={() => assign(selected)}>
            <UsersRound />
            批量分配 · {selected.length}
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
          <LevelTrail className="assetTrail" ariaLabel="技能路径" back={{ label: '返回技能列表', ariaLabel: '返回技能列表', onClick: backToSection }} current={item?.name || key} />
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
                  <Blocks /> {item.name}
                </span>
              }
              sub={item.archived ? '已归档' : (item.configuration?.sources?.join(' · ') || '本地创建') + ' · ' + next.length + ' 个智能体使用'}
            >
              <button type="button" className="border" onClick={openScanSkills}><Scan />从本机导入</button>
              {skillUpdates.button}
              {skillUpdates.batch}
              {!item.archived ? (
                <button type="button" className="border" onClick={() => run(() => archive(item))}><Archive />归档</button>
              ) : (
                <>
                  <button type="button" className="border" onClick={() => run(() => unarchive(item))}><ArchiveRestore />恢复</button>
                  <button type="button" className="border" onClick={() => run(() => removeForever(item))}><Trash2 />永久删除</button>
                </>
              )}
              {!item.archived && (
                <button type="button" className="primary" onClick={() => assign([item])}><UsersRound />分配给智能体</button>
              )}
            </Head>
            {skillUpdates.errors.batch && <p role="alert" className="minus skillBatchError">{skillUpdates.errors.batch}</p>}
            {!item.archived && <SkillUpdatesBand updates={skillUpdates} id={item.resourceId} />}
            {otherSkillJobs.length > 0 && <SkillUpdateReceipts jobs={otherSkillJobs} />}
            <SkillDetail item={item} key={item.resourceId + ':' + !!seed.editing} users={next} onDirtyChange={setFormDirty} />
          </>
        ) : (
          <Empty>
            <div className="skillEmpty">
              <p>尚未导入任何技能。可一键扫描并导入本机已安装的技能，或新建自定义技能。</p>
              <div className="line wrap skillEmptyActions">
                <button type="button" className="primary" onClick={openScanSkills}><Scan />从本机导入技能</button>
                <button type="button" className="border" onClick={() => edit()}><Plus />新建技能</button>
              </div>
            </div>
          </Empty>
        )}
      </main>
    </>
  );
}
