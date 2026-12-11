const UNSUPPORTED_GEMINI_KEYS = new Set([
  "$schema",
  "$id",
  "additionalProperties",
  "propertyNames",
  "patternProperties",
  "const",
  "default",
  "examples",
  "title",
]);

/**
 * Strips JSON Schema keywords that Gemini's functionDeclaration schema validator rejects.
 */
export function adaptSchemaForGemini(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED_GEMINI_KEYS.has(key)) {
      continue;
    }
    if (key === "format" && value !== "enum" && value !== "date-time") {
      continue;
    }
    if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? adaptSchemaForGemini(item as Record<string, unknown>)
          : item,
      );
    } else if (value && typeof value === "object") {
      out[key] = adaptSchemaForGemini(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}
