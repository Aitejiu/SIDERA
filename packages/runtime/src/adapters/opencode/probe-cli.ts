/**
 * W02 probe runner. It connects to an already running isolated OpenCode server;
 * it never starts a model turn. The password is read from the environment so it
 * does not appear in process arguments.
 *
 * Required environment:
 *   OPENCODE_BASE_URL, OPENCODE_PASSWORD, W02_ALPHA_DIR, W02_BETA_DIR
 * Optional:
 *   W02_REPORT_PATH, W02_HISTORY_SESSION_ID, W02_MODEL_AGENT
 */
import { writeFileSync } from 'node:fs';

import { OpenCodeHttpClient } from './client.js';
import { runOpenCodeProbe } from './probe.js';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

async function main(): Promise<void> {
  const client = new OpenCodeHttpClient({
    baseUrl: required('OPENCODE_BASE_URL'),
    password: required('OPENCODE_PASSWORD')
  });

  const report = await runOpenCodeProbe({
    client,
    alphaDirectory: required('W02_ALPHA_DIR'),
    betaDirectory: required('W02_BETA_DIR'),
    ...(process.env.W02_HISTORY_SESSION_ID
      ? { historySessionId: process.env.W02_HISTORY_SESSION_ID }
      : {}),
    ...(process.env.W02_AGENT_ID ? { agentId: process.env.W02_AGENT_ID } : {})
  });

  const path = process.env.W02_REPORT_PATH;
  if (path) writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });

  console.log(
    JSON.stringify(
      {
        runtimeVersion: report.runtimeVersion,
        checks: report.checks.map((check) => ({
          id: check.id,
          status: check.status,
          detail: check.detail
        })),
        facts: report.facts,
        limitations: report.limitations
      },
      null,
      2
    )
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
