import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDot,
  FileText,
  GitBranch,
  Globe,
  ListChecks,
  LoaderCircle,
  Pencil,
  Plug,
  Search,
  Sparkles,
  Terminal,
  Wrench
} from 'lucide-react';

import {
  summarizeTurnActivity,
  type SemanticToolStep,
  type ToolActivityCategory
} from './activitySummary.js';
import { ChatCopyButton } from './ChatCopyButton.js';
import { highlightCode } from '../../shared/ui/codeHighlight.js';
import {
  parseWorkspaceFileReference,
  resolveWorkspaceFileTarget,
  type WorkspaceFileIndex,
  type WorkspaceFileTarget
} from './MarkdownFileLink.js';
import type { ExecutionTrace, TracePreview, TraceToolStatus } from './trace.js';

interface TurnActivityTimelineProps {
  readonly trace: ExecutionTrace;
  readonly reasoning: string;
  readonly isRunning: boolean;
  readonly hasReplyText: boolean;
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
  readonly autoExpandFailed?: boolean;
  readonly chatDirectory?: string;
  readonly fileIndex?: WorkspaceFileIndex;
  readonly onOpenWorkspaceFile?: (target: WorkspaceFileTarget) => void;
}

function previewStateLabel(state: TracePreview['state']): string {
  switch (state) {
    case 'available':
      return '可用';
    case 'truncated':
      return '已截断';
    case 'omitted':
      return '已省略';
    case 'redacted':
      return '已脱敏';
    default:
      return '未提供';
  }
}

function stepStatusLabel(status: TraceToolStatus): string {
  switch (status) {
    case 'failed':
      return '失败';
    case 'in_progress':
      return '进行中';
    case 'pending':
      return '等待中';
    case 'unknown':
      return '状态未知';
    default:
      return '';
  }
}

function basenameOf(value: string): string {
  const parts = value.split(/[/\\]+/).filter(Boolean);
  return parts.at(-1) ?? value;
}

function CategoryIcon({ category }: { readonly category: ToolActivityCategory }) {
  switch (category) {
    case 'read':
      return <FileText size={13} aria-hidden="true" />;
    case 'edit':
      return <Pencil size={13} aria-hidden="true" />;
    case 'search':
      return <Search size={13} aria-hidden="true" />;
    case 'command':
      return <Terminal size={13} aria-hidden="true" />;
    case 'todo':
      return <ListChecks size={13} aria-hidden="true" />;
    case 'skill':
      return <Sparkles size={13} aria-hidden="true" />;
    case 'mcp':
      return <Plug size={13} aria-hidden="true" />;
    case 'web':
      return <Globe size={13} aria-hidden="true" />;
    case 'subagent':
      return <GitBranch size={13} aria-hidden="true" />;
    default:
      return <Wrench size={13} aria-hidden="true" />;
  }
}

function previewLanguage(step: SemanticToolStep, preview: TracePreview): string {
  const text = preview.text ?? '';
  const trimmed = text.trimStart();
  if (preview.format === 'json' || /^[\[{]/.test(trimmed)) return 'json';
  if (
    /^diff --git\b|^@@\s|\*\*\* Begin Patch/m.test(trimmed) ||
    (/^---\s+\S/m.test(trimmed) && /^\+\+\+\s+\S/m.test(trimmed)) ||
    step.rawName.toLowerCase().includes('patch') ||
    step.rawName.toLowerCase().includes('diff')
  ) {
    return 'diff';
  }
  if (step.category === 'command') return 'bash';
  return 'typescript';
}

function StepPreviewBlock({
  label,
  preview,
  language
}: {
  readonly label: string;
  readonly preview: TracePreview;
  readonly language: string;
}) {
  return (
    <div className="turn-activity__preview">
      <div className="turn-activity__preview-head">
        <span>{label}</span>
        {preview.state !== 'available' ? (
          <span className="turn-activity__preview-state">{previewStateLabel(preview.state)}</span>
        ) : null}
        {preview.format === 'json' && preview.state === 'available' ? (
          <span className="turn-activity__preview-format">JSON</span>
        ) : null}
        {preview.text !== null ? <ChatCopyButton source={preview.text} kind="code" label="复制" /> : null}
      </div>
      {preview.text === null ? (
        <p className="turn-activity__preview-empty">
          {preview.state === 'omitted'
            ? `内容已省略${preview.reason === 'content_limit_exceeded' ? '（超出展示限制）' : ''}`
            : preview.state === 'redacted'
              ? '内容已脱敏'
              : '未提供'}
        </p>
      ) : (
        <pre className="turn-activity__preview-pre">
          {highlightCode(preview.text, language).map((token, index) => (
            <span key={index} className={`chat-code__token chat-code__token--${token.kind}`}>
              {token.text}
            </span>
          ))}
        </pre>
      )}
    </div>
  );
}

function StepRow({
  step,
  autoOpenFailed,
  chatDirectory,
  fileIndex,
  onOpenWorkspaceFile
}: {
  readonly step: SemanticToolStep;
  readonly autoOpenFailed: boolean;
  readonly chatDirectory?: string;
  readonly fileIndex?: WorkspaceFileIndex;
  readonly onOpenWorkspaceFile?: (target: WorkspaceFileTarget) => void;
}) {
  const [stepOpen, setStepOpen] = useState(autoOpenFailed);
  const detailId = useId();
  const { tool } = step;
  const genericRawName = ['execute', 'tool', 'other'].includes(step.rawName.toLowerCase());
  const compactTarget =
    step.detailTarget !== null &&
    !step.headline.includes(step.detailTarget) &&
    !genericRawName
      ? step.detailTarget
      : null;
  const parsedFileTarget =
    (step.category === 'read' || step.category === 'edit') &&
    step.detailTarget !== null &&
    chatDirectory !== undefined &&
    chatDirectory.trim() !== ''
      ? parseWorkspaceFileReference(step.detailTarget, chatDirectory)
      : null;
  const fileTarget =
    parsedFileTarget === null
      ? null
      : resolveWorkspaceFileTarget(parsedFileTarget, fileIndex) ?? parsedFileTarget;
  const showFileButton = fileTarget !== null && onOpenWorkspaceFile !== undefined;
  const displayHeadline =
    showFileButton && (step.category === 'read' || step.category === 'edit')
      ? step.category === 'read'
        ? '读取'
        : step.headline.startsWith('新建')
          ? '新建'
          : '编辑'
      : step.headline;
  const showCompactTarget = !showFileButton && compactTarget !== null;
  const hideEmptyOutput =
    tool.output.state === 'missing' && tool.error.state !== 'missing';
  useEffect(() => {
    if (autoOpenFailed) setStepOpen(true);
  }, [autoOpenFailed]);

  const stepTail = (
    <span className="turn-activity__step-tail">
      {step.status !== 'completed' ? (
        <span className={`turn-activity__step-status turn-activity__step-status--${step.status}`}>
          {step.status === 'failed' ? <AlertTriangle size={11} aria-hidden="true" /> : null}
          <span>{stepStatusLabel(step.status)}</span>
        </span>
      ) : null}
      <span className="turn-activity__step-chevron" aria-hidden="true">
        {stepOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </span>
    </span>
  );

  return (
    <li className={`turn-activity__step turn-activity__step--${step.status}`}>
      <div className="turn-activity__step-main">
        <div
          className={`turn-activity__step-line${showFileButton ? ' has-file-chip' : ''}`}
          onClick={
            showFileButton
              ? (event) => {
                  if (event.target instanceof Element && event.target.closest('button') !== null) {
                    return;
                  }
                  setStepOpen((open) => !open);
                }
              : undefined
          }
        >
          <button
            type="button"
            className={`turn-activity__step-toggle${showFileButton ? '' : ' is-full'}`}
            aria-expanded={stepOpen}
            aria-controls={detailId}
            onClick={() => setStepOpen((open) => !open)}
          >
            <span className="turn-activity__step-cat" aria-hidden="true">
              {step.status === 'in_progress' || step.status === 'pending' ? (
                <LoaderCircle size={13} className="spin" />
              ) : step.status === 'failed' ? (
                <AlertTriangle size={13} />
              ) : (
                <CategoryIcon category={step.category} />
              )}
            </span>
            <span className="turn-activity__step-headline" title={step.detailTarget ?? step.headline}>
              {displayHeadline}
            </span>
            {showCompactTarget ? (
              <code className="turn-activity__step-raw" title={compactTarget ?? undefined}>
                {compactTarget}
              </code>
            ) : null}
            {showFileButton ? null : stepTail}
          </button>
          {showFileButton ? (
            <>
              <button
                type="button"
                className="turn-activity__step-file"
                aria-label={`查看文件 ${fileTarget.relativePath}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenWorkspaceFile(fileTarget);
                }}
              >
                {basenameOf(fileTarget.relativePath)}
              </button>
              {stepTail}
            </>
          ) : null}
        </div>
        {stepOpen ? (
          <div id={detailId} className="turn-activity__step-detail">
            {tool.startMissing ? (
              <p className="turn-activity__note">开始记录缺失；仅展示已持久化的结果片段。</p>
            ) : null}
            {tool.resultMissing ? (
              <p className="turn-activity__note">结果尚未提供；状态仅反映已观察记录。</p>
            ) : null}
            {step.category === 'todo' && step.todoItems !== undefined ? (
              <ul className="turn-activity__todo-list" aria-label="待办条目">
                {step.todoItems.map((item, index) => (
                  <li
                    key={`${index}:${item.content}`}
                    className={`turn-activity__todo-item is-${item.status}`}
                  >
                    {item.status === 'completed' ? (
                      <CircleCheck size={13} aria-hidden="true" />
                    ) : item.status === 'in_progress' ? (
                      <CircleDot size={13} aria-hidden="true" />
                    ) : (
                      <Circle size={13} aria-hidden="true" />
                    )}
                    <span>
                      {item.status === 'in_progress'
                        ? item.activeForm ?? item.content
                        : item.content}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <>
                <StepPreviewBlock
                  label="输入参数"
                  preview={tool.input}
                  language={previewLanguage(step, tool.input)}
                />
                {hideEmptyOutput ? null : (
                  <StepPreviewBlock
                    label="输出结果"
                    preview={tool.output}
                    language={previewLanguage(step, tool.output)}
                  />
                )}
                {tool.error.state !== 'missing' || step.status === 'failed' ? (
                  <StepPreviewBlock
                    label="错误信息"
                    preview={tool.error}
                    language={previewLanguage(step, tool.error)}
                  />
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </div>
    </li>
  );
}

export function TurnActivityTimeline({
  trace,
  reasoning,
  isRunning,
  hasReplyText,
  startedAtMs,
  endedAtMs,
  autoExpandFailed = false,
  chatDirectory,
  fileIndex,
  onOpenWorkspaceFile
}: TurnActivityTimelineProps) {
  const [expanded, setExpanded] = useState(false);
  const mountRef = useRef(Date.now());
  const [elapsedMs, setElapsedMs] = useState(0);
  const panelId = useId();
  const summary = useMemo(
    () =>
      summarizeTurnActivity({
        tools: trace.tools,
        reasoning,
        isRunning,
        hasReplyText
      }),
    [trace.tools, reasoning, isRunning, hasReplyText]
  );

  useEffect(() => {
    if (!isRunning) {
      setElapsedMs(0);
      return;
    }
    const start =
      typeof startedAtMs === 'number' && Number.isFinite(startedAtMs)
        ? startedAtMs
        : mountRef.current;
    const tick = () => setElapsedMs(Math.max(0, Date.now() - start));
    tick();
    const timer = window.setInterval(tick, 200);
    return () => window.clearInterval(timer);
  }, [isRunning, startedAtMs]);

  useEffect(() => {
    if (autoExpandFailed && !isRunning && summary.failedCount > 0) setExpanded(true);
  }, [autoExpandFailed, isRunning, summary.failedCount]);

  if (!summary.hasActivity) return null;
  const elapsedSeconds = isRunning
    ? elapsedMs / 1000
    : startedAtMs !== undefined && endedAtMs !== undefined
      ? Math.max(0, (endedAtMs - startedAtMs) / 1000)
      : null;
  const elapsedLabel =
    elapsedSeconds !== null && Number.isFinite(elapsedSeconds)
      ? `${elapsedSeconds.toFixed(1)}s`
      : null;

  return (
    <div
      className={`turn-activity${isRunning ? ' is-running' : ''}${
        summary.failedCount > 0 ? ' has-failed' : ''
      }${summary.unknownCount > 0 ? ' has-unknown' : ''}`}
    >
      <button
        type="button"
        className="turn-activity__trigger"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((open) => !open)}
      >
        <span className="turn-activity__lead">
          {isRunning ? (
            <LoaderCircle size={12} className="spin turn-activity__spinner" aria-hidden="true" />
          ) : (
            <span className="turn-activity__caret" aria-hidden="true">
              {expanded ? '▾' : '▸'}
            </span>
          )}
          <span className="turn-activity__summary-text">
            {isRunning
              ? (summary.activeHeadline ?? '正在生成回复…')
              : summary.settledSummaryLabel}
          </span>
          {isRunning && summary.steps.length > 0 ? (
            <span className="turn-activity__meta tabular-nums">
              · 已完成 {summary.completedCount}/{summary.steps.length} 步
            </span>
          ) : null}
          {elapsedLabel !== null ? (
            <span className="turn-activity__meta tabular-nums">· {elapsedLabel}</span>
          ) : null}
        </span>
        <span className="turn-activity__badges">
          {summary.failedCount > 0 ? (
            <span className="turn-activity__badge turn-activity__badge--failed">
              <AlertTriangle size={11} aria-hidden="true" />
              含 {summary.failedCount} 项失败
            </span>
          ) : null}
          {summary.unknownCount > 0 ? (
            <span className="turn-activity__badge turn-activity__badge--unknown">
              含 {summary.unknownCount} 项状态未知
            </span>
          ) : null}
          {expanded ? (
            <ChevronDown size={13} className="turn-activity__chevron" aria-hidden="true" />
          ) : (
            <ChevronRight size={13} className="turn-activity__chevron" aria-hidden="true" />
          )}
        </span>
      </button>

      {isRunning && !expanded && !hasReplyText && summary.steps.length > 0 ? (
        <div className="turn-activity__live-peek" aria-label="最近工具步骤">
          {summary.steps.slice(-3).map((step) => (
            <div className={`turn-activity__live-step turn-activity__live-step--${step.status}`} key={step.key}>
              <span className="turn-activity__live-icon" aria-hidden="true">
                {step.status === 'failed' ? (
                  <AlertTriangle size={11} />
                ) : step.status === 'in_progress' || step.status === 'pending' ? (
                  <LoaderCircle size={11} className="spin" />
                ) : (
                  <CategoryIcon category={step.category} />
                )}
              </span>
              <span>{step.headline}</span>
            </div>
          ))}
        </div>
      ) : null}

      {expanded ? (
        <div id={panelId} className="turn-activity__panel">
          {summary.hasReasoning ? (
            <div className="turn-activity__reasoning">
              <div className="turn-activity__reasoning-head">
                <strong>思考过程</strong>
                <ChatCopyButton source={reasoning} kind="code" label="复制" />
              </div>
              <pre className="turn-activity__reasoning-body">{reasoning}</pre>
            </div>
          ) : null}

          {summary.steps.length > 0 ? (
            <ol className="turn-activity__steps" aria-label="工具执行步骤">
              {summary.steps.map((step) => (
                <StepRow
                  key={step.key}
                  step={step}
                  autoOpenFailed={autoExpandFailed && step.status === 'failed'}
                  chatDirectory={chatDirectory}
                  fileIndex={fileIndex}
                  onOpenWorkspaceFile={onOpenWorkspaceFile}
                />
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
