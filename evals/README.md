# WorkspaceMCP Agent Eval Harness

30 self-contained coding tasks across 7 categories:
- Fix failing test
- Add function with tests
- Rename across files
- Small refactor
- Add CLI flag
- Fix type error
- Update config

## Running

```bash
# Dry-run / verify harness checks against fixtures (expects failures before agent runs)
node evals/run.mjs --list

# Run all 30 evals with a provider (e.g. gemini, claude, kimi, openai-compatible)
GEMINI_API_KEY=... node evals/run.mjs --provider gemini --model gemini-2.5-flash
```

Results are written to `evals/results/<timestamp>.json`.
