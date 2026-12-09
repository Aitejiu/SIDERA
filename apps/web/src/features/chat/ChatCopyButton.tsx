import { useState } from "react";
import { Check, Copy } from "lucide-react";

type CopyProps = {
  source: string;
  kind: "reply" | "message" | "code" | "table-markdown" | "table-csv";
  label?: string;
};

export function ChatCopyButton({ source, ...props }: CopyProps) {
  // New streamed source gets fresh feedback, including when an older copy is pending.
  return <CopyControl key={source} source={source} {...props} />;
}

function CopyControl({ source, kind, label: visibleLabel }: CopyProps) {
  const [status, setStatus] = useState<"idle" | "copying" | "copied" | "error">("idle");
  const subject = { reply: "回复", message: "消息", code: "代码", "table-markdown": "表格 Markdown", "table-csv": "表格 CSV" }[kind];
  const label = status === "copied" ? `已复制${subject}` : status === "copying" ? `正在复制${subject}` : `复制${subject}`;

  async function copy() {
    setStatus("copying");
    try {
      await navigator.clipboard.writeText(source);
      setStatus("copied");
    } catch {
      setStatus("error");
    }
  }

  return (
    <div className="chat-copy">
      <button
        className={`chat-copy__button${visibleLabel ? " chat-copy__button--labelled" : ""}`}
        type="button"
        aria-label={label}
        title={label}
        disabled={status === "copying"}
        onClick={(event) => { if (!event.currentTarget.matches(":disabled")) void copy(); }}
      >
        {status === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        {visibleLabel ? <span>{visibleLabel}</span> : null}
      </button>
      {status === "copied" ? <span className="chat-copy__feedback" role="status">已复制</span> : null}
      {status === "error" ? <span className="chat-copy__feedback chat-copy__feedback--error" role="alert">复制失败，请重试。</span> : null}
    </div>
  );
}
