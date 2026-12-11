export const DEFAULT_COMMAND_MAX_CHARS = 8_000;
export const DEFAULT_DIFF_MAX_CHARS = 12_000;
export const DEFAULT_SEARCH_MAX_CHARS = 8_000;
export const DEFAULT_HTTP_MAX_CHARS = 8_000;
export const MAX_OUTPUT_CHARS_CAP = 64_000;

export interface BudgetInfo {
  used_chars: number;
  limit_chars: number;
  approx_tokens: number;
  truncated: boolean;
  next?: Record<string, unknown>;
}

export function clampMaxChars(requested: number | undefined, defaultChars: number): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return defaultChars;
  }
  return Math.min(Math.floor(requested), MAX_OUTPUT_CHARS_CAP);
}

export function buildBudgetInfo(opts: {
  usedChars: number;
  limitChars: number;
  truncated: boolean;
  next?: Record<string, unknown>;
}): BudgetInfo {
  return {
    used_chars: opts.usedChars,
    limit_chars: opts.limitChars,
    approx_tokens: Math.ceil(opts.usedChars / 4),
    truncated: opts.truncated,
    ...(opts.next ? { next: opts.next } : {}),
  };
}

export function sliceHeadTailChars(
  text: string,
  limitChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= limitChars) {
    return { text, truncated: false };
  }
  const headLen = Math.floor(limitChars * 0.35);
  const tailLen = Math.max(0, limitChars - headLen - 40);
  const omitted = text.length - headLen - tailLen;
  return {
    text: `${text.slice(0, headLen)}\n… [${omitted} chars omitted] …\n${tailLen > 0 ? text.slice(-tailLen) : ""}`,
    truncated: true,
  };
}

export function slicePagedChars(
  text: string,
  offset: number,
  limitChars: number,
): { text: string; truncated: boolean; nextOffset?: number } {
  const safeOffset = Math.max(0, Math.floor(offset));
  if (safeOffset >= text.length) {
    return { text: "", truncated: false };
  }
  const end = Math.min(text.length, safeOffset + limitChars);
  const truncated = end < text.length;
  return {
    text: text.slice(safeOffset, end),
    truncated,
    ...(truncated ? { nextOffset: end } : {}),
  };
}

export interface DiffFileStat {
  file: string;
  chars: number;
}

export function sliceGitDiffByFiles(
  diffText: string,
  offset: number,
  limitChars: number,
): {
  stats: DiffFileStat[];
  text: string;
  truncated: boolean;
  nextOffset?: number;
} {
  if (diffText.length <= limitChars && offset === 0) {
    return { stats: [], text: diffText, truncated: false };
  }

  const sections = diffText.split(/(?=^diff --git )/m).filter((s) => s.length > 0);
  if (sections.length <= 1) {
    const paged = slicePagedChars(diffText, offset, limitChars);
    return {
      stats: [],
      text: paged.text,
      truncated: paged.truncated,
      ...(paged.nextOffset !== undefined ? { nextOffset: paged.nextOffset } : {}),
    };
  }

  const stats: DiffFileStat[] = sections.map((sec) => {
    const m = sec.match(/^diff --git (?:a\/)?(\S+) (?:b\/)?(\S+)/);
    const file = m?.[2] ?? m?.[1] ?? "(unknown)";
    return { file, chars: sec.length };
  });

  const statLines = stats.map((s, idx) => `${idx}: ${s.file} (${s.chars} chars)`).join("\n");
  const statHeader = `Files changed (${stats.length}):\n${statLines}\n\n`;

  const startIdx = Math.max(0, Math.floor(offset));
  if (startIdx >= sections.length) {
    return { stats, text: "", truncated: false };
  }

  const bodyBudget = Math.max(500, limitChars - statHeader.length);
  const included: string[] = [];
  let used = 0;
  let nextIdx = startIdx;

  while (nextIdx < sections.length) {
    const sec = sections[nextIdx];
    if (included.length === 0 && sec.length > bodyBudget) {
      included.push(`${sec.slice(0, bodyBudget)}\n… [file diff truncated at ${bodyBudget} chars]`);
      nextIdx++;
      break;
    }
    if (used + sec.length > bodyBudget) {
      break;
    }
    included.push(sec);
    used += sec.length;
    nextIdx++;
  }

  const truncated = nextIdx < sections.length;
  return {
    stats,
    text: `${statHeader}${included.join("")}`,
    truncated,
    ...(truncated ? { nextOffset: nextIdx } : {}),
  };
}
