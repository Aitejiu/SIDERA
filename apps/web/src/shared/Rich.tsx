import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import { FileCode2 } from 'lucide-react';
import { Clip } from './core';

export function Rich({ text, preview }: any) {
  return (
    <div className="rich">
      <Markdown
        remarkPlugins={[gfm]}
        skipHtml
        components={{
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ href, children }) =>
            preview && href && !/^https?:/.test(href) ? (
              <button
                className="inline"
                onClick={() => {
                  const [path, n] = href.split('#L');
                  preview(path, Number(n));
                }}
              >
                {children}
              </button>
            ) : (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            ),
          pre: ({ children }: any) => (
            <section className="snippet">
              <div className="line">
                <code className="grow">
                  {children?.props?.className?.replace('language-', '') || 'text'}
                </code>
                <Clip text={String(children?.props?.children || '')} />
              </div>
              <pre>{children}</pre>
            </section>
          ),
          code: ({ children, className }) => {
            const f = String(children).match(
              /^@?([\w./-]+\.[a-z0-9]{1,10})(?::(\d+)(?:-(\d+))?)?$/i
            );
            const isFile =
              f &&
              (f[1].includes('/') ||
                /\.(?:[cm]?[jt]sx?|json|md|txt|css|html|sh|xml|tsx?|py|rb|rs|go|java|cpp|toml|ya?ml|swift|vue|lock|sql|env|png|jpeg|webp)$/i.test(
                  f[1]
                ));
            return preview && f && isFile && !className ? (
              <button
                className="inline"
                onClick={() => preview(f[1], Number(f[2]) || undefined, Number(f[3]) || undefined)}
              >
                <FileCode2 />
                {children}
              </button>
            ) : (
              <code>{children}</code>
            );
          }
        }}
      >
        {text || ''}
      </Markdown>
    </div>
  );
}
