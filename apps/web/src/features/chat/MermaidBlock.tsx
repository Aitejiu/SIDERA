import { useId, useMemo, useState } from 'react';
import { GitFork } from 'lucide-react';

import { ChatCopyButton } from './ChatCopyButton.js';
import { highlightCode } from '../../shared/ui/codeHighlight.js';

interface FlowNode {
  readonly id: string;
  readonly label: string;
  readonly shape: 'rect' | 'round' | 'diamond' | 'circle';
}

interface FlowEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly kind: 'solid' | 'dashed' | 'thick';
  readonly marker: 'end' | 'both' | 'none';
}

interface SequenceParticipant {
  readonly id: string;
  readonly label: string;
}

interface SequenceMessage {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly kind: 'solid' | 'dashed';
}

type FlowDirection = 'TD' | 'TB' | 'LR' | 'RL';

type Diagram =
  | {
      readonly kind: 'flow';
      readonly direction: FlowDirection;
      readonly nodes: readonly FlowNode[];
      readonly edges: readonly FlowEdge[];
    }
  | {
      readonly kind: 'sequence';
      readonly participants: readonly SequenceParticipant[];
      readonly messages: readonly SequenceMessage[];
    };

interface EdgeMatch {
  readonly kind: FlowEdge['kind'];
  readonly marker: FlowEdge['marker'];
  readonly label?: string;
  readonly rest: string;
}

const EDGE_PATTERNS: readonly {
  readonly re: RegExp;
  readonly kind: FlowEdge['kind'];
  readonly marker: FlowEdge['marker'];
}[] = [
  { re: /^--\s*(?!>|-)(.+?)\s*-->\s*/, kind: 'solid', marker: 'end' },
  { re: /^-\.\s*(?!->|-)(.+?)\s*\.->\s*/, kind: 'dashed', marker: 'end' },
  { re: /^-\.\s*(?!->|-)(.+?)\s*-\.-\s*/, kind: 'dashed', marker: 'none' },
  { re: /^==\s*(?!>|=)(.+?)\s*==>\s*/, kind: 'thick', marker: 'end' },
  { re: /^==\s*(?!>|=)(.+?)\s*===\s*/, kind: 'thick', marker: 'none' },
  { re: /^--\s*(?!>|-)(.+?)\s*---\s*/, kind: 'solid', marker: 'none' },
  { re: /^(<-->)\s*/, kind: 'solid', marker: 'both' },
  { re: /^(<-.->)\s*/, kind: 'dashed', marker: 'both' },
  { re: /^(<==>)\s*/, kind: 'thick', marker: 'both' },
  { re: /^(-->)\s*/, kind: 'solid', marker: 'end' },
  { re: /^(-\.->)\s*/, kind: 'dashed', marker: 'end' },
  { re: /^(==>)\s*/, kind: 'thick', marker: 'end' },
  { re: /^(---)\s*/, kind: 'solid', marker: 'none' },
  { re: /^(-\.-)\s*/, kind: 'dashed', marker: 'none' },
  { re: /^(===)\s*/, kind: 'thick', marker: 'none' }
];

const NODE_OPENERS = ['[[', '((', '([', '[', '(', '{'] as const;
const NODE_CLOSERS: Readonly<Record<string, string>> = {
  '[[': ']]',
  '((': '))',
  '([': '])',
  '[': ']',
  '(': ')',
  '{': '}'
};

function nodeAt(raw: string): { readonly node: FlowNode; readonly rest: string } | null {
  const text = raw.trimStart();
  const idMatch = /^([A-Za-z0-9_]+)/.exec(text);
  if (idMatch === null) return null;
  const id = idMatch[1]!;
  let rest = text.slice(id.length);
  const opener = NODE_OPENERS.find((candidate) => rest.startsWith(candidate));
  if (opener === undefined) {
    return { node: { id, label: id, shape: 'rect' }, rest };
  }
  rest = rest.slice(opener.length);
  const closer = NODE_CLOSERS[opener]!;
  let label: string;
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0]!;
    let value = '';
    let escaped = false;
    let index = 1;
    for (; index < rest.length; index += 1) {
      const char = rest[index]!;
      if (escaped) {
        value += char;
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === quote) break;
      value += char;
    }
    if (index >= rest.length) return null;
    label = value.trim() || id;
    rest = rest.slice(index + 1).trimStart();
    if (!rest.startsWith(closer)) return null;
    rest = rest.slice(closer.length);
  } else {
    const closeIndex = rest.indexOf(closer);
    if (closeIndex < 0) return null;
    label = rest.slice(0, closeIndex).trim() || id;
    rest = rest.slice(closeIndex + closer.length);
  }
  const shape =
    opener === '[[' || opener === '(('
      ? 'circle'
      : opener === '([' || opener === '('
        ? 'round'
        : opener === '['
          ? 'rect'
          : 'diamond';
  return { node: { id, label, shape }, rest };
}

function edgeAt(raw: string): EdgeMatch | null {
  const text = raw.trimStart();
  for (const pattern of EDGE_PATTERNS) {
    const match = pattern.re.exec(text);
    if (match === null) continue;
    let rest = text.slice(match[0].length);
    let label = match.length > 1 && match[1] !== undefined && !/^(?:<-->|<-.->|<==>|-->|-\.->|==>|---|-\.-|===)$/.test(match[1])
      ? match[1].trim()
      : undefined;
    const pipe = /^\|([^|]*)\|\s*/.exec(rest);
    if (pipe !== null) {
      label = pipe[1]!.trim();
      rest = rest.slice(pipe[0].length);
    }
    return {
      kind: pattern.kind,
      marker: pattern.marker,
      ...(label === undefined || label === '' ? {} : { label }),
      rest
    };
  }
  return null;
}

function parseFlow(source: string): Diagram | null {
  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const lines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('%%'));
  if (lines.length === 0) return null;
  const header = /^(?:flowchart|graph)\b\s*(TD|TB|LR|RL)?/.exec(lines[0]!);
  if (header === null) return null;
  const direction = (header[1] ?? 'TD') as FlowDirection;
  for (const line of lines.slice(1)) {
    if (/^(?:subgraph|end|classDef|class|style|linkStyle|click|direction)\b/.test(line)) {
      continue;
    }
    const first = nodeAt(line);
    if (first === null) return null;
    if (!nodes.has(first.node.id)) nodes.set(first.node.id, first.node);
    let cursor = first.node;
    let rest = first.rest;
    let consumedEdge = false;
    while (rest.trim() !== '') {
      const edge = edgeAt(rest);
      if (edge === null) return null;
      const right = nodeAt(edge.rest);
      if (right === null) return null;
      if (!nodes.has(right.node.id)) nodes.set(right.node.id, right.node);
      edges.push({
        from: cursor.id,
        to: right.node.id,
        kind: edge.kind,
        marker: edge.marker,
        ...(edge.label === undefined ? {} : { label: edge.label })
      });
      consumedEdge = true;
      cursor = right.node;
      rest = right.rest;
    }
    if (!consumedEdge && first.rest.trim() !== '') return null;
  }
  if (nodes.size === 0) return null;
  return { kind: 'flow', direction, nodes: [...nodes.values()], edges };
}

function parseSequence(source: string): Diagram | null {
  const lines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('%%'));
  if (lines.length === 0 || lines[0] !== 'sequenceDiagram') return null;
  const participants = new Map<string, SequenceParticipant>();
  const messages: SequenceMessage[] = [];
  for (const line of lines.slice(1)) {
    const participant = /^(?:participant|actor)\s+([A-Za-z0-9_]+)(?:\s+as\s+(.+))?$/.exec(line);
    if (participant !== null) {
      participants.set(participant[1]!, {
        id: participant[1]!,
        label: (participant[2] ?? participant[1]!).trim()
      });
      continue;
    }
    const message = /^([A-Za-z0-9_]+)\s*(->>|-->>|->|-->)\s*([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (message === null) {
      if (/^(?:Note|loop|alt|else|opt|par|and|end|activate|deactivate)\b/.test(line)) continue;
      return null;
    }
    const from = message[1]!;
    const to = message[3]!;
    for (const id of [from, to]) {
      if (!participants.has(id)) participants.set(id, { id, label: id });
    }
    messages.push({
      from,
      to,
      label: message[4]!.trim(),
      kind: message[2]!.startsWith('--') ? 'dashed' : 'solid'
    });
  }
  if (participants.size === 0 || messages.length === 0) return null;
  return { kind: 'sequence', participants: [...participants.values()], messages };
}

function parseMermaid(source: string): Diagram | null {
  const trimmed = source.trim();
  if (/^(?:flowchart|graph)\b/.test(trimmed)) return parseFlow(trimmed);
  if (/^sequenceDiagram\b/.test(trimmed)) return parseSequence(trimmed);
  return null;
}

function flowLayers(diagram: Extract<Diagram, { kind: 'flow' }>): Map<string, number> {
  const incoming = new Map<string, string[]>();
  for (const node of diagram.nodes) incoming.set(node.id, []);
  for (const edge of diagram.edges) incoming.get(edge.to)?.push(edge.from);
  const layer = new Map<string, number>();
  const visit = (id: string, depth: number, trail: Set<string>): void => {
    if (trail.has(id) || depth > diagram.nodes.length) return;
    const current = layer.get(id);
    if (current !== undefined && current >= depth) return;
    layer.set(id, depth);
    const nextTrail = new Set(trail);
    nextTrail.add(id);
    for (const edge of diagram.edges) {
      if (edge.from === id) visit(edge.to, depth + 1, nextTrail);
    }
  };
  for (const node of diagram.nodes) {
    if ((incoming.get(node.id)?.length ?? 0) === 0) visit(node.id, 0, new Set());
  }
  for (const node of diagram.nodes) {
    if (!layer.has(node.id)) layer.set(node.id, 0);
  }
  return layer;
}

function mermaidCharUnits(char: string): number {
  return /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60]/u.test(
    char
  )
    ? 2
    : 1;
}

function mermaidLineUnits(text: string): number {
  return Array.from(text).reduce((total, char) => total + mermaidCharUnits(char), 0);
}

export function wrapMermaidNodeLines(rawLabel: string): string[] {
  const segments = rawLabel.split(/<br\s*\/?>|\\n|\r?\n/gi);
  const lines: string[] = [];
  for (const segment of segments) {
    let current = '';
    let units = 0;
    for (const char of Array.from(segment)) {
      const charUnits = mermaidCharUnits(char);
      if (units + charUnits > 32 && current.trim() !== '') {
        lines.push(current.trimEnd());
        current = '';
        units = 0;
      }
      current += char;
      units += charUnits;
    }
    if (current.trim() !== '') lines.push(current.trimEnd());
  }
  if (lines.length === 0) return [''];
  if (lines.length <= 4) return lines;
  const clipped = lines.slice(0, 4);
  let last = clipped[3]!;
  while (last.length > 0 && mermaidLineUnits(last) + 1 > 32) {
    last = last.slice(0, -1);
  }
  clipped[3] = `${last}…`;
  return clipped;
}

interface FlowNodeMetrics {
  readonly lines: readonly string[];
  readonly boxWidth: number;
  readonly boxHeight: number;
}

function measureFlowNode(label: string, shape: FlowNode['shape']): FlowNodeMetrics {
  const lines = wrapMermaidNodeLines(label);
  const maxUnits = Math.max(1, ...lines.map(mermaidLineUnits));
  const rectWidth = Math.min(300, Math.max(132, maxUnits * 7.2 + 28));
  const rectHeight = Math.max(48, lines.length * 18 + 20);
  if (shape === 'diamond') {
    return {
      lines,
      boxWidth: Math.min(380, Math.round(rectWidth * 1.5)),
      boxHeight: Math.round(rectHeight * 1.5)
    };
  }
  return { lines, boxWidth: rectWidth, boxHeight: rectHeight };
}

function FlowSvg({ diagram }: { readonly diagram: Extract<Diagram, { kind: 'flow' }> }) {
  const markerId = useId().replace(/:/g, '');
  const layers = flowLayers(diagram);
  const byLayer = new Map<number, FlowNode[]>();
  for (const node of diagram.nodes) {
    const index = layers.get(node.id) ?? 0;
    byLayer.set(index, [...(byLayer.get(index) ?? []), node]);
  }
  const maxLayer = Math.max(...byLayer.keys());
  const maxRows = Math.max(...[...byLayer.values()].map((items) => items.length));
  const vertical = diagram.direction === 'TD' || diagram.direction === 'TB';
  const metrics = new Map<string, FlowNodeMetrics>();
  for (const node of diagram.nodes) {
    metrics.set(node.id, measureFlowNode(node.label, node.shape));
  }
  const maxBoxWidth = Math.max(132, ...[...metrics.values()].map((item) => item.boxWidth));
  const maxBoxHeight = Math.max(48, ...[...metrics.values()].map((item) => item.boxHeight));
  const colStep = Math.max(170, maxBoxWidth + 44);
  const layerStep = Math.max(120, maxBoxHeight + 56);
  const width = vertical
    ? Math.max(360, maxRows * colStep + 48)
    : Math.max(360, (maxLayer + 1) * colStep + 48);
  const height = vertical
    ? Math.max(92, maxLayer * layerStep + maxBoxHeight + 48)
    : Math.max(92, (maxRows - 1) * layerStep + maxBoxHeight + 48);
  const startCenterY = 24 + maxBoxHeight / 2;
  const positions = new Map<string, { x: number; y: number }>();
  for (const [layerIndex, list] of byLayer) {
    list.forEach((node, row) => {
      const layerPosition =
        diagram.direction === 'RL' ? maxLayer - layerIndex : layerIndex;
      positions.set(
        node.id,
        vertical
          ? {
              x: width / 2 + (row - (list.length - 1) / 2) * colStep,
              y: startCenterY + layerIndex * layerStep
            }
          : {
              x: 24 + maxBoxWidth / 2 + layerPosition * colStep,
              y: startCenterY + row * layerStep
            }
      );
    });
  }
  return (
    <svg
      className="mermaid-svg"
      style={{ maxWidth: `${width}px` }}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="Mermaid 图表"
      preserveAspectRatio="xMidYMid meet"
      data-direction={diagram.direction}
    >
      <defs>
        <marker
          id={markerId}
          markerWidth="8"
          markerHeight="8"
          refX="7.5"
          refY="4"
          orient="auto-start-reverse"
        >
          <path d="M0,0 L8,4 L0,8 Z" className="mermaid-svg__arrow" />
        </marker>
      </defs>
      {diagram.edges.map((edge, index) => {
        const from = positions.get(edge.from);
        const to = positions.get(edge.to);
        const fromMetrics = metrics.get(edge.from);
        const toMetrics = metrics.get(edge.to);
        if (
          from === undefined ||
          to === undefined ||
          fromMetrics === undefined ||
          toMetrics === undefined
        ) {
          return null;
        }
        const x1 = vertical
          ? from.x
          : to.x >= from.x
            ? from.x + fromMetrics.boxWidth / 2
            : from.x - fromMetrics.boxWidth / 2;
        const y1 = vertical
          ? to.y >= from.y
            ? from.y + fromMetrics.boxHeight / 2
            : from.y - fromMetrics.boxHeight / 2
          : from.y;
        const x2 = vertical
          ? to.x
          : to.x >= from.x
            ? to.x - toMetrics.boxWidth / 2
            : to.x + toMetrics.boxWidth / 2;
        const y2 = vertical
          ? to.y >= from.y
            ? to.y - toMetrics.boxHeight / 2
            : to.y + toMetrics.boxHeight / 2
          : to.y;
        return (
          <g key={`${edge.from}-${edge.to}-${index}`}>
            <line
              x1={x1}
              y1={y1}
              x2={x2}
              y2={y2}
              className={`mermaid-svg__edge mermaid-svg__edge--${edge.kind}`}
              markerEnd={edge.marker === 'none' ? undefined : `url(#${markerId})`}
              markerStart={edge.marker === 'both' ? `url(#${markerId})` : undefined}
            />
            {edge.label !== undefined ? (
              <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 6} textAnchor="middle" className="mermaid-svg__edge-label">
                {edge.label}
              </text>
            ) : null}
          </g>
        );
      })}
      {diagram.nodes.map((node) => {
        const position = positions.get(node.id)!;
        const nodeMetrics = metrics.get(node.id)!;
        const halfWidth = nodeMetrics.boxWidth / 2;
        const halfHeight = nodeMetrics.boxHeight / 2;
        const common = {
          className: 'mermaid-svg__node-shape',
          'data-shape': node.shape
        } as const;
        const textStartY =
          position.y - ((nodeMetrics.lines.length - 1) * 18) / 2 + 4;
        return (
          <g key={node.id} data-node-id={node.id}>
            {node.shape === 'diamond' ? (
              <polygon
                {...common}
                points={`${position.x},${position.y - halfHeight} ${position.x + halfWidth},${position.y} ${position.x},${position.y + halfHeight} ${position.x - halfWidth},${position.y}`}
              />
            ) : node.shape === 'circle' ? (
              <ellipse
                {...common}
                cx={position.x}
                cy={position.y}
                rx={halfWidth}
                ry={halfHeight}
              />
            ) : (
              <rect
                {...common}
                x={position.x - halfWidth}
                y={position.y - halfHeight}
                width={nodeMetrics.boxWidth}
                height={nodeMetrics.boxHeight}
                rx={node.shape === 'round' ? 14 : 5}
              />
            )}
            <text
              x={position.x}
              y={textStartY}
              textAnchor="middle"
              className="mermaid-svg__node-label"
            >
              {nodeMetrics.lines.map((line, lineIndex) => (
                <tspan key={lineIndex} x={position.x} dy={lineIndex === 0 ? 0 : 18}>
                  {line}
                </tspan>
              ))}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function SequenceSvg({
  diagram
}: {
  readonly diagram: Extract<Diagram, { kind: 'sequence' }>;
}) {
  const markerId = useId().replace(/:/g, '');
  const width = Math.max(360, diagram.participants.length * 170 + 60);
  const height = Math.max(180, diagram.messages.length * 58 + 100);
  const xById = new Map<string, number>();
  diagram.participants.forEach((participant, index) => {
    xById.set(participant.id, 80 + index * 170);
  });
  return (
    <svg
      className="mermaid-svg"
      style={{ maxWidth: `${width}px` }}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="Mermaid 时序图"
      preserveAspectRatio="xMidYMid meet"
    >
      <defs>
        <marker id={markerId} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
          <path d="M0,0 L8,4 L0,8 Z" className="mermaid-svg__arrow" />
        </marker>
      </defs>
      {diagram.participants.map((participant) => {
        const x = xById.get(participant.id)!;
        return (
          <g key={participant.id}>
            <rect x={x - 62} y={12} width={124} height={38} rx={6} className="mermaid-svg__node-shape" />
            <text x={x} y={36} textAnchor="middle" className="mermaid-svg__node-label">
              {participant.label}
            </text>
            <line x1={x} y1={50} x2={x} y2={height - 20} className="mermaid-svg__lifeline" />
          </g>
        );
      })}
      {diagram.messages.map((message, index) => {
        const y = 78 + index * 54;
        const from = xById.get(message.from)!;
        const to = xById.get(message.to)!;
        return (
          <g key={`${message.from}-${message.to}-${index}`}>
            <line
              x1={from}
              y1={y}
              x2={to}
              y2={y}
              className={`mermaid-svg__edge mermaid-svg__edge--${message.kind}`}
              markerEnd={`url(#${markerId})`}
            />
            <text x={(from + to) / 2} y={y - 7} textAnchor="middle" className="mermaid-svg__edge-label">
              {message.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export interface MermaidBlockProps {
  readonly source: string;
}

export function MermaidBlock({ source }: MermaidBlockProps) {
  const [view, setView] = useState<'chart' | 'source'>('chart');
  const diagram = useMemo(() => parseMermaid(source), [source]);
  const fallback = diagram === null;
  const effectiveView = fallback ? 'source' : view;
  const tokens = useMemo(() => highlightCode(source, 'text'), [source]);

  return (
    <div className="chat-mermaid-block">
      <div className="chat-code-block__toolbar">
        <span className="chat-code-block__language">
          <GitFork size={13} aria-hidden="true" />
          Mermaid
        </span>
        <div className="chat-mermaid__tabs" role="group" aria-label="Mermaid 视图切换">
          <button
            type="button"
            className={effectiveView === 'chart' ? 'is-active' : ''}
            aria-pressed={effectiveView === 'chart'}
            disabled={fallback}
            onClick={() => setView('chart')}
          >
            图表
          </button>
          <button
            type="button"
            className={effectiveView === 'source' ? 'is-active' : ''}
            aria-pressed={effectiveView === 'source'}
            onClick={() => setView('source')}
          >
            源码
          </button>
        </div>
        <ChatCopyButton source={source} kind="code" />
      </div>
      {fallback ? <p className="chat-mermaid__fallback">已回退源码视图</p> : null}
      {effectiveView === 'chart' && diagram !== null ? (
        <div className="chat-mermaid__chart">
          {diagram.kind === 'flow' ? <FlowSvg diagram={diagram} /> : null}
          {diagram.kind === 'sequence' ? <SequenceSvg diagram={diagram} /> : null}
        </div>
      ) : (
        <pre className="chat-code-block__pre" tabIndex={0} aria-label="代码块">
          {tokens.map((token, index) => (
            <span key={index} className={`chat-code__token chat-code__token--${token.kind}`}>
              {token.text}
            </span>
          ))}
        </pre>
      )}
    </div>
  );
}
