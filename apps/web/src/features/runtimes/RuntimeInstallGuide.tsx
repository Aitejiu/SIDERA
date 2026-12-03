import { ExternalLink } from 'lucide-react';

const GUIDES = [
  { name: 'OpenCode', url: 'https://opencode.ai/en/docs' },
  { name: 'Codex CLI', url: 'https://developers.openai.com/codex/cli/' },
  { name: 'Claude Code', url: 'https://code.claude.com/docs/en/quickstart' },
  { name: 'Pi coding agent', url: 'https://github.com/earendil-works/pi' }
] as const;

export function RuntimeInstallGuide() {
  return (
    <div className="runtime-install-guide" role="status">
      <div>
        <strong>还没有可用的本机运行时</strong>
        <p>
          可在你自己的终端按官方文档安装 OpenCode、Codex CLI、Claude Code、Pi 或其他兼容 CLI（Antigravity、Kimi、Grok、Qwen、dsh、Factory Droid、Qoder、CodeBuddy、Devin、Bottega）。工作台不会自动下载、运行或升级工具；安装后回到这里刷新或重新发现。
        </p>
        <ul className="runtime-install-links">
          {GUIDES.map((guide) => (
            <li key={guide.name}>
              <a href={guide.url} target="_blank" rel="noreferrer">
                {guide.name}
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
