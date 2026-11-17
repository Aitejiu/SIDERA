import { createContext, useContext, type ComponentProps } from "react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

import { ChatCopyButton } from "./ChatCopyButton";
import { ChatTable } from "./ChatTable";

export { ChatCopyButton } from "./ChatCopyButton";

const MarkdownSource = createContext("");

function MarkdownTable({ node, children }: ComponentProps<"table"> & ExtraProps) {
  const source = useContext(MarkdownSource);
  if (!node) return <table>{children}</table>;
  const tableSource = source.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0);
  return <ChatTable node={node} source={tableSource}>{children}</ChatTable>;
}

const components: Components = {
  a({ href, title, children }) {
    try {
      const url = new URL(href ?? "");
      if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:") {
        return <a href={url.href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>;
      }
    } catch {
      // Relative and malformed destinations remain readable without navigation.
    }
    return <span>{children}</span>;
  },
  img() {
    return null;
  },
  pre({ node, children }) {
    const code = node?.children.find((child) => child.type === "element" && child.tagName === "code");
    if (code?.type !== "element") return <pre tabIndex={0}>{children}</pre>;
    const source = code.children.map((child) => child.type === "text" ? child.value : "").join("");
    const languageClass = Array.isArray(code.properties.className)
      ? code.properties.className.find((name) => typeof name === "string" && name.startsWith("language-"))
      : undefined;
    const language = typeof languageClass === "string" ? languageClass.slice("language-".length) : "代码";

    return (
      <div className="chat-code-block">
        <div className="chat-code-block__toolbar">
          <span className="chat-code-block__language">{language}</span>
          <ChatCopyButton source={source} kind="code" />
        </div>
        <pre tabIndex={0} aria-label="代码块">{children}</pre>
      </div>
    );
  },
  table: MarkdownTable,
};

export function ChatMarkdown({ source }: { source: string }) {
  return (
    <div className="chat-markdown">
      <MarkdownSource.Provider value={source}>
        <Markdown remarkPlugins={[remarkGfm]} skipHtml components={components}>{source}</Markdown>
      </MarkdownSource.Provider>
    </div>
  );
}
