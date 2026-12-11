import * as path from "node:path";

export interface FallbackSymbol {
  name: string;
  kind: string;
  line: number;
}

const TS_JS_PATTERNS: Array<[RegExp, string]> = [
  [/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, "Function"],
  [/^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, "Class"],
  [/^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, "Interface"],
  [/^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, "Type"],
  [/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/, "Variable"],
];

const PY_PATTERNS: Array<[RegExp, string]> = [
  [/^(?:async\s+)?def\s+([A-Za-z_]\w*)/, "Function"],
  [/^class\s+([A-Za-z_]\w*)/, "Class"],
];

const GO_PATTERNS: Array<[RegExp, string]> = [
  [/^func\s+(?:\([^)]+\)\s+)?([A-Za-z_]\w*)/, "Function"],
  [/^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/, "Struct"],
];

const RUST_PATTERNS: Array<[RegExp, string]> = [
  [/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, "Function"],
  [/^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/, "Struct"],
];

const JAVA_PATTERNS: Array<[RegExp, string]> = [
  [
    /^(?:public|private|protected)?\s*(?:static\s+|final\s+|abstract\s+)*(?:class|interface|enum)\s+([A-Za-z_]\w*)/,
    "Class",
  ],
];

function patternsForExt(ext: string): Array<[RegExp, string]> {
  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return TS_JS_PATTERNS;
    case ".py":
      return PY_PATTERNS;
    case ".go":
      return GO_PATTERNS;
    case ".rs":
      return RUST_PATTERNS;
    case ".java":
      return JAVA_PATTERNS;
    default:
      return [];
  }
}

/**
 * Regex-based top-level symbol extractor used as a fallback when no language server
 * responds for a file.
 */
export function extractFallbackSymbols(filePath: string, content: string): FallbackSymbol[] {
  const ext = path.extname(filePath).toLowerCase();
  const patterns = patternsForExt(ext);
  if (patterns.length === 0) {
    return [];
  }

  const lines = content.split(/\r?\n/);
  const symbols: FallbackSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (
      !trimmed ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("*")
    ) {
      continue;
    }
    for (const [re, kind] of patterns) {
      const m = trimmed.match(re);
      if (m?.[1]) {
        symbols.push({ name: m[1], kind, line: i + 1 });
        break;
      }
    }
  }
  return symbols;
}
