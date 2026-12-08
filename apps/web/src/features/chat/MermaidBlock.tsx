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

const NODE_TOKEN = /^([A-Za-z0-9_]+)(?:(\[\[|\(\(|\[|\(|\{)(.*?)(\]\]|\)\)|\]|\)|\}))?$/;

function parseNode(raw: string): FlowNode | null {
  const text = raw.trim();
  if (text === '') return null;
  const match = NODE_TOKEN.exec(text);
  if (match === null) return null;
  const id = match[1]!;
  const open = match[2];
  const label = (match[3] ?? id).replace(/^["']|["']$/g, '').trim() || id;
  const shape =
    open === '[[' || open === '(('
      ? 'circle'
      : open === '['
        ? 'rect'
        : open === '('
          ? 'round'
          : open === '{'
            ? 'diamond'
            : 'rect';
  return { id, label, shape };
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
    if (/^(?:subgraph|end|classDef|class|style|linkStyle|click)\b/.test(line)) {
      if (/^(?:subgraph|end)\b/.test(line)) return null;
      continue;
    }
    const pipeMatch = /^(.+?)\s*(-->|-\.->|==>)\s*\|([^|]*)\|\s*(.+?)$/.exec(line);
    const labelMatch = pipeMatch === null
      ? /^(.+?)\s*--\s*(.+?)\s*-->\s*(.+?)$/.exec(line)
      : null;
    const plainMatch = pipeMatch === null && labelMatch === null
      ? /^(.+?)\s*(-->|-\.->|==>)\s*(.+?)$/.exec(line)
      : null;
    if (pipeMatch === null && plainMatch === null && labelMatch === null) {
      const node = parseNode(line);
      if (node === null) return null;
      nodes.set(node.id, node);
      continue;
    }
    const leftRaw = (pipeMatch ?? labelMatch ?? plainMatch)![1]!;
    const rightRaw = pipeMatch?.[4] ?? labelMatch?.[3] ?? plainMatch?.[3] ?? '';
    const left = parseNode(leftRaw);
    const right = parseNode(rightRaw);
    if (left === null || right === null) return null;
    if (!nodes.has(left.id)) nodes.set(left.id, left);
    if (!nodes.has(right.id)) nodes.set(right.id, right);
    const arrow = pipeMatch?.[2] ?? plainMatch?.[2] ?? '-->';
    const kind =
      arrow === '-.->' ? 'dashed' : arrow === '==>' ? 'thick' : 'solid';
    const label = pipeMatch?.[3]?.trim() ?? labelMatch?.[2]?.trim() ?? '';
    edges.push({
      from: left.id,
      to: right.id,
      kind,
      ...(label === '' ? {} : { label })
    });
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
  const width = vertical
    ? Math.max(360, (maxRows + 1) * 170)
    : Math.max(360, (maxLayer + 1) * 200);
  const height = vertical
    ? Math.max(180, (maxLayer + 1) * 120 + 112)
    : Math.max(160, maxRows * 100 + 80);
  const nodeById = new Map(diagram.nodes.map((node) => [node.id, node]));
  const positions = new Map<string, { x: number; y: number }>();
  for (const [layerIndex, list] of byLayer) {
    list.forEach((node, row) => {
      const layerPosition =
        diagram.direction === 'RL' ? maxLayer - layerIndex : layerIndex;
      positions.set(
        node.id,
        vertical
          ? { x: width / 2 + (row - (list.length - 1) / 2) * 170, y: 44 + layerIndex * 120 }
          : { x: 110 + layerPosition * 200, y: 80 + row * 100 }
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
        <marker id={markerId} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
          <path d="M0,0 L8,4 L0,8 Z" className="mermaid-svg__arrow" />
        </marker>
      </defs>
      {diagram.edges.map((edge, index) => {
        const from = positions.get(edge.from);
        const to = positions.get(edge.to);
        if (from === undefined || to === undefined) return null;
        const x1 = vertical ? from.x : to.x >= from.x ? from.x + 66 : from.x - 66;
        const fromOffset = nodeById.get(edge.from)?.shape === 'diamond' ? 32 : 24;
        const toOffset = nodeById.get(edge.to)?.shape === 'diamond' ? 32 : 24;
        const y1 = vertical ? (to.y >= from.y ? from.y + fromOffset : from.y - fromOffset) : from.y;
        const x2 = vertical ? to.x : to.x >= from.x ? to.x - 66 : to.x + 66;
        const y2 = vertical ? (to.y >= from.y ? to.y - toOffset : to.y + toOffset) : to.y;
        return (
          <g key={`${edge.from}-${edge.to}-${index}`}>
            <line
              x1={x1}
              y1={y1}
              x2={x2}
              y2={y2}
              className={`mermaid-svg__edge mermaid-svg__edge--${edge.kind}`}
              markerEnd={`url(#${markerId})`}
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
        const common = {
          className: 'mermaid-svg__node-shape',
          'data-shape': node.shape
        } as const;
        return (
          <g key={node.id} data-node-id={node.id}>
            {node.shape === 'diamond' ? (
              <polygon
                {...common}
                points={`${position.x},${position.y - 32} ${position.x + 68},${position.y} ${position.x},${position.y + 32} ${position.x - 68},${position.y}`}
              />
            ) : node.shape === 'circle' ? (
              <circle {...common} cx={position.x} cy={position.y} r={42} />
            ) : (
              <rect
                {...common}
                x={position.x - 66}
                y={position.y - 24}
                width={132}
                height={48}
                rx={node.shape === 'round' ? 14 : 5}
              />
            )}
            <text x={position.x} y={position.y + 4} textAnchor="middle" className="mermaid-svg__node-label">
              {node.label}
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
