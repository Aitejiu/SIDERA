const REDACTED = '[REDACTED]';

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  // 1. PEM private keys
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED PRIVATE KEY]'
  ],
  // 2. Authorization headers (Bearer / Basic / Token)
  [
    /(\bAuthorization\s*[:=]\s*(?:Bearer|Basic|Token)\s+)(?:\[REDACTED\]|[^\s"',;}\]]+)/gi,
    `$1${REDACTED}`
  ],
  // 3. Standalone Bearer tokens
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, `$1${REDACTED}`],
  // 4. SIDERA CLI headers & signed caller tokens
  [/(\bx-sidera-cli-token\s*[:=]\s*)(?:\[REDACTED\]|[^\s"',;}\]]+)/gi, `$1${REDACTED}`],
  [/\bsidera-v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, REDACTED],
  [/\bsdr_[A-Za-z0-9_-]{10,}\b/g, REDACTED],
  // 5. URL embedded credentials / proxy userinfo (http://user:pass@host, postgres://..., socks5://...)
  [/(\b[a-z][a-z0-9+.-]*:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, `$1${REDACTED}@`],
  // 6. Common provider API keys & platform tokens (OpenAI, Anthropic, Google/Gemini, GitHub, Slack, AWS, JWT)
  [/\bsk-(?:proj-|live-|test-|ant-[a-z0-9]+-)?[A-Za-z0-9_-]{16,}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED],
  // 7. Environment variable assignments for secrets/tokens/keys/passwords
  [
    /(\b(?:SIDERA_CALLER_TOKEN|SIDERA_CLI_TOKEN|LOCAL_CLI_TOKEN|[A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD))\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'`]+)/g,
    `$1${REDACTED}`
  ],
  // 8. JSON double-quoted secret key/value pairs
  [
    /("(?:localCliToken|api_?key|access_?token|refresh_?token|client_?secret|private_?key|auth_?token|caller_?token|token|secret|password|passwd)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi,
    `$1${REDACTED}$3`
  ],
  // 9. Single-quoted or unquoted config assignments for secret keys
  [
    /(\b(?:localCliToken|api_?key|access_?token|refresh_?token|client_?secret|private_?key|auth_?token|caller_?token|secret|password|passwd)\s*[:=]\s*['"])([^'"]+)(['"])/gi,
    `$1${REDACTED}$3`
  ]
];

/**
 * Scrubs credentials, bearer tokens, provider API keys, SIDERA caller/CLI tokens,
 * JSON secret fields, PEM private keys, and URL proxy credentials before persisting
 * or indexing shared conversation content.
 */
export function redactSharedConversationSecrets(
  input: string,
  extraKnownSecrets?: readonly string[]
): string {
  if (input === '') return '';
  let result = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  if (extraKnownSecrets !== undefined) {
    for (const secret of extraKnownSecrets) {
      if (secret.length >= 8) {
        result = result.split(secret).join(REDACTED);
      }
    }
  }
  return result;
}
