import { useEffect, useState, type JSX } from 'react';

interface ModuleState {
  readonly id: string;
  readonly status: 'available' | 'not_implemented';
  readonly detail: string;
}

interface HealthResponse {
  readonly status: 'ok' | 'degraded';
  readonly service: string;
  readonly version: string;
  readonly contractVersion: string;
  readonly startedAt: string;
  readonly database: {
    readonly ok: boolean;
    readonly schemaVersion: number;
  };
  readonly modules: readonly ModuleState[];
}

type LoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly health: HealthResponse }
  | { readonly kind: 'error'; readonly message: string };

export function App(): JSX.Element {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      try {
        const response = await fetch('/api/health', { signal: controller.signal });
        if (!response.ok) {
          throw new Error(`Health request returned ${response.status}.`);
        }
        const health = (await response.json()) as HealthResponse;
        setState({ kind: 'ready', health });
      } catch (error) {
        if (controller.signal.aborted) return;
        setState({
          kind: 'error',
          message: error instanceof Error ? error.message : String(error)
        });
      }
    };
    void load();
    return () => controller.abort();
  }, []);

  return (
    <div className="shell">
      <header className="masthead">
        <div>
          <p className="eyebrow">本地 Harness</p>
          <h1>Agent Workbench</h1>
        </div>
        <span className="build-tag">W01 · 工程骨架</span>
      </header>

      <main className="panel">
        <section aria-labelledby="service-heading">
          <h2 id="service-heading">本机服务</h2>
          {state.kind === 'loading' && <p className="muted">正在读取服务状态…</p>}
          {state.kind === 'error' && (
            <div className="notice notice-error">
              <strong>无法连接本机服务。</strong>
              <p>{state.message}</p>
              <p className="muted">
                请先运行 <code>npm run dev</code>，或构建后用 <code>npm start</code> 启动。
              </p>
            </div>
          )}
          {state.kind === 'ready' && (
            <>
              <dl className="status-grid">
                <div>
                  <dt>服务状态</dt>
                  <dd>
                    <span className={`dot dot-${state.health.status}`} aria-hidden="true" />
                    {state.health.status === 'ok' ? '运行中' : '降级'}
                  </dd>
                </div>
                <div>
                  <dt>版本</dt>
                  <dd>{state.health.version}</dd>
                </div>
                <div>
                  <dt>合同</dt>
                  <dd>{state.health.contractVersion}</dd>
                </div>
                <div>
                  <dt>数据库</dt>
                  <dd>
                    {state.health.database.ok ? '可用' : '不可用'} · schema v
                    {state.health.database.schemaVersion}
                  </dd>
                </div>
              </dl>

              <h3>模块</h3>
              <ul className="module-list">
                {state.health.modules.map((module) => (
                  <li key={module.id}>
                    <div>
                      <span className="module-name">{module.id}</span>
                      <span className="module-detail">{module.detail}</span>
                    </div>
                    <span className={`badge badge-${module.status}`}>
                      {module.status === 'available' ? '已装配' : '尚未实现'}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        <section className="next-step" aria-labelledby="next-heading">
          <h2 id="next-heading">当前范围</h2>
          <p>
            这一版只验证工程、数据库与模块边界。角色、Runtime 配置、Skills、连接和聊天界面会在后续里程碑接入真实原生能力，
            此处不展示虚构数据。
          </p>
        </section>
      </main>

      <footer className="footer">
        <span>仅监听本机回环地址</span>
        <span>{state.kind === 'ready' ? `启动于 ${new Date(state.health.startedAt).toLocaleString()}` : '—'}</span>
      </footer>
    </div>
  );
}
