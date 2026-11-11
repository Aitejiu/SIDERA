import { createWorkbenchApp, SERVICE_NAME, SERVICE_VERSION } from './app.js';
import { resolveServerConfig } from './config.js';

async function main(): Promise<void> {
  const config = resolveServerConfig();
  const workbench = await createWorkbenchApp({
    dataDir: config.dataDir,
    webDistDir: config.webDistDir,
    logger: { level: process.env.WORKBENCH_LOG_LEVEL ?? 'info' }
  });

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    workbench.app.log.info({ signal }, 'shutting down');
    await workbench.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await workbench.app.listen({ host: config.host, port: config.port });
  workbench.app.log.info(
    {
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      dataDir: config.dataDir,
      url: `http://${config.host}:${config.port}`
    },
    'agent workbench listening'
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
