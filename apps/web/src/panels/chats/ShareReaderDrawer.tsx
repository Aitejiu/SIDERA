import * as React from 'react';
import { FileSearch, X } from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import { MarkdownView, notice } from '../../shared/ui';
import { parseShareEnvelope, type ParsedShareEnvelope } from './ConversationShareCard';

export function ShareReaderDrawer(props: {
  readonly open: boolean;
  readonly shares: readonly string[];
  readonly onClose: () => void;
  readonly onRevoked?: (shareId: string) => void;
}): React.ReactElement | null {
  const [query, setQuery] = React.useState('');
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [searchHits, setSearchHits] = React.useState<
    readonly { readonly shareId: string; readonly snippet: string }[]
  >([]);
  const [searching, setSearching] = React.useState(false);
  const parsedShares = React.useMemo(
    () =>
      props.shares
        .map((raw) => ({ raw, parsed: parseShareEnvelope(raw) }))
        .filter((entry): entry is { raw: string; parsed: ParsedShareEnvelope } => entry.parsed !== null),
    [props.shares]
  );
  const filtered = parsedShares.filter(({ parsed }) => {
    const keyword = query.trim().toLowerCase();
    if (keyword.length === 0) return true;
    return (
      parsed.title.toLowerCase().includes(keyword) ||
      parsed.body.toLowerCase().includes(keyword)
    );
  });

  const searchRemote = async (): Promise<void> => {
    const q = query.trim();
    if (q.length === 0) return;
    setSearching(true);
    try {
      const hits: Array<{ shareId: string; snippet: string }> = [];
      for (const { parsed } of parsedShares) {
        const response = await apiFetch<{
          readonly hits?: readonly { readonly snippet?: string }[];
        }>(
          `/api/shares/${encodeURIComponent(parsed.shareId)}/search?q=${encodeURIComponent(q)}`
        );
        for (const hit of response.hits ?? []) {
          if (typeof hit.snippet === 'string') {
            hits.push({ shareId: parsed.shareId, snippet: hit.snippet });
          }
        }
      }
      setSearchHits(hits);
    } catch (err) {
      notice(errorMessage(err), 'warn');
    } finally {
      setSearching(false);
    }
  };

  const revokeShare = async (shareId: string): Promise<void> => {
    setBusyId(shareId);
    try {
      await apiRequest('POST', `/api/shares/${encodeURIComponent(shareId)}/revoke`, {});
      notice('分享已撤销，后续检索与阅读将返回 410', 'ok');
      props.onRevoked?.(shareId);
    } catch (err) {
      notice(errorMessage(err), 'bad');
    } finally {
      setBusyId(null);
    }
  };

  if (!props.open) return null;
  return (
    <aside className="share-reader-drawer" aria-label="分享阅读检索抽屉">
      <div className="drawer-head">
        <div className="row">
          <FileSearch size={15} aria-hidden="true" />
          <strong>分享阅读检索</strong>
        </div>
        <button type="button" className="icon-btn" aria-label="关闭分享阅读抽屉" onClick={props.onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <div className="drawer-body col">
        <div className="row wrap">
          <input
            className="input grow"
            aria-label="检索分享内容"
            placeholder="搜索分享标题、正文或已投递分享"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void searchRemote();
              }
            }}
          />
          <button
            type="button"
            className="btn subtle sm"
            disabled={searching || query.trim().length === 0}
            onClick={() => void searchRemote()}
          >
            {searching ? '检索中…' : '检索'}
          </button>
        </div>
        {searchHits.length > 0 ? (
          <div className="card soft">
            <div className="small muted">已投递分享命中 {searchHits.length} 条</div>
            {searchHits.map((hit, index) => (
              <div className="small" key={`${hit.shareId}-${index}`}>
                <span className="chip">{hit.shareId}</span> {hit.snippet}
              </div>
            ))}
          </div>
        ) : null}
        {filtered.length === 0 ? (
          <span className="small muted">没有匹配的分享卡片。</span>
        ) : (
          filtered.map(({ parsed }) => (
            <div className="card" key={parsed.shareId}>
              <div className="row between wrap">
                <strong>{parsed.title}</strong>
                <span className="chip">{parsed.shareId}</span>
              </div>
              <div className="small muted">
                来源 {parsed.sourceChatId || '未知'} · {parsed.createdAt}
              </div>
              <div className="conversation-share-body">
                <MarkdownView content={parsed.body} />
              </div>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={busyId === parsed.shareId}
                  onClick={() => void revokeShare(parsed.shareId)}
                >
                  {busyId === parsed.shareId ? '撤销中…' : '撤销分享'}
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
