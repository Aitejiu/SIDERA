import * as React from 'react';

export interface MermaidFlowNode {
  readonly id: string;
  readonly label: string;
}

export interface MermaidFlowEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly dashed?: boolean;
}

export interface MermaidFlowchart {
  readonly kind: 'flowchart';
  readonly direction: 'TD' | 'LR';
  readonly nodes: readonly MermaidFlowNode[];
  readonly edges: readonly MermaidFlowEdge[];
}

export interface MermaidSequenceMessage {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly dashed?: boolean;
}

export interface MermaidSequence {
  readonly kind: 'sequence';
  readonly participants: readonly string[];
  readonly messages: readonly MermaidSequenceMessage[];
}

export type ParsedMermaid = MermaidFlowchart | MermaidSequence;

function parseNodeToken(
  token: string,
  nodes: Map<string, string>
): string | null {
  const cleaned = token.trim().replace(/^;+|;+$/g, '').trim();
  if (cleaned.length === 0) return null;
  const match = /^([A-Za-z0-9_]+)\s*(?:\[([^\]]*)\]|\(([^)]*)\)|\{([^}]*)\})?$/.exec(cleaned);
  if (!match) return null;
  const id = match[1]!;
  const label = (match[2] ?? match[3] ?? match[4] ?? id).trim();
  if (!nodes.has(id)) nodes.set(id, label || id);
  return id;
}

export function parseMermaid(code: string): ParsedMermaid | null {
  try {
    const lines = code
      .replace(/\r/g, '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('%%'));
    if (lines.length === 0) return null;
    const header = lines[0]!;
    if (/^sequenceDiagram\b/i.test(header)) {
      const participants: string[] = [];
      const aliases = new Map<string, string>();
      const messages: MermaidSequenceMessage[] = [];
      for (const line of lines.slice(1)) {
        const participantMatch = /^participant\s+([A-Za-z0-9_]+)(?:\s+as\s+(.+))?$/i.exec(line);
        if (participantMatch) {
          const id = participantMatch[1]!;
          const alias = (participantMatch[2] ?? id).trim();
          if (!aliases.has(id)) participants.push(id);
          aliases.set(id, alias);
          continue;
        }
        const messageMatch = /^([A-Za-z0-9_]+)\s*(-->>|->>|-->|->)\s*([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
        if (messageMatch) {
          const from = messageMatch[1]!;
          const to = messageMatch[3]!;
          if (!aliases.has(from)) {
            participants.push(from);
            aliases.set(from, from);
          }
          if (!aliases.has(to)) {
            participants.push(to);
            aliases.set(to, to);
          }
          messages.push({
            from,
            to,
            label: messageMatch[4]!.trim(),
            dashed: messageMatch[2]!.startsWith('--')
          });
        }
      }
      if (messages.length === 0) return null;
      return {
        kind: 'sequence',
        participants: participants.map((id) => aliases.get(id) ?? id),
        messages: messages.map((message) => ({
          ...message,
          from: aliases.get(message.from) ?? message.from,
          to: aliases.get(message.to) ?? message.to
        }))
      };
    }
    const flowHeader = /^(?:graph|flowchart)\s+(TD|TB|LR|RL)?/i.exec(header);
    if (!flowHeader) return null;
    const direction: 'TD' | 'LR' = (flowHeader[1] ?? 'TD').toUpperCase() === 'LR' ? 'LR' : 'TD';
    const nodeMap = new Map<string, string>();
    const edges: MermaidFlowEdge[] = [];
    const linesToParse =
      flowHeader[0]?.trim().toLowerCase() === header.trim().toLowerCase()
        ? lines.slice(1)
        : [header.slice(flowHeader[0].length), ...lines.slice(1)];
    for (const rawLine of linesToParse) {
      for (const segment of rawLine.split(/;/)) {
        const line = segment.trim();
        if (line.length === 0) continue;
        const edgeMatch = /^(.+?)\s*(-->|-\.->|==>)\s*(?:\|([^|]*)\|\s*)?(.+)$/.exec(line);
        if (edgeMatch) {
          const from = parseNodeToken(edgeMatch[1]!, nodeMap);
          const to = parseNodeToken(edgeMatch[4]!, nodeMap);
          if (from && to) {
            edges.push({
              from,
              to,
              ...(edgeMatch[3] ? { label: edgeMatch[3].trim() } : {}),
              dashed: edgeMatch[2] === '-.->'
            });
          }
          continue;
        }
        parseNodeToken(line, nodeMap);
      }
    }
    if (nodeMap.size === 0) return null;
    return {
      kind: 'flowchart',
      direction,
      nodes: [...nodeMap.entries()].map(([id, label]) => ({ id, label })),
      edges
    };
  } catch {
    return null;
  }
}

function FlowchartSvg(props: { readonly chart: MermaidFlowchart }): React.ReactElement {
  const markerId = React.useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const { chart } = props;
  const boxWidth = 180;
  const boxHeight = 40;
  const gapX = 52;
  const gapY = 58;
  const positions = new Map<string, { x: number; y: number }>();
  chart.nodes.forEach((node, index) => {
    if (chart.direction === 'LR') {
      positions.set(node.id, { x: 20 + index * (boxWidth + gapX), y: 20 });
    } else {
      const columns = Math.min(3, Math.max(1, chart.nodes.length));
      const col = index % columns;
      const row = Math.floor(index / columns);
      positions.set(node.id, {
        x: 20 + col * (boxWidth + gapX),
        y: 20 + row * (boxHeight + gapY + 20)
      });
    }
  });
  const maxX = Math.max(...[...positions.values()].map((pos) => pos.x + boxWidth), 240);
  const maxY = Math.max(...[...positions.values()].map((pos) => pos.y + boxHeight), 80);
  return (
    <svg
      className="mermaid-svg"
      role="img"
      aria-label="Mermaid 流程图"
      viewBox={`0 0 ${maxX + 20} ${maxY + 24}`}
      preserveAspectRatio="xMinYMin meet"
    >
      <defs>
        <marker id={markerId} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
          <path d="M0,0 L8,4 L0,8 z" fill="currentColor" />
        </marker>
      </defs>
      {chart.edges.map((edge, index) => {
        const from = positions.get(edge.from);
        const to = positions.get(edge.to);
        if (!from || !to) return null;
        const x1 = from.x + boxWidth / 2;
        const y1 = from.y + (to.y > from.y + 10 ? boxHeight : boxHeight / 2);
        const x2 = to.x + boxWidth / 2;
        const y2 = to.y + (to.y > from.y + 10 ? 0 : boxHeight / 2);
        return (
          <g key={`${edge.from}-${edge.to}-${index}`} className="mermaid-edge">
            <line
              x1={x1}
              y1={y1}
              x2={x2}
              y2={y2}
              stroke="currentColor"
              strokeWidth="1.5"
              strokeDasharray={edge.dashed ? '5 4' : undefined}
              markerEnd={`url(#${markerId})`}
            />
            {edge.label ? (
              <text
                x={(x1 + x2) / 2}
                y={(y1 + y2) / 2 - 4}
                textAnchor="middle"
                fontSize="10"
                fill="currentColor"
              >
                {edge.label}
              </text>
            ) : null}
          </g>
        );
      })}
      {chart.nodes.map((node) => {
        const pos = positions.get(node.id)!;
        return (
          <g key={node.id} className="mermaid-node">
            <rect
              x={pos.x}
              y={pos.y}
              width={boxWidth}
              height={boxHeight}
              rx="8"
              fill="var(--soft)"
              stroke="var(--accent)"
              strokeWidth="1.4"
            />
            <text
              x={pos.x + boxWidth / 2}
              y={pos.y + boxHeight / 2 + 4}
              textAnchor="middle"
              fontSize="12"
              fill="var(--text)"
            >
              {node.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function SequenceSvg(props: { readonly chart: MermaidSequence }): React.ReactElement {
  const markerId = React.useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const participants = props.chart.participants;
  const columnWidth = 160;
  const width = Math.max(360, participants.length * columnWidth + 40);
  const height = 80 + props.chart.messages.length * 44;
  const positions = new Map<string, number>();
  participants.forEach((name, index) => {
    positions.set(name, 20 + index * columnWidth + columnWidth / 2);
  });
  return (
    <svg
      className="mermaid-svg"
      role="img"
      aria-label="Mermaid 时序图"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMinYMin meet"
    >
      <defs>
        <marker id={markerId} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
          <path d="M0,0 L8,4 L0,8 z" fill="currentColor" />
        </marker>
      </defs>
      {participants.map((name, index) => {
        const x = 20 + index * columnWidth;
        return (
          <g key={name} className="mermaid-participant">
            <rect x={x} y={12} width={columnWidth - 16} height={34} rx="7" fill="var(--soft)" stroke="var(--accent)" />
            <text x={x + (columnWidth - 16) / 2} y={34} textAnchor="middle" fontSize="12" fill="var(--text)">
              {name}
            </text>
            <line x1={x + (columnWidth - 16) / 2} y1={46} x2={x + (columnWidth - 16) / 2} y2={height - 12} stroke="var(--edge)" strokeDasharray="4 5" />
          </g>
        );
      })}
      {props.chart.messages.map((message, index) => {
        const fromP = participants.findIndex((name) => name === message.from || message.from === name);
        const toP = participants.findIndex((name) => name === message.to || message.to === name);
        const fromIndex = fromP >= 0 ? fromP : Math.max(0, message.from.charCodeAt(0) % Math.max(1, participants.length));
        const toIndex = toP >= 0 ? toP : Math.max(0, message.to.charCodeAt(0) % Math.max(1, participants.length));
        const x1 = 20 + fromIndex * columnWidth + (columnWidth - 16) / 2;
        const x2 = 20 + toIndex * columnWidth + (columnWidth - 16) / 2;
        const y = 72 + index * 44;
        return (
          <g key={`${message.from}-${message.to}-${index}`} className="mermaid-message">
            <line
              x1={x1}
              y1={y}
              x2={x2}
              y2={y}
              stroke="currentColor"
              strokeWidth="1.5"
              strokeDasharray={message.dashed ? '5 4' : undefined}
              markerEnd={`url(#${markerId})`}
            />
            <text x={(x1 + x2) / 2} y={y - 6} textAnchor="middle" fontSize="11" fill="var(--text)">
              {message.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function MermaidBlock(props: {
  readonly code: string;
  readonly className?: string;
}): React.ReactElement {
  const [tab, setTab] = React.useState<'diagram' | 'source'>('diagram');
  const parsed = React.useMemo(() => parseMermaid(props.code), [props.code]);
  return (
    <div className={`mermaid-block ${props.className ?? ''}`} data-testid="mermaid-block">
      <div className="mermaid-head">
        <span className="small muted">Mermaid</span>
        <div className="segmented" role="group" aria-label="Mermaid 视图切换">
          <button
            type="button"
            className={`segment ${tab === 'diagram' ? 'active' : ''}`}
            aria-pressed={tab === 'diagram'}
            onClick={() => setTab('diagram')}
          >
            图表
          </button>
          <button
            type="button"
            className={`segment ${tab === 'source' ? 'active' : ''}`}
            aria-pressed={tab === 'source'}
            onClick={() => setTab('source')}
          >
            源码
          </button>
        </div>
      </div>
      {tab === 'source' ? (
        <pre className="mermaid-source">
          <code>{props.code}</code>
        </pre>
      ) : parsed === null ? (
        <div className="mermaid-fallback" data-testid="mermaid-diagram" data-kind="fallback">
          暂不支持预览此图表，可切换到源码查看
        </div>
      ) : parsed.kind === 'flowchart' ? (
        <div data-testid="mermaid-diagram" data-kind="flowchart">
          <FlowchartSvg chart={parsed} />
        </div>
      ) : (
        <div data-testid="mermaid-diagram" data-kind="sequence">
          <SequenceSvg chart={parsed} />
        </div>
      )}
    </div>
  );
}
