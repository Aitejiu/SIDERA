/**
 * W02-F1 probe runner. Required environment:
 *   OPENCODE_BASE_URL, OPENCODE_PASSWORD, W02_ALPHA_DIR, W02_BETA_DIR
 * Optional:
 *   W02_PROBE_MODE=metadata-only|safe-empty-session (default metadata-only)
 *   W02_PROBE_RUN_ID, W02_PROBE_AGENT_ID, W02_REPORT_PATH
 *
 * This runner never calls prompt/command/synthetic/shell/approval/inbox/event
 * endpoints. The password is read from the environment, never argv or logs.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import { SafeProbeClient } from './safe-client.js';
import {
  W02_PROBE_MODEL,
  createProbeOwnershipManifest,
  isLoopbackBaseUrl
} from './probe-policy.js';
import { runOpenCodeProbe, type ProbeMode } from './probe.js';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

function parseMode(): ProbeMode {
  const raw = process.env.W02_PROBE_MODE?.trim() || 'metadata-only';
  if (raw !== 'metadata-only' && raw !== 'safe-empty-session') {
    throw new Error("W02_PROBE_MODE must be 'metadata-only' or 'safe-empty-session'.");
  }
  return raw;
}

async function main(): Promise<void> {
  const baseUrl = required('OPENCODE_BASE_URL');
  if (!isLoopbackBaseUrl(baseUrl)) {
    throw new Error('OPENCODE_BASE_URL must be a loopback HTTP server.');
  }
  const alphaDirectory = required('W02_ALPHA_DIR');
  const betaDirectory = required('W02_BETA_DIR');
  const probeRunId = process.env.W02_PROBE_RUN_ID?.trim() || randomUUID();
  const agentId = process.env.W02_PROBE_AGENT_ID?.trim() || 'probe-alpha';

  const manifest = createProbeOwnershipManifest({
    probeRunId,
    allowedDirectories: [alphaDirectory, betaDirectory],
    allowedAgents: [agentId]
  });
  const client = new SafeProbeClient({
    baseUrl,
    password: required('OPENCODE_PASSWORD'),
    model: W02_PROBE_MODEL,
    manifest
  });

  const report = await runOpenCodeProbe({
    client,
    alphaDirectory,
    betaDirectory,
    mode: parseMode(),
    agentId
  });

  const reportPath = process.env.W02_REPORT_PATH;
  if (reportPath) writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });

  console.log(
    JSON.stringify(
      {
        mode: report.mode,
        probeRunId,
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
