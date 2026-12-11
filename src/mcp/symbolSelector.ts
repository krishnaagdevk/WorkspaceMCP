export interface FlatSymbolEntry {
  name: string;
  kind: string;
  containerName?: string;
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
}

export function selectSymbolForReplacement(
  symbols: FlatSymbolEntry[],
  symbolName: string,
  kind?: string,
  containerName?: string,
): { ok: true; symbol: FlatSymbolEntry } | { ok: false; error: string } {
  const exactName = symbols.filter((s) => s.name === symbolName);
  const byKind = kind
    ? exactName.filter((s) => s.kind.toLowerCase() === kind.trim().toLowerCase())
    : exactName;
  const byContainer = containerName
    ? byKind.filter(
        (s) => (s.containerName ?? "").toLowerCase() === containerName.trim().toLowerCase(),
      )
    : byKind;

  if (byContainer.length === 1) {
    return { ok: true, symbol: byContainer[0] };
  }

  if (byContainer.length === 0) {
    const candidates = symbols
      .filter((s) => s.name.toLowerCase().includes(symbolName.toLowerCase()))
      .slice(0, 15)
      .map(
        (s) =>
          `- ${s.name} (${s.kind}${s.containerName ? ` in ${s.containerName}` : ""}) L${s.startLine}-${s.endLine}`,
      );
    return {
      ok: false,
      error:
        candidates.length > 0
          ? `Symbol '${symbolName}' not found. Candidates:\n${candidates.join("\n")}`
          : `Symbol '${symbolName}' not found in file.`,
    };
  }

  const list = byContainer
    .slice(0, 15)
    .map(
      (s) =>
        `- ${s.name} (${s.kind}${s.containerName ? ` in ${s.containerName}` : ""}) L${s.startLine}-${s.endLine}`,
    );
  return {
    ok: false,
    error: `Symbol '${symbolName}' matched ${byContainer.length} symbols. Specify kind or container:\n${list.join("\n")}`,
  };
}
