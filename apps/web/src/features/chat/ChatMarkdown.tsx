import {
  createContext,
  useContext,
  useState,
  type ComponentProps,
  type ReactNode
} from 'react';
import Markdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { WrapText } from 'lucide-react';

import { ChatCopyButton } from './ChatCopyButton.js';
import { ChatTable } from './ChatTable.js';
import {
  highlightFindChildren,
  useThreadFindQuery
} from './ThreadFindBar.js';
import {
  MarkdownFileLink,
  parseWorkspaceFileReference,
  resolveWorkspaceFileTarget,
  type WorkspaceFileIndex,
  type WorkspaceFileTarget
} from './MarkdownFileLink.js';
import { MermaidBlock } from './MermaidBlock.js';
import { ZoomableImage } from './ZoomableImage.js';
import { highlightCode } from '../../shared/ui/codeHighlight.js';

export { ChatCopyButton } from './ChatCopyButton.js';

const MarkdownSource = createContext('');

interface WorkspaceMarkdownContextValue {
  readonly chatId?: string;
  readonly chatDirectory?: string;
  readonly fileIndex?: WorkspaceFileIndex;
  readonly onOpenWorkspaceFile?: (target: WorkspaceFileTarget) => void;
}

const WorkspaceMarkdownContext = createContext<WorkspaceMarkdownContextValue>({});

function MarkdownTable({ node, children }: ComponentProps<'table'> & ExtraProps) {
  const source = useContext(MarkdownSource);
  if (!node) return <table>{children}</table>;
  const tableSource = source.slice(
    node.position?.start.offset ?? 0,
    node.position?.end.offset ?? 0
  );
  return (
    <ChatTable node={node} source={tableSource}>
      {children}
    </ChatTable>
  );
}

function HighlightedBlock({
  as: Tag,
  children
}: {
  readonly as: keyof React.JSX.IntrinsicElements;
  readonly children?: ReactNode;
}) {
  const query = useThreadFindQuery();
  return <Tag>{highlightFindChildren(children, query)}</Tag>;
}

function CodeBlock({
  source,
  language
}: {
  readonly source: string;
  readonly language: string;
}) {
  const [wrapped, setWrapped] = useState(false);
  const tokens = highlightCode(source, language);
  return (
    <div className="chat-code-block">
      <div className="chat-code-block__toolbar">
        <span className="chat-code-block__language">{language || '代码'}</span>
        <div className="chat-code-block__actions">
          <button
            type="button"
            className={`chat-code-block__wrap${wrapped ? ' is-active' : ''}`}
            aria-label="切换代码自动换行"
            aria-pressed={wrapped}
            title={wrapped ? '关闭自动换行' : '自动换行'}
            onClick={() => setWrapped((current) => !current)}
          >
            <WrapText size={13} aria-hidden="true" />
          </button>
          <ChatCopyButton source={source} kind="code" />
        </div>
      </div>
      <pre
        className={`chat-code-block__pre${wrapped ? ' is-wrapped' : ''}`}
        tabIndex={0}
        aria-label="代码块"
      >
        {tokens.map((token, index) => (
          <span key={index} className={`chat-code__token chat-code__token--${token.kind}`}>
            {token.text}
          </span>
        ))}
      </pre>
    </div>
  );
}

function useWorkspaceFile(target: WorkspaceFileTarget | null): ReactNode {
  const workspace = useContext(WorkspaceMarkdownContext);
  if (
    target === null ||
    workspace.chatId === undefined ||
    workspace.chatDirectory === undefined ||
    workspace.chatDirectory.trim() === ''
  ) {
    return null;
  }
  return (
    <MarkdownFileLink
      target={target}
      chatId={workspace.chatId}
      chatDirectory={workspace.chatDirectory}
      onOpenWorkspaceFile={workspace.onOpenWorkspaceFile}
    />
  );
}

function MarkdownLink({
  href,
  title,
  children
}: ComponentProps<'a'> & ExtraProps) {
  const workspace = useContext(WorkspaceMarkdownContext);
  const parsed =
    href === undefined
      ? null
      : parseWorkspaceFileReference(href, workspace.chatDirectory);
  const target = resolveWorkspaceFileTarget(parsed, workspace.fileIndex);
  const chip = useWorkspaceFile(target);
  if (chip !== null) return <>{chip}</>;
  try {
    const url = new URL(href ?? '');
    if (
      url.protocol === 'http:' ||
      url.protocol === 'https:' ||
      url.protocol === 'mailto:'
    ) {
      return (
        <a href={url.href} title={title} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    }
  } catch {
    // Relative and malformed destinations remain readable without navigation.
  }
  return <span>{children}</span>;
}

function MarkdownInlineCode({
  children,
  ...props
}: ComponentProps<'code'> & ExtraProps) {
  const workspace = useContext(WorkspaceMarkdownContext);
  const text = typeof children === 'string' ? children : null;
  const parsed =
    text === null
      ? null
      : parseWorkspaceFileReference(text, workspace.chatDirectory);
  const target = resolveWorkspaceFileTarget(parsed, workspace.fileIndex);
  const chip = useWorkspaceFile(target);
  if (chip !== null) return <>{chip}</>;
  return <code {...props}>{children}</code>;
}

const components: Components = {
  a: MarkdownLink,
  img({ src, alt }) {
    const workspace = useContext(WorkspaceMarkdownContext);
    if (
      src === undefined ||
      workspace.chatId === undefined ||
      workspace.chatDirectory === undefined ||
      workspace.chatDirectory.trim() === ''
    ) {
      return null;
    }
    return (
      <ZoomableImage
        src={src}
        alt={alt ?? ''}
        chatId={workspace.chatId}
        chatDirectory={workspace.chatDirectory}
      />
    );
  },
  code: MarkdownInlineCode,
  pre({ node, children }) {
    const code = node?.children.find(
      (child) => child.type === 'element' && child.tagName === 'code'
    );
    if (code?.type !== 'element') return <pre tabIndex={0}>{children}</pre>;
    const source = code.children
      .map((child) => (child.type === 'text' ? child.value : ''))
      .join('');
    const languageClass = Array.isArray(code.properties.className)
      ? code.properties.className.find(
          (name) => typeof name === 'string' && name.startsWith('language-')
        )
      : undefined;
    const language =
      typeof languageClass === 'string'
        ? languageClass.slice('language-'.length)
        : '';
    if (language.toLowerCase() === 'mermaid') {
      return <MermaidBlock source={source} />;
    }
    return <CodeBlock source={source} language={language} />;
  },
  p({ children }) {
    return <HighlightedBlock as="p">{children}</HighlightedBlock>;
  },
  li({ children }) {
    return <HighlightedBlock as="li">{children}</HighlightedBlock>;
  },
  td({ children }) {
    return <HighlightedBlock as="td">{children}</HighlightedBlock>;
  },
  th({ children }) {
    return <HighlightedBlock as="th">{children}</HighlightedBlock>;
  },
  strong({ children }) {
    return <HighlightedBlock as="strong">{children}</HighlightedBlock>;
  },
  em({ children }) {
    return <HighlightedBlock as="em">{children}</HighlightedBlock>;
  },
  blockquote({ children }) {
    return <HighlightedBlock as="blockquote">{children}</HighlightedBlock>;
  },
  h1({ children }) {
    return <HighlightedBlock as="h1">{children}</HighlightedBlock>;
  },
  h2({ children }) {
    return <HighlightedBlock as="h2">{children}</HighlightedBlock>;
  },
  h3({ children }) {
    return <HighlightedBlock as="h3">{children}</HighlightedBlock>;
  },
  h4({ children }) {
    return <HighlightedBlock as="h4">{children}</HighlightedBlock>;
  },
  table: MarkdownTable
};

export interface ChatMarkdownProps {
  readonly source: string;
  readonly chatId?: string;
  readonly chatDirectory?: string;
  readonly fileIndex?: WorkspaceFileIndex;
  readonly onOpenWorkspaceFile?: (target: WorkspaceFileTarget) => void;
}

export function ChatMarkdown({
  source,
  chatId,
  chatDirectory,
  fileIndex,
  onOpenWorkspaceFile
}: ChatMarkdownProps) {
  return (
    <div className="chat-markdown">
      <WorkspaceMarkdownContext.Provider
        value={{ chatId, chatDirectory, fileIndex, onOpenWorkspaceFile }}
      >
        <MarkdownSource.Provider value={source}>
          <Markdown
            remarkPlugins={[remarkGfm]}
            skipHtml
            components={components}
            urlTransform={(url) => url}
          >
            {source}
          </Markdown>
        </MarkdownSource.Provider>
      </WorkspaceMarkdownContext.Provider>
    </div>
  );
}
