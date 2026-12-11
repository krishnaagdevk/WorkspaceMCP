const REDACTION_PATTERNS: RegExp[] = [
  /\b(sk-ant-[a-zA-Z0-9_-]{20,})\b/g,
  /\b(sk-(?:proj|svcacct)-[a-zA-Z0-9_-]{20,})\b/g,
  /\b(sk-[a-zA-Z0-9_-]{20,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{35})\b/g,
  /\b(github_pat_[a-zA-Z0-9_]{20,})\b/g,
  /\b(gh[pousr]_[a-zA-Z0-9]{20,})\b/g,
  /\b((?:sk|rk)_(?:live|test)_[0-9a-zA-Z]{16,})\b/g,
  /\b(npm_[a-zA-Z0-9]{20,})\b/g,
  /\b(local_[a-zA-Z0-9_-]{20,})\b/g,
  /\b(\d[a-zA-Z0-9]{20,}_[a-zA-Z0-9]{15,})\b/g,
  /\b(xox[baprs]-[a-zA-Z0-9-]{10,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /\b(eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)\b/g,
  /Bearer\s+[a-zA-Z0-9._~+/=-]+/gi,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
];

const KEY_VALUE_SECRET_PATTERN =
  /\b(password|passwd|secret|api[_-]?key|access[_-]?token)\s*([:=])\s*([^\s;"'`]+|"[^"]+"|'[^']+')/gi;

const ENV_ASSIGNMENT_PATTERN =
  /\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*)\s*=\s*([^\s;"'`]+|"[^"]+"|'[^']+')/g;

const CONNECTION_STRING_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)([^@\s]+)(@[^\s]+)/g;

const literalSecrets = new Set<string>();

export function registerLiteralSecret(value: string | undefined): void {
  const trimmed = value?.trim();
  if (trimmed && trimmed.length >= 8) {
    literalSecrets.add(trimmed);
  }
}

export function clearLiteralSecrets(): void {
  literalSecrets.clear();
}

export function redactSecrets(text: string): string {
  let out = text;

  for (const secret of literalSecrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }

  out = out.replace(CONNECTION_STRING_PATTERN, "$1[REDACTED]$3");

  out = out.replace(ENV_ASSIGNMENT_PATTERN, (full, name: string, rawVal: string) => {
    const inner = rawVal.replace(/^["']|["']$/g, "");
    if (
      !inner ||
      inner.startsWith("process.env.") ||
      inner.startsWith("import.meta.env.") ||
      inner.startsWith("env.") ||
      inner === "undefined" ||
      inner === "null" ||
      inner === "true" ||
      inner === "false"
    ) {
      return full;
    }
    return `${name}=[REDACTED]`;
  });

  out = out.replace(KEY_VALUE_SECRET_PATTERN, (full, key: string, sep: string, rawVal: string) => {
    const inner = rawVal.replace(/^["']|["']$/g, "");
    if (
      !inner ||
      (sep === ":" &&
        /^(?:string|number|boolean|unknown|any|void|never|object|undefined|null|Record<)/i.test(
          inner,
        )) ||
      inner.startsWith("process.env.") ||
      inner.startsWith("import.meta.env.") ||
      inner.startsWith("env.") ||
      inner === "undefined" ||
      inner === "null" ||
      inner === "true" ||
      inner === "false"
    ) {
      return full;
    }
    return `${key}${sep}[REDACTED]`;
  });

  for (const pattern of REDACTION_PATTERNS) {
    out = out.replace(pattern, (match) => {
      if (match.length <= 8) {
        return "[REDACTED]";
      }
      return `[REDACTED:${match.slice(0, 4)}…]`;
    });
  }
  return out;
}

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  const slice = buf.subarray(0, maxBytes);
  let decoded = slice.toString("utf8");
  if (decoded.includes("\uFFFD")) {
    decoded = buf.subarray(0, maxBytes - 3).toString("utf8");
  }
  return { text: decoded + "\n… [output truncated]", truncated: true };
}

/**
 * Keeps both the head (up to `headBytes`) and the tail so command/test failure
 * summaries at the end of long build logs are preserved.
 */
export function truncateTailBiased(
  text: string,
  maxBytes: number,
  headBytes: number = 4096,
): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  const safeHead = Math.min(headBytes, Math.floor(maxBytes / 3));
  const tailBudget = Math.max(maxBytes - safeHead - 64, 0);
  const omitted = buf.length - safeHead - tailBudget;
  const headText = buf
    .subarray(0, safeHead)
    .toString("utf8")
    .replace(/\uFFFD/g, "");
  const tailText =
    tailBudget > 0
      ? buf
          .subarray(buf.length - tailBudget)
          .toString("utf8")
          .replace(/\uFFFD/g, "")
      : "";
  return {
    text: `${headText}\n… [${omitted} bytes omitted] …\n${tailText}`,
    truncated: true,
  };
}
