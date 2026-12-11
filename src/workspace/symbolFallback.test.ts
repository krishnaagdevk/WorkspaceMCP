import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractFallbackSymbols } from "./symbolFallback.js";

describe("extractFallbackSymbols", () => {
  it("extracts top-level symbols across TS, Python, Go, Rust, and Java", () => {
    const ts = extractFallbackSymbols(
      "a.ts",
      "export interface User {}\nexport async function getUser() {}\nclass Repo {}\n",
    );
    assert.deepEqual(
      ts.map((s) => s.name),
      ["User", "getUser", "Repo"],
    );

    const py = extractFallbackSymbols("a.py", "class Svc:\n    pass\ndef run():\n    pass\n");
    assert.deepEqual(
      py.map((s) => s.name),
      ["Svc", "run"],
    );

    const go = extractFallbackSymbols(
      "a.go",
      "type Config struct {}\nfunc (c *Config) Load() {}\n",
    );
    assert.deepEqual(
      go.map((s) => s.name),
      ["Config", "Load"],
    );

    const rs = extractFallbackSymbols("a.rs", "pub struct App {}\npub async fn main() {}\n");
    assert.deepEqual(
      rs.map((s) => s.name),
      ["App", "main"],
    );

    const java = extractFallbackSymbols("Main.java", "public class Main {}\n");
    assert.deepEqual(
      java.map((s) => s.name),
      ["Main"],
    );
  });
});
