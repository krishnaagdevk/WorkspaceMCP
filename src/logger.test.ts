import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Logger, type OutputChannelLike } from "./logger.js";

describe("Logger", () => {
  it("logs info, warn, debug, and error without throwing", () => {
    const lines: string[] = [];
    const channel: OutputChannelLike = {
      appendLine(value: string) {
        lines.push(value);
      },
      show() {},
      dispose() {},
    };

    const logger = new Logger(channel);
    logger.info("hello");
    logger.warn("careful");
    logger.debug("trace");
    logger.error("boom");
    logger.show();
    logger.dispose();

    assert.deepEqual(lines, ["hello", "WARN: careful", "DEBUG: trace", "ERROR: boom"]);
  });
});
