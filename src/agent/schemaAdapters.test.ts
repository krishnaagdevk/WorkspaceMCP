import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { adaptSchemaForGemini } from "./schemaAdapters.js";

describe("adaptSchemaForGemini", () => {
  it("removes unsupported keywords recursively", () => {
    const adapted = adaptSchemaForGemini({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", format: "uri-reference", default: "a.ts" },
        items: { type: "array", items: { type: "string", title: "item" } },
      },
      required: ["path"],
    });

    assert.equal(adapted.$schema, undefined);
    assert.equal(adapted.additionalProperties, undefined);
    const props = adapted.properties as Record<string, Record<string, unknown>>;
    assert.equal(props.path.format, undefined);
    assert.equal(props.path.default, undefined);
    assert.equal((props.items.items as Record<string, unknown>).title, undefined);
    assert.deepEqual(adapted.required, ["path"]);
  });
});
